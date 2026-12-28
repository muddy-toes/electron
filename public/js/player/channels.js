/*
 * The channels' controls and their audio: Apply and STOP, Enter and Escape, the
 * volume and frequency ramps, the on/off cycle, and the pain tool's shocks. The
 * oscillators are audio.js's.
 */

import {
    DEFAULT_AM_MODE,
    amOn,
    appliedDepths,
    convertDepths,
    modeOf,
    modeSpec,
    normalizeDepth,
} from '/shared/am-modes.js';
import {
    CHANNEL_LIMITS,
    CONTROLS,
    freqAfterSteps,
    PAIN_LIMITS,
    rampReached,
    volumeAfterSteps,
} from '/shared/limits.js';
import { onOffCycleRuns } from '/shared/pro-mode.js';
import { loadPromode, proModeField } from '../pro-mode.js';
import { makeSelectMenus } from '../select-menus.js';
import { AM_WIRING, PLAYABLE_AM_MODES } from './am-wiring.js';
import { initControlGroups, refreshControlGroups } from './control-groups.js';
import { showPlaying } from './phone-layout.js';
import {
    fadeOutAndStop,
    fModL,
    fModR,
    leftOsc,
    modL,
    modL2,
    modR,
    modR2,
    rampGain,
    rampVolume,
    resumeModeFade,
    rightOsc,
    setGainNow,
    startModeFade,
    stopNow,
} from './audio.js';

export { PLAYABLE_AM_MODES };

let currentPainToolChannel;
// Whether a pain sequence is running, per channel: one channel's shocks do not hold
// up the other's
const painInProgress = { left: false, right: false };
// The pending shock timeouts of a pain sequence, per channel, so a stop can cancel them
const painTimeouts = { left: [], right: [] };
const tAtt = { left: 0.1, right: 0.1 };
const tOn = { left: 0.1, right: 0.1 };
const tOff = { left: 0.0, right: 0.0 };
const onOffTimeouts = { left: null, right: null };
const onOffPhase = { left: 'on', right: 'on' };
// How fast the on/off cycle's off phase silences a channel: quick, without a click
const OFF_FADE_SECS = 0.005;
// How long a channel takes to fade in when started without an attack time to use
const START_FADE_SECS = 0.5;
// Whether Apply was used on a channel during its pain sequence, to apply at its end
const appliedDuringPain = { left: false, right: false };
// Each channel's form as last applied, kept up to date by the ramps, which write
// their progress to it: what the channel plays, and what riders were sent
const lastApplied = { left: null, right: null };
// A fade to stop applied with its volume already at its target, and no ramp to run: it
// stops at the next ramp step, as the server's catch-up has it stopped
const stopAtNextStep = { left: false, right: false };
// Where each channel's mode fade was when a pain sequence took it over, until the
// channel next starts: the sequence holds it full, and the start resumes the fade from
// here rather than skip what was left of it
const modeFadeBeforePain = { left: null, right: null };
// Each channel's mode as it last sounded, and the wiring currently in place
const soundingModes = { left: null, right: null };
const wiredModes = { left: DEFAULT_AM_MODE, right: DEFAULT_AM_MODE };

// object to store the latest ramp information that was applied
const rampInfo = {
    left: {
        target: 50,
        rate: 0,
    },
    right: {
        target: 50,
        rate: 0,
    },
};

const freqRampInfo = {
    left: {
        rate: 0,
    },
    right: {
        rate: 0,
    },
};

// Each channel's true volume and frequency while a ramp runs, before the fields'
// rounding: a slow ramp would freeze if every tick read back the rounded display.
// Each ramp counts its steps from the value it started at, as the server and the script
// player count them, so all three end it at the same step.
const rampValues = {
    left: { volume: newRamp(0, ''), frequency: newRamp(0, '') },
    right: { volume: newRamp(0, ''), frequency: newRamp(0, '') },
};

function newRamp(from, shown) {
    return { from, steps: 0, value: from, shown };
}

// ---------------------------------------------------------------------------

/** Sets up the channels' controls and starts the ramps; once the page is ready */
export function initChannels() {
    // init all the different UI elements
    initSpinners();
    initSliders();
    initStopButtons();
    makeSelectMenus($('select.selectmenu'));
    initControlGroups();

    loadPromode();

    // register UI events
    addListenerToApply('left', leftOsc, modL, fModL, modL2);
    addListenerToApply('right', rightOsc, modR, fModR, modR2);

    initPainTool('left');
    initPainTool('right');

    $('#clear-steps-help').on('click', () => {
        const dialog = $('#clear-steps-help-dialog').dialog({
            autoOpen: true,
            width: 600,
            modal: true,
            buttons: {
                Close() {
                    dialog.dialog('close');
                },
            },
        });
    });

    // Escape stops both channels, wherever focus is. Enter applies both, from the channel
    // controls or with nothing focused: in the session settings, a dialog or a device
    // panel, and on any button, Enter is that element's own, and it used to send both
    // channels, as the form stood, to every rider.
    $('body').on('keyup', (e) => {
        if (e.key === 'Escape') {
            $('.channel-column .stop-btn').trigger('click');
        } else if (e.key === 'Enter' && enterApplies(e.target)) {
            $('.channel-column .apply-btn').trigger('click');
        }
    });

    // monitor volume ramps every 100 ms
    setInterval(() => {
        ['left', 'right'].forEach((channelName) => {
            // Each channel apart: an error in one, as from a field that is not a number,
            // froze the other's ramps with it
            try {
                stepRamps(channelName);
            } catch (e) {
                if (window.console) console.log('Ramp on %s failed: %o', channelName, e);
            }
        });
    }, 100);
}

