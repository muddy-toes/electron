'use strict';

// The playlist plays files in their own AM modes, stops a channel between files in
// different modes, and gives every rider and late joiner the same first-step defaults.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { formulaPeak, assertModeFadeBound, graphPeak } = require('../helpers/mode-bounds.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { FakeSocket } = require('../helpers/fake-socket.js');

function channel(fields) {
    return {
        active: true,
        volume: 50,
        freq: 500,
        amType: 'none',
        amDepth: 10,
        amFreq: 0,
        amType2: 'none',
        amDepth2: 10,
        amFreq2: 0,
        fmType: 'none',
        fmDepth: 10,
        fmFreq: 0,
        rampRate: 0,
        rampTarget: 50,
        freqRampRate: 0,
        tOn: 0.1,
        tOff: 0,
        tAtt: 0.1,
        ...fields,
    };
}

function relativeFile() {
    const step = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 });
    return {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: step },
            { stamp: 1000, message: step },
            { stamp: 300000, message: step },
        ],
    };
}

const SS4 = `<Session Creator="Someone" Name="Slow" Description="build" Channels="2">
  <Tracks>
    <Track Time="0,5">
      <Subtracks Length="2">
        <Subtrack Index="0">
          <Vol V="0,6" /><BF V="500" /><PAM_Act V="True" /><PAM_MD V="-40" /><PAM_MF V="2" />
        </Subtrack>
        <Subtrack Index="1">
          <Vol V="0,4" /><BF V="600" />
        </Subtrack>
      </Subtracks>
    </Track>
  </Tracks>
</Session>`;

const LONG_SS4 = `<Session Creator="Someone" Name="Slow" Description="build" Channels="2">
  <Tracks>
    <Track Time="10">
      <Subtracks Length="2">
        <Subtrack Index="0">
          <Vol V="0,6" /><BF V="500" /><PAM_Act V="True" /><PAM_MD V="-40" /><PAM_MF V="2" />
        </Subtrack>
        <Subtrack Index="1">
          <Vol V="0,4" /><BF V="600" />
        </Subtrack>
      </Subtracks>
    </Track>
  </Tracks>
</Session>`;

function fixedFile() {
    return {
        meta: { version: 2 },
        left: [
            { stamp: 0, message: channel({ volume: 40 }) },
            { stamp: 1000, message: channel({ volume: 45 }) },
        ],
        right: [
            { stamp: 0, message: channel({ volume: 30 }) },
            { stamp: 1000, message: channel({ volume: 35 }) },
        ],
    };
}

