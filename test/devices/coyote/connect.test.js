'use strict';

// The Coyote's connect, disconnect and drop handling, run against the fake Web Bluetooth.
// The page's modules load into a fresh vm context per test, with the context as window,
// as ES modules (node:vm's SourceTextModule, which npm test's --experimental-vm-modules
// gives). oscillator-sample.js, which reads the page's audio, is the one stood in for:
// by the context's own functions, which a test can replace.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { FakeBluetooth, settle } = require('../../helpers/fake-bluetooth.js');

const DEVICES = path.join(__dirname, '..', '..', '..', 'public', 'js', 'devices');
const SAMPLE_EXPORTS = ['startDeviceClock', 'sampleOscillators', 'frequencyBandsOf'];

// coyote.js and what it imports, linked and run in context: its exports and
// device-output.js's
async function loadModules(context) {
    const modules = new Map();
    const fromFile = (url) => {
        if (!modules.has(url.href)) {
            const source = fs.readFileSync(url, 'utf8');
            modules.set(url.href, new vm.SourceTextModule(source, { context, identifier: url.href }));
        }
        return modules.get(url.href);
    };
    const sample = new vm.SyntheticModule(SAMPLE_EXPORTS, function () {
        for (const name of SAMPLE_EXPORTS) this.setExport(name, (...args) => context[name](...args));
    }, { context });
    const coyote = fromFile(pathToFileURL(path.join(DEVICES, 'coyote', 'coyote.js')));
    await coyote.link((specifier, referrer) => {
        const url = new URL(specifier, referrer.identifier);
        return url.pathname.endsWith('/devices/oscillator-sample.js') ? sample : fromFile(url);
    });
    await coyote.evaluate();
    const deviceOutput = modules.get(pathToFileURL(path.join(DEVICES, 'device-output.js')).href);
    return { ...coyote.namespace, ...deviceOutput.namespace };
}

const DROPPED = 'The Coyote dropped the connection';
const CANCELLED = 'Connection cancelled';

// Timers, Date and performance on a clock only the test moves
function makeClock(start) {
    let now = start;
    let seq = 0;
    const timers = new Map();

    const add = (fn, ms, args, every) => {
        const id = ++seq;
        timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args, every });
        return id;
    };

    return {
        start,
        get now() {
            return now;
        },
        setTimeout: (fn, ms, ...args) => add(fn, ms, args, null),
        setInterval: (fn, ms, ...args) => add(fn, ms, args, Math.max(1, Number(ms) || 0)),
        clear: id => {
            timers.delete(id);
        },
        pending: () => timers.size,
        // Runs every timer due by now + ms, in order, letting promises settle after each
        async advance(ms) {
            const end = now + ms;
            for (;;) {
                let due = null;
                for (const [id, timer] of timers) {
                    if (timer.at > end) continue;
                    if (!due || timer.at < due.timer.at || (timer.at === due.timer.at && id < due.id)) {
                        due = { id, timer };
                    }
                }
                if (!due) break;
                now = due.timer.at;
                if (due.timer.every) due.timer.at += due.timer.every;
                else timers.delete(due.id);
                due.timer.fn(...due.timer.args);
                await settle(2);
            }
            now = end;
            await settle();
        },
    };
}

