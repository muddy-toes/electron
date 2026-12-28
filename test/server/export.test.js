'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ElectronState = require('../../server/electron-state.js');
const { readScript } = require('../../shared/script-reader.js');

const FIXTURES = path.join(__dirname, '..', 'fixtures');

function newState(t, config = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-export-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const state = new ElectronState({ dbPath: path.join(dir, 'state.sqlite3'), ...config });
    t.after(() => state.close());
    return state;
}

function insertStored(state, sessId, channel, stamp, message) {
    state.db.prepare(
        'INSERT INTO messages (sess_id, channel, stamp, message, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(sessId, channel, stamp, JSON.stringify(message), Date.now());
}

test('an all-Fixed session exports as the golden file', (t) => {
    t.mock.method(console, 'log', () => {});
    const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'export-fixed-v1-full.json'), 'utf8'));
    const state = newState(t);
    const sessId = 'goldenex1';
    state.initSessionData(sessId);

    // The golden session, stored as the server stores it: with sessId and amMode 'fixed'
    for (const [channelName, rows] of Object.entries(golden)) {
        if (channelName === 'meta') continue;
        for (const row of rows) {
            insertStored(state, sessId, channelName, row.stamp, {
                sessId,
                ...row.message,
                amMode: 'fixed',
            });
        }
    }

    const exported = state.getSessionMessages(sessId);
    assert.equal(exported, JSON.stringify(golden));
});

test('a version 1 export keeps stopAtTarget and amFollowsRamp and drops amMode fixed', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t);
    const sessId = 'v1extras01';
    state.initSessionData(sessId);
    insertStored(state, sessId, 'left', 0, {
        sessId,
        active: true,
        volume: 40,
        rampTarget: 20,
        rampRate: 10,
        stopAtTarget: true,
        amFollowsRamp: true,
        amMode: 'fixed',
    });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 1);
    const message = out.left[0].message;
    assert.equal(message.amMode, undefined);
    assert.equal(Object.hasOwn(message, 'amMode'), false);
    assert.equal(message.stopAtTarget, true);
    assert.equal(message.amFollowsRamp, true);
    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.script.left[0].message.stopAtTarget, true);
    assert.equal(read.script.left[0].message.amFollowsRamp, true);
});

test("a mixed session saves version 3 and reloads through the reader with every step's time and mode as stored", (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['Date'] });
    const state = newState(t);
    const sessId = 'mixed001';
    state.initSessionData(sessId);
    const advance = (ms) => t.mock.timers.tick(ms);

    // A Fixed row, then a Relative stretch
    state.storeLastMessage(sessId, 'left', { active: true, volume: 30 });
    advance(500);
    state.storeLastMessage(sessId, 'left', { active: true, volume: 40, amMode: 'relative' });
    advance(300);
    state.storeLastMessage(sessId, 'right', { active: true, volume: 20 });
    advance(200);
    state.storeLastMessage(sessId, 'left', { active: true, volume: 50, amMode: 'relative' });

    // Clear in the middle: the last left and right rows are kept at stamp 0
    state.clearLastMessages(sessId, { keepChannels: true });
    advance(100);
    state.storeLastMessage(sessId, 'left', { active: true, volume: 60, amMode: 'fixed' });
    advance(400);
    state.storeLastMessage(sessId, 'left', { active: false, volume: 60 });
    state.storeLastMessage(sessId, 'right', { active: true, volume: 35, amMode: 'relative' });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 3);
    assert.equal(out.meta.amMode, 'fixed');

    assert.deepEqual(out.left.map((row) => row.stamp), [0, 100, 500]);
    assert.deepEqual(out.left.map((row) => row.message.amMode), ['relative', undefined, undefined]);
    assert.deepEqual(out.right.map((row) => row.stamp), [0, 500]);
    assert.deepEqual(out.right.map((row) => row.message.amMode), [undefined, 'relative']);

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.deepEqual(read.script.left.map((step) => step.stamp), [0, 100, 500]);
    assert.deepEqual(read.script.left.map((step) => step.amMode), ['relative', 'fixed', 'fixed']);
    assert.deepEqual(read.script.left.map((step) => step.message.volume), [50, 60, 60]);
    assert.deepEqual(read.script.right.map((step) => step.stamp), [0, 500]);
    assert.deepEqual(read.script.right.map((step) => step.amMode), ['fixed', 'relative']);
    assert.deepEqual(read.script.right.map((step) => step.message.volume), [20, 35]);
});

