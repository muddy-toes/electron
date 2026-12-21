// What the server relays from a driver to riders, and stores: the fields the player uses,
// with values it can use. A driver's client is not to be trusted any more than a rider's;
// whatever it sends reaches every rider, their audio and any device they have connected.

const WAVEFORMS = new Set(['none', 'sine', 'square', 'triangle', 'sawtooth']);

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

// The ranges every rider clamps a channel update's numbers to, as it plays them. tAtt,
// the attack, is clamped to tOn after.
const CHANNEL_LIMITS = {
    volume: [0, 100],
    freq: [10, 3000],
    amDepth: [0, 100],
    amFreq: [0, 100],
    amDepth2: [0, 100],
    amFreq2: [0, 100],
    fmDepth: [0, 1000],
    fmFreq: [0, 100],
    rampTarget: [0, 100],
    rampRate: [0, 10],
    freqRampRate: [-10, 10],
    tOn: [0, 60],
    tOff: [0, 60],
};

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

// A channel update's numbers in the ranges riders clamp them to, so what is stored is
// what riders play: a rider catching up from a stored volume of 400, ramping down,
// started loud where the riders who were there all along were silent. An empty field,
// null, stays null: the player reads it as 0.
function clampChannelNumbers(msg) {
    const out = { ...msg };
    for (const [key, range] of Object.entries(CHANNEL_LIMITS)) {
        const value = toNumber(out[key]);
        if (value !== null) out[key] = clamp(value, range);
    }
    const tAtt = toNumber(out.tAtt);
    if (tAtt !== null) out.tAtt = clamp(tAtt, [0, Math.max(0, toNumber(out.tOn) ?? 0)]);
    return out;
}

// A left or right channel update, with the fields the player reads and nothing else,
// its numbers in range.
function cleanChannelMessage(msg) {
    let out = { sessId: msg.sessId, active: !!msg.active };
    for (const key of CHANNEL_NUMBERS) {
        if (key in msg) out[key] = toNumber(msg[key]);
    }
    out = clampChannelNumbers(out);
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

// The ranges the player clamps a channel's ramps to, and how often its ramps step: the
// volume by rampRate / 10 and the frequency by freqRampRate, 10 times a second.
const RAMP_RATE = [0, 10];
const FREQ_RAMP_RATE = [-10, 10];
const FREQUENCY = [10, 3000];
const RAMP_STEPS_PER_SECOND = 10;

// A stored channel update as it stands ms later: its volume and frequency moved along
// their ramps as far as a player would have taken them, and a ramp that has finished
// stopped. Sent as stored, a rider joining or reconnecting minutes after a fade to
// silence started it again from the volume the fade began at.
// Only a playing channel ramps: a player stops a channel's ramps with the channel, but
// keeps the ramp's fields, which are stored with the STOP.
// A player steps once every 100 ms, and keeps the frequency to 0.1 Hz at every step, so
// it moves by the ramp rate rounded to 0.1: a rate under 0.05 does not move it at all.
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
        const step = rate / RAMP_STEPS_PER_SECOND * steps;
        out.volume = target > volume ? Math.min(target, volume + step) : Math.max(target, volume - step);
        if (out.volume === target) out.rampRate = 0;
    }

    const freq = toNumber(out.freq);
    const freqRate = clamp(toNumber(out.freqRampRate) ?? 0, FREQ_RAMP_RATE);
    if (freqRate !== 0 && freq !== null) {
        const tenths = (value) => Math.round(value * 10) / 10;
        const unbounded = tenths(tenths(freq + freqRate) + tenths(freqRate) * (steps - 1));
        out.freq = clamp(unbounded, FREQUENCY);
        if (out.freq !== unbounded) out.freqRampRate = 0;
    }
    return out;
}

module.exports = {
    channelMessageAfter,
    cleanChannelMessage,
    cleanPainMessage,
    cleanBottleSeconds,
};
