/*
 * Plays a script file on this page, as its driver: each channel's steps at their times,
 * sent on to riders as the driver's own changes. A rider playing on their own (solo)
 * plays one the same way, for themselves.
 */

import { MODE_DEPENDENT_FIELDS, modeDefaults } from '/shared/am-modes.js';
import {
    CHANNEL_LIMITS,
    freqAfterSteps,
    honoursStopAtTarget,
    RAMP_STEPS_PER_SECOND,
    rampReached,
    shownFreq,
    volumeAfterSteps,
} from '/shared/limits.js';
import { usesProMode } from '/shared/pro-mode.js';
import { readScript } from '/shared/script-reader.js';
import { convertSS4 } from '/shared/ss4.js';
import { features } from '../page-settings.js';
import { togglePromode } from '../pro-mode.js';
import * as channelUpdates from './channel-updates.js';
import * as channels from './channels.js';
import { advertisedModes, liveMode } from './live-mode.js';
import { transientMessage } from './session.js';

const { applyChanges, executePain, painRunning } = channels;

// A page can hold an older cached channels.js, from before a fade to stop was channel
// state: it has no fadeToStop, and its applyChanges takes fromSilence where options go
// now. With it, steps and fades go through the channel's Apply button, as they did then.
const LEGACY_CHANNELS = typeof channels.fadeToStop !== 'function';

// A pause fades from full volume to silence in this long; a resume fades back up at the
// same rate. Its rate, 100 / PAUSE_RAMP_SECS, has to be within the ramp rate's range,
// 0-10, or it is clamped to 10 on every page: 5 s here took 10 s.
const PAUSE_RAMP_SECS = 10;

const CHANNELS = ['left', 'right', 'pain-left', 'pain-right', 'bottle'];
const SCRIPT_INTERVAL = 250; // ms
const SERVER_MODE_REASON = 'the server does not play Relative yet';
// A solo page plays only for itself, so it plays a file in every mode the page plays. A
// cached channel-updates.js from before modes has no list, and plays Fixed alone.
const SOLO_AM_MODES = Object.freeze([...(channelUpdates.PLAYS_AM_MODES ?? ['fixed'])]);
const SOLO_MODE_REASON = "this page does not play this file's AM mode";

/**
 * A step's channel as it stands ms after the step: its volume and frequency moved along
 * its ramps as a player moves them, a tenth of the rate 10 times a second at full
 * precision, and a ramp that has ended stopped. The server catches a rider who joins
 * late up the same way.
 * The frequency comes back to 0.1 Hz, as the field shows it.
 */
export function stepAfter(message, ms) {
    const out = { ...message };
    const steps = Math.floor(Math.max(0, ms) / 1000 * RAMP_STEPS_PER_SECOND);
    if (steps === 0) return out;
    const volume = parseFloat(out['volume']);
    const target = parseFloat(out['rampTarget']);
    const rate = clamp(parseFloat(out['rampRate']) || 0, CHANNEL_LIMITS.rampRate);
    if (rate > 0 && Number.isFinite(volume) && Number.isFinite(target)) {
        out['volume'] = volumeAfterSteps(volume, target, rate, steps);
        if (rampReached(out['volume'], target)) {
            out['volume'] = target;
            out['rampRate'] = 0;
        }
    }
    const freq = parseFloat(out['freq']);
    const freqRate = clamp(parseFloat(out['freqRampRate']) || 0, CHANNEL_LIMITS.freqRampRate);
    if (freqRate !== 0 && Number.isFinite(freq)) {
        const unbounded = freqAfterSteps(freq, freqRate, steps);
        const reached = clamp(unbounded, CHANNEL_LIMITS.freq);
        if (reached !== unbounded) out['freqRampRate'] = 0;
        out['freq'] = shownFreq(reached);
    }
    return out;
}

function clamp(value, [min, max]) {
    return Math.min(max, Math.max(min, value));
}

function transportOptions(message) {
    return {
        stopAtTarget: honoursStopAtTarget(message),
        amFollowsRamp: message?.['amFollowsRamp'] === true,
    };
}

function formatTime(seconds) {
    let minutes = Math.floor(seconds / 60);
    let secs = Math.floor(seconds % 60);
    if (minutes < 0) minutes = 0;
    if (secs < 0) secs = 0;
    return `${minutes}:${secs < 10 ? '0' : ''}${secs}`;
}

