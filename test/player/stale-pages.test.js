'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

function legacy(name) {
    return fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'legacy', `${name}.js`), 'utf8');
}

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

function spyReceived(page) {
    const received = [];
    const receive = page.socket.receive.bind(page.socket);
    page.socket.receive = (event, data) => {
        received.push({ event, data });
        receive(event, data);
    };
    return received;
}

test("today's rider page is cut off by a Relative message, which never reaches it", async (t) => {
    t.mock.method(console, 'log', () => {});
    const { state, join, advance } = joinServer(t);
    const sessId = 'stalerider';
    state.initSessionData(sessId);
    const page = await loadPlayer({
        mode: 'play',
        sessId,
        moduleOverrides: { '/js/player/rider.js': legacy('rider') },
    });
    const received = spyReceived(page);
    const serverSocket = join(page);
    advance(0);
    page.$('#initialize-audio a').trigger('click');
    advance(0);

    state.emitChannel(sessId, 'left', channel({ volume: 60, freq: 700 }));
    advance(1000);
    const audio = page.module('/js/player/audio.js');
    assert.equal(Boolean(audio.leftOsc.started), true, 'the Fixed left channel is playing');
    assert.equal(Boolean(audio.rightOsc.started), false);

    state.emitChannel(sessId, 'right', channel({ amMode: 'relative', volume: 60, freq: 800 }));
    advance(100);

    assert.equal(
        received.some(({ event, data }) => event === 'right' && data && data.amMode),
        false,
        'the Relative right message never reached the page',
    );
    assert.equal(received.some(({ event }) => event === 'right'), false, 'no right reached the page');
    assert.equal(Boolean(audio.rightOsc.started), false, 'the right channel never started');
    assert.equal(Boolean(audio.leftOsc.started), false, 'the left channel stopped');
    assert.deepEqual(
        received.filter(({ event }) => event === 'riderRejected').map(({ data }) => data),
        [{ reason: 'outdated' }],
    );
    assert.equal(page.socket.connected, false, 'the server dropped the page');
    assert.equal(state.getRiderSockets(sessId).includes(serverSocket), false);
    assert.deepEqual(page.errors, []);
    page.close();
});

async function checkStaleMix(t, sessId, overrides) {
    t.mock.method(console, 'log', () => {});
    const { state, join, advance } = joinServer(t);
    state.initSessionData(sessId);
    const page = await loadPlayer({ mode: 'play', sessId, moduleOverrides: overrides });
    const serverSocket = join(page);
    advance(0);

    const registration = page.socket.emitted.filter((e) => e.event === 'registerRider').at(-1);
    assert.deepEqual(Array.from(registration.data.amModes ?? ['fixed']), ['fixed']);
    assert.deepEqual([...state.declaredModes(serverSocket)].sort(), ['fixed']);

    page.$('#initialize-audio a').trigger('click');
    advance(0);
    state.emitChannel(sessId, 'left', channel({ volume: 50, freq: 500 }));
    advance(1000);
    const audio = page.module('/js/player/audio.js');
    assert.equal(Boolean(audio.leftOsc.started), true);

    state.emitChannel(sessId, 'left', { active: false });
    advance(100);
    assert.equal(Boolean(audio.leftOsc.started), false, 'a stop still stops');
    assert.deepEqual(page.errors, []);
    page.close();
}

test('a page with legacy rider.js links, declares Fixed only, and stops on { active: false }', async (t) => {
    await checkStaleMix(t, 'legacyrdr1', {
        '/js/player/rider.js': legacy('rider'),
    });
});

test('a page holding old channel-updates.js and channels.js still links, a stop still stops, and it declares Fixed only', async (t) => {
    await checkStaleMix(t, 'legacyupd1', {
        '/js/player/channel-updates.js': legacy('channel-updates'),
        '/js/player/channels.js': legacy('channels'),
    });
});

test('a page holding only old channels.js with the new channel-updates.js links, declares Fixed only, and still stops', async (t) => {
    await checkStaleMix(t, 'legacychn1', {
        '/js/player/channels.js': legacy('channels'),
    });
});

// An old sampler applies Fixed's level math to every channel: given Relative depths it
// drove the device louder than the audio
test('a page holding only old oscillator-sample.js with the new modules links, declares Fixed only, and still stops', async (t) => {
    await checkStaleMix(t, 'legacysmp1', {
        '/js/devices/oscillator-sample.js': legacy('oscillator-sample'),
    });
});

test('a page with new oscillator-sample.js and legacy channels.js links and gives today Fixed device level', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await loadPlayer({
        mode: 'play',
        sessId: 'legacydvc1',
        moduleOverrides: { '/js/player/channels.js': legacy('channels') },
    });
    t.after(() => page.close());
    // As in the other browsers: jsdom's HTMLElement source has p5 think it is Safari
    page.window.p5.prototype._isSafari = () => false;
    page.$('#initialize-audio a').trigger('click');
    page.clock.advance(0);
    page.socket.receive(
        'left',
        channel({ volume: 50, freq: 500, amType: 'sine', amDepth: 40, amFreq: 2 }),
    );
    page.clock.advance(1000);

    const audio = page.module('/js/player/audio.js');
    const sample = page.module('/js/devices/oscillator-sample.js');
    const context = page.audio();
    assert.equal(Boolean(audio.leftOsc.started), true, 'the Fixed left channel is playing');
    for (const w of [-1, 1]) {
        context.sourceValues.set(audio.leftOsc.oscillator, 1);
        context.sourceValues.set(audio.modL.oscillator, w);
        context.sourceValues.set(audio.modL2.oscillator, 0);
        const actual = sample.sampleOscillators().leftAmp;
        const expected = Math.min(Math.abs(0.5 + Math.SQRT1_2 * 0.4 * w), 1);
        assert.ok(
            Math.abs(actual - expected) < 1e-6,
            `legacy channels device level w=${w}: ${actual} against today's Fixed ${expected}`,
        );
    }
    assert.deepEqual(page.errors, []);
});

