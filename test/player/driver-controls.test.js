'use strict';

// The depth controls take each AM mode's range and tooltip, and every page's form
// starts in the mode the page lives in.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

const FIXED_TITLE =
    'How many percentage points the amplitude (volume) will be altered by in each cycle. For example, if your current volume is 75% and you set the A.M. Depth to 5% the volume will oscillate between 70% and 80%.';
const RELATIVE_TITLE =
    "How much of the channel's volume the amplitude (volume) modulation swings, as a percentage of the volume. For example, at 75% volume and an A.M. Depth of 10% the volume will oscillate between 67.5% and 82.5%. A negative depth inverts the wave.";

const FIELDS = ['am-depth', 'am2-depth'];
const SIDES = ['left', 'right'];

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

function depthControls(page, side, field) {
    const $col = page.$(`#${side}-channel-column`);
    const $spinner = $col.find(`input[name="${field}"]`);
    const $slider = $col.find(`input.range-slider[data-target-field="${field}"]`);
    assert.ok($spinner.hasClass('spinner-am-depth'), `${side} ${field} is a spinner-am-depth`);
    assert.ok($spinner.spinner('instance'), `${side} ${field} has a spinner`);
    assert.equal($slider.length, 1, `${side} ${field} has a native range slider`);
    assert.equal($slider.attr('type'), 'range', `${side} ${field} slider is a range input`);
    assert.equal($slider.data('slider-type'), 'am-depth', `${side} ${field} is an am-depth slider`);
    assert.equal($slider.slider('instance'), undefined, `${side} ${field} is not a jQuery UI slider`);
    assert.equal($col.find('.ui-slider').length, 0, `${side} ${field} has no jQuery UI slider`);
    return {
        spinner: {
            min: $spinner.spinner('option', 'min'),
            max: $spinner.spinner('option', 'max'),
            step: $spinner.spinner('option', 'step'),
        },
        slider: {
            min: Number($slider.attr('min')),
            max: Number($slider.attr('max')),
            step: Number($slider.attr('step')),
        },
        title: page.$(`label[for="${side}-${field}"]`).attr('title'),
    };
}

function assertFixedControls(page, label, sides = SIDES) {
    for (const side of sides) {
        for (const field of FIELDS) {
            const c = depthControls(page, side, field);
            const name = `${label} ${side} ${field}`;
            assert.deepEqual(c.spinner, { min: 0, max: 100, step: 0.01 }, `${name} spinner`);
            assert.deepEqual(c.slider, { min: 0, max: 100, step: 1 }, `${name} slider`);
            assert.equal(c.title, FIXED_TITLE, `${name} tooltip`);
        }
    }
}

function assertRelativeControls(page, label, sides = SIDES) {
    for (const side of sides) {
        for (const field of FIELDS) {
            const c = depthControls(page, side, field);
            const name = `${label} ${side} ${field}`;
            assert.deepEqual(c.spinner, { min: -100, max: 100, step: 0.01 }, `${name} spinner`);
            assert.deepEqual(c.slider, { min: -100, max: 100, step: 1 }, `${name} slider`);
            assert.equal(c.slider.min, -c.slider.max, `${name} slider is centred on 0`);
            assert.equal(c.title, RELATIVE_TITLE, `${name} tooltip`);
            assert.ok(c.title.includes('percentage of the volume'), `${name} describes a percentage`);
        }
    }
}

