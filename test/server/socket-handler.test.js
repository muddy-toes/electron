'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ElectronState = require('../../server/electron-state.js');
const socketHandler = require('../../server/socket-handler.js');
const { FakeSocket } = require('../helpers/fake-socket.js');

// A database path in a fresh temp directory, removed when the test ends.
function tempDbPath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'state.sqlite3');
}

// A server with its own database, closed when the test ends. Pass a dbPath to start
// it on the database of an earlier one, as after a restart.
function startServer(t, config = {}) {
    const state = new ElectronState({ dbPath: tempDbPath(t), ...config });
    const connect = socketHandler(state);
    let sockets = 0;
    t.after(() => {
        if (state.db.open) state.close();
    });
    return {
        state,
        connect(address, headers = {}) {
            const socket = new FakeSocket(`socket-${++sockets}`, address);
            Object.assign(socket.handshake.headers, headers);
            connect(socket);
            return socket;
        },
    };
}

// A driver socket that has registered sessId, and the token it was given.
function drive(server, sessId) {
    const driver = server.connect();
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token, 'the driver was given a token');
    return { driver, token };
}

test('a session ID that names a built-in property of an object reaches no handler', (t) => {
    const server = startServer(t);
    const socket = server.connect();
    for (const sessId of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
        for (
            const event of [
                'registerRider',
                'requestLast',
                'trafficLight',
                'emojiResponse',
                'registerDriver',
                'left',
                'getRiderCount',
            ]
        ) {
            assert.doesNotThrow(
                () => socket.receive(event, { sessId, color: 'G', emoji: '🙂' }),
                `${event} with ${sessId}`,
            );
        }
    }
    assert.deepEqual(socket.sent, []);
});

test('every accepted registerDriver is answered with amModes, then driverToken', (t) => {
    const server = startServer(t);
    const checkAdvertisement = (socket) => {
        const names = socket.sent.map(([name]) => name);
        const tokenAt = names.indexOf('driverToken');
        assert.ok(tokenAt > 0, 'a driverToken was sent');
        assert.equal(names[tokenAt - 1], 'amModes');
        assert.deepEqual(socket.sent[tokenAt - 1][1], { instance: 'fixed', supported: ['fixed', 'relative'] });
    };

    const driver = server.connect();
    driver.receive('registerDriver', { sessId: 'advertise1' });
    checkAdvertisement(driver);
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);

    const again = server.connect();
    again.receive('registerDriver', { sessId: 'advertise1', driverToken: token });
    checkAdvertisement(again);

    const rejected = server.connect();
    rejected.receive('registerDriver', { sessId: 'advertise1' });
    assert.deepEqual(rejected.sentNamed('amModes'), []);
    assert.deepEqual(rejected.sentNamed('driverRejected'), [{ reason: 'driven' }]);
});

test('the advertisement carries the instance mode from config', (t) => {
    const server = startServer(t, { amMode: 'relative' });
    const driver = server.connect();
    driver.receive('registerDriver', { sessId: 'advertise2' });
    assert.deepEqual(driver.sentNamed('amModes'), [{ instance: 'relative', supported: ['fixed', 'relative'] }]);
});

test('a driver is told why it was refused: a taken session, or one only the server drives', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    drive(server, 'taken00001');
    const second = server.connect();
    second.receive('registerDriver', { sessId: 'taken00001' });
    assert.deepEqual(second.sentNamed('driverRejected'), [{ reason: 'driven' }]);
    // An automated session is driven by the server alone
    const auto = server.connect();
    auto.receive('registerDriver', { sessId: 'AUTOabcdef' });
    assert.deepEqual(auto.sentNamed('driverRejected'), [{ reason: 'invalid' }]);
});

test('a rider of a driven session is approved and can set a traffic light', (t) => {
    const server = startServer(t);
    const { driver } = drive(server, 'abcdefghij');
    const rider = server.connect();
    rider.receive('registerRider', { sessId: 'abcdefghij' });
    rider.receive('trafficLight', { sessId: 'abcdefghij', color: 'G' });
    assert.deepEqual(rider.sentNamed('riderRejected'), []);
    assert.equal(driver.sentNamed('riderCount').at(-1).G, 1);
});

