'use strict';

// The shared script file reader: a complete script or a refusal, never a partial one,
// with bottles keeping the handling the browser and the playlist gave them.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScript } = require('../../shared/script-reader.js');
const { mutateLeaf, seededRandom } = require('../helpers/arbitrary.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const PlaylistDriver = require('../../server/playlist-driver.js');

function ok(input) {
    const result = readScript(input);
    assert.equal(result.ok, true, result.reason);
    return result;
}

function refused(input) {
    const result = readScript(input);
    assert.equal(result.ok, false, 'expected a refusal');
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0, 'a refusal has a reason');
    assert.equal('script' in result, false, 'a refusal is not partial');
    return result;
}

// --- today's bottle handling ------------------------------------------------

test('bottle: v1 stamps are deltas like other channels, unstamped steps are kept, and bottleDuration stays where it is', () => {
    const stamped = ok({
        bottle: [
            { stamp: 1000, message: { bottleDuration: 10 } },
            { stamp: -250, message: { bottleDuration: 0 } },
            { stamp: 500, message: { bottleDuration: 'abc' } },
        ],
    });
    assert.deepEqual(stamped.script.bottle.map((step) => step.stamp), [1000, 1000, 1500]);
    assert.equal(stamped.notes.flooredDeltas, 1);
    assert.equal(stamped.firstStamp, 0);
    assert.equal(stamped.duration, 1500);
    assert.equal(stamped.script.bottle[1].message.bottleDuration, 0);
    assert.equal(stamped.script.bottle[2].message.bottleDuration, 'abc');

    const unstamped = ok({
        bottle: [
            { message: { bottleDuration: 5 } },
            { stamp: 2000, bottleDuration: 4, message: { bottleDuration: 0 } },
        ],
    });
    assert.equal(Object.hasOwn(unstamped.script.bottle[0], 'stamp'), false);
    assert.deepEqual(unstamped.script.bottle.map((step) => step.stamp), [undefined, 2000]);
    // The step's own bottleDuration stays on the step; the message's stays in the message
    assert.equal(unstamped.script.bottle[1].bottleDuration, 4);
    assert.equal(unstamped.script.bottle[1].message.bottleDuration, 0);
    assert.equal(Object.hasOwn(unstamped.script.bottle[1].message, 'bottleDuration'), true);
    // A bottle channel whose first step has no stamp contributes no times, as today
    assert.equal(unstamped.firstStamp, 0);
    assert.equal(unstamped.duration, 0);

    // A v1 bottle channel whose first step has no stamp was never summed: its later stamps
    // stay as written (28bd7b0's script player and playlist both checked only step 0)
    const raw = ok({
        bottle: [
            { message: { bottleDuration: 5 } },
            { stamp: 2000, message: { bottleDuration: 3 } },
            { stamp: 500, message: { bottleDuration: 4 } },
        ],
    });
    assert.deepEqual(raw.script.bottle.map((step) => step.stamp), [undefined, 2000, 500]);
    assert.equal(raw.notes.flooredDeltas, 0);
    assert.equal(raw.duration, 0);
    // Left raw, a negative stamp is not floored either; a stamp must still be a finite number
    assert.deepEqual(
        ok({ bottle: [{ message: {} }, { stamp: -250, message: {} }] }).script.bottle.map((step) => step.stamp),
        [undefined, -250],
    );
    assert.equal(ok({ bottle: [{ message: {} }, { stamp: -250, message: {} }] }).notes.flooredDeltas, 0);
    refused({ bottle: [{ message: {} }, { stamp: 'soon', message: {} }] });

    const v2 = ok({
        meta: { version: 2 },
        bottle: [
            { stamp: 1000, message: { bottleDuration: 5 } },
            { stamp: 1500, message: { bottleDuration: 0 } },
        ],
    });
    assert.deepEqual(v2.script.bottle.map((step) => step.stamp), [1000, 1500]);
    assert.equal(v2.duration, 1500);
    // Absolute stamps must not decrease on a bottle channel either
    refused({
        meta: { version: 2 },
        bottle: [
            { stamp: 1000, message: {} },
            { stamp: 500, message: {} },
        ],
    });
});

