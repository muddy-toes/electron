'use strict';

// A fade to stop is channel state: the driver and rider pages stop when the fade reaches
// its target, a pain sequence pauses and resumes the fade, and a stop survives a reapply,
// a resend and a pain hold until a new Apply replaces it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');
const bounds = require('../helpers/mode-bounds.js');
const { assertUnderFadeLine } = bounds;
const { channelMessageAfter, cleanChannelMessage } = require('../../server/message-limits.js');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));

// The longest tests take seconds alone and several times that beside the rest of the
// suite, past its 10 s default
const SLOW = { timeout: 60000 };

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

async function startSession(t, sessId) {
    t.mock.method(console, 'log', () => {});
    const { state, join, advance } = joinServer(t);
    const driver = await loadPlayer({ mode: 'drive', sessId });
    const driverSocket = join(driver);
    const rider = await loadPlayer({ mode: 'play', sessId });
    join(rider);
    advance(100);
    rider.$('#initialize-audio a').trigger('click');
    advance(100);

    const loadScript = async (script) => {
        const picker = driver.window.document.getElementById('load-file-picker');
        const file = new driver.window.File([JSON.stringify(script)], 'test.json', {
            type: 'application/json',
        });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        driver.$(picker).trigger('change');
        for (let i = 0; i < 20; i++) await settle();
    };

    t.after(() => {
        driver.close();
        rider.close();
    });
    return { state, join, advance, driver, rider, driverSocket, loadScript };
}

function oscillator(page, ch) {
    const audio = page.module('/js/player/audio.js');
    return ch === 'left' ? audio.leftOsc : audio.rightOsc;
}

function pageStopped(page, ch) {
    return !oscillator(page, ch).started &&
        page.$('#controls').attr(`data-${ch}-playing`) === 'false';
}

function assertSilent(page, label, ch = 'left') {
    for (const w1 of [-1, 1]) {
        for (const w2 of [-1, 1]) {
            const level = channelLevelFromGraph(page, ch, { w1, w2 });
            assert.ok(
                Math.abs(level) < 1e-12,
                `${label}: ${ch} level at w1=${w1}, w2=${w2} was ${level}`,
            );
        }
    }
}

function assertPageStopped(page, label, ch = 'left') {
    assert.equal(Boolean(oscillator(page, ch).started), false, `${label}: oscillator still started`);
    assert.equal(page.$('#controls').attr(`data-${ch}-playing`), 'false', `${label}: not shown stopped`);
}

function startPain(page, { volume = 60, frequency = 600, duration = 0.2, between = 0.3, shocks = 3 } = {}) {
    const { $ } = page;
    $('#left-channel-column .pain-btn').trigger('click');
    $('input[name="pain-volume"]').val(String(volume));
    $('input[name="pain-frequency"]').val(String(frequency));
    $('input[name="pain-duration"]').val(String(duration));
    $('input[name="pain-time-between"]').val(String(between));
    $('input[name="pain-number"]').val(String(shocks));
    const startShocks = $('.ui-dialog-buttonpane button').filter((_, b) => $(b).text() === 'Start Shocks');
    assert.equal(startShocks.length, 1, 'the pain dialog has its Start Shocks button');
    startShocks.trigger('click');
}

const AM_STEP = { volume: 50, amType: 'sine', amDepth: 50, amFreq: 2 };
const W_COMBOS = [[-1, -1], [0, 0], [1, 1], [1, -1]];

test('pause and end reach silence and a stopped channel on driver and rider', SLOW, async (t) => {
    await t.test('pause', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'transpaus1');
        await loadScript({
            left: [
                { stamp: 0, message: channel(AM_STEP) },
                { stamp: 300000, message: channel(AM_STEP) },
            ],
        });
        advance(1000);
        assert.equal(Boolean(oscillator(driver, 'left').started), true, 'driver plays before pause');
        assert.equal(Boolean(oscillator(rider, 'left').started), true, 'rider plays before pause');

        driver.$('#playPauseButton').trigger('click');
        advance(5000);
        assertPageStopped(driver, 'driver after pause', 'left');
        assertPageStopped(rider, 'rider after pause', 'left');
        advance(100);
        assertSilent(driver, 'driver after the stop fade', 'left');
        assertSilent(rider, 'rider after the stop fade', 'left');

        advance(2900);
        assertSilent(driver, 'driver at 8 s', 'left');
        assertSilent(rider, 'rider at 8 s', 'left');
        assert.equal(pageStopped(driver, 'left'), true, 'driver stays stopped at 8 s');
        assert.equal(pageStopped(rider, 'left'), true, 'rider stays stopped at 8 s');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });

    await t.test('end', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'transend01');
        await loadScript({
            left: [
                { stamp: 0, message: channel(AM_STEP) },
                { stamp: 3000, message: channel(AM_STEP) },
            ],
        });
        advance(3000);
        advance(5000);
        assertPageStopped(driver, 'driver after end fade', 'left');
        assertPageStopped(rider, 'rider after end fade', 'left');
        advance(100);
        assertSilent(driver, 'driver after the end stop fade', 'left');
        assertSilent(rider, 'rider after the end stop fade', 'left');

        advance(2900);
        assertSilent(driver, 'driver at 8 s after end', 'left');
        assertSilent(rider, 'rider at 8 s after end', 'left');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });
});