test('an error thrown while handling an event is logged, not passed to socket.io', (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'abcdefghij');
    server.state.storeLastMessage = () => {
        throw new Error('disk full');
    };
    t.mock.method(console, 'log', () => {});
    assert.doesNotThrow(() => driver.receive('left', { sessId: 'abcdefghij', driverToken: token, volume: 50 }));
    assert.ok(console.log.mock.calls.some((call) => String(call.arguments.at(-1)).includes('disk full')));
});

test('a socket that rides one session and drives another is let go as driver when it disconnects', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    drive(server, 'ridden0001');
    const socket = server.connect();
    socket.receive('registerRider', { sessId: 'ridden0001' });
    socket.receive('registerDriver', { sessId: 'driven0001' });
    assert.equal(server.state.getDriverSocket('driven0001'), socket);
    socket.disconnect();
    assert.equal(server.state.getDriverSocket('driven0001'), undefined);
});

// The rider sockets of sessId, joined after its driver.
function ride(server, sessId, count = 1) {
    return Array.from({ length: count }, () => {
        const rider = server.connect();
        rider.receive('registerRider', { sessId });
        return rider;
    });
}

test('a driver who reconnects within the grace keeps the session, even if another session ends meanwhile', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    const { driver, token } = drive(server, 'reloading1');
    drive(server, 'endingsoon').driver.disconnect();
    t.mock.timers.tick(4000);
    driver.disconnect();
    t.mock.timers.tick(1000);
    assert.equal(server.state.sessionActive('endingsoon'), false);

    const again = server.connect();
    again.receive('registerDriver', { sessId: 'reloading1', driverToken: token });
    assert.deepEqual(again.sentNamed('driverToken'), [token]);
});

test('a session whose last rider leaves while its driver may reconnect is kept for the driver', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    const { driver, token } = drive(server, 'reloading1');
    const [rider] = ride(server, 'reloading1');
    driver.disconnect();
    rider.disconnect();
    assert.equal(server.state.sessionActive('reloading1'), true);

    const again = server.connect();
    again.receive('registerDriver', { sessId: 'reloading1', driverToken: token });
    assert.deepEqual(again.sentNamed('driverToken'), [token]);
});

test('a driver gone past the grace: riders are told, and the session is open to a new driver', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    const { driver, token } = drive(server, 'abandoned1');
    const [rider] = ride(server, 'abandoned1');
    driver.disconnect();
    t.mock.timers.tick(5000);
    assert.equal(rider.sentNamed('driverLost').length, 1);

    const stranger = server.connect();
    stranger.receive('registerDriver', { sessId: 'abandoned1', driverToken: 'guess' });
    const [newToken] = stranger.sentNamed('driverToken');
    assert.ok(newToken && newToken !== token);
});

test('a driver gone past the grace with no riders ends the session', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    drive(server, 'abandoned1').driver.disconnect();
    t.mock.timers.tick(4999);
    assert.equal(server.state.sessionActive('abandoned1'), true);
    t.mock.timers.tick(1);
    assert.equal(server.state.sessionActive('abandoned1'), false);
});

test('a driver who drops twice in a row gets the full grace after the second drop', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    const { driver, token } = drive(server, 'flaky00001');
    driver.disconnect();
    t.mock.timers.tick(4000);
    const again = server.connect();
    again.receive('registerDriver', { sessId: 'flaky00001', driverToken: token });
    again.disconnect();
    t.mock.timers.tick(4000);
    assert.equal(server.state.sessionActive('flaky00001'), true);
    assert.ok(server.state.validateDriverToken('flaky00001', token));
});