test('bottle: the browser plays bottleDuration from the message only, 0 ignored, non-numeric parsed to 0', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'bottlebr1' });
    try {
        page.socket.receive('driverToken', 'token-bottle');
        page.clock.advance(0);
        const picker = page.window.document.getElementById('load-file-picker');
        const script = {
            bottle: [
                { stamp: 0, message: { bottleDuration: 7 } },
                { stamp: 1000, message: { bottleDuration: 0 } },
                { stamp: 2000, message: { bottleDuration: 'abc' } },
                { stamp: 3000, bottleDuration: 9, message: {} },
            ],
        };
        const file = new page.window.File([JSON.stringify(script)], 'bottle.json', {
            type: 'application/json',
        });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        page.$(picker).trigger('change');
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
        page.clock.advance(3500);
        const emitted = page.socket.emitted.filter((e) => e.event === 'triggerBottle')
            .map((e) => e.data.bottleDuration);
        assert.deepEqual(emitted, [7, 0]);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('bottle: the playlist takes bottleDuration from message or step, ignores 0, and cleans non-numbers to the default', (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(
        path.join(dir, 'bottle.json'),
        JSON.stringify({
            meta: { version: 2 },
            bottle: [
                { stamp: 0, message: { bottleDuration: 3 } },
                { stamp: 1000, message: { bottleDuration: 0 } },
                { stamp: 2000, bottleDuration: 4, message: {} },
                { stamp: 3000, message: { bottleDuration: 'abc' } },
            ],
        }),
    );
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const sent = [];
    const flags = {};
    const state = {
        getRiderSockets: () => [{ emit: (event, data) => sent.push({ event, data }) }],
        clearLastMessages() {},
        setSessionFlag(sessId, key, value) {
            flags[key] = value;
        },
        getSessionFlags: () => ({ ...flags }),
        storeLastMessage() {},
        getVerbose: () => false,
        forRiders: (message) => ({ ...message }),
    };
    const driver = new PlaylistDriver('jukebox001', { directory: dir, channels: ['left', 'right', 'bottle'] });
    t.after(() => clearInterval(driver.intervalId));
    driver.run(state);
    t.mock.timers.tick(250);
    t.mock.timers.tick(3000);
    const bottle = sent.filter((s) => s.event === 'bottle').map((s) => s.data.bottleDuration);
    assert.deepEqual(bottle, [3, 4, 5]);
});

// --- the reader -------------------------------------------------------------

test('a file starting with a byte order mark loads', () => {
    const result = readScript('\uFEFF{"left":[{"stamp":0,"message":{"active":true}}]}');
    assert.equal(result.ok, true);
    assert.equal(result.script.left[0].stamp, 0);
    assert.equal(result.script.left[0].amMode, 'fixed');
    // One leading mark only: a second is left for JSON.parse to refuse
    refused('\uFEFF\uFEFF{"left":[]}');
    refused('\uFEFF{"left":[}');
});

test('a Buffer, an array, a class instance or a number is refused', () => {
    class Script {}
    const inputs = [
        Buffer.from('{"left":[]}'),
        [],
        [{}],
        new Script(),
        5,
        true,
        null,
        undefined,
        () => {},
        new Date(),
        JSON.parse('[1]'),
        JSON.parse('null'),
        JSON.parse('5'),
    ];
    for (const input of inputs) refused(input);
    for (const text of ['[]', 'null', '5', '"x"', 'true']) refused(text);

    const nullProto = Object.create(null);
    nullProto.left = [];
    assert.equal(ok(nullProto).ok, true, 'a null-prototype plain object is accepted');
});

test('versions: absent, 1, 2, 3 and their digit strings load; 0, 4, 1.5, "02", " 2", "2.0", true, [], {}, null refuse', () => {
    for (const meta of [undefined, {}, [], 'x', 5, null]) {
        const input = { left: [] };
        if (meta !== undefined) input.meta = meta;
        const result = ok(input);
        assert.equal(result.meta.version, 1, `meta ${JSON.stringify(meta)}`);
        assert.equal(result.meta.amMode, 'fixed');
    }
    for (const version of [1, 2, 3, '1', '2', '3']) {
        const meta = { version };
        if (String(version) === '3') meta.amMode = 'fixed';
        const result = ok({ meta, left: [] });
        assert.equal(result.meta.version, Number(version), String(version));
    }
    for (
        const version of [
            0,
            4,
            1.5,
            '02',
            ' 2',
            '2.0',
            true,
            [],
            {},
            null,
            -1,
            '3 ',
            '',
        ]
    ) {
        refused({ meta: { version, amMode: 'fixed' }, left: [] });
    }
});

test('v1 negative deltas play at the previous time and are counted; a non-finite sum refuses', () => {
    const result = ok({
        meta: { version: 1 },
        left: [
            { stamp: 100, message: {} },
            { stamp: -50, message: {} },
            { stamp: 30, message: {} },
            { stamp: 0, message: {} },
        ],
        right: [
            { stamp: -20, message: {} },
            { stamp: 10, message: {} },
        ],
    });
    assert.deepEqual(result.script.left.map((step) => step.stamp), [100, 100, 130, 130]);
    assert.deepEqual(result.script.right.map((step) => step.stamp), [0, 10]);
    assert.equal(result.notes.flooredDeltas, 2);

    refused('{"left":[{"stamp":1e308,"message":{}},{"stamp":1e308,"message":{}}]}');
    for (
        const bad of [
            { stamp: NaN },
            { stamp: Infinity },
            { stamp: -Infinity },
            { stamp: '100' },
            { stamp: null },
            { message: {} },
        ]
    ) {
        refused({ left: [bad] });
    }
});

test('v2 decreasing stamps refuse the file', () => {
    refused({
        meta: { version: 2 },
        left: [
            { stamp: 100, message: {} },
            { stamp: 99, message: {} },
        ],
    });
    ok({
        meta: { version: 2 },
        left: [
            { stamp: 100, message: {} },
            { stamp: 100, message: {} },
            { stamp: 101, message: {} },
        ],
    });
    refused({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 100, message: {} },
            { stamp: 99, message: {} },
        ],
    });
    refused({
        meta: { version: 2 },
        bottle: [
            { stamp: 100, message: {} },
            { stamp: 99, message: {} },
        ],
    });
});

