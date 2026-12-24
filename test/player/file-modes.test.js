'use strict';

// Files own the modes of the channels they play: their steps, Apply, pause, resume and
// seek use the step in effect's mode, and a channel left in another mode when a file
// ends or is cancelled is stopped and converted to the instance's mode.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { appliedDepths, channelLevel, convertDepths } = require('../../shared/am-modes.js');
const { readScript } = require('../../shared/script-reader.js');
const { convertSS4 } = require('../../shared/ss4.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');
const { W_COMBOS, amPair, assertModeFadeBound, formulaPeak, graphPeak } = require('../helpers/mode-bounds.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const SS4 = fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'ss4-chrome', 'inputs', 'basic.SmrtStm4'),
    'utf8',
);
const LONG_SS4 =
    '<Session Channels="2"><Tracks><Track Time="1e300"><Subtracks Length="2"><Subtrack><Vol V="0,5" /></Subtrack><Subtrack><Vol V="0,5" /></Subtrack></Subtracks></Track></Tracks></Session>';

function channel(fields) {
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
        tOn: 0.1,
        tOff: 0,
        tAtt: 0.1,
        ...fields,
    };
}

function setChannel(page, ch, values) {
    const $col = page.$(`#${ch}-channel-column`);
    for (const [name, value] of Object.entries(values)) {
        $col.find(`[name="${name}"]`).val(value);
    }
}

async function loadInto(page, script, filename = 'test.json') {
    const picker = page.window.document.getElementById('load-file-picker');
    const text = typeof script === 'string' ? script : JSON.stringify(script);
    const file = new page.window.File([text], filename, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

async function openDriver(t, sessId) {
    t.mock.method(console, 'log', () => {});
    const { state, join, advance } = joinServer(t);
    const page = await loadPlayer({ mode: 'drive', sessId });
    t.after(() => page.close());
    join(page);
    advance(100);
    page.loadFile = (script, filename) => loadInto(page, script, filename);
    return { state, page, join, advance };
}

function emits(page, event, from = 0) {
    return page.socket.emitted.slice(from)
        .filter((e) => e.event === event)
        .map((e) => structuredClone(e.data));
}

async function openDrivenSession(t, sessId) {
    t.mock.method(console, 'log', () => {});
    const { state, join, advance } = joinServer(t);
    const driver = await loadPlayer({ mode: 'drive', sessId });
    join(driver);
    advance(100);
    const rider = await loadPlayer({ mode: 'play', sessId });
    join(rider);
    advance(100);
    rider.$('#initialize-audio a').trigger('click');
    advance(100);
    t.after(() => {
        driver.close();
        rider.close();
    });
    return { state, driver, rider, advance };
}

function pageStopped(page, ch) {
    const audio = page.module('/js/player/audio.js');
    const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
    return !osc.started && page.$('#controls').attr(`data-${ch}-playing`) === 'false';
}

test('a v3 Relative file on a Fixed instance plays its steps in Relative, and Apply follows the step', async (t) => {
    const { page, advance } = await openDriver(t, 'filemode01');
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed');
    const step1 = channel({
        volume: 50,
        amType: 'sine',
        amDepth: -40,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 20,
        amFreq2: 1,
    });
    const step2 = channel({ volume: 60, amType: 'sine', amDepth: 30, amFreq: 2 });
    const script = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: step1 },
            { stamp: 1000, message: step2 },
            { stamp: 300000, message: step2 },
        ],
    };
    const from = page.socket.emitted.length;
    await page.loadFile(script, 'relative.json');
    advance(1600);
    assert.equal(channels.formMode('left'), 'relative');
    assert.equal(channels.soundingMode('left'), 'relative');
    const lefts = emits(page, 'left', from);
    assert.ok(lefts.some((m) => m.active && m.amMode === 'relative'), 'steps are stamped Relative');
    assert.equal(lefts.at(-1).volume, 60);
    assert.equal(lefts.at(-1).amMode, 'relative');

    const audio = page.module('/js/player/audio.js');
    const [d1, d2] = appliedDepths('relative', ...amPair(step2));
    for (const [w1, w2] of W_COMBOS) {
        const actual = channelLevelFromGraph(page, 'left', { w1, w2 });
        const expected = channelLevel('relative', {
            volume: audio.leftOsc.output.gain.value,
            envelope: audio.leftOsc.envelope.gain.value * audio.leftOsc.modeFade.gain.value,
            am: [d1 * w1, d2 * w2],
        });
        assert.ok(Math.abs(actual - expected) < 1e-6, `step 2 w=(${w1},${w2}): ${actual} against ${expected}`);
    }

    setChannel(page, 'left', { volume: 65 });
    const applyFrom = page.socket.emitted.length;
    page.$('#left-channel-column .apply-btn').trigger('click');
    advance(600);
    const applied = emits(page, 'left', applyFrom).at(-1);
    assert.equal(applied.active, true);
    assert.equal(applied.volume, 65);
    assert.equal(applied.amMode, 'relative', 'Apply follows the step in effect');
    assert.equal(channels.formMode('left'), 'relative');
    assert.equal(channels.soundingMode('left'), 'relative');
    const relativeStep = { ...step2, volume: 65 };
    const expectedPeak = formulaPeak('relative', relativeStep);
    assert.ok(Math.abs(graphPeak(page, 'left') - expectedPeak) < 1e-3, 'Apply still sounds Relative');
    assert.deepEqual(page.errors, []);
});