// A playlist session over a temp directory, with the playlist's order fixed by the test
function startPlaylist(t, { files, order, channels = ['left', 'right'], sessId = 'jukebox001', config } = {}) {
    t.mock.method(console, 'log', () => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-modes-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
    const server = joinServer(t, { config });
    assert.equal(server.state.startPlaylistDriver({ sessId, directory: dir, channels }), true);
    const driver = server.state.automatedDrivers[sessId];
    driver.playlist = [...(order ?? Object.keys(files))];
    driver.playlist_index = driver.playlist.length - 1;
    return { ...server, dir, sessId, driver };
}

function connect(server, id) {
    const socket = new FakeSocket(id);
    server(socket);
    return socket;
}

function joinRider(t, { state, server }, sessId, id, amModes = ['fixed', 'relative']) {
    const rider = connect(server, id);
    const received = [];
    const emit = rider.emit.bind(rider);
    rider.emit = (event, data) => {
        received.push([event, data]);
        emit(event, data);
    };
    rider.receive('registerRider', { sessId, amModes });
    return { rider, received };
}

test('every message the playlist emits from an SS4 file carries amMode relative', (t) => {
    const { state, server, sessId } = startPlaylist(t, {
        files: { 'slow.SmrtStm4': SS4 },
        order: ['slow.SmrtStm4'],
    });
    const { rider } = joinRider(t, { state, server }, sessId, 'rider-rel');
    t.mock.timers.tick(800);

    const lefts = rider.sentNamed('left');
    const rights = rider.sentNamed('right');
    assert.equal(lefts.length, 2, 'both tracks of the SS4 file reached the rider');
    assert.equal(rights.length, 2);
    for (const message of [...lefts, ...rights]) {
        assert.equal(message.amMode, 'relative');
    }
    assert.equal(lefts[0].volume, 30, 'table row 4: Vol is halved');
    assert.equal(lefts[0].amDepth, -40, 'table row 9: Relative depth keeps its sign');
    assert.equal(lefts[0].amType, 'sine', 'table row 8: AM is on only from PAM_Act');
    assert.equal(rights[0].volume, 20);
    assert.equal(rights[0].amType, 'none', 'table row 8: no PAM_Act means no AM');
});

test('a boundary between a Fixed file and an SS4 file stops the channel between them', (t) => {
    const { state, server, sessId } = startPlaylist(t, {
        files: { 'fixed.json': fixedFile(), 'slow.SmrtStm4': LONG_SS4 },
        order: ['fixed.json', 'slow.SmrtStm4'],
    });
    const { rider } = joinRider(t, { state, server }, sessId, 'rider-bound');
    t.mock.timers.tick(1500); // plays the Fixed file, then loads the SS4 file

    const before = rider.sentNamed('left');
    assert.deepEqual(before.at(-1), { active: false, amMode: 'fixed' });
    assert.deepEqual(state.getLastMessage(sessId, 'left').message, { active: false, amMode: 'fixed' });
    assert.deepEqual(rider.sentNamed('right').at(-1), { active: false, amMode: 'fixed' });
    assert.deepEqual(state.getLastMessage(sessId, 'right').message, { active: false, amMode: 'fixed' });

    t.mock.timers.tick(250); // the SS4 file's first step
    const lefts = rider.sentNamed('left');
    const stopIndex = lefts.findIndex((m) => m.active === false && m.amMode === 'fixed');
    const startIndex = lefts.findIndex((m) => m.active === true && m.amMode === 'relative');
    assert.ok(stopIndex >= 0 && startIndex > stopIndex, 'the stop is before the SS4 first step');
    assert.equal(state.getLastMessage(sessId, 'left').message.amMode, 'relative');
});

// A Relative file whose left channel plays one step, then stops a second later
function relativeStopFile() {
    return {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: channel({ volume: 50, amType: 'sine', amDepth: -40, amFreq: 2 }) },
            { stamp: 1000, message: { active: false } },
        ],
    };
}

// Watches a rider's disconnect, so a test can tell it was cut off
function watchDisconnect(rider) {
    const watched = { dropped: false };
    const originalDisconnect = rider.disconnect.bind(rider);
    rider.disconnect = (close) => {
        watched.dropped = close;
        originalDisconnect(close);
    };
    return watched;
}

// B and C each got every left message, in order: the Relative active step, then its stop
function assertKeptRidersGotEverything(B, C) {
    const lefts = B.rider.sentNamed('left');
    assert.equal(lefts.length, 2, JSON.stringify(lefts));
    assert.equal(lefts[0].active, true);
    assert.equal(lefts[0].amMode, 'relative');
    assert.equal(lefts[0].volume, 50);
    assert.equal(lefts[0].amDepth, -40);
    assert.equal(lefts[1].active, false);
    assert.equal(lefts[1].amMode, 'relative');
    assert.deepEqual(C.rider.sentNamed('left'), lefts);
}

