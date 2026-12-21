'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shuffled } = require('../playlistDriver.js');
const ElectronState = require('../electronState.js');

test('a shuffled playlist comes out in every order about as often', () => {
    const counts = {};
    const runs = 60000;
    for (let i = 0; i < runs; i++) {
        const order = shuffled(['a', 'b', 'c', 'd']).join('');
        counts[order] = (counts[order] || 0) + 1;
    }
    assert.equal(Object.keys(counts).length, 24);
    const expected = runs / 24;
    for (const n of Object.values(counts)) assert.ok(Math.abs(n - expected) < expected * 0.1, `${n} against ${expected}`);
});

test('a playlist whose session ID the player would refuse is not started', (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const state = new ElectronState({ dbPath: path.join(dir, 'state.sqlite3') });
    t.after(() => state.close());
    assert.equal(state.startPlaylistDriver({ sessId: 'jukebox', directory: dir, channels: ['left', 'right'] }), false);
});
