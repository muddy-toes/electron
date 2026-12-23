// TwoBridge Device Management
// Drives a box running the TwoBridge firmware over Web Serial, from the same oscillator
// samples as the Coyote. The link and every safety rule over it (the gate, the
// frame-stall watchdog, the heartbeat and the stop sequence) live in TwoBridge; what every
// output device shares (settings, soft ramp, clock, reset on disconnect) is
// DeviceOutput, in device-output.js. This class owns the user's start and stop.
//
// Output needs both the operator, who selects Bridge on the box, and the user, who
// presses Start output here. Nothing else starts it: not the box entering Bridge, not a
// reconnect. The E-STOP ends it on the box (back to its menu); a stall or a lost link
// ends it too, and Start output is needed again afterwards.

import { describeError, DeviceOutput } from '../device-output.js';
import { TwoBridge, SerialTransport, TWO_BRIDGE_ERRORS, TWO_BRIDGE_LOSSES, TWO_BRIDGE_STOPS } from './two-bridge.js';
import { mapAmplitude, mapStrobe, STROBE_HZ_MIN } from './protocol.js';

// What ended a connection, as the panel tells it. Reconnect is offered unless only new
// firmware would help.
const ENDINGS = {
    [TWO_BRIDGE_ERRORS.pingFailed]: {
        title: 'No reply from the TwoBridge',
        detail: 'Check that the cable is plugged into the box, that you chose its port and that it runs the '
            + 'TwoBridge firmware. If SELECT was held while it was switched on, it is in flashing mode: switch it off and on.',
    },
    [TWO_BRIDGE_ERRORS.vendorFirmware]: {
        title: 'This box runs the original firmware',
        detail: 'Install the TwoBridge firmware, then connect again.',
        isFinal: true,
    },
    [TWO_BRIDGE_ERRORS.newerFirmware]: {
        title: "This box's firmware is newer than this page",
        detail: "Reload the page. If it still says so, this page doesn't support that firmware yet.",
        isFinal: true,
    },
    [TWO_BRIDGE_ERRORS.olderFirmware]: {
        title: "This box's firmware is too old for this page",
        detail: 'Install the latest TwoBridge firmware, then connect again.',
        isFinal: true,
    },
    [TWO_BRIDGE_ERRORS.connectionLost]: {
        title: 'The TwoBridge disconnected',
        detail: 'The USB connection dropped. The box stops its output on its own within 2 seconds.',
    },
};

// What the box does once a link is lost, whatever was lost
const LOST_OUTPUT = 'The box stops its output on its own within 2 seconds.';

// An error in brackets, without the full stop its message may end in, as the sentence
// it sits in has its own; nothing for no error
function inBrackets(cause) {
    return cause ? ` (${describeError(cause).replace(/\.$/, '')})` : '';
}

// What a lost link lost, as the panel tells it, in place of the USB connection dropping
const LOSSES = {
    [TWO_BRIDGE_LOSSES.unplugged]: () => 'The USB cable or its adapter was unplugged.',
    [TWO_BRIDGE_LOSSES.readEnded]: cause => `The USB port stopped giving data${inBrackets(cause)}.`,
    [TWO_BRIDGE_LOSSES.writeFailed]: cause => `Writing to the USB port failed${inBrackets(cause)}.`,
    [TWO_BRIDGE_LOSSES.noHeartbeat]: () =>
        'The box stopped answering over the cable: three heartbeats in a row went unanswered.',
};

// An ending, from the link's error code or an Error, with the cable to reconnect to; one
// the link has no words for, such as a port another tab holds, shows the browser's
// error, with its kind (NetworkError, InvalidStateError). A lost link says what was lost.
function endingOf(error, cable, loss = null) {
    const code = typeof error === 'string' ? error : error.message;
    const ending = ENDINGS[code] || {
        title: 'Could not connect to the TwoBridge',
        detail: typeof error === 'string' ? error : describeError(error),
    };
    const lost = code === TWO_BRIDGE_ERRORS.connectionLost && loss && LOSSES[loss.kind];
    const detail = lost ? `${lost(loss.cause)} ${LOST_OUTPUT}` : ending.detail;
    return { ...ending, detail, cable };
}