test('riders [stale A, new B, new C] in a playlist session: a Relative stop reaches B and C; A is cut off', (t) => {
    const { state, server, sessId } = startPlaylist(t, {
        files: { 'relative.json': relativeStopFile() },
        order: ['relative.json'],
        channels: ['left'],
    });
    const B = joinRider(t, { state, server }, sessId, 'new-B');
    const C = joinRider(t, { state, server }, sessId, 'new-C');
    t.mock.timers.tick(500); // loads the file, and its first step reaches B and C

    // A joins after the first step, so the stop is the first Relative message it would get
    const A = joinRider(t, { state, server }, sessId, 'stale-A', []);
    const watched = watchDisconnect(A.rider);
    // A rides ahead of B and C: a cut-off that cost the riders after it the message would show
    const roster = state.getRiderSockets(sessId);
    roster.splice(0, roster.length, A.rider, B.rider, C.rider);
    assert.deepEqual(state.getRiderSockets(sessId), [A.rider, B.rider, C.rider]);
    assert.equal(watched.dropped, false);

    t.mock.timers.tick(750); // the Relative stop

    assertKeptRidersGotEverything(B, C);
    assert.deepEqual(A.rider.sentNamed('left'), []);
    assert.deepEqual(A.rider.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
    assert.equal(watched.dropped, true, 'the stale rider was cut off by the stop');
    assert.deepEqual(state.getRiderSockets(sessId), [B.rider, C.rider]);
});

test("riders [stale A, new B, new C] in a playlist session: A is cut off on the Relative file's first step", (t) => {
    const { state, server, sessId } = startPlaylist(t, {
        files: { 'relative.json': relativeStopFile() },
        order: ['relative.json'],
        channels: ['left'],
    });
    const A = joinRider(t, { state, server }, sessId, 'stale-A', []);
    const B = joinRider(t, { state, server }, sessId, 'new-B');
    const C = joinRider(t, { state, server }, sessId, 'new-C');
    const watched = watchDisconnect(A.rider);
    assert.deepEqual(state.getRiderSockets(sessId), [A.rider, B.rider, C.rider]);

    t.mock.timers.tick(500); // loads the file, then its first step
    assert.equal(watched.dropped, true, 'the stale rider was cut off by the first step');
    assert.deepEqual(state.getRiderSockets(sessId), [B.rider, C.rider]);

    t.mock.timers.tick(750); // the Relative stop

    assertKeptRidersGotEverything(B, C);
    assert.deepEqual(A.rider.sentNamed('left'), []);
    assert.deepEqual(A.rider.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
});

test('a playlist boundary on a rider page stays under the 0.5 s line', async (t) => {
    t.mock.method(console, 'log', () => {});
    const { join, advance, sessId } = startPlaylist(t, {
        files: { 'fixed.json': fixedFile(), 'relative.json': relativeFile() },
        order: ['fixed.json', 'relative.json'],
        channels: ['left'],
    });
    const rider = await loadPlayer({ mode: 'play', sessId });
    t.after(() => rider.close());
    rider.window.p5.prototype._isSafari = () => false;
    join(rider);
    advance(100);
    rider.$('#initialize-audio a').trigger('click');
    advance(100);

    let t0 = null;
    const receive = rider.socket.receive.bind(rider.socket);
    rider.socket.receive = (event, data) => {
        if (t0 === null && event === 'left' && data?.active === true && data.amMode === 'relative') {
            t0 = rider.clock.now;
        }
        receive(event, data);
    };
    for (let i = 0; i < 220 && t0 === null; i++) advance(10);
    assert.ok(t0 !== null, 'the rider received the Relative step after the boundary');

    const after = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2, amMode: 'relative' });
    assertModeFadeBound(rider, t0, formulaPeak('relative', after), {
        label: 'playlist boundary',
        duration: 1000,
    });
    assert.deepEqual(rider.errors, []);
});