test('loading a file whose first step is in another mode stops that channel first, stamped with its mode', async (t) => {
    const { page, advance } = await openDriver(t, 'filemode02');
    setChannel(page, 'left', {
        volume: 40,
        'am-type': 'sine',
        'am-depth': 30,
        'am-frequency': 2,
    });
    page.$('#left-channel-column .apply-btn').trigger('click');
    advance(600);
    const from = page.socket.emitted.length;
    const step = channel({ volume: 60, amType: 'sine', amDepth: -50, amFreq: 2 });
    await page.loadFile({
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: step }, { stamp: 300000, message: step }],
    }, 'relative.json');
    advance(50);
    const lefts = emits(page, 'left', from);
    const stopAt = lefts.findIndex((m) => m.active === false);
    const startAt = lefts.findIndex((m) => m.active === true && m.amMode === 'relative');
    assert.ok(stopAt >= 0, 'the channel was stopped');
    assert.ok(startAt > stopAt, 'the stop came before the Relative start');
    assert.equal(lefts[stopAt].amMode, 'fixed', 'the stop is stamped with the mode the channel was in');
    assert.deepEqual(page.errors, []);
});

test('replacing a playing file is an unload then a load', async (t) => {
    const { page, advance } = await openDriver(t, 'filemode03');
    const stepTimerCount = () => [...page.clock.timers.values()].filter((timer) => timer.every === 250).length;
    const A = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: channel({ volume: 11 }) },
            { stamp: 1000, message: channel({ volume: 12 }) },
            { stamp: 2000, message: channel({ volume: 13 }) },
        ],
    };
    await page.loadFile(A, 'A.json');
    advance(500);
    assert.equal(stepTimerCount(), 1, 'one step timer while A plays');
    const from = page.socket.emitted.length;
    const B = {
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: channel({ volume: 21 }) },
            { stamp: 1000, message: channel({ volume: 22 }) },
        ],
    };
    await page.loadFile(B, 'B.json');
    assert.equal(stepTimerCount(), 1, 'one step timer after replacing A with B');
    advance(3000);
    const lefts = emits(page, 'left', from);
    assert.equal(
        lefts.some((m) => m.active !== false && [11, 12, 13].includes(m.volume)),
        false,
        'no step of A after B',
    );
    assert.ok(lefts.some((m) => m.volume === 21 || m.volume === 22));
    assert.deepEqual(page.errors, []);
});