test('on a Fixed instance the depth controls are exactly as today', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo', amMode: 'fixed' });
    try {
        const channels = page.module('/js/player/channels.js');
        assert.equal(channels.formMode('left'), 'fixed');
        assert.equal(channels.formMode('right'), 'fixed');
        assertFixedControls(page, 'fixed instance');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a driver page with Relative page settings but no Relative advertisement stays Fixed', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'driverctll1', amMode: 'relative' });
    try {
        const live = page.module('/js/player/live-mode.js');
        const channels = page.module('/js/player/channels.js');
        assert.equal(live.liveMode(), 'fixed');
        assert.equal(channels.formMode('left'), 'fixed');

        page.socket.receive('amModes', { instance: 'relative', supported: ['fixed'] });
        page.socket.receive('driverToken', 'token-driverctll1');
        page.clock.advance(0);

        assert.equal(live.advertised(), true, 'the advertisement was received');
        assert.equal(live.liveMode(), 'fixed', 'the server does not advertise Relative');
        assert.equal(channels.formMode('left'), 'fixed');
        assert.equal(channels.formMode('right'), 'fixed');
        assertFixedControls(page, 'driver page');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a solo page of a Relative instance: controls run -100 to 100, tooltips describe a percentage, Apply plays Relative', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo', amMode: 'relative' });
    try {
        const channels = page.module('/js/player/channels.js');
        assert.equal(channels.formMode('left'), 'relative');
        assert.equal(channels.formMode('right'), 'relative');
        assertRelativeControls(page, 'solo relative');
        assert.equal(channels.soundingMode('left'), null, 'nothing has sounded yet');

        const $col = page.$('#left-channel-column');
        $col.find('input[name="volume"]').val('50');
        $col.find('select[name="am-type"]').val('sine');
        $col.find('input[name="am-depth"]').val('-40');
        $col.find('input[name="am-frequency"]').val('2');
        $col.find('select[name="am2-type"]').val('none');
        $col.find('.apply-btn').trigger('click');
        page.clock.advance(1000);

        assert.equal(channels.formMode('left'), 'relative');
        assert.equal(channels.soundingMode('left'), 'relative', 'Apply played in Relative');
        const audio = page.module('/js/player/audio.js');
        const osc = audio.leftOsc;
        const [d1, d2] = appliedDepths(
            'relative',
            { type: 'sine', depth: -40, freq: 2 },
            { type: 'none', depth: 10, freq: 0 },
        );
        assert.ok(Math.abs(d1 + 0.4) < 1e-12, `the applied depth is -0.4: ${d1}`);
        assert.equal(d2, 0);
        for (const w1 of [-1, 1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1 });
            const expected = channelLevel('relative', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                am: [d1 * w1, 0],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `w1=${w1}: graph ${actual} against formula ${expected}`,
            );
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('setFormMode moves the controls with the mode', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo', amMode: 'fixed' });
    try {
        const channels = page.module('/js/player/channels.js');
        assertFixedControls(page, 'before');

        channels.setFormMode('left', 'relative', { convert: false });
        assert.equal(channels.formMode('left'), 'relative');
        assertRelativeControls(page, 'left relative', ['left']);
        assertFixedControls(page, 'right still fixed', ['right']);

        channels.setFormMode('left', 'fixed', { convert: false });
        assert.equal(channels.formMode('left'), 'fixed');
        assertFixedControls(page, 'back to fixed');

        channels.setFormMode('right', 'relative', { convert: false });
        assert.equal(channels.formMode('right'), 'relative');
        assertRelativeControls(page, 'right relative', ['right']);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a rider update in Relative moves the form mode and the depth controls', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'riderctll1' });
    try {
        page.$('#initialize-audio a').trigger('click');
        page.clock.advance(0);
        const channels = page.module('/js/player/channels.js');
        assert.equal(channels.formMode('left'), 'fixed');

        const step = channel({
            amMode: 'relative',
            volume: 50,
            amType: 'sine',
            amDepth: -40,
            amFreq: 2,
        });
        page.socket.receive('left', step);
        page.clock.advance(1000);

        assert.equal(channels.formMode('left'), 'relative');
        assert.equal(channels.soundingMode('left'), 'relative');
        assertRelativeControls(page, 'rider after update', ['left']);
        assertFixedControls(page, 'rider right still fixed', ['right']);
        const audio = page.module('/js/player/audio.js');
        const osc = audio.leftOsc;
        const [d1] = appliedDepths(
            'relative',
            { type: step.amType, depth: step.amDepth, freq: step.amFreq },
            { type: step.amType2, depth: step.amDepth2, freq: step.amFreq2 },
        );
        for (const w1 of [-1, 1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1 });
            const expected = channelLevel('relative', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                am: [d1 * w1, 0],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `w1=${w1}: graph ${actual} against formula ${expected}`,
            );
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