test('after a Relative file, a Fixed first step omitting amDepth applies the Fixed default', async (t) => {
    t.mock.method(console, 'log', () => {});
    const fixedFirst = channel({ volume: 50, amType: 'sine', amFreq: 2 });
    delete fixedFirst.amDepth;
    delete fixedFirst.amDepth2;
    const fixed = {
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: fixedFirst },
            { stamp: 300000, message: fixedFirst },
        ],
    };
    const relativeStep = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 });
    const shortRelative = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: relativeStep },
            { stamp: 1000, message: relativeStep },
        ],
    };
    const { join, advance, sessId } = startPlaylist(t, {
        files: { 'relative.json': shortRelative, 'fixed.json': fixed },
        order: ['relative.json', 'fixed.json'],
        channels: ['left'],
    });

    const live = await loadPlayer({ mode: 'play', sessId });
    t.after(() => live.close());
    const liveLeft = [];
    const liveReceive = live.socket.receive.bind(live.socket);
    live.socket.receive = (event, data) => {
        if (event === 'left') liveLeft.push(structuredClone(data));
        liveReceive(event, data);
    };
    join(live);
    advance(100);
    live.$('#initialize-audio a').trigger('click');
    advance(100);
    advance(1600); // through the Relative file and the Fixed first step

    const liveFixed = liveLeft.filter((m) => m.active === true).at(-1);
    assert.ok(liveFixed, 'the live rider received the Fixed first step');
    assert.equal(Object.hasOwn(liveFixed, 'amDepth'), true, 'the stored step carries amDepth');
    assert.equal(liveFixed.amDepth, 10, "modeDefaults('fixed').amDepth");
    assert.equal(Number(live.$('#left-channel-column input[name="am-depth"]').val()), 10);

    const late = await loadPlayer({ mode: 'play', sessId });
    t.after(() => late.close());
    const lateLeft = [];
    const lateReceive = late.socket.receive.bind(late.socket);
    late.socket.receive = (event, data) => {
        if (event === 'left') lateLeft.push(structuredClone(data));
        lateReceive(event, data);
    };
    join(late);
    advance(100);
    late.$('#initialize-audio a').trigger('click');
    advance(100);

    const lateFixed = lateLeft.filter((m) => m.active === true).at(-1);
    assert.ok(lateFixed, 'the late rider received the stored Fixed step');
    assert.equal(Object.hasOwn(lateFixed, 'amDepth'), true, 'the stored step carries amDepth');
    assert.equal(lateFixed.amDepth, 10, "modeDefaults('fixed').amDepth");
    assert.equal(Number(late.$('#left-channel-column input[name="am-depth"]').val()), 10);
    assert.deepEqual(live.errors, []);
    assert.deepEqual(late.errors, []);
});

test('a file that throws mid-play, then files refused one after another, leave the channels stopped', (t) => {
    const step = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 });
    const shortRelative = {
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: step }, { stamp: 500, message: step }],
    };
    const throwing = {
        meta: { version: 3, amMode: 'relative' },
        left: [{ stamp: 0, message: step }, { stamp: 500, message: { ...step, volume: 41 } }],
    };
    const { state, server, sessId } = startPlaylist(t, {
        files: {
            'relative.json': shortRelative,
            'throws.json': throwing,
            'broken.json': '{ not json',
            'bad.SmrtStm4': '<Session Channels="3"><Tracks/></Session>',
            'future.json': { meta: { version: 99 }, left: [{ stamp: 0, message: step }] },
        },
        order: ['relative.json', 'throws.json', 'broken.json', 'bad.SmrtStm4', 'future.json'],
    });
    // Its second step throws as it is played, as a file the playlist cannot play might
    const store = state.storeLastMessage.bind(state);
    t.mock.method(state, 'storeLastMessage', (id, ch, message) => {
        if (message?.volume === 41) throw new Error('boom');
        return store(id, ch, message);
    });
    const { rider } = joinRider(t, { state, server }, sessId, 'rider-bad');
    const stopLeft = { active: false, amMode: 'relative' };
    // Nothing played on the right yet, so its stop is Fixed and carries no amMode
    const stopRight = { active: false };

    t.mock.timers.tick(750); // the Relative file plays both its steps
    assert.equal(rider.sentNamed('left').at(-1).active, true);
    t.mock.timers.tick(500); // the next file loads and plays its first step
    assert.equal(rider.sentNamed('left').at(-1).active, true);
    const leftsBefore = rider.sentNamed('left').length;
    const rightsBefore = rider.sentNamed('right').length;

    t.mock.timers.tick(250); // its second step throws
    assert.ok(
        console.log.mock.calls.some((call) => String(call.arguments[0]).includes('Error playing file')),
        'the throw was logged',
    );
    assert.deepEqual(rider.sentNamed('left').slice(leftsBefore), [stopLeft], 'left stopped at once');
    assert.deepEqual(rider.sentNamed('right').slice(rightsBefore), [stopRight], 'right stopped at once');

    for (const name of ['broken.json', 'bad.SmrtStm4', 'future.json']) {
        t.mock.timers.tick(250); // refused
        assert.deepEqual(rider.sentNamed('left').at(-1), stopLeft, name);
        assert.deepEqual(rider.sentNamed('right').at(-1), stopRight, name);
        assert.deepEqual(state.getLastMessage(sessId, 'left').message, stopLeft, name);
        assert.deepEqual(state.getLastMessage(sessId, 'right').message, stopRight, name);
    }
    assert.ok(
        rider.sentNamed('left').slice(leftsBefore).every((m) => m.active === false),
        'no step played after the throw',
    );

    const late = joinRider(t, { state, server }, sessId, 'rider-late');
    late.rider.receive('requestLast', { sessId });
    const lateLeft = late.rider.sentNamed('left');
    const lateRight = late.rider.sentNamed('right');
    assert.equal(lateLeft.length, 1);
    assert.equal(lateLeft[0].active, false, 'the late rider gets a stopped left channel');
    assert.equal(lateLeft[0].amMode, 'relative');
    assert.equal(lateRight.length, 1);
    assert.equal(lateRight[0].active, false, 'the late rider gets a stopped right channel');
    assert.equal(lateRight[0].amMode ?? 'fixed', 'fixed');
});

