/*
 * The channels' audio, made with p5.sound: each channel's oscillator, its two AM and its
 * FM modulators, the gain ramps they are driven with, and the analysers the
 * visualizations and the device outputs read.
 */

// p5.sound's audio context. p5's global getAudioContext() is only there once p5 has
// started the sketch, after the page has loaded and p5.sound's worklets with it; a
// session's first settings can arrive before that.
const audioContext = p5.prototype.getAudioContext();

function getModulationOscillator() {
    const newOscillator = new p5.Oscillator('sine');
    newOscillator.disconnect();
    newOscillator.start();
    return newOscillator;
}

// Ramps a gain from where it is now, or from `from`, to `value` over `seconds`.
// p5.sound's amp(volume, seconds) ramps from the last value it scheduled, at the time it
// scheduled it. When that was long ago most of the ramp lies in the past, and the gain
// jumps to where the ramp is now: a 0.5 s fade-in after a pause played as a jump.
// gain.value is the value the audio last played: a value set since, in the same task,
// does not show in it yet, so a ramp from such a value has to be given it as `from`.
export function rampGain(gain, value, seconds, from = gain.value) {
    const now = audioContext.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(from, now);
    gain.linearRampToValueAtTime(value, now + seconds);
}

// Sets a gain to `value` now, dropping whatever was scheduled on it
export function setGainNow(gain, value) {
    const now = audioContext.currentTime;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(value, now);
}

// Ramps a channel's volume from where it is now to `volume` over `seconds`.
export function rampVolume(osc, volume, seconds) {
    rampGain(osc.output.gain, volume, seconds);
}

// Puts a gain, the channel's envelope, between an oscillator's volume and its panner.
// The on/off cycle and a channel's fade in shape the envelope, and leave the volume to
// the volume and its ramps. The AM modulators are added to the volume's gain, so with the
// cycle on the volume's gain, its off phase silenced the volume but not the AM.
// Every start() connects p5's new oscillator to osc.output, which stays connected here.
function addEnvelope(osc) {
    const envelope = audioContext.createGain();
    // Closed while the channel is stopped, as after fadeOutAndStop
    envelope.gain.value = 0;
    const modeFade = audioContext.createGain();
    modeFade.gain.value = 1;
    osc.output.disconnect();
    osc.output.connect(envelope);
    envelope.connect(modeFade);
    modeFade.connect(osc.panner.input);
    osc.envelope = envelope;
    osc.modeFade = modeFade;
}

// How long a channel takes to fall silent when stopped: long enough not to click.
const STOP_FADE_SECS = 0.05;

// How long a channel takes to fade its level in after a mode change
export const MODE_FADE_SECS = 0.5;

// Ramps a channel's mode fade from silence to full over MODE_FADE_SECS
export function startModeFade(osc) {
    rampGain(osc.modeFade.gain, 1, MODE_FADE_SECS, 0);
}

// Stops a channel at once: its gains zeroed and its oscillator stopped now, without the stop fade
// The modulators given are zeroed too, so a channel started in another mode starts with no AM
export function stopNow(osc, modulators = []) {
    setGainNow(osc.output.gain, 0);
    setGainNow(osc.envelope.gain, 0);
    holdModeFade(osc);
    modulators.forEach((mod) => setGainNow(mod.output.gain, 0));
    osc.stop(0);
}

// Holds a channel's mode fade where it is: left rising through a stop, it raised the
// level while the volume and envelope fell. The next start sets it again.
function holdModeFade(osc) {
    setGainNow(osc.modeFade.gain, osc.modeFade.gain.value);
}

// Resumes a channel's mode fade for a start with no new mode fade: from where a stop held
// it, at the mode fade's own rate, so a restart never shortens it. Left held, it kept the
// channel quiet; set full, the restart skipped the rest of the fade. Already full, nothing.
export function resumeModeFade(osc) {
    const value = osc.modeFade.gain.value;
    const held = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    rampGain(osc.modeFade.gain, 1, (1 - held) * MODE_FADE_SECS, held);
}

