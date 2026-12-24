'use strict';

// The driver's page playing a script, and the channel controls a script drives: Play after
// a Pause, a pain step through a Pause, a ramp's end, fields that are not numbers, and the
// Pro Mode fields while Pro Mode is off.

const { test } = require('node:test');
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

async function drive(sessId) {
    const page = await loadPlayer({ mode: 'drive', sessId });
    page.socket.receive('driverToken', `token-${sessId}`);
    page.clock.advance(0);
    const { $ } = page;
    page.field = (ch, name) => $(`#${ch}-channel-column [name="${name}"]`);
    page.volume = (ch) => parseFloat(page.field(ch, 'volume').val());
    page.sent = (event) => page.socket.emitted.filter((e) => e.event === event).map((e) => e.data);
    page.loadScript = async (script) => {
        const picker = page.window.document.getElementById('load-file-picker');
        const file = new page.window.File([JSON.stringify(script)], 'test.json', { type: 'application/json' });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        $(picker).trigger('change');
        for (let i = 0; i < 20; i++) await settle();
    };
    return page;
}

test("a step's channel moves along its ramps as a player moves them", async () => {
    const page = await drive('stepafter1');
    const { stepAfter } = page.module('/js/player/script-player.js');
    const step = { volume: 80, rampTarget: 20, rampRate: 1, freq: 500, freqRampRate: 2 };
    assert.deepEqual(JSON.parse(JSON.stringify(stepAfter(step, 50))), step);
    const at = stepAfter(step, 10000);
    assert.equal(at.volume, 70);
    assert.equal(at.rampRate, 1);
    assert.equal(at.freq, 700);
    const ended = stepAfter(step, 200000);
    assert.equal(ended.volume, 20);
    assert.equal(ended.rampRate, 0);
    assert.equal(ended.freq, 3000);
    assert.equal(ended.freqRampRate, 0);
    page.close();
});

test("Play inside a step's ramp fades to where the ramp has got to, and the ramp carries on", async () => {
    const page = await drive('resume0001');
    const { $, clock } = page;
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ volume: 80, rampTarget: 20, rampRate: 1 }) },
            { stamp: 300000, message: channel({ volume: 50 }) },
        ],
    });
    clock.advance(10000);
    assert.ok(Math.abs(page.volume('left') - 70) < 1.5, `ramping down: ${page.volume('left')}`);

    $('#playPauseButton').trigger('click'); // Pause: fades out
    clock.advance(20000);
    assert.equal(page.volume('left'), 0);

    // The step is about 10 s in, at 70; a fade up at 10 a second takes 7 s, by when the
    // step is at 63, and from there it ramps on to 20
    $('#playPauseButton').trigger('click');
    clock.advance(7500);
    assert.ok(Math.abs(page.volume('left') - 63) < 1.5, `faded to the ramp's place, not 80: ${page.volume('left')}`);
    clock.advance(10000);
    assert.ok(Math.abs(page.volume('left') - 53) < 1.5, `the ramp carries on: ${page.volume('left')}`);
    const last = page.sent('left').at(-1);
    assert.equal(last.rampTarget, 20);
    assert.equal(last.rampRate, 1);

    assert.deepEqual(page.errors, []);
    page.close();
});

test("a Play's hold on the steps lasts for its own fade, not an earlier Play's", async () => {
    const page = await drive('holdtimer1');
    const { $, clock } = page;
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ volume: 80 }) },
            { stamp: 7000, message: channel({ volume: 30 }) },
            { stamp: 300000, message: channel({ volume: 50 }) },
        ],
    });
    clock.advance(1000);
    $('#playPauseButton').trigger('click'); // Pause at 1 s: fades out over 8 s
    clock.advance(8500);
    $('#playPauseButton').trigger('click'); // Play: fades up over 8 s, the steps held
    clock.advance(500);
    $('#playPauseButton').trigger('click'); // Pause again
    clock.advance(1000);
    $('#playPauseButton').trigger('click'); // Play: fades up over 8 s again

    // The first Play's hold ended 8.2 s after it, when the script was at 8.2 s, past the
    // step at 7 s: the step cut this fade short with a jump to 30
    clock.advance(7500);
    assert.ok(page.volume('left') > 50, `still fading up to 80: ${page.volume('left')}`);
    clock.advance(1500);
    assert.equal(page.volume('left'), 30, 'the held step applies once the fade has ended');

    assert.deepEqual(page.errors, []);
    page.close();
});

