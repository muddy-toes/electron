'use strict';

// FM depth runs from -1000 to 1000 Hz. A negative depth plays the FM wave inverted, as
// SmartStim plays a negative BFM_MD: the modulator's gain goes below zero rather than to
// zero, and the driver's controls reach the whole range. A script carries one only as
// version 3; the reader plays an earlier version's as 0.

const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));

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

async function loadInto(page, script, filename = 'test.json') {
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([JSON.stringify(script)], filename, {
        type: 'application/json',
    });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

function fmStep(fmDepth) {
    return channel({ fmType: 'sine', fmDepth, fmFreq: 6 });
}

test('a negative FM depth plays the FM wave inverted, and a depth past -1000 is held there', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const { $, clock } = page;
    const audio = page.module('/js/player/audio.js');

    await loadInto(page, {
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: fmStep(-380) },
            { stamp: 1000, message: fmStep(-5000) },
            { stamp: 2000, message: fmStep(0) },
            { stamp: 300000, message: channel({}) },
        ],
        right: [
            { stamp: 0, message: fmStep(380) },
            { stamp: 300000, message: channel({}) },
        ],
    }, 'negative-fm.json');

    clock.advance(300);
    const $left = $('#left-channel-column');
    assert.equal($left.find('input[name="fm-depth"]').val(), '-380', 'the field keeps the sign');
    assert.equal(audio.fModL.output.gain.value, -380, 'the left FM modulator plays at -380 Hz');
    assert.equal(audio.fModR.output.gain.value, 380, 'the right FM modulator plays at +380 Hz');

    clock.advance(1000);
    assert.equal($left.find('input[name="fm-depth"]').val(), '-1000', 'the field is held to -1000');
    assert.equal(audio.fModL.output.gain.value, -1000, 'the modulator is held to -1000 Hz');

    clock.advance(1000);
    assert.equal(audio.fModL.output.gain.value, 0, 'a depth of 0 turns FM off');
    assert.deepEqual(page.errors, []);
});

test("the driver's FM depth slider and spinner run from -1000 to 1000", async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const { $ } = page;
    const $col = $('#left-channel-column');

    const $slider = $col.find('input.range-slider[data-target-field="fm-depth"]');
    assert.equal($slider.attr('min'), '-1000');
    assert.equal($slider.attr('max'), '1000');

    const $spinner = $col.find('input[name="fm-depth"]');
    assert.equal($spinner.spinner('option', 'min'), -1000);
    assert.equal($spinner.spinner('option', 'max'), 1000);
    assert.equal(
        $col.find('input[name="fm-frequency"]').spinner('option', 'min'),
        0,
        'the FM frequency spinner still stops at 0',
    );
    assert.deepEqual(page.errors, []);
});

function legacy(name) {
    return fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy', `${name}.js`), 'utf8');
}

async function riderPage(t, sessId, moduleOverrides) {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId, moduleOverrides });
    t.after(() => page.close());
    page.window.p5.prototype._isSafari = () => false;
    page.$('#initialize-audio a').trigger('click');
    page.clock.advance(0);
    page.socket.receive('left', fmStep(-380));
    page.clock.advance(1000);
    return page;
}

test('a rider plays a negative FM depth the driver sent', async (t) => {
    const page = await riderPage(t, 'negfmride');
    const audio = page.module('/js/player/audio.js');
    assert.equal(page.$('#left-channel-column input[name="fm-depth"]').val(), '-380');
    assert.equal(audio.fModL.output.gain.value, -380);
    assert.deepEqual(page.errors, []);
});

test("an older cached rider page turns a negative FM depth's FM off, and keeps playing", async (t) => {
    const page = await riderPage(t, 'negfmold', {
        '/js/player/channels.js': legacy('channels'),
        '/js/player/channel-updates.js': legacy('channel-updates'),
    });
    const audio = page.module('/js/player/audio.js');
    assert.equal(Boolean(audio.leftOsc.started), true, 'the channel still plays');
    assert.equal(audio.fModL.output.gain.value, 0, 'its FM is off rather than inverted');
    assert.deepEqual(page.errors, []);
});

test("the Lissajous frequency axis spans a negative FM depth's swing as it does a positive one's", async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const lissajous = page.module('/js/player/visualization/lissajous.js');

    await loadInto(page, {
        meta: { version: 3, amMode: 'fixed' },
        left: [{ stamp: 0, message: fmStep(-380) }, { stamp: 300000, message: channel({}) }],
        right: [{ stamp: 0, message: channel({}) }, { stamp: 300000, message: channel({}) }],
    }, 'lissajous-fm.json');
    page.clock.advance(300);

    assert.deepEqual(Array.from(lissajous.getFrequencyLimits()), [120, 880]);
    assert.deepEqual(page.errors, []);
});

test('an SS4 FM depth of -0 converts to 0, as Chrome records it', () => {
    const { convertSS4 } = require('../../shared/ss4.js');
    const { JSDOM } = require('jsdom');
    const { DOMParser } = new JSDOM('').window;
    const sub = '<BF V="0" /><BFM_Act V="True" /><BFM_MD V="-50" /><BFM_MF V="6" />';
    const xml = `<Session Name="z" Channels="2"><Tracks><Track Name="t" Time="10" Index="0"><Subtracks Length="2">`
        + `<Subtrack Index="0">${sub}</Subtrack><Subtrack Index="1">${sub}</Subtrack>`
        + `</Subtracks></Track></Tracks></Session>`;
    const result = convertSS4(xml, DOMParser);
    assert.equal(result.ok, true, result.reason);
    assert.ok(Object.is(result.script.left[0].message.fmDepth, 0), 'not -0');
});

test('a version 1 script with a negative FM depth plays it as 0, as it did before version 3', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const audio = page.module('/js/player/audio.js');

    await loadInto(page, {
        meta: { version: 1 },
        left: [{ stamp: 0, message: fmStep(-380) }, { stamp: 300000, message: channel({}) }],
    }, 'v1-negative-fm.json');
    page.clock.advance(300);

    assert.equal(page.$('#left-channel-column input[name="fm-depth"]').val(), '0');
    assert.equal(audio.fModL.output.gain.value, 0, 'FM is off');
    assert.deepEqual(page.errors, []);
});