test('after a restart, a returning driver keeps the session and the rest are ended or opened up', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const dbPath = tempDbPath(t);
    const before = startServer(t, { dbPath });
    const { token } = drive(before, 'returning1');
    drive(before, 'riddenonly');
    ride(before, 'riddenonly');
    drive(before, 'deserted01');
    before.state.close();

    const after = startServer(t, { dbPath });
    const driver = after.connect();
    driver.receive('registerDriver', { sessId: 'returning1', driverToken: token });
    assert.deepEqual(driver.sentNamed('driverToken'), [token]);
    const [rider] = ride(after, 'riddenonly');

    t.mock.timers.tick(59999);
    assert.equal(after.state.sessionActive('deserted01'), true);
    t.mock.timers.tick(1);
    assert.equal(after.state.sessionActive('deserted01'), false);
    assert.equal(after.state.sessionActive('returning1'), true);
    assert.equal(rider.sentNamed('driverLost').length, 1);
    assert.ok(!after.state.driverTokenExists('riddenonly'));
});

test('after a restart, an automated session ends at once and its riders are turned away', (t) => {
    // The automated driver's own timers never fire: the process it ran in is gone
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    t.mock.method(console, 'log', () => {});
    const dbPath = tempDbPath(t);
    const before = startServer(t, { dbPath });
    before.state.startAutomatedDriver('AUTO123456', { publicSession: true, proMode: false, driverComments: '' });
    ride(before, 'AUTO123456');
    before.state.close();

    const after = startServer(t, { dbPath });
    assert.equal(after.state.sessionActive('AUTO123456'), false);
    assert.deepEqual(after.state.getPublicSessions(), []);
    const rider = after.connect();
    rider.receive('registerRider', { sessId: 'AUTO123456' });
    assert.equal(rider.sentNamed('riderRejected').length, 1);
});

test('an automated session ended by a restart is not saved as a recording', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    t.mock.method(console, 'log', () => {});
    const dbPath = tempDbPath(t);
    const saved = path.join(path.dirname(dbPath), 'saved');
    const before = startServer(t, { dbPath, savedSessionsPath: saved });
    before.state.startAutomatedDriver('AUTO123456', { publicSession: true, proMode: false, driverComments: '' });
    before.state.storeLastMessage('AUTO123456', 'left', { active: true, volume: 40 });
    before.state.close();

    const after = startServer(t, { dbPath, savedSessionsPath: saved });
    assert.equal(after.state.sessionActive('AUTO123456'), false);
    assert.deepEqual(fs.existsSync(saved) ? fs.readdirSync(saved) : [], []);
});

test("a driver page resuming after a dropped connection is not sent the session's last settings", (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'resuming01');
    driver.receive('left', { sessId: 'resuming01', driverToken: token, active: true, volume: 50 });
    driver.disconnect();

    const resumed = server.connect();
    resumed.receive('registerDriver', { sessId: 'resuming01', driverToken: token, resume: true });
    assert.deepEqual(resumed.sentNamed('driverToken'), [token]);
    assert.deepEqual(resumed.sentNamed('left'), []);
    assert.equal(resumed.sentNamed('updateFlags').length, 1);

    // A reloaded page has no settings of its own, and gets the last ones
    resumed.disconnect();
    const reloaded = server.connect();
    reloaded.receive('registerDriver', { sessId: 'resuming01', driverToken: token });
    assert.equal(reloaded.sentNamed('left').length, 1);
});

test('a rider who joins during or after a ramp is sent the channel where the ramp has got to', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const server = startServer(t);
    const { driver, token } = drive(server, 'rampramp01');
    // A pause: fade from 70 to silence at 10 a second, and the frequency down at 5 a tick
    driver.receive('left', {
        sessId: 'rampramp01',
        driverToken: token,
        active: true,
        volume: 70,
        rampTarget: 0,
        rampRate: 10,
        freq: 500,
        freqRampRate: -5,
    });

    t.mock.timers.tick(3000);
    const [early] = ride(server, 'rampramp01');
    early.receive('requestLast', { sessId: 'rampramp01' });
    const [during] = early.sentNamed('left');
    assert.equal(during.volume, 40);
    assert.equal(during.rampRate, 10);
    assert.equal(during.freq, 350);

    t.mock.timers.tick(60000);
    const [late] = ride(server, 'rampramp01');
    late.receive('requestLast', { sessId: 'rampramp01' });
    const [after] = late.sentNamed('left');
    assert.equal(after.volume, 0);
    assert.equal(after.rampRate, 0);
    assert.equal(after.freq, 10);
    assert.equal(after.freqRampRate, 0);
});