test('Pause stops a pain sequence a step started, here and for riders', async () => {
    const page = await drive('painpause1');
    const { $, clock } = page;
    const { painRunning } = page.module('/js/player/channels.js');
    await page.loadScript({
        left: [{ stamp: 0, message: channel({ volume: 40 }) }, { stamp: 300000, message: channel({ volume: 40 }) }],
        'pain-left': [{
            stamp: 1000,
            message: { volume: 0.5, frequency: 500, numberOfShocks: 50, shockDuration: 0.2, timeBetweenShocks: 0.3 },
        }],
    });
    clock.advance(3000);
    assert.equal(painRunning('left'), true);

    const from = page.socket.emitted.length;
    $('#playPauseButton').trigger('click');
    clock.advance(100);
    assert.equal(painRunning('left'), false);
    const stopped = page.socket.emitted.slice(from).filter((e) => e.event === 'left');
    assert.ok(stopped.some((e) => e.data.active === false), 'riders are told the channel stopped');

    assert.deepEqual(page.errors, []);
    page.close();
});

test('a script that ends on a pain step lets it play out', async () => {
    const page = await drive('painend001');
    const { clock } = page;
    const { painRunning } = page.module('/js/player/channels.js');
    await page.loadScript({
        left: [{ stamp: 0, message: channel({ volume: 40 }) }],
        'pain-left': [{
            stamp: 1000,
            message: { volume: 0.5, frequency: 500, numberOfShocks: 10, shockDuration: 0.2, timeBetweenShocks: 0.3 },
        }],
    });
    clock.advance(3000);
    assert.equal(painRunning('left'), true, 'the script has ended, its pain step plays on');
    clock.advance(5000);
    assert.equal(painRunning('left'), false);

    assert.deepEqual(page.errors, []);
    page.close();
});

test('a ramp ends at a target it can only come within a rounding of', async () => {
    const page = await drive('rampend001');
    const { $, clock } = page;
    page.field('left', 'volume').val(5);
    page.field('left', 'ramp-target').val('7.000000000000001');
    page.field('left', 'ramp-rate').val(10);
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(1000);
    assert.equal(Number(page.field('left', 'ramp-rate').val()), 0);
    page.field('left', 'volume').val(40);
    clock.advance(1000);
    assert.equal(page.volume('left'), 40, 'a typed volume is left alone');
    page.close();
});

test('a field left empty applies as last applied, and Enter applies both channels all the same', async () => {
    const page = await drive('blankfld01');
    const { $, clock } = page;
    page.field('left', 'frequency').val(700);
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(500);

    page.field('left', 'frequency').val('');
    page.field('left', 'ramp-target').val('');
    page.field('right', 'volume').val(33);
    const from = page.socket.emitted.length;
    $('body').trigger($.Event('keyup', { key: 'Enter' }));
    clock.advance(500);

    assert.equal(Number(page.field('left', 'frequency').val()), 700);
    const sent = page.socket.emitted.slice(from);
    const left = sent.find((e) => e.event === 'left').data;
    assert.equal(left.freq, 700);
    assert.ok(Number.isFinite(left.rampTarget));
    assert.equal(sent.find((e) => e.event === 'right').data.volume, 33);

    // One channel's field emptied while it ramps holds its ramp, not the other's
    page.field('right', 'ramp-target').val(60);
    page.field('right', 'ramp-rate').val(10);
    $('#right-channel-column .apply-btn').trigger('click');
    page.field('left', 'ramp-target').val(90);
    page.field('left', 'ramp-rate').val(10);
    $('#left-channel-column .apply-btn').trigger('click');
    page.field('left', 'volume').val('');
    clock.advance(1000);
    assert.ok(page.volume('right') > 33 + 5, `the right ramp goes on: ${page.volume('right')}`);

    assert.deepEqual(page.errors, []);
    page.close();
});