test('v3: a step without amMode takes meta.amMode; an unknown one refuses; a missing meta.amMode refuses', () => {
    const result = ok({
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { active: true, volume: 50 } },
            { stamp: 100, message: { active: true, volume: 60 }, amMode: 'fixed' },
            { stamp: 200, message: { active: true, volume: 70, amMode: 'fixed' } },
            { stamp: 300, message: { active: true, volume: 80 }, amMode: 'relative' },
        ],
    });
    assert.equal(result.meta.amMode, 'relative');
    assert.deepEqual(result.script.left.map((step) => step.amMode), [
        'relative',
        'fixed',
        'fixed',
        'relative',
    ]);
    for (const step of result.script.left) {
        assert.equal(Object.hasOwn(step.message, 'amMode'), false, 'amMode is resolved onto the step');
    }

    for (
        const bad of [
            { left: [{ stamp: 0, message: {}, amMode: 'bogus' }] },
            { left: [{ stamp: 0, message: { amMode: 'bogus' } }] },
            { left: [{ stamp: 0, message: {}, amMode: null }] },
            { left: [{ stamp: 0, message: {}, amMode: 'Fixed' }] },
        ]
    ) {
        refused({ meta: { version: 3, amMode: 'relative' }, ...bad });
    }
    for (
        const meta of [
            { version: 3 },
            { version: 3, amMode: null },
            { version: 3, amMode: 'bogus' },
            { version: 3, amMode: ['fixed'] },
        ]
    ) {
        refused({ meta, left: [{ stamp: 0, message: {} }] });
    }
});