test('a pain shock during the fade does not freeze it: the channel still stops at 0 and stays there', async (t) => {
    await t.test('pause', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'painfade01');
        await loadScript({
            left: [
                { stamp: 0, message: channel(AM_STEP) },
                { stamp: 300000, message: channel(AM_STEP) },
            ],
        });
        advance(1000);
        driver.$('#playPauseButton').trigger('click');
        const pausedAt = driver.clock.now;
        advance(2000);
        const volume = parseFloat(driver.$('#left-channel-column [name="volume"]').val());
        assert.ok(Math.abs(volume - 30) < 1e-6, `fade paused at 30 at 2 s: ${volume}`);

        startPain(driver);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), true, 'driver in pain');
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), true, 'rider in pain');

        advance(4700);
        assert.equal(driver.clock.now, pausedAt + 6700);
        assertPageStopped(driver, 'driver at 6.7 s', 'left');
        assertPageStopped(rider, 'rider at 6.7 s', 'left');
        assertSilent(driver, 'driver at 6.7 s', 'left');
        assertSilent(rider, 'rider at 6.7 s', 'left');

        while (driver.clock.now < pausedAt + 10000) {
            advance(100);
            assertSilent(driver, `driver at ${driver.clock.now}`, 'left');
            assertSilent(rider, `rider at ${rider.clock.now}`, 'left');
        }
        assert.equal(pageStopped(driver, 'left'), true, 'driver stays stopped through 10 s');
        assert.equal(pageStopped(rider, 'left'), true, 'rider stays stopped through 10 s');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });

    await t.test('end', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'painfade02');
        await loadScript({
            left: [
                { stamp: 0, message: channel(AM_STEP) },
                { stamp: 2000, message: channel(AM_STEP) },
            ],
        });
        advance(2000);
        const endedAt = driver.clock.now;
        advance(2000);
        const volume = parseFloat(driver.$('#left-channel-column [name="volume"]').val());
        assert.ok(Math.abs(volume - 30) < 1e-6, `end fade paused at 30 at 2 s: ${volume}`);

        startPain(driver);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), true, 'driver in pain');
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), true, 'rider in pain');

        advance(4700);
        assert.equal(driver.clock.now, endedAt + 6700);
        assertPageStopped(driver, 'driver at 6.7 s after end', 'left');
        assertPageStopped(rider, 'rider at 6.7 s after end', 'left');
        assertSilent(driver, 'driver at 6.7 s after end', 'left');
        assertSilent(rider, 'rider at 6.7 s after end', 'left');

        while (driver.clock.now < endedAt + 10000) {
            advance(100);
            assertSilent(driver, `driver at ${driver.clock.now}`, 'left');
            assertSilent(rider, `rider at ${rider.clock.now}`, 'left');
        }
        assert.equal(pageStopped(driver, 'left'), true, 'driver stays stopped through 10 s');
        assert.equal(pageStopped(rider, 'left'), true, 'rider stays stopped through 10 s');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });
});

test('stopAtTarget survives a reapply, a resend and a pain hold; a new Apply clears it', async (t) => {
    await t.test('resend, pain hold and reapply', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'survive001');
        const stopStep = channel({
            ...AM_STEP,
            rampTarget: 0,
            rampRate: 10,
            stopAtTarget: true,
            amFollowsRamp: true,
        });
        await loadScript({
            left: [
                { stamp: 0, message: stopStep },
                { stamp: 300000, message: stopStep },
            ],
        });
        advance(250);

        const from = driver.socket.emitted.length;
        const token = driver.window.localStorage.getItem('driverToken:survive001');
        driver.socket.receive('driverToken', token);
        const resent = driver.socket.emitted.slice(from).filter((e) => e.event === 'left');
        assert.ok(resent.length > 0, 'the driver resent the left channel');
        assert.equal(resent.at(-1).data.stopAtTarget, true, 'resend keeps stopAtTarget');
        assert.equal(resent.at(-1).data.amFollowsRamp, true, 'resend keeps amFollowsRamp');
        assert.equal(resent.at(-1).data.active, true);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), false);

        advance(1000);
        startPain(driver);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), true, 'driver held in pain');
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), true, 'rider held in pain');
        advance(1500);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), false);
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), false);
        assert.equal(Boolean(oscillator(driver, 'left').started), true, 'driver resumed by the reapply');
        assert.equal(Boolean(oscillator(rider, 'left').started), true, 'rider resumed by the reapply');

        advance(4500);
        assertPageStopped(driver, 'driver after resuming fade', 'left');
        assertPageStopped(rider, 'rider after resuming fade', 'left');
        assertSilent(driver, 'driver after resuming fade', 'left');
        assertSilent(rider, 'rider after resuming fade', 'left');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });

    await t.test('a step applied during a pain sequence holds its options until the end', async (t2) => {
        const { advance, driver, rider, loadScript } = await startSession(t2, 'painhold01');
        const stopStep = channel({
            ...AM_STEP,
            rampTarget: 0,
            rampRate: 10,
            stopAtTarget: true,
            amFollowsRamp: true,
        });
        await loadScript({
            left: [
                { stamp: 0, message: channel(AM_STEP) },
                { stamp: 1000, message: stopStep },
                { stamp: 300000, message: stopStep },
            ],
        });
        advance(250);
        startPain(driver);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), true);
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), true);

        advance(750);
        const held = driver.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
        assert.equal(held.stopAtTarget, true, 'the held step sent stopAtTarget');
        assert.equal(held.amFollowsRamp, true, 'the held step sent amFollowsRamp');
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), true, 'still held in pain');

        const token = driver.window.localStorage.getItem('driverToken:painhold01');
        const from = driver.socket.emitted.length;
        driver.socket.receive('driverToken', token);
        const resent = driver.socket.emitted.slice(from).filter((e) => e.event === 'left');
        assert.equal(resent.at(-1).data.stopAtTarget, true, 'the held options survive a resend');
        assert.equal(resent.at(-1).data.amFollowsRamp, true, 'the held options survive a resend');

        advance(800);
        assert.equal(driver.module('/js/player/channels.js').painRunning('left'), false);
        assert.equal(rider.module('/js/player/channels.js').painRunning('left'), false);
        assert.equal(Boolean(oscillator(driver, 'left').started), true, 'driver restored at the pain end');
        assert.equal(Boolean(oscillator(rider, 'left').started), true, 'rider restored at the pain end');

        advance(5500);
        assertPageStopped(driver, 'driver after the held fade', 'left');
        assertPageStopped(rider, 'rider after the held fade', 'left');
        assertSilent(driver, 'driver after the held fade', 'left');
        assertSilent(rider, 'rider after the held fade', 'left');
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });

    await t.test('a new Apply clears the options', async (t2) => {
        const { state, advance, driver, rider, loadScript } = await startSession(t2, 'clearopts1');
        const stopStep = channel({
            volume: 60,
            rampTarget: 0,
            rampRate: 1,
            stopAtTarget: true,
            amFollowsRamp: true,
        });
        await loadScript({
            left: [
                { stamp: 0, message: stopStep },
                { stamp: 300000, message: stopStep },
            ],
        });
        advance(250);
        const stopSent = driver.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
        assert.equal(stopSent.stopAtTarget, true, 'the file step sent stopAtTarget');
        assert.equal(stopSent.amFollowsRamp, true, 'the file step sent amFollowsRamp');

        driver.$('#left-channel-column [name="volume"]').val(60);
        driver.$('#left-channel-column [name="ramp-target"]').val(70);
        driver.$('#left-channel-column [name="ramp-rate"]').val(10);
        driver.$('#left-channel-column .apply-btn').trigger('click');
        advance(0);
        const applied = driver.socket.emitted.filter((e) => e.event === 'left').at(-1);
        assert.equal(Object.hasOwn(applied.data, 'stopAtTarget'), false, 'new Apply has no stopAtTarget');
        assert.equal(Object.hasOwn(applied.data, 'amFollowsRamp'), false, 'new Apply has no amFollowsRamp');

        const token = driver.window.localStorage.getItem('driverToken:clearopts1');
        const from = driver.socket.emitted.length;
        driver.socket.receive('driverToken', token);
        const resent = driver.socket.emitted.slice(from).filter((e) => e.event === 'left');
        assert.equal(resent.length, 1, 'the cleared channel is resent');
        assert.equal(Object.hasOwn(resent[0].data, 'stopAtTarget'), false, 'resend has no stopAtTarget');
        assert.equal(Object.hasOwn(resent[0].data, 'amFollowsRamp'), false, 'resend has no amFollowsRamp');
        const stored = state.getLastMessage('clearopts1', 'left').message;
        assert.equal(Object.hasOwn(stored, 'stopAtTarget'), false, 'stored update has no stopAtTarget');
        assert.equal(Object.hasOwn(stored, 'amFollowsRamp'), false, 'stored update has no amFollowsRamp');

        advance(2000);
        assert.equal(Boolean(oscillator(driver, 'left').started), true, 'the ramp to 70 did not stop the driver');
        assert.equal(Boolean(oscillator(rider, 'left').started), true, 'the ramp to 70 did not stop the rider');
        assert.equal(pageStopped(driver, 'left'), false);
        assert.equal(pageStopped(rider, 'left'), false);
        assert.equal(Number(driver.$('#left-channel-column [name="volume"]').val()), 70);
        assert.deepEqual(driver.errors, []);
        assert.deepEqual(rider.errors, []);
    });
});

