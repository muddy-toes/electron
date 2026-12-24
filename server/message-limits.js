// What the server relays from a driver to riders, and stores: the fields the player uses,
// with values it can use. A driver's client is not to be trusted any more than a rider's;
// whatever it sends reaches every rider, their audio and any device they have connected.

const { MODE_DEPENDENT_FIELDS, modeOf, normalizeDepth, toNumber } = require('../shared/am-modes.js');
const {
    BOTTLE_DEFAULT_SECONDS,
    BOTTLE_SECONDS,
    CHANNEL_LIMITS,
    PAIN_LIMITS,
    RAMP_STEPS_PER_SECOND,
    freqAfterSteps,
    rampReached,
    shownFreq,
    volumeAfterSteps,
} = require('../shared/limits.js');

const WAVEFORMS = new Set(['none', 'sine', 'square', 'triangle', 'sawtooth']);

const SERVER_PLAYS_AM_MODES = Object.freeze(['fixed', 'relative']);

const CHANNEL_NUMBERS = [
    'volume',
    'freq',
    'amDepth',
    'amFreq',
    'amDepth2',
    'amFreq2',
    'fmDepth',
    'fmFreq',
    'rampTarget',
    'rampRate',
    'freqRampRate',
    'tOn',
    'tOff',
    'tAtt',
];
const CHANNEL_WAVEFORMS = ['amType', 'amType2', 'fmType'];

function clamp(value, [min, max]) {
    return Math.min(max, Math.max(min, value));
}

// A channel update's numbers in the ranges riders clamp them to, so what is stored is
// what riders play: a rider catching up from a stored volume of 400, ramping down,
// started loud where the riders who were there all along were silent. An empty field,
// null, stays null: the player reads it as 0.
function clampChannelNumbers(msg) {
    const mode = modeOf(msg.amMode);
    if (mode === null) return { active: false };
    const out = { ...msg };
    for (const [key, range] of Object.entries(CHANNEL_LIMITS)) {
        if (MODE_DEPENDENT_FIELDS.includes(key)) continue;
        const value = toNumber(out[key]);
        if (value !== null) out[key] = clamp(value, range);
    }
    for (const key of MODE_DEPENDENT_FIELDS) {
        if (!(key in out)) continue;
        const value = normalizeDepth(mode, out[key]);
        if (value !== null) out[key] = value;
    }
    const tAtt = toNumber(out.tAtt);
    if (tAtt !== null) out.tAtt = clamp(tAtt, [0, Math.max(0, toNumber(out.tOn) ?? 0)]);
    return out;
}

// A left or right channel update, with the fields the player reads and nothing else,
// its numbers in range, or null when its mode is unknown or one this server does not play.
function cleanChannelMessage(msg, accepted = SERVER_PLAYS_AM_MODES) {
    const hasAmMode = Object.hasOwn(msg, 'amMode');
    const mode = modeOf(hasAmMode ? msg.amMode : undefined);
    if (mode === null || !accepted.includes(mode)) return null;
    let out = { sessId: msg.sessId, active: !!msg.active };
    if (hasAmMode) out.amMode = msg.amMode;
    if (msg.stopAtTarget === true) out.stopAtTarget = true;
    if (msg.amFollowsRamp === true) out.amFollowsRamp = true;
    for (const key of CHANNEL_NUMBERS) {
        if (key in msg) out[key] = toNumber(msg[key]);
    }
    out = clampChannelNumbers(out);
    for (const key of CHANNEL_WAVEFORMS) {
        if (key in msg) out[key] = WAVEFORMS.has(msg[key]) ? msg[key] : 'none';
    }
    return out;
}

// A refused channel message's replacement: the last stored message turned into a stop,
// without the fade-only fields, or a plain stop when there was nothing stored.
function refusalStop(last) {
    const out = last && typeof last === 'object' ? { ...last, active: false } : { active: false };
    delete out.stopAtTarget;
    delete out.amFollowsRamp;
    return out;
}

// A pain tool update with every field in range, or null when a field is missing or not
// a number: the player would schedule shocks from it all the same.
function cleanPainMessage(msg) {
    const out = { sessId: msg.sessId };
    for (const [key, range] of Object.entries(PAIN_LIMITS)) {
        const value = toNumber(msg[key]);
        if (value === null) return null;
        out[key] = clamp(value, range);
    }
    out.numberOfShocks = Math.round(out.numberOfShocks);
    return out;
}

// A bottle prompt's duration in whole seconds.
function cleanBottleSeconds(value) {
    const secs = parseInt(value);
    return Number.isFinite(secs) && secs > 0 ? clamp(secs, BOTTLE_SECONDS) : BOTTLE_DEFAULT_SECONDS;
}

// The ranges the player clamps a channel's ramps to (shared/limits.js)
const { rampRate: RAMP_RATE, freqRampRate: FREQ_RAMP_RATE, freq: FREQUENCY } = CHANNEL_LIMITS;

// A stored channel update as it stands ms later: its volume and frequency moved along
// their ramps as far as a player would have taken them, and a ramp that has finished
// stopped. Sent as stored, a rider joining or reconnecting minutes after a fade to
// silence started it again from the volume the fade began at.
// Only a playing channel ramps: a player stops a channel's ramps with the channel, but
// keeps the ramp's fields, which are stored with the STOP.
// A player steps once every 100 ms, keeping the true frequency and volume at full
// precision and rounding only the displayed fields, so the ramps sum their rates.
// The ramps are counted from the stored values as a page counts them, so both end a
// ramp at the same step; the frequency is sent to 0.1 Hz, as a driver sends it.
// A playlist's steps are stored as its file has them, numbers as text and out of range
// included: they are clamped here, as a rider clamps them.
function channelMessageAfter(msg, ms) {
    const out = clampChannelNumbers(msg);
    if (!out.active) return out;
    const steps = Math.floor(Math.max(0, ms) / 1000 * RAMP_STEPS_PER_SECOND);
    if (steps === 0) return out;

    const volume = toNumber(out.volume);
    const target = toNumber(out.rampTarget);
    const rate = clamp(toNumber(out.rampRate) ?? 0, RAMP_RATE);
    if (rate > 0 && volume !== null && target !== null) {
        out.volume = volumeAfterSteps(volume, target, rate, steps);
        if (rampReached(out.volume, target)) {
            out.volume = target;
            out.rampRate = 0;
        }
    }
    if (out.stopAtTarget === true && volume !== null && target !== null && rampReached(out.volume, target)) {
        out.active = false;
    }

    const freq = toNumber(out.freq);
    const freqRate = clamp(toNumber(out.freqRampRate) ?? 0, FREQ_RAMP_RATE);
    if (freqRate !== 0 && freq !== null) {
        const unbounded = freqAfterSteps(freq, freqRate, steps);
        const reached = clamp(unbounded, FREQUENCY);
        if (reached !== unbounded) out.freqRampRate = 0;
        out.freq = shownFreq(reached);
    }
    return out;
}

module.exports = {
    SERVER_PLAYS_AM_MODES,
    channelMessageAfter,
    clampChannelNumbers,
    cleanChannelMessage,
    cleanPainMessage,
    cleanBottleSeconds,
    refusalStop,
};
