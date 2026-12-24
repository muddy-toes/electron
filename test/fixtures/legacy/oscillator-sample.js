// Oscillator sampling for device output
// Reads the current left/right amplitude and frequency from the p5 oscillators, with all
// AM and FM modulation applied, the way the VU meter does, on a clock that keeps running
// in a hidden tab.

import { leftOsc, rightOsc, wavLa, wavLa2, wavLf, wavRa, wavRa2, wavRf } from '../player/audio.js';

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
    const leftStarted = typeof leftOsc !== 'undefined' && leftOsc.started;
    const rightStarted = typeof rightOsc !== 'undefined' && rightOsc.started;
    return !isAudioRunning() && (leftStarted || rightStarted);
}

// The share of an AM modulator's depth the audio plays. A modulator reaches its
// channel's gain through its own panner, at the centre, which sends each side 0.71 of
// it (equal-power panning), so 100% AM moves the audio's level by 71%, as it always
// has. The analysers read the modulators before that panner, at full depth: the
// devices are given the audio's depth, so they feel as the audio sounds.
const AM_IN_AUDIO = Math.SQRT1_2;

// The share of a channel's level its envelope lets through now: the on/off cycle's off
// phase and a start's fade in. 1 for an oscillator without one.
function envelopeOf(osc) {
    return osc.envelope ? osc.envelope.gain.value : 1;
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

    if (typeof leftOsc !== 'undefined' && leftOsc.started) {
        const amplL = typeof wavLa !== 'undefined' ? wavLa.waveform('float')[0] * AM_IN_AUDIO : 0;
        const amplL2 = typeof wavLa2 !== 'undefined' ? wavLa2.waveform('float')[0] * AM_IN_AUDIO : 0;
        const envelopeL = envelopeOf(leftOsc);
        sample.leftBaseAmp = leftOsc.getAmp() * envelopeL;
        sample.leftAmp = Math.min(Math.abs(leftOsc.getAmp() + amplL + amplL2) * envelopeL, 1);

        const freqL = typeof wavLf !== 'undefined' ? wavLf.waveform('float')[0] : 0;
        sample.leftBaseFreq = leftOsc.getFreq();
        sample.leftFreq = sample.leftBaseFreq + freqL;
    }

    if (typeof rightOsc !== 'undefined' && rightOsc.started) {
        const amplR = typeof wavRa !== 'undefined' ? wavRa.waveform('float')[0] * AM_IN_AUDIO : 0;
        const amplR2 = typeof wavRa2 !== 'undefined' ? wavRa2.waveform('float')[0] * AM_IN_AUDIO : 0;
        const envelopeR = envelopeOf(rightOsc);
        sample.rightBaseAmp = rightOsc.getAmp() * envelopeR;
        sample.rightAmp = Math.min(Math.abs(rightOsc.getAmp() + amplR + amplR2) * envelopeR, 1);

        const freqR = typeof wavRf !== 'undefined' ? wavRf.waveform('float')[0] : 0;
        sample.rightBaseFreq = rightOsc.getFreq();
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

export { frequencyBandsOf, isAudioRunning, isPausedWhilePlaying, sampleOscillators, startDeviceClock };