// A channel's level raised onto its min power, a 0-1 share, while the channel is on.
// A channel that is stopped, at volume 0 or in the off part of an on/off cycle stays at
// its level, so it still goes to zero.
function withMinimum(level, isOn, minimum) {
    return isOn ? minimum + level * (1 - minimum) : level;
}

class TwoBridgeDevice extends DeviceOutput {
    constructor() {
        super('twobridgeSettings', TwoBridgeDevice.defaultSettings);

        this.sink = null;
        this.connecting = false;

        // What ended the last connection, until the next one succeeds: { title, detail,
        // isFinal, cable }, or null. The cable is the USB port's IDs, for Reconnect.
        this.ending = null;
        this.cable = null;

        // Left to B and right to A. For this page only.
        this.swapChannels = false;

        // An E-STOP has ended output on this connection, until Start output plays again
        this.eStopped = false;

        // The box's last report: { version, mode, volumeA, volumeB, supply }
        this.deviceStatus = null;

        // The last command sampled, whose strobe a silent one keeps
        this.lastCommand = null;
    }

    // No max intensities: the box's knobs are the ceiling
    static get defaultSettings() {
        return {
            minimumA: 0, // % of the knob a channel that is on never drops under
            minimumB: 0,
            startRampSeconds: 5, // 0.1-5
            freqBandLow: 100, // Hz: Electron's frequency control, whole
            freqBandHigh: 3000, // Hz
            freqMappingMode: 'fixed', // 'fixed' or 'centered'
            freqCenterWidth: 200, // Hz
            panelCollapsed: true,
        };
    }

    static isSupported() {
        return typeof navigator !== 'undefined' && 'serial' in navigator;
    }

    get inBridge() {
        return this.deviceStatus?.mode === 'bridge';
    }

    get playing() {
        return !!this.sink?.isPlaying;
    }

    // Opens the browser's serial port chooser; must run inside a user gesture.
    connect() {
        return this.open(() => SerialTransport.request());
    }

    // The cable that ended the last connection, found again without the chooser; the
    // chooser if it is not plugged in, or there was none.
    reconnect() {
        const cable = this.ending?.cable;
        return this.open(() => cable ? SerialTransport.reopen(cable) : SerialTransport.request());
    }

    async open(opening) {
        if (!TwoBridgeDevice.isSupported()) {
            throw new Error('Web Serial is not supported in this browser');
        }
        if (this.connected || this.connecting) {
            throw new Error('Already connected. Disconnect first.');
        }

        let transport;
        try {
            transport = await opening();
        } catch (e) {
            if (e.name === 'NotFoundError') {
                throw new Error('No device selected', { cause: e });
            }
            // The port would not open: another tab or program may hold it.
            this.ending = endingOf(e, this.ending?.cable ?? null);
            this.updateStatus('disconnected');
            throw e;
        }

        this.connecting = true;
        this.updateStatus('connecting');

        const cable = transport.info ?? null;
        const sink = new TwoBridge(transport, command => command);
        sink.onStatus = status => this.handleDeviceStatus(status);
        sink.onEnded = (error, loss) => this.handleEnded(error, loss);
        this.sink = sink;

        try {
            await sink.connect();
        } catch (e) {
            // A sink that has ended already has reset this device and said why
            if (this.sink === sink) {
                this.sink = null;
                this.connecting = false;
                this.ending = endingOf(e, cable);
                this.updateStatus('disconnected');
            }
            throw e;
        }
        // The session ended while connecting, and reset this device: it is not connected
        if (this.sink !== sink) {
            throw new Error(TWO_BRIDGE_ERRORS.connectionLost);
        }

        this.connecting = false;
        this.connected = true;
        this.eStopped = false;
        this.cable = cable;
        this.ending = null;
        this.startClock();
        this.updateStatus('connected');
    }

