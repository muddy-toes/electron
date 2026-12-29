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
    expected.forEach((value, i) => close(drawnAt(left, i * MINUTE), value, `left step ${i}`));
    const left2 = trace(page, 'plot2', 'AM Swing 2 L');
    close(drawnAt(left2, 3 * MINUTE), 10 * Math.SQRT1_2, 'second AM with both on is halved');
    close(drawnAt(left2, 0), 0, 'second AM off');
    assert.deepEqual(page.errors, []);
});

test('the hover keeps the depth as written and its mode', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);

    const left = trace(page, 'plot2', 'AM Swing L');
    const steps = [0, 1, 2, 3, 4].map((n) => Array.from(left.x).indexOf(at(n * MINUTE)));
    assert.deepEqual(steps.map((i) => Array.from(left.customdata[i])), [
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
    close(drawnAt(left, 0), 80, 'Relative depth 150 plays as 100');
    close(drawnAt(left, 60000), -100, 'volume 150 plays as 100');
    close(drawnAt(left, 120000), 100 * Math.SQRT1_2, 'Fixed depth 250 plays as 100');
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
    close(drawnAt(left, 60000), 24, 'the AM at 40 plays on at volume 60');
    assert.deepEqual(Array.from(left.customdata[Array.from(left.x).indexOf(at(60000))]), [40, 'Relative']);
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
    const amX = Array.from(trace(page, 'plot2', 'AM Swing L').x);
    assert.ok(amX.includes(at(0)) && amX.includes(at(MINUTE)), 'the steps at 0 and 1 minute');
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

// The value a drawn line shows at a time: along a slope between points, the later of two
// points at one time from that time on
function drawnAt(line, ms) {
    const xs = Array.from(line.x, (x) => Date.parse(`${x}Z`));
    let value = null;
    for (let i = 0; i < xs.length; i++) {
        if (xs[i] > ms) {
            if (i === 0 || line.line.shape === 'hv' || line.y[i - 1] === null || line.y[i] === null) return value;
            const span = xs[i] - xs[i - 1];
            return span === 0 ? line.y[i] : line.y[i - 1] + (line.y[i] - line.y[i - 1]) * (ms - xs[i - 1]) / span;
        }
        value = line.y[i];
    }
    return value;
}

function checkDrawn(line, expected, what) {
    for (const [ms, value] of expected) {
        const drawn = drawnAt(line, ms);
        if (value === null) assert.equal(drawn, null, `${what} at ${ms} ms`);
        else assert.ok(Math.abs(drawn - value) < 1e-6, `${what} at ${ms} ms: drawn ${drawn}, plays ${value}`);
    }
}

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
        right: [{ stamp: 0, message: msg({}) }, { stamp: 140000, message: msg({}) }],
    });

    const volume = trace(page, 'plot1', 'Volume Left');
    checkDrawn(volume, [
        [0, 20],
        [15000, 35],
        [30000, 50],
        [59000, 50],
        [60000, 40],
        [119000, 40],
        [120000, 10],
        [130000, 5],
        [140000, 0],
    ], 'volume');
    const freq = trace(page, 'plot1', 'AP Freq L');
    checkDrawn(freq, [
        [0, 500],
        [30000, 800],
        [59900, 1099],
        [60000, 2990],
        [60500, 2995],
        [61000, 3000],
        [119000, 3000],
        [120000, 500],
        [140000, 500],
    ], 'frequency');
    assert.ok(page.plots.plot1.layout.yaxis.range[1] >= 3000, 'the frequency axis covers the ramp to 3000');
});

test('a ramp is drawn from values held to their ranges, at rates held to theirs', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 150, rampTarget: 200, rampRate: 1, freq: 5000, freqRampRate: 1 }) },
            { stamp: 10000, message: msg({ volume: 0, rampTarget: 100, rampRate: 50, freq: 5, freqRampRate: -1 }) },
            { stamp: 20000, message: msg({ volume: 0, rampTarget: 7, rampRate: 0.7, freq: 20, freqRampRate: -40 }) },
            { stamp: 40000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [
        [0, 100],
        [9000, 100],
        [10000, 0],
        [15000, 50],
        [19000, 90],
        [29900, 6.93],
        [30000, 7],
        [39000, 7],
    ], 'volume');
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [
        [0, 3000],
        [9000, 3000],
        [10000, 10],
        [19000, 10],
        [20000, 20],
        [20100, 10],
        [39000, 10],
    ], 'frequency');
});

