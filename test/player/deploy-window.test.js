'use strict';

// The deploy window: a new driver page served by an old server process stays Fixed end
// to end, and a rollback mid-session stops both channels and returns the page to Fixed.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { convertDepths, modeSpec } = require('../../shared/am-modes.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const SS4 = fs.readFileSync(
    path.join(__dirname, '..', 'fixtures', 'ss4-chrome', 'inputs', 'basic.SmrtStm4'),
    'utf8',
);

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

async function loadInto(page, text, filename) {
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([text], filename, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

function setChannel(page, ch, values) {
    const $col = page.$(`#${ch}-channel-column`);
    for (const [name, value] of Object.entries(values)) {
        $col.find(`[name="${name}"]`).val(value);
    }
}

function channelEmits(page, from = 0) {
    return page.socket.emitted.slice(from)
        .filter((e) => e.event === 'left' || e.event === 'right')
        .map((e) => ({ event: e.event, data: structuredClone(e.data) }));
}

test('a new driver page against a server that does not advertise Relative never sends relative', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId: 'deploywin1', amMode: 'relative' });
    t.after(() => page.close());
    const { socket, clock } = page;

    // No advertisement at all: the page is Fixed and stamps nothing
    socket.receive('driverToken', 'token-old');
    clock.advance(0);
    setChannel(page, 'left', { volume: 40, 'am-type': 'sine', 'am-depth': 50, 'am-frequency': 2 });
    page.$('#left-channel-column .apply-btn').trigger('click');
    clock.advance(600);
    const noAd = page.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
    assert.equal(Object.hasOwn(noAd, 'amMode'), false, 'no advertisement means no amMode stamp');
    assert.equal(noAd.volume, 40);

    // An advertisement without relative: the page is still Fixed and stamps fixed
    socket.receive('amModes', { instance: 'relative', supported: ['fixed'] });
    const beforeFixed = page.socket.emitted.length;
    setChannel(page, 'left', { volume: 45 });
    page.$('#left-channel-column .apply-btn').trigger('click');
    clock.advance(600);
    const withAd = channelEmits(page, beforeFixed).find((e) => e.event === 'left').data;
    assert.equal(withAd.amMode, 'fixed');
    assert.equal(withAd.volume, 45);

    // An SS4 file needs Relative, so the page refuses it
    const beforeLoad = page.socket.emitted.length;
    await loadInto(page, SS4, 'basic.SmrtStm4');
    assert.match(page.$('#status-message').text(), /the server does not play Relative yet/);
    assert.deepEqual(channelEmits(page, beforeLoad), [], 'nothing from the refused SS4 file');
    assert.equal(page.socket.emitted.some((e) => e.event === 'setFilePlaying'), false);

    // Riders fed the page's Fixed messages stay Fixed, even on a Relative instance
    const { state, join, advance } = joinServer(t);
    const sessId = 'deployrid1';
    state.initSessionData(sessId);
    const rider = await loadPlayer({ mode: 'play', sessId, amMode: 'relative' });
    t.after(() => rider.close());
    join(rider);
    advance(0);
    rider.$('#initialize-audio a').trigger('click');
    advance(0);
    state.emitChannel(sessId, 'left', channel({ volume: 40, amType: 'sine', amDepth: 30, amFreq: 2 }));
    advance(1000);
    const riderChannels = rider.module('/js/player/channels.js');
    const riderAudio = rider.module('/js/player/audio.js');
    assert.equal(riderChannels.formMode('left'), 'fixed');
    assert.equal(riderChannels.soundingMode('left'), 'fixed');
    assert.ok(
        Math.abs(
            channelLevelFromGraph(rider, 'left', { w1: 1 }) -
                (Number(riderAudio.leftOsc.output.gain.value) + Math.SQRT1_2 * 0.3),
        ) < 1e-6,
        'the rider plays Fixed math',
    );
    assert.deepEqual(page.errors, []);
    assert.deepEqual(rider.errors, []);
});

