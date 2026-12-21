'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { shuffled } = require('../server/playlist-driver.js');
const ElectronState = require('../server/electron-state.js');
const socketHandler = require('../server/socket-handler.js');
const { FakeSocket } = require('./fake-socket.js');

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

// A playlist session in a temp directory holding these files, with one rider, its
// timers run by the test
function playlistSession(t, files) {
    t.mock.method(console, 'log', () => {});
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // The files in a folder of their own: the database's would be played too
    const filesDir = path.join(dir, 'files');
    fs.mkdirSync(filesDir);
    for (const [name, script] of Object.entries(files)) fs.writeFileSync(path.join(filesDir, name), JSON.stringify(script));
    const state = new ElectronState({ dbPath: path.join(dir, 'state.sqlite3') });
    t.after(() => {
        state.endSession('jukebox001');
        state.close();
    });
    state.startPlaylistDriver({ sessId: 'jukebox001', directory: filesDir, channels: ['left', 'right', 'pain-left', 'pain-right', 'bottle'] });
    const rider = new FakeSocket('rider');
    socketHandler(state)(rider);
    rider.receive('registerRider', { sessId: 'jukebox001' });
    return { state, rider };
}

test('a playlist file\'s steps reach riders cleaned, as a driver\'s do', (t) => {
    const { rider } = playlistSession(t, {
        'shared.json': {
            meta: { version: 2 },
            left: [{ stamp: 0, message: { active: true, volume: 400, freq: '5', amType: 'evil', extra: 'x' } }],
            'pain-left': [{ stamp: 0, message: { volume: 5 } }],
            'pain-right': [{ stamp: 0, message: { volume: 5, frequency: 500, numberOfShocks: 1e7, shockDuration: 1, timeBetweenShocks: 1 } }],
            // As a recording holds it, and as a file written by hand may (a second
            // apart: a channel plays one step a tick)
            bottle: [{ stamp: 0, message: { bottleDuration: 5000 } }, { stamp: 1000, bottleDuration: 4000 }],
        },
    });
    t.mock.timers.tick(1500);
    const [left] = rider.sentNamed('left');
    assert.equal(left.volume, 100);
    assert.equal(left.freq, 10);
    assert.equal(left.amType, 'none');
    assert.ok(!('extra' in left));
    // A pain step missing its fields is dropped; one out of range is clamped
    assert.deepEqual(rider.sentNamed('pain-left'), []);
    const [pain] = rider.sentNamed('pain-right');
    assert.equal(pain.volume, 1);
    assert.equal(pain.numberOfShocks, 100);
    assert.deepEqual(rider.sentNamed('bottle'), [{ bottleDuration: 60 }, { bottleDuration: 60 }]);
});

test('a playlist file of a version not supported plays none of its steps', (t) => {
    // Skipped after a file played: its steps were played against that file's positions
    const { rider } = playlistSession(t, {
        'a-played.json': {
            meta: { version: 2 },
            left: [{ stamp: 0, message: { active: true, volume: 10 } }, { stamp: 3000, message: { active: true, volume: 20 } }],
        },
        'b-future.json': {
            meta: { version: 3 },
            left: [0, 1, 2, 3, 4].map((i) => ({ stamp: i * 100, message: { active: true, volume: 90 } })),
        },
    });
    t.mock.timers.tick(20000);
    const volumes = rider.sentNamed('left').map((m) => m.volume);
    assert.ok(volumes.length > 0);
    assert.ok(!volumes.includes(90), `played from the unsupported file: ${volumes}`);
});