test('a step that leaves out its volume, rate or target plays on with the last, as the player does', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const bare = (fields) => {
        const m = msg(fields);
        for (const key of ['volume', 'rampRate', 'rampTarget', 'freq']) if (!(key in fields)) delete m[key];
        return m;
    };
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 0, rampTarget: 100, rampRate: 1, freq: 400 }) },
            { stamp: 10000, message: bare({ volume: 5 }) },
            { stamp: 20000, message: bare({ volume: null }) },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[10000, 5], [15000, 10], [20000, 15], [25000, 20]], 'volume');
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[15000, 400], [25000, 400]], 'frequency');
});

test('a stopped channel is drawn silent, and a fade that stops at its target drops to silence there', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, rampTarget: 20, rampRate: 1, stopAtTarget: true }) },
            { stamp: 60000, message: msg({ volume: 30 }) },
            { stamp: 70000, message: { active: false, rampRate: 1, rampTarget: 100 } },
            { stamp: 80000, message: msg({ volume: 40 }) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [
        [15000, 35],
        [29900, 20.1],
        [30000, 0],
        [59000, 0],
        [60000, 30],
        [70000, 0],
        [79000, 0],
        [80000, 40],
    ], 'volume');
});

// The point Plotly's hover shows for a line at a time: its nearest, the later on a tie
function nearestPoint(line, ms) {
    const xs = Array.from(line.x, (x) => Date.parse(`${x}Z`));
    let best = 0;
    xs.forEach((x, i) => {
        if (Math.abs(x - ms) <= Math.abs(xs[best] - ms)) best = i;
    });
    return { y: line.y[best], customdata: line.customdata?.[best], gap: Math.abs(xs[best] - ms) };
}

test('the hover shows what is playing: every line has a point within a five-hundredth of the session', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const HOUR = 60 * MINUTE;
    await page.load({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: msg({ volume: 40, amType: 'sine', amDepth: 20, amFreq: 1 }) },
            {
                stamp: HOUR,
                message: msg({ volume: 0, rampTarget: 100, rampRate: 0.05, amType: 'sine', amDepth: 40, amFreq: 2 }),
            },
            { stamp: 2 * HOUR, message: msg({}) },
        ],
    });
    for (const plot of ['plot1', 'plot2', 'plot3']) {
        assert.equal(page.plots[plot].layout.hoverdistance, undefined, `${plot} keeps Plotly's hover cutoff`);
        for (const line of page.plots[plot].traces.filter((tr) => tr.mode === 'lines')) {
            for (const ms of [0.3, 0.7, 0.99, 1.4].map((h) => h * HOUR)) {
                const { gap } = nearestPoint(line, ms);
                assert.ok(gap <= 2 * HOUR / 500 / 2 + 1, `${plot} ${line.name} at ${ms}: nearest point ${gap} ms off`);
            }
        }
    }
    const swing = trace(page, 'plot2', 'AM Swing L');
    const at45 = nearestPoint(swing, 0.75 * HOUR);
    close(at45.y, 20 * Math.SQRT1_2, 'the first step, 45 minutes in');
    assert.deepEqual(Array.from(at45.customdata), [20, 'Fixed']);
    const volume = trace(page, 'plot1', 'Volume Left');
    assert.equal(nearestPoint(volume, 0.75 * HOUR).y, 40, 'the first volume, 45 minutes in');
    const ramping = nearestPoint(volume, 1.5 * HOUR);
    assert.ok(Math.abs(ramping.y - 90) < 0.5, `halfway up the ramp: ${ramping.y}`);
});

test('the bottle prompts are on the time axis too', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({ ...MIXED, bottle: [{ stamp: 90000, message: 5 }] });
    const bottle = page.plots.plot1.traces.find((tr) => tr.name === 'Poppers Prompts');
    assert.ok(bottle, 'a bottle trace');
    assert.deepEqual(Array.from(bottle.x), [at(90000)]);
});

test('the time axis is ticked every 10 minutes on the same naive times', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [{ stamp: 0, message: msg({}) }, { stamp: 25 * MINUTE, message: msg({}) }],
    });
    const { tickvals, ticktext } = page.plots.plot1.layout.xaxis;
    assert.deepEqual(Array.from(tickvals), [at(10 * MINUTE), at(20 * MINUTE)]);
    assert.deepEqual(Array.from(ticktext), ['10m', '20m']);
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