// The true value of a ramp field, before its display rounding. A form edit the page did
// not make (a field typed in while the ramp runs) resets it, as it always restarted it.
function rampValue(channelName, key, $field) {
    const shown = $field.val();
    if (rampValues[channelName][key].shown !== shown) {
        rampValues[channelName][key] = newRamp(parseFloat(shown), shown);
    }
    return rampValues[channelName][key];
}

// A channel's volume and frequency ramps, a 100 ms step on
function stepRamps(channelName) {
    const osc = channelName === 'left' ? leftOsc : rightOsc;
    const $channelCol = $(`#${channelName}-channel-column`);

    if (stopAtNextStep[channelName] && !painInProgress[channelName]) {
        stopChannel(channelName);
        $(window).trigger(`stopped-at-target-${channelName}`);
        return;
    }

    const rampRate = rampInfo[channelName].rate;
    const rampTarget = rampInfo[channelName].target;
    const $volume = $channelCol.find('input[name="volume"]');
    const volumeRamp = rampValue(channelName, 'volume', $volume);
    // A field emptied while the ramp runs waits for a number, rather than play NaN
    if (rampRate > 0 && Number.isFinite(volumeRamp.from) && Number.isFinite(rampTarget)) {
        // A tenth of the rate, 10 times every second
        volumeRamp.steps += 1;
        const volume = volumeAfterSteps(volumeRamp.from, rampTarget, rampRate, volumeRamp.steps);
        volumeRamp.value = volume;

        const shownVolume = volume.toFixed(3);
        volumeRamp.shown = shownVolume;
        $volume.val(shownVolume);
        $volume.trigger('change');
        noteRamped(channelName, 'volume', shownVolume);
        // Where the ramp has got to, for what a reconnecting driver resends
        const ramped = { volume: parseFloat(shownVolume) };

        let stopAtTarget = false;
        // At the target to the field's 0.001: a target such as 7.000000000000001,
        // from a script's 0.07 times 100, was never reached exactly, and the ramp
        // ran on for good, pulling back every volume the driver typed
        if (rampReached(volume, rampTarget)) {
            // ramp finished executing
            $channelCol.find('input[name="ramp-rate"]').val(0);
            noteRamped(channelName, 'ramp-rate', 0);
            rampInfo[channelName].rate = 0;
            ramped.rampRate = 0;
            stopAtTarget = lastApplied[channelName]?.stopAtTarget === true;
            // The rate's slider, and the folded ramp's summary, say the ramp has ended
            refreshControls(channelName);
        }
        $(window).trigger(`ramped-${channelName}`, [ramped]);

        if (stopAtTarget) {
            stopChannel(channelName);
            $(window).trigger(`stopped-at-target-${channelName}`);
        } else {
            // Over the 100 ms to the next step. The on/off cycle shapes the envelope,
            // so the volume reaches the channel in either phase.
            rampVolume(osc, volume / 100, 0.1);
            rampHeldAm(channelName, volume, rampTarget, 0.1);
        }
    }

    // A pain sequence sets its own frequency
    const freqRampRate = freqRampInfo[channelName].rate;
    if (!isNaN(freqRampRate) && freqRampRate !== 0 && !painInProgress[channelName]) {
        const $frequency = $channelCol.find('input[name="frequency"]');
        const freqRamp = rampValue(channelName, 'frequency', $frequency);
        // Held to the range a channel takes, 10-3000 Hz, and the ramp ends there:
        // with no lower bound a falling ramp went below 0 Hz
        freqRamp.steps += 1;
        const unbounded = freqAfterSteps(freqRamp.from, freqRampRate, freqRamp.steps);
        const freq = Math.min(CHANNEL_LIMITS.freq[1], Math.max(CHANNEL_LIMITS.freq[0], unbounded));
        freqRamp.value = freq;
        const shownFrequency = freq.toFixed(1);
        const ramped = { freq: parseFloat(shownFrequency) };
        if (freq !== unbounded) {
            $channelCol.find('input[name="freq-ramp-rate"]').val(0);
            noteRamped(channelName, 'freq-ramp-rate', 0);
            freqRampInfo[channelName].rate = 0;
            ramped.freqRampRate = 0;
            refreshControls(channelName);
        }

        freqRamp.shown = shownFrequency;
        $frequency.val(shownFrequency);
        noteRamped(channelName, 'frequency', shownFrequency);
        $frequency.trigger('change');
        $(window).trigger(`ramped-${channelName}`, [ramped]);

        // Sets the base frequency only: an FM modulator stays connected to it
        if (!isNaN(freq)) {
            osc.freq(freq);
        }
    }
}

function channelFields(channelName) {
    return $(`#${channelName}-channel-column`).find('input[name], select[name]');
}

function formValues(channelName) {
    const values = {};
    channelFields(channelName).each(function () {
        values[this.name] = $(this).val();
    });
    return values;
}

function setFormValues(channelName, values) {
    channelFields(channelName).each(function () {
        if (values[this.name] !== undefined) $(this).val(values[this.name]);
    });
}

function noteRamped(channelName, name, value) {
    if (lastApplied[channelName]) lastApplied[channelName][name] = value;
}

/** A channel's form mode, from its am-mode field */
export function formMode(channelName) {
    const value = $(`#${channelName}-channel-column`).find('input[name="am-mode"]').val();
    return modeOf(value) ?? DEFAULT_AM_MODE;
}

/** The mode a channel last sounded in, or null before its first start */
export function soundingMode(channelName) {
    return soundingModes[channelName] ?? null;
}

/** Whether a channel has ever been applied */
export function hasApplied(channelName) {
    return lastApplied[channelName] !== null;
}

function formModeFields(channelName) {
    const $col = $(`#${channelName}-channel-column`);
    return {
        'am-type': $col.find('select[name="am-type"]').val(),
        'am-depth': $col.find('input[name="am-depth"]').val(),
        'am-frequency': $col.find('input[name="am-frequency"]').val(),
        'am2-type': $col.find('select[name="am2-type"]').val(),
        'am2-depth': $col.find('input[name="am2-depth"]').val(),
        'am2-frequency': $col.find('input[name="am2-frequency"]').val(),
        volume: $col.find('input[name="volume"]').val(),
    };
}

