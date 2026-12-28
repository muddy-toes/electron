'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    AM_MODES,
    DEFAULT_AM_MODE,
    MODE_DEPENDENT_FIELDS,
    amOn,
    appliedDepths,
    channelLevel,
    convertDepths,
    deviceLevel,
    knownModes,
    modeDefaults,
    modeOf,
    modeSpec,
    normalizeDepth,
    toNumber,
} = require('../../shared/am-modes.js');
const { arbitraryJson, seededRandom } = require('../helpers/arbitrary.js');

const off = { type: 'none', depth: 0, freq: 0 };

function am(depth, type = 'sine', freq = 5) {
    return { type, depth, freq };
}

function peakOf(id, volume, am1, am2 = off) {
    const [a1, a2] = appliedDepths(id, am1, am2);
    let peak = 0;
    for (const w1 of [-1, 1]) {
        for (const w2 of [-1, 1]) {
            const level = channelLevel(id, { volume, envelope: 1, am: [a1 * w1, a2 * w2] });
            peak = Math.max(peak, Math.abs(level));
        }
    }
    return peak;
}

test('modeOf: missing is Fixed, exact ids are themselves, anything else is refused', () => {
    assert.equal(modeOf(undefined), 'fixed');
    assert.equal(modeOf('relative'), 'relative');
    for (const v of [null, '', 'Fixed', 'RELATIVE', '__proto__', 'constructor', 'toString', 1, {}, []]) {
        assert.equal(modeOf(v), null, String(v));
    }
});

test('levels match the spec', () => {
    // Relative V 10 depth 100 peaks 0.2
    assert.ok(Math.abs(peakOf('relative', 0.1, am(100)) - 0.2) < 1e-12);
    // Fixed V 0.1 and V 0.8, AM 100 peak at V + sqrt(1/2), exactly
    assert.ok(Math.abs(peakOf('fixed', 0.1, am(100)) - (0.1 + Math.SQRT1_2)) < 1e-9);
    assert.ok(Math.abs(peakOf('fixed', 0.8, am(100)) - (0.8 + Math.SQRT1_2)) < 1e-9);
    // Fixed V 0 AM 50 plays the AM alone at 0.355 (sqrt(1/2) / 2)
    const fixedNoCarrier = peakOf('fixed', 0, am(50));
    assert.ok(Math.abs(fixedNoCarrier - Math.SQRT1_2 / 2) < 1e-12);
    assert.ok(Math.abs(fixedNoCarrier - 0.355) < 0.002);
    // Relative both on, d1 = d2 = 1, w = (1, -1): F = 1
    const [a1, a2] = appliedDepths('relative', am(100), am(100));
    const level = channelLevel('relative', { volume: 1, envelope: 1, am: [a1, -a2] });
    assert.ok(Math.abs(level - 1) < 1e-12);
});

test('device levels', () => {
    // relative: single -100 at w = 1 gives 0
    const negative = appliedDepths('relative', am(-100), off);
    assert.ok(Math.abs(deviceLevel('relative', { volume: 0.5, envelope: 1, am: negative }) - 0) < 1e-12);
    // +100 and -100 at the same wave give V
    const opposite = appliedDepths('relative', am(100), am(-100));
    assert.ok(Math.abs(deviceLevel('relative', { volume: 0.5, envelope: 1, am: opposite }) - 0.5) < 1e-12);
    // both negative, at the peak and the trough of the wave
    const bothNegative = appliedDepths('relative', am(-100), am(-100));
    assert.ok(Math.abs(deviceLevel('relative', { volume: 0.4, envelope: 1, am: bothNegative }) - 0) < 1e-12);
    assert.ok(
        Math.abs(
            deviceLevel('relative', { volume: 0.4, envelope: 1, am: [bothNegative[0] * -1, bothNegative[1] * -1] }) -
                0.8,
        ) < 1e-12,
    );
    // -100 at w = -1 gives 2V held to 1
    const inverted = [negative[0] * -1, negative[1] * -1];
    assert.ok(Math.abs(deviceLevel('relative', { volume: 0.8, envelope: 1, am: inverted }) - 1) < 1e-12);
    // fixed: V 0.1, a = -0.5 gives |0.1 - 0.3536|
    const fixed = deviceLevel('fixed', { volume: 0.1, envelope: 1, am: [-0.5, 0] });
    assert.ok(Math.abs(fixed - Math.abs(0.1 - Math.SQRT1_2 * 0.5)) < 1e-12);
    assert.ok(Math.abs(fixed - Math.abs(0.1 - 0.3536)) < 0.001);
});

