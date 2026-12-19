// What the server relays from a driver to riders, and stores: the fields the player uses,
// with values it can use. A driver's client is not to be trusted any more than a rider's;
// whatever it sends reaches every rider, their audio and any device they have connected.

const WAVEFORMS = new Set(['none', 'sine', 'square', 'triangle', 'sawtooth']);

const CHANNEL_NUMBERS = [
    'volume', 'freq',
    'amDepth', 'amFreq', 'amDepth2', 'amFreq2',
    'fmDepth', 'fmFreq',
    'rampTarget', 'rampRate', 'freqRampRate',
    'tOn', 'tOff', 'tAtt',
];
const CHANNEL_WAVEFORMS = ['amType', 'amType2', 'fmType'];

// The pain tool's ranges are its dialog's: volume as a fraction, 0-100 shocks, and
// durations in seconds.
const PAIN_LIMITS = {
    volume: [0, 1],
    frequency: [10, 3000],
    numberOfShocks: [0, 100],
    shockDuration: [0, 100],
    timeBetweenShocks: [0, 100],
};

const BOTTLE_SECONDS = [1, 60];
const BOTTLE_DEFAULT_SECONDS = 5;

// A finite number from a number or numeric text, else null. A driver's empty field
// arrives as null (JSON has no NaN), and the player reads null as 0, so null is kept.
function toNumber(value) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function clamp(value, [min, max]) {
    return Math.min(max, Math.max(min, value));
}

// A left or right channel update, with the fields the player reads and nothing else.
// Numbers are not clamped here: every rider clamps them to its own controls' ranges.
function cleanChannelMessage(msg) {
    const out = { sessId: msg.sessId, active: !!msg.active };
    for (const key of CHANNEL_NUMBERS) {
        if (key in msg) out[key] = toNumber(msg[key]);
    }
    for (const key of CHANNEL_WAVEFORMS) {
        if (key in msg) out[key] = WAVEFORMS.has(msg[key]) ? msg[key] : 'none';
    }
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

module.exports = {
    cleanChannelMessage,
    cleanPainMessage,
    cleanBottleSeconds,
};
