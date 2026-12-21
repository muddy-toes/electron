// A fake of the parts of Web Bluetooth the Coyote uses, following Chrome:
// - requestDevice returns the same device object on every call; listeners accumulate on it.
// - gatt.disconnect() while a gatt.connect() is pending rejects that connect with an
//   AbortError and fires no event. On a connected device it sets connected false and fires
//   gattserverdisconnected.
// - A drop sets connected false before the event fires, and every service and
//   characteristic fetched before it rejects from then on, even once the link is back.
// Events are delivered within the call ('sync') or on a later task ('async').
// Any operation can be held, to pend until the test resolves or rejects it.

'use strict';

// Taken before any test could mock timers
const later = setImmediate;

const OPERATIONS = [
    'requestDevice',
    'connect',
    'getPrimaryService',
    'getCharacteristic',
    'writeValue',
    'writeValueWithoutResponse',
];

function networkError() {
    return new DOMException('GATT Server is disconnected. Cannot perform GATT operations.', 'NetworkError');
}

function abortError() {
    return new DOMException('Connection attempt was aborted.', 'AbortError');
}

// One held call of an operation. `called` resolves with { args, target } once the code
// under test makes the call; until then resolve()/reject() wait for it.
class Step {
    constructor(fake, op, { lateAbort = false } = {}) {
        this.fake = fake;
        this.op = op;
        this.lateAbort = lateAbort;
        this.isCalled = false;
        this.settled = false;
        this.aborted = false;
        this.call = null;
        this.called = new Promise(resolve => {
            this.markCalled = resolve;
        });
        this.promise = new Promise((resolve, reject) => {
            this.settle = { resolve, reject };
        });
    }

    attach(args, target, natural) {
        this.isCalled = true;
        this.call = { args, target };
        this.natural = natural;
        this.markCalled(this.call);
        return this.promise;
    }

    // Resolves with the value given, or what the operation would have returned at the
    // time it was called (a connect sets the link up)
    resolve(...value) {
        if (this.settled || this.aborted) return;
        this.settled = true;
        this.fake.forget(this);
        this.settle.resolve(value.length ? value[0] : this.natural());
    }

    reject(error = networkError()) {
        if (this.settled) return;
        this.settled = true;
        this.fake.forget(this);
        this.settle.reject(error);
    }

    // A connect that gatt.disconnect() has aborted, for a lateAbort hold: deliver the
    // AbortError now
    deliverAbort() {
        if (!this.aborted || this.settled) return;
        this.settled = true;
        this.settle.reject(abortError());
    }
}

class FakeCharacteristic {
    constructor(fake, service, uuid, gen) {
        this.fake = fake;
        this.service = service;
        this.uuid = uuid;
        this.gen = gen;
    }

    writeValue(bytes) {
        return this.fake.write(this, 'writeValue', bytes);
    }

    writeValueWithoutResponse(bytes) {
        return this.fake.write(this, 'writeValueWithoutResponse', bytes);
    }
}

class FakeService {
    constructor(fake, uuid, gen) {
        this.fake = fake;
        this.uuid = uuid;
        this.gen = gen;
    }

    getCharacteristic(uuid) {
        const fake = this.fake;
        const gen = fake.gen;
        return fake.operate('getCharacteristic', [uuid], this, () => {
            return new FakeCharacteristic(fake, this, uuid, gen);
        }, () => {
            if (!fake.connected || this.gen !== fake.gen) throw networkError();
            if (fake.missing.has(uuid)) {
                throw new DOMException(
                    'No Characteristics matching UUID ' + uuid + ' found in Service.',
                    'NotFoundError',
                );
            }
        });
    }
}

class FakeGatt {
    constructor(fake, device) {
        this.fake = fake;
        this.device = device;
    }

    get connected() {
        return this.fake.connected;
    }

    connect() {
        const fake = this.fake;
        const step = fake.takeHold('connect');
        const natural = () => {
            fake.connected = true;
            return this;
        };
        if (step) {
            fake.pendingConnects.add(step);
            return step.attach([], this, natural);
        }
        return Promise.resolve(natural());
    }

    disconnect() {
        const fake = this.fake;
        fake.disconnectCalls++;

        for (const step of fake.pendingConnects) {
            step.aborted = true;
            if (!step.lateAbort) step.deliverAbort();
        }
        fake.pendingConnects.clear();

        if (fake.connected) {
            fake.connected = false;
            fake.gen++;
            fake.fireDisconnected();
        }
    }