test('convertDepths: the review example, Relative V 50, AM1 +100, AM2 -20, to Fixed', () => {
    const am1 = am(100, 'sine', 4);
    const am2 = am(-20, 'square', 7);
    const sourcePeak = peakOf('relative', 0.5, am1, am2);
    assert.ok(Math.abs(sourcePeak - 0.8) < 1e-12);
    // Naive per-depth conversion ignores the both-on halving and peaks at 1.0
    const naive = am((100 * 0.5) / Math.SQRT1_2, 'sine', 4);
    assert.ok(Math.abs(peakOf('fixed', 0.5, naive, off) - 1.0) < 1e-12);
    const converted = convertDepths('relative', 'fixed', { am1, am2 }, 50);
    assert.ok(Math.abs(converted.am1.depth - 35.36) < 0.01);
    assert.equal(converted.am2.depth, 0);
    assert.equal(converted.am1.type, 'sine');
    assert.equal(converted.am1.freq, 4);
    assert.equal(converted.am2.type, 'square');
    assert.equal(converted.am2.freq, 7);
    const convertedPeak = peakOf('fixed', 0.5, converted.am1, converted.am2);
    assert.ok(Math.abs(convertedPeak - 0.75) < 0.002);
    assert.ok(Math.abs(convertedPeak - 0.75) < 1e-9);
});

test('property: converted depths never raise the worst-case peak', () => {
    const random = seededRandom(20261223);
    const types = ['none', 'sine', 'square', 'triangle', 'sawtooth'];
    const activeTypes = types.slice(1);
    const pick = (list) => list[Math.min(list.length - 1, Math.floor(random() * list.length))];
    const randomAm = (range, forceNegative) => {
        if (forceNegative) {
            return { type: pick(activeTypes), depth: -(1 + random() * 99), freq: 0.1 + random() * 9.9 };
        }
        const depth = random() < 0.1 ? 0 : range[0] + random() * (range[1] - range[0]);
        const freq = random() < 0.15 ? 0 : random() * 10;
        return { type: pick(types), depth, freq };
    };
    let negativeCount = 0;
    for (let i = 0; i < 20000; i++) {
        const fromId = i % 2 === 0 ? 'fixed' : 'relative';
        const toId = fromId === 'fixed' ? 'relative' : 'fixed';
        const volume = i % 101 === 0 ? 0 : i % 103 === 0 ? 100 : random() * 100;
        const range = modeSpec(fromId).depthRange;
        const forceNegative = fromId === 'relative' && i % 4 === 1;
        const am1 = randomAm(range, false);
        const am2 = randomAm(range, forceNegative);
        if (am2.depth < 0) negativeCount++;
        const converted = convertDepths(fromId, toId, { am1, am2 }, volume);
        const sourcePeak = peakOf(fromId, volume / 100, am1, am2);
        const convertedPeak = peakOf(toId, volume / 100, converted.am1, converted.am2);
        assert.ok(
            convertedPeak <= sourcePeak + 1e-9,
            `${fromId} -> ${toId} at volume ${volume}: ${convertedPeak} > ${sourcePeak}`,
        );
        if (volume === 0) {
            assert.equal(converted.am1.depth, 0);
            assert.equal(converted.am2.depth, 0);
        }
    }
    assert.ok(negativeCount >= 20000 / 4);
    for (
        const [fromId, toId] of [
            ['fixed', 'relative'],
            ['relative', 'fixed'],
        ]
    ) {
        const converted = convertDepths(fromId, toId, { am1: am(60, 'sine', 5), am2: am(-40, 'square', 5) }, 0);
        assert.equal(converted.am1.depth, 0);
        assert.equal(converted.am2.depth, 0);
    }
});

test('normalizeDepth parses text as toNumber does', () => {
    const random = seededRandom(8675309);
    const clamp = (value, [min, max]) => Math.min(max, Math.max(min, value));
    for (let i = 0; i < 5000; i++) {
        const value = arbitraryJson(random, 2);
        for (const id of ['fixed', 'relative']) {
            const n = toNumber(value);
            const expected = n === null ? null : clamp(n, modeSpec(id).depthRange);
            assert.equal(normalizeDepth(id, value), expected, `${id} ${JSON.stringify(value)}`);
        }
    }
    assert.equal(normalizeDepth('fixed', -5), 0);
    assert.equal(normalizeDepth('fixed', 150), 100);
    assert.equal(normalizeDepth('relative', -150), -100);
    assert.equal(normalizeDepth('relative', '-30'), -30);
    assert.equal(normalizeDepth('fixed', 'not a number'), null);
});

test('amOn by mode', () => {
    assert.equal(amOn('fixed', am(-10)), false);
    assert.equal(amOn('relative', am(-10)), true);
    assert.equal(amOn('fixed', am(0)), false);
    assert.equal(amOn('relative', am(0)), false);
    assert.equal(amOn('fixed', am(10)), true);
    assert.equal(amOn('relative', am(10)), true);
    assert.equal(amOn('fixed', am(10, 'sine', 0)), false);
    assert.equal(amOn('relative', am(10, 'sine', 0)), false);
    assert.equal(amOn('fixed', am(10, 'none', 5)), false);
    assert.equal(amOn('relative', am(10, 'none', 5)), false);
});