    // Runs the stop sequence, which sends the box back to its menu.
    async disconnect() {
        if (!this.sink) return;
        await this.sink.disconnect();
    }

    // The user's play: opens the gate, with a soft ramp. Frames reach the box once the
    // operator has it in Bridge.
    async start() {
        if (!this.connected || this.playing) return;

        await this.sink.start();
        this.eStopped = false;
        this.rampIn();
        this.updateStatus('connected');
    }

    // The user's stop: SET_POWER 0 0, then ESTOP. The box returns to its menu showing
    // `Host stopped`; Start output, after Bridge is selected again, resumes.
    async emergencyStop() {
        this.ramping = false;

        if (this.sink) {
            // E-STOPPED only for a box the stop reached in Bridge: one playing its own
            // mode is not stopped, and the panel must not say it is
            try {
                const stop = await this.sink.stopOutput();
                if (stop === TWO_BRIDGE_STOPS.stopped) {
                    this.eStopped = true;
                } else if (stop === TWO_BRIDGE_STOPS.unconfirmed) {
                    this.eStopped = true;
                    console.error('TwoBridge emergency stop: no acknowledgement from the box');
                    this.reportError(new Error(
                        'The box did not confirm the E-STOP. Power zero was sent, '
                            + 'but turn its knobs down or switch it off',
                    ));
                } else if (stop === TWO_BRIDGE_STOPS.notInBridge) {
                    this.reportNotStopped();
                }
            } catch (e) {
                console.error('TwoBridge emergency stop failed:', e);
                this.reportError(new Error(
                    `The E-STOP could not reach the box (${describeError(e)}): `
                        + `turn its knobs down or switch it off`,
                    { cause: e },
                ));
            }
        }
        this.updateStatus(this.connected ? 'connected' : 'disconnected');
    }

    // An E-STOP that found the box out of Bridge, where the page does not drive it and the
    // box takes no ESTOP. In its menu nothing plays; in one of its own modes, or with its
    // mode unknown, it may still be playing, and only the box can stop it.
    reportNotStopped() {
        const mode = this.deviceStatus?.mode ?? null;
        if (mode === 'menu') return;
        const message = mode && mode !== 'unknown'
            ? `The box is playing its own ${mode} mode, which the E-STOP here does not stop: `
                + `turn its knobs down or switch it off`
            : 'The box did not say it was in Bridge, so the E-STOP here could not stop it: '
                + 'if it is playing, turn its knobs down or switch it off';
        console.error(`TwoBridge emergency stop: not in Bridge (${mode ?? 'no state'})`);
        this.reportError(new Error(message));
    }

    rampIn() {
        this.startSoftRamp(this.settings.startRampSeconds * 1000);
    }

    // The box always ramps in, on its own start ramp
    rampAfterSilence() {
        this.rampIn();
    }

    // The start ramp in tenths of a second, min power in whole percents, each held to its
    // range; the rest as every device has them
    setSetting(setting, value) {
        const number = Number(value);
        if (setting === 'startRampSeconds') {
            const seconds = Number.isFinite(number) ? number : TwoBridgeDevice.defaultSettings.startRampSeconds;
            this.settings.startRampSeconds = Math.round(Math.min(Math.max(seconds, 0.1), 5) * 10) / 10;
        } else if (setting === 'minimumA' || setting === 'minimumB') {
            this.settings[setting] = Number.isFinite(number) ? Math.round(Math.min(Math.max(number, 0), 100)) : 0;
        } else {
            super.setSetting(setting, value);
            return;
        }
        this.saveSettings();
    }

