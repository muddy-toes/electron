'use strict';

// The channel sliders are native range inputs: moving one edits its field without
// applying or sending anything, a field's change moves its slider, a control refresh
// moves it after a script step, and a field past the slider's range is left alone while
// the thumb pins at the end.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { joinServer } = require('../helpers/page-server.js');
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

test('the channel sliders are labelled native range inputs, with no jQuery UI slider', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const { $ } = page;

    assert.equal($('.slider-wrapper').length, 0, 'no old slider wrapper remains');
    assert.equal($('.ui-slider').length, 0, 'no jQuery UI slider is built');
    const sliders = $('.range-slider');
    assert.equal(sliders.length, 18, 'nine sliders per channel');
    sliders.each(function () {
        const $slider = $(this);
        assert.equal(this.tagName, 'INPUT');
        assert.equal($slider.attr('type'), 'range');
        assert.ok($slider.data('target-field'), 'names the field it moves');
        assert.ok($slider.data('slider-type'), 'names its control type');
        assert.ok($slider.attr('aria-label'), 'has an accessible name');
        assert.equal($slider.slider('instance'), undefined, 'is not a jQuery UI slider');
    });
    assert.deepEqual(page.errors, []);
});

test("a slider's input event writes its field and sends nothing; a field change moves the slider", async (t) => {
    t.mock.method(console, 'log', () => {});
    const { join, advance } = joinServer(t);
    const sessId = 'nativesld1';
    const page = await loadPlayer({ mode: 'drive', sessId });
    t.after(() => page.close());
    join(page);
    advance(100);
    const { $ } = page;

    const $col = $('#left-channel-column');
    const $field = $col.find('input[name="volume"]');
    const $slider = $col.find('input.range-slider[data-target-field="volume"]');
    let applied = 0;
    $(page.window).on('applied-left', () => applied++);
    let changes = 0;
    $field.on('change', () => changes++);
    const emittedBefore = page.socket.emitted.length;

    $slider.val('60').trigger('input');
    assert.equal($field.val(), '60', 'the input event wrote the field');
    assert.equal(changes, 0, 'the slider did not trigger the field change event');
    assert.equal(applied, 0, 'the slider did not apply the channel');
    assert.equal(page.socket.emitted.length, emittedBefore, 'the slider sent nothing');

    $field.val('75').trigger('change');
    assert.equal($slider.val(), '75', "the field's change event moved the slider");
    assert.deepEqual(page.errors, []);
});

test('refreshControls moves the sliders after a script step sets the fields', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const { $, clock } = page;

    await loadInto(page, {
        meta: { version: 2 },
        left: [
            {
                stamp: 0,
                message: channel({
                    volume: 75,
                    freq: 1234.5,
                    amType: 'sine',
                    amDepth: 30,
                    amFreq: 4,
                    fmType: 'sine',
                    fmDepth: 250,
                    fmFreq: 12.3,
                    rampTarget: 80,
                }),
            },
            { stamp: 300000, message: channel({ volume: 75 }) },
        ],
    }, 'sliders.json');
    clock.advance(300);

    const $col = $('#left-channel-column');
    const check = (field, value) => {
        assert.equal($col.find(`input[name="${field}"]`).val(), String(value), `${field} field`);
        const $slider = $col.find(`input.range-slider[data-target-field="${field}"]`);
        assert.equal($slider.val(), String(value), `${field} slider moved after the script step`);
    };
    check('volume', 75);
    check('frequency', 1234.5);
    check('am-depth', 30);
    check('am-frequency', 4);
    check('fm-depth', 250);
    check('fm-frequency', 12.3);
    check('ramp-target', 80);
    assert.deepEqual(page.errors, []);
});

test('a field outside the slider range keeps its value and pins the thumb at the end', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const { $ } = page;
    const $col = $('#left-channel-column');

    const $amFreq = $col.find('input[name="am-frequency"]');
    const $amFreqSlider = $col.find('input.range-slider[data-target-field="am-frequency"]');
    $amFreq.val('25').trigger('change');
    assert.equal($amFreq.val(), '25', 'the 25 Hz AM frequency stays in its field');
    assert.equal($amFreqSlider.val(), '10', 'its slider is pinned at its 10 Hz end');

    const $freq = $col.find('input[name="frequency"]');
    const $freqSlider = $col.find('input.range-slider[data-target-field="frequency"]');
    $freq.val('25').trigger('change');
    assert.equal($freq.val(), '25', 'the 25 Hz frequency stays in its field');
    assert.equal($freqSlider.val(), '100', 'its slider is pinned at its 100 Hz end');

    const channels = page.module('/js/player/channels.js');
    $amFreq.val('25');
    channels.refreshControls('left');
    assert.equal($amFreq.val(), '25', 'refreshControls does not clamp the field');
    assert.equal($amFreqSlider.val(), '10', 'refreshControls pins the thumb at the end');
    assert.deepEqual(page.errors, []);
});
