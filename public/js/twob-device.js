// 2B Device Management
// Drives a 2B running the TwoBridge firmware over Web Serial, from the same oscillator
// samples as the Coyote. The link and every safety rule over it (the gate, the
// frame-stall watchdog, the heartbeat and the stop sequence) live in TwoB; what every
// output device shares (settings, soft ramp, clock, reset on disconnect) is
// DeviceOutput, in device-output.js. This class owns the user's start and stop.
//
// Output needs both the operator, who selects Bridge on the box, and the user, who
// presses Start output here. Nothing else starts it: not the box entering Bridge, not a
// reconnect. The E-STOP ends it on the box (back to its menu); a stall or a lost link
// ends it too, and Start output is needed again afterwards.

import { TwoB, SerialTransport, TWO_B_ERRORS } from './twob/two-b.js';
import { mapAmplitude, mapStrobe } from './twob/two-b-protocol.js';

const ERROR_MESSAGES = {
    [TWO_B_ERRORS.pingFailed]: 'The TwoBridge (2B) did not answer. Check that the cable is plugged into the box and that you '
        + 'chose its port. If SELECT was held while it was switched on, it is in flashing mode: switch it off and on.',
    [TWO_B_ERRORS.vendorFirmware]: 'This 2B runs the original firmware. Install the TwoBridge firmware, then connect again.',
    [TWO_B_ERRORS.newerFirmware]: "This 2B's TwoBridge firmware is newer than this page. Reload the page; "
        + "if it still says so, this page doesn't support that firmware yet.",
    [TWO_B_ERRORS.olderFirmware]: "This 2B's TwoBridge firmware is too old for this page. "
        + 'Install the latest TwoBridge firmware, then connect again.',
    [TWO_B_ERRORS.connectionLost]: 'The TwoBridge (2B) disconnected. It stops its output on its own within 2 seconds.'
};

class TwoBDevice extends DeviceOutput {
    constructor() {
        super('twobSettings', TwoBDevice.defaultSettings);

        this.sink = null;
        this.connecting = false;

        // The box's last report: { version, mode, volumeA, volumeB, supply }
        this.deviceStatus = null;

        // Current output, as a percentage of the knob level, and rate in Hz, for the live
        // display; null rates while nothing is sent
        this.currentA = 0;
        this.currentB = 0;
        this.currentHzA = null;
        this.currentHzB = null;
    }

    // No max intensities: the box's knobs are the ceiling
    static get defaultSettings() {
        return {
            freqBandLow: 100,         // Hz: Electron's frequency control, whole
            freqBandHigh: 3000,       // Hz
            freqMappingMode: 'fixed', // 'fixed' or 'centered'
            freqCenterWidth: 200,     // Hz
            softRampEnabled: true,
            softRampDuration: 5000,   // ms
            panelCollapsed: true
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
    async connect() {
        if (!TwoBDevice.isSupported()) {
            throw new Error('Web Serial is not supported in this browser');
        }
        if (this.connected || this.connecting) {
            throw new Error('Already connected. Disconnect first.');
        }

        let transport;
        try {
            transport = await SerialTransport.request();
        } catch (e) {
            if (e.name === 'NotFoundError') {
                throw new Error('No device selected');
            }
            throw e;
        }

        this.connecting = true;
        this.updateStatus('connecting');

        const sink = new TwoB(transport, command => command);
        sink.onStatus = status => this.handleDeviceStatus(status);
        sink.onEnded = error => this.handleEnded(error);
        this.sink = sink;

        try {
            await sink.connect();
        } catch (e) {
            this.sink = null;
            this.connecting = false;
            this.updateStatus('disconnected');
            throw new Error(ERROR_MESSAGES[e.message] || e.message);
        }

        this.connecting = false;
        this.connected = true;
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
        this.rampIfEnabled();
        this.updateStatus('connected');
    }

    // The user's stop: SET_POWER 0 0, then ESTOP. The box returns to its menu showing
    // `Host stopped`; Start output, after Bridge is selected again, resumes.
    async emergencyStop() {
        this.ramping = false;
        this.clearOutput();

        if (this.sink) {
            try {
                await this.sink.stopOutput();
            } catch (e) {
                console.error('2B emergency stop failed:', e);
            }
        }
        this.updateStatus(this.connected ? 'connected' : 'disconnected');
    }

    rampIfEnabled() {
        if (this.settings.softRampEnabled) {
            this.startSoftRamp();
        } else {
            this.ramping = false;
        }
    }

    handleDeviceStatus(status) {
        const wasInBridge = this.inBridge;
        this.deviceStatus = status;

        // Re-entering Bridge starts at knob volumes of zero; ramp in again from there.
        if (this.playing && this.inBridge && !wasInBridge) {
            this.rampIfEnabled();
        }
        this.updateStatus(this.connected ? 'connected' : 'connecting');
    }

    handleEnded(error) {
        const wasConnected = this.connected;

        this.connecting = false;
        this.sink = null;
        this.deviceStatus = null;
        this.clearOutput();
        this.resetOutput();

        if (wasConnected && error) {
            this.reportError(new Error(ERROR_MESSAGES[error] || error));
        }
    }

    // One sample, sent as it is taken. TwoB drops it unless playing in Bridge, writes
    // only what changed and keeps just the newest command while the line is busy.
    tick() {
        if (!this.connected || !this.sink) return;

        // The heartbeat rides this clock too, so an idle box in a hidden tab still hears
        // from the page every 750 ms.
        this.sink.beatIfDue();

        // Frames go to the sink while playing even out of Bridge: it drops them, but
        // counts them as heard, so a stay in the box's menu is not taken for a stall.
        if (!this.playing) {
            this.clearOutput();
            return;
        }

        const output = this.sampleOutput();
        const levelA = output.ampA;
        const levelB = output.ampB;

        const command = {
            amplitudeA: mapAmplitude(levelA),
            amplitudeB: mapAmplitude(levelB),
            strobeHzA: mapStrobe(output.freqA, { lower: output.bands.lowA, upper: output.bands.highA }),
            strobeHzB: mapStrobe(output.freqB, { lower: output.bands.lowB, upper: output.bands.highB })
        };
        this.sink.send(command);

        if (!this.inBridge) {
            this.clearOutput();
            return;
        }
        this.currentA = Math.round(levelA * 100);
        this.currentB = Math.round(levelB * 100);
        this.currentHzA = command.strobeHzA;
        this.currentHzB = command.strobeHzB;
    }

    clearOutput() {
        this.currentA = 0;
        this.currentB = 0;
        this.currentHzA = null;
        this.currentHzB = null;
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
            outputA: this.currentA,
            outputB: this.currentB,
            rateA: this.currentHzA,
            rateB: this.currentHzB,
            ramping: this.ramping
        };
    }
}

window.TwoBDevice = TwoBDevice;
window.twoBDevice = new TwoBDevice();