function showLoadError(reason) {
    $('#status-message').append($('<p></p>').text(reason));
}

// ---------------------------------------------------------------------------

export class ScriptPlayer {
    #session;
    #bottle;
    #script = {};
    #scriptLoaded = false;
    #scriptDuration = 0;
    #firstStepStamp = 0;
    #scriptTimer = 0;
    #applysteps = true;
    /** The timer that lets steps apply again once Play's fade up has ended */
    #holdTimer = null;
    /** The steps whose own ramps carry on after Play's fade up, by channel */
    #resumedRamps = {};
    /** A stop the script player itself sends is not a user's STOP pausing it */
    #suppressPauseOnStop = false;
    #channelPos = {};
    #positionDragging = false;
    /** The step timer, while playing */
    #interval;

    constructor(session, bottle) {
        this.#session = session;
        this.#bottle = bottle;
        this.#resetChannelPositions();
    }

    /**
     * A STOP, by button or Escape, pauses a playing script. It stopped only the
     * channels, and the script's next step started them again, for every rider. Play
     * resumes it.
     */
    pauseOnStop() {
        $(window).on('stopped-left stopped-right', () => {
            if (this.#suppressPauseOnStop) return;
            if (this.#interval !== undefined) this.#stop(false);
        });
    }

    #resetChannelPositions() {
        this.#channelPos = {};
        CHANNELS.forEach((ch) => this.#channelPos[ch] = 0);
    }

    #start(ramp_up = true) {
        if (this.#interval === undefined) {
            $('#playPauseButton').attr('title', 'Pause');
            $('#rider-bottle-countdown-container').show();
            // The script's steps wait for the fade back up: applied before it ends, the
            // step's volume cut it short with a jump
            const rampSecs = this.#resumeScriptVolume();
            if (ramp_up) this.#applysteps = false;
            // (and a tick of the 100 ms ramp more, so the fade has surely ended). The
            // timer of an earlier Play is cleared: left, it let steps apply in the middle
            // of this one's fade, which they cut short with a jump.
            clearTimeout(this.#holdTimer);
            this.#holdTimer = setTimeout(() => {
                this.#holdTimer = null;
                this.#applysteps = true;
                this.#continueResumedRamps();
            }, rampSecs * 1000 + 200);
            this.#interval = setInterval(() => this.#tick(), SCRIPT_INTERVAL);
        }
    }

    // The channel's step in effect at the script's time: the last one already due, or
    // before the first, the first. Its position is no guide: after a step it points at
    // the next, after a seek at the one in effect.
    #stepInEffect(ch) {
        const steps = this.#script[ch];
        if (!Array.isArray(steps) || steps.length === 0) return undefined;
        let current = steps[0];
        for (const step of steps) {
            if (step['stamp'] !== undefined && step['stamp'] <= this.#scriptTimer) current = step;
            else break;
        }
        return current;
    }