test('v1 and v2 steps get amMode fixed, overwriting any value', () => {
    for (const version of [1, 2]) {
        const result = ok({
            meta: { version },
            left: [
                { stamp: 0, message: { active: true, amMode: 'relative' }, amMode: 'relative' },
                { stamp: 0, message: { active: true, amMode: 'bogus' }, amMode: 'bogus' },
            ],
        });
        assert.deepEqual(result.script.left.map((step) => step.amMode), ['fixed', 'fixed']);
        for (const step of result.script.left) {
            assert.equal(Object.hasOwn(step.message, 'amMode'), false);
        }
    }
});

test('stopAtTarget and amFollowsRamp survive only when exactly true', () => {
    const variants = [
        [{ stopAtTarget: true, amFollowsRamp: true }, true, true],
        [{ stopAtTarget: false, amFollowsRamp: false }, false, false],
        [{ stopAtTarget: 'true', amFollowsRamp: 1 }, false, false],
        [{ stopAtTarget: 1, amFollowsRamp: {} }, false, false],
        [{}, false, false],
        [null, false, false],
    ];
    for (const [message, stop, follows] of variants) {
        const result = ok({ left: [{ stamp: 0, message }] });
        const out = result.script.left[0].message;
        assert.equal(out.stopAtTarget === true, stop, JSON.stringify(message));
        assert.equal(out.amFollowsRamp === true, follows, JSON.stringify(message));
        if (!stop) assert.equal(Object.hasOwn(out, 'stopAtTarget'), false);
        if (!follows) assert.equal(Object.hasOwn(out, 'amFollowsRamp'), false);
    }
    const plain = ok({ left: [{ stamp: 0, message: null }] });
    // A first step takes its mode's defaults for the depths it omits, and nothing else
    assert.deepEqual(plain.script.left[0].message, { amDepth: 10, amDepth2: 10 });
    assert.equal(plain.script.left[0].amMode, 'fixed');
});

test('firstStamp is 1000 ms before the first step, duration is the playing length, and meta carries the file details', () => {
    const result = ok({
        meta: { driverName: 'DJ <Night>', driverComments: 'Slow build', version: '2' },
        left: [
            { stamp: 5000, message: {} },
            { stamp: 7000, message: {} },
        ],
        right: [{ stamp: 6000, message: {} }],
        bottle: [{ stamp: 8000, message: {} }],
    });
    assert.equal(result.firstStamp, 4000);
    // duration is the playing length from firstStamp to the last step, not the last stamp
    assert.equal(result.duration, 4000);
    assert.deepEqual(result.meta, {
        version: 2,
        amMode: 'fixed',
        driverName: 'DJ <Night>',
        driverComments: 'Slow build',
    });

    const early = ok({
        meta: { version: 2 },
        left: [
            { stamp: 500, message: {} },
            { stamp: 1200, message: {} },
        ],
    });
    assert.equal(early.firstStamp, 0);
    assert.equal(early.duration, 1200);
});

test('duration counts from firstStamp for a late start, and equals lastStep when the first step is at or under 1000 ms', () => {
    const late = ok({
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: {} },
            { stamp: 120000, message: {} },
        ],
    });
    assert.equal(late.firstStamp, 59000);
    assert.equal(late.duration, 61000);

    for (const first of [0, 500, 1000]) {
        const early = ok({
            meta: { version: 2 },
            left: [
                { stamp: first, message: {} },
                { stamp: 120000, message: {} },
            ],
        });
        assert.equal(early.firstStamp, 0, `first step at ${first}`);
        assert.equal(early.duration, 120000, `first step at ${first}`);
    }
});