function writeAmFields(channelName, am) {
    const $col = $(`#${channelName}-channel-column`);
    if (am.am1.type !== undefined) {
        $col.find('select[name="am-type"]').val(am.am1.type).selectmenu('refresh');
    }
    if (am.am1.depth !== undefined) $col.find('input[name="am-depth"]').val(am.am1.depth);
    if (am.am1.freq !== undefined) $col.find('input[name="am-frequency"]').val(am.am1.freq);
    if (am.am2.type !== undefined) {
        $col.find('select[name="am2-type"]').val(am.am2.type).selectmenu('refresh');
    }
    if (am.am2.depth !== undefined) $col.find('input[name="am2-depth"]').val(am.am2.depth);
    if (am.am2.freq !== undefined) $col.find('input[name="am2-frequency"]').val(am.am2.freq);
}

function convertModeValues(from, to, values) {
    return convertDepths(from, to, {
        am1: { type: values['am-type'], depth: values['am-depth'], freq: values['am-frequency'] },
        am2: { type: values['am2-type'], depth: values['am2-depth'], freq: values['am2-frequency'] },
    }, values.volume);
}

/** Sets a channel's form mode, converting its depths and last applied values when converting */
export function setFormMode(channelName, id, { convert = true } = {}) {
    const from = formMode(channelName);
    const to = modeOf(id) ?? DEFAULT_AM_MODE;
    if (convert && from !== to) {
        const converted = convertModeValues(from, to, formModeFields(channelName));
        writeAmFields(channelName, converted);
        const applied = lastApplied[channelName];
        if (applied) {
            const convertedApplied = convertModeValues(from, to, applied);
            applied['am-type'] = convertedApplied.am1.type;
            applied['am-depth'] = convertedApplied.am1.depth;
            applied['am-frequency'] = convertedApplied.am1.freq;
            applied['am2-type'] = convertedApplied.am2.type;
            applied['am2-depth'] = convertedApplied.am2.depth;
            applied['am2-frequency'] = convertedApplied.am2.freq;
            applied['am-mode'] = to;
        }
    }
    $(`#${channelName}-channel-column`).find('input[name="am-mode"]').val(to);
    applyDepthControls(channelName, to);
}

function depthSpinnerOptions(id) {
    const { min, max, step } = modeSpec(id).depthControl;
    return { min, max, step };
}

function depthSliderOptions(id) {
    const { min, max, sliderStep } = modeSpec(id).depthControl;
    return { min, max, step: sliderStep };
}

// Sets the depth controls' range and tooltips for the mode
function applyDepthControls(channelName, id) {
    const spec = modeSpec(id);
    if (!spec) return;
    const control = spec.depthControl;
    const $col = $(`#${channelName}-channel-column`);
    for (const field of ['am-depth', 'am2-depth']) {
        const $input = $col.find(`input[name="${field}"]`);
        if ($input.spinner('instance')) {
            $input.spinner('option', { min: control.min, max: control.max, step: control.step });
        }
        const $slider = $col.find(`.range-slider[data-target-field="${field}"]`);
        $slider.attr({ min: control.min, max: control.max, step: control.sliderStep });
        $col.find(`label[for="${channelName}-${field}"]`).attr('title', spec.depthTooltip);
    }
}

// A field left empty, or holding what is not a number, takes its last applied value,
// or its first. As NaN it reached Web Audio, which throws: Apply stopped part way,
// nothing was sent, and with Enter the other channel was not applied either; riders
// read the empty field as 0, a ramp target as silence.
function repairFields(channelName) {
    const applied = lastApplied[channelName];
    $(`#${channelName}-channel-column`).find('input[name]').each(function () {
        if (this.name === 'am-mode') return;
        if (Number.isFinite(parseFloat(this.value))) return;
        const before = applied ? applied[this.name] : undefined;
        this.value = Number.isFinite(parseFloat(before)) ? before : this.defaultValue;
    });
}

// Applies the channel as last applied, leaving edits not applied yet in the form
function reapplyLastApplied(channelName) {
    const applied = lastApplied[channelName];
    if (!applied) {
        applyChanges(channelName, { fromSilence: true });
        return;
    }
    const edited = formValues(channelName);
    setFormValues(channelName, applied);
    applyChanges(channelName, {
        fromSilence: true,
        stopAtTarget: applied.stopAtTarget === true,
        amFollowsRamp: applied.amFollowsRamp === true,
    });
    setFormValues(channelName, edited);
    // The sliders and summaries show the form again, not what was applied
    refreshControls(channelName);
}

function addListenerToApply(channelName, osc, ampModulator, freqModulator, ampModulator2) {
    const $channelCol = $(`#${channelName}-channel-column`);

    $channelCol.find('.apply-btn').on('click', () => {
        // applyChanges, which holds the change back during a pain sequence
        applyChanges(channelName);
        // send event to communication module can capture it
        $(window).trigger(`applied-${channelName}`);
    });
}

function enterApplies(target) {
    const $target = $(target);
    if ($target.closest('.ui-dialog').length > 0) return false;
    if ($target.is('button, a, select, textarea, [role=button], [role=combobox]')) return false;
    return !$target.is('input') || $target.closest('.channel-column').length > 0;
}