test('a driver page holding old channels.js plays a script and fades it out on Pause and Cancel, as before', async (t) => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    for (const control of ['#playPauseButton', '#cancel-script']) {
        await t.test(control, async (t2) => {
            t2.mock.method(console, 'log', () => {});
            const { state, join, advance } = joinServer(t2);
            const sessId = control === '#playPauseButton' ? 'legacypaus' : 'legacycanc';
            const driver = await loadPlayer({
                mode: 'drive',
                sessId,
                moduleOverrides: { '/js/player/channels.js': legacy('channels') },
            });
            t2.after(() => driver.close());
            join(driver);
            advance(100);

            const step = channel({ volume: 50, amType: 'sine', amDepth: 50, amFreq: 2 });
            const louder = channel({ volume: 60, amType: 'sine', amDepth: 50, amFreq: 2 });
            const script = {
                left: [{ stamp: 0, message: step }, { stamp: 2000, message: louder }, { stamp: 300000, message: step }],
            };
            const picker = driver.window.document.getElementById('load-file-picker');
            const file = new driver.window.File([JSON.stringify(script)], 'legacy.json', {
                type: 'application/json',
            });
            Object.defineProperty(picker, 'files', { value: [file], configurable: true });
            driver.$(picker).trigger('change');
            for (let i = 0; i < 20; i++) await settle();
            advance(1000);
            const audio = driver.module('/js/player/audio.js');
            assert.equal(Boolean(audio.leftOsc.started), true, 'the script plays');
            assert.equal(Number(driver.$('#left-channel-column [name="volume"]').val()), 50);

            // The next step fades the playing channel up, as its Apply did: an options
            // object taken for the old fromSilence restarted it from silence with a jump
            const stepFrom = driver.lines.length;
            advance(1200);
            const stepLines = driver.lines.slice(stepFrom);
            assert.ok(stepLines.some((l) => l.endsWith(' L.volume linear 0.6 @2.6')), 'the step fades up');
            assert.equal(stepLines.some((l) => l.includes(' L.envelope.gain set 0 ')), false, 'not from silence');
            assert.equal(Number(driver.$('#left-channel-column [name="volume"]').val()), 60);

            const from = driver.socket.emitted.length;
            driver.$(control).trigger('click');
            const faded = driver.socket.emitted.slice(from).filter((e) => e.event === 'left')
                .map((e) => structuredClone(e.data));
            assert.equal(faded.length, 1, 'the fade was sent');
            assert.equal(faded[0].rampTarget, 0);
            assert.equal(faded[0].rampRate, 10);
            assert.deepEqual(driver.errors, []);

            advance(6100);
            assert.equal(Number(driver.$('#left-channel-column [name="volume"]').val()), 0, 'faded to 0');
            assert.equal(Number(state.getLastMessage(sessId, 'left').message.rampTarget), 0);
            assert.deepEqual(driver.errors, []);
        });
    }
});

test('for each declared mode, a message in it plays at channelLevel(mode)', async (t) => {
    const probe = await loadPlayer({ mode: 'play', sessId: 'modeprobe1' });
    const modes = [...probe.module('/js/player/channel-updates.js').PLAYS_AM_MODES];
    assert.ok(modes.length > 0);
    assert.deepEqual(probe.errors, []);
    probe.close();

    for (const [index, mode] of modes.entries()) {
        await t.test(mode, async (t2) => {
            t2.mock.method(console, 'log', () => {});
            const { state, join, advance } = joinServer(t2);
            const sessId = `modeplay0${index}`;
            state.initSessionData(sessId);
            const page = await loadPlayer({ mode: 'play', sessId });
            join(page);
            advance(0);
            page.$('#initialize-audio a').trigger('click');
            advance(0);

            state.emitChannel(
                sessId,
                'left',
                channel({ amMode: mode, volume: 60, amType: 'sine', amDepth: 40, amFreq: 2 }),
            );
            advance(1000);

            const am1 = { type: 'sine', depth: 40, freq: 2 };
            const am2 = { type: 'none', depth: 10, freq: 0 };
            const [d1, d2] = appliedDepths(mode, am1, am2);
            for (const w1 of [-1, 1]) {
                const expected = channelLevel(mode, { volume: 0.6, envelope: 1, am: [w1 * d1, w1 * d2] });
                const actual = channelLevelFromGraph(page, 'left', { w1 });
                assert.ok(
                    Math.abs(actual - expected) <= 1e-6,
                    `${mode} at w1=${w1}: ${actual} against ${expected}`,
                );
            }
            assert.deepEqual(page.errors, []);
            page.close();
        });
    }
});