test('pause, then the driver disconnects at 5 s: riders are stopped by the end of the fade', async (t) => {
    const { advance, driver, rider, driverSocket, loadScript } = await startSession(t, 'discfade01');
    const loudStep = { volume: 80, amType: 'sine', amDepth: 50, amFreq: 2 };
    await loadScript({
        left: [
            { stamp: 0, message: channel(loudStep) },
            { stamp: 300000, message: channel(loudStep) },
        ],
    });
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(5000);
    assert.equal(Boolean(oscillator(rider, 'left').started), true, 'the rider is still fading at 5 s');
    driverSocket.disconnect(false);
    advance(3000);
    assertPageStopped(rider, 'rider at the end of the fade', 'left');

    advance(2000);
    assertSilent(rider, 'rider after the fade', 'left');
    assert.equal(pageStopped(rider, 'left'), true, 'rider stays stopped');
    assert.deepEqual(rider.errors, []);
});

test('Play at 5 s means no stop fires', async (t) => {
    const { advance, driver, rider, loadScript } = await startSession(t, 'playfade01');
    const loudStep = { volume: 80, amType: 'sine', amDepth: 50, amFreq: 2 };
    await loadScript({
        left: [
            { stamp: 0, message: channel(loudStep) },
            { stamp: 300000, message: channel(loudStep) },
        ],
    });
    advance(1000);
    let driverStops = 0;
    let riderStops = 0;
    driver.$(driver.window).on('stopped-at-target-left', () => driverStops++);
    rider.$(rider.window).on('stopped-at-target-left', () => riderStops++);

    driver.$('#playPauseButton').trigger('click');
    const pausedSent = driver.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
    assert.equal(pausedSent.stopAtTarget, true, 'pause sent stopAtTarget');
    advance(5000);
    const volume = parseFloat(driver.$('#left-channel-column [name="volume"]').val());
    assert.ok(Math.abs(volume - 30) < 1e-6, `mid-fade volume at 5 s: ${volume}`);

    driver.$('#playPauseButton').trigger('click');
    advance(6000);
    assert.equal(Boolean(oscillator(driver, 'left').started), true, 'driver still plays after Play');
    assert.equal(Boolean(oscillator(rider, 'left').started), true, 'rider still plays after Play');
    assert.equal(driverStops, 0, 'no stop fired on the driver');
    assert.equal(riderStops, 0, 'no stop fired on the rider');
    const sent = driver.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
    assert.equal(sent.active, true);
    assert.equal(Object.hasOwn(sent, 'stopAtTarget'), false, 'Play cleared stopAtTarget');
    assert.ok(channelLevelFromGraph(driver, 'left', { w1: 1, w2: 1 }) > 0, 'driver is audible');
    assert.ok(channelLevelFromGraph(rider, 'left', { w1: 1, w2: 1 }) > 0, 'rider is audible');
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});