test('when a script ends, a rider who reconnects is still sent the channels as the driver left them', (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'scripted01');
    driver.receive('setFilePlaying', {
        sessId: 'scripted01',
        driverToken: token,
        filePlaying: 'a script',
        fileDriver: 'someone',
    });
    driver.receive('left', { sessId: 'scripted01', driverToken: token, active: true, volume: 80 });
    driver.receive('left', { sessId: 'scripted01', driverToken: token, active: false, volume: 80 });
    driver.receive('setFilePlaying', { sessId: 'scripted01', driverToken: token, filePlaying: '', fileDriver: '' });

    const [rider] = ride(server, 'scripted01');
    rider.receive('requestLast', { sessId: 'scripted01' });
    assert.deepEqual(rider.sentNamed('left').map((m) => m.active), [false]);
});

test("when the driver clears the session's steps, a rider who joins is still sent the channels", (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'clearing01');
    driver.receive('left', { sessId: 'clearing01', driverToken: token, active: true, volume: 40 });
    driver.receive('clearSessionMessages', { sessId: 'clearing01', driverToken: token });

    const [rider] = ride(server, 'clearing01');
    rider.receive('requestLast', { sessId: 'clearing01' });
    assert.deepEqual(rider.sentNamed('left').map((m) => m.volume), [40]);
});

test('a channel update reaches riders with the fields the player reads, and no others', (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'channels01');
    const [rider] = ride(server, 'channels01');
    driver.receive('left', {
        sessId: 'channels01',
        driverToken: token,
        active: true,
        volume: 40,
        freq: '800',
        amType: 'sine',
        amDepth: null,
        fmType: '<script>',
        tOn: 'soon',
        extra: 'x'.repeat(1000),
    });
    assert.deepEqual(rider.sentNamed('left'), [{
        sessId: 'channels01',
        active: true,
        volume: 40,
        freq: 800,
        amType: 'sine',
        amDepth: null,
        fmType: 'none',
        tOn: null,
    }]);
});

test("a pain update reaches riders in the pain tool's ranges, or not at all", (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'painpain01');
    const [rider] = ride(server, 'painpain01');
    const pain = {
        sessId: 'painpain01',
        driverToken: token,
        frequency: 1600,
        shockDuration: 0.05,
        timeBetweenShocks: 0.3,
    };
    driver.receive('pain-left', { ...pain, volume: 5, numberOfShocks: 1e7 });
    driver.receive('pain-right', { ...pain, volume: 0.6, numberOfShocks: 2.4 });
    driver.receive('pain-right', { ...pain, volume: 'loud', numberOfShocks: 5 });
    assert.deepEqual(rider.sentNamed('pain-left'), [{
        sessId: 'painpain01',
        volume: 1,
        frequency: 1600,
        numberOfShocks: 100,
        shockDuration: 0.05,
        timeBetweenShocks: 0.3,
    }]);
    assert.deepEqual(rider.sentNamed('pain-right'), [{
        sessId: 'painpain01',
        volume: 0.6,
        frequency: 1600,
        numberOfShocks: 2,
        shockDuration: 0.05,
        timeBetweenShocks: 0.3,
    }]);
});

