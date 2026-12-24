'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { shuffled } = require('../../server/playlist-driver.js');
const ElectronState = require('../../server/electron-state.js');
const socketHandler = require('../../server/socket-handler.js');
const { FakeSocket } = require('../helpers/fake-socket.js');

test('a shuffled playlist comes out in every order about as often', () => {
    const counts = {};
    const runs = 60000;
    for (let i = 0; i < runs; i++) {
        const order = shuffled(['a', 'b', 'c', 'd']).join('');
        counts[order] = (counts[order] || 0) + 1;
    }
    assert.equal(Object.keys(counts).length, 24);
    const expected = runs / 24;
    for (const n of Object.values(counts)) {
        assert.ok(Math.abs(n - expected) < expected * 0.1, `${n} against ${expected}`);
    }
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
    for (const [name, script] of Object.entries(files)) {
        fs.writeFileSync(path.join(filesDir, name), JSON.stringify(script));
    }
    const state = new ElectronState({ dbPath: path.join(dir, 'state.sqlite3') });
    t.after(() => {
        state.endSession('jukebox001');
        state.close();
    });
    state.startPlaylistDriver({
        sessId: 'jukebox001',
        directory: filesDir,
        channels: ['left', 'right', 'pain-left', 'pain-right', 'bottle'],
    });
    const rider = new FakeSocket('rider');
    socketHandler(state)(rider);
    rider.receive('registerRider', { sessId: 'jukebox001' });
    return { state, rider };
}

test("a playlist file's steps reach riders cleaned, as a driver's do", (t) => {
    const { rider } = playlistSession(t, {
        'shared.json': {
            meta: { version: 2 },
            left: [{ stamp: 0, message: { active: true, volume: 400, freq: '5', amType: 'evil', extra: 'x' } }],
            'pain-left': [{ stamp: 0, message: { volume: 5 } }],
            'pain-right': [{
                stamp: 0,
                message: { volume: 5, frequency: 500, numberOfShocks: 1e7, shockDuration: 1, timeBetweenShocks: 1 },
            }],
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
            left: [
                { stamp: 0, message: { active: true, volume: 10 } },
                { stamp: 3000, message: { active: true, volume: 20 } },
            ],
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

// --- playing files ---------------------------------------------------------

const PlaylistDriver = require('../../server/playlist-driver.js');

// A session as the playlist driver sees it, with riders that keep what they are sent
function fakeSession(riderCount = 1) {
    const sent = [];
    const flags = {};
    const state = {
        riders: [],
        cleared: 0,
        getRiderSockets() {
            return this.riders;
        },
        // A playlist session has no driver page, and its riders declare no modes
        getDriverSocket: () => undefined,
        declaredModesBySocket: new WeakMap(),
        declaredModes: ElectronState.prototype.declaredModes,
        declareModes: ElectronState.prototype.declareModes,
        emitChannel: ElectronState.prototype.emitChannel,
        clearLastMessages() {
            this.cleared++;
        },
        setSessionFlag(sessId, key, value) {
            flags[key] = value;
        },
        getSessionFlags() {
            return { ...flags };
        },
        storeLastMessage() {},
        forRiders: (message) => ({ ...message }),
        getVerbose: () => false,
    };
    state.riders = Array.from({ length: riderCount }, (_, index) => {
        const rider = new FakeSocket(`rider-${index}`);
        const emit = rider.emit.bind(rider);
        rider.emit = (event, data) => {
            sent.push({ event, data });
            emit(event, data);
        };
        return rider;
    });
    // What the first rider was sent, without the flags
    const steps = () => sent.filter((s) => s.event !== 'updateFlags' && state.riders.length > 0);
    return { state, sent, flags, steps };
}

// Moves the clock in the driver's own steps: Node's fake Date jumps to the end of a
// tick before running its timers, so a long tick would show every timer the same time
function advance(t, ms) {
    for (let i = 0; i < ms / 250; i++) t.mock.timers.tick(250);
}

// A folder holding one file, so the playlist's order is not left to chance
function playlistWith(t, name, content) {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const driver = new PlaylistDriver('jukebox001', { directory: dir, channels: ['left', 'right', 'bottle'] });
    t.after(() => clearInterval(driver.intervalId));
    return driver;
}

test("a script's steps reach the riders at their times, with the file and its driver as flags", (t) => {
    const driver = playlistWith(t, 'evening.json', {
        meta: { version: 2, driverName: 'DJ <Night>' },
        left: [
            { stamp: 0, message: { active: true, volume: 40 } },
            { stamp: 1000, message: { active: true, volume: 60 } },
        ],
        right: [{ stamp: 500, message: { active: true, volume: 30 } }],
        bottle: [{ stamp: 750, message: { bottleDuration: 20 } }],
    });
    const session = fakeSession();
    driver.run(session.state);

    t.mock.timers.tick(250); // loads the file
    assert.equal(session.flags.filePlaying, 'evening.json');
    assert.equal(session.flags.fileDriver, 'DJ Night');
    assert.equal(session.flags.proMode, false);
    assert.equal(session.state.cleared, 1);

    t.mock.timers.tick(250);
    // amDepth and amDepth2 come from modeDefaults('fixed'), filled in for a first step that omits its depths
    assert.deepEqual(session.steps().map((s) => [s.event, s.data]), [
        ['left', { active: true, volume: 40, amDepth: 10, amDepth2: 10 }],
    ]);
    t.mock.timers.tick(1000);
    assert.deepEqual(session.steps().map((s) => [s.event, s.data]), [
        ['left', { active: true, volume: 40, amDepth: 10, amDepth2: 10 }],
        ['right', { active: true, volume: 30, amDepth: 10, amDepth2: 10 }],
        ['bottle', { bottleDuration: 20 }],
        ['left', { active: true, volume: 60 }],
    ]);

    // The tick after its last step loads the next file, here the same one, which starts over
    assert.equal(session.state.cleared, 2);
    t.mock.timers.tick(250);
    assert.deepEqual(session.steps().at(-1), {
        event: 'left',
        data: { active: true, volume: 40, amDepth: 10, amDepth2: 10 },
    });
});

test('a playlist file that pulses with a zero attack turns Pro Mode on', (t) => {
    const driver = playlistWith(t, 'pulse.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: { active: true, volume: 40, amType2: 'none', tOn: 1, tOff: 1, tAtt: 0 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(250);
    assert.equal(session.flags.proMode, true);
});

test('a script of the first version, each stamp counted from the step before, plays at the same times', (t) => {
    const driver = playlistWith(t, 'old.json', {
        left: [
            { stamp: 500, message: { active: true, volume: 10 } },
            { stamp: 500, message: { active: true, volume: 20 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(250); // loads the file; the first step is at 500, so it starts at 0
    t.mock.timers.tick(500);
    assert.deepEqual(session.steps().map((s) => s.data.volume), [10]);
    t.mock.timers.tick(500);
    assert.deepEqual(session.steps().map((s) => s.data.volume), [10, 20]);
});

test('with no riders the script waits; back within a minute it resumes, after longer a new file starts', (t) => {
    const driver = playlistWith(t, 'long.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: { active: true, volume: 10 } },
            { stamp: 120000, message: { active: true, volume: 90 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(500);
    assert.equal(session.steps().length, 1);
    assert.equal(session.state.cleared, 1);

    const riders = session.state.riders;
    session.state.riders = [];
    advance(t, 30000);
    session.state.riders = riders;
    t.mock.timers.tick(250);
    assert.equal(session.state.cleared, 1, 'resumed the same file');

    session.state.riders = [];
    advance(t, 61000);
    session.state.riders = riders;
    t.mock.timers.tick(250);
    assert.equal(session.state.cleared, 2, 'started a new file');
});

test('a file that cannot be played is skipped, and the playlist carries on', (t) => {
    for (
        const [name, content] of [
            ['broken.json', '{ not json'],
            ['null.json', 'null'],
            ['future.json', { meta: { version: 3 }, left: [{ stamp: 0, message: { active: true, volume: 5 } }] }],
        ]
    ) {
        t.mock.timers.reset();
        const driver = playlistWith(t, name, content);
        const session = fakeSession();
        driver.run(session.state);
        assert.doesNotThrow(() => t.mock.timers.tick(2000), name);
        // None of its steps play: each time it is refused, the channels are stopped
        const steps = session.steps();
        assert.ok(steps.length > 0, name);
        for (const step of steps) {
            assert.ok(['left', 'right'].includes(step.event), name);
            assert.deepEqual(step.data, { active: false }, name);
        }
        clearInterval(driver.intervalId);
    }
});

test('a file whose driver name or comments are not text plays, with no driver shown', (t) => {
    for (const value of [5, false, 0, {}, null]) {
        t.mock.timers.reset();
        const driver = playlistWith(t, 'named.json', {
            meta: { driverName: value, driverComments: value },
            left: [{ stamp: 0, message: { active: true, volume: 5 } }],
        });
        const session = fakeSession();
        driver.run(session.state);
        t.mock.timers.tick(500);
        const label = JSON.stringify(value);
        assert.equal(session.flags.filePlaying, 'named.json', label);
        assert.equal(session.flags.fileDriver, '', label);
        assert.deepEqual(
            session.steps().map((s) => [s.event, s.data]),
            [['left', { active: true, volume: 5, amDepth: 10, amDepth2: 10 }]],
            label,
        );
        clearInterval(driver.intervalId);
    }
});

// What the playlist logged, as it would be printed
function logged() {
    return console.log.mock.calls.map((call) => util.format(...call.arguments));
}

test('a Relative file or a file with a Relative step plays in its own mode', (t) => {
    const relativeSteps = [
        { stamp: 0, message: { active: true, volume: 40, amType: 'sine', amDepth: -30, amFreq: 2 } },
        { stamp: 500, message: { active: true, volume: 50 } },
    ];
    const cases = [
        {
            name: 'relative.json',
            content: { meta: { version: 3, amMode: 'relative' }, left: relativeSteps },
            modes: ['relative', 'relative'],
        },
        {
            name: 'one-relative.json',
            content: {
                meta: { version: 3, amMode: 'fixed' },
                left: [
                    { stamp: 0, message: { active: true, volume: 20 } },
                    { stamp: 500, message: { active: true, volume: 50 }, amMode: 'relative' },
                ],
            },
            modes: [undefined, 'relative'],
        },
    ];
    for (const { name, content, modes } of cases) {
        t.mock.timers.reset();
        const driver = playlistWith(t, name, content);
        const session = fakeSession();
        session.state.riders.forEach((rider) => session.state.declareModes(rider, ['fixed', 'relative']));
        driver.run(session.state);
        t.mock.timers.tick(750);
        assert.equal(session.flags.filePlaying, name);
        const lefts = session.steps().filter((s) => s.event === 'left').map((s) => s.data);
        assert.equal(lefts.length, 2, name);
        assert.deepEqual(lefts.map((m) => m.amMode), modes, name);
        assert.ok(!logged().some((line) => line.includes(`Refusing file "${name}"`)), name);
        clearInterval(driver.intervalId);
    }
});

test('a version 3 file whose steps are all Fixed plays as a version 2 file does', (t) => {
    const driver = playlistWith(t, 'fixed-v3.json', {
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: { active: true, volume: 40 } },
            { stamp: 500, message: { active: true, volume: 50 }, amMode: 'fixed' },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(250); // loads the file
    assert.equal(session.flags.filePlaying, 'fixed-v3.json');
    t.mock.timers.tick(500);
    assert.deepEqual(session.steps().map((s) => [s.event, s.data]), [
        ['left', { active: true, volume: 40, amDepth: 10, amDepth2: 10 }],
        ['left', { active: true, volume: 50 }],
    ]);
    assert.ok(!logged().some((line) => line.includes('Refusing file')));
});

test("a refused or unreadable file's name and reason are logged escaped, with no raw newline or escape code", (t) => {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // A parse error quotes the file's content, newline and escape code included
    fs.writeFileSync(path.join(dir, 'bad\n\u001b[31m.json'), '{"a":\n\u001b[31m}');
    // A folder cannot be read as a file, so its name reaches the error path
    fs.mkdirSync(path.join(dir, 'folder\n\u001b[31m.json'));
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
    const driver = new PlaylistDriver('jukebox001', { directory: dir, channels: ['left', 'right'] });
    t.after(() => clearInterval(driver.intervalId));
    driver.run(fakeSession().state);
    t.mock.timers.tick(1000);

    const lines = logged();
    const refused = lines.filter((line) => line.includes('Refusing file'));
    const failed = lines.filter((line) => line.includes('Error parsing file'));
    assert.ok(refused.length > 0, 'the bad file was refused');
    assert.ok(failed.length > 0, 'the folder failed to read');
    assert.ok(
        refused.some((line) => line.includes('invalid JSON') && line.includes('\\n') && line.includes('\\u001b')),
    );
    for (const line of lines) {
        assert.ok(!line.includes('\n'), `a raw newline in ${JSON.stringify(line)}`);
        assert.ok(!line.includes('\u001b'), `a raw escape in ${JSON.stringify(line)}`);
    }
});

test("a refusal reason and a file's name are capped at 200 characters in the log", (t) => {
    const { logText } = require('../../server/playlist-driver.js');
    const reason = `invalid JSON: ${'x\n'.repeat(500)}`;
    assert.equal(logText(reason), JSON.stringify(reason.slice(0, 200)));
    assert.equal(JSON.parse(logText(reason)).length, 200);
    // Anything at all is logged as text, even a value whose own conversion throws
    assert.equal(logText(null), '""');
    assert.equal(
        logText({
            toString: () => {
                throw new Error('no');
            },
        }),
        '"object"',
    );

    const name = `${'n'.repeat(240)}.json`;
    const driver = playlistWith(t, name, '{ not json');
    driver.run(fakeSession().state);
    t.mock.timers.tick(250);
    const [line] = logged().filter((l) => l.includes('Refusing file'));
    assert.ok(line.includes(`Refusing file ${JSON.stringify(name.slice(0, 200))}: "invalid JSON`), line);
});

test('a step with no message plays as a stopped channel, as any step whose message is not an object', (t) => {
    const driver = playlistWith(t, 'gap.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: null },
            { stamp: 1000, message: { active: true, volume: 40 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(250); // loads the file
    assert.equal(session.flags.filePlaying, 'gap.json');
    t.mock.timers.tick(250);
    assert.deepEqual(session.steps().map((s) => [s.event, s.data]), [
        ['left', { active: false, amDepth: 10, amDepth2: 10 }],
    ]);
    t.mock.timers.tick(1000);
    assert.deepEqual(session.steps().map((s) => [s.event, s.data]), [
        ['left', { active: false, amDepth: 10, amDepth2: 10 }],
        ['left', { active: true, volume: 40 }],
    ]);
    clearInterval(driver.intervalId);
});

test('a step at 99.7% of a playlist file plays, and the file ends after the last step', (t) => {
    const driver = playlistWith(t, 'almost.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: { active: true, volume: 10 } },
            { stamp: 49850, message: { active: true, volume: 20 } },
        ],
        right: [{ stamp: 50000, message: { active: true, volume: 30 } }],
    });
    const session = fakeSession();
    driver.run(session.state);
    advance(t, 50000); // the load tick, then scriptTimer at 49750
    assert.equal(session.state.cleared, 1, 'still playing, not restarted');
    assert.ok(!session.steps().some((s) => s.data.volume === 20), 'the 99.7% step is not due yet');

    advance(t, 250); // scriptTimer 50000
    assert.ok(
        session.steps().some((s) => s.event === 'left' && s.data.volume === 20),
        'the step at 99.7% played',
    );
    assert.equal(
        session.steps().filter((s) => s.event === 'right').at(-1).data.volume,
        30,
        'the last step played',
    );
    assert.equal(session.state.cleared, 1, 'the file has not been replaced yet');

    advance(t, 250);
    assert.equal(session.state.cleared, 2, 'the next file started after the last step');
});

test('a playlist file whose first step is at 60 s ends within 1 s of its last step at 120 s', (t) => {
    const driver = playlistWith(t, 'late.json', {
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: { active: true, volume: 10 } },
            { stamp: 120000, message: { active: true, volume: 20 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    t.mock.timers.tick(250); // loads the file, scriptTimer at 59000
    const volumes = () => session.steps().filter((s) => s.event === 'left').map((s) => s.data.volume);
    assert.equal(session.state.cleared, 1);

    advance(t, 60750); // scriptTimer at 119750
    assert.deepEqual(volumes(), [10], 'the first step played, the last is not due yet');
    assert.equal(session.state.cleared, 1, 'still playing before the last step');

    advance(t, 250); // scriptTimer at 120000
    assert.deepEqual(volumes(), [10, 20], 'the last step played');
    assert.equal(session.state.cleared, 1, 'still this file');

    advance(t, 1000); // the next file loads within 1 s of the last step
    assert.equal(session.state.cleared, 2, 'the next file started within 1 s of the last step');
});

test('a one-step playlist file still ends promptly', (t) => {
    const driver = playlistWith(t, 'one.json', {
        meta: { version: 2 },
        left: [{ stamp: 0, message: { active: true, volume: 25 } }],
    });
    const session = fakeSession();
    driver.run(session.state);
    advance(t, 250); // load
    assert.equal(session.flags.filePlaying, 'one.json');
    assert.equal(session.state.cleared, 1);

    advance(t, 250); // the step plays, and the duration of 0 ends the file
    assert.equal(session.steps().at(-1).data.volume, 25);
    assert.equal(session.state.cleared, 1);

    advance(t, 250); // the next file starts
    assert.equal(session.state.cleared, 2);
});

test('steps queued on one channel at the end of a playlist file all play, and the file then ends', (t) => {
    const driver = playlistWith(t, 'backlog.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: { active: true, volume: 10 } },
            { stamp: 49800, message: { active: true, volume: 20 } },
            { stamp: 49900, message: { active: true, volume: 21 } },
            { stamp: 50000, message: { active: true, volume: 22 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    advance(t, 50250); // the load tick, then scriptTimer at 50000
    const volumes = () => session.steps().filter((s) => s.event === 'left').map((s) => s.data.volume);
    assert.deepEqual(volumes(), [10, 20]);
    assert.equal(session.state.cleared, 1, 'still playing, not restarted');

    advance(t, 500); // one step a tick
    assert.deepEqual(volumes(), [10, 20, 21, 22], 'every step played');
    assert.equal(session.state.cleared, 1, 'the file has not been replaced yet');

    advance(t, 250); // nothing left due: the file ends
    advance(t, 250);
    assert.equal(session.state.cleared, 2, 'the next file started promptly after the last step');
    assert.deepEqual(volumes().slice(0, 4), [10, 20, 21, 22]);
});

test('a playlist file whose steps are all at stamp 0 plays each of them, and then ends', (t) => {
    const driver = playlistWith(t, 'instant.json', {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: { active: true, volume: 10 } },
            { stamp: 0, message: { active: true, volume: 11 } },
            { stamp: 0, message: { active: true, volume: 12 } },
        ],
    });
    const session = fakeSession();
    driver.run(session.state);
    advance(t, 250); // load
    const volumes = () => session.steps().filter((s) => s.event === 'left').map((s) => s.data.volume);

    advance(t, 750); // one step a tick
    assert.deepEqual(volumes(), [10, 11, 12], 'every step played');
    assert.equal(session.state.cleared, 1, 'the file has not been replaced yet');

    advance(t, 250); // nothing left due: the file ends
    advance(t, 250);
    assert.equal(session.state.cleared, 2, 'the next file started promptly after the last step');
});