test('an SS4 file that fails to convert is logged and skipped, its window closed, and the next file plays', (t) => {
    const { JSDOM } = require('jsdom');
    const windowGetter = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window').get;
    const opened = [];
    const closed = new Set();
    t.mock.getter(JSDOM.prototype, 'window', function () {
        const window = windowGetter.call(this);
        if (!opened.includes(window)) {
            opened.push(window);
            const close = window.close.bind(window);
            window.close = () => {
                closed.add(window);
                close();
            };
        }
        return window;
    });

    const { state, server, sessId } = startPlaylist(t, {
        files: { 'bad.SmrtStm4': '<Session Channels="3"><Tracks/></Session>', 'good.json': fixedFile() },
        order: ['bad.SmrtStm4', 'good.json'],
    });
    const { rider } = joinRider(t, { state, server }, sessId, 'rider-ss4');

    t.mock.timers.tick(250); // the SS4 file is refused
    const refusals = console.log.mock.calls
        .map((call) => util.format(...call.arguments))
        .filter((line) => line.includes('Refusing file'));
    assert.equal(refusals.length, 1);
    assert.ok(refusals[0].includes('Refusing file "bad.SmrtStm4"'), refusals[0]);
    assert.equal(opened.length, 1, 'the conversion opened one window');
    assert.equal(closed.has(opened[0]), true, 'and closed it');
    assert.equal(state.automatedDrivers[sessId].lastNFiles.length, 0, 'the SS4 file was not played');

    t.mock.timers.tick(500); // the good file loads and plays its first step
    assert.deepEqual(
        rider.sentNamed('left').filter((m) => m.active === true).map((m) => m.volume),
        [40],
    );
    assert.deepEqual(
        rider.sentNamed('right').filter((m) => m.active === true).map((m) => m.volume),
        [30],
    );
    assert.equal(state.getSessionFlags(sessId).filePlaying, 'good.json');
    assert.equal(opened.length, 1, 'a JSON file opens no window');
});

test('a mid-file mode change that omits its AM depth sends the new mode default, as the script player plays it', async (t) => {
    const base = channel({ volume: 10, amType: 'sine', amFreq: 2, rampTarget: 10 });
    delete base.amDepth;
    delete base.amDepth2;
    const mixed = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { ...base, amDepth: 80 } },
            { stamp: 3000, amMode: 'fixed', message: { ...base } },
            { stamp: 300000, amMode: 'fixed', message: { ...base } },
        ],
    };
    const { state, join, advance, sessId } = startPlaylist(t, {
        files: { 'mixed.json': mixed },
        order: ['mixed.json'],
        channels: ['left'],
    });
    const rider = await loadPlayer({ mode: 'play', sessId });
    t.after(() => rider.close());
    rider.window.p5.prototype._isSafari = () => false;
    const lefts = [];
    const receive = rider.socket.receive.bind(rider.socket);
    rider.socket.receive = (event, data) => {
        if (event === 'left') lefts.push(structuredClone(data));
        receive(event, data);
    };
    join(rider);
    advance(100);
    rider.$('#initialize-audio a').trigger('click');
    advance(2400);
    const channels = rider.module('/js/player/channels.js');
    assert.equal(channels.soundingMode('left'), 'relative');
    const before = graphPeak(rider, 'left');
    let after = 0;
    for (let ms = 0; ms < 3000; ms += 50) {
        advance(50);
        after = Math.max(after, graphPeak(rider, 'left'));
    }
    // A Fixed message goes unstamped: a missing amMode is Fixed
    const fixedStep = lefts.filter((m) => m.active === true && (m.amMode ?? 'fixed') === 'fixed').at(0);
    assert.ok(fixedStep, 'the rider received the Fixed step');
    assert.equal(fixedStep.amDepth, 10, "the message carries Fixed's default depth");
    assert.equal(fixedStep.amDepth2, 10);
    const stored = state.getLastMessage(sessId, 'left').message;
    assert.equal(stored.amMode ?? 'fixed', 'fixed');
    assert.equal(stored.amDepth, 10, "a late joiner gets Fixed's default depth");
    assert.equal(channels.soundingMode('left'), 'fixed');
    assert.equal(Number(rider.$('#left-channel-column input[name="am-depth"]').val()), 10);
    assert.ok(before > 0, 'the rider played before the boundary');
    assert.ok(after <= before + 1e-6, `the peak after the boundary, ${after}, exceeds ${before}`);
    assert.deepEqual(rider.errors, []);
});