// The one place a channel's mode changes: its wiring, and a stop and 0.5 s fade in
// when the channel has sounded before in another mode.
// Returns whether it started a mode fade.
function enterMode(channelName, id) {
    const osc = channelName === 'left' ? leftOsc : rightOsc;
    const mods = channelName === 'left' ? [modL, modL2] : [modR, modR2];
    if (wiredModes[channelName] !== id) {
        const fromWiring = AM_WIRING.get(wiredModes[channelName]);
        if (fromWiring) fromWiring.leave(channelName);
        const toWiring = AM_WIRING.get(id);
        if (toWiring) toWiring.enter(channelName);
        wiredModes[channelName] = id;
    }
    const previous = soundingModes[channelName];
    const fading = previous !== null && previous !== id;
    if (fading) {
        if (osc.started) stopNow(osc, mods);
        startModeFade(osc);
    }
    soundingModes[channelName] = id;
    return fading;
}

function applyToChannel(
    channelName,
    osc,
    ampModulator,
    freqModulator,
    ampModulator2,
    fromSilence = false,
    amFollowsRamp = false,
    stopAtTarget = false,
) {
    const $channelCol = $(`#${channelName}-channel-column`);
    const mode = formMode(channelName);

    // Each field held to its range in shared/limits.js
    validateRange($channelCol.find('input[name="frequency"]'), CHANNEL_LIMITS.freq);
    validateRange($channelCol.find('input[name="volume"]'), CHANNEL_LIMITS.volume);
    validateDepth($channelCol.find('input[name="am-depth"]'), mode);
    validateRange($channelCol.find('input[name="am-frequency"]'), CHANNEL_LIMITS.amFreq);
    validateDepth($channelCol.find('input[name="am2-depth"]'), mode);
    validateRange($channelCol.find('input[name="am2-frequency"]'), CHANNEL_LIMITS.amFreq2);
    validateRange($channelCol.find('input[name="fm-depth"]'), CHANNEL_LIMITS.fmDepth);
    validateRange($channelCol.find('input[name="fm-frequency"]'), CHANNEL_LIMITS.fmFreq);
    validateRange($channelCol.find('input[name="ramp-rate"]'), CHANNEL_LIMITS.rampRate);
    validateRange($channelCol.find('input[name="ramp-target"]'), CHANNEL_LIMITS.rampTarget);
    // Riders, and the server catching them up, hold it to -10..10: the driver's -40..40
    // played a faster ramp than every rider's
    validateRange($channelCol.find('input[name="freq-ramp-rate"]'), CHANNEL_LIMITS.freqRampRate);
    validateRange($channelCol.find('input[name="toff"]'), CHANNEL_LIMITS.tOff);
    validateRange($channelCol.find('input[name="ton"]'), CHANNEL_LIMITS.tOn);
    // The ton/tatt/toff inputs only exist when promode is enabled on the server.
    // Without them fall back to the neutral continuous-signal values.
    tOn[channelName] = numberOr(proModeField('ton', $channelCol.find('input[name=ton]').val()), 0.1);
    validateRange($channelCol.find('input[name="tatt"]'), [0, tOn[channelName]]);

    tAtt[channelName] = numberOr(proModeField('tatt', $channelCol.find('input[name=tatt]').val()), 0.1);
    tOff[channelName] = numberOr(proModeField('toff', $channelCol.find('input[name=toff]').val()), 0);

    const frequency = parseFloat($channelCol.find('input[name="frequency"]').val());
    const volumePercent = parseFloat($channelCol.find('input[name="volume"]').val());
    const volume = 0.01 * volumePercent;

    const amFrequency = parseFloat($channelCol.find('input[name="am-frequency"]').val());
    const amType = $channelCol.find('select[name="am-type"]').val();
    const am1 = {
        type: amType,
        depth: parseFloat($channelCol.find('input[name="am-depth"]').val()),
        freq: amFrequency,
    };
    const amFrequency2 = parseFloat($channelCol.find('input[name="am2-frequency"]').val());
    const amType2 = proModeField('am2-type', $channelCol.find('select[name="am2-type"]').val());
    const am2 = {
        type: amType2,
        depth: parseFloat($channelCol.find('input[name="am2-depth"]').val()),
        freq: amFrequency2,
    };

    const fmDepth = parseFloat($channelCol.find('input[name="fm-depth"]').val());
    const fmFrequency = parseFloat($channelCol.find('input[name="fm-frequency"]').val());
    const fmType = $channelCol.find('select[name="fm-type"]').val();

    rampInfo[channelName].rate = parseFloat($channelCol.find('input[name="ramp-rate"]').val());
    rampInfo[channelName].target = parseFloat($channelCol.find('input[name="ramp-target"]').val());

    freqRampInfo[channelName].rate = parseFloat($channelCol.find('input[name="freq-ramp-rate"]').val());
    rampValues[channelName].volume = newRamp(volumePercent, $channelCol.find('input[name="volume"]').val());
    rampValues[channelName].frequency = newRamp(frequency, $channelCol.find('input[name="frequency"]').val());

    const amActive = amOn(mode, am1);
    const amActive2 = amOn(mode, am2);
    const [d1, d2] = appliedDepths(mode, am1, am2);
    const modeFading = enterMode(channelName, mode);

    // A channel starting from stopped is silent until its envelope's attack, which
    // fades it in: its volume and AM are set at once. A playing one ramps to them.
    const starting = !osc.started || fromSilence;
    if (modeFading) modeFadeBeforePain[channelName] = null;
    if (starting && !modeFading) {
        const beforePain = modeFadeBeforePain[channelName];
        if (beforePain !== null) {
            modeFadeBeforePain[channelName] = null;
            const value = osc.modeFade.gain.value;
            setGainNow(osc.modeFade.gain, Number.isFinite(value) ? Math.min(value, beforePain) : beforePain);
        }
        resumeModeFade(osc);
    }
    const volumeSecs = starting ? 0 : START_FADE_SECS;
    // A fade to stop that interrupts a fade the AM follows starts from where the volume
    // is: the field runs a ramp step ahead of it, and ramping up to it rose at the click
    const fadeOutFollowing = amFollowsRamp && stopAtTarget;
    const startVolume = fadeOutFollowing && !starting && Number.isFinite(osc.output.gain.value)
        ? osc.output.gain.value
        : volume;
    rampVolume(osc, startVolume, volumeSecs);
    const applied = lastApplied[channelName];
    const depths = [d1, d2];
    const amGains = [ampModulator.output.gain, ampModulator2.output.gain];
    const targetPercent = rampInfo[channelName].target;
    let amFollow = null;
    const spec = modeSpec(mode);
    if (spec && spec.amFollowsVolume) {
        // Relative's AM follows the volume in the graph; its gain is simply the depth
        amGains.forEach((gain, i) => rampGain(gain, depths[i], volumeSecs));
    } else if (fadeOutFollowing) {
        // A fade to stop that interrupts one the AM follows: the AM is held where it is,
        // and the ramp's ticks take it down with the volume. It never rises.
        const held = amGains.map((gain, i) => (starting ? heldFromStart(gain.value, depths[i]) : gain.value));
        amFollow = { scaleFrom: held, volumeAtStart: startVolume * 100 };
        amGains.forEach((gain, i) => setGainNow(gain, held[i]));
    } else if (amFollowsRamp) {
        // A playing channel's AM ramps from where it is over the volume's ramp time, and
        // the ticks keep it under that line
        amFollow = {
            rampFrom: amGains.map((gain) => gain.value),
            rampStart: ampModulator.output.context.currentTime,
            rampSecs: volumeSecs,
        };
        amGains.forEach((gain, i) =>
            rampGain(gain, amGainAlongRamp(depths[i], volumePercent, targetPercent), volumeSecs)
        );
    } else {
        amGains.forEach((gain, i) => rampGain(gain, depths[i], volumeSecs));
    }
    if (applied) {
        applied.appliedAmDepths = depths;
        applied.amFollow = amFollow;
    }

    // handle A.M.
    if (amActive) {
        // A.M. is on
        ampModulator.freq(amFrequency);
        ampModulator.setType(amType);
        // ampModulator.phase(0); // This does not appear to reset the phase, possibly a bug in p5.Oscillator.
        // Restart the oscillator. Will stop the oscillator first if already started.
        // This restart allows the driver to reset the phase by clicking Apply, even if no changes were made.
        // If Apply button is eventually removed, it would still be nice to have phase reset button(s) for amplitude and frequency modulators.
        ampModulator.start();
    }

    // second A.M.
    if (amActive2) {
        // A.M. is on
        ampModulator2.freq(amFrequency2);
        ampModulator2.setType(amType2);
        // ampModulator.phase(0); // This does not appear to reset the phase, possibly a bug in p5.Oscillator.
        // Restart the oscillator. Will stop the oscillator first if already started.
        // This restart allows the driver to reset the phase by clicking Apply, even if no changes were made.
        // If Apply button is eventually removed, it would still be nice to have phase reset button(s) for amplitude and frequency modulators.
        ampModulator2.start();
    }
    const wiring = AM_WIRING.get(mode);
    if (wiring) wiring.connectModulators(channelName, [amActive, amActive2]);

    // handle F.M.
    if (fmFrequency > 0 && Math.abs(fmDepth) > 0 && fmType !== 'none') {
        // F.M. is on
        freqModulator.freq(fmFrequency);
        freqModulator.amp(fmDepth);
        freqModulator.setType(fmType);
        freqModulator.start(); // See comments regarding ampModulator.start() above.
        osc.freq(frequency);
        osc.freq(freqModulator);
    } else {
        // F.M. is off
        osc.freq(frequency);
        freqModulator.amp(0);
    }

    osc.start();
    onOffCycle_On(channelName, starting);
}

