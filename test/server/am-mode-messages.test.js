'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    SERVER_PLAYS_AM_MODES,
    channelMessageAfter,
    cleanChannelMessage,
    refusalStop,
} = require('../../server/message-limits.js');
const { arbitraryJson, seededRandom } = require('../helpers/arbitrary.js');
const { FakeSocket } = require('../helpers/fake-socket.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');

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

test('cleanChannelMessage: each (mode, depth) pair maps to what every page plays', () => {
    const both = ['fixed', 'relative'];
    const cases = [
        [undefined, -20, 0],
        [undefined, 150, 100],
        ['fixed', -20, 0],
        ['fixed', 40, 40],
        ['relative', -20, -20],
        ['relative', -150, -100],
        ['relative', 150, 100],
        ['relative', '-30', -30],
    ];
    for (const [amMode, depth, expected] of cases) {
        const out = cleanChannelMessage({ sessId: 's', active: true, amMode, amDepth: depth, amDepth2: depth }, both);
        assert.deepEqual([out.amDepth, out.amDepth2, out.amMode], [expected, expected, amMode]);
    }
});

test('relative is accepted by default, and both modes are frozen', () => {
    assert.deepEqual(SERVER_PLAYS_AM_MODES, ['fixed', 'relative']);
    assert.ok(Object.isFrozen(SERVER_PLAYS_AM_MODES));
    const out = cleanChannelMessage({ sessId: 's', active: true, amMode: 'relative', amDepth: -60, amDepth2: -150 });
    assert.deepEqual([out.amMode, out.amDepth, out.amDepth2], ['relative', -60, -100]);
});

test('an unknown amMode is refused', () => {
    for (const amMode of [null, '', 'Fixed', '__proto__', 'constructor', 7, {}, ['relative']]) {
        assert.equal(cleanChannelMessage({ sessId: 's', active: true, amMode }, ['fixed', 'relative']), null);
    }
});

test('property: any JSON amMode; cleaning is idempotent', () => {
    const random = seededRandom(20261223);
    const accepted = ['fixed', 'relative'];
    for (let i = 0; i < 5000; i++) {
        const omit = i % 17 === 0;
        const value = i % 23 === 0 ? undefined : arbitraryJson(random);
        const msg = { sessId: 's', active: i % 2 === 0 };
        if (!omit) msg.amMode = value;
        if (i % 3 === 0) {
            msg.volume = arbitraryJson(random);
            msg.freq = arbitraryJson(random);
            msg.amDepth = arbitraryJson(random);
            msg.amDepth2 = arbitraryJson(random);
        }
        let out;
        assert.doesNotThrow(() => {
            out = cleanChannelMessage(msg, accepted);
        }, `case ${i}`);
        const allowed = omit || value === undefined || accepted.includes(value);
        if (out === null) {
            assert.equal(allowed, false, `case ${i}: ${JSON.stringify(value)}`);
        } else {
            assert.equal(allowed, true, `case ${i}: ${JSON.stringify(value)}`);
            assert.deepEqual(cleanChannelMessage(out, accepted), out, `case ${i} not idempotent`);
        }
    }
});

test('channelMessageAfter normalizes depths by the stored mode', () => {
    const relative = channelMessageAfter({ active: true, amMode: 'relative', amDepth: -60, amDepth2: -60 }, 0);
    assert.equal(relative.amDepth, -60);
    assert.equal(relative.amDepth2, -60);
    assert.equal(relative.amMode, 'relative');

    const fixed = channelMessageAfter({ active: true, amDepth: -60, amDepth2: 150 }, 0);
    assert.equal(fixed.amDepth, 0);
    assert.equal(fixed.amDepth2, 100);
    assert.equal(Object.hasOwn(fixed, 'amMode'), false);

    assert.deepEqual(channelMessageAfter({ active: true, amMode: 'bogus', amDepth: -60 }, 1000), { active: false });
});