test('with Pro Mode off the driver plays and sends a continuous signal with no second AM', async () => {
    const page = await drive('promode001');
    const { $, clock } = page;
    const { togglePromode } = page.module('/js/pro-mode.js');
    togglePromode(false);
    page.field('left', 'ton').val(1);
    page.field('left', 'toff').val(2);
    page.field('left', 'am2-type').val('sine');
    page.field('left', 'am2-frequency').val(5);
    page.field('left', 'am2-depth').val(50);
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(100);
    let left = page.sent('left').at(-1);
    assert.equal(left.tOn, 0.1);
    assert.equal(left.tOff, 0);
    assert.equal(left.amType2, 'none');

    togglePromode(true);
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(100);
    left = page.sent('left').at(-1);
    assert.equal(left.tOn, 1);
    assert.equal(left.tOff, 2);
    assert.equal(left.amType2, 'sine');

    assert.deepEqual(page.errors, []);
    page.close();
});

test('a script that pulses with a zero attack turns Pro Mode on and sends the pulse', async () => {
    const page = await drive('pulseprm01');
    const { $, clock } = page;
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ amType2: 'none', tOn: 1, tOff: 1, tAtt: 0 }) },
            { stamp: 300000, message: channel({ amType2: 'none', tOn: 1, tOff: 1, tAtt: 0 }) },
        ],
    });
    assert.equal($('#promode-toggler').text(), 'Disable Pro Mode');
    clock.advance(250);
    const left = page.sent('left').at(-1);
    assert.equal(left.tOn, 1);
    assert.equal(left.tOff, 1);
    assert.equal(left.tAtt, 0);

    assert.deepEqual(page.errors, []);
    page.close();
});

test('a script with the neutral on/off values turns Pro Mode off', async () => {
    const page = await drive('neutprm001');
    const { $, clock } = page;
    const { togglePromode } = page.module('/js/pro-mode.js');
    togglePromode(true);
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ amType2: 'none', tOn: 0.1, tOff: 0, tAtt: 0.1 }) },
            { stamp: 300000, message: channel({ amType2: 'none', tOn: 0.1, tOff: 0, tAtt: 0.1 }) },
        ],
    });
    assert.equal($('#promode-toggler').text(), 'Enable Pro Mode');
    clock.advance(250);
    const left = page.sent('left').at(-1);
    assert.equal(left.tOn, 0.1);
    assert.equal(left.tOff, 0);
    assert.equal(left.tAtt, 0.1);

    assert.deepEqual(page.errors, []);
    page.close();
});