test('the paired axes read numbers written as text, and a vanishing value cannot stall them', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: msg({ fmType: 'sine', fmDepth: '-300', fmFreq: '40' }) },
            { stamp: 60000, message: msg({ fmType: 'sine', fmDepth: '-300', fmFreq: '40' }) },
        ],
    });
    const { yaxis, yaxis2 } = page.plots.plot3.layout;
    assert.ok(yaxis.range[0] <= -300, `FM depth axis ${yaxis.range}`);
    assert.ok(yaxis2.range[1] >= 40, `FM frequency axis ${yaxis2.range} shows 40 Hz`);

    await page.load({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: msg({ fmType: 'sine', fmDepth: -300, fmFreq: 5e-324 }) },
            { stamp: 60000, message: msg({}) },
        ],
    }, 'tiny.json');
    assert.ok(page.plots.plot3, 'the charts are drawn');
    assert.deepEqual(page.errors, []);
});

test('the frequency axis covers where a ramp takes the frequency, not only the steps as written', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ freq: 500, freqRampRate: 1 }) },
            { stamp: 60000, message: msg({ freq: 500 }) },
        ],
    });
    assert.ok(
        page.plots.plot1.layout.yaxis.range[1] >= 1100,
        `axis ${page.plots.plot1.layout.yaxis.range} shows the ramp to 1100`,
    );
});

test('a stop step leaves what the channel plays after it alone, whatever fields it names', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, freq: 500 }) },
            { stamp: 10000, message: { active: false, volume: 90, freq: 900, rampRate: 1, rampTarget: 100 } },
            { stamp: 20000, message: { active: true } },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[15000, 0], [20000, 50], [29000, 50]], 'volume');
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[15000, 500], [20000, 500], [29000, 500]], 'frequency');
});

test('a ramp already at its target is over, so a later step naming only a target does not ramp', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, rampTarget: 50, rampRate: 1 }) },
            { stamp: 10000, message: { active: true, rampTarget: 100 } },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[15000, 50], [29000, 50]], 'volume');
});

test("a ramp ends where the player calls it reached, to the field's 0.001", async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 0, rampTarget: 1.0004, rampRate: 1, stopAtTarget: true }) },
            { stamp: 10000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[900, 0.9], [1000, 0], [5000, 0]], 'volume');
});

test('a step that stops at its target, already there, stops: at once if silent, a step on if playing', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, rampTarget: 50, rampRate: 0, stopAtTarget: true }) },
            { stamp: 10000, message: msg({ volume: 30 }) },
            { stamp: 20000, message: msg({ volume: 30, rampTarget: 30, rampRate: 1, stopAtTarget: true }) },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [
        [0, 0],
        [5000, 0],
        [10000, 30],
        [20000, 30],
        [20100, 0],
        [25000, 0],
    ], 'volume');
});

test('stopAtTarget counts only on a step that names its volume and target, as the player has it', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, rampTarget: 20, rampRate: 0 }) },
            { stamp: 10000, message: { active: true, rampRate: 5, stopAtTarget: true } },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[16000, 20], [20000, 20], [29000, 20]], 'volume');
});

test('a fade that stops its channel stops its frequency ramp too', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            {
                stamp: 0,
                message: msg({
                    volume: 50,
                    rampTarget: 45,
                    rampRate: 1,
                    stopAtTarget: true,
                    freq: 500,
                    freqRampRate: 1,
                }),
            },
            { stamp: 60000, message: msg({}) },
        ],
    });
    checkDrawn(
        trace(page, 'plot1', 'AP Freq L'),
        [[2500, 525], [4900, 549], [5000, 549], [30000, 549], [59000, 549]],
        'frequency',
    );
});

test('a frequency ramp runs at most 10 Hz a step, and ends with a step that leaves its rate out', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const noRate = msg({ freq: 700 });
    delete noRate.freqRampRate;
    delete noRate.freq;
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ freq: 500, freqRampRate: 20 }) },
            { stamp: 10000, message: noRate },
            { stamp: 20000, message: msg({}) },
        ],
    });
    checkDrawn(
        trace(page, 'plot1', 'AP Freq L'),
        [[1000, 600], [5000, 1000], [10000, 1500], [15000, 1500]],
        'frequency',
    );
});