test('meta.amMode is the instance mode', (t) => {
    t.mock.method(console, 'log', () => {});
    for (const instanceMode of ['fixed', 'relative']) {
        const state = newState(t, { amMode: instanceMode });
        const sessId = instanceMode === 'fixed' ? 'metafix001' : 'metarel001';
        state.initSessionData(sessId);
        state.setSessionFlag(sessId, 'driverName', `Driver ${instanceMode}`);
        state.setSessionFlag(sessId, 'driverComments', `Comments ${instanceMode}`);
        state.storeLastMessage(sessId, 'left', { active: true, volume: 40, amMode: 'relative' });

        const out = JSON.parse(state.getSessionMessages(sessId));
        assert.equal(out.meta.version, 3);
        assert.equal(out.meta.amMode, instanceMode);
        assert.equal(out.meta.driverName, `Driver ${instanceMode}`);
        assert.equal(out.meta.driverComments, `Comments ${instanceMode}`);
        assert.equal(out.meta.fileType, 'e l e c t r o n script');
    }
});

test('on a Relative instance, stored rows without amMode export as Fixed while Relative rows carry none', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t, { amMode: 'relative' });
    const sessId = 'f23rel001';
    state.initSessionData(sessId);
    state.storeLastMessage(sessId, 'left', { active: true, volume: 30 });
    state.storeLastMessage(sessId, 'left', { active: true, volume: 40, amMode: 'relative' });
    state.storeLastMessage(sessId, 'right', { active: true, volume: 20 });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 3);
    assert.equal(out.meta.amMode, 'relative');

    assert.equal(out.left[0].message.amMode, 'fixed');
    assert.equal(Object.hasOwn(out.left[1].message, 'amMode'), false);
    assert.equal(out.right[0].message.amMode, 'fixed');

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.deepEqual(read.script.left.map((step) => step.amMode), ['fixed', 'relative']);
    assert.deepEqual(read.script.right.map((step) => step.amMode), ['fixed']);
});

test('a Relative-stamped stop alone keeps a Fixed session at version 1', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t);
    const sessId = 'relstop001';
    state.initSessionData(sessId);
    state.storeLastMessage(sessId, 'left', { active: true, volume: 30 });
    state.storeLastMessage(sessId, 'left', { active: false, volume: 30, amMode: 'relative' });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 1);
    assert.equal(Object.hasOwn(out.meta, 'amMode'), false);
    assert.equal(Object.hasOwn(out.left[0].message, 'amMode'), false);
    assert.equal(out.left[1].message.active, false);
    assert.equal(out.left[1].message.amMode, 'relative');

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.meta.version, 1);
    assert.deepEqual(read.script.left.map((step) => step.amMode), ['fixed', 'fixed']);
});

test('a version 3 export floors a negative stored delta, so the reader loads its stamps in order', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t);
    const sessId = 'negdelta01';
    state.initSessionData(sessId);

    // A recording made across a backward wall-clock step stores a negative delta
    insertStored(state, sessId, 'left', 0, { sessId, active: true, volume: 30 });
    insertStored(state, sessId, 'left', 5000, { sessId, active: true, volume: 40, amMode: 'relative' });
    insertStored(state, sessId, 'left', -3000, { sessId, active: true, volume: 50 });
    insertStored(state, sessId, 'right', 0, { sessId, active: true, volume: 20 });
    insertStored(state, sessId, 'right', -250, { sessId, active: true, volume: 25 });
    insertStored(state, sessId, 'right', 750, { sessId, active: true, volume: 35 });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 3);
    assert.deepEqual(out.left.map((row) => row.stamp), [0, 5000, 5000]);
    assert.deepEqual(out.right.map((row) => row.stamp), [0, 0, 750]);

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.deepEqual(read.script.left.map((step) => step.stamp), [0, 5000, 5000]);
    assert.deepEqual(read.script.left.map((step) => step.amMode), ['fixed', 'relative', 'fixed']);
    assert.deepEqual(read.script.right.map((step) => step.stamp), [0, 0, 750]);
});

test('a row whose stored amMode is unknown counts as Fixed, so an otherwise Fixed session stays version 1', (t) => {
    t.mock.method(console, 'log', () => {});
    for (const instanceMode of ['fixed', 'relative']) {
        const state = newState(t, { amMode: instanceMode });
        const sessId = `bogus${instanceMode.slice(0, 3)}01`;
        state.initSessionData(sessId);
        insertStored(state, sessId, 'left', 0, { sessId, active: true, volume: 30, amMode: 'fixed' });
        insertStored(state, sessId, 'left', 300, { sessId, active: true, volume: 40, amMode: 'bogus' });
        insertStored(state, sessId, 'right', 0, { sessId, active: true, volume: 20 });

        const exported = state.getSessionMessages(sessId);
        const out = JSON.parse(exported);
        assert.equal(out.meta.version, 1);
        assert.equal(Object.hasOwn(out.meta, 'amMode'), false);
        assert.deepEqual(out.left.map((row) => row.stamp), [0, 300]);

        const read = readScript(exported);
        assert.equal(read.ok, true, read.reason);
        assert.deepEqual(read.script.left.map((step) => step.amMode), ['fixed', 'fixed']);
        assert.deepEqual(read.script.left.map((step) => step.message.volume), [30, 40]);
    }
});

