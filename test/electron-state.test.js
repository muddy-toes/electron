'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ElectronState = require('../electronState.js');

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