test("Play during a file step's own fade to stop keeps it: driver, rider and a late joiner stop", SLOW, async (t) => {
    // By 4500 ms the pause has already stopped the channel, and the step's own ramp has
    // reached its target too: Play leaves it stopped and sends no start for it
    for (const pauseMs of [200, 1000, 3000, 4500, 6000]) {
        const stoppedAtPlay = pauseMs >= 4500;
        await t.test(`Play after ${pauseMs} ms`, async (t2) => {
            const sessId = `playstop${String(pauseMs).padStart(2, '0')}`.slice(0, 10);
            const { state, join, advance, driver, rider, loadScript } = await startSession(t2, sessId);
            const stopStep = channel({ ...AM_STEP, rampTarget: 0, rampRate: 10, stopAtTarget: true });
            await loadScript({
                left: [
                    { stamp: 0, message: stopStep },
                    { stamp: 300000, message: stopStep },
                ],
            });
            advance(1000);
            driver.$('#playPauseButton').trigger('click');
            advance(pauseMs);
            assert.equal(pageStopped(driver, 'left'), stoppedAtPlay, 'the driver when Play is pressed');
            assert.equal(pageStopped(rider, 'left'), stoppedAtPlay, 'the rider when Play is pressed');

            const from = driver.socket.emitted.length;
            driver.$('#playPauseButton').trigger('click');
            // The driver changes the packet it sent once the ramp moves, so it is read now
            const played = driver.socket.emitted.slice(from).filter((e) => e.event === 'left')
                .map((e) => structuredClone(e.data));
            const stored = state.getLastMessage(sessId, 'left').message;
            if (stoppedAtPlay) {
                assert.deepEqual(played, [], 'Play sent no start for the stopped channel');
                assert.equal(pageStopped(driver, 'left'), true, 'the driver stays stopped on Play');
                assert.ok(
                    stored.active === false || stored.stopAtTarget === true,
                    `the server's stored row stops the channel: ${JSON.stringify(stored)}`,
                );
            } else {
                assert.ok(played.length > 0, 'Play sent the left channel');
                assert.equal(played.at(-1).active, true);
                assert.equal(played.at(-1).rampTarget, 0);
                assert.equal(played.at(-1).stopAtTarget, true, "Play kept the step's stopAtTarget");
                assert.equal(stored.stopAtTarget, true, 'the server stored it');
            }

            advance(5000);
            assertPageStopped(driver, 'driver after Play', 'left');
            assertPageStopped(rider, 'rider after Play', 'left');
            assertSilent(driver, 'driver after Play', 'left');
            assertSilent(rider, 'rider after Play', 'left');

            const late = await loadPlayer({ mode: 'play', sessId });
            const received = [];
            const receive = late.socket.receive.bind(late.socket);
            late.socket.receive = (event, data) => {
                received.push({ event, data });
                receive(event, data);
            };
            t2.after(() => late.close());
            join(late);
            late.$('#initialize-audio a').trigger('click');
            advance(100);
            assert.ok(
                late.socket.emitted.some((e) => e.event === 'requestLast'),
                'the late joiner asked for the last state',
            );
            const left = received.filter((m) => m.event === 'left').at(-1);
            assert.ok(left, 'the late joiner was sent the left channel');
            assert.equal(left.data.active, false, 'the late joiner was told the channel is stopped');
            assert.equal(Boolean(oscillator(late, 'left').started), false, 'the late joiner did not start the channel');
            assert.deepEqual(driver.errors, []);
            assert.deepEqual(rider.errors, []);
            assert.deepEqual(late.errors, []);
        });
    }
});

test('Play after the pause has stopped an ordinary fading step restarts it, as before', async (t) => {
    const { state, advance, driver, rider, loadScript } = await startSession(t, 'playordin1');
    const fadeStep = channel({ ...AM_STEP, rampTarget: 0, rampRate: 10 });
    await loadScript({
        left: [
            { stamp: 0, message: fadeStep },
            { stamp: 300000, message: fadeStep },
        ],
    });
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(6000);
    assert.equal(pageStopped(driver, 'left'), true, 'the pause stopped the channel');

    const from = driver.socket.emitted.length;
    driver.$('#playPauseButton').trigger('click');
    const played = driver.socket.emitted.slice(from).filter((e) => e.event === 'left')
        .map((e) => structuredClone(e.data));
    assert.equal(played.length, 1, 'Play sent the left channel');
    assert.equal(played[0].active, true);
    assert.equal(Object.hasOwn(played[0], 'stopAtTarget'), false);
    assert.equal(state.getLastMessage('playordin1', 'left').message.active, true);
    advance(1000);
    assert.equal(Boolean(oscillator(driver, 'left').started), true, 'the driver restarted');
    assert.equal(Boolean(oscillator(rider, 'left').started), true, 'the rider restarted');
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});

test('a fade to stop whose ramp ends a float hair off its target stays stopped on Play', async (t) => {
    const cases = [
        // 7 - 0.07 * 100 leaves 8.9e-16, not 0
        { sessId: 'floatzero1', step: { volume: 7, rampTarget: 0, rampRate: 0.7 }, at: 10000, stop: 'pause' },
        // 20 - 0.1 * 180 leaves 1.8000000000000007, not 1.8
        { sessId: 'floattarg1', step: { volume: 20, rampTarget: 1.8, rampRate: 1 }, at: 18000, stop: 'stop' },
    ];
    for (const c of cases) {
        await t.test(`${c.step.volume} to ${c.step.rampTarget} at ${c.step.rampRate}, ${c.stop}`, async (t2) => {
            const { state, join, advance, driver, rider, loadScript } = await startSession(t2, c.sessId);
            const step = channel({ ...c.step, stopAtTarget: true });
            await loadScript({
                left: [
                    { stamp: 0, message: step },
                    { stamp: 300000, message: step },
                ],
            });
            advance(c.at);
            if (c.stop === 'pause') {
                driver.$('#playPauseButton').trigger('click');
                advance(1000);
            } else {
                driver.$('#left-channel-column .stop-btn').trigger('click');
                advance(100);
            }
            assert.equal(pageStopped(driver, 'left'), true, 'the driver is stopped when Play is pressed');
            assert.equal(pageStopped(rider, 'left'), true, 'the rider is stopped when Play is pressed');

            const from = driver.socket.emitted.length;
            driver.$('#playPauseButton').trigger('click');
            const played = driver.socket.emitted.slice(from).filter((e) => e.event === 'left')
                .map((e) => structuredClone(e.data));
            assert.deepEqual(played, [], 'Play sent no start for the stopped channel');
            const stored = state.getLastMessage(c.sessId, 'left').message;
            assert.ok(
                stored.active === false || stored.stopAtTarget === true,
                `the server's stored row stops the channel: ${JSON.stringify(stored)}`,
            );

            advance(20000);
            assertPageStopped(driver, 'driver after Play', 'left');
            assertPageStopped(rider, 'rider after Play', 'left');
            assertSilent(driver, 'driver after Play', 'left');
            assertSilent(rider, 'rider after Play', 'left');

            const late = await loadPlayer({ mode: 'play', sessId: c.sessId });
            const received = [];
            const receive = late.socket.receive.bind(late.socket);
            late.socket.receive = (event, data) => {
                received.push({ event, data });
                receive(event, data);
            };
            t2.after(() => late.close());
            join(late);
            late.$('#initialize-audio a').trigger('click');
            advance(100);
            const left = received.filter((m) => m.event === 'left').at(-1);
            assert.ok(left, 'the late joiner was sent the left channel');
            assert.equal(left.data.active, false, 'the late joiner was told the channel is stopped');
            assert.equal(Boolean(oscillator(late, 'left').started), false, 'the late joiner did not start the channel');
            assert.deepEqual(driver.errors, []);
            assert.deepEqual(rider.errors, []);
            assert.deepEqual(late.errors, []);
        });
    }
});