test('the 24-day bound applies to the playing length, not the last absolute stamp', () => {
    const late = ok({
        meta: { version: 2 },
        left: [
            { stamp: 3000000000, message: {} },
            { stamp: 3000001000, message: {} },
        ],
    });
    assert.equal(late.firstStamp, 2999999000);
    assert.equal(late.duration, 2000);

    refused({
        meta: { version: 2 },
        left: [
            { stamp: 3000000000, message: {} },
            { stamp: 3000000000 + 2 ** 31 + 1000, message: {} },
        ],
    });
});

test('a stamp past Number.MAX_SAFE_INTEGER is refused, since a player timer stepping from it would not move', () => {
    const shapes = [
        [2 ** 53, 2 ** 53 + 60000],
        [1e20, 1e20 + 60000],
        [1e300, 1e300],
        [2 ** 53 - 60000, 2 ** 53],
    ];
    for (const [first, last] of shapes) {
        const result = refused({
            meta: { version: 2 },
            left: [
                { stamp: first, message: {} },
                { stamp: last, message: {} },
            ],
        });
        assert.match(result.reason, /too large/, `steps at ${first} and ${last}`);
    }

    // A version 1 file whose deltas sum past the bound is refused the same way
    const summed = refused({
        meta: { version: 1 },
        left: [
            { stamp: Number.MAX_SAFE_INTEGER, message: {} },
            { stamp: 60000, message: {} },
        ],
    });
    assert.match(summed.reason, /too large/);

    // So is a version 1 bottle channel whose stamps were never summed
    const bottle = refused({
        meta: { version: 1 },
        left: [{ stamp: 0, message: {} }],
        bottle: [{ message: {} }, { stamp: 1e20, message: {} }],
    });
    assert.match(bottle.reason, /too large/);
});

test('a large but safe stamp with a short playing length still loads', () => {
    const result = ok({
        meta: { version: 2 },
        left: [
            { stamp: 1e12, message: {} },
            { stamp: 1e12 + 60000, message: {} },
        ],
    });
    assert.equal(result.firstStamp, 1e12 - 1000);
    assert.equal(result.duration, 61000);

    const edge = ok({
        meta: { version: 2 },
        left: [
            { stamp: Number.MAX_SAFE_INTEGER - 60000, message: {} },
            { stamp: Number.MAX_SAFE_INTEGER, message: {} },
        ],
    });
    assert.equal(edge.duration, 61000);
});

test('a driverName or driverComments that is not text is dropped from meta, never a refusal', () => {
    const steps = { left: [{ stamp: 0, message: { active: true } }] };
    for (const value of [5, false, 0, {}, null]) {
        for (const key of ['driverName', 'driverComments']) {
            const label = `${key}: ${JSON.stringify(value)}`;
            const result = readScript({ meta: { version: 2, [key]: value }, ...steps });
            assert.equal(result.ok, true, `${label}: ${result.reason}`);
            assert.equal(result.meta[key], undefined, label);
            assert.deepEqual(result.script, ok({ meta: { version: 2 }, ...steps }).script, label);
            // The other field, given as text, is kept
            const other = key === 'driverName' ? 'driverComments' : 'driverName';
            assert.equal(ok({ meta: { [key]: value, [other]: 'kept' }, ...steps }).meta[other], 'kept', label);
        }
    }
    assert.deepEqual(ok({ meta: { driverName: 42, driverComments: [] }, ...steps }).meta, {
        version: 1,
        amMode: 'fixed',
        driverName: undefined,
        driverComments: undefined,
    });
});

test('the input is not mutated, and a refusal is not partial', () => {
    const input = Object.freeze({
        meta: Object.freeze({ version: 2 }),
        left: Object.freeze([
            Object.freeze({ stamp: 0, message: Object.freeze({ active: true, amMode: 'relative' }) }),
        ]),
    });
    const before = JSON.stringify(input);
    const result = ok(input);
    assert.equal(JSON.stringify(input), before);
    assert.notEqual(result.script.left[0].message, input.left[0].message);
    assert.equal(result.script.left[0].amMode, 'fixed');

    const bad = readScript({
        meta: { version: 2 },
        left: [
            { stamp: 0, message: {} },
            { stamp: -1, message: {} },
        ],
    });
    assert.equal(bad.ok, false);
    assert.equal('script' in bad, false);
});

