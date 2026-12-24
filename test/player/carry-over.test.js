'use strict';

// Values that carry across a mode boundary are converted with the steady-step relation,
// so the peak in the new mode never rises above the peak just before the boundary.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { graphPeak } = require('../helpers/mode-bounds.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { convertDepths } = require('../../shared/am-modes.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const OMITTED_SS4 =
    '<Session Channels="2"><Tracks><Track Time="10"><Subtracks Length="2"><Subtrack><Vol V="0,6" /></Subtrack><Subtrack><Vol V="0,6" /></Subtrack></Subtracks></Track></Tracks></Session>';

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

const RELATIVE_STEP = channel({
    volume: 50,
    freq: 500,
    amType: 'sine',
    amDepth: -60,
    amFreq: 2,
    amType2: 'square',
    amDepth2: 30,
    amFreq2: 1,
});

async function loadInto(page, script, filename = 'test.json') {
    const picker = page.window.document.getElementById('load-file-picker');
    const text = typeof script === 'string' ? script : JSON.stringify(script);
    const file = new page.window.File([text], filename, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

async function openSolo(t) {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    page.window.p5.prototype._isSafari = () => false;
    return page;
}

function relativeFile(extraStep = {}) {
    return {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { ...RELATIVE_STEP, ...extraStep } },
            { stamp: 300000, message: { ...RELATIVE_STEP, ...extraStep } },
        ],
    };
}

function assertNotLouder(before, after, label) {
    assert.ok(before > 0, `${label}: the peak before the boundary is above 0`);
    assert.ok(after > 0, `${label}: the peak after the boundary is above 0`);
    assert.ok(after <= before + 1e-6, `${label}: ${after} exceeds ${before}`);
}

test('values carried from a Relative file ending on a Fixed page keep their peak', async (t) => {
    const page = await openSolo(t);
    await loadInto(page, {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: RELATIVE_STEP },
            { stamp: 1000, message: RELATIVE_STEP },
        ],
    }, 'ending.json');
    page.clock.advance(750);
    const before = graphPeak(page, 'left');
    page.clock.advance(500);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed', 'the file ended and the form is Fixed');

    page.$('#left-channel-column .apply-btn').trigger('click');
    page.clock.advance(1000);
    assertNotLouder(before, graphPeak(page, 'left'), 'file end');
    assert.deepEqual(page.errors, []);
});

test('values carried from a cancelled Relative file keep their peak', async (t) => {
    const page = await openSolo(t);
    await loadInto(page, relativeFile(), 'cancelled.json');
    page.clock.advance(1000);
    const before = graphPeak(page, 'left');
    page.$('#cancel-script').trigger('click');
    page.clock.advance(200);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed', 'cancelling returned the form to Fixed');

    page.$('#left-channel-column .apply-btn').trigger('click');
    page.clock.advance(1000);
    assertNotLouder(before, graphPeak(page, 'left'), 'cancel');
    assert.deepEqual(page.errors, []);
});

test('values restored after a pain sequence across a mode change keep their peak', async (t) => {
    const page = await openSolo(t);
    await loadInto(page, relativeFile(), 'pain.json');
    page.clock.advance(1000);
    const before = graphPeak(page, 'left');
    const channels = page.module('/js/player/channels.js');
    channels.executePain('left', {
        volume: 0.5,
        frequency: 600,
        numberOfShocks: 1,
        shockDuration: 0.1,
        timeBetweenShocks: 0.05,
    });
    channels.setFormMode('left', 'fixed', { convert: true });
    page.clock.advance(500);
    assert.equal(channels.formMode('left'), 'fixed', 'the restored form is Fixed');
    page.$('#left-channel-column .apply-btn').trigger('click');
    page.clock.advance(1000);
    assertNotLouder(before, graphPeak(page, 'left'), 'pain-end restore');
    assert.deepEqual(page.errors, []);
});