// The on/off cycle shapes the channel's envelope, which scales all it plays, AM
// included; the volume and its ramps are left alone.
function onOffCycle_On(ch, fromSilence = false) {
    onOffPhase[ch] = 'on';
    const osc = ch === 'left' ? leftOsc : rightOsc;
    // Attack: rise from where the envelope is (silent after an off phase), or from
    // silence on a start, to full over tAtt, then hold it for the rest of tOn.
    // Without an on time the channel just fades in.
    const attackSecs = tOn[ch] > 0 ? tAtt[ch] : START_FADE_SECS;
    rampGain(osc.envelope.gain, 1, attackSecs, fromSilence ? 0 : osc.envelope.gain.value);
    clearTimeout(onOffTimeouts[ch]);
    onOffTimeouts[ch] = noOnOffCycle(ch) ? null : setTimeout(() => {
        onOffCycle_Off(ch);
    }, tOn[ch] * 1000);
}

function onOffCycle_Off(ch) {
    onOffPhase[ch] = 'off';
    const osc = ch === 'left' ? leftOsc : rightOsc;
    // Off: fall silent over 5 ms and stay silent for tOff
    rampGain(osc.envelope.gain, 0, OFF_FADE_SECS);
    clearTimeout(onOffTimeouts[ch]);
    onOffTimeouts[ch] = noOnOffCycle(ch) ? null : setTimeout(() => {
        onOffCycle_On(ch);
    }, tOff[ch] * 1000);
}

// The cycle runs with both an on and an off time. Without an off time it would only
// repeat the attack; without an on time it had no on phase, and with an off time the
// channel fell silent for good.
function noOnOffCycle(ch) {
    return !onOffCycleRuns(tOn[ch], tOff[ch]);
}

// A modulator gain alongside a resume's fade: the depth scales with the volume, and at
// target 0 or once the target is reached it is the full depth, always finite.
// It never goes over the depth: a fade down to a quieter step plays the depth itself.
function amGainAlongRamp(depth, volumePercent, targetPercent) {
    if (!Number.isFinite(depth)) return 0;
    if (
        !Number.isFinite(volumePercent) || !Number.isFinite(targetPercent) ||
        targetPercent <= 0 || rampReached(volumePercent, targetPercent)
    ) return depth;
    return depth * Math.min(1, Math.max(0, volumePercent) / targetPercent);
}

