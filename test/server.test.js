'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ElectronState = require('../electronState.js');
const socketHandler = require('../socketHandler.js');
const { FakeSocket } = require('./fake-socket.js');

// A server with its own database in a fresh temp directory, closed when the test ends.
function startServer(t, config = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-test-'));
    const state = new ElectronState({ dbPath: path.join(dir, 'state.sqlite3'), ...config });
    const connect = socketHandler(state);
    let sockets = 0;
    t.after(() => {
        state.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return {
        state,
        connect() {
            const socket = new FakeSocket(`socket-${++sockets}`);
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
        for (const event of ['registerRider', 'requestLast', 'trafficLight', 'emojiResponse', 'registerDriver', 'left', 'getRiderCount']) {
            assert.doesNotThrow(() => socket.receive(event, { sessId, color: 'G', emoji: '🙂' }), `${event} with ${sessId}`);
        }
    }
    assert.deepEqual(socket.sent, []);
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
    server.state.storeLastMessage = () => { throw new Error('disk full'); };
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