test('a playing channel told to stop at the target it is at, with no ramp, stops a step on and stays silent', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 30 }) },
            { stamp: 10000, message: msg({ volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true }) },
            { stamp: 20000, message: msg({ volume: 50, rampTarget: 50.0004, rampRate: 0, stopAtTarget: true }) },
            { stamp: 30000, message: msg({}) },
        ],
    });
    const volume = trace(page, 'plot1', 'Volume Left');
    const xs = Array.from(volume.x, (x) => Date.parse(`${x}Z`));
    assert.ok(xs.every((x, i) => i === 0 || x >= xs[i - 1]), 'the line runs forwards in time');
    checkDrawn(volume, [[10000, 30], [10100, 0], [15000, 0], [19000, 0], [20000, 0], [25000, 0]], 'volume');
});

test('a stop step silences the channel for the next step that stops at the target it is at', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 30 }) },
            { stamp: 10000, message: { active: false } },
            { stamp: 20000, message: msg({ volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true }) },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[20000, 0], [20050, 0], [25000, 0]], 'volume');
});

test('a stop due a step on does not come if the next step is sooner', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 30 }) },
            { stamp: 10000, message: msg({ volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true }) },
            { stamp: 10050, message: msg({ volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true }) },
            { stamp: 20000, message: msg({}) },
        ],
    });
    checkDrawn(
        trace(page, 'plot1', 'Volume Left'),
        [[10000, 30], [10050, 30], [10100, 30], [10150, 0], [15000, 0]],
        'volume',
    );
});

test('a ramp clipped at its target or bound on its last step is drawn as it plays', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 0, rampTarget: 10.5, rampRate: 10, freq: 2985, freqRampRate: 10 }) },
            { stamp: 10000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[900, 9], [1000, 10], [1100, 10.5], [1050, 10.25]], 'volume');
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[100, 2995], [200, 3000], [150, 2997.5], [5000, 3000]], 'frequency');
});

test('numbers written as text are read as the player reads them, and a field it cannot read plays on', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 40, freq: 500, freqRampRate: 1 }) },
            { stamp: 10000, message: msg({ volume: '50abc', freq: 'abc', freqRampRate: null }) },
            { stamp: 20000, message: msg({ volume: 'x', freq: '0x40', freqRampRate: 0 }) },
            { stamp: 30000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[15000, 50], [25000, 50]], 'volume');
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[10000, 600], [15000, 650], [20000, 10], [25000, 10]], 'frequency');
});

test('every line in a chart has a point wherever another does, so the hover lists every channel', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        ...MIXED,
        bottle: [{ stamp: 90000, message: 5 }],
        right: [...MIXED.right.slice(0, 1), { stamp: 77777, message: msg({ volume: 33 }) }, ...MIXED.right.slice(1)],
    });
    for (const plot of ['plot1', 'plot2', 'plot3']) {
        const lines = page.plots[plot].traces.filter((tr) => tr.mode === 'lines');
        const all = new Set(page.plots[plot].traces.flatMap((tr) => Array.from(tr.x)));
        for (const line of lines) {
            const own = new Set(Array.from(line.x));
            const missing = [...all].filter((x) => !own.has(x));
            assert.deepEqual(missing, [], `${plot} ${line.name}`);
        }
    }
});

test('a zoomed chart gets points every five-hundredth of what it shows, so its hover stays on what plays', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const HOUR = 60 * MINUTE;
    await page.load({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: msg({ volume: 40, amType: 'sine', amDepth: 20, amFreq: 1 }) },
            { stamp: HOUR, message: msg({ volume: 60, amType: 'sine', amDepth: 40, amFreq: 2 }) },
            { stamp: 2 * HOUR, message: msg({}) },
        ],
    });
    const from = HOUR - 2 * MINUTE;
    const to = HOUR - MINUTE;
    page.zoom('plot2', [at(from), at(to)]);
    const swing = trace(page, 'plot2', 'AM Swing L');
    const shown = Array.from(swing.x, (x) => Date.parse(`${x}Z`)).filter((ms) => ms >= from && ms <= to);
    assert.ok(shown.length >= 400, `${shown.length} points in the zoomed minute`);
    const near = nearestPoint(swing, from + 50000);
    assert.ok(near.gap <= MINUTE / 500, `nearest point ${near.gap} ms off`);
    close(near.y, 20 * Math.SQRT1_2, 'the first step plays on to the hour');
    assert.deepEqual(page.plots.plot2.layout.xaxis.range, [at(from), at(to)], 'the zoom is kept');

    page.zoom('plot2', null);
    assert.deepEqual(
        Array.from(page.plots.plot2.layout.xaxis.range),
        [at(0), at(2 * HOUR)],
        'reset to the whole session',
    );
    const after = Array.from(trace(page, 'plot2', 'AM Swing L').x, (x) => Date.parse(`${x}Z`));
    const stillDense = after.filter((ms) => ms >= from && ms <= to).length;
    assert.ok(stillDense < 10, `back to the whole session's points: ${stillDense} in the old window`);
});