// The AM a fade to stop starts a silent channel with: what the modulator has, between 0
// and the depth. A gain left by another mode, such as Relative's negative depths, is no
// AM this mode plays.
function heldFromStart(gain, depth) {
    if (!Number.isFinite(gain) || !Number.isFinite(depth)) return 0;
    return Math.min(Math.max(gain, Math.min(0, depth)), Math.max(0, depth));
}

// A modulator gain during a fade to stop that interrupted a fade the AM followed: the
// gain it had then, scaled down with the volume.
function amGainAlongFadeOut(gain, volumePercent, volumeAtStart) {
    if (!Number.isFinite(gain)) return 0;
    if (!(volumeAtStart > 0) || !Number.isFinite(volumePercent)) return gain;
    return gain * Math.min(1, Math.max(0, volumePercent) / volumeAtStart);
}

// While a resume fade runs, the modulators follow its volume at every tick. Fixed's AM
// does not follow volume on its own; Relative's does, so only a mode whose AM does not
// follow volume gets ticked here.
function rampHeldAm(channelName, volumePercent, targetPercent, seconds) {
    const applied = lastApplied[channelName];
    if (applied?.amFollowsRamp !== true) return;
    const spec = modeSpec(soundingMode(channelName));
    if (!spec || spec.amFollowsVolume) return;
    const depths = applied.appliedAmDepths || [0, 0];
    const follow = applied.amFollow || {};
    const [mod, mod2] = channelName === 'left' ? [modL, modL2] : [modR, modR2];
    const gains = [mod.output.gain, mod2.output.gain];
    if (follow.scaleFrom) {
        gains.forEach((gain, i) =>
            rampGain(gain, amGainAlongFadeOut(follow.scaleFrom[i], volumePercent, follow.volumeAtStart), seconds)
        );
        return;
    }
    // On a channel that was playing, the AM moves from where it was to where the fade
    // has it no faster than over the volume's ramp time
    const now = mod.output.context.currentTime;
    const rampEnd = (follow.rampStart ?? -Infinity) + (follow.rampSecs || 0);
    const reached = rampReached(volumePercent, targetPercent);
    gains.forEach((gain, i) => {
        const along = amGainAlongRamp(depths[i], volumePercent, targetPercent);
        if (reached) {
            rampGain(gain, along, Math.max(seconds, rampEnd - now));
            return;
        }
        const from = follow.rampFrom ? follow.rampFrom[i] : along;
        const share = rampEnd > now + seconds ? (now + seconds - follow.rampStart) / follow.rampSecs : 1;
        rampGain(gain, from + (along - from) * share, seconds);
    });
}

function numberOr(value, fallback) {
    const n = parseFloat(value);
    return isNaN(n) ? fallback : n;
}

function validateRange(field, [min, max]) {
    const value = parseFloat(field.val());
    if (value < min) {
        field.val(min);
    } else if (value > max) {
        field.val(max);
    }
}

function validateDepth(field, mode) {
    const value = normalizeDepth(mode, field.val());
    if (value !== null) field.val(value);
}

function initSpinners() {
    $('.spinner-volume').spinner(CONTROLS['volume']);
    $('.spinner-frequency').spinner(CONTROLS['frequency']);
    $('.spinner-change-rate').spinner(CONTROLS['change-rate']);
    $('.spinner-am-depth').spinner(depthSpinnerOptions(DEFAULT_AM_MODE));
    // The volume ramp shares the AM and FM fields' spinner, up to 100, but is held to
    // 10 on the driver's page and every rider's: its spinner stops there too
    $('input[name=ramp-rate]').spinner('option', 'max', CHANNEL_LIMITS.rampRate[1]);
    // The FM depth shares it too, but spins through its own -1000..1000
    $('input[name=fm-depth]').spinner('option', { min: CHANNEL_LIMITS.fmDepth[0], max: CHANNEL_LIMITS.fmDepth[1] });
    $('.spinner-on-off').spinner(CONTROLS['on-off']);

    $('input[name=tatt], input[name=ton]').on('change', (e) => {
        const $tgt = $(e.currentTarget);
        const $col = $tgt.parents('.channel-column').first();
        if (window.console) console.log('target %o col %o', $tgt, $col);
        const ton_val = parseFloat($col.find('input[name=ton]').val());
        const $tatt = $col.find('input[name=tatt]');
        const tatt_val = parseFloat($tatt.val());
        if (tatt_val > ton_val) {
            $tatt.val(ton_val);
        }
    });

    $('.ui-spinner-button').on('click', function () {
        $(this).siblings('input').trigger('change');
    });
}

// The field a slider moves: data-target-field names it, in the slider's channel
function sliderField(slider) {
    return $(slider).closest('.channel-column').find(`input[name="${$(slider).data('target-field')}"]`);
}

function initSliders() {
    $('.range-slider').each(function () {
        const $slider = $(this);
        const sliderType = $slider.data('slider-type');
        const targetField = sliderField(this);
        const baseOptions = sliderType === 'am-depth'
            ? depthSliderOptions(DEFAULT_AM_MODE)
            : CONTROLS[sliderType];
        const sliderOptions = jQuery.extend(
            {},
            baseOptions,
            // A small slider moves in coarser steps than its field's spinner
            $slider.data('slider-step') ? { step: $slider.data('slider-step') } : {},
        );
        this.min = sliderOptions.min;
        this.max = sliderOptions.max;
        this.step = sliderOptions.step;
        this.value = targetField.val();

        $slider.on('input', () => {
            targetField.val(this.value);
        });

        targetField.on('change', () => {
            this.value = targetField.val();
        });
    });
}

function initStopButtons() {
    $('#left-channel-column .stop-btn').on('click', () => {
        stopChannel('left');
        // send event to communication module can capture it
        $(window).trigger('stopped-left');
    });

    $('#right-channel-column .stop-btn').on('click', () => {
        stopChannel('right');
        // send event to communication module can capture it
        $(window).trigger('stopped-right');
    });
}