async function load({ events = 'sync' } = {}) {
    const bt = new FakeBluetooth({ events });
    const clock = makeClock(1000000);
    const logs = { log: [], info: [], warn: [], error: [], debug: [] };
    const windowListeners = [];
    const deviceClock = { tick: null };
    const store = new Map();

    class FakeDate extends Date {
        constructor(...args) {
            super(...(args.length ? args : [clock.now]));
        }

        static now() {
            return clock.now;
        }
    }

    const context = {
        localStorage: {
            getItem: key => (store.has(key) ? store.get(key) : null),
            setItem: (key, value) => {
                store.set(key, String(value));
            },
            removeItem: key => {
                store.delete(key);
            },
        },
        navigator: { bluetooth: bt },
        console: Object.fromEntries(Object.keys(logs).map(level => [level, (...args) => logs[level].push(args)])),
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clear,
        setInterval: clock.setInterval,
        clearInterval: clock.clear,
        performance: { now: () => clock.now - clock.start },
        Date: FakeDate,
        addEventListener: (type, listener) => {
            windowListeners.push({ type, listener });
        },
        removeEventListener: (type, listener) => {
            const index = windowListeners.findIndex(entry => entry.type === type && entry.listener === listener);
            if (index >= 0) windowListeners.splice(index, 1);
        },
        startDeviceClock: tick => {
            deviceClock.tick = tick;
            return () => {
                if (deviceClock.tick === tick) deviceClock.tick = null;
            };
        },
        sampleOscillators: () => ({
            audible: true,
            leftAmp: 0.6,
            rightAmp: 0.6,
            leftFreq: 500,
            rightFreq: 500,
            leftBaseFreq: 500,
            rightBaseFreq: 500,
            leftBaseAmp: 0.6,
            rightBaseAmp: 0.6,
        }),
        frequencyBandsOf: settings => ({
            lowA: settings.freqBandLow,
            highA: settings.freqBandHigh,
            lowB: settings.freqBandLow,
            highB: settings.freqBandHigh,
        }),
    };
    context.window = context;
    vm.createContext(context);
    const { coyoteDevice: coyote, DeviceOutput } = await loadModules(context);
    // Test 15 defines a device of its own in context
    context.DeviceOutput = DeviceOutput;
    const lost = [];
    const errors = [];
    const statuses = [];
    coyote.onConnectionLost = message => lost.push(message);
    coyote.onError = error => errors.push(error);
    coyote.onStatusChange = status => statuses.push(status);

    return {
        context,
        bt,
        clock,
        logs,
        coyote,
        lost,
        errors,
        statuses,
        hasClock: () => deviceClock.tick !== null,
        // Runs the 25 ms clock by hand: every fourth tick sends a packet
        async tick(count = 1) {
            for (let i = 0; i < count; i++) {
                if (deviceClock.tick) deviceClock.tick();
                await settle(1);
            }
            await settle();
        },
        pagehide() {
            for (const entry of windowListeners.slice()) {
                if (entry.type === 'pagehide') entry.listener({ type: 'pagehide' });
            }
        },
        // Every message the page produced: logs, errors, lost connections
        messages() {
            const text = value =>
                (value && typeof value === 'object' && 'message' in value) ? String(value.message) : String(value);
            return [
                ...Object.values(logs).flat(2).map(text),
                ...lost,
                ...errors.map(text),
            ];
        },
    };
}

// A promise's outcome, readable without awaiting it
function track(promise) {
    const outcome = { settled: false, value: undefined, error: null };
    outcome.promise = promise.then(
        value => {
            outcome.settled = true;
            outcome.value = value;
        },
        error => {
            outcome.settled = true;
            outcome.error = error;
        },
    );
    return outcome;
}

// Lets the tracked promise settle, and fails rather than hangs if it does not
async function finish(outcome) {
    await settle();
    assert.equal(outcome.settled, true, 'the scan has ended');
    await outcome.promise;
}

async function connected(h, version = 'v3') {
    const scan = track(h.coyote.scan(version));
    await finish(scan);
    assert.equal(scan.error, null, scan.error && scan.error.message);
    assert.equal(h.coyote.connected, true);
    return scan;
}

function assertReset(h) {
    assert.equal(h.coyote.connected, false);
    assert.equal(h.coyote.device, null);
    assert.equal(h.statuses[h.statuses.length - 1], 'disconnected');
}

function assertNoNaN(h, extra = []) {
    for (const message of [...h.messages(), ...extra]) {
        assert.ok(!message.includes('NaN'), `message contains NaN: ${message}`);
    }
}

function zeroBytes(h) {
    return Array.from(h.coyote.zeroPacket().v3);
}

// 1
for (const events of ['sync', 'async']) {
    for (const stale of ['rejects', 'resolves']) {
        test(`1. V3: a drop during the BF write with the link back redoes the steps once (${events}, stale write ${stale})`, async () => {
            const h = await load({ events });
            const bf = h.bt.hold('writeValue');
            const scan = track(h.coyote.scan('v3'));
            await bf.called;
            await h.clock.advance(1200);
            h.bt.drop();
            await settle();
            h.bt.restore();
            if (stale === 'rejects') bf.reject();
            else bf.resolve();
            await finish(scan);

            assert.equal(scan.error, null, scan.error && scan.error.message);
            assert.equal(h.coyote.connected, true);
            assert.equal(h.statuses[h.statuses.length - 1], 'connected');
            assert.equal(h.bt.isFresh(h.coyote.charWrite), true, 'charWrite is from after the drop');
            assert.equal(h.bt.isFresh(h.coyote.service), true, 'service is from after the drop');
            const freshSetup = h.bt.packets('writeValue').filter(write => write.gen === h.bt.gen);
            assert.equal(freshSetup.length, 1, 'the BF write is redone on the fresh characteristic');
            assert.ok(h.logs.warn.length > 0, 'the drop is logged with console.warn');
            assert.equal(h.lost.length, 0);
        });
    }
}