test('mutation fuzz: never throws, never partial, and most single-leaf mutations still load', () => {
    const v1Base = {
        meta: { version: 1, driverName: 'Fuzz' },
        left: [
            {
                stamp: 100,
                message: {
                    active: true,
                    volume: 40,
                    freq: 500,
                    amType: 'sine',
                    amDepth: 20,
                    amFreq: 2,
                    stopAtTarget: true,
                },
            },
            { stamp: 200, message: { active: true, volume: 60, freq: 600, amDepth: -10, amFollowsRamp: true } },
            { stamp: 0, message: { active: false } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 30, freq: 400 } }],
        'pain-left': [{
            stamp: 0,
            message: { volume: 0.5, frequency: 500, numberOfShocks: 3, shockDuration: 0.2, timeBetweenShocks: 0.3 },
        }],
    };
    const v3Base = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 100, message: { active: true, volume: 40, amType: 'sine', amDepth: -20, amFreq: 2 } },
            { stamp: 200, message: { active: true, volume: 60, amDepth: 10 }, amMode: 'fixed' },
            { stamp: 300, message: { active: false } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 30, freq: 400 } }],
    };
    const random = seededRandom(20261223);
    let loaded = 0;
    for (let i = 0; i < 3000; i++) {
        const fromV1 = i % 2 === 0;
        const input = JSON.parse(JSON.stringify(fromV1 ? v1Base : v3Base));
        const mutated = mutateLeaf(random, input);
        const snapshot = structuredClone(mutated);
        let result;
        assert.doesNotThrow(() => {
            result = readScript(mutated);
        });
        assert.deepEqual(mutated, snapshot, 'the input was mutated');
        if (result.ok) {
            loaded++;
            for (const ch of ['left', 'right', 'pain-left', 'pain-right', 'bottle']) {
                const steps = result.script[ch] ?? [];
                let previous = -Infinity;
                for (const step of steps) {
                    if (ch !== 'bottle' || step.stamp !== undefined) {
                        assert.equal(typeof step.stamp, 'number', `${ch} stamp type`);
                        assert.ok(Number.isFinite(step.stamp), `${ch} stamp finite`);
                        assert.ok(step.stamp >= previous, `${ch} stamps non-decreasing`);
                        previous = step.stamp;
                    }
                    assert.ok(['fixed', 'relative'].includes(step.amMode), `${ch} mode ${step.amMode}`);
                    if (fromV1) assert.equal(step.amMode, 'fixed', 'a v1 file plays Fixed');
                    assert.ok(step.message !== null && typeof step.message === 'object');
                }
            }
        } else {
            assert.equal(typeof result.reason, 'string');
            assert.ok(result.reason.length > 0, 'a refusal has a reason');
            assert.equal('script' in result, false, 'a refusal is not partial');
        }
    }
    assert.ok(loaded / 3000 >= 0.25, `only ${loaded} of 3000 single-leaf mutations loaded`);
});

test('the same v1 file with and without amMode fields gives the same steps', () => {
    const base = {
        meta: { version: 1 },
        left: [
            { stamp: 100, message: { active: true, volume: 40 } },
            { stamp: 200, message: { active: true, volume: 60 } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 30 } }],
        bottle: [{ stamp: 500, message: { bottleDuration: 5 } }],
    };
    const withModes = {
        meta: { version: 1, amMode: 'relative' },
        left: [
            { stamp: 100, amMode: 'relative', message: { active: true, volume: 40, amMode: 'bogus' } },
            { stamp: 200, amMode: 'fixed', message: { active: true, volume: 60, amMode: 'relative' } },
        ],
        right: [{ stamp: 0, amMode: 'relative', message: { active: true, volume: 30, amMode: 'fixed' } }],
        bottle: [{ stamp: 500, amMode: 'relative', message: { bottleDuration: 5, amMode: 'relative' } }],
    };
    assert.deepEqual(ok(withModes).script, ok(base).script);
});