test('a refused live message is replaced by a stop, stored and relayed, and the driver is told', (t) => {
    t.mock.method(console, 'log', () => {});
    const { state, server } = joinServer(t);
    const sessId = 'refused001';
    const driver = new FakeSocket('driver-1');
    server(driver);
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);

    const riders = ['rider-1', 'rider-2'].map((id) => {
        const rider = new FakeSocket(id);
        server(rider);
        rider.receive('registerRider', { sessId });
        return rider;
    });

    driver.receive('left', { sessId, driverToken: token, active: true, volume: 40 });
    const first = riders[0].sentNamed('left')[0];
    assert.deepEqual(first, { sessId, active: true, volume: 40 });

    driver.receive('left', { sessId, driverToken: token, active: true, amMode: 'Relative' });
    const stopped = { ...first, active: false };
    for (const rider of riders) {
        assert.deepEqual(rider.sentNamed('left').at(-1), stopped);
    }
    assert.deepEqual(state.getLastMessage(sessId, 'left').message, stopped);
    assert.deepEqual(driver.sentNamed('channelRefused'), [{ channel: 'left', reason: 'amMode' }]);

    // A refused stop still stops every rider
    driver.receive('left', { sessId, driverToken: token, active: true, volume: 75 });
    const playing = riders[0].sentNamed('left').at(-1);
    const before = riders.map((rider) => rider.sentNamed('left').length);
    driver.receive('left', { sessId, driverToken: token, active: false, amMode: 'x' });
    for (const [i, rider] of riders.entries()) {
        assert.equal(rider.sentNamed('left').length, before[i] + 1);
        assert.deepEqual(rider.sentNamed('left').at(-1), { ...playing, active: false });
    }
    assert.equal(state.getLastMessage(sessId, 'left').message.active, false);
    assert.deepEqual(driver.sentNamed('channelRefused'), [
        { channel: 'left', reason: 'amMode' },
        { channel: 'left', reason: 'amMode' },
    ]);
});

test('property: any JSON amMode a driver sends ends with every rider stopped', (t) => {
    t.mock.method(console, 'log', () => {});
    const { server } = joinServer(t);
    const sessId = 'anymode001';
    const driver = new FakeSocket('driver-any');
    server(driver);
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    const rider = new FakeSocket('rider-any');
    server(rider);
    rider.receive('registerRider', { sessId });

    const random = seededRandom(3);
    const modes = [{ toString: 1 }, { valueOf: 1, toString: 1 }, JSON.parse('{"toString":1}')];
    for (let i = 0; i < 500; i++) modes.push(arbitraryJson(random));
    for (const [i, amMode] of modes.entries()) {
        if (amMode === undefined || SERVER_PLAYS_AM_MODES.includes(amMode)) continue;
        t.mock.timers.tick(60);
        driver.receive('left', { sessId, driverToken: token, active: true, volume: 40 });
        assert.equal(rider.sentNamed('left').at(-1).active, true);
        const refused = driver.sentNamed('channelRefused').length;
        t.mock.timers.tick(60);
        assert.doesNotThrow(() => {
            driver.receive('left', { sessId, driverToken: token, active: true, volume: 60, amMode });
        }, `case ${i}`);
        assert.equal(rider.sentNamed('left').at(-1).active, false, `case ${i}: the rider is stopped`);
        assert.deepEqual(driver.sentNamed('channelRefused').at(-1), { channel: 'left', reason: 'amMode' });
        assert.equal(driver.sentNamed('channelRefused').length, refused + 1, `case ${i}: the driver is told`);
    }
});

test('a refused amMode that is not a string logs its type', (t) => {
    const log = t.mock.method(console, 'log', () => {});
    const { server } = joinServer(t);
    const sessId = 'typelog001';
    const driver = new FakeSocket('driver-type');
    server(driver);
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    driver.receive('left', { sessId, driverToken: token, active: true, amMode: { toString: 1 } });
    const call = log.mock.calls.find((c) =>
        c.arguments.includes(sessId) &&
        c.arguments.some((arg) => typeof arg === 'string' && arg.includes('unsupported amMode'))
    );
    assert.ok(call, 'the refusal is logged');
    assert.ok(call.arguments.includes('object'));
});