test('a late joiner after the fade gets a stopped channel', async (t) => {
    const { join, advance, driver, loadScript } = await startSession(t, 'latejoin01');
    const loudStep = { volume: 80, amType: 'sine', amDepth: 50, amFreq: 2 };
    await loadScript({
        left: [
            { stamp: 0, message: channel(loudStep) },
            { stamp: 300000, message: channel(loudStep) },
        ],
    });
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(9000);

    const late = await loadPlayer({ mode: 'play', sessId: 'latejoin01' });
    const received = [];
    const receive = late.socket.receive.bind(late.socket);
    late.socket.receive = (event, data) => {
        received.push({ event, data });
        receive(event, data);
    };
    t.after(() => late.close());
    join(late);
    late.$('#initialize-audio a').trigger('click');
    advance(100);

    const left = received.filter((m) => m.event === 'left').at(-1);
    assert.ok(left, 'the late joiner was sent the left channel');
    assert.equal(left.data.active, false, 'the late joiner was told the channel is stopped');
    assert.equal(Boolean(oscillator(late, 'left').started), false, 'the late joiner did not start the channel');
    assert.deepEqual(late.errors, []);
});

function fixedTargetLevelsAt(message) {
    const [d1, d2] = appliedDepths(
        'fixed',
        { type: message.amType, depth: message.amDepth, freq: message.amFreq },
        { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
    );
    return W_COMBOS.map(([w1, w2]) =>
        channelLevel('fixed', {
            volume: message.volume / 100,
            envelope: 1,
            am: [d1 * w1, d2 * w2],
        })
    );
}

test("Fixed resume: at V = 0 after a pause, AM 100, the level never exceeds the resume fade's line", async (t) => {
    for (const tAtt of [0, 0.1]) {
        await t.test(`tAtt ${tAtt}`, async (t2) => {
            const { advance, driver, rider, loadScript } = await startSession(
                t2,
                tAtt === 0 ? 'fixresume0' : 'fixresume1',
            );
            const step = channel({ volume: 60, amType: 'sine', amDepth: 100, amFreq: 2, tAtt });
            await loadScript({
                left: [
                    { stamp: 0, message: step },
                    { stamp: 300000, message: step },
                ],
            });
            advance(1000);
            driver.$('#playPauseButton').trigger('click');
            advance(6200);
            assert.equal(pageStopped(driver, 'left'), true, 'driver paused to a stop');
            assert.equal(pageStopped(rider, 'left'), true, 'rider paused to a stop');

            const targetLevels = fixedTargetLevelsAt(step);
            const steadyPeak = Math.max(...targetLevels.map(Math.abs));
            assert.ok(steadyPeak > 0, 'the steady peak comes from the formula and is above 0');
            const t0 = driver.clock.now;
            driver.$('#playPauseButton').trigger('click');
            const checkLine = (elapsedMs) => {
                const volumePercent = Math.min(60, 10 * elapsedMs / 1000);
                assertUnderFadeLine(
                    [['driver', driver], ['rider', rider]],
                    targetLevels,
                    volumePercent / 60,
                    `at ${elapsedMs} ms`,
                    { channels: ['left'], combos: W_COMBOS },
                );
            };
            checkLine(0);
            while (driver.clock.now < t0 + 6200) {
                advance(10);
                checkLine(driver.clock.now - t0);
            }
            for (const [who, page] of [['driver', driver], ['rider', rider]]) {
                const peak = Math.max(
                    ...W_COMBOS.map(([w1, w2]) => Math.abs(channelLevelFromGraph(page, 'left', { w1, w2 }))),
                );
                assert.ok(
                    Math.abs(peak - steadyPeak) < 1e-3,
                    `${who} at the fade's end: ${peak} against the steady peak ${steadyPeak}`,
                );
            }
            assert.deepEqual(driver.errors, []);
            assert.deepEqual(rider.errors, []);
        });
    }
});

test('Play from a pause rises no faster than its fade, AM included', async (t) => {
    const { advance, driver, rider, loadScript } = await startSession(t, 'fixresboth');
    const step = channel({
        volume: 30,
        amType: 'sine',
        amDepth: 100,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 50,
        amFreq2: 1,
    });
    await loadScript({
        left: [
            { stamp: 0, message: step },
            { stamp: 300000, message: step },
        ],
        right: [
            { stamp: 0, message: step },
            { stamp: 300000, message: step },
        ],
    });
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(3200);
    for (const [who, page] of [['driver', driver], ['rider', rider]]) {
        for (const ch of ['left', 'right']) {
            assert.equal(pageStopped(page, ch), true, `${who} ${ch} paused to a stop`);
        }
    }

    const targetLevels = fixedTargetLevelsAt(step);
    const steadyPeak = Math.max(...targetLevels.map(Math.abs));
    assert.ok(steadyPeak > 0, 'the steady peak comes from the formula and is above 0');
    const t0 = driver.clock.now;
    driver.$('#playPauseButton').trigger('click');
    const checkLine = (elapsedMs) => {
        const volumePercent = Math.min(30, 10 * elapsedMs / 1000);
        assertUnderFadeLine(
            [['driver', driver], ['rider', rider]],
            targetLevels,
            volumePercent / 30,
            `at ${elapsedMs} ms`,
            { combos: W_COMBOS },
        );
    };
    checkLine(0);
    while (driver.clock.now < t0 + 3200) {
        advance(10);
        checkLine(driver.clock.now - t0);
    }
    for (const [who, page] of [['driver', driver], ['rider', rider]]) {
        for (const ch of ['left', 'right']) {
            const peak = Math.max(
                ...W_COMBOS.map(([w1, w2]) => Math.abs(channelLevelFromGraph(page, ch, { w1, w2 }))),
            );
            assert.ok(
                Math.abs(peak - steadyPeak) < 1e-3,
                `${who} ${ch} at the fade's end: ${peak} against the steady peak ${steadyPeak}`,
            );
        }
    }
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});

const BOTH_AM_STEP = channel({
    volume: 60,
    amType: 'sine',
    amDepth: 100,
    amFreq: 2,
    amType2: 'square',
    amDepth2: 50,
    amFreq2: 1,
});

function levelsAt(page, ch = 'left') {
    return bounds.levelsAt(page, ch, W_COMBOS);
}

// A script holding one step, paused to a stop or part way down its fade, then played:
// the resume fade comes in from silence or from a channel still playing
async function resumeFade(t, sessId, { from, message = BOTH_AM_STEP }) {
    const session = await startSession(t, sessId);
    const { advance, driver, loadScript } = session;
    await loadScript({
        left: [
            { stamp: 0, message },
            { stamp: 300000, message },
        ],
    });
    advance(1000);
    driver.$('#playPauseButton').trigger('click');
    advance(from === 'stopped' ? 6200 : 2000);
    assert.equal(pageStopped(driver, 'left'), from === 'stopped', `driver paused ${from}`);
    driver.$('#playPauseButton').trigger('click');
    return session;
}

test('Pause or Cancel inside a resume fade never takes the level above its value at the click', SLOW, async (t) => {
    const cases = [];
    for (const action of ['pause', 'cancel']) {
        for (const [from, offsets] of [['stopped', [150, 1000, 3000]], ['playing', [50, 200, 1200]]]) {
            for (const offset of offsets) cases.push({ action, from, offset });
        }
    }
    for (const [index, { action, from, offset }] of cases.entries()) {
        await t.test(`${action} ${offset} ms into a resume from ${from}`, async (t2) => {
            const { advance, driver, rider } = await resumeFade(t2, `pausefade${index.toString(36)}`, { from });
            advance(offset);
            const pages = [['driver', driver], ['rider', rider]];
            const atClick = new Map(pages.map(([who, page]) => [who, levelsAt(page)]));
            assert.ok(Math.max(...atClick.get('driver').map(Math.abs)) > 0, 'the channel is sounding at the click');
            driver.$(action === 'pause' ? '#playPauseButton' : '#cancel-script').trigger('click');
            const t0 = driver.clock.now;
            while (driver.clock.now < t0 + 8000) {
                for (const [who, page] of pages) {
                    bounds.assertWithinClick(
                        page,
                        atClick.get(who),
                        `${who} ${driver.clock.now - t0} ms after the ${action}`,
                        'left',
                        W_COMBOS,
                    );
                }
                advance(10);
            }
            for (const [who, page] of pages) {
                assert.equal(pageStopped(page, 'left'), true, `${who} stopped at the fade's end`);
                assert.deepEqual(page.errors, []);
            }
        });
    }
});

test('a resume fading a playing channel down never takes the AM over its depth', async (t) => {
    const message = channel({
        volume: 20,
        amType: 'sine',
        amDepth: 50,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 40,
        amFreq2: 1,
    });
    const { advance, driver, rider, loadScript } = await startSession(t, 'resumedown');
    await loadScript({
        left: [
            { stamp: 0, message },
            { stamp: 300000, message },
        ],
    });
    advance(3000);
    driver.$('#playPauseButton').trigger('click');
    advance(300);
    // The driver turns the volume up by hand while the pause fades the channel
    const $column = driver.$('#left-channel-column');
    $column.find('input[name="volume"]').val('80');
    $column.find('input[name="ramp-rate"]').val('0');
    $column.find('.apply-btn').trigger('click');
    advance(1000);
    const [d1, d2] = appliedDepths(
        'fixed',
        { type: message.amType, depth: message.amDepth, freq: message.amFreq },
        { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
    );
    driver.$('#playPauseButton').trigger('click');
    const t0 = driver.clock.now;
    let lowest = Infinity;
    while (driver.clock.now < t0 + 7000) {
        for (const [who, page] of [['driver', driver], ['rider', rider]]) {
            const audio = page.module('/js/player/audio.js');
            const elapsed = driver.clock.now - t0;
            assert.ok(audio.modL.output.gain.value <= d1 + 1e-9, `${who} at ${elapsed} ms: AM 1 over ${d1}`);
            assert.ok(audio.modL2.output.gain.value <= d2 + 1e-9, `${who} at ${elapsed} ms: AM 2 over ${d2}`);
            lowest = Math.min(lowest, audio.leftOsc.output.gain.value);
        }
        advance(10);
    }
    assert.ok(Math.abs(lowest - 0.2) < 1e-6, `the resume faded down to the step's volume: ${lowest}`);
    assert.deepEqual(driver.errors, []);
    assert.deepEqual(rider.errors, []);
});

test('Play to a louder step on a playing channel rises no faster than a 0.5 s ramp', async (t) => {
    const { advance, driver, rider, loadScript } = await startSession(t, 'resumeplay');
    await loadScript({
        left: [
            { stamp: 0, message: BOTH_AM_STEP },
            { stamp: 300000, message: BOTH_AM_STEP },
        ],
    });
    advance(7000);
    driver.$('#playPauseButton').trigger('click');
    advance(300);
    // The driver stops the pause with a quieter channel and no AM, by hand
    const $column = driver.$('#left-channel-column');
    $column.find('input[name="volume"]').val('50');
    $column.find('input[name="ramp-rate"]').val('0');
    $column.find('select[name="am-type"]').val('none');
    $column.find('select[name="am2-type"]').val('none');
    $column.find('.apply-btn').trigger('click');
    advance(1000);

    const pages = [['driver', driver], ['rider', rider]];
    const before = new Map(pages.map(([who, page]) => [who, levelsAt(page)]));
    for (const [who] of pages) {
        before.get(who).forEach((level) => assert.ok(Math.abs(level - 0.5) < 1e-9, `${who} plays 0.5 alone`));
    }
    const after = fixedTargetLevelsAt(BOTH_AM_STEP);
    driver.$('#playPauseButton').trigger('click');
    const t0 = driver.clock.now;
    // The level's size may grow by no more than the 0.5 s line from the old level to the
    // new allows; one shrinking toward a smaller new level may not grow past the old
    while (driver.clock.now < t0 + 2000) {
        const share = Math.min(1, (driver.clock.now - t0) / 500);
        for (const [who, page] of pages) {
            levelsAt(page).forEach((level, i) => {
                const old = before.get(who)[i];
                const line = old + (after[i] - old) * share;
                const bound = Math.max(Math.abs(old), Math.abs(line)) + 1e-6;
                const [w1, w2] = W_COMBOS[i];
                assert.ok(
                    Math.abs(level) <= bound,
                    `${who} at ${driver.clock.now - t0} ms w=(${w1},${w2}): ${level} exceeds ${bound}`,
                );
            });
        }
        advance(10);
    }
    for (const [who, page] of pages) {
        levelsAt(page).forEach((level, i) => {
            assert.ok(Math.abs(level - after[i]) < 1e-6, `${who} at the step's level: ${level} against ${after[i]}`);
        });
        assert.deepEqual(page.errors, []);
    }
});

test('only exactly true counts', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({ mode: 'play', sessId: 'onlytrue01' });
    t.after(() => page.close());
    page.$('#initialize-audio a').trigger('click');
    const { socket, clock } = page;

    for (const bad of ['true', 1, {}]) {
        socket.receive(
            'left',
            channel({ volume: 50, rampTarget: 0, rampRate: 10, stopAtTarget: bad }),
        );
        clock.advance(6000);
        assert.equal(
            Boolean(oscillator(page, 'left').started),
            true,
            `stopAtTarget ${JSON.stringify(bad)} does not stop the page`,
        );
    }

    socket.receive('left', channel({ volume: 50, rampTarget: 0, rampRate: 10, stopAtTarget: true }));
    clock.advance(5200);
    assertPageStopped(page, 'exactly true stops the page', 'left');
    assertSilent(page, 'exactly true stops the page', 'left');

    const fade = { active: true, volume: 50, rampTarget: 0, rampRate: 10 };
    for (const bad of ['true', 1, {}]) {
        assert.equal(
            channelMessageAfter({ ...fade, stopAtTarget: bad }, 5000).active,
            true,
            `channelMessageAfter with stopAtTarget ${JSON.stringify(bad)} stays active`,
        );
        assert.equal(
            Object.hasOwn(cleanChannelMessage({ sessId: 's', ...fade, stopAtTarget: bad }), 'stopAtTarget'),
            false,
            `cleanChannelMessage drops stopAtTarget ${JSON.stringify(bad)}`,
        );
    }
    assert.equal(channelMessageAfter({ ...fade, stopAtTarget: true }, 5000).active, false);
    assert.equal(cleanChannelMessage({ sessId: 's', ...fade, stopAtTarget: true }).stopAtTarget, true);
    assert.deepEqual(page.errors, []);
});

async function openRelativeScript(t, { tAtt = 0.1 } = {}) {
    // A Fixed instance's solo page: the file's own mode is what puts the channel in Relative
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const step = channel({ volume: 60, amType: 'sine', amDepth: 50, amFreq: 2, tAtt });
    const script = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: step },
            { stamp: 300000, message: step },
        ],
    };
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([JSON.stringify(script)], 'relative.json', { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
    page.clock.advance(2000);
    const channels = page.module('/js/player/channels.js');
    assert.equal(channels.formMode('left'), 'relative', "the form is in the file's mode");
    assert.equal(channels.soundingMode('left'), 'relative', "the channel sounds in the file's mode");
    relativeTargetLevels(step).forEach((expected, i) => {
        const [w1, w2] = W_COMBOS[i];
        const level = channelLevelFromGraph(page, 'left', { w1, w2 });
        assert.ok(
            Math.abs(level - expected) < 1e-6,
            `the loaded step w=(${w1},${w2}): graph ${level} against Relative formula ${expected}`,
        );
    });
    return { page, step };
}

function relativeTargetLevels(step) {
    const [d1, d2] = appliedDepths(
        'relative',
        { type: step.amType, depth: step.amDepth, freq: step.amFreq },
        { type: step.amType2, depth: step.amDepth2, freq: step.amFreq2 },
    );
    return W_COMBOS.map(([w1, w2]) =>
        channelLevel('relative', {
            volume: step.volume / 100,
            envelope: 1,
            am: [d1 * w1, d2 * w2],
        })
    );
}

function pauseRelativeToStop(page) {
    page.$('#playPauseButton').trigger('click');
    page.clock.advance(6200);
    assert.equal(Boolean(oscillator(page, 'left').started), false, 'the channel paused to a stop');
}

test('Relative resume: the level never exceeds the resume fade line', async (t) => {
    for (const tAtt of [0, 0.1]) {
        await t.test(`tAtt ${tAtt}`, async (t2) => {
            const { page, step } = await openRelativeScript(t2, { tAtt });
            const channels = page.module('/js/player/channels.js');
            assert.equal(channels.soundingMode('left'), 'relative', 'the channel sounds in Relative');
            pauseRelativeToStop(page);
            const targetLevels = relativeTargetLevels(step);
            const steadyPeak = Math.max(...targetLevels.map(Math.abs));
            assert.ok(steadyPeak > 0, 'the steady peak comes from the formula and is above 0');
            const t0 = page.clock.now;
            page.$('#playPauseButton').trigger('click');
            const checkLine = (elapsedMs) => {
                const volumePercent = Math.min(60, 10 * elapsedMs / 1000);
                assertUnderFadeLine(
                    [['page', page]],
                    targetLevels,
                    volumePercent / 60,
                    `at ${elapsedMs} ms`,
                    { channels: ['left'], combos: W_COMBOS },
                );
            };
            checkLine(0);
            assert.equal(channels.soundingMode('left'), 'relative', 'the resume sounds in Relative');
            while (page.clock.now < t0 + 6200) {
                page.clock.advance(10);
                checkLine(page.clock.now - t0);
            }
            const peak = Math.max(
                ...W_COMBOS.map(([w1, w2]) => Math.abs(channelLevelFromGraph(page, 'left', { w1, w2 }))),
            );
            assert.ok(
                Math.abs(peak - steadyPeak) < 1e-3,
                `at the fade's end: ${peak} against the steady peak ${steadyPeak}`,
            );
            assert.deepEqual(page.errors, []);
        });
    }
});

test('Relative pause during a resume never takes the level above its value at the click', async (t) => {
    for (const offset of [150, 1000, 3000]) {
        await t.test(`${offset} ms into the resume`, async (t2) => {
            const { page } = await openRelativeScript(t2);
            pauseRelativeToStop(page);
            page.$('#playPauseButton').trigger('click');
            page.clock.advance(offset);
            const channels = page.module('/js/player/channels.js');
            assert.equal(channels.soundingMode('left'), 'relative', 'the resume sounds in Relative');
            const atClick = W_COMBOS.map(([w1, w2]) => channelLevelFromGraph(page, 'left', { w1, w2 }));
            assert.ok(Math.max(...atClick.map(Math.abs)) > 0, 'the channel is sounding at the click');
            page.$('#playPauseButton').trigger('click');
            const t0 = page.clock.now;
            while (page.clock.now <= t0 + 8000) {
                W_COMBOS.forEach(([w1, w2], index) => {
                    const level = channelLevelFromGraph(page, 'left', { w1, w2 });
                    const bound = Math.abs(atClick[index]) + 1e-6;
                    assert.ok(
                        Math.abs(level) <= bound,
                        `${page.clock.now - t0} ms after the pause w=(${w1},${w2}): ${level} exceeds ${bound}`,
                    );
                });
                page.clock.advance(10);
            }
            assert.equal(Boolean(oscillator(page, 'left').started), false, 'the channel stopped at the fade end');
            for (const [w1, w2] of W_COMBOS) {
                const level = channelLevelFromGraph(page, 'left', { w1, w2 });
                assert.ok(Math.abs(level) < 1e-12, `after the pause fade w=(${w1},${w2}): ${level}`);
            }
            assert.deepEqual(page.errors, []);
        });
    }
});

async function openFixedScript(t, step) {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    t.after(() => page.close());
    const script = {
        left: [
            { stamp: 0, message: step },
            { stamp: 300000, message: step },
        ],
    };
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([JSON.stringify(script)], 'fixed.json', { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
    page.clock.advance(1000);
    return page;
}

test("a Fixed resume's ticks follow the sounding mode, not the form's: setFormMode mid-resume changes nothing", async (t) => {
    for (const convert of [true, false]) {
        await t.test(`convert ${convert}`, async (t2) => {
            const step = channel({
                volume: 60,
                amType: 'sine',
                amDepth: 80,
                amFreq: 2,
                amType2: 'square',
                amDepth2: 40,
                amFreq2: 1,
            });
            const control = await openFixedScript(t2, step);
            const switched = await openFixedScript(t2, step);
            const pages = [control, switched];
            for (const page of pages) {
                page.$('#playPauseButton').trigger('click');
                page.clock.advance(6200);
                assert.equal(Boolean(oscillator(page, 'left').started), false, 'the channel paused to a stop');
                page.$('#playPauseButton').trigger('click');
                page.clock.advance(1000);
            }
            const channels = switched.module('/js/player/channels.js');
            assert.equal(channels.soundingMode('left'), 'fixed', 'the channel sounds in Fixed');
            channels.setFormMode('left', 'relative', { convert });
            assert.equal(channels.formMode('left'), 'relative', 'the form is in Relative');
            assert.equal(channels.soundingMode('left'), 'fixed', 'the audio still sounds in Fixed');

            const [d1, d2] = appliedDepths(
                'fixed',
                { type: step.amType, depth: step.amDepth, freq: step.amFreq },
                { type: step.amType2, depth: step.amDepth2, freq: step.amFreq2 },
            );
            const targetLevels = fixedTargetLevelsAt(step);
            const t0 = control.clock.now - 1000;
            let grew = false;
            while (control.clock.now < t0 + 6500) {
                for (const page of pages) page.clock.advance(10);
                const elapsed = control.clock.now - t0;
                const [a, b] = pages.map((page) => page.module('/js/player/audio.js'));
                for (const [mod, depth] of [['modL', d1], ['modL2', d2]]) {
                    const want = a[mod].output.gain.value;
                    const got = b[mod].output.gain.value;
                    assert.ok(
                        Math.abs(got - want) < 1e-9,
                        `${elapsed} ms: ${mod} ${got} after setFormMode against ${want} without`,
                    );
                    assert.ok(
                        got >= -1e-12 && got <= depth + 1e-12,
                        `${elapsed} ms: ${mod} ${got} outside [0, ${depth}]`,
                    );
                }
                if (b.modL.output.gain.value > 0.9 * d1) grew = true;
                const volumePercent = Math.min(60, 10 * elapsed / 1000);
                W_COMBOS.forEach(([w1, w2], i) => {
                    const level = channelLevelFromGraph(switched, 'left', { w1, w2 });
                    const line = Math.abs(targetLevels[i]) * volumePercent / 60 + 1e-6;
                    assert.ok(Math.abs(level) <= line, `${elapsed} ms w=(${w1},${w2}): ${level} exceeds ${line}`);
                });
            }
            assert.ok(grew, 'the AM followed the resume up to its depth');
            assert.deepEqual(control.errors, []);
            assert.deepEqual(switched.errors, []);
        });
    }
});

test('Pause, Cancel and the end fade from what was applied, never from edits not applied yet', SLOW, async (t) => {
    const step = channel({ volume: 50, amType: 'sine', amDepth: 10, amFreq: 2, rampTarget: 50 });
    for (const action of ['pause', 'cancel', 'end']) {
        await t.test(action, async (t2) => {
            const { advance, driver, rider, loadScript } = await startSession(t2, `pe${action.padEnd(8, '0')}`);
            // The file ends on its right channel's last step, so the left channel's
            // edits are still in its form when the end fades it
            await loadScript({
                left: [{ stamp: 0, message: step }],
                right: [
                    { stamp: 0, message: step },
                    { stamp: action === 'end' ? 3500 : 300000, message: step },
                ],
            });
            advance(3000);
            const pages = [['driver', driver], ['rider', rider]];
            const atClick = new Map(pages.map(([who, page]) => [who, levelsAt(page)]));
            const peak = Math.max(...atClick.get('driver').map(Math.abs));
            assert.ok(Math.abs(peak - 0.57) < 0.01, `the channel plays at peak 0.57, not ${peak}`);
            const $col = driver.$('#left-channel-column');
            $col.find('input[name="volume"]').val(90);
            $col.find('input[name="am-depth"]').val(100);
            if (action === 'pause') driver.$('#playPauseButton').trigger('click');
            if (action === 'cancel') driver.$('#cancel-script').trigger('click');
            const t0 = driver.clock.now;
            while (driver.clock.now < t0 + 12000) {
                for (const [who, page] of pages) {
                    bounds.assertWithinClick(
                        page,
                        atClick.get(who),
                        `${who} ${driver.clock.now - t0} ms after the ${action}`,
                        'left',
                        W_COMBOS,
                    );
                }
                advance(10);
            }
            for (const [who, page] of pages) {
                assert.equal(pageStopped(page, 'left'), true, `${who} stopped at the fade's end`);
                assert.deepEqual(page.errors, []);
            }
            const sent = driver.socket.emitted.filter((e) => e.event === 'left').map((e) => e.data);
            const fade = sent.filter((m) => m.stopAtTarget === true).at(-1);
            assert.ok(fade, 'the driver sent the fade to stop');
            assert.equal(Number(fade.amDepth), 10, 'the fade carries the applied AM depth');
            assert.ok(Number(fade.volume) <= 50, `the fade starts at or below the applied volume, not ${fade.volume}`);
            if (action === 'pause') {
                assert.equal(Number($col.find('input[name="am-depth"]').val()), 100, 'the AM edit stays in the form');
            }
        });
    }
});
