// Oscillator sampling for device output
// Reads the current left/right amplitude and frequency from the p5 oscillators, with all
// AM and FM modulation applied, the way the VU meter does, on a clock that keeps running
// in a hidden tab.

import { DEFAULT_AM_MODE, deviceLevel, knownModes } from '/shared/am-modes.js';
import * as channels from '../player/channels.js';
import * as audio from '../player/audio.js';

// The modes this sampler's level math plays: deviceLevel's, every known mode. A page
// declares only these, so a sampler cached from before modes, which has no such list
// and applies Fixed's math to every channel, keeps the page to Fixed.
const SAMPLES_AM_MODES = Object.freeze(knownModes());

// How often the device loop takes a sample: 40 per second, a Coyote V3 slot each.
const DEVICE_SAMPLE_MS = 25;

// Frames between the device clock's audio wake-ups: ~10.7 ms at 48 kHz.
const DEVICE_CLOCK_FRAMES = 512;

// The device clock's audio side, an AudioWorklet module
const DEVICE_CLOCK_WORKLET = '/js/devices/device-clock.worklet.js';

// Calls `tick` every DEVICE_SAMPLE_MS on average, and returns a function that stops it.
// Two things wake it: a timer, and the page's audio. A hidden tab throttles the page's
// timers to once a second, and after a few minutes to once a minute, but its audio keeps
// running; the browser can suspend the audio, but the timer keeps going. Each wake-up
// runs the ticks that have come due, so the rate holds although neither lands on 25 ms,
// and after a gap the clock resumes rather than catching up in a burst.
// The audio wakes it through a worklet, which loads in the background: until it has,
// or where it cannot, the timer alone runs it.
function startDeviceClock(tick) {
    let due = performance.now();
    const runDue = () => {
        const now = performance.now();
        if (now - due > 2 * DEVICE_SAMPLE_MS) {
            due = now;
        }
        while (due <= now) {
            tick();
            due += DEVICE_SAMPLE_MS;
        }
    };

    const interval = setInterval(runDue, DEVICE_SAMPLE_MS);
    const context = typeof getAudioContext === 'function' ? getAudioContext() : null;
    if (!context?.audioWorklet || typeof AudioWorkletNode !== 'function') {
        return () => clearInterval(interval);
    }

    // Started from a click (connecting): resume a context the browser has kept suspended.
    if (context.state === 'suspended') {
        context.resume();
    }

    let stopped = false;
    let node = null;
    let silence = null;
    // Each module is loaded once per context, however often it is asked for
    context.audioWorklet.addModule(DEVICE_CLOCK_WORKLET).then(() => {
        if (stopped) return;
        node = new AudioWorkletNode(context, 'device-clock', {
            numberOfInputs: 0,
            outputChannelCount: [1],
            processorOptions: { frames: DEVICE_CLOCK_FRAMES },
        });
        // Silent, but connected: the audio renders only what reaches the output
        silence = context.createGain();
        silence.gain.value = 0;
        node.port.onmessage = runDue;
        node.connect(silence);
        silence.connect(context.destination);
    }, (e) => console.warn('The device clock runs on the timer alone:', e));

    return () => {
        stopped = true;
        clearInterval(interval);
        if (node) {
            node.port.onmessage = null;
            node.disconnect();
            silence.disconnect();
        }
    };
}

// Whether the page's audio is running. A suspended context makes no sound, but its
// oscillators keep the levels they were set to, so a device reading them would play on.
function isAudioRunning() {
    const context = typeof getAudioContext === 'function' ? getAudioContext() : null;
    return !context || context.state === 'running';
}

// Whether a channel is started while the page's audio is not running: it would sound,
// but a device gets silence. With no channel started, the device is silent anyway.
// The oscillators are sketch.js's top-level consts, which are not window's properties,
// so they are named as sampleOscillators names them.
function isPausedWhilePlaying() {
    const leftStarted = typeof audio.leftOsc !== 'undefined' && audio.leftOsc.started;
    const rightStarted = typeof audio.rightOsc !== 'undefined' && audio.rightOsc.started;
    return !isAudioRunning() && (leftStarted || rightStarted);
}

// The share of a channel's level its envelope lets through now: the on/off cycle's off
// phase and a start's fade in. 1 for an oscillator without one.
function envelopeOf(osc) {
    return osc.envelope ? osc.envelope.gain.value : 1;
}

