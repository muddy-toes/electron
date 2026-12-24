'use strict';

// Relative messages end to end through the real server: a driver's Relative stop cuts
// off a stale rider and reaches the new ones, Pro Mode off keeps amMode, and the
// advertisement lists both modes the server plays.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { joinServer } = require('../helpers/page-server.js');
const { FakeSocket } = require('../helpers/fake-socket.js');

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

function connect(server, id) {
    const socket = new FakeSocket(id);
    server(socket);
    return socket;
}

test('riders [stale A, new B, new C] in a driven session: a Relative stop from the driver reaches B and C; A is cut off', (t) => {
    t.mock.method(console, 'log', () => {});
    const { state, server } = joinServer(t);
    const sessId = 'relaystop1';
    state.initSessionData(sessId);
    const driver = connect(server, 'relay-driver');
    driver.receive('registerDriver', { sessId, amModes: ['fixed', 'relative'] });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);

    const A = connect(server, 'stale-A');
    const B = connect(server, 'new-B');
    const C = connect(server, 'new-C');
    A.receive('registerRider', { sessId });
    B.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });
    C.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });

    let dropped = false;
    const originalDisconnect = A.disconnect.bind(A);
    A.disconnect = (close) => {
        dropped = close;
        originalDisconnect(close);
    };

    const start = channel({ volume: 60, freq: 700, amMode: 'relative', amDepth: -40 });
    const stop = { ...start, active: false };
    driver.receive('left', { ...start, sessId, driverToken: token });
    assert.deepEqual(B.sentNamed('left').at(-1).amMode, 'relative');
    assert.deepEqual(C.sentNamed('left').at(-1).amMode, 'relative');
    driver.receive('left', { ...stop, sessId, driverToken: token });

    const bStop = B.sentNamed('left').at(-1);
    const cStop = C.sentNamed('left').at(-1);
    assert.equal(bStop.active, false);
    assert.equal(cStop.active, false);
    assert.equal(bStop.amMode, 'relative');
    assert.equal(cStop.amMode, 'relative');
    assert.deepEqual(A.sentNamed('left'), []);
    assert.deepEqual(A.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
    assert.equal(dropped, true);
    assert.deepEqual(state.getRiderSockets(sessId), [B, C]);
});

test('with Pro Mode off, amMode survives forRiders, live and on catch-up', (t) => {
    t.mock.method(console, 'log', () => {});
    const promodeKeys = ['amType2', 'amDepth2', 'amFreq2', 'tOn', 'tOff', 'tAtt'];
    const { state, server } = joinServer(t, { config: { features: { promode: false }, promodeKeys } });
    const sessId = 'relpromod1';
    state.initSessionData(sessId);
    const driver = connect(server, 'promode-driver');
    driver.receive('registerDriver', { sessId, amModes: ['fixed', 'relative'] });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);
    const live = connect(server, 'promode-live');
    const late = connect(server, 'promode-late');
    live.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });
    late.receive('registerRider', { sessId, amModes: ['fixed', 'relative'] });

    driver.receive('left', {
        sessId,
        driverToken: token,
        ...channel({
            volume: 50,
            amType: 'sine',
            amDepth: -30,
            amFreq: 2,
            amType2: 'square',
            amDepth2: 40,
            amFreq2: 1,
            tOn: 1,
            amMode: 'relative',
        }),
    });
    const relayed = live.sentNamed('left').at(-1);
    assert.equal(relayed.amMode, 'relative');
    assert.equal(relayed.amDepth, -30);
    assert.equal(Object.hasOwn(relayed, 'amDepth2'), false);
    assert.equal(Object.hasOwn(relayed, 'amType2'), false);
    assert.equal(Object.hasOwn(relayed, 'tOn'), false);

    late.receive('requestLast', { sessId });
    const catchUp = late.sentNamed('left').at(-1);
    assert.ok(catchUp, 'the late rider got the stored row');
    assert.equal(catchUp.amMode, 'relative');
    assert.equal(catchUp.amDepth, -30);
    assert.equal(Object.hasOwn(catchUp, 'amDepth2'), false);
    assert.equal(Object.hasOwn(catchUp, 'amType2'), false);
    assert.equal(Object.hasOwn(catchUp, 'tOn'), false);
});

test('the advertisement lists both modes', (t) => {
    const { state, server } = joinServer(t);
    state.initSessionData('advertise1');
    const driver = connect(server, 'advertise-driver');
    driver.receive('registerDriver', { sessId: 'advertise1' });
    assert.deepEqual(driver.sentNamed('amModes'), [{
        instance: 'fixed',
        supported: ['fixed', 'relative'],
    }]);
});
