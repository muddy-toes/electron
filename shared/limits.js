/*
 * The ranges a session's settings take, in one place for the server and the player:
 * the server clamps what it relays and stores with them, the player clamps what it
 * plays, and the driver's controls are built from them. Served to the page at
 * /shared/limits.js; the server require()s it.
 */

/**
 * A channel's settings, by the field a channel update carries: volume and AM depths in
 * percent, frequencies in Hz, the volume ramp in percent per second and the frequency
 * ramp in Hz per step, the on/off cycle in seconds. A channel's attack (tAtt) runs from
 * 0 to its on time. A negative FM depth plays the FM wave inverted.
 */
export const CHANNEL_LIMITS = Object.freeze({
    volume: [0, 100],
    freq: [10, 3000],
    amDepth: [0, 100],
    amFreq: [0, 100],
    amDepth2: [0, 100],
    amFreq2: [0, 100],
    fmDepth: [-1000, 1000],
    fmFreq: [0, 100],
    rampRate: [0, 10],
    rampTarget: [0, 100],
    freqRampRate: [-10, 10],
    tOn: [0, 60],
    tOff: [0, 60],
});

/** How often a player steps its ramps: the volume by rampRate / 10, the frequency by freqRampRate */
export const RAMP_STEPS_PER_SECOND = 10;

/**
 * Whether a volume ramp has reached its target: to the volume field's 0.001, which a
 * page's ramp is rounded to. Sums of a rate's steps end a float hair off the target
 * (20 - 0.1 * 182 is 1.8000000000000007), so pages, the script player and the server
 * all judge it by this.
 */
export function rampReached(volume, target) {
    const v = typeof volume === 'string' ? parseFloat(volume) : volume;
    const t = typeof target === 'string' ? parseFloat(target) : target;
    return Number.isFinite(v) && Number.isFinite(t) && Math.abs(v - t) < 0.0005;
}

// A message's field as the server reads it: a finite number, or text that is one
function namedNumber(value) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n);
}

/**
 * Whether a channel message's stopAtTarget is honoured: only when the message itself
 * names its volume and ramp target. A page fills a missing or null field from what it
 * last applied, or the control's default, where the server's catch-up has nothing to
 * judge by: honoured there too, live riders stopped while late joiners played on.
 */
export function honoursStopAtTarget(message) {
    return message !== null && typeof message === 'object' && message.stopAtTarget === true &&
        namedNumber(message.volume) && namedNumber(message.rampTarget);
}

// A ramp's value to a millionth. Counted from where the ramp started, not summed step by
// step, and snapped, so a page stepping a ramp and the server catching a rider up get the
// same number at every step, and a ramp landing on a bound (2999.9 + 0.1) lands on it,
// not a float hair either side.
function toMillionth(value) {
    return Math.round(value * 1e6) / 1e6;
}

/**
 * A volume ramp's volume after steps of its player's steps, from the volume it started
 * at: rate / RAMP_STEPS_PER_SECOND a step towards the target, and not past it. At full
 * precision, so a slow ramp moves; the page shows it to 0.001.
 */
export function volumeAfterSteps(volume, target, rate, steps) {
    const moved = rate / RAMP_STEPS_PER_SECOND * steps;
    return target > volume
        ? Math.min(target, toMillionth(volume + moved))
        : Math.max(target, toMillionth(volume - moved));
}

/**
 * A frequency ramp's frequency after steps of its player's steps, from the frequency it
 * started at, before it is held to the channel's range. At full precision, so a slow
 * ramp moves; the page shows and sends it to 0.1 Hz.
 */
export function freqAfterSteps(freq, rate, steps) {
    return toMillionth(freq + rate * steps);
}

/** A ramped frequency as a field shows it and a driver sends it: to 0.1 Hz */
export function shownFreq(freq) {
    return Math.round(freq * 10) / 10;
}

/** The pain tool's: volume as a fraction, 0-100 shocks, durations in seconds */
export const PAIN_LIMITS = Object.freeze({
    volume: [0, 1],
    frequency: [10, 3000],
    numberOfShocks: [0, 100],
    shockDuration: [0, 100],
    timeBetweenShocks: [0, 100],
});

/** A bottle prompt's countdown, in whole seconds */
export const BOTTLE_SECONDS = Object.freeze([1, 60]);
export const BOTTLE_DEFAULT_SECONDS = 5;

/**
 * The driver's spinners and sliders, by kind: their step, and the range they spin in.
 * The frequency's starts at 100 Hz, though a channel takes from 10; the AM and FM
 * fields' (change-rate) go to 100, the FM depth's from -1000 to 1000; the AM frequency's
 * slider to 10 Hz, as a faster wave is felt as a buzz rather than a wave, though its
 * field takes up to 100; and the on/off cycle's to 10 s, of the 60 a channel takes.
 */
export const CONTROLS = Object.freeze({
    'volume': { step: 1, min: CHANNEL_LIMITS.volume[0], max: CHANNEL_LIMITS.volume[1] },
    'frequency': { step: 0.1, min: 100, max: CHANNEL_LIMITS.freq[1] },
    'change-rate': { step: 0.01, min: 0, max: 100 },
    'am-frequency': { step: 0.1, min: 0, max: 10 },
    'on-off': { step: 0.1, min: 0, max: 10 },
    // The F.M. depth's slider and spinner both run through the depths a channel takes
    'fm-depth': { step: 1, min: CHANNEL_LIMITS.fmDepth[0], max: CHANNEL_LIMITS.fmDepth[1] },
});