    // Fades each channel from where it is to where its step has got to, and returns how
    // many seconds the longer fade takes. A step with a ramp of its own carries on with
    // it once the fade has ended: Play inside a fade from 80 to 20, paused at 30, faded
    // back up to 80, the step's start, and stayed there until the next step.
    #resumeScriptVolume() {
        const rate = 100 / PAUSE_RAMP_SECS;
        let secs = 0;
        this.#resumedRamps = {};
        ['left', 'right'].forEach((ch) => {
            // A channel with no steps has nothing to fade up to; reading the missing step
            // threw, and Play did nothing. Nor does a step that sets no volume.
            const step = this.#stepInEffect(ch);
            if (!step || !step['message'] || step['message']['volume'] === undefined) return;
            // A channel stopped meanwhile, by STOP, fades in from silence: left alone it
            // stayed silent until the script's next step for it
            const playing = this.#session.playing[ch];
            const current_vol = playing ? parseFloat($(`#${ch}-channel-column input[name=volume]`).val()) || 0 : 0;
            // Where the step has got to now, and where it will have got to once the fade
            // up to there ends
            const since = this.#scriptTimer - (step['stamp'] || 0);
            let at = stepAfter(step['message'], since);
            const fadeSecs = Math.abs(parseFloat(at['volume']) - current_vol) / rate || 0;
            at = stepAfter(step['message'], since + fadeSecs * 1000);
            // A stopped channel whose step fades to a stop, and has got to its target,
            // stays stopped: faded up to it, it played on at the target for every rider
            if (
                !playing && transportOptions(step['message']).stopAtTarget &&
                rampReached(at['volume'], at['rampTarget'])
            ) return;
            if (at['rampRate'] > 0) this.#resumedRamps[ch] = step;
            if (playing && Number(at['volume']) === current_vol) {
                // A seek into a step of another mode plays it in its mode now, not at the
                // next tick
                const otherMode = step['amMode'] !== undefined && typeof channels.soundingMode === 'function' &&
                    channels.soundingMode(ch) !== step['amMode'];
                if (this.#resumedRamps[ch] || otherMode) {
                    this.#applyStep(
                        ch,
                        { ...at, volume: current_vol },
                        transportOptions(step['message']),
                        step['amMode'],
                    );
                }
                delete this.#resumedRamps[ch];
                return;
            }
            secs = Math.max(secs, Math.abs(parseFloat(at['volume']) - current_vol) / rate || 0);
            this.#applyStep(
                ch,
                { ...at, rampTarget: at['volume'], rampRate: rate, volume: current_vol },
                { amFollowsRamp: true },
                step['amMode'],
            );
        });
        return secs;
    }

    // Once Play's fade up has ended, each step with a ramp of its own carries on with it,
    // from where the fade left the channel, unless the script has gone on to its next step
    #continueResumedRamps() {
        Object.entries(this.#resumedRamps).forEach(([ch, step]) => {
            if (this.#stepInEffect(ch) !== step) return;
            const at = stepAfter(step['message'], this.#scriptTimer - (step['stamp'] || 0));
            if (!(at['rampRate'] > 0)) return;
            this.#applyStep(
                ch,
                { ...at, volume: $(`#${ch}-channel-column input[name=volume]`).val() },
                transportOptions(step['message']),
                step['amMode'],
            );
        });
        this.#resumedRamps = {};
    }

    #stop(ramp_down = true, stop_pain = ramp_down) {
        if (this.#interval !== undefined) {
            clearInterval(this.#interval);
            this.#interval = undefined;
            clearTimeout(this.#holdTimer);
            this.#holdTimer = null;
            this.#resumedRamps = {};
            $('#playPauseButton').attr('title', 'Play');
            $('#rider-bottle-countdown-container').hide();

            // Fades out the channels that are playing. Applying a stopped one would start
            // it, at its old volume, to fade it out from there; so would one whose
            // oscillator only a pain sequence runs, once the sequence ended.
            if (ramp_down) {
                ['left', 'right'].forEach((ch) => {
                    const $channelCol = $(`#${ch}-channel-column`);
                    // A pain sequence running on the channel, from a step, is stopped
                    // with it, here and for riders, by its STOP: it shocked on through a
                    // Pause or a Cancel, and its channel came back at its old volume
                    // after. Play fades a stopped channel in from silence.
                    if (stop_pain && painRunning(ch)) {
                        $channelCol.find('.stop-btn').trigger('click');
                        return;
                    }
                    if (!this.#session.playing[ch]) return;
                    if (LEGACY_CHANNELS) {
                        $channelCol.find('input[name=ramp-target]').val(0);
                        $channelCol.find('input[name=ramp-rate]').val(100 / PAUSE_RAMP_SECS);
                        $channelCol.find('.apply-btn').trigger('click');
                    } else {
                        channels.fadeToStop(ch, 100 / PAUSE_RAMP_SECS);
                    }
                });
            }
        }
    }

    /** Whether a loaded file owns a channel's mode */
    owns(channel) {
        return this.#scriptLoaded && Array.isArray(this.#script[channel]) && this.#script[channel].length > 0;
    }

    /** The modes a loaded file's channel steps play in */
    stepModes() {
        if (!this.#scriptLoaded) return [];
        const modes = new Set();
        for (const ch of ['left', 'right']) {
            for (const step of this.#script[ch] ?? []) {
                if (step?.amMode !== undefined) modes.add(step.amMode);
            }
        }
        return [...modes];
    }

    /** Whether a file is loaded */
    hasLoaded() {
        return this.#scriptLoaded;
    }

    #stopChannelNow(channel) {
        if (typeof channels.stopChannel === 'function') channels.stopChannel(channel);
        this.#suppressPauseOnStop = true;
        try {
            $(window).trigger(`stopped-${channel}`);
        } finally {
            this.#suppressPauseOnStop = false;
        }
    }

    #clearTimers() {
        if (this.#interval !== undefined) {
            clearInterval(this.#interval);
            this.#interval = undefined;
            $('#playPauseButton').attr('title', 'Play');
            $('#rider-bottle-countdown-container').hide();
        }
        clearTimeout(this.#holdTimer);
        this.#holdTimer = null;
        this.#resumedRamps = {};
    }

    #clearScript() {
        this.#script = {};
        this.#scriptLoaded = false;
        this.#scriptDuration = 0;
        this.#firstStepStamp = 0;
        this.#scriptTimer = 0;
        this.#resetChannelPositions();
    }

    /** Clears the script and its timers; channels in another mode stop and take liveMode() */
    unload() {
        this.#clearTimers();
        if (typeof channels.setFormMode === 'function' && typeof channels.formMode === 'function') {
            ['left', 'right'].forEach((ch) => {
                const live = liveMode();
                if (channels.formMode(ch) !== live) {
                    this.#stopChannelNow(ch);
                    channels.setFormMode(ch, live, { convert: true });
                }
            });
        }
        this.#clearScript();
    }

    /** Unloads the file the server can no longer play: the script bar and riders show none */
    drop() {
        if (!this.#scriptLoaded) return;
        this.unload();
        $('.show-not-playing').show();
        $('.show-playing').hide();
        $('#progressBar').css('width', '0%');
        $('#progressHandle').css('left', '0%');
        this.#session.socket.emit('setFilePlaying', {
            sessId: this.#session.sessId,
            driverToken: this.#session.driverToken,
            filePlaying: '',
            fileDriver: '',
            duration: 0,
        });
    }

    // Ends or cancels the loaded file: cross-mode channels stop at once and take the
    // instance's mode, same-mode channels fade to stop as a Pause does
    #finishFile(cancel) {
        if (typeof channels.setFormMode === 'function' && typeof channels.formMode === 'function') {
            ['left', 'right'].forEach((ch) => {
                const live = liveMode();
                if (channels.formMode(ch) !== live) {
                    this.#stopChannelNow(ch);
                    channels.setFormMode(ch, live, { convert: true });
                }
            });
        }
        this.#stop(true, cancel);
        this.#clearTimers();
        this.#clearScript();
    }

    #updateScriptTimes() {
        // Held at the end while steps held for the fade up wait to be applied
        const currentTime = Math.min(
            this.#scriptDuration / 1000,
            parseInt(this.#scriptTimer / 1000) - this.#firstStepStamp / 1000,
        );
        const remainingTime = Math.max(0, this.#scriptDuration / 1000 - currentTime);
        $('#time-info').text(`${formatTime(currentTime)} / ${formatTime(remainingTime)}`);
    }

    #resumeAtPosition(msecs, ramp_up = true) {
        const script = this.#script;
        this.#stop(false);
        CHANNELS.forEach((ch) => {
            if (script[ch] === undefined) {
                return;
            }

            this.#channelPos[ch] = 0;
            for (let ch_pos = 0; script[ch][ch_pos] !== undefined; ch_pos++) {
                if (window.console) {
                    console.log('ch_pos=%d, channel=%s, step=%o, msecs=%d', ch_pos, ch, script[ch][ch_pos], msecs);
                }
                if (script[ch][ch_pos]['stamp'] !== undefined && script[ch][ch_pos]['stamp'] <= msecs) {
                    this.#channelPos[ch] = ch_pos;
                }
                else {
                    break;
                }
            }

            // We only want left & right to start with the previous step, the rest should start with the next future step:
            if (ch !== 'left' && ch !== 'right') {
                this.#channelPos[ch]++;
            }

            if (window.console) {
                try {
                    console.log(
                        'Channel %s at %d.  Position %d, next stamp %d',
                        ch,
                        msecs,
                        this.#channelPos[ch],
                        script[ch][this.#channelPos[ch]]['stamp'],
                    );
                } catch (e) {
                    // past the script's last step there is no next stamp to show
                }
            }
        });
        this.#scriptTimer = msecs;
        this.#start(ramp_up);
    }

    #tick() {
        const script = this.#script;
        if (!script) {
            return;
        }
        this.#scriptTimer += SCRIPT_INTERVAL;
        if (this.#applysteps) {
            CHANNELS.forEach((ch) => {
                const ch_pos = this.#channelPos[ch];
                if (
                    script[ch] !== undefined && script[ch][ch_pos] !== undefined &&
                    script[ch][ch_pos]['stamp'] !== undefined && script[ch][ch_pos]['stamp'] <= this.#scriptTimer
                ) {
                    const step = script[ch][ch_pos];
                    this.#channelPos[ch]++;
                    this.#applyStep(ch, step['message'], transportOptions(step['message']), step['amMode']);
                }
            });
        }
        const percent = Math.min(
            100,
            ((this.#scriptTimer - this.#firstStepStamp) / this.#scriptDuration * 100).toFixed(0),
        );
        // The script ends once its steps are all applied: those held for the fade up after
        // Play are applied when it ends, so a script that ends during it waits for them
        if (percent >= 100 && this.#applysteps && !this.#stepsDue()) {
            $('.show-not-playing').show();
            $('.show-playing').hide();
            $('#progressBar').css('width', '0%');
            $('#progressHandle').css('left', '0%');
            // A pain sequence its last step started plays out, and the channel fades
            // after it
            this.#finishFile(false);
            this.#session.socket.emit('setFilePlaying', {
                sessId: this.#session.sessId,
                driverToken: this.#session.driverToken,
                filePlaying: '',
                fileDriver: '',
                duration: 0,
            });
        } else {
            $('#progressBar').css('width', `${percent}%`);
            $('#progressHandle').css('left', `${percent}%`);
        }
        this.#updateScriptTimes();
    }

    // Whether a channel has a step due that is not applied yet
    #stepsDue() {
        return CHANNELS.some((ch) => {
            const step = this.#script[ch]?.[this.#channelPos[ch]];
            return step !== undefined && step['stamp'] !== undefined && step['stamp'] <= this.#scriptTimer;
        });
    }

    #applyStep(channel, step, options, amMode) {
        const { sessId, driverToken } = this.#session;
        if (window.console) console.log('Step %s: %o', channel, step);
        const chmatch = channel.match(/^pain-(left|right)/);
        if (chmatch) {
            executePain(chmatch[1], step);
            step['sessId'] = sessId;
            step['driverToken'] = driverToken;
            this.#session.emitNow(channel, step);
        } else if (channel === 'bottle' && step['bottleDuration']) {
            const secs = parseInt(step['bottleDuration']) || 0;
            this.#session.emitNow('triggerBottle', { sessId, driverToken, bottleDuration: secs });
            this.#bottle.countdown(secs);
        } else {
            if (amMode !== undefined && typeof channels.setFormMode === 'function') {
                channels.setFormMode(channel, amMode, { convert: false });
            }
            // A recorded STOP stops the channel rather than starting it at its values
            if (step['active'] === false) {
                this.#stopChannelNow(channel);
                return;
            }
            // These fields may not be in all json files.  If they're not there, set them to their inactive defaults:
            if (step['amType2'] === undefined) step['amType2'] = 'none';
            if (step['tOn'] === undefined) step['tOn'] = 0.1;
            if (step['tOff'] === undefined) step['tOff'] = 0;
            if (step['freqRampRate'] === undefined) step['freqRampRate'] = 0;

            const $channelCol = $(`#${channel}-channel-column`);
            if (step['volume'] !== undefined) $channelCol.find('input[name="volume"]').val(step['volume']);
            if (step['freq'] !== undefined) $channelCol.find('input[name="frequency"]').val(step['freq']);
            if (step['amType'] !== undefined) {
                $channelCol.find('select[name="am-type"]').val(step['amType']).selectmenu('refresh');
            }
            if (step['amDepth'] !== undefined) $channelCol.find('input[name="am-depth"]').val(step['amDepth']);
            if (step['amFreq'] !== undefined) $channelCol.find('input[name="am-frequency"]').val(step['amFreq']);
            if (step['amType2'] !== undefined) {
                $channelCol.find('select[name="am2-type"]').val(step['amType2']).selectmenu('refresh');
            }
            if (step['amDepth2'] !== undefined) $channelCol.find('input[name="am2-depth"]').val(step['amDepth2']);
            if (step['amFreq2'] !== undefined) $channelCol.find('input[name="am2-frequency"]').val(step['amFreq2']);
            if (step['fmType'] !== undefined) {
                $channelCol.find('select[name="fm-type"]').val(step['fmType']).selectmenu('refresh');
            }
            if (step['fmDepth'] !== undefined) $channelCol.find('input[name="fm-depth"]').val(step['fmDepth']);
            if (step['fmFreq'] !== undefined) $channelCol.find('input[name="fm-frequency"]').val(step['fmFreq']);
            if (step['rampTarget'] !== undefined) $channelCol.find('input[name="ramp-target"]').val(step['rampTarget']);
            if (step['rampRate'] !== undefined) $channelCol.find('input[name="ramp-rate"]').val(step['rampRate']);
            if (step['freqRampRate'] !== undefined) {
                $channelCol.find('input[name="freq-ramp-rate"]').val(step['freqRampRate']);
            }
            if (step['tOn'] !== undefined) $channelCol.find('input[name="ton"]').val(step['tOn']);
            if (step['tOff'] !== undefined) $channelCol.find('input[name="toff"]').val(step['tOff']);
            if (step['tAtt'] !== undefined) $channelCol.find('input[name="tatt"]').val(step['tAtt']);
            if (LEGACY_CHANNELS) {
                $channelCol.find('.apply-btn').trigger('click');
            } else {
                applyChanges(channel, options);
                $(window).trigger(`applied-${channel}`, [options]);
            }
        }
    }

    // -----------------------------------------------------------------------

    /** Shows the script bar and wires its file picker, Cancel, Play/Pause and seeking */
    initControls() {
        const socket = this.#session.socket;
        const { sessId } = this.#session;
        $('.save-load-bar').show();

        $('#cancel-script').on('click', () => {
            try {
                this.#finishFile(true);
                $('.show-not-playing').show();
                $('.show-playing').hide();
                transientMessage('Cancelled script');
                socket.emit('setFilePlaying', {
                    sessId,
                    driverToken: this.#session.driverToken,
                    filePlaying: '',
                    fileDriver: '',
                    duration: 0,
                });
            } catch (e) {
                if (window.console) console.log('Error cancelling script: %o', e);
                $('#status-message').append(`<p>Error cancelling script</p>`);
            }
        });

        const player = this;
        $('#load-file-picker').on('change', function () {
            if (this.files && this.files[0]) {
                const filename = this.files[0].name;
                let filetype = 'electron';
                if (features.promode && filename.match(/\.(SmrtStm4|ss4)$/)) {
                    filetype = 'ss4';
                }
                const reader = new FileReader();
                reader.onload = (event) => player.#load(filename, filetype, event.target.result);
                reader.readAsText(this.files[0]);
            }
        });

        $('#playPauseButton').on('click', () => {
            if (this.#interval !== undefined) { // is playing
                this.#stop();
            } else {
                this.#start();
            }
        });

        $('#progressHandle').on('mousedown', () => {
            this.#positionDragging = true;
            this.#stop(false);
        });

        $(document).on('mousemove', (e) => {
            if (!this.#positionDragging) return;

            const containerRect = $('.progress-container')[0].getBoundingClientRect();
            let newX = e.clientX - containerRect.left;
            newX = Math.max(0, Math.min(newX, containerRect.width)); // Clamp within container

            const percent = (newX / containerRect.width) * 100;
            $('#progressBar').css('width', `${percent}%`);
            $('#progressHandle').css('left', `${percent}%`);

            // Update time display while dragging
            if (!isNaN(this.#scriptDuration)) {
                this.#scriptTimer = (newX / containerRect.width) * this.#scriptDuration;
                this.#updateScriptTimes();
            }
        });

        $(document).on('mouseup', () => {
            if (!this.#positionDragging) return;
            this.#positionDragging = false;
            this.#resumeAtPosition(this.#scriptTimer);
        });
    }

    // A file's text, read: parsed by the shared reader, and started only once accepted
    #load(filename, filetype, text) {
        const { sessId } = this.#session;
        try {
            let input = text;
            switch (filetype) {
                case 'ss4': {
                    const converted = convertSS4(text, window.DOMParser);
                    if (!converted.ok) {
                        showLoadError(converted.reason);
                        return false;
                    }
                    input = converted.script;
                    break;
                }
                case 'electron':
                    break;
                default:
                    throw 'Invalid file type';
            }
            const result = readScript(input);
            if (!result.ok) {
                showLoadError(result.reason);
                return false;
            }
            const solo = this.#session.mode === 'play' && this.#session.sessId === 'solo';
            const pageModes = SOLO_AM_MODES;
            const serverModes = solo ? null : advertisedModes();
            let refusal = null;
            for (const ch of CHANNELS) {
                for (const step of result.script[ch] ?? []) {
                    const mode = step.amMode;
                    if (solo) {
                        if (!pageModes.includes(mode)) refusal = SOLO_MODE_REASON;
                    } else {
                        if (!serverModes.includes(mode)) refusal = SERVER_MODE_REASON;
                        else if (!pageModes.includes(mode)) refusal = SOLO_MODE_REASON;
                    }
                    if (refusal) break;
                }
                if (refusal) break;
            }
            if (refusal) {
                showLoadError(refusal);
                return false;
            }
            if (filetype === 'ss4') {
                $('.promode').slideDown(); // Ensure SS4 controls are visible, but don't update user's promode setting
            }

            const { script, meta } = result;
            let fileDriver = '';
            if (meta.driverName) {
                fileDriver = meta.driverName.replace(/[^A-Za-z0-9' !@.^&-]/g, '');
                transientMessage(`Loaded file is by driver "${fileDriver}"`);
            }
            if (meta.driverComments) {
                transientMessage(`File comments: ${meta.driverComments.slice(0, 100)}`);
            }

            let scriptUsesPromode = false;
            try {
                CHANNELS.forEach((ch) => {
                    if (script[ch] !== undefined) {
                        script[ch].forEach((step) => {
                            if (usesProMode(step['message'])) {
                                scriptUsesPromode = true;
                            }
                        });
                    }
                });
            } catch (e) {
                if (window.console) console.log('Parse error: %o', e);
                $('#status-message').append(`<p>Error parsing script file</p>`);
            }
            togglePromode(scriptUsesPromode);

            if (this.#scriptLoaded) this.unload();
            // A file owns its channels' modes from now on: a channel whose first step
            // is in another mode stops first, stamped with the mode it was in
            ['left', 'right'].forEach((ch) => {
                const first = script[ch]?.[0];
                if (!first) return;
                const stepMode = first.amMode;
                const formBefore = typeof channels.formMode === 'function' ? channels.formMode(ch) : stepMode;
                if (formBefore !== stepMode) this.#stopChannelNow(ch);
                // Each channel's form starts in its first step's mode, so the fade up to that
                // step plays in it: in the page's mode, it played there until the first tick,
                // then stopped and faded into the step's
                if (typeof channels.setFormMode === 'function') channels.setFormMode(ch, stepMode, { convert: false });
                if (first.message && typeof first.message === 'object') {
                    const defaults = modeDefaults(stepMode);
                    for (const field of MODE_DEPENDENT_FIELDS) {
                        if (first.message[field] === undefined || first.message[field] === null) {
                            first.message[field] = defaults[field];
                        }
                    }
                }
            });

            // Set the script time to 1000ms prior to the first action, otherwise the thing could sit there for minutes after loading before
            // anything happens.
            this.#script = script;
            this.#scriptLoaded = true;
            this.#scriptTimer = result.firstStamp;
            this.#firstStepStamp = result.firstStamp;
            this.#scriptDuration = result.duration;
            if (window.console) {
                console.log('firstStepStamp=%d, scriptDuration=%d', this.#firstStepStamp, this.#scriptDuration);
            }

            this.#session.socket.emit('setFilePlaying', {
                sessId,
                driverToken: this.#session.driverToken,
                filePlaying: filename,
                fileDriver,
                duration: this.#scriptDuration,
            });
            $('.show-not-playing').hide();
            $('.show-playing').show();
            this.#resetChannelPositions();
            this.#start(false);
            return true;
        } catch (e) {
            if (window.console) console.log('Parse error: %o', e);
            $('#status-message').append(`<p>Error parsing script file</p>`);
            return false;
        }
    }
}