function initPainTool(channelName) {
    const dialog = $('#pain-dialog').dialog({
        autoOpen: false,
        width: 600,
        modal: true,
        buttons: {
            'Start Shocks'() {
                executePain(currentPainToolChannel, {
                    volume: 0.01 * parseFloat($('input[name="pain-volume"]').val()),
                    frequency: parseFloat($('input[name="pain-frequency"]').val()),
                    timeBetweenShocks: parseFloat($('input[name="pain-time-between"]').val()),
                    shockDuration: parseFloat($('input[name="pain-duration"]').val()),
                    numberOfShocks: parseInt($('input[name="pain-number"]').val()),
                });
                $(window).trigger(`pain-${currentPainToolChannel}`);
                dialog.dialog('close');
            },
            Cancel() {
                dialog.dialog('close');
            },
        },
    });

    $(`#${channelName}-channel-column .pain-btn`).on('click', () => {
        dialog.dialog('open');
        currentPainToolChannel = channelName;
    });
}


/**
 * Applies a channel's controls to its audio: the Apply button, Enter, and every
 * channel update and script step. fromSilence: the channel restarts its envelope from
 * silence, as a start does, its volume set at once; as a pain sequence ends, so its
 * last shock does not fade out.
 */
/**
 * Brings a channel's sliders and groups up to its fields' values. A rider's fields are
 * set from the driver's updates, and a script's steps set the driver's, without a
 * change event.
 */
export function refreshControls(channelName) {
    $(`#${channelName}-channel-column .range-slider`).each(function () {
        this.value = sliderField(this).val();
    });
    refreshControlGroups(channelName);
}

export function applyChanges(
    channelName,
    { fromSilence = false, stopAtTarget = false, amFollowsRamp = false } = {},
) {
    repairFields(channelName);
    refreshControls(channelName);
    const osc = channelName === 'left' ? leftOsc : rightOsc;
    const wasPlaying = osc.started === true &&
        $('#controls').attr(`data-${channelName}-playing`) === 'true';
    showPlaying(channelName, true);
    lastApplied[channelName] = {
        ...formValues(channelName),
        stopAtTarget: stopAtTarget === true,
        amFollowsRamp: amFollowsRamp === true,
    };
    stopAtNextStep[channelName] = false;
    // During a pain sequence the oscillator is the sequence's: restarting the on/off
    // cycle and the channel's frequency fought its shocks. The channel's settings are
    // applied once it ends.
    if (painInProgress[channelName]) {
        appliedDuringPain[channelName] = true;
        return;
    }
    // A running ramp stops the channel itself when it reaches its target
    const stopsAtNextStep = stopAtTarget === true && atTargetWithNoRamp(channelName);
    // A stopped channel with nothing left to fade is not started to be stopped: its
    // attack sounded before the stop
    if (stopsAtNextStep && !wasPlaying) {
        showPlaying(channelName, false);
        stopAtNextStep[channelName] = true;
        return;
    }
    if (channelName === 'left') {
        applyToChannel(
            'left',
            leftOsc,
            modL,
            fModL,
            modL2,
            fromSilence === true,
            amFollowsRamp === true,
            stopAtTarget === true,
        );
    } else if (channelName === 'right') {
        applyToChannel(
            'right',
            rightOsc,
            modR,
            fModR,
            modR2,
            fromSilence === true,
            amFollowsRamp === true,
            stopAtTarget === true,
        );
    }
    stopAtNextStep[channelName] = stopsAtNextStep;
}

// Whether a channel's form has its volume at its ramp target with no ramp to run, each
// held to its range as the channel plays it and as the server's catch-up has it
function atTargetWithNoRamp(channelName) {
    const $channelCol = $(`#${channelName}-channel-column`);
    const field = (name, range) => {
        const value = parseFloat($channelCol.find(`input[name="${name}"]`).val());
        return Math.min(range[1], Math.max(range[0], value));
    };
    if (field('ramp-rate', CHANNEL_LIMITS.rampRate) > 0) return false;
    return rampReached(field('volume', CHANNEL_LIMITS.volume), field('ramp-target', CHANNEL_LIMITS.rampTarget));
}

/** Fades a channel to 0 at `rate` and stops it when the ramp reaches its target */
export function fadeToStop(channelName, rate) {
    const $channelCol = $(`#${channelName}-channel-column`);
    // A fade the AM follows, still running, hands its AM on to this one, which takes it
    // down with the volume: left to its depth, it rose as the volume fell
    const following = lastApplied[channelName]?.amFollowsRamp === true && rampInfo[channelName].rate > 0;
    // The fade starts from what the channel plays, as last applied: edits not applied
    // yet, such as a louder volume or a deeper AM, made Pause start by rising. They
    // stay in the form, apart from the fields the fade's ramps drive.
    const applied = lastApplied[channelName];
    const edited = applied ? formValues(channelName) : null;
    if (applied) setFormValues(channelName, applied);
    $channelCol.find('input[name="ramp-target"]').val(0);
    $channelCol.find('input[name="ramp-rate"]').val(rate);
    const options = following ? { stopAtTarget: true, amFollowsRamp: true } : { stopAtTarget: true };
    applyChanges(channelName, options);
    $(window).trigger(`applied-${channelName}`, [options]);
    if (edited) {
        // The fields the fade's ramps read as they run: an edit put back in one restarted
        // the ramp from it
        const driven = ['volume', 'ramp-target', 'ramp-rate'];
        const freqRate = freqRampInfo[channelName].rate;
        if (!isNaN(freqRate) && freqRate !== 0) driven.push('frequency');
        for (const name of driven) delete edited[name];
        setFormValues(channelName, edited);
        refreshControls(channelName);
    }
}

