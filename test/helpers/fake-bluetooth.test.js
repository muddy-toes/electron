'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FakeBluetooth, settle } = require('./fake-bluetooth.js');

const SERVICE = 'service-uuid';
const CHAR = 'char-uuid';

async function connectedFake(options) {
    const bt = new FakeBluetooth(options);
    const device = await bt.requestDevice({});
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE);
    const characteristic = await service.getCharacteristic(CHAR);
    return { bt, device, server, service, characteristic };
}

test('requestDevice returns the same device object every call', async () => {
    const bt = new FakeBluetooth();
    const first = await bt.requestDevice({ filters: [] });
    const second = await bt.requestDevice({ filters: [] });
    assert.equal(first, second);
    assert.equal(bt.requests.length, 2);
});

test('listeners accumulate on the device; the same function is added once', async () => {
    const bt = new FakeBluetooth();
    const device = await bt.requestDevice({});
    let calls = 0;
    const listener = () => calls++;
    device.addEventListener('gattserverdisconnected', listener);
    device.addEventListener('gattserverdisconnected', listener);
    device.addEventListener('gattserverdisconnected', () => calls++);
    assert.equal(device.listenerCount('gattserverdisconnected'), 2);
    await device.gatt.connect();
    bt.drop();
    assert.equal(calls, 2);
});

test('sync events fire within the call', async () => {
    const { bt, device } = await connectedFake({ events: 'sync' });
    let fired = 0;
    device.addEventListener('gattserverdisconnected', () => fired++);
    bt.drop();
    assert.equal(fired, 1);
});

test('async events fire on a later task, not within the call', async () => {
    const { bt, device } = await connectedFake({ events: 'async' });
    let fired = 0;
    device.addEventListener('gattserverdisconnected', () => fired++);
    bt.drop();
    assert.equal(fired, 0);
    await Promise.resolve();
    assert.equal(fired, 0);
    await settle();
    assert.equal(fired, 1);
});

for (const events of ['sync', 'async']) {
    test(`connected is false before the drop event fires (${events})`, async () => {
        const { bt, device } = await connectedFake({ events });
        let seen = null;
        device.addEventListener('gattserverdisconnected', () => {
            seen = device.gatt.connected;
        });
        assert.equal(device.gatt.connected, true);
        bt.drop();
        assert.equal(device.gatt.connected, false);
        await settle();
        assert.equal(seen, false);
    });

    test(`gatt.disconnect() on a connected device sets connected false and fires the event (${events})`, async () => {
        const { bt, device } = await connectedFake({ events });
        let fired = 0;
        device.addEventListener('gattserverdisconnected', () => fired++);
        device.gatt.disconnect();
        assert.equal(device.gatt.connected, false);
        await settle();
        assert.equal(fired, 1);
        assert.equal(bt.disconnectCalls, 1);
    });

    test(`gatt.disconnect() while connect pends rejects it with AbortError and fires no event (${events})`, async () => {
        const bt = new FakeBluetooth({ events });
        const device = await bt.requestDevice({});
        let fired = 0;
        device.addEventListener('gattserverdisconnected', () => fired++);
        const held = bt.hold('connect');
        const pending = device.gatt.connect();
        await held.called;
        device.gatt.disconnect();
        await assert.rejects(pending, { name: 'AbortError' });
        await settle();
        assert.equal(fired, 0);
        assert.equal(device.gatt.connected, false);
        held.resolve();
        assert.equal(device.gatt.connected, false, 'an aborted connect never connects');
    });
}

test('a lateAbort hold delivers its AbortError only when asked', async () => {
    const bt = new FakeBluetooth();
    const device = await bt.requestDevice({});
    const held = bt.hold('connect', { lateAbort: true });
    let outcome = null;
    device.gatt.connect().then(() => {
        outcome = 'resolved';
    }, e => {
        outcome = e.name;
    });
    await held.called;
    device.gatt.disconnect();
    await settle();
    assert.equal(outcome, null);
    // A new connect meanwhile is its own call
    await device.gatt.connect();
    assert.equal(device.gatt.connected, true);
    held.deliverAbort();
    await settle();
    assert.equal(outcome, 'AbortError');
    assert.equal(device.gatt.connected, true);
});