test('nothing in the mode module throws, and unknown ids are inert', () => {
    const random = seededRandom(4242);
    const calls = [
        (v) => modeOf(v),
        (v) => knownModes(v),
        (v) => modeSpec(v),
        (v) => modeDefaults(v),
        (v) => toNumber(v),
        (v) => normalizeDepth(v, v),
        (v) => normalizeDepth('fixed', v),
        (v) => normalizeDepth('relative', v),
        (v) => amOn(v, v),
        (v) => amOn('fixed', v),
        (v) => amOn('relative', v),
        (v) => appliedDepths(v, v, v),
        (v) => appliedDepths('fixed', v, v),
        (v) => appliedDepths('relative', v, v),
        (v) => channelLevel(v, v),
        (v) => channelLevel('fixed', v),
        (v) => channelLevel('relative', v),
        (v) => deviceLevel(v, v),
        (v) => deviceLevel('fixed', v),
        (v) => deviceLevel('relative', v),
        (v) => convertDepths(v, v, v, v),
        (v) => convertDepths('fixed', 'relative', v, v),
        (v) => convertDepths('relative', 'fixed', v, v),
        (v) => convertDepths('fixed', 'relative', { am1: v, am2: v }, v),
        (v) => convertDepths('relative', 'fixed', { am1: v, am2: v }, v),
        (v) => modeSpec('fixed').swing(v),
        (v) => modeSpec('relative').swing(v),
    ];
    for (let i = 0; i < 5000; i++) {
        const value = arbitraryJson(random);
        for (const call of calls) assert.doesNotThrow(() => call(value));
        assert.ok(['fixed', 'relative', null].includes(modeOf(value)), `case ${i}`);
    }

    assert.deepEqual(knownModes(), ['fixed', 'relative']);
    assert.equal(DEFAULT_AM_MODE, 'fixed');
    assert.deepEqual(MODE_DEPENDENT_FIELDS, ['amDepth', 'amDepth2']);
    assert.ok(AM_MODES instanceof Map);
    assert.deepEqual(modeDefaults('fixed'), { amDepth: 10, amDepth2: 10 });
    assert.deepEqual(modeDefaults('relative'), { amDepth: 0, amDepth2: 0 });
    for (const id of ['__proto__', 'constructor', 'toString', 'unknown', null, 1, {}, []]) {
        assert.equal(modeSpec(id), undefined);
        assert.equal(modeDefaults(id), null);
        assert.equal(normalizeDepth(id, 50), null);
        assert.equal(amOn(id, am(50)), false);
        assert.deepEqual(appliedDepths(id, am(50), off), [0, 0]);
        assert.equal(channelLevel(id, { volume: 0.5, envelope: 1, am: [0.5, 0] }), 0);
        assert.equal(deviceLevel(id, { volume: 0.5, envelope: 1, am: [0.5, 0] }), 0);
        assert.deepEqual(convertDepths(id, 'fixed', { am1: am(50), am2: off }, 50), {
            am1: { type: 'sine', depth: 0, freq: 5 },
            am2: { type: 'none', depth: 0, freq: 0 },
        });
        assert.deepEqual(convertDepths('fixed', id, { am1: am(50), am2: off }, 50), {
            am1: { type: 'sine', depth: 0, freq: 5 },
            am2: { type: 'none', depth: 0, freq: 0 },
        });
    }
});

test("amSwings: each AM's swing on the level, in volume points, by mode", () => {
    const { amSwings } = require('../../shared/am-modes.js');
    const on = (depth) => ({ type: 'sine', depth, freq: 2 });
    const idle = { type: 'none', depth: 50, freq: 2 };
    const near = (actual, expected) =>
        actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-9, `${actual} vs ${expected}`));
    near(amSwings('fixed', 75, on(20), idle), [20 * Math.SQRT1_2, 0]);
    near(amSwings('relative', 75, on(20), idle), [15, 0]);
    near(amSwings('relative', 25, on(-20), idle), [-5, 0]);
    near(amSwings('fixed', 50, on(20), on(40)), [10 * Math.SQRT1_2, 20 * Math.SQRT1_2]);
    near(amSwings('relative', 0, on(50), idle), [0, 0]);
    near(amSwings('relative', '50', on('40'), idle), [20, 0]);
    near(amSwings('bogus', 50, on(20), idle), [0, 0]);
    near(amSwings('fixed', null, on(20), idle), [20 * Math.SQRT1_2, 0]);
});