test('a bottle prompt lasts whole seconds from 1 to 60, or 5 when it makes no sense', (t) => {
    const server = startServer(t);
    const { driver, token } = drive(server, 'bottles001');
    const [rider] = ride(server, 'bottles001');
    for (const bottleDuration of [7, '8', 9999, 0, 'abc', null]) {
        driver.receive('triggerBottle', { sessId: 'bottles001', driverToken: token, bottleDuration });
    }
    assert.deepEqual(rider.sentNamed('bottle').map((b) => b.bottleDuration), [7, 8, 60, 5, 5, 5]);
});

test('a socket flooding the server is cut to its event rate, and recovers', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const { driver, token } = drive(server, 'flooding01');
    const [rider] = ride(server, 'flooding01');
    const bottle = { sessId: 'flooding01', driverToken: token, bottleDuration: 5 };
    for (let i = 0; i < 1000; i++) driver.receive('triggerBottle', bottle);
    const relayed = rider.sentNamed('bottle').length;
    assert.ok(relayed >= 90 && relayed <= 100, `relayed ${relayed}`);

    t.mock.timers.tick(1000);
    for (let i = 0; i < 1000; i++) driver.receive('triggerBottle', bottle);
    assert.equal(rider.sentNamed('bottle').length - relayed, 20);
});

test('a reconnecting driver whose queued events use up its allowance still gets its session back', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const { driver, token } = drive(server, 'backlog001');
    driver.disconnect();

    // socket.io sends what the page queued while offline before the page registers again
    const again = server.connect();
    const left = { sessId: 'backlog001', driverToken: token, active: true, volume: 50 };
    for (let i = 0; i < 200; i++) again.receive('left', left);
    again.receive('registerDriver', { sessId: 'backlog001', driverToken: token });
    assert.deepEqual(again.sentNamed('driverToken'), [token]);

    t.mock.timers.tick(10000);
    assert.ok(server.state.validateDriverToken('backlog001', token));
});

test('an address may start a few sessions an hour, not any number, however many sockets it opens', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const register = (sessId) => {
        const socket = server.connect();
        socket.receive('registerDriver', { sessId });
        return socket.sentNamed('driverToken').length === 1;
    };
    const started = Array.from({ length: 12 }, (_, i) => register(`session${String(i).padStart(3, '0')}`));
    assert.deepEqual(started, [...Array(10).fill(true), false, false]);
    assert.equal(server.state.sessionActive('session010'), false);

    // Told why, not that someone else drives it
    const refused = server.connect();
    refused.receive('registerDriver', { sessId: 'session099' });
    assert.deepEqual(refused.sentNamed('driverRejected'), [{ reason: 'sessionLimit' }]);

    t.mock.timers.tick(60 * 60 * 1000);
    assert.ok(register('session012'));
});

test('a driver whose session ended while it was away gets it back, however often, without using up the cap', (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    // A phone that sleeps with no riders: each time, the session ends before it is back
    for (let i = 0; i < 12; i++) {
        const socket = server.connect();
        socket.receive('registerDriver', { sessId: 'mysession1' });
        assert.equal(socket.sentNamed('driverToken').length, 1, `return ${i + 1}`);
        server.state.endSession('mysession1');
    }
    // It counted once: nine more new ones fit in the hour, the tenth does not
    const started = Array.from({ length: 10 }, (_, i) => {
        const socket = server.connect();
        socket.receive('registerDriver', { sessId: `fresh${String(i).padStart(5, '0')}` });
        return socket.sentNamed('driverToken').length === 1;
    });
    assert.deepEqual(started, [...Array(9).fill(true), false]);
});

test('over IPv6 an address is its /56, so one client cannot pass the cap by picking addresses', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const inOneBlock = Array.from(
        { length: 12 },
        (_, i) =>
            startFrom(server, `v6block${String(i).padStart(3, '0')}`, `2001:db8:0:${(i + 1).toString(16)}::${i + 1}`),
    );
    assert.equal(inOneBlock.filter(Boolean).length, 10);
    // The next /56, and an IPv4 address written as IPv6, are others
    assert.ok(startFrom(server, 'v6other001', '2001:db8:0:100::1'));
    assert.ok(startFrom(server, 'v4mapped01', '::ffff:192.0.2.7'));
});