test('refusal logs are escaped, length-capped and rate-limited', (t) => {
    const log = t.mock.method(console, 'log', () => {});
    const { server } = joinServer(t);
    const refusalsFor = (sessId) =>
        log.mock.calls.filter((call) =>
            call.arguments.includes(sessId) &&
            call.arguments.some((arg) => typeof arg === 'string' && arg.includes('unsupported amMode'))
        );

    // F15: the socket's event allowance is 100 burst then 20 a second, so space them out
    const sessId = 'logging001';
    const driver = new FakeSocket('driver-log');
    server(driver);
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    const long = `${'a'.repeat(5000)}\n%s`;
    for (let i = 0; i < 250; i++) {
        t.mock.timers.tick(60);
        driver.receive('left', { sessId, driverToken: token, active: true, amMode: long });
    }
    const lines = refusalsFor(sessId);
    assert.equal(lines.length, 3, 'logged on the first refusal and every hundredth');
    for (const call of lines) {
        const value = call.arguments.find((arg) => typeof arg === 'string' && arg.startsWith('"'));
        assert.ok(value, 'the amMode value is logged as a JSON string');
        const raw = JSON.parse(value);
        assert.equal(raw.length, 40);
        assert.equal(raw, 'a'.repeat(40));
    }

    // Escaping: a first refusal on another socket with quotes, newlines and control chars
    const second = 'logging002';
    const other = new FakeSocket('driver-log-2');
    server(other);
    other.receive('registerDriver', { sessId: second });
    const [otherToken] = other.sentNamed('driverToken');
    const nasty = 'x"\n%s\r\u0000'.repeat(10);
    t.mock.timers.tick(60);
    other.receive('left', { sessId: second, driverToken: otherToken, active: true, amMode: nasty });
    const [escapedCall] = refusalsFor(second);
    assert.ok(escapedCall, 'the first refusal on a socket is logged');
    const escaped = escapedCall.arguments.find((arg) => typeof arg === 'string' && arg.startsWith('"'));
    assert.equal(escaped, JSON.stringify(nasty.slice(0, 40)));
    assert.ok(escaped.includes('\\"'));
    assert.ok(escaped.includes('\\n'));
    assert.ok(escaped.includes('\\r'));
    assert.ok(escaped.includes('\\u0000'));
});

test('refusalStop removes the fade keys and turns a message into a stop', () => {
    const last = { sessId: 's', active: true, volume: 40, stopAtTarget: 20, amFollowsRamp: true };
    assert.deepEqual(refusalStop(last), { sessId: 's', active: false, volume: 40 });
    assert.deepEqual(refusalStop(null), { active: false });
});

test('on a page, an unknown or unplayable amMode stops the channel rather than playing Fixed', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'refuseplay' });
    const { socket, clock, $ } = page;
    const audio = page.module('/js/player/audio.js');
    const updates = page.module('/js/player/channel-updates.js');
    assert.deepEqual([...updates.PLAYS_AM_MODES], ['fixed', 'relative']);
    assert.ok(Object.isFrozen(updates.PLAYS_AM_MODES));
    $('#initialize-audio a').trigger('click');
    clock.advance(0);

    socket.receive('left', channel({ volume: 40 }));
    clock.advance(100);
    assert.equal(Boolean(audio.leftOsc.started), true);
    const volume = () => Number($('#left-channel-column [name="volume"]').val());

    socket.receive('left', { ...channel({}), volume: 80, amMode: 'bogus' });
    clock.advance(100);
    assert.equal(Boolean(audio.leftOsc.started), false);
    assert.equal(volume(), 40, 'the refused message is not applied');

    socket.receive('left', channel({ volume: 45 }));
    clock.advance(100);
    assert.equal(Boolean(audio.leftOsc.started), true);
    socket.receive('left', { ...channel({}), volume: 75, amMode: 'Fixed' });
    clock.advance(100);
    assert.equal(Boolean(audio.leftOsc.started), false);
    assert.equal(volume(), 45, 'the unknown mode is not applied');

    socket.receive('left', channel({ volume: 50, amMode: 'fixed' }));
    clock.advance(100);
    assert.equal(Boolean(audio.leftOsc.started), true);

    assert.deepEqual(page.errors, []);
    page.close();
});
