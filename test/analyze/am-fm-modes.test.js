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

// --- Time axis, held steps, ramps and aligned zero lines ---

const at = (ms) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');

test('times are offsets from the start, in any timezone: the axis takes naive times, not epoch milliseconds', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    for (const plot of ['plot1', 'plot2', 'plot3']) {
        const { traces, layout } = page.plots[plot];
        for (const tr of traces) {
            for (const x of tr.x) assert.match(String(x), /^1970-01-0\d \d\d:\d\d:\d\d\.\d{3}$/, `${plot} ${tr.name}`);
        }
        assert.equal(layout.xaxis.hoverformat, '%H:%M:%S', `${plot} unified hover header`);
        assert.deepEqual(Array.from(layout.xaxis.range), [at(0), at(4 * MINUTE)], `${plot} range`);
        assert.ok(Array.from(layout.xaxis.tickvals).every((v) => /^1970-01-01 /.test(v)), `${plot} ticks`);
    }
    assert.deepEqual(Array.from(trace(page, 'plot2', 'AM Swing L').x).slice(0, 2), [at(0), at(MINUTE)]);
});

test('settings are drawn as held steps: each holds until the next step', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    for (
        const [plot, name] of [
            ['plot2', 'AM Swing L'],
            ['plot2', 'AM Freq L'],
            ['plot2', 'AM Swing 2 R'],
            ['plot3', 'FM Depth L'],
            ['plot3', 'FM Freq R'],
        ]
    ) {
        assert.equal(trace(page, plot, name).line.shape, 'hv', `${plot} ${name}`);
    }
});

test('a volume ramp is drawn as a slope to its target, then held; a frequency ramp until its bound or the next step', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 20, rampTarget: 50, rampRate: 1, freq: 500, freqRampRate: 1 }) },
            { stamp: 60000, message: msg({ volume: 40, freq: 2990, freqRampRate: 1 }) },
            { stamp: 120000, message: msg({ volume: 10, rampTarget: 0, rampRate: 0.5 }) },
        ],
    });

    const volume = trace(page, 'plot1', 'Volume Left');
    assert.deepEqual(
        Array.from(volume.x, (x, i) => [x, volume.y[i]]),
        [
            [at(0), 20],
            [at(30000), 50],
            [at(60000), 50],
            [at(60000), 40],
            [at(120000), 40],
            [at(120000), 10],
        ],
        'the 1 %/s ramp reaches 50 at 30 s; the last step ramps to the end of the session, which is its own stamp',
    );
    assert.equal(volume.line.shape, 'linear');

    const freq = trace(page, 'plot1', 'AP Freq L');
    assert.deepEqual(
        Array.from(freq.x, (x, i) => [x, freq.y[i]]),
        [
            [at(0), 500],
            [at(60000), 1100],
            [at(60000), 2990],
            [at(61000), 3000],
            [at(120000), 3000],
            [at(120000), 500],
        ],
        '1 Hz a step is 10 Hz/s: 500 to 1100 in 60 s; 2990 reaches 3000 in 1 s and holds',
    );
});

test("each chart's right-hand axis puts its zero level with the left-hand axis's, and labels no negatives", async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    for (const plot of ['plot2', 'plot3']) {
        const { yaxis, yaxis2 } = page.plots[plot].layout;
        const [lo, hi] = yaxis.range;
        const [lo2, hi2] = yaxis2.range;
        assert.ok(lo < 0 && hi > 0, `${plot} left axis spans zero`);
        assert.ok(Math.abs(lo / hi - lo2 / hi2) < 1e-9, `${plot}: zeros level (${lo}..${hi} vs ${lo2}..${hi2})`);
        const ticks = Array.from(yaxis2.tickvals);
        assert.ok(
            ticks.length >= 2 && ticks[0] === 0 && ticks.every((v) => v >= 0 && v <= hi2),
            `${plot} ticks ${ticks}`,
        );
    }
});

test('with nothing below zero, the right-hand axis starts at zero as before', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [{ stamp: 0, message: msg({ ...am(20) }) }, { stamp: 60000, message: msg({ ...am(20) }) }],
    });
    const { yaxis, yaxis2 } = page.plots.plot2.layout;
    assert.equal(yaxis.range[0], 0);
    assert.equal(yaxis2.range[0], 0);
});

test('a left-hand axis with only negative values still leaves room for the right-hand one above zero', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: msg({ ...am(-40) }) }, { stamp: 60000, message: msg({ ...am(-40) }) }],
    });
    const { yaxis, yaxis2 } = page.plots.plot2.layout;
    assert.ok(yaxis.range[1] > 0, `left axis ${yaxis.range}`);
    assert.ok(yaxis2.range[1] > 0, `right axis ${yaxis2.range}`);
    assert.ok(Math.abs(yaxis.range[0] / yaxis.range[1] - yaxis2.range[0] / yaxis2.range[1]) < 1e-9);
});