test('GATT objects from before a drop reject afterwards, even once the link is back', async () => {
    const { bt, server, service, characteristic } = await connectedFake();
    await characteristic.writeValue(new Uint8Array([1]));
    bt.drop();
    await assert.rejects(characteristic.writeValue(new Uint8Array([2])), { name: 'NetworkError' });
    await assert.rejects(server.getPrimaryService(SERVICE), { name: 'NetworkError' });
    bt.restore();
    await assert.rejects(characteristic.writeValueWithoutResponse(new Uint8Array([3])), { name: 'NetworkError' });
    await assert.rejects(service.getCharacteristic(CHAR), { name: 'NetworkError' });
    const freshService = await server.getPrimaryService(SERVICE);
    const fresh = await freshService.getCharacteristic(CHAR);
    assert.equal(bt.isFresh(fresh), true);
    assert.equal(bt.isFresh(characteristic), false);
    await fresh.writeValue(new Uint8Array([4]));
    assert.deepEqual(bt.writes.map(write => write.bytes), [[1], [4]]);
});

test('objects from before our own gatt.disconnect() reject too', async () => {
    const { device, characteristic } = await connectedFake();
    device.gatt.disconnect();
    await device.gatt.connect();
    await assert.rejects(characteristic.writeValue(new Uint8Array([1])), { name: 'NetworkError' });
});

test('any step can be held, then resolved or rejected', async () => {
    const bt = new FakeBluetooth();
    const device = await bt.requestDevice({});
    const connect = bt.hold('connect');
    const service = bt.hold('getPrimaryService');
    const characteristic = bt.hold('getCharacteristic');
    const write = bt.hold('writeValue');

    const pendingServer = device.gatt.connect();
    await connect.called;
    assert.equal(device.gatt.connected, false);
    connect.resolve();
    const server = await pendingServer;
    assert.equal(device.gatt.connected, true);

    const pendingService = server.getPrimaryService(SERVICE);
    assert.deepEqual((await service.called).args, [SERVICE]);
    service.resolve();
    const svc = await pendingService;

    const pendingChar = svc.getCharacteristic(CHAR);
    await characteristic.called;
    characteristic.resolve();
    const chr = await pendingChar;

    const pendingWrite = chr.writeValue(new Uint8Array([9]));
    await write.called;
    write.reject(new Error('boom'));
    await assert.rejects(pendingWrite, { message: 'boom' });
    assert.equal(bt.writes.length, 0);
});

test('a held step resolves with what it would have returned when called, even after a drop', async () => {
    const { bt, characteristic } = await connectedFake();
    const write = bt.hold('writeValue');
    const pending = characteristic.writeValue(new Uint8Array([5]));
    await write.called;
    bt.drop();
    write.resolve();
    await pending;
    assert.deepEqual(bt.writes.map(entry => entry.bytes), [[5]]);
});

test('fail rejects the next call with the error given', async () => {
    const { bt, characteristic } = await connectedFake();
    bt.fail('writeValueWithoutResponse', new Error('nope'));
    await assert.rejects(characteristic.writeValueWithoutResponse(new Uint8Array([1])), { message: 'nope' });
    await characteristic.writeValueWithoutResponse(new Uint8Array([2]));
    assert.equal(bt.packets().length, 1);
});

test('a missing service rejects with NotFoundError', async () => {
    const bt = new FakeBluetooth();
    bt.missing.add(SERVICE);
    const device = await bt.requestDevice({});
    const server = await device.gatt.connect();
    await assert.rejects(server.getPrimaryService(SERVICE), { name: 'NotFoundError' });
});

for (const events of ['sync', 'async']) {
    test(`dropSilently fires no event, and fireDisconnected delivers one later (${events})`, async () => {
        const { bt, device, characteristic } = await connectedFake({ events });
        let fired = 0;
        device.addEventListener('gattserverdisconnected', () => fired++);
        bt.dropSilently();
        await settle();
        assert.equal(fired, 0);
        assert.equal(device.gatt.connected, false);
        await assert.rejects(characteristic.writeValueWithoutResponse(new Uint8Array([1])), { name: 'NetworkError' });
        bt.fireDisconnected();
        await settle();
        assert.equal(fired, 1);
    });
}

test('records writes and gatt.disconnect() calls', async () => {
    const { bt, device, characteristic } = await connectedFake();
    await characteristic.writeValue(new Uint8Array([1, 2]));
    await characteristic.writeValueWithoutResponse(new Uint8Array([3]));
    device.gatt.disconnect();
    device.gatt.disconnect();
    assert.equal(bt.disconnectCalls, 2);
    assert.deepEqual(bt.writes.map(write => [write.method, write.bytes]), [
        ['writeValue', [1, 2]],
        ['writeValueWithoutResponse', [3]],
    ]);
    assert.equal(bt.packets().length, 1);
});
