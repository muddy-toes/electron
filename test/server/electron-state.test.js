'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ElectronState = require('../../server/electron-state.js');

// A database file of its own, deleted after the test. ElectronState resolves its path,
// so ':memory:' would be a file named so in the working directory.
function tempDbPath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-db-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'state.sqlite3');
}

test('saved sessions older than savedSessionsDays are deleted at startup, newer ones kept', (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-saved-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const old = path.join(dir, 'old0000001.json');
    const recent = path.join(dir, 'new0000001.json');
    fs.writeFileSync(old, '{}');
    fs.writeFileSync(recent, '{}');
    const fourDaysAgo = new Date(Date.now() - 4 * 86400000);
    fs.utimesSync(old, fourDaysAgo, fourDaysAgo);

    const state = new ElectronState({ dbPath: tempDbPath(t), savedSessionsPath: dir, savedSessionsDays: 3 });
    t.after(() => state.close());
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(recent), true);
});

test('a stored message and its stamps are written together', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = new ElectronState({ dbPath: tempDbPath(t) });
    t.after(() => state.close());
    state.initSessionData('txcheck001');
    state.storeLastMessage('txcheck001', 'left', { active: true, volume: 40 });
    assert.equal(state.getLastMessage('txcheck001', 'left').message.volume, 40);
});

test('a session ends without a saved file when nothing was recorded since its steps were cleared', async (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-saved-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const state = new ElectronState({ dbPath: tempDbPath(t), savedSessionsPath: dir });
    t.after(() => state.close());
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));

    // A script ran and ended: only the kept channels remain
    state.initSessionData('emptyrec01');
    await later();
    state.storeLastMessage('emptyrec01', 'left', { active: true, volume: 40 });
    state.storeLastMessage('emptyrec01', 'right', { active: true, volume: 30 });
    state.clearLastMessages('emptyrec01', { keepChannels: true });
    state.endSession('emptyrec01');
    assert.deepEqual(fs.readdirSync(dir), []);

    // The driver drove after the clear: that is saved
    state.initSessionData('fullrec001');
    await later();
    state.storeLastMessage('fullrec001', 'left', { active: true, volume: 40 });
    state.clearLastMessages('fullrec001', { keepChannels: true });
    await later();
    state.storeLastMessage('fullrec001', 'left', { active: true, volume: 60 });
    state.endSession('fullrec001');
    assert.deepEqual(fs.readdirSync(dir), ['fullrec001.json']);
});

test('a recording keeps its Pro Mode fields when a step pulses with a zero attack', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = new ElectronState({ dbPath: tempDbPath(t) });
    t.after(() => state.close());
    state.initSessionData('pulse00001');
    state.storeLastMessage('pulse00001', 'left', {
        active: true,
        volume: 40,
        amType2: 'none',
        tOn: 1,
        tOff: 1,
        tAtt: 0,
    });

    const exported = JSON.parse(state.getSessionMessages('pulse00001'));
    const msg = exported.left[0].message;
    assert.deepEqual([msg.tOn, msg.tOff, msg.tAtt], [1, 1, 0]);
});

test('a recording strips its Pro Mode fields when the only values are the neutral ones', (t) => {
    t.mock.method(console, 'log', () => {});
    const state = new ElectronState({ dbPath: tempDbPath(t) });
    t.after(() => state.close());
    state.initSessionData('neutral001');
    state.storeLastMessage('neutral001', 'left', {
        active: true,
        volume: 40,
        amType2: 'none',
        tOn: 0.1,
        tOff: 0,
        tAtt: 0.1,
    });

    const exported = JSON.parse(state.getSessionMessages('neutral001'));
    const msg = exported.left[0].message;
    assert.equal('tOn' in msg, false);
    assert.equal('tOff' in msg, false);
    assert.equal('tAtt' in msg, false);
});