// Cancels a pain sequence still running on this channel: its remaining shocks, and
// the restore at its end that would start the channel again
function cancelPain(channelName) {
    if (painTimeouts[channelName].length === 0) return;

    painTimeouts[channelName].forEach(clearTimeout);
    painTimeouts[channelName] = [];
    painInProgress[channelName] = false;
    appliedDuringPain[channelName] = false;
}


// A pain sequence's parameters in range, or null when one is missing or not a
// number. They come from the dialog, whose spinners take any number typed, from a
// script file, or from the driver through the server.
function painParametersOf(parameters) {
    const out = {};
    for (const [key, [min, max]] of Object.entries(PAIN_LIMITS)) {
        const value = parameters ? parseFloat(parameters[key]) : NaN;
        if (!Number.isFinite(value)) return null;
        out[key] = Math.min(max, Math.max(min, value));
    }
    out.numberOfShocks = Math.round(out.numberOfShocks);
    return out;
}

/** Stops a channel: STOP, Escape, a channel update, and a rider stopping */
/** Whether a pain sequence is running on the channel */
export function painRunning(channelName) {
    return painInProgress[channelName] === true;
}

export function stopChannel(channelName) {
    stopAtNextStep[channelName] = false;
    cancelPain(channelName);
    showPlaying(channelName, false);
    // A mode whose AM follows the volume holds it through the stop: taken to 0 there, it
    // took the level up to the volume at an AM trough
    const holdModulators = modeSpec(soundingMode(channelName))?.amFollowsVolume === true;
    if (channelName === 'left') {
        fadeOutAndStop(leftOsc, [modL, modL2], { holdModulators });
        clearTimeout(onOffTimeouts['left']);
        rampInfo.left.rate = 0;
        freqRampInfo.left.rate = 0;
    } else if (channelName === 'right') {
        fadeOutAndStop(rightOsc, [modR, modR2], { holdModulators });
        clearTimeout(onOffTimeouts['right']);
        rampInfo.right.rate = 0;
        freqRampInfo.right.rate = 0;
    }
}

// quick and dirty function that handles the generation of the shocks for
// the pain tool
export function executePain(channelName, requested) {
    if (painInProgress[channelName] !== false) {
        return;
    }

    const parameters = painParametersOf(requested);
    if (!parameters) {
        return;
    }

    // No shocks, nothing to do. The restore below only runs after the last shock, so
    // starting a sequence without one would leave the channel silent and pain blocked.
    if (!(parameters.numberOfShocks >= 1)) {
        return;
    }

    let osc;
    if (channelName === 'left') {
        osc = leftOsc;
        rampInfo.left.rate = 0;
    } else if (channelName === 'right') {
        osc = rightOsc;
        rampInfo.right.rate = 0;
    }

    // Clear tOn/tOff timeout to prevent interference during pain
    clearTimeout(onOffTimeouts[channelName]);
    onOffTimeouts[channelName] = null;

    const wasRunning = osc.started;

    // The shocks alone: silent between them, and at full strength in them. Each gain
    // is set now, dropping what was scheduled on it: p5's amp(v, 0) left an attack
    // or fade still to come in place, which filled the gaps between shocks. The
    // envelope is held open, so an off phase does not swallow them, and the AM,
    // added to the volume, is taken out.
    const modeFadeValue = osc.modeFade.gain.value;
    const modeFadeNow = Number.isFinite(modeFadeValue) ? Math.min(1, Math.max(0, modeFadeValue)) : 0;
    const beforePain = modeFadeBeforePain[channelName];
    modeFadeBeforePain[channelName] = beforePain === null ? modeFadeNow : Math.min(beforePain, modeFadeNow);
    setGainNow(osc.output.gain, 0);
    setGainNow(osc.envelope.gain, 1);
    setGainNow(osc.modeFade.gain, 1);
    const [mod, mod2] = channelName === 'left' ? [modL, modL2] : [modR, modR2];
    setGainNow(mod.output.gain, 0);
    setGainNow(mod2.output.gain, 0);
    // The FM, too, swept the shocks' frequency, below 0 Hz with a depth over it
    const fMod = channelName === 'left' ? fModL : fModR;
    setGainNow(fMod.output.gain, 0);
    osc.freq(parameters.frequency);
    osc.start();
    painInProgress[channelName] = true;
    appliedDuringPain[channelName] = false;

    let timer = 0;

    // for each shock we set a timeout increasing the volume to the specified value
    // and then another one setting it to 0, in order to create the sharp shock
    // effect
    for (let i = 0; i < parameters.numberOfShocks; i++) {
        timer += parameters.timeBetweenShocks * 1000;
        painTimeouts[channelName].push(setTimeout(() => {
            setGainNow(osc.output.gain, parameters.volume);
        }, timer));
        timer += parameters.shockDuration * 1000;
        if (i === parameters.numberOfShocks - 1) {
            // last shock, let's restore the previous parameters. A channel the
            // driver started during the sequence plays on too: stopped here, it
            // stopped on every rider while the session had it playing.
            painTimeouts[channelName].push(setTimeout(() => {
                painTimeouts[channelName] = [];
                painInProgress[channelName] = false;
                const applied = appliedDuringPain[channelName];
                appliedDuringPain[channelName] = false;
                if (wasRunning || applied) {
                    // Cut at the shock's end and faded in as from a start: ramped
                    // from where it was, the last shock faded out over half a second.
                    // The Apply sets the on/off cycle from the channel's settings: as
                    // last applied, which riders have, not edits the driver has yet
                    // to apply, which played on the driver's page alone.
                    reapplyLastApplied(channelName);
                } else {
                    fadeOutAndStop(osc);
                }
            }, timer));
        } else {
            painTimeouts[channelName].push(setTimeout(() => {
                setGainNow(osc.output.gain, 0);
            }, timer));
        }
    }
}
