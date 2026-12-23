'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const AutomatedDriver = require('../../server/automated-driver.js');
const automatedDriverConfig = require('../../server/automated-driver-config.js');
const { FakeSocket } = require('../helpers/fake-socket.js');
const { joinServer } = require('../helpers/page-server.js');
const { arbitraryJson, seededRandom } = require('../helpers/arbitrary.js');

function setup(t) {
    t.mock.method(console, 'log', () => {});
    const { state, server } = joinServer(t);
    let sockets = 0;
    const connect = (id = `socket-${++sockets}`) => {
        const socket = new FakeSocket(id);
        server(socket);
        return socket;
    };
    return { state, server, connect };
}

test('a disconnect during the relay loop does not make the next rider miss the message', (t) => {
    const { state, connect } = setup(t);
    const sessId = 'relaydisc1';
    state.initSessionData(sessId);
    const [A, B, C] = ['A', 'B', 'C'].map((id) => connect(id));
    for (const rider of [A, B, C]) rider.receive('registerRider', { sessId });

    let disconnected = false;
    const originalEmit = A.emit.bind(A);
    A.emit = (event, data) => {
        originalEmit(event, data);
        if (event === 'left' && !disconnected) {
            disconnected = true;
            A.disconnect(true);
        }
    };

    const message = { active: true, volume: 40 };
    state.emitChannel(sessId, 'left', message);

    assert.equal(disconnected, true);
    assert.deepEqual(A.sentNamed('left'), [message]);
    for (const rider of [B, C]) assert.deepEqual(rider.sentNamed('left'), [message]);
    assert.deepEqual(state.getRiderSockets(sessId), [B, C]);
});

test('riders [stale A, new B, new C]: a Relative stop reaches B and C, A is rejected and disconnected', (t) => {
    const { state, connect } = setup(t);
    const sessId = 'relaystop1';
    state.initSessionData(sessId);
    const A = connect('stale-A');
    const B = connect('new-B');
    const C = connect('new-C');
    A.receive('registerRider', { sessId });
    B.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });
    C.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });

    let dropped = false;
    const originalDisconnect = A.disconnect.bind(A);
    A.disconnect = (close) => {
        dropped = close;
        originalDisconnect(close);
    };

    const stop = { active: false, amMode: 'relative', volume: 60 };
    state.emitChannel(sessId, 'left', stop);

    assert.deepEqual(A.sentNamed('left'), []);
    assert.deepEqual(A.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
    assert.equal(dropped, true);
    assert.deepEqual(B.sentNamed('left'), [stop]);
    assert.deepEqual(C.sentNamed('left'), [stop]);
    assert.deepEqual(state.getRiderSockets(sessId), [B, C]);
});