// Registers sessId as a new session from a socket with this address and x-forwarded-for,
// and says whether it was started.
function startFrom(server, sessId, address, forwardedFor) {
    const socket = server.connect();
    socket.handshake.address = address;
    if (forwardedFor !== undefined) socket.handshake.headers['x-forwarded-for'] = forwardedFor;
    socket.receive('registerDriver', { sessId });
    return socket.sentNamed('driverToken').length === 1;
}

test("a client connecting directly from a public address: x-forwarded-for neither lifts the session cap nor fills someone else's", (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const spoofed = Array.from(
        { length: 12 },
        (_, i) => startFrom(server, `spoof${String(i).padStart(5, '0')}`, '198.51.100.66', `192.0.2.${i}`),
    );
    assert.equal(spoofed.filter(Boolean).length, 10);
    // A victim's own address is untouched by sessions started in its name
    for (let i = 0; i < 10; i++) {
        startFrom(server, `frame${String(i).padStart(5, '0')}`, '198.51.100.67', '198.51.100.99');
    }
    assert.ok(startFrom(server, 'victim0001', '198.51.100.99'));
});

test('behind a trusted proxy, sessions are counted by the address the proxy saw, not what the client wrote', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t, { security: { trustProxy: 1 } });
    // The proxy at 10.0.0.1 appends the client's address after whatever the client sent
    const started = Array.from(
        { length: 12 },
        (_, i) => startFrom(server, `proxied${String(i).padStart(3, '0')}`, '10.0.0.1', `192.0.2.${i}, 203.0.113.7`),
    );
    assert.equal(started.filter(Boolean).length, 10);
    assert.ok(startFrom(server, 'another001', '10.0.0.1', '203.0.113.8'));
});

test('a trusted proxy named by address counts sessions by the address it saw', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t, { security: { trustProxy: 'loopback' } });
    const started = Array.from(
        { length: 12 },
        (_, i) => startFrom(server, `named${String(i).padStart(5, '0')}`, '127.0.0.1', `192.0.2.${i}, 203.0.113.9`),
    );
    assert.equal(started.filter(Boolean).length, 10);
    // A connection from elsewhere is not the proxy, and what it writes is not read
    assert.ok(startFrom(server, 'direct0001', '198.51.100.4', '203.0.113.9'));
});

test('by default, a loopback proxy is trusted so each client it forwards for has its own cap', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    const distinct = Array.from(
        { length: 12 },
        (_, i) => startFrom(server, `direct${String(i).padStart(4, '0')}`, '127.0.0.1', `192.0.2.${i}`),
    );
    assert.ok(distinct.every(Boolean));
    const shared = Array.from(
        { length: 11 },
        (_, i) => startFrom(server, `shared${String(i).padStart(4, '0')}`, '127.0.0.1', '203.0.113.50'),
    );
    assert.equal(shared.filter(Boolean).length, 10);
});

test('by default, a private-network proxy counts sessions by the client it saw', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t);
    for (const [i, peer] of ['10.1.2.3', '172.17.0.2', '192.168.1.5', 'fd00::1'].entries()) {
        assert.ok(startFrom(server, `private${String(i).padStart(3, '0')}`, peer, `203.0.113.${i + 1}`), peer);
    }
    const shared = Array.from(
        { length: 11 },
        (_, i) => startFrom(server, `samepeer${String(i).padStart(2, '0')}`, '172.17.0.2', '203.0.113.60'),
    );
    assert.equal(shared.filter(Boolean).length, 10);
});

test('security.trustProxy false ignores x-forwarded-for from a loopback proxy', (t) => {
    t.mock.method(console, 'log', () => {});
    const server = startServer(t, { security: { trustProxy: false } });
    const started = Array.from(
        { length: 12 },
        (_, i) => startFrom(server, `untrust${String(i).padStart(3, '0')}`, '127.0.0.1', `192.0.2.${i}`),
    );
    assert.equal(started.filter(Boolean).length, 10);
});

