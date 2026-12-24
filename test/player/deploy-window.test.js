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

    // The stops carry the mode the forms were in, which an old server refuses and
    // replaces with a plain stop; the resend after them is Fixed and stamps nothing
    const after = channelEmits(page, before);
    for (const ch of ['left', 'right']) {
        const sent = after.filter((e) => e.event === ch);
        assert.ok(sent.length >= 1, `${ch} stopped`);
        for (const { data } of sent) assert.equal(data.active, false, `${ch} sends only stops`);
        assert.equal(sent[0].data.amMode, 'relative', `${ch} stop carries its Relative mode`);
        assert.equal(Object.hasOwn(sent.at(-1).data, 'amMode'), false, `${ch} resend carries no amMode`);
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
    // The lost advertisement stops the Relative channels, stamped with their mode; the
    // resend after it reads the advertisement again and carries no amMode
    const resent = channelEmits(page, before).filter((e) => e.event === 'left');
    assert.ok(resent.length >= 2, 'a stop and a resend went out');
    assert.deepEqual(resent.map((e) => e.data.active), resent.map(() => false), 'only stops go out');
    assert.equal(resent[0].data.amMode, 'relative', 'the stop carries its Relative mode');
    assert.equal(Object.hasOwn(resent.at(-1).data, 'amMode'), false, 'the resend carries no amMode');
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

function relativeFile() {
    const steps = Array.from({ length: 40 }, (_, i) => ({
        stamp: i * 500,
        message: channel({ volume: 20 + i, amType: 'sine', amDepth: 60, amFreq: 2 }),
    }));
    return JSON.stringify({ meta: { version: 3, amMode: 'relative' }, left: steps, right: steps });
}

function startPain(page, ch) {
    const { $ } = page;
    $(`#${ch}-channel-column .pain-btn`).trigger('click');
    $('input[name="pain-volume"]').val('60');
    $('input[name="pain-frequency"]').val('600');
    $('input[name="pain-duration"]').val('0.2');
    $('input[name="pain-time-between"]').val('0.3');
    $('input[name="pain-number"]').val('3');
    const startShocks = $('.ui-dialog-buttonpane button').filter((_, b) => $(b).text() === 'Start Shocks');
    assert.equal(startShocks.length, 1, 'the pain dialog has its Start Shocks button');
    startShocks.trigger('click');
}

async function playingRelativeFile(t, instance, sessId) {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId, amMode: instance });
    t.after(() => page.close());
    page.socket.receive('amModes', { instance, supported: ['fixed', 'relative'] });
    page.socket.receive('driverToken', 'tok');
    page.clock.advance(0);
    await loadInto(page, relativeFile(), 'relative.json');
    page.clock.advance(2000);
    const channels = page.module('/js/player/channels.js');
    for (const ch of ['left', 'right']) {
        assert.equal(channels.formMode(ch), 'relative', `${ch} plays the file in Relative`);
        assert.equal(channels.soundingMode(ch), 'relative', `${ch} sounds Relative`);
    }
    return { page, channels };
}

for (const instance of ['fixed', 'relative']) {
    test(`${instance} instance: between a reconnect and its driverToken no channel message goes out unstamped`, async (t) => {
        const { page, channels } = await playingRelativeFile(t, instance, `window${instance[0]}01`);
        const { socket, clock } = page;
        const from = socket.emitted.length;
        socket.receive('connect');
        // File steps, an Apply, and a pain sequence with an Apply in it, all before the reply
        clock.advance(1000);
        page.$('#left-channel-column .apply-btn').trigger('click');
        clock.advance(100);
        startPain(page, 'right');
        clock.advance(200);
        page.$('#right-channel-column .apply-btn').trigger('click');
        clock.advance(2500);
        assert.equal(channels.painRunning('right'), false, 'the pain sequence ended inside the window');
        for (const ch of ['left', 'right']) {
            assert.equal(channels.formMode(ch), 'relative', `${ch} form is still Relative in the window`);
        }
        const inWindow = channelEmits(page, from);
        assert.deepEqual(
            inWindow.filter((e) => e.data.amMode !== 'relative'),
            [],
            'no left or right message in the window goes out without its Relative mode',
        );
        assert.deepEqual(inWindow, [], 'channel messages are held until the server replies');

        const replyAt = socket.emitted.length;
        socket.receive('amModes', { instance, supported: ['fixed', 'relative'] });
        socket.receive('driverToken', 'tok');
        clock.advance(0);
        const resent = channelEmits(page, replyAt);
        for (const ch of ['left', 'right']) {
            const first = resent.find((e) => e.event === ch);
            assert.ok(first, `${ch} was resent`);
            assert.equal(first.data.amMode, 'relative', `${ch} resend carries its Relative mode`);
            assert.equal(first.data.active, true, `${ch} resend plays`);
        }
        assert.deepEqual(page.errors, []);
    });

    test(`${instance} instance: an advertisement without Relative while a Relative file plays is a rollback`, async (t) => {
        const { page, channels } = await playingRelativeFile(t, instance, `nofrel${instance[0]}01`);
        const { socket, clock } = page;
        const from = socket.emitted.length;
        socket.receive('connect');
        socket.receive('amModes', { instance, supported: ['fixed'] });
        socket.receive('driverToken', 'tok');
        clock.advance(0);

        const sent = channelEmits(page, from);
        for (const ch of ['left', 'right']) {
            const own = sent.filter((e) => e.event === ch);
            assert.ok(own.length >= 1, `${ch} stopped`);
            for (const { data } of own) assert.equal(data.active, false, `${ch} sends only stops`);
            assert.equal(own[0].data.amMode, 'relative', `${ch} stop carries the mode it played in`);
            assert.equal(own.at(-1).data.amMode, 'fixed', `${ch} resend is a Fixed stop`);
            assert.equal(channels.formMode(ch), 'fixed', `${ch} form is Fixed`);
            assert.equal(page.$('#controls').attr(`data-${ch}-playing`), 'false', `${ch} shown stopped`);
        }
        assert.equal(page.module('/js/player/live-mode.js').liveMode(), 'fixed');
        assert.notEqual(page.$('.show-not-playing').css('display'), 'none', 'the script bar shows no file');
        const unloaded = socket.emitted.slice(from).filter((e) => e.event === 'setFilePlaying');
        assert.equal(unloaded.at(-1)?.data.filePlaying, '', 'riders are told no file plays');

        // The file is gone: nothing more plays, and an Apply now is Fixed
        const afterAt = socket.emitted.length;
        clock.advance(5000);
        assert.deepEqual(channelEmits(page, afterAt), [], 'no file step goes out after the rollback');
        page.$('#left-channel-column .apply-btn').trigger('click');
        clock.advance(600);
        const after = channelEmits(page, afterAt);
        assert.ok(after.length >= 1, 'the Apply went out');
        assert.deepEqual(after.filter((e) => e.data.amMode !== 'fixed'), [], 'nothing after the rollback is Relative');
        assert.deepEqual(page.errors, []);
    });
}