test('a step that changes its channel to another mode takes that mode for any depth it omits', () => {
    const result = ok({
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { active: true, volume: 10, amType: 'sine', amDepth: 80 } },
            { stamp: 3000, amMode: 'fixed', message: { active: true, volume: 10 } },
            { stamp: 4000, amMode: 'fixed', message: { active: true, volume: 20 } },
            { stamp: 5000, message: { active: true, volume: 30, amDepth: null, amDepth2: -20 } },
            { stamp: 6000, amMode: 'fixed', message: { active: false } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 30, amDepth2: 5 } }],
        'pain-left': [{ stamp: 0, message: { volume: 0.5 } }],
        bottle: [{ stamp: 0, message: { bottleDuration: 5 } }],
    });
    const depths = (step) => [step.message.amDepth, step.message.amDepth2];
    const left = result.script.left;
    assert.deepEqual(depths(left[0]), [80, 0], 'the first step, Relative: its own depth, then Relative defaults');
    assert.deepEqual(depths(left[1]), [10, 10], 'Relative to Fixed: Fixed defaults');
    assert.deepEqual(depths(left[2]), [undefined, undefined], 'a step in the same mode keeps what the form holds');
    assert.deepEqual(depths(left[3]), [0, -20], 'Fixed to Relative: a null depth takes the default, a given one stays');
    assert.deepEqual(depths(left[4]), [10, 10], 'a stop into another mode gets the defaults too');
    assert.deepEqual(depths(result.script.right[0]), [0, 5], 'the right channel is filled the same way');
    assert.equal(Object.hasOwn(result.script['pain-left'][0].message, 'amDepth'), false, 'pain is not filled');
    assert.equal(Object.hasOwn(result.script.bottle[0].message, 'amDepth'), false, 'the bottle is not filled');

    const v1 = ok({ left: [{ stamp: 0, message: { active: true } }, { stamp: 10, message: { active: true } }] });
    assert.deepEqual(depths(v1.script.left[0]), [10, 10], 'a v1 first step takes the Fixed defaults');
    assert.deepEqual(depths(v1.script.left[1]), [undefined, undefined]);
});

test('property: every left or right step that starts its channel or changes its mode has both depths set', () => {
    const random = seededRandom(20261224);
    const modes = ['fixed', 'relative', undefined];
    const depthValues = [undefined, null, 0, 35, -40, 100];
    for (let i = 0; i < 2000; i++) {
        const script = { meta: { version: 3, amMode: random() < 0.5 ? 'fixed' : 'relative' } };
        for (const ch of ['left', 'right']) {
            const count = Math.floor(random() * 6);
            const steps = [];
            for (let s = 0; s < count; s++) {
                const message = { active: random() < 0.85, volume: Math.floor(random() * 100) };
                for (const field of ['amDepth', 'amDepth2']) {
                    const value = depthValues[Math.floor(random() * depthValues.length)];
                    if (value !== undefined) message[field] = value;
                }
                const step = { stamp: s * 100, message };
                const mode = modes[Math.floor(random() * modes.length)];
                if (mode !== undefined) step.amMode = mode;
                steps.push(step);
            }
            script[ch] = steps;
        }
        const snapshot = structuredClone(script);
        const result = ok(script);
        assert.deepEqual(script, snapshot, 'the input was mutated');
        for (const ch of ['left', 'right']) {
            let previous;
            result.script[ch].forEach((step, index) => {
                const raw = snapshot[ch][index].message;
                const changes = index === 0 || step.amMode !== previous;
                const defaults = step.amMode === 'fixed' ? [10, 10] : [0, 0];
                ['amDepth', 'amDepth2'].forEach((field, f) => {
                    const given = raw[field];
                    if (given !== undefined && given !== null) {
                        assert.equal(step.message[field], given, `${ch} ${index} ${field} kept`);
                    } else if (changes) {
                        assert.equal(step.message[field], defaults[f], `${ch} ${index} ${field} filled`);
                    } else {
                        assert.equal(step.message[field], given, `${ch} ${index} ${field} left as written`);
                    }
                });
                previous = step.amMode;
            });
        }
    }
});