test('a seek back across a mode boundary fades in', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    page.window.p5.prototype._isSafari = () => false;
    const fixedStep = channel({ volume: 60, amType: 'sine', amDepth: 40, amFreq: 2 });
    const relativeStep = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 });
    const script = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, amMode: 'fixed', message: fixedStep },
            { stamp: 5000, message: relativeStep },
            { stamp: 10000, message: relativeStep },
        ],
    };
    await loadInto(page, script, 'mixed.json');
    page.clock.advance(7100);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.soundingMode('left'), 'relative', 'at 7 s the channel sounds Relative');

    const { $ } = page;
    $('.progress-container')[0].getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10 });
    $('#progressHandle').trigger('mousedown');
    $(page.window.document).trigger($.Event('mousemove', { clientX: 20 }));
    const t0 = page.clock.now;
    $(page.window.document).trigger('mouseup');
    assert.equal(channels.formMode('left'), 'fixed', "the seek resumes in the step in effect's mode");
    assertModeFadeBound(page, t0, formulaPeak('fixed', fixedStep), {
        label: 'seek back across a mode boundary',
        duration: 1000,
    });
    assert.equal(channels.soundingMode('left'), 'fixed');
    assert.deepEqual(page.errors, []);
});

test('at the end of a file a channel left in another mode is stopped, depths converted as a pair', async (t) => {
    const { page, advance } = await openDriver(t, 'filemode05');
    const step = channel({
        volume: 50,
        amType: 'sine',
        amDepth: -40,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 20,
        amFreq2: 1,
    });
    await page.loadFile({
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: step }, { stamp: 1000, message: step }],
    }, 'ending.json');
    const from = page.socket.emitted.length;
    advance(1500);
    const lefts = emits(page, 'left', from);
    const stop = lefts.filter((m) => m.active === false).at(-1);
    assert.ok(stop, 'the channel was stopped at the end');
    assert.equal(stop.amMode, 'relative', 'the stop is stamped with the mode the channel was in');

    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed');
    const expected = convertDepths('relative', 'fixed', {
        am1: { type: 'sine', depth: -40, freq: 2 },
        am2: { type: 'square', depth: 20, freq: 1 },
    }, 50);
    assert.equal(
        Number(page.$('#left-channel-column input[name="am-depth"]').val()),
        expected.am1.depth,
    );
    assert.equal(
        Number(page.$('#left-channel-column input[name="am2-depth"]').val()),
        expected.am2.depth,
    );
    assert.deepEqual(page.errors, []);
});

test("a v3 file's first step that omits or nulls depths takes its mode's defaults", async (t) => {
    const cases = [
        {
            name: 'omitted',
            mutate: (message) => {
                delete message.amDepth;
                delete message.amDepth2;
            },
        },
        {
            name: 'null',
            mutate: (message) => {
                message.amDepth = null;
                message.amDepth2 = null;
            },
        },
    ];
    for (const c of cases) {
        await t.test(c.name, async (t2) => {
            const { page, advance } = await openDriver(t2, `defaults0${c.name === 'null' ? '2' : '1'}`);
            setChannel(page, 'left', {
                volume: 40,
                'am-type': 'sine',
                'am-depth': 50,
                'am-frequency': 2,
                'am-mode': 'fixed',
            });
            page.$('#left-channel-column .apply-btn').trigger('click');
            advance(600);
            const step = channel({
                volume: 60,
                amType: 'sine',
                amFreq: 2,
                amType2: 'square',
                amFreq2: 1,
            });
            c.mutate(step);
            await page.loadFile({
                meta: { version: 3, amMode: 'relative' },
                left: [{ stamp: 0, message: step }, { stamp: 300000, message: step }],
            }, 'defaults.json');
            advance(1000);
            const channels = page.module('/js/player/channels.js');
            assert.equal(channels.formMode('left'), 'relative');
            assert.equal(Number(page.$('#left-channel-column input[name="am-depth"]').val()), 0);
            assert.equal(Number(page.$('#left-channel-column input[name="am2-depth"]').val()), 0);
            const widthVolume = Number(page.$('#left-channel-column input[name="volume"]').val()) / 100;
            for (const [w1, w2] of W_COMBOS) {
                const actual = channelLevelFromGraph(page, 'left', { w1, w2 });
                assert.ok(
                    Math.abs(actual - widthVolume) < 1e-3,
                    `relative defaults w=(${w1},${w2}): ${actual} against flat carrier ${widthVolume}`,
                );
            }
            assert.deepEqual(page.errors, []);
        });
    }
});