    handleDeviceStatus(status) {
        const wasInBridge = this.inBridge;
        this.deviceStatus = status;

        // Re-entering Bridge starts at knob volumes of zero; ramp in again from there.
        if (this.playing && this.inBridge && !wasInBridge) {
            this.rampIn();
        }
        this.updateStatus(this.connected ? 'connected' : 'connecting');
    }

    handleEnded(error, loss = null) {
        // A disconnect asked for ends without one, and leaves nothing to show
        if (error) console.error('TwoBridge connection ended:', error, ...(loss ? [loss.kind, loss.cause ?? ''] : []));
        this.ending = error ? endingOf(error, this.cable, loss) : null;
        this.connecting = false;
        this.eStopped = false;
        this.sink = null;
        this.deviceStatus = null;
        this.resetOutput();
    }

    // One sample, sent as it is taken. TwoBridge drops it unless playing in Bridge, writes
    // only what changed and keeps just the newest command while the line is busy.
    tick() {
        if (!this.connected || !this.sink) return;

        // Frames go to the sink while playing even out of Bridge: it drops them, but
        // counts them as heard, so a stay in the box's menu is not taken for a stall.
        // A sample that throws sends power zero in its place: the heartbeat keeps the
        // box's watchdog fed, so a missing frame would leave the last power on.
        if (this.playing) {
            let command;
            try {
                command = this.commandNow();
            } catch (e) {
                console.error('TwoBridge sample error:', e);
                this.reportError(
                    new Error(`Could not read the audio for the TwoBridge (${describeError(e)})`, { cause: e }),
                );
                command = this.silentCommand();
            }
            this.sink.send(command);
        }

        // The heartbeat rides this clock too, so an idle box in a hidden tab still hears
        // from the page every 750 ms. It goes after the frame, never in place of one.
        this.sink.beatIfDue();
    }

    // Power zero on both channels, at the strobe last sent
    silentCommand() {
        return {
            amplitudeA: 0,
            amplitudeB: 0,
            strobeHzA: this.lastCommand?.strobeHzA ?? STROBE_HZ_MIN,
            strobeHzB: this.lastCommand?.strobeHzB ?? STROBE_HZ_MIN,
        };
    }

    // The command for this moment
    commandNow() {
        // Each box channel from its side, swapped if asked; min power, then the ramp, as
        // the host guide orders them (7.2), so the ramp still rises from 0
        const output = this.sampleOutput();
        const left = {
            level: output.levelA,
            on: output.onA,
            hz: output.freqA,
            lower: output.bands.lowA,
            upper: output.bands.highA,
        };
        const right = {
            level: output.levelB,
            on: output.onB,
            hz: output.freqB,
            lower: output.bands.lowB,
            upper: output.bands.highB,
        };
        const [a, b] = this.swapChannels ? [right, left] : [left, right];
        const levelA = withMinimum(a.level, a.on, this.settings.minimumA / 100) * output.ramp;
        const levelB = withMinimum(b.level, b.on, this.settings.minimumB / 100) * output.ramp;

        this.lastCommand = {
            amplitudeA: mapAmplitude(levelA),
            amplitudeB: mapAmplitude(levelB),
            strobeHzA: mapStrobe(a.hz, { lower: a.lower, upper: a.upper }),
            strobeHzB: mapStrobe(b.hz, { lower: b.lower, upper: b.upper }),
        };
        return this.lastCommand;
    }

    getState() {
        return {
            connected: this.connected,
            playing: this.playing,
            version: this.deviceStatus?.version ?? null,
            mode: this.deviceStatus?.mode ?? null,
            volumeA: this.deviceStatus?.volumeA ?? null,
            volumeB: this.deviceStatus?.volumeB ?? null,
            supply: this.deviceStatus?.supply ?? null,
            ramping: this.ramping,
        };
    }
}

// The page's one TwoBridge
const twoBridgeDevice = new TwoBridgeDevice();

export { TwoBridgeDevice, twoBridgeDevice };
