'use strict';

// The analyzer charts each AM as the swing it puts on the channel's level, in volume
// points, by the step's own AM mode, so Fixed and Relative steps compare on one line; the
// hover keeps the depth as written and its mode. AM and FM axes reach below zero for
// negative depths, and the depth trend in the summary reads both AMs on both channels by
// the size of their swing.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadAnalyzer } = require('../helpers/analyzer-harness.js');

function msg(fields) {
    return {
        active: true,
        volume: 50,
        freq: 500,
        amType: 'none',
        amDepth: 10,
        amFreq: 0,
        amType2: 'none',
        amDepth2: 10,
        amFreq2: 0,
        fmType: 'none',
        fmDepth: 10,
        fmFreq: 0,
        rampRate: 0,
        rampTarget: 50,
        freqRampRate: 0,
        ...fields,
    };
}

const am = (depth, extra = {}) => ({ amType: 'sine', amDepth: depth, amFreq: 2, ...extra });
const am2 = (depth) => ({ amType2: 'sine', amDepth2: depth, amFreq2: 3 });

function trace(page, plot, name) {
    const found = page.plots[plot].traces.find((t) => t.name === name);
    assert.ok(found, `${plot} has a ${name} trace`);
    return found;
}

const close = (actual, expected, what) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);

const MIXED = {
    meta: { version: 3, amMode: 'fixed', driverName: 'T' },
    left: [
        { stamp: 0, message: msg({ volume: 75, ...am(20) }) },
        { stamp: 60000, amMode: 'relative', message: msg({ volume: 75, ...am(20) }) },
        { stamp: 120000, amMode: 'relative', message: msg({ volume: 25, ...am(-20) }) },
        { stamp: 180000, message: msg({ volume: 50, ...am(20), ...am2(20) }) },
        { stamp: 240000, message: msg({ volume: 50, amDepth: 20 }) },
    ],
    right: [
        { stamp: 0, message: msg({ fmType: 'sine', fmDepth: -380, fmFreq: 6 }) },
        { stamp: 240000, message: msg({ fmType: 'sine', fmDepth: 250, fmFreq: 6 }) },
    ],
};

test("each AM is charted as its swing in volume points, by its step's mode", async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    const left = trace(page, 'plot2', 'AM Swing L');
    const expected = [20 * Math.SQRT1_2, 15, -5, 10 * Math.SQRT1_2, 0];
    expected.forEach((value, i) => close(left.y[i], value, `left step ${i}`));
    const left2 = trace(page, 'plot2', 'AM Swing 2 L');
    close(left2.y[3], 10 * Math.SQRT1_2, 'second AM with both on is halved');
    close(left2.y[0], 0, 'second AM off');
    assert.deepEqual(page.errors, []);
});

test('the hover keeps the depth as written and its mode', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    const left = trace(page, 'plot2', 'AM Swing L');
    assert.deepEqual(Array.from(left.customdata, (d) => Array.from(d)), [
        [20, 'Fixed'],
        [20, 'Relative'],
        [-20, 'Relative'],
        [20, 'Fixed'],
        [20, 'Fixed'],
    ]);
    assert.match(left.hovertemplate, /%\{customdata\[0\]/);
    assert.match(left.hovertemplate, /%\{customdata\[1\]\}/);
});

test('the AM and FM depth axes reach below zero for negative values', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    const amRange = page.plots.plot2.layout.yaxis.range;
    assert.ok(amRange[0] <= -5, `AM axis ${amRange} shows the -5 swing`);
    assert.ok(amRange[1] >= 15, `AM axis ${amRange} shows the 15 swing`);
    const fmRange = page.plots.plot3.layout.yaxis.range;
    assert.ok(fmRange[0] <= -380, `FM axis ${fmRange} shows -380`);
    assert.ok(fmRange[1] >= 250, `FM axis ${fmRange} shows 250`);
});

test('a script with no AM on still gets a usable AM axis', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [{ stamp: 0, message: msg({}) }, { stamp: 60000, message: msg({}) }],
    });
    const [low, high] = page.plots.plot2.layout.yaxis.range;
    assert.ok(Number.isFinite(low) && Number.isFinite(high) && high > low, `AM axis ${low}..${high}`);
});

const MINUTE = 60000;

test('the depth trend reads the second AM, and the right channel, at their own times', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ ...am(20) }) },
            { stamp: 40 * MINUTE, message: msg({ ...am(20), ...am2(80) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(20), ...am2(80) }) },
        ],
        right: [
            { stamp: 0, message: msg({ ...am(20) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(20) }) },
        ],
    });
    assert.match(page.flavorText(), /got deeper as it went on/);
});

test('the depth trend reads the right channel', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ ...am(20) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(20) }) },
        ],
        right: [
            { stamp: 0, message: msg({ ...am(20) }) },
            { stamp: 40 * MINUTE, message: msg({ ...am(90) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(90) }) },
        ],
    });
    assert.match(page.flavorText(), /got deeper as it went on/);
});

test('one Fixed AM at depth 40 still reads as a fairly consistent depth, as it did before', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ ...am(40) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(40) }) },
        ],
    });
    assert.match(page.flavorText(), /The depth remained fairly consistent/);
});

test('one Fixed AM at depth 25 is too shallow to call consistent', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ ...am(25) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(25) }) },
        ],
    });
    assert.doesNotMatch(page.flavorText(), /fairly consistent/);
});

test('swings are charted from the depth and volume the player plays, clamped to their ranges', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: msg({ volume: 80, ...am(150) }) },
            { stamp: 60000, message: msg({ volume: 150, ...am(-150) }) },
            { stamp: 120000, amMode: 'fixed', message: msg({ volume: 50, ...am(250) }) },
        ],
    });
    const left = trace(page, 'plot2', 'AM Swing L');
    close(left.y[0], 80, 'Relative depth 150 plays as 100');
    close(left.y[1], -100, 'volume 150 plays as 100');
    close(left.y[2], 100 * Math.SQRT1_2, 'Fixed depth 250 plays as 100');
});

test('a step that leaves out a field keeps playing the last one, and is charted so', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const step2 = msg({ volume: 60 });
    delete step2.amDepth;
    delete step2.amType;
    delete step2.amFreq;
    await page.load({
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: msg({ volume: 50, ...am(40) }) },
            { stamp: 60000, message: step2 },
        ],
    });
    const left = trace(page, 'plot2', 'AM Swing L');
    close(left.y[1], 24, 'the AM at 40 plays on at volume 60');
    assert.deepEqual(Array.from(left.customdata[1]), [40, 'Relative']);
});

test('the depth trend is by the size of the swing: an inverted AM is as deep as an upright one', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: msg({ ...am(-60) }) },
            { stamp: 20 * MINUTE, message: msg({ ...am(-60) }) },
            { stamp: 40 * MINUTE, message: msg({ ...am(60) }) },
            { stamp: 60 * MINUTE, message: msg({ ...am(60) }) },
        ],
    });
    const text = page.flavorText();
    assert.doesNotMatch(text, /got deeper/);
    assert.doesNotMatch(text, /ease off/);
    assert.deepEqual(page.errors, []);
});