test('Play from a pause rises no faster than its fade for a Relative file on a driver page', async (t) => {
    const { driver, rider, advance } = await openDrivenSession(t, 'filepaus01');
    const step = channel({
        volume: 30,
        freq: 500,
        amType: 'sine',
        amDepth: -100,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 50,
        amFreq2: 1,
    });
    await loadInto(driver, {
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: step }, { stamp: 300000, message: step }],
        right: [{ stamp: 0, message: step }, { stamp: 300000, message: step }],
    }, 'relative-pause.json');
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(3500);
    for (const [who, page] of [['driver', driver], ['rider', rider]]) {
        for (const ch of ['left', 'right']) {
            assert.equal(pageStopped(page, ch), true, `${who} ${ch} paused to a stop`);
        }
    }

    const [d1, d2] = appliedDepths('relative', ...amPair(step));
    const targetLevels = W_COMBOS.map(([w1, w2]) =>
        channelLevel('relative', {
            volume: step.volume / 100,
            envelope: 1,
            am: [d1 * w1, d2 * w2],
        })
    );
    const steadyPeak = Math.max(...targetLevels.map(Math.abs));
    assert.ok(steadyPeak > 0, 'the steady peak is above 0');
    const t0 = driver.clock.now;
    driver.$('#playPauseButton').trigger('click');
    const checkLine = (elapsedMs) => {
        const volumePercent = Math.min(step.volume, 10 * elapsedMs / 1000);
        for (const [who, page] of [['driver', driver], ['rider', rider]]) {
            for (const ch of ['left', 'right']) {
                W_COMBOS.forEach(([w1, w2], index) => {
                    const level = channelLevelFromGraph(page, ch, { w1, w2 });
                    const line = Math.abs(targetLevels[index]) * volumePercent / step.volume + 1e-6;
                    assert.ok(
                        Math.abs(level) <= line,
                        `${who} ${ch} at ${elapsedMs} ms w=(${w1},${w2}): ${level} exceeds ${line}`,
                    );
                });
            }
        }
    };
    checkLine(0);
    while (driver.clock.now < t0 + 3200) {
        advance(10);
        checkLine(driver.clock.now - t0);
    }
    for (const [who, page] of [['driver', driver], ['rider', rider]]) {
        for (const ch of ['left', 'right']) {
            const peak = graphPeak(page, ch);
            assert.ok(
                Math.abs(peak - steadyPeak) < 1e-3,
                `${who} ${ch} at the fade's end: ${peak} against steady ${steadyPeak}`,
            );
        }
    }
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});