test('a step at 99.7% of a script plays, and the script ends after the last step', async () => {
    const page = await drive('end9970001');
    const { clock } = page;
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ volume: 10 }) },
            { stamp: 49850, message: channel({ volume: 20 }) },
        ],
        right: [{ stamp: 50000, message: channel({ volume: 30 }) }],
    });
    clock.advance(49750);
    assert.ok(!page.sent('left').some((m) => m.volume === 20), 'the 99.7% step is not due yet');
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, 'test.json', 'still playing before the end');

    clock.advance(250);
    assert.ok(page.sent('left').some((m) => m.volume === 20), 'the step at 99.7% played');
    assert.equal(page.sent('right').at(-1).volume, 30, 'the last step played');
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, '', 'ended after the last step');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('a one-step script still ends promptly', async () => {
    const page = await drive('onestep001');
    const { clock } = page;
    await page.loadScript({ left: [{ stamp: 0, message: channel({ volume: 25 }) }] });
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, 'test.json', 'still playing before its first tick');

    clock.advance(250);
    assert.equal(page.sent('left').at(-1).volume, 25, 'the step played');
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, '', 'ended at once');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('the progress bar shows under 100% while a script still plays', async () => {
    const page = await drive('floorbar01');
    const { clock } = page;
    await page.loadScript({
        left: [
            { stamp: 0, message: channel({ volume: 10 }) },
            { stamp: 50000, message: channel({ volume: 20 }) },
        ],
    });
    clock.advance(49750);
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, 'test.json', 'still playing at 99.5%');
    assert.equal(page.$('#progressBar')[0].style.width, '99%');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('a script whose first step is at 60 s ends within 1 s of its last step at 120 s, not a minute later', async () => {
    const page = await drive('latestart1');
    const { clock } = page;
    await page.loadScript({
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: channel({ volume: 10 }) },
            { stamp: 120000, message: channel({ volume: 20 }) },
        ],
    });
    assert.equal(page.sent('setFilePlaying').at(-1).duration, 61000);
    clock.advance(60750); // timer 119750
    assert.ok(!page.sent('left').some((m) => m.volume === 20), 'the last step is not due yet');
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, 'test.json', 'still playing before the last step');

    clock.advance(250); // timer 120000
    assert.ok(page.sent('left').some((m) => m.volume === 20), 'the last step played');
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, '', 'ended at its last step');

    clock.advance(1000);
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, '', 'ended within 1 s of its last step');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('dragging a late-starting script to 50% seeks to firstStamp plus half its playing length', async () => {
    const page = await drive('lateseek01');
    const { $, clock } = page;
    await page.loadScript({
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: channel({ volume: 10 }) },
            { stamp: 80000, message: channel({ volume: 20 }) },
            { stamp: 120000, message: channel({ volume: 30 }) },
        ],
    });
    $('.progress-container')[0].getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10 });
    $('#progressHandle').trigger('mousedown');
    $(page.window.document).trigger($.Event('mousemove', { clientX: 50 }));
    // timer = 59000 + 0.5 * 61000 = 89500, 30 s into a 61 s script
    assert.equal($('#time-info').text(), '0:30 / 0:31');
    $(page.window.document).trigger('mouseup');
    assert.equal(page.sent('left').at(-1).rampTarget, 20, 'the step at 80 s is in effect, not the 60 s or 120 s one');
    clock.advance(2500);
    assert.equal(Number($('#left-channel-column [name="volume"]').val()), 20, 'the 80 s step plays after the seek');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('the progress bar of a late-starting script is 50% halfway and shows 100% only at the end', async () => {
    const page = await drive('latebar0001');
    const { $, clock } = page;
    await page.loadScript({
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: channel({ volume: 10 }) },
            { stamp: 120000, message: channel({ volume: 20 }) },
        ],
    });
    clock.advance(30500); // timer 89500, halfway through the 61000 ms playing length
    assert.equal($('#progressBar')[0].style.width, '50%');
    assert.equal($('#progressHandle')[0].style.left, '50%');
    assert.equal($('#time-info').text(), '0:30 / 0:31');

    clock.advance(30250); // timer 119750, 99.6% of the playing length
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, 'test.json', 'still playing at 99.6%');
    assert.equal($('#progressBar')[0].style.width, '99%');

    clock.advance(250); // timer 120000, the end
    assert.equal(page.sent('setFilePlaying').at(-1).filePlaying, '');
    assert.deepEqual(page.errors, []);
    page.close();
});

test('halfway through a script whose first step is not on a whole second, elapsed and remaining add up to its length', async () => {
    const page = await drive('halfsec001');
    const { $, clock } = page;
    await page.loadScript({
        meta: { version: 2 },
        left: [
            { stamp: 60500, message: channel({ volume: 10 }) },
            { stamp: 121500, message: channel({ volume: 20 }) },
        ],
    });
    assert.equal(page.sent('setFilePlaying').at(-1).duration, 62000);
    clock.advance(31000); // timer 90500, 31 s into the 62 s playing length
    assert.equal($('#time-info').text(), '0:31 / 0:31');
    assert.deepEqual(page.errors, []);
    page.close();
});