test('a rollback mid-session stops both channels and leaves the page Fixed', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId: 'rollback1', amMode: 'relative' });
    t.after(() => page.close());
    const { socket, clock } = page;

    socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
    socket.receive('driverToken', 'token-rb');
    clock.advance(0);
    const live = page.module('/js/player/live-mode.js');
    assert.equal(live.liveMode(), 'relative');

    for (const ch of ['left', 'right']) {
        setChannel(page, ch, {
            volume: 50,
            'am-type': 'sine',
            'am-depth': -60,
            'am-frequency': 2,
            'am2-type': 'square',
            'am2-depth': 40,
            'am2-frequency': 1,
            'am-mode': 'relative',
        });
        page.$(`#${ch}-channel-column .apply-btn`).trigger('click');
    }
    clock.advance(600);
    const applied = channelEmits(page);
    for (const ch of ['left', 'right']) {
        assert.equal(applied.find((e) => e.event === ch).data.amMode, 'relative');
    }
    const before = page.socket.emitted.length;

    // Reconnect whose reply has no amModes: a rollback
    socket.receive('connect');
    socket.receive('driverToken', 'token-rb');
    clock.advance(100);

    const after = channelEmits(page, before);
    for (const ch of ['left', 'right']) {
        const stops = after.filter((e) => e.event === ch && e.data.active === false);
        assert.ok(stops.length >= 1, `${ch} stopped`);
        for (const stop of stops) {
            assert.equal(Object.hasOwn(stop.data, 'amMode'), false, `${ch} stop carries no amMode`);
        }
    }

    const channels = page.module('/js/player/channels.js');
    const expected = convertDepths('relative', 'fixed', {
        am1: { type: 'sine', depth: -60, freq: 2 },
        am2: { type: 'square', depth: 40, freq: 1 },
    }, 50);
    for (const ch of ['left', 'right']) {
        assert.equal(channels.formMode(ch), 'fixed', `${ch} form is Fixed`);
        assert.equal(
            Number(page.$(`#${ch}-channel-column input[name="am-depth"]`).val()),
            expected.am1.depth,
            `${ch} AM depth converted`,
        );
        assert.equal(
            Number(page.$(`#${ch}-channel-column input[name="am2-depth"]`).val()),
            expected.am2.depth,
            `${ch} AM 2 depth converted`,
        );
    }
    const fixedSpec = modeSpec('fixed');
    const $depth = page.$('#left-channel-column input[name="am-depth"]');
    assert.equal($depth.spinner('option', 'min'), fixedSpec.depthControl.min);
    assert.equal($depth.spinner('option', 'max'), fixedSpec.depthControl.max);
    assert.equal(
        page.$('#left-channel-column label[for="left-am-depth"]').attr('title'),
        fixedSpec.depthTooltip,
    );
    assert.deepEqual(page.errors, []);
});

test('a driverToken with no advertisement since the latest registerDriver is Fixed', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId: 'noadever1', amMode: 'relative' });
    t.after(() => page.close());
    const { socket, clock } = page;
    socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
    socket.receive('driverToken', 'token-one');
    clock.advance(0);
    const live = page.module('/js/player/live-mode.js');
    assert.equal(live.liveMode(), 'relative');

    socket.receive('connect');
    socket.receive('driverToken', 'token-two');
    clock.advance(0);
    assert.equal(live.liveMode(), 'fixed');
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'fixed');

    setChannel(page, 'left', { volume: 35 });
    const before = page.socket.emitted.length;
    page.$('#left-channel-column .apply-btn').trigger('click');
    clock.advance(600);
    const emitted = page.socket.emitted.slice(before).filter((e) => e.event === 'left').at(-1).data;
    assert.equal(Object.hasOwn(emitted, 'amMode'), false, 'no advertisement since registration: no stamp');
    assert.deepEqual(page.errors, []);
});

test('the advertisement is re-read before the reconnect resend', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId: 'rereadadv1', amMode: 'relative' });
    t.after(() => page.close());
    const { socket, clock } = page;
    socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
    socket.receive('driverToken', 'token-read');
    clock.advance(0);
    setChannel(page, 'left', { volume: 40, 'am-mode': 'relative' });
    page.$('#left-channel-column .apply-btn').trigger('click');
    clock.advance(600);
    const first = page.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
    assert.equal(first.amMode, 'relative');

    const before = page.socket.emitted.length;
    socket.receive('connect');
    socket.receive('driverToken', 'token-read');
    clock.advance(100);
    const resent = channelEmits(page, before);
    assert.ok(resent.length >= 1, 'a resend went out');
    for (const { event, data } of resent) {
        assert.equal(Object.hasOwn(data, 'amMode'), false, `${event} resend carries no amMode`);
    }
    assert.deepEqual(page.errors, []);
});

test('on a solo page an SS4 file plays in Relative', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    page.window.p5.prototype._isSafari = () => false;
    const soloSS4 =
        '<Session Channels="2"><Tracks><Track Time="10"><Subtracks Length="2"><Subtrack><Vol V="0,887" /><BF V="800" /></Subtrack><Subtrack><Vol V="0,5" /><BF V="600" /></Subtrack></Subtracks></Track></Tracks></Session>';
    await loadInto(page, soloSS4, 'solo.SmrtStm4');
    assert.doesNotMatch(page.$('#status-message').text(), /does not play/);
    page.clock.advance(5000);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'relative');
    assert.equal(channels.formMode('right'), 'relative');
    assert.equal(channels.soundingMode('left'), 'relative');
    assert.equal(channels.soundingMode('right'), 'relative');
    const audio = page.module('/js/player/audio.js');
    // The converter halved the SS4 file's Vol 0.887 to volume 44.35
    assert.ok(Math.abs(Number(page.$('#left-channel-column input[name="volume"]').val()) - 44.35) < 1e-6);
    assert.ok(audio.leftOsc.started);
    // Relative's level includes volume 0 and depth 0 is a flat carrier
    assert.ok(Number.isFinite(channelLevelFromGraph(page, 'left', { w1: 1 })));
    assert.deepEqual(page.errors, []);
});