test('relative instance: a file that ends between a reconnect and its driverToken leaves the live controls Relative', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'drive', sessId: 'endwindow1', amMode: 'relative' });
    t.after(() => page.close());
    const { socket, clock } = page;
    socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
    socket.receive('driverToken', 'tok');
    clock.advance(0);
    const step = channel({ volume: 40, amType: 'sine', amDepth: 60, amFreq: 2 });
    const steps = [{ stamp: 0, message: step }, { stamp: 1000, message: step }];
    await loadInto(
        page,
        JSON.stringify({ meta: { version: 3, amMode: 'relative' }, left: steps, right: steps }),
        'short.json',
    );
    clock.advance(500);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.soundingMode('left'), 'relative');

    socket.receive('connect');
    clock.advance(2000);
    assert.notEqual(page.$('.show-not-playing').css('display'), 'none', 'the file ended inside the window');
    for (const ch of ['left', 'right']) {
        assert.equal(channels.formMode(ch), 'fixed', `${ch} took the page's Fixed mode in the window`);
    }

    const replyAt = socket.emitted.length;
    socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
    socket.receive('driverToken', 'tok');
    clock.advance(0);
    for (const ch of ['left', 'right']) {
        assert.equal(channels.formMode(ch), 'relative', `${ch} live controls are Relative again`);
        const $depth = page.$(`#${ch}-channel-column input[name="am-depth"]`);
        assert.equal($depth.spinner('option', 'min'), -100, `${ch} depth control has Relative's range`);
        assert.equal(page.$('#controls').attr(`data-${ch}-playing`), 'false', `${ch} stays stopped`);
    }
    const resent = channelEmits(page, replyAt);
    assert.deepEqual(resent.filter((e) => e.data.active !== false), [], 'only stops go out');
    assert.deepEqual(page.errors, []);
});

test('relative instance: a driver page with a cached script-player.js from before modes sets up and stays Fixed', async (t) => {
    t.mock.method(console, 'log', () => {});
    const legacyPlayer = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy', 'script-player.js'), 'utf8');
    // The old player imports ./ss4.js, which is gone from public/: serve the converter it shipped with
    const legacySs4 = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy', 'ss4.js'), 'utf8');
    const page = await loadPlayer({
        mode: 'drive',
        sessId: 'oldplayer2',
        amMode: 'relative',
        moduleOverrides: { '/js/player/script-player.js': legacyPlayer, '/js/player/ss4.js': legacySs4 },
    });
    t.after(() => page.close());
    const { socket, clock } = page;
    for (const token of ['tok-1', 'tok-2']) {
        if (token === 'tok-2') socket.receive('connect');
        socket.receive('amModes', { instance: 'relative', supported: ['fixed', 'relative'] });
        assert.doesNotThrow(() => socket.receive('driverToken', token), `${token} is handled`);
        clock.advance(0);
        assert.deepEqual(page.errors, [], `no page errors after ${token}`);
    }
    assert.equal(socket.emitted.filter((e) => e.event === 'requestLast').length, 1, 'the page set itself up');
    assert.equal(socket.emitted.some((e) => e.event === 'getRiderCount'), true, 'the rider count was asked for');
    assert.equal(page.$('#session-id-text').text(), 'oldplayer2');
    const channels = page.module('/js/player/channels.js');
    for (const ch of ['left', 'right']) {
        assert.equal(channels.formMode(ch), 'fixed', `${ch} stays Fixed under the old script player`);
    }
});