test('1b. another drop while the steps are redone fails with the dropped message', async () => {
    const h = await load();
    const bf = h.bt.hold('writeValue');
    const scan = track(h.coyote.scan('v3'));
    await bf.called;
    h.bt.drop();
    h.bt.restore();
    const redoService = h.bt.hold('getPrimaryService');
    bf.resolve();
    await redoService.called;
    await h.clock.advance(400);
    h.bt.drop();
    h.bt.restore();
    redoService.resolve();
    await finish(scan);

    assert.ok(scan.error, 'the scan rejects');
    assert.ok(scan.error.message.startsWith(DROPPED), scan.error.message);
    assert.ok(scan.error.message.includes('while finding the Coyote service'), scan.error.message);
    assertReset(h);
    assert.equal(h.lost.length, 0);
});

test('1c. the connect logs each step, then its outcome, with ms since it began', async () => {
    const h = await load();
    const bf = h.bt.hold('writeValue');
    const scan = track(h.coyote.scan('v3'));
    await bf.called;
    await h.clock.advance(250);
    bf.resolve();
    await finish(scan);

    const lines = h.logs.info.map(args => args.join(' '));
    assert.deepEqual(lines, [
        'Coyote connect: connecting at 0 ms',
        'Coyote connect: finding the Coyote service at 0 ms',
        'Coyote connect: finding its characteristics at 0 ms',
        'Coyote connect: writing the setup command at 0 ms',
        'Coyote connect: connected at 250 ms',
    ]);

    await h.tick(40);
    assert.equal(h.logs.info.length, lines.length, 'no logging per packet');
});

// 2
for (const events of ['sync', 'async']) {
    test(`2. V3: a drop during the BF write with the link down fails with the dropped message (${events})`, async () => {
        const h = await load({ events });
        const bf = h.bt.hold('writeValue');
        const scan = track(h.coyote.scan('v3'));
        await bf.called;
        await h.clock.advance(2300);
        h.bt.drop();
        await settle();
        bf.reject();
        await finish(scan);
        await settle();

        assert.ok(scan.error, 'the scan rejects');
        const message = scan.error.message;
        assert.ok(message.startsWith(DROPPED), message);
        assert.ok(message.includes('2.3 s'), message);
        assert.ok(message.includes('while writing the setup command'), message);
        assert.ok(message.includes('GATT Server is disconnected. Cannot perform GATT operations.'), message);
        assert.notEqual(message, CANCELLED);
        assertReset(h);
        assert.equal(h.lost.length, 0);
        assertNoNaN(h, [message]);
    });
}

test('2b. V3: the BF write rejects before its drop event arrives (async): still the dropped message', async () => {
    const h = await load({ events: 'async' });
    const bf = h.bt.hold('writeValue');
    const scan = track(h.coyote.scan('v3'));
    await bf.called;
    await h.clock.advance(1700);
    h.bt.drop();
    bf.reject();
    await finish(scan);
    await settle();

    assert.ok(scan.error, 'the scan rejects');
    const message = scan.error.message;
    assert.ok(message.startsWith(DROPPED), message);
    assert.ok(message.includes('1.7 s'), message);
    assert.ok(message.includes('while writing the setup command'), message);
    assert.ok(message.includes('GATT Server is disconnected. Cannot perform GATT operations.'), message);
    assertReset(h);
    assert.equal(h.lost.length, 0);
    assertNoNaN(h, [message]);
});

// 3
test('3. V3: a drop during getPrimaryService with the link still down at the end fails', async () => {
    const h = await load();
    const service = h.bt.hold('getPrimaryService');
    const characteristic = h.bt.hold('getCharacteristic');
    const bf = h.bt.hold('writeValue');
    const scan = track(h.coyote.scan('v3'));
    await service.called;
    await h.clock.advance(800);
    h.bt.drop();
    service.resolve();
    await characteristic.called;
    characteristic.resolve();
    await bf.called;
    bf.resolve();
    await finish(scan);

    assert.ok(scan.error, 'the scan rejects');
    assert.ok(scan.error.message.startsWith(DROPPED), scan.error.message);
    assert.ok(scan.error.message.includes('while finding the Coyote service'), scan.error.message);
    assertReset(h);
    assert.equal(h.lost.length, 0);
    assertNoNaN(h);
});