test('a script longer than the longest timer delay is refused by the reader and by the SS4 converter', async (t) => {
    const longJson = JSON.stringify({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: channel() },
            { stamp: 2 ** 31, message: channel() },
        ],
    });
    const read = readScript(longJson);
    assert.equal(read.ok, false);
    assert.equal(read.reason, 'script is longer than 24 hours');

    const dom = new JSDOM();
    try {
        const converted = convertSS4(LONG_SS4, dom.window.DOMParser);
        assert.equal(converted.ok, false);
        assert.equal(converted.reason, 'script is longer than 24 hours');
    } finally {
        dom.window.close();
    }

    // On the page the refusal is shown as text and nothing is scheduled
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    try {
        const picker = page.window.document.getElementById('load-file-picker');
        const file = new page.window.File([longJson], 'long.json', { type: 'application/json' });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        page.$(picker).trigger('change');
        for (let i = 0; i < 20; i++) await settle();
        assert.ok(page.$('#status-message').text().includes('script is longer than 24 hours'));
        for (const timer of page.clock.timers.values()) {
            assert.ok(timer.every === null || timer.every <= 2 ** 31 - 1, `interval ${timer.every}`);
            assert.ok(timer.at - page.clock.now <= 2 ** 31 - 1, `timeout at ${timer.at}`);
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('an SS4 file loaded on a Fixed instance and cancelled before its first step saves version 1', async (t) => {
    const { page, state, advance } = await openDriver(t, 'ss4cancel1');
    await page.loadFile(SS4, 'basic.SmrtStm4');
    const before = emits(page, 'left');
    const loadStops = before.filter((m) => m.active === false);
    assert.ok(loadStops.length >= 1, 'the load stopped the channel before the file started');
    for (const stop of loadStops) {
        assert.equal(stop.amMode, 'fixed', 'the load stop is stamped with the mode the channel was in');
    }
    page.$('#cancel-script').trigger('click');
    advance(10);
    const after = emits(page, 'left');
    const cancelStop = after.slice(before.length).filter((m) => m.active === false).at(-1);
    assert.ok(cancelStop, 'cancel stopped the channel');
    assert.equal(cancelStop.amMode, 'relative', 'the cancel stop is stamped with the mode the file owned');
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed', 'the form returned to Fixed');

    const exported = JSON.parse(state.getSessionMessages('ss4cancel1'));
    assert.equal(exported.meta.version, 1, 'a stop alone did not make the Fixed session version 3');
    assert.equal(Object.hasOwn(exported.meta, 'amMode'), false);
    assert.deepEqual(page.errors, []);
});

test('the same file played in the script player and in the playlist gives the same sequence of starts and stops', async (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-stops-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = {
        meta: { version: 1 },
        left: [
            { stamp: 0, message: channel({ volume: 40, active: true }) },
            { stamp: 1000, message: channel({ volume: 40, active: false }) },
            { stamp: 2000, message: channel({ volume: 60, active: true }) },
            { stamp: 5000, message: channel({ volume: 60, active: true }) },
        ],
    };
    fs.writeFileSync(path.join(dir, 'stops.json'), JSON.stringify(script));
    const { state, join, advance } = joinServer(t);
    const playlistId = 'playlst001';
    const scriptId = 'scptrun001';
    state.startPlaylistDriver({ sessId: playlistId, directory: dir, channels: ['left'] });
    const rider = await loadPlayer({ mode: 'play', sessId: playlistId });
    t.after(() => rider.close());
    const received = [];
    const receive = rider.socket.receive.bind(rider.socket);
    rider.socket.receive = (event, data) => {
        if (event === 'left') received.push(structuredClone(data));
        receive(event, data);
    };
    join(rider);
    advance(100);
    rider.$('#initialize-audio a').trigger('click');
    advance(100);

    const driver = await loadPlayer({ mode: 'drive', sessId: scriptId });
    t.after(() => driver.close());
    join(driver);
    advance(100);
    await loadInto(driver, script, 'stops.json');
    advance(3000);

    const collapse = (sequence) => sequence.filter((value, i) => i === 0 || value !== sequence[i - 1]);
    const playlistSequence = collapse(received.map((m) => m.active));
    const scriptSequence = collapse(emits(driver, 'left').map((m) => m.active));
    assert.ok(playlistSequence.includes(true), 'the playlist played a start');
    assert.ok(playlistSequence.includes(false), 'the playlist played a stop');
    assert.deepEqual(scriptSequence, playlistSequence);
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});