// The share a mode change's fade lets through now. 1 for an audio module from before
// mode fades, whose channels are Fixed only.
function modeFadeOf(osc) {
    return osc.modeFade ? osc.modeFade.gain.value : 1;
}

// The mode a channel sounds in, or null for a channels module from before modes.
function soundingModeOf(channelName) {
    return typeof channels.soundingMode === 'function' ? channels.soundingMode(channelName) : null;
}

// Both channels as they sound now. While the audio is not running nothing sounds, so
// the sample is silence, with `audible` false.
// The modulators are read as floats: p5's default waveform() reads bytes and maps 128,
// silence, to 1/255 rather than 0, so a quiet channel would never reach zero.
function sampleOscillators() {
    const sample = {
        audible: isAudioRunning(),
        leftAmp: 0,
        rightAmp: 0,
        leftFreq: 200,
        rightFreq: 200,
        leftBaseFreq: 200,
        rightBaseFreq: 200,
        // Each channel's own volume, without its modulation: 0 while it is stopped, set
        // to 0, or in the off part of an on/off cycle
        leftBaseAmp: 0,
        rightBaseAmp: 0,
    };

    if (!sample.audible) {
        return sample;
    }

    if (typeof audio.leftOsc !== 'undefined' && audio.leftOsc.started) {
        const osc = audio.leftOsc;
        const amplL = typeof audio.wavLa !== 'undefined' ? audio.wavLa.waveform('float')[0] : 0;
        const amplL2 = typeof audio.wavLa2 !== 'undefined' ? audio.wavLa2.waveform('float')[0] : 0;
        const envelopeL = envelopeOf(osc);
        sample.leftBaseAmp = osc.getAmp() * envelopeL;
        sample.leftAmp = deviceLevel(soundingModeOf('left') ?? DEFAULT_AM_MODE, {
            volume: osc.getAmp(),
            envelope: envelopeL * modeFadeOf(osc),
            am: [amplL, amplL2],
        });

        const freqL = typeof audio.wavLf !== 'undefined' ? audio.wavLf.waveform('float')[0] : 0;
        sample.leftBaseFreq = osc.getFreq();
        sample.leftFreq = sample.leftBaseFreq + freqL;
    }

    if (typeof audio.rightOsc !== 'undefined' && audio.rightOsc.started) {
        const osc = audio.rightOsc;
        const amplR = typeof audio.wavRa !== 'undefined' ? audio.wavRa.waveform('float')[0] : 0;
        const amplR2 = typeof audio.wavRa2 !== 'undefined' ? audio.wavRa2.waveform('float')[0] : 0;
        const envelopeR = envelopeOf(osc);
        sample.rightBaseAmp = osc.getAmp() * envelopeR;
        sample.rightAmp = deviceLevel(soundingModeOf('right') ?? DEFAULT_AM_MODE, {
            volume: osc.getAmp(),
            envelope: envelopeR * modeFadeOf(osc),
            am: [amplR, amplR2],
        });

        const freqR = typeof audio.wavRf !== 'undefined' ? audio.wavRf.waveform('float')[0] : 0;
        sample.rightBaseFreq = osc.getFreq();
        sample.rightFreq = sample.rightBaseFreq + freqR;
    }

    return sample;
}

// The frequency band a channel's frequency maps over, per the shared mapping settings:
// a fixed band, or one of `freqCenterWidth` centred on the channel's base frequency.
// Each band runs low to high whichever way round its ends were entered; it can still
// be empty, with both ends equal.
function frequencyBandsOf(settings, sample) {
    let a, b;
    if (settings.freqMappingMode === 'centered') {
        const halfWidth = settings.freqCenterWidth / 2;
        a = [Math.max(10, sample.leftBaseFreq - halfWidth), sample.leftBaseFreq + halfWidth];
        b = [Math.max(10, sample.rightBaseFreq - halfWidth), sample.rightBaseFreq + halfWidth];
    } else {
        a = [settings.freqBandLow, settings.freqBandHigh];
        b = a;
    }
    return {
        lowA: Math.min(...a),
        highA: Math.max(...a),
        lowB: Math.min(...b),
        highB: Math.max(...b),
    };
}

export {
    frequencyBandsOf,
    isAudioRunning,
    isPausedWhilePlaying,
    sampleOscillators,
    SAMPLES_AM_MODES,
    startDeviceClock,
};