// 4
test('4. V2: a drop during getCharacteristic with the link back connects with fresh objects', async () => {
    const h = await load();
    const first = h.bt.hold('getCharacteristic');
    const scan = track(h.coyote.scan('v2'));
    await first.called;
    h.bt.drop();
    h.bt.restore();
    first.resolve();
    await finish(scan);

    assert.equal(scan.error, null, scan.error && scan.error.message);
    assert.equal(h.coyote.connected, true);
    for (const name of ['service', 'charIntensity', 'charWaveA', 'charWaveB']) {
        assert.equal(h.bt.isFresh(h.coyote[name]), true, `${name} is from after the drop`);
    }
    assert.equal(h.lost.length, 0);
});

// 5
test('5. disconnect() while gatt.connect() pends cancels; a later attempt reports a real drop once', async () => {
    const h = await load();
    const connect = h.bt.hold('connect');
    const first = track(h.coyote.scan('v3'));
    await connect.called;
    await h.coyote.disconnect();
    await finish(first);
    await settle();

    assert.ok(first.error);
    assert.equal(first.error.message, CANCELLED);
    assertReset(h);
    assert.equal(h.lost.length, 0);

    await connected(h);
    assert.equal(h.bt.device.listenerCount('gattserverdisconnected'), 1);
    h.bt.drop();
    await settle();
    assert.equal(h.lost.length, 1);
    assert.equal(h.statuses[h.statuses.length - 1], 'disconnected');
    assert.equal(h.coyote.connected, false);
});

// 6
for (const events of ['sync', 'async']) {
    test(`6. a drop after connecting tells the user once (${events})`, async () => {
        const h = await load({ events });
        await connected(h);
        await h.clock.advance(1500);
        h.bt.drop();
        await settle();

        assert.equal(h.statuses[h.statuses.length - 1], 'disconnected');
        assert.equal(h.coyote.connected, false);
        assert.equal(h.lost.length, 1);
        assert.match(h.lost[0], /^The Coyote dropped the connection after \d+\.\d s connected$/);
        assert.equal(h.lost[0], 'The Coyote dropped the connection after 1.5 s connected');
        assertNoNaN(h);
    });
}

// 7
for (const events of ['sync', 'async']) {
    test(`7. the user's own disconnect is not a drop (${events})`, async () => {
        const h = await load({ events });
        await connected(h);
        await h.coyote.disconnect();
        await settle();

        assert.equal(h.lost.length, 0);
        assertReset(h);
    });
}

// 8
test('8a. a connect that fails without a drop shows its own message', async () => {
    const h = await load();
    h.bt.fail('writeValue', new Error('boom'));
    const scan = track(h.coyote.scan('v3'));
    await finish(scan);

    assert.ok(scan.error);
    assert.equal(scan.error.message, 'boom');
    assertReset(h);
});

test('8b. gatt.connect() that never answers times out at 30 s with the old message', async () => {
    const h = await load();
    h.bt.hold('connect');
    const scan = track(h.coyote.scan('v3'));
    await settle();
    await h.clock.advance(29999);
    assert.equal(scan.settled, false);
    await h.clock.advance(1);
    await finish(scan);

    assert.ok(scan.error);
    assert.equal(scan.error.message, 'The Coyote did not answer within 30 seconds');
    assertReset(h);
});

// 9
for (const events of ['sync', 'async']) {
    test(`9. three scans on one device object: one listener, one lost report, no drop carried over (${events})`, async () => {
        const h = await load({ events });

        const bf = h.bt.hold('writeValue');
        const first = track(h.coyote.scan('v3'));
        await bf.called;
        h.bt.drop();
        await settle();
        bf.reject();
        await finish(first);
        await settle();
        assert.ok(first.error && first.error.message.startsWith(DROPPED), first.error && first.error.message);

        h.bt.fail('writeValue', new Error('boom'));
        const second = track(h.coyote.scan('v3'));
        await finish(second);
        await settle();
        assert.ok(second.error);
        assert.equal(second.error.message, 'boom');

        await connected(h);
        assert.equal(h.bt.device.listenerCount('gattserverdisconnected'), 1);
        await h.clock.advance(500);
        h.bt.drop();
        await settle();

        assert.equal(h.lost.length, 1);
        assert.ok(!h.lost[0].includes('into connecting'), h.lost[0]);
        assertReset(h);
        assertNoNaN(h);
    });
}