test('the untrusted proxy warning is logged once, and not for a trusted proxy', (t) => {
    const log = t.mock.method(console, 'log', () => {});
    const warnings = () =>
        log.mock.calls.filter((call) => String(call.arguments[0]).includes('A connection came through a proxy'));
    const proxied = (server, address) => server.connect(address, { 'x-forwarded-for': '203.0.113.7' });

    const server = startServer(t);
    proxied(server, '127.0.0.1');
    assert.equal(warnings().length, 0);
    proxied(server, '198.51.100.4');
    assert.equal(warnings().length, 1);
    proxied(server, '198.51.100.4');
    assert.equal(warnings().length, 1);

    const untrusting = startServer(t, { security: { trustProxy: false } });
    proxied(untrusting, '127.0.0.1');
    assert.equal(warnings().length, 2);
});

test('a driver cut off by a Relative catch-up row gets no flags, and riders get no driver returned or gained', (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const server = startServer(t);
    const sessId = 'carrycut01';
    const owner = server.connect();
    owner.receive('registerDriver', { sessId, amModes: ['fixed', 'relative'] });
    const [token] = owner.sentNamed('driverToken');
    assert.ok(token);
    const rider = server.connect();
    rider.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });
    owner.receive('left', { sessId, driverToken: token, active: true, volume: 40, amMode: 'relative' });

    const stale = server.connect();
    stale.receive('registerDriver', { sessId, driverToken: token });
    assert.deepEqual(stale.sentNamed('left'), []);
    assert.deepEqual(stale.sentNamed('driverRejected'), [{ reason: 'outdated' }]);
    assert.deepEqual(stale.sentNamed('updateFlags'), []);
    assert.deepEqual(rider.sentNamed('driverReturned'), []);
    assert.deepEqual(rider.sentNamed('driverGained'), []);

    const gainedSess = 'carrygain1';
    server.state.initSessionData(gainedSess);
    server.state.storeLastMessage(gainedSess, 'left', { active: true, volume: 60, amMode: 'relative' });
    const gainedRider = server.connect();
    gainedRider.receive('registerRider', { sessId: gainedSess, amModes: ['fixed', 'relative'] });
    const fresh = server.connect();
    fresh.receive('registerDriver', { sessId: gainedSess });
    assert.deepEqual(fresh.sentNamed('left'), []);
    assert.deepEqual(fresh.sentNamed('driverRejected'), [{ reason: 'outdated' }]);
    const rejectedAt = fresh.sent.findIndex(([event]) => event === 'driverRejected');
    assert.deepEqual(
        fresh.sent.slice(rejectedAt + 1).filter(([event]) => event === 'updateFlags'),
        [],
        'nothing follows the cutoff for the socket',
    );
    assert.deepEqual(gainedRider.sentNamed('driverGained'), []);
});

test('with Pro Mode off, riders get no Pro Mode fields, live or on joining', (t) => {
    const server = startServer(t, {
        features: { promode: false },
        promodeKeys: ['amType2', 'amDepth2', 'amFreq2', 'tOn', 'tOff', 'tAtt'],
    });
    const { driver, token } = drive(server, 'promode001');
    const [live] = ride(server, 'promode001');
    driver.receive('left', {
        sessId: 'promode001',
        driverToken: token,
        active: true,
        volume: 40,
        tOn: 1,
        tOff: 1,
        amType2: 'sine',
    });
    const [late] = ride(server, 'promode001');
    late.receive('requestLast', { sessId: 'promode001' });
    for (const msg of [...live.sentNamed('left'), ...late.sentNamed('left')]) {
        assert.equal(msg.volume, 40);
        assert.equal(msg.tOn, undefined);
        assert.equal(msg.amType2, undefined);
    }
    assert.equal(live.sentNamed('left').length, 1);
    assert.equal(late.sentNamed('left').length, 1);
});