test('a playlist of bad files stores and sends its stop once, and a late joiner still gets a stopped channel', (t) => {
    const step = channel({ volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 });
    const { state, server, sessId } = startPlaylist(t, {
        files: {
            'relative.json': { meta: { version: 3, amMode: 'relative' }, left: [{ stamp: 0, message: step }] },
            'broken.json': '{ not json',
            'bad.SmrtStm4': '<Session Channels="3"><Tracks/></Session>',
            'future.json': { meta: { version: 99 }, left: [{ stamp: 0, message: step }] },
        },
        order: ['relative.json', 'broken.json', 'bad.SmrtStm4', 'future.json'],
    });
    // Every file after the first is bad from here on
    const driver = state.automatedDrivers[sessId];
    const nextFile = driver.nextFile.bind(driver);
    let loads = 0;
    t.mock.method(driver, 'nextFile', () => (loads++ === 0 ? nextFile() : path.join(driver.directory, 'broken.json')));
    const stores = [];
    const store = state.storeLastMessage.bind(state);
    t.mock.method(state, 'storeLastMessage', (id, ch, message) => {
        stores.push([ch, structuredClone(message)]);
        return store(id, ch, message);
    });
    const rowCount = () => state.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE sess_id = ?').get(sessId).n;
    const maxId = () => state.db.prepare('SELECT MAX(id) AS id FROM messages WHERE sess_id = ?').get(sessId).id;
    const { rider } = joinRider(t, { state, server }, sessId, 'rider-allbad');

    t.mock.timers.tick(750); // the Relative file loads and plays, then the first bad file stops the channels
    assert.deepEqual(rider.sentNamed('left').at(-1), { active: false, amMode: 'relative' });
    assert.deepEqual(rider.sentNamed('right').at(-1), { active: false });
    const storesAfterStop = stores.length;
    const leftsAfterStop = rider.sentNamed('left').length;
    const rightsAfterStop = rider.sentNamed('right').length;
    const rows = rowCount();
    const id = maxId();

    t.mock.timers.tick(10000); // 40 more bad files
    assert.ok(loads > 40, `bad files kept loading: ${loads}`);
    assert.equal(stores.length, storesAfterStop, 'no stop is stored again');
    assert.equal(rider.sentNamed('left').length, leftsAfterStop, 'no left stop is sent again');
    assert.equal(rider.sentNamed('right').length, rightsAfterStop, 'no right stop is sent again');
    assert.equal(rowCount(), rows, 'the row count stays constant');
    assert.equal(maxId(), id, 'no row is deleted and written again');

    const late = joinRider(t, { state, server }, sessId, 'rider-allbad-late');
    late.rider.receive('requestLast', { sessId });
    assert.deepEqual(late.rider.sentNamed('left'), [{ active: false, amMode: 'relative' }]);
    assert.equal(late.rider.sentNamed('right').length, 1);
    assert.equal(late.rider.sentNamed('right')[0].active, false, 'the late rider gets a stopped right channel');
});