// 10
test('10. a cancelled attempt whose connect rejects late leaves the next attempt alone', async () => {
    const h = await load();
    const connect = h.bt.hold('connect', { lateAbort: true });
    const first = track(h.coyote.scan('v3'));
    await connect.called;
    await h.coyote.disconnect();
    await settle();
    assert.equal(first.settled, false);

    await connected(h);
    const disconnects = h.bt.disconnectCalls;
    const statusCount = h.statuses.length;
    connect.deliverAbort();
    await finish(first);
    await settle();

    assert.equal(first.error && first.error.message, CANCELLED);
    assert.equal(h.coyote.connected, true);
    assert.equal(h.bt.device.gatt.connected, true);
    assert.equal(h.bt.disconnectCalls, disconnects, "attempt 1 did not close attempt 2's link");
    assert.equal(h.statuses.length, statusCount, 'attempt 1 changed no status');
    assert.equal(h.errors.length, 0);
    assert.equal(h.lost.length, 0);
});

// 11
for (const how of ['emergencyStop', 'stopAll']) {
    test(`11. an E-STOP during connect carries over to the link (${how})`, async () => {
        const h = await load();
        const service = h.bt.hold('getPrimaryService');
        const scan = track(h.coyote.scan('v3'));
        await service.called;
        h.coyote.setSetting('maxIntensityA', 50);
        h.coyote.setSetting('maxIntensityB', 50);
        if (how === 'emergencyStop') h.coyote.emergencyStop();
        else h.context.DeviceOutput.stopAll();
        service.resolve();
        await finish(scan);

        assert.equal(scan.error, null, scan.error && scan.error.message);
        assert.equal(h.coyote.connected, true);
        assert.equal(h.coyote.eStopped, true);
        assert.equal(h.coyote.ramping, false);

        await h.tick(16);
        const packets = h.bt.packets();
        assert.ok(packets.length >= 3, `packets were sent: ${packets.length}`);
        for (const packet of packets) assert.deepEqual(packet.bytes, zeroBytes(h));

        h.coyote.clearEmergencyStop();
        await h.clock.advance(6000);
        const before = h.bt.packets().length;
        await h.tick(8);
        const after = h.bt.packets().slice(before);
        assert.ok(after.some(packet => packet.bytes[2] > 0), 'output resumes after Resume');
    });
}

test('11b. an E-STOP during scanning carries over to the link', async () => {
    const h = await load();
    const request = h.bt.hold('requestDevice');
    const scan = track(h.coyote.scan('v3'));
    await request.called;
    h.context.DeviceOutput.stopAll();
    request.resolve();
    await finish(scan);

    assert.equal(scan.error, null, scan.error && scan.error.message);
    assert.equal(h.coyote.eStopped, true);
    assert.equal(h.coyote.ramping, false);
});

test('11c. an E-STOP from before the attempt began does not carry over', async () => {
    const h = await load();
    await h.coyote.emergencyStop();
    assert.equal(h.coyote.eStopped, true);
    await connected(h);
    assert.equal(h.coyote.eStopped, false);
    assert.equal(h.coyote.ramping, true);
});

// 12
test('12. a drop, then a step that never settles: the whole connect times out at 30 s', async () => {
    const h = await load();
    const service = h.bt.hold('getPrimaryService');
    const scan = track(h.coyote.scan('v3'));
    await service.called;
    await h.clock.advance(1000);
    h.bt.drop();
    await h.clock.advance(28999);
    assert.equal(scan.settled, false);
    await h.clock.advance(1);
    await finish(scan);

    assert.ok(scan.error, 'the scan rejects at 30 s');
    const message = scan.error.message;
    assert.ok(message.startsWith(DROPPED), message);
    assert.ok(message.includes('while finding the Coyote service'), message);
    assert.ok(message.includes('(The Coyote did not answer within 30 seconds)'), message);
    assertReset(h);
    assertNoNaN(h);
});