test('a chart still resamples on a zoom after a file that failed to load', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const HOUR = 60 * MINUTE;
    const script = {
        meta: { version: 2 },
        left: [{ stamp: 0, message: msg({}) }, { stamp: 2 * HOUR, message: msg({}) }],
    };
    await page.load(script);
    await page.loadRaw('{ not json', 'broken.json');
    await page.load(script, 'again.json');
    page.zoom('plot1', [at(HOUR), at(HOUR + MINUTE)]);
    const shown = Array.from(trace(page, 'plot1', 'Volume Left').x, (x) => Date.parse(`${x}Z`))
        .filter((ms) => ms >= HOUR && ms <= HOUR + MINUTE);
    assert.ok(shown.length >= 400, `${shown.length} points in the zoomed minute`);
});

test('a frequency ramp that reaches its bound is over, so a later step that nulls its rate holds', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ freq: 2990, freqRampRate: 10 }) },
            { stamp: 10000, message: msg({ freq: 500, freqRampRate: null }) },
            { stamp: 20000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[12000, 500], [15000, 500], [19000, 500]], 'frequency');
});

test('a ramp at a vanishing rate is drawn at once, not stepped to its end', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const begun = Date.now();
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 50, rampTarget: 50.0001, rampRate: 1e-15 }) },
            { stamp: 10000, message: msg({ volume: 20, rampTarget: 20.0004, rampRate: 1e-300 }) },
            { stamp: 20000, message: msg({}) },
        ],
    });
    assert.ok(Date.now() - begun < 5000, `drawn in ${Date.now() - begun} ms`);
    // The player calls each reached a step in, where it is, a hair short of its target
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[5000, 50], [15000, 20]], 'volume');
});

test('a script of 60000 steps a channel is charted', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    const steps = Array.from({ length: 60000 }, (_, i) => ({
        stamp: i * 1000,
        message: msg({ volume: i % 100, rampTarget: 50, rampRate: i % 3, freq: 400 + (i % 50), freqRampRate: 1 }),
    }));
    await page.load({ meta: { version: 2 }, left: steps, right: steps });
    assert.deepEqual(page.errors, []);
    assert.ok(page.plots.plot1.layout.yaxis.range[1] >= 449, 'the frequency axis is set');
});

test('a slow ramp over a real distance is drawn at once too', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ volume: 0, rampTarget: 100, rampRate: 1e-14 }) },
            { stamp: 10000, message: msg({ volume: 0, rampTarget: 100, rampRate: 1e-300 }) },
            { stamp: 20000, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'Volume Left'), [[5000, 0], [15000, 0]], 'volume');
});

test('a frequency ramp that lands on its bound runs on until a step would pass it, as on the player', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: msg({ freq: 2999, freqRampRate: 0.1 }) },
            { stamp: 1050, message: msg({ freq: 500, freqRampRate: null }) },
            { stamp: 3050, message: msg({}) },
        ],
    });
    checkDrawn(trace(page, 'plot1', 'AP Freq L'), [[1000, 3000], [1050, 500], [2050, 501]], 'frequency');
});

test('a relayout that leaves the time axis whole, such as a zoom on volume alone, does not redraw', async (t) => {
    const page = await loadAnalyzer();
    t.after(() => page.close());
    await page.load(MIXED);
    const drawn = page.plots.plot2.traces;
    page.zoom('plot2', null);
    assert.equal(page.plots.plot2.traces, drawn);
});