// Stops a channel's oscillator after fading it out. The oscillator counts as stopped at
// once, so a device reading it goes to zero without waiting for the fade.
// The envelope closes with it: a channel started again opens it from silence, and a
// device sampling the channel between the start and its first sound reads silence.
// The AM modulators given fade with the volume: held while the volume fell, an AM as
// deep as the volume swung the level further from 0 on the way out.
// holdModulators is for a mode whose AM follows the volume: there the AM going to 0
// takes the level up to the volume, so it is held through the fade and zeroed at its end.
export function fadeOutAndStop(osc, modulators = [], { holdModulators = false } = {}) {
    if (!osc.started) return;
    rampVolume(osc, 0, STOP_FADE_SECS);
    modulators.forEach((mod) => {
        if (holdModulators) {
            setGainNow(mod.output.gain, mod.output.gain.value);
            mod.output.gain.setValueAtTime(0, audioContext.currentTime + STOP_FADE_SECS);
        } else {
            rampGain(mod.output.gain, 0, STOP_FADE_SECS);
        }
    });
    rampGain(osc.envelope.gain, 0, STOP_FADE_SECS);
    holdModeFade(osc);
    osc.stop(STOP_FADE_SECS);
}

// ---------------------------------------------------------------------------

// Initialize sine wave oscillators
export const leftOsc = new p5.Oscillator('sine');

export const rightOsc = new p5.Oscillator('sine');

// Assign left oscillator to left channel and right oscillator to right channel
leftOsc.pan(-1);
rightOsc.pan(1);

// p5 makes an oscillator at half volume: start them silent, so a channel's first start
// fades in from nothing rather than jumping to 50%
leftOsc.output.gain.value = 0;
rightOsc.output.gain.value = 0;

addEnvelope(leftOsc);
addEnvelope(rightOsc);

// Initialize oscillators used for Amplitude Modulation
export const modL = getModulationOscillator();
export const modR = getModulationOscillator();
export const modL2 = getModulationOscillator();
export const modR2 = getModulationOscillator();

// Initialize oscillators used for Frequency Modulation
export const fModL = getModulationOscillator();
export const fModR = getModulationOscillator();

// ---------------------------------------------------------------------------

// The analysers: each channel's spectrum (fft) and waveform (wav), as it sounds, after
// the envelope, and its AM (a, a2) and FM (f) modulators' waveforms
export let fftL;
export let fftR;
export let wavL;
export let wavR;
export let wavLa;
export let wavLa2;
export let wavRa;
export let wavRa2;
export let wavLf;
export let wavRf;

/** Makes the analysers: in p5's setup(), once p5 has its sound output */
export function makeAnalysers() {
    // FFT buffers used for main oscillators
    // https://p5js.org/reference/#/p5.FFT says max bins is 1024, but actually can go up to 16384
    const smoothing = 0.9;
    let bins = 16384;
    fftL = new p5.FFT(smoothing, bins);
    fftR = new p5.FFT(smoothing, bins);

    // Waveform buffers used for main oscillators
    // smoothing not used so set to undefined
    bins = 512;
    wavL = new p5.FFT(undefined, bins);
    wavR = new p5.FFT(undefined, bins);

    // Waveform buffers used to sample AM and FM oscillators
    wavLa = new p5.FFT(undefined, bins);
    wavLa2 = new p5.FFT(undefined, bins);
    wavRa = new p5.FFT(undefined, bins);
    wavRa2 = new p5.FFT(undefined, bins);
    wavLf = new p5.FFT(undefined, bins);
    wavRf = new p5.FFT(undefined, bins);

    // After the envelope, as the channel sounds
    fftL.setInput(leftOsc.envelope);
    fftR.setInput(rightOsc.envelope);
    wavL.setInput(leftOsc.envelope);
    wavR.setInput(rightOsc.envelope);
    wavLa.setInput(modL);
    wavRa.setInput(modR);
    wavLa2.setInput(modL2);
    wavRa2.setInput(modR2);
    wavLf.setInput(fModL);
    wavRf.setInput(fModR);
}