test('a driver page reloaded mid-file converts the stored Relative row to Fixed', async (t) => {
    t.mock.method(console, 'log', () => {});
    const { join, advance } = joinServer(t);
    const sessId = 'carryload1';
    const driver1 = await loadPlayer({ mode: 'drive', sessId });
    t.after(() => driver1.close());
    const serverSocket1 = join(driver1);
    advance(100);
    await loadInto(driver1, relativeFile(), 'reload.json');
    advance(1000);
    const before = graphPeak(driver1, 'left');
    assert.ok(before > 0, 'the first driver page plays Relative');
    const token = driver1.window.localStorage.getItem(`driverToken:${sessId}`);
    assert.ok(token, 'the first driver page stored its token');
    serverSocket1.disconnect(true);
    advance(100);

    const driver2 = await loadPlayer({ mode: 'drive', sessId });
    t.after(() => driver2.close());
    const reg = driver2.socket.emitted.find((e) => e.event === 'registerDriver');
    assert.ok(reg, 'the reloaded page registered');
    reg.data.driverToken = token;
    join(driver2);
    advance(300);

    const channels = driver2.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed', 'the catch-up row was converted to Fixed');
    const expected = convertDepths(
        'relative',
        'fixed',
        {
            am1: { type: RELATIVE_STEP.amType, depth: RELATIVE_STEP.amDepth, freq: RELATIVE_STEP.amFreq },
            am2: { type: RELATIVE_STEP.amType2, depth: RELATIVE_STEP.amDepth2, freq: RELATIVE_STEP.amFreq2 },
        },
        RELATIVE_STEP.volume,
    );
    assert.equal(
        Number(driver2.$('#left-channel-column input[name="am-depth"]').val()),
        expected.am1.depth,
    );
    assert.equal(
        Number(driver2.$('#left-channel-column input[name="am2-depth"]').val()),
        expected.am2.depth,
    );
    const stop = driver2.socket.emitted
        .filter((e) => e.event === 'left')
        .map((e) => e.data)
        .filter((m) => m.active === false)
        .at(-1);
    assert.ok(stop, 'the reloaded page sent a stop for the stored row');
    assert.equal(stop.amMode, 'relative', 'the catch-up stop is stamped with the row mode');

    driver2.$('#left-channel-column .apply-btn').trigger('click');
    advance(1000);
    assertNotLouder(before, graphPeak(driver2, 'left'), 'driver reload');
    assert.deepEqual(driver2.errors, []);
});

test('an SS4 first step that omits fields takes Relative defaults, keeping the peak', async (t) => {
    const page = await openSolo(t);
    const $col = page.$('#left-channel-column');
    $col.find('input[name="volume"]').val('50');
    $col.find('select[name="am-type"]').val('sine');
    $col.find('input[name="am-depth"]').val('80');
    $col.find('input[name="am-frequency"]').val('2');
    $col.find('.apply-btn').trigger('click');
    page.clock.advance(600);
    const before = graphPeak(page, 'left');

    await loadInto(page, OMITTED_SS4, 'omitted.SmrtStm4');
    page.clock.advance(100);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'relative', 'the SS4 step put the form in Relative');
    assert.equal(Number(page.$('#left-channel-column input[name="am-depth"]').val()), 0);
    assert.equal(Number(page.$('#left-channel-column input[name="am2-depth"]').val()), 0);
    page.$('#left-channel-column .apply-btn').trigger('click');
    page.clock.advance(1000);
    const after = graphPeak(page, 'left');
    assertNotLouder(before, after, 'SS4 first step defaults');
    assert.deepEqual(page.errors, []);
});

// A v3 file whose mid-file step changes mode and omits its AM depth
function midFileModeChange() {
    const base = channel({ volume: 10, amType: 'sine', amFreq: 2, rampTarget: 10 });
    delete base.amDepth;
    delete base.amDepth2;
    return {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { ...base, amDepth: 80 } },
            { stamp: 3000, amMode: 'fixed', message: { ...base } },
            { stamp: 60000, amMode: 'fixed', message: { ...base } },
        ],
    };
}

test('a mid-file mode change that omits its AM depth plays the new mode default, keeping the peak', async (t) => {
    const page = await openSolo(t);
    await loadInto(page, midFileModeChange(), 'mixed.json');
    page.clock.advance(2500);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.soundingMode('left'), 'relative');
    const before = graphPeak(page, 'left');
    let after = 0;
    for (let ms = 0; ms < 3000; ms += 50) {
        page.clock.advance(50);
        after = Math.max(after, graphPeak(page, 'left'));
    }
    assert.equal(channels.soundingMode('left'), 'fixed');
    assert.equal(Number(page.$('#left-channel-column input[name="am-depth"]').val()), 10, "Fixed's default depth");
    assert.equal(Number(page.$('#left-channel-column input[name="am2-depth"]').val()), 10);
    assertNotLouder(before, after, 'mid-file mode change');
    assert.deepEqual(page.errors, []);
});

for (const bad of ['abc', '', 'NaN', true, {}]) {
    test(`a mid-file mode change with AM depth ${JSON.stringify(bad)} plays the new mode default, keeping the peak`, async (t) => {
        const page = await openSolo(t);
        const script = midFileModeChange();
        script.left[1].message.amDepth = bad;
        script.left[1].message.amDepth2 = bad;
        await loadInto(page, script, 'junk.json');
        page.clock.advance(2500);
        const channels = page.module('/js/player/channels.js');
        assert.equal(channels.soundingMode('left'), 'relative');
        const before = graphPeak(page, 'left');
        let after = 0;
        for (let ms = 0; ms < 3000; ms += 50) {
            page.clock.advance(50);
            after = Math.max(after, graphPeak(page, 'left'));
        }
        assert.equal(channels.soundingMode('left'), 'fixed');
        assert.equal(Number(page.$('#left-channel-column input[name="am-depth"]').val()), 10, "Fixed's default depth");
        assert.equal(Number(page.$('#left-channel-column input[name="am2-depth"]').val()), 10);
        assertNotLouder(before, after, `mid-file mode change, depth ${JSON.stringify(bad)}`);
        assert.deepEqual(page.errors, []);
    });
}