    getPrimaryService(uuid) {
        const fake = this.fake;
        const gen = fake.gen;
        return fake.operate('getPrimaryService', [uuid], this, () => {
            return new FakeService(fake, uuid, gen);
        }, () => {
            if (!fake.connected) throw networkError();
            if (fake.missing.has(uuid)) {
                throw new DOMException('No Services matching UUID ' + uuid + ' found in Device.', 'NotFoundError');
            }
        });
    }
}

class FakeDevice {
    constructor(fake, { name = '47L121000', id = 'fake-device-1' } = {}) {
        this.fake = fake;
        this.name = name;
        this.id = id;
        this.listeners = [];
        this.gatt = new FakeGatt(fake, this);
    }

    addEventListener(type, listener) {
        if (this.listeners.some(entry => entry.type === type && entry.listener === listener)) return;
        this.listeners.push({ type, listener });
    }

    removeEventListener(type, listener) {
        this.listeners = this.listeners.filter(entry => !(entry.type === type && entry.listener === listener));
    }

    dispatchEvent(event) {
        for (const entry of this.listeners.slice()) {
            if (entry.type === event.type) entry.listener.call(this, event);
        }
        return true;
    }

    listenerCount(type) {
        return this.listeners.filter(entry => entry.type === type).length;
    }
}

class FakeBluetooth {
    constructor({ events = 'sync', name } = {}) {
        if (events !== 'sync' && events !== 'async') throw new Error('events must be sync or async');
        this.events = events;
        this.connected = false;
        // Bumped on every link loss: objects from an older gen are dead
        this.gen = 1;
        this.missing = new Set();
        this.holds = new Map(OPERATIONS.map(op => [op, []]));
        this.pendingConnects = new Set();
        this.disconnectCalls = 0;
        this.eventsFired = 0;
        this.writes = [];
        this.requests = [];
        this.device = new FakeDevice(this, name ? { name } : {});
    }

    requestDevice(options) {
        this.requests.push(options);
        const step = this.takeHold('requestDevice');
        if (step) return step.attach([options], this, () => this.device);
        return Promise.resolve(this.device);
    }

    // The next call of op pends until the returned Step is resolved or rejected
    hold(op, options) {
        if (!this.holds.has(op)) throw new Error('Unknown operation ' + op);
        const step = new Step(this, op, options);
        this.holds.get(op).push(step);
        return step;
    }

    // The next call of op rejects with error
    fail(op, error) {
        const step = this.hold(op);
        step.called.then(() => step.reject(error));
        return step;
    }

    takeHold(op) {
        return this.holds.get(op).shift() || null;
    }

    forget(step) {
        this.pendingConnects.delete(step);
    }

    // A GATT operation: held, or checked now and answered
    operate(op, args, target, natural, check) {
        const step = this.takeHold(op);
        if (step) return step.attach(args, target, natural);
        try {
            check();
        } catch (e) {
            return Promise.reject(e);
        }
        return Promise.resolve(natural());
    }

    write(characteristic, method, bytes) {
        return this.operate(method, [bytes], characteristic, () => {
            this.writes.push({
                uuid: characteristic.uuid,
                method,
                bytes: Array.from(bytes),
                gen: characteristic.gen,
                characteristic,
            });
        }, () => {
            if (!this.connected || characteristic.gen !== this.gen) throw networkError();
        });
    }

    // The device drops the link: connected goes false first, then the event
    drop() {
        this.dropSilently();
        this.fireDisconnected();
    }

    // A drop no event reports
    dropSilently() {
        this.connected = false;
        this.gen++;
    }

    // The link comes back, as a new link: objects from before the drop stay dead
    restore() {
        this.connected = true;
    }

    // Delivers gattserverdisconnected, now or on a later task per the events option
    fireDisconnected() {
        const fire = () => {
            this.eventsFired++;
            this.device.dispatchEvent({
                type: 'gattserverdisconnected',
                target: this.device,
                currentTarget: this.device,
            });
        };
        if (this.events === 'sync') fire();
        else later(fire);
    }

    // Writes of one kind, as byte arrays
    packets(method = 'writeValueWithoutResponse') {
        return this.writes.filter(write => write.method === method);
    }

    isFresh(object) {
        return !!object && object.gen === this.gen;
    }
}

// Lets every pending task and microtask run, async events included
async function settle(rounds = 10) {
    for (let i = 0; i < rounds; i++) {
        await new Promise(resolve => later(resolve));
    }
}

module.exports = { FakeBluetooth, settle, networkError, abortError };