test('catch-up: a stale rider is rejected; a stale driver gets driverRejected outdated; neither gets the row', (t) => {
    const { state, connect } = setup(t);
    const sessId = 'catchup001';
    const owner = connect('owner');
    owner.receive('registerDriver', { sessId });
    const [token] = owner.sentNamed('driverToken');
    assert.ok(token);
    state.storeLastMessage(sessId, 'left', { sessId, active: true, amMode: 'relative', volume: 60 });

    const staleRider = connect('stale-rider');
    staleRider.receive('registerRider', { sessId });
    let riderDropped = false;
    const dropRider = staleRider.disconnect.bind(staleRider);
    staleRider.disconnect = (close) => {
        riderDropped = close;
        dropRider(close);
    };
    staleRider.receive('requestLast', { sessId });
    assert.deepEqual(staleRider.sentNamed('left'), []);
    assert.deepEqual(staleRider.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
    assert.equal(riderDropped, true);

    const staleDriver = connect('stale-driver');
    let driverDropped = false;
    const dropDriver = staleDriver.disconnect.bind(staleDriver);
    staleDriver.disconnect = (close) => {
        driverDropped = close;
        dropDriver(close);
    };
    staleDriver.receive('registerDriver', { sessId, driverToken: token });
    assert.deepEqual(staleDriver.sentNamed('left'), []);
    assert.deepEqual(staleDriver.sentNamed('driverRejected'), [{ reason: 'outdated' }]);
    assert.equal(driverDropped, true);
});

test('a new driver page reconnecting with its token gets the Relative row; an undeclared token holder is rejected', (t) => {
    const { state, connect } = setup(t);
    const sessId = 'reconnect1';
    const first = connect('first-driver');
    first.receive('registerDriver', { sessId, amModes: ['fixed', 'relative'] });
    const [token] = first.sentNamed('driverToken');
    assert.ok(token);
    state.storeLastMessage(sessId, 'left', {
        sessId,
        active: true,
        amMode: 'relative',
        volume: 60,
        amDepth: -30,
    });

    const newDriver = connect('new-driver');
    newDriver.receive('registerDriver', { sessId, driverToken: token, amModes: ['fixed', 'relative'] });
    const [left] = newDriver.sentNamed('left');
    assert.ok(left, 'the reconnecting page is sent the stored row');
    assert.equal(left.amMode, 'relative');
    assert.equal(left.active, true);
    assert.equal(left.volume, 60);
    assert.deepEqual(newDriver.sentNamed('driverRejected'), []);

    const undeclared = connect('undeclared-driver');
    undeclared.receive('registerDriver', { sessId, driverToken: token });
    assert.deepEqual(undeclared.sentNamed('left'), []);
    assert.deepEqual(undeclared.sentNamed('driverRejected'), [{ reason: 'outdated' }]);
});

test('property: arbitrary declarations', (t) => {
    const { state } = setup(t);
    const random = seededRandom(20261223);
    const socket = {};
    for (let i = 0; i < 3000; i++) {
        const declaration = arbitraryJson(random);
        assert.doesNotThrow(() => {
            state.declareModes(socket, declaration);
        }, `case ${i}`);
        const known = Array.isArray(declaration) && declaration.length <= 8 &&
            Array.from({ length: declaration.length }, (_, j) => declaration[j]).every((mode) =>
                mode === 'fixed' || mode === 'relative'
            );
        const allowsRelative = known &&
            Array.from({ length: declaration.length }, (_, j) => declaration[j]).includes('relative');
        assert.deepEqual(
            [...state.declaredModes(socket)].sort(),
            allowsRelative ? ['fixed', 'relative'] : ['fixed'],
            `case ${i}: ${JSON.stringify(declaration)}`,
        );
    }
});

test('declarations take at most eight known modes, and always include fixed', (t) => {
    const { state } = setup(t);
    const socket = {};
    assert.deepEqual([...state.declaredModes(socket)].sort(), ['fixed']);

    const eight = ['relative', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed', 'fixed'];
    state.declareModes(socket, eight);
    assert.deepEqual([...state.declaredModes(socket)].sort(), ['fixed', 'relative']);

    state.declareModes(socket, [...eight, 'fixed']);
    assert.deepEqual([...state.declaredModes(socket)].sort(), ['fixed']);

    state.declareModes(socket, ['relative', 'bogus']);
    assert.deepEqual([...state.declaredModes(socket)].sort(), ['fixed']);

    state.declareModes(socket, ['relative']);
    assert.deepEqual([...state.declaredModes(socket)].sort(), ['fixed', 'relative']);
});

test('a Fixed message is never held back', (t) => {
    const { state, connect } = setup(t);
    const sessId = 'fixedkeep1';
    const driver = connect('fixed-driver');
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);

    const staleRider = connect('stale-fixed');
    // An invalid declaration falls back to Fixed only, not to rejecting Fixed
    staleRider.receive('registerRider', { sessId, amModes: Array(9).fill('relative') });
    assert.deepEqual([...state.declaredModes(staleRider)], ['fixed']);

    const leftUpdate = { sessId, driverToken: token, active: true, volume: 40 };
    const leftStop = { sessId, driverToken: token, active: false, volume: 40 };
    const rightUpdate = { sessId, driverToken: token, active: true, volume: 30 };
    driver.receive('left', leftUpdate);
    driver.receive('left', leftStop);
    driver.receive('right', rightUpdate);

    assert.deepEqual(staleRider.sentNamed('left').map((m) => [m.active, m.volume]), [
        [true, 40],
        [false, 40],
    ]);
    assert.deepEqual(staleRider.sentNamed('right').map((m) => [m.active, m.volume]), [[true, 30]]);

    // Automated updates have no amMode, so they are Fixed and reach the stale page too
    const automated = new AutomatedDriver(sessId, {
        ...automatedDriverConfig,
        startVolume: 40,
        initialFrequency: 500,
        painIntensity: 5,
        minFMDepth: 10,
        maxFMDepth: 50,
        minAMDepth: 10,
        maxAMDepth: 50,
        minAMDepth2: 10,
        maxAMDepth2: 50,
        minFrequency: 200,
        maxFrequency: 800,
    });
    const leftBefore = staleRider.sentNamed('left').length;
    automated.emitToRiders(automated.leftChannel, 'left', state);
    automated.emitEndOfSession(automated.rightChannel, 'right', state);

    assert.equal(staleRider.sentNamed('left').length, leftBefore + 1);
    assert.ok(staleRider.sentNamed('right').length >= 2);
    assert.deepEqual(staleRider.sentNamed('riderRejected'), []);
});