test('a row whose stored amMode is unknown is written as Fixed in a version 3 export', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t, { amMode: 'relative' });
    const sessId = 'bogusv3001';
    state.initSessionData(sessId);
    insertStored(state, sessId, 'left', 0, { sessId, active: true, volume: 30, amMode: 'relative' });
    insertStored(state, sessId, 'left', 300, { sessId, active: true, volume: 40, amMode: 'bogus' });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 3);
    assert.equal(out.left[1].message.amMode, 'fixed');

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
    assert.deepEqual(read.script.left.map((step) => step.amMode), ['relative', 'fixed']);
});

test('on a Relative instance, pain and bottle steps in a version 3 export carry no amMode, exactly as stored', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t, { amMode: 'relative' });
    const sessId = 'painbtl001';
    state.initSessionData(sessId);
    const pain = { volume: 10, numberOfShocks: 2 };
    const bottle = { bottleDuration: 5 };
    insertStored(state, sessId, 'left', 0, { sessId, active: true, volume: 30 });
    insertStored(state, sessId, 'left', 400, { sessId, active: true, volume: 40, amMode: 'relative' });
    insertStored(state, sessId, 'pain-left', 0, { sessId, ...pain });
    insertStored(state, sessId, 'pain-right', 0, { sessId, ...pain });
    insertStored(state, sessId, 'pain-right', 700, { sessId, ...pain, volume: 12 });
    insertStored(state, sessId, 'bottle', 0, { sessId, ...bottle });
    insertStored(state, sessId, 'bottle', 1200, { sessId, bottleDuration: 6 });

    const exported = state.getSessionMessages(sessId);
    const out = JSON.parse(exported);
    assert.equal(out.meta.version, 3);
    assert.equal(out.meta.amMode, 'relative');
    assert.equal(out.left[0].message.amMode, 'fixed');

    assert.deepEqual(out['pain-left'], [{ stamp: 0, message: pain }]);
    assert.deepEqual(out['pain-right'], [
        { stamp: 0, message: pain },
        { stamp: 700, message: { ...pain, volume: 12 } },
    ]);
    assert.deepEqual(out.bottle, [{ stamp: 0, message: bottle }, { stamp: 1200, message: { bottleDuration: 6 } }]);
    for (const channel of ['pain-left', 'pain-right', 'bottle']) {
        for (const row of out[channel]) assert.equal(Object.hasOwn(row.message, 'amMode'), false);
    }

    const read = readScript(exported);
    assert.equal(read.ok, true, read.reason);
});

test('a Fixed session that played a negative FM depth saves as version 3, every step in Fixed', (t) => {
    t.mock.method(console, 'log', () => {});
    for (const instanceMode of ['fixed', 'relative']) {
        const state = newState(t, { amMode: instanceMode });
        const sessId = `negfm${instanceMode}`;
        state.initSessionData(sessId);
        insertStored(state, sessId, 'left', 0, {
            sessId,
            active: true,
            volume: 40,
            fmType: 'sine',
            fmDepth: 200,
            fmFreq: 6,
            amMode: 'fixed',
        });
        insertStored(state, sessId, 'left', 1000, {
            sessId,
            active: true,
            volume: 40,
            fmType: 'sine',
            fmDepth: -380,
            fmFreq: 6,
            amMode: 'fixed',
        });

        const exported = state.getSessionMessages(sessId);
        const out = JSON.parse(exported);
        assert.equal(out.meta.version, 3, instanceMode);
        assert.equal(out.meta.amMode, instanceMode);
        assert.deepEqual(out.left.map((s) => s.stamp), [0, 1000], `${instanceMode}: absolute stamps`);
        const read = readScript(exported);
        assert.equal(read.ok, true, read.reason);
        assert.deepEqual(read.script.left.map((s) => [s.amMode, s.message.fmDepth]), [['fixed', 200], ['fixed', -380]]);
    }
});

test('a negative FM depth on a stop alone does not make a session version 3', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = newState(t);
    const sessId = 'negfmstop1';
    state.initSessionData(sessId);
    insertStored(state, sessId, 'left', 0, { sessId, active: true, volume: 40, fmDepth: 200, amMode: 'fixed' });
    insertStored(state, sessId, 'left', 1000, { sessId, active: false, fmDepth: -380, amMode: 'fixed' });
    assert.equal(JSON.parse(state.getSessionMessages(sessId)).meta.version, 1);
});