test('a depth that is not a number, on a step that starts its channel or changes its mode, takes that mode default', () => {
    const junk = ['abc', '', ' ', 'NaN', 'Infinity', true, false, {}, [], ['5']];
    for (const bad of junk) {
        const label = JSON.stringify(bad);
        const result = ok({
            meta: { version: 3, amMode: 'relative' },
            left: [
                { stamp: 0, message: { active: true, volume: 10, amType: 'sine', amDepth: bad, amDepth2: bad } },
                { stamp: 1000, message: { active: true, volume: 10, amDepth: 80, amDepth2: -30 } },
                { stamp: 2000, message: { active: true, volume: 10, amDepth: bad, amDepth2: bad } },
                { stamp: 3000, amMode: 'fixed', message: { active: true, volume: 10, amDepth: bad, amDepth2: bad } },
                { stamp: 4000, amMode: 'fixed', message: { active: true, volume: 10, amDepth: bad, amDepth2: 5 } },
                {
                    stamp: 5000,
                    amMode: 'relative',
                    message: { active: true, volume: 10, amDepth: '35', amDepth2: bad },
                },
            ],
            right: [{ stamp: 0, amMode: 'fixed', message: { active: true, volume: 30, amDepth: bad, amDepth2: 7 } }],
        });
        const depths = (step) => [step.message.amDepth, step.message.amDepth2];
        const left = result.script.left;
        assert.deepEqual(depths(left[0]), [0, 0], `${label}: a Relative first step takes Relative defaults`);
        assert.deepEqual(depths(left[1]), [80, -30], `${label}: numbers in the same mode stay`);
        assert.deepEqual(depths(left[2]), [bad, bad], `${label}: a step in the same mode keeps what it wrote`);
        assert.deepEqual(depths(left[3]), [10, 10], `${label}: Relative to Fixed takes Fixed defaults`);
        assert.deepEqual(depths(left[4]), [bad, 5], `${label}: the next Fixed step keeps what it wrote`);
        assert.deepEqual(depths(left[5]), ['35', 0], `${label}: Fixed to Relative keeps numeric text, fills the junk`);
        assert.deepEqual(depths(result.script.right[0]), [10, 7], `${label}: a Fixed first step takes Fixed defaults`);
    }
});

test('a negative FM depth is a version 3 feature: versions 1 and 2 play it as 0, as they always did', () => {
    const step = (stamp, fmDepth) => ({
        stamp,
        message: { active: true, volume: 40, fmType: 'sine', fmDepth, fmFreq: 6 },
    });
    for (const version of [undefined, 1, 2, '2']) {
        const read = readScript(JSON.stringify({
            meta: version === undefined ? {} : { version },
            left: [
                step(0, -380),
                step(1000, '-5'),
                step(2000, 200),
                step(3000, 0),
                step(4000, '-5abc'),
                step(5000, [-7]),
            ],
            'pain-left': [{ stamp: 0, message: { fmDepth: -5 } }],
        }));
        assert.equal(read.ok, true, read.reason);
        // Judged as the page reads its field, with parseFloat: '-5abc' and [-7] play as -5 and -7
        assert.deepEqual(
            read.script.left.map((s) => s.message.fmDepth),
            [0, 0, 200, 0, 0, 0],
            `version ${version}`,
        );
        assert.equal(read.script['pain-left'][0].message.fmDepth, -5, 'a pain step is left alone');
    }
    const v3 = readScript(JSON.stringify({
        meta: { version: 3, amMode: 'fixed' },
        left: [step(0, -380), step(1000, '-5'), step(2000, 200)],
    }));
    assert.equal(v3.ok, true, v3.reason);
    assert.deepEqual(v3.script.left.map((s) => s.message.fmDepth), [-380, '-5', 200], 'version 3 keeps them');
});