// 13
for (const events of ['sync', 'async']) {
    test(`13. a failed write on a link gone without an event reports the drop once (${events})`, async () => {
        const h = await load({ events });
        await connected(h);
        await h.tick(4);
        assert.equal(h.bt.packets().length, 1);

        await h.clock.advance(700);
        h.bt.dropSilently();
        await h.tick(4);

        assert.equal(h.statuses[h.statuses.length - 1], 'disconnected');
        assert.equal(h.coyote.connected, false);
        assert.equal(h.lost.length, 1);
        assert.match(h.lost[0], /^The Coyote dropped the connection after \d+\.\d s connected$/);

        h.bt.fireDisconnected();
        await settle();
        assert.equal(h.lost.length, 1);
    });
}

// 14
test('14. pagehide during gatt.connect() cancels the attempt', async () => {
    const h = await load();
    const connect = h.bt.hold('connect');
    const scan = track(h.coyote.scan('v3'));
    await connect.called;
    h.pagehide();
    await settle();

    assert.equal(scan.settled, true, 'the scan has ended');
    assert.equal(scan.error && scan.error.message, CANCELLED);
    assertReset(h);
    assert.equal(h.lost.length, 0);
});

// 15
test('15. stopAll and pagehide leave a device that is only connecting alone (base stoppable)', async () => {
    const h = await load();
    const plain = vm.runInContext(
        `
        class PlainDevice extends DeviceOutput {
            constructor() {
                super('plainSettings', {});
                this.connecting = true;
                this.stops = 0;
                this.disconnects = 0;
            }
            emergencyStop() { this.stops++; }
            disconnect() { this.disconnects++; }
        }
        new PlainDevice();
    `,
        h.context,
    );

    assert.equal(plain.stoppable, false);
    h.context.DeviceOutput.stopAll();
    h.pagehide();
    assert.equal(plain.stops, 0);
    assert.equal(plain.disconnects, 0);

    plain.connected = true;
    assert.equal(plain.stoppable, true);
    h.context.DeviceOutput.stopAll();
    assert.equal(plain.stops, 1);
});

// 16
test('16. a write that fails on a link still up says so with its kind, and is no drop', async () => {
    const h = await load();
    await connected(h);
    h.bt.fail(
        'writeValueWithoutResponse',
        new DOMException('GATT operation failed for unknown reason.', 'NotSupportedError'),
    );
    await h.tick(4);

    assert.equal(h.errors.length, 1);
    assert.equal(
        h.errors[0].message,
        'Could not send to the Coyote (NotSupportedError: GATT operation failed for unknown reason.)',
    );
    assert.equal(h.lost.length, 0);
    assert.equal(h.coyote.connected, true);
});

// 17
test('17. a sample that throws says so with its kind, and sends zero in its place', async () => {
    const h = await load();
    await connected(h);
    h.context.sampleOscillators = () => {
        throw new TypeError('leftOsc.getAmp is not a function');
    };
    const before = h.bt.writes.length;
    await h.tick(4);

    assert.equal(h.errors.length, 4);
    assert.equal(
        h.errors[0].message,
        'Could not read the audio for the Coyote (TypeError: leftOsc.getAmp is not a function)',
    );
    const sent = h.bt.writes.slice(before);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].bytes.slice(2, 4), [0, 0], 'strength zero on both channels');
});

// 18
test('18. a write that fails after its drop was reported leaves the dropped message in place', async () => {
    const h = await load();
    await connected(h);
    const write = h.bt.hold('writeValueWithoutResponse');
    await h.tick(4);
    assert.equal(write.isCalled, true, 'a packet is being written');

    h.bt.drop();
    await settle();
    assert.equal(h.lost.length, 1);
    assert.match(h.lost[0], /^The Coyote dropped the connection after \d+\.\d s connected$/);

    write.reject();
    await settle();
    assert.equal(h.errors.length, 0, `no send error over the dropped message: ${h.errors.map(e => e.message)}`);
});

// 19
test('19. a write that fails before its drop event shows the dropped message last', async () => {
    const h = await load();
    await connected(h);
    const write = h.bt.hold('writeValueWithoutResponse');
    await h.tick(4);

    h.bt.dropSilently();
    write.reject();
    await settle();

    assert.equal(h.lost.length, 1, 'the failed write finds the drop');
    assert.match(h.lost[0], /^The Coyote dropped the connection after/);
    assert.equal(h.coyote.connected, false);
});
