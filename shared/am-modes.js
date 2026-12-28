/*
 * The audio's two AM modes, in one place for the server and the player: each mode's
 * depth range and controls, what counts as an AM being on, and how a channel's level is
 * made from its volume, envelope, depths and waves. Served to the page at
 * /shared/am-modes.js; the server require()s it.
 */

// A finite number from a number or numeric text, else null. A driver's empty field
// arrives as null (JSON has no NaN), and the player reads null as 0, so null is kept.
export function toNumber(value) {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

const FIXED_TOOLTIP =
    'How many percentage points the amplitude (volume) will be altered by in each cycle. For example, if your current volume is 75% and you set the A.M. Depth to 5% the volume will oscillate between 70% and 80%.';

const RELATIVE_TOOLTIP =
    "How much of the channel's volume the amplitude (volume) modulation swings, as a percentage of the volume. For example, at 75% volume and an A.M. Depth of 10% the volume will oscillate between 67.5% and 82.5%. A negative depth inverts the wave.";

const FIXED = Object.freeze({
    id: 'fixed',
    label: 'Fixed',
    depthRange: Object.freeze([0, 100]),
    depthControl: Object.freeze({ step: 0.01, sliderStep: 1, min: 0, max: 100 }),
    depthTooltip: FIXED_TOOLTIP,
    defaults: Object.freeze({ amDepth: 10, amDepth2: 10 }),
    swing: () => Math.SQRT1_2,
    amFollowsVolume: false,
});

const RELATIVE = Object.freeze({
    id: 'relative',
    label: 'Relative',
    depthRange: Object.freeze([-100, 100]),
    depthControl: Object.freeze({ step: 0.01, sliderStep: 1, min: -100, max: 100 }),
    depthTooltip: RELATIVE_TOOLTIP,
    defaults: Object.freeze({ amDepth: 0, amDepth2: 0 }),
    swing: (volume) => volume,
    amFollowsVolume: true,
});

export const AM_MODES = new Map([
    [FIXED.id, FIXED],
    [RELATIVE.id, RELATIVE],
]);

export const DEFAULT_AM_MODE = 'fixed';
export const MODE_DEPENDENT_FIELDS = Object.freeze(['amDepth', 'amDepth2']);

/** The mode id a value names: missing is Fixed, an exact id is itself, anything else null. */
export function modeOf(value) {
    if (value === undefined) return DEFAULT_AM_MODE;
    return AM_MODES.has(value) ? value : null;
}

export function knownModes() {
    return [...AM_MODES.keys()];
}

export function modeSpec(id) {
    return AM_MODES.get(id);
}

export function modeDefaults(id) {
    const spec = AM_MODES.get(id);
    if (!spec) return null;
    return { amDepth: spec.defaults.amDepth, amDepth2: spec.defaults.amDepth2 };
}

function clamp(value, [min, max]) {
    return Math.min(max, Math.max(min, value));
}

export function normalizeDepth(id, value) {
    const spec = AM_MODES.get(id);
    if (!spec) return null;
    const n = toNumber(value);
    return n === null ? null : clamp(n, spec.depthRange);
}

function isAmOn(spec, am) {
    if (!am || typeof am !== 'object') return false;
    if (typeof am.type !== 'string' || am.type === 'none') return false;
    const freq = toNumber(am.freq);
    const depth = toNumber(am.depth);
    if (freq === null || freq <= 0 || depth === null) return false;
    return spec.id === 'relative' ? depth !== 0 : depth > 0;
}

export function amOn(id, am) {
    const spec = AM_MODES.get(id);
    return spec ? isAmOn(spec, am) : false;
}

export function appliedDepths(id, am1, am2) {
    const spec = AM_MODES.get(id);
    if (!spec) return [0, 0];
    const on1 = isAmOn(spec, am1);
    const on2 = isAmOn(spec, am2);
    const depth1 = on1 ? toNumber(am1.depth) / 100 : 0;
    const depth2 = on2 ? toNumber(am2.depth) / 100 : 0;
    return on1 && on2 ? [depth1 / 2, depth2 / 2] : [depth1, depth2];
}

/**
 * Each AM's swing on the channel's level, in volume points (0-100 volume), signed: how far
 * a full wave moves the level up and down. Fixed swings 0.71 of its applied depth whatever
 * the volume; Relative swings its depth's share of the volume. With both AMs on, each is
 * halved, as they play.
 */
export function amSwings(id, volume, am1, am2) {
    const spec = AM_MODES.get(id);
    if (!spec) return [0, 0];
    const [a1, a2] = appliedDepths(id, am1, am2);
    const swing = spec.swing((toNumber(volume) ?? 0) / 100);
    return [100 * swing * a1 || 0, 100 * swing * a2 || 0];
}

function levelInputs(input) {
    if (!input || typeof input !== 'object') return null;
    const volume = toNumber(input.volume) ?? 0;
    const envelope = toNumber(input.envelope) ?? 0;
    const am = Array.isArray(input.am) ? input.am : [];
    const a1 = toNumber(am[0]) ?? 0;
    const a2 = toNumber(am[1]) ?? 0;
    return { volume, envelope, a1, a2 };
}

export function channelLevel(id, input) {
    const spec = AM_MODES.get(id);
    const parts = levelInputs(input);
    if (!spec || !parts) return 0;
    const { volume, envelope, a1, a2 } = parts;
    if (spec.amFollowsVolume) return envelope * volume * (1 + a1 + a2);
    return envelope * (volume + Math.SQRT1_2 * (a1 + a2));
}

export function deviceLevel(id, input) {
    const spec = AM_MODES.get(id);
    const parts = levelInputs(input);
    if (!spec || !parts) return 0;
    const { volume, envelope, a1, a2 } = parts;
    if (spec.amFollowsVolume) {
        return clamp(envelope * volume * clamp(1 + a1 + a2, [0, 2]), [0, 1]);
    }
    return Math.min(Math.abs(envelope * (volume + Math.SQRT1_2 * (a1 + a2))), 1);
}

function amFields(am) {
    if (!am || typeof am !== 'object') return { type: undefined, freq: undefined };
    return { type: am.type, freq: am.freq };
}

export function convertDepths(fromId, toId, ams, volume) {
    const fromSpec = AM_MODES.get(fromId);
    const toSpec = AM_MODES.get(toId);
    const input = ams && typeof ams === 'object' ? ams : {};
    const am1 = input.am1;
    const am2 = input.am2;
    const fields1 = amFields(am1);
    const fields2 = amFields(am2);
    if (!fromSpec || !toSpec) {
        return {
            am1: { type: fields1.type, depth: 0, freq: fields1.freq },
            am2: { type: fields2.type, depth: 0, freq: fields2.freq },
        };
    }
    const [a1, a2] = appliedDepths(fromId, am1, am2);
    const volumeNumber = toNumber(volume);
    const v = volumeNumber === null ? 0 : volumeNumber / 100;
    const fromSwing = fromSpec.swing(v);
    const toSwing = toSpec.swing(v);
    const ratio = v <= 0 || toSwing === 0 ? 0 : fromSwing / toSwing;
    const target = (a) => {
        const t = 100 * a * ratio;
        return clamp(t, toSpec.depthRange);
    };
    const t1 = target(a1);
    const t2 = target(a2);
    const on1 = amOn(toId, { ...(am1 && typeof am1 === 'object' ? am1 : {}), depth: t1 });
    const on2 = amOn(toId, { ...(am2 && typeof am2 === 'object' ? am2 : {}), depth: t2 });
    const both = on1 && on2;
    const depthOf = (on, t) => (on ? clamp(both ? 2 * t : t, toSpec.depthRange) : 0);
    return {
        am1: { type: fields1.type, depth: depthOf(on1, t1), freq: fields1.freq },
        am2: { type: fields2.type, depth: depthOf(on2, t2), freq: fields2.freq },
    };
}
