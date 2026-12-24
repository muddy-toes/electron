'use strict';

// The playlist plays files in their own AM modes, stops a channel between files in
// different modes, and gives every rider and late joiner the same first-step defaults.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { formulaPeak, assertModeFadeBound } = require('../helpers/mode-bounds.js');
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

test('riders [stale A, new B, new C] in a playlist session: a Relative stop reaches B and C; A is cut off', (t) => {
    const relativeStopFile = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: channel({ volume: 50, amType: 'sine', amDepth: -40, amFreq: 2 }) },
            { stamp: 1000, message: { active: false } },
        ],
    };
    const { state, server, sessId } = startPlaylist(t, {
        files: { 'relative.json': relativeStopFile },
        order: ['relative.json'],
        channels: ['left'],
    });
    const A = joinRider(t, { state, server }, sessId, 'stale-A', []);
    const B = joinRider(t, { state, server }, sessId, 'new-B');
    const C = joinRider(t, { state, server }, sessId, 'new-C');

    let dropped = false;
    const originalDisconnect = A.rider.disconnect.bind(A.rider);
    A.rider.disconnect = (close) => {
        dropped = close;
        originalDisconnect(close);
    };

    t.mock.timers.tick(1250);

    const bStop = B.rider.sentNamed('left').at(-1);
    const cStop = C.rider.sentNamed('left').at(-1);
    assert.equal(bStop.active, false);
    assert.equal(cStop.active, false);
    assert.equal(bStop.amMode, 'relative');
    assert.equal(cStop.amMode, 'relative');
    assert.deepEqual(A.rider.sentNamed('left'), []);
    assert.deepEqual(A.rider.sentNamed('riderRejected'), [{ reason: 'outdated' }]);
    assert.equal(dropped, true, 'the stale rider was cut off');
    assert.deepEqual(state.getRiderSockets(sessId), [B.rider, C.rider]);
});

test('a playlist boundary on a rider page stays under the 0.5 s line', async (t) => {
    t.mock.method(console, 'log', () => {});
    const { join, advance, sessId, state } = startPlaylist(t, {
        files: { 'fixed.json': fixedFile(), 'relative.json': relativeFile() },
        order: ['fixed.json', 'relative.json'],
        channels: ['left'],
    });
    assert.ok(state);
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
