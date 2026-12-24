'use strict';

// Loading a script file on the player page: a refused file leaves what plays alone, a
// file the player cannot play yet is refused as a whole, and an exported session with a
// pause stops at the same moment in the script player and in the playlist.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScript } = require('../../shared/script-reader.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));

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

async function loadInto(page, script, filename = 'test.json') {
    const picker = page.window.document.getElementById('load-file-picker');
    const text = typeof script === 'string' ? script : JSON.stringify(script);
    const file = new page.window.File([text], filename, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

async function drive(sessId) {
    const page = await loadPlayer({ mode: 'drive', sessId });
    page.socket.receive('driverToken', `token-${sessId}`);
    page.clock.advance(0);
    page.sent = (event) => page.socket.emitted.filter((e) => e.event === event).map((e) => e.data);
    page.loadScript = (script, filename) => loadInto(page, script, filename);
    return page;
}

test("load file A, then a refused file B: none of B's steps apply and A plays on", async () => {
    const page = await drive('loadrefuse');
    try {
        const { $, clock } = page;
        const A = {
            meta: { version: 2 },
            left: [
                { stamp: 0, message: channel({ volume: 20 }) },
                { stamp: 1000, message: channel({ volume: 30 }) },
                { stamp: 3000, message: channel({ volume: 40 }) },
                { stamp: 6000, message: channel({ volume: 50 }) },
            ],
        };
        await page.loadScript(A, 'A.json');
        clock.advance(1250);
        assert.equal(page.sent('left').at(-1).volume, 30, 'A is playing');

        const B = {
            meta: { version: 2 },
            left: [
                { stamp: 0, message: channel({ volume: 90 }) },
                { stamp: -1, message: channel({ volume: 91 }) },
            ],
        };
        const reason = readScript(B).reason;
        assert.ok(reason);
        const filesBefore = page.sent('setFilePlaying').length;
        const leftBefore = page.sent('left').length;
        await page.loadScript(B, 'B.json');
        assert.ok($('#status-message').text().includes(reason), 'the refusal reason is shown as text');

        clock.advance(250);
        assert.equal(page.sent('left').length, leftBefore, "none of B's steps applied");
        assert.ok(!page.sent('left').some((m) => m.volume === 90 || m.volume === 91));
        clock.advance(2000);
        assert.equal(page.sent('left').at(-1).volume, 40, 'A plays on after the refused file');
        assert.ok(!page.sent('left').some((m) => m.volume === 90 || m.volume === 91));
        assert.equal(page.sent('setFilePlaying').length, filesBefore, 'B was not announced as playing');
        assert.ok(!page.sent('setFilePlaying').some((m) => m.filePlaying === 'B.json'));
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a driver page refuses a Relative file only when the advertisement since its latest registration lacks it, and a solo page accepts each in its mode', async () => {
    const reason = 'the server does not play Relative yet';
    const cases = [
        {
            name: 'v3 relative',
            mode: 'relative',
            script: {
                meta: { version: 3, amMode: 'relative' },
                left: [
                    { stamp: 0, message: channel({ volume: 90 }) },
                    { stamp: 300000, message: channel({ volume: 90 }) },
                ],
            },
        },
        {
            name: 'v3 fixed',
            mode: 'fixed',
            script: {
                meta: { version: 3, amMode: 'fixed' },
                left: [
                    { stamp: 0, message: channel({ volume: 90 }) },
                    { stamp: 300000, message: channel({ volume: 90 }) },
                ],
            },
        },
        {
            name: 'v3 relative step',
            mode: 'relative',
            script: {
                meta: { version: 3, amMode: 'fixed' },
                left: [
                    { stamp: 0, message: channel({ volume: 90 }), amMode: 'relative' },
                    { stamp: 300000, message: channel({ volume: 90 }), amMode: 'relative' },
                ],
            },
        },
    ];
    const pages = [
        { label: 'driver no advertisement', mode: 'drive', sessId: 'modefix001', supported: null, allowed: ['fixed'] },
        {
            label: 'driver supported fixed',
            mode: 'drive',
            sessId: 'modefix002',
            supported: ['fixed'],
            allowed: ['fixed'],
        },
        {
            label: 'driver supported both',
            mode: 'drive',
            sessId: 'modefix003',
            supported: ['fixed', 'relative'],
            allowed: ['fixed', 'relative'],
        },
        { label: 'solo', mode: 'play', sessId: 'solo', supported: null, allowed: ['fixed', 'relative'] },
    ];
    for (const { label, mode, sessId, supported, allowed } of pages) {
        for (const c of cases) {
            const page = await loadPlayer({ mode, sessId });
            try {
                if (mode === 'drive') {
                    if (supported !== null) {
                        page.socket.receive('amModes', { instance: 'fixed', supported });
                    }
                    page.socket.receive('driverToken', `token-${sessId}`);
                    page.clock.advance(0);
                }
                const from = page.socket.emitted.length;
                await loadInto(page, c.script, `${c.name}.json`);
                const shouldRefuse = !allowed.includes(c.mode);
                if (shouldRefuse) {
                    assert.ok(
                        page.$('#status-message').text().includes(reason),
                        `${label} ${c.name}: the reason is shown`,
                    );
                    page.clock.advance(1000);
                    const left = page.socket.emitted.slice(from).filter((e) => e.event === 'left');
                    assert.deepEqual(left, [], `${label} ${c.name}: no step applied`);
                } else {
                    assert.ok(
                        !page.$('#status-message').text().includes('does not play'),
                        `${label} ${c.name}: the file is accepted`,
                    );
                    page.clock.advance(1000);
                    const channels = page.module('/js/player/channels.js');
                    assert.equal(channels.formMode('left'), c.mode, `${label} ${c.name}: the form mode`);
                    assert.equal(channels.soundingMode('left'), c.mode, `${label} ${c.name}: the sounding mode`);
                    assert.equal(
                        page.$('#controls').attr('data-left-playing'),
                        'true',
                        `${label} ${c.name}: the step started the channel`,
                    );
                    if (mode === 'drive') {
                        const left = page.socket.emitted.slice(from).filter((e) => e.event === 'left')
                            .map((e) => e.data);
                        assert.ok(left.some((m) => m.active === true), `${label} ${c.name}: a start was sent`);
                    }
                }
                assert.deepEqual(page.errors, []);
            } finally {
                page.close();
            }
        }
    }
});

test('an exported session with a pause stops at the same moment in the script player and in the playlist', async (t) => {
    let exported;
    await t.test('produce the export', async (t2) => {
        t2.mock.method(console, 'log', () => {});
        const { state, join, advance } = joinServer(t2);
        const producer = await loadPlayer({ mode: 'drive', sessId: 'pauseprod1' });
        t2.after(() => producer.close());
        join(producer);
        advance(100);
        await loadInto(
            producer,
            {
                meta: { version: 2 },
                left: [
                    { stamp: 0, message: channel({ volume: 80 }) },
                    { stamp: 60000, message: channel({ volume: 80 }) },
                ],
                right: [
                    { stamp: 0, message: channel({ volume: 80 }) },
                    { stamp: 60000, message: channel({ volume: 80 }) },
                ],
            },
            'long.json',
        );
        advance(1000);
        producer.$('#playPauseButton').trigger('click'); // Pause: sends a fade-to-stop step
        advance(11000);
        // A later update keeps the file going past the pause fade when it is played back
        for (const ch of ['left', 'right']) {
            producer.$(`#${ch}-channel-column [name="volume"]`).val(40);
            producer.$(`#${ch}-channel-column [name="frequency"]`).val(600);
            producer.$(`#${ch}-channel-column .apply-btn`).trigger('click');
        }
        advance(100);
        exported = state.getSessionMessages('pauseprod1');
        assert.equal(typeof exported, 'string');
        const read = readScript(exported);
        assert.equal(read.ok, true, read.reason);
        for (const ch of ['left', 'right']) {
            const pause = read.script[ch].find((step) => step.message.stopAtTarget === true);
            assert.ok(pause, `${ch}: the exported session holds the pause fade`);
            assert.equal(pause.message.rampTarget, 0);
            assert.equal(pause.message.rampRate, 10);
        }
        assert.deepEqual(producer.errors, []);
    });

    await t.test('play it both ways', async (t2) => {
        t2.mock.method(console, 'log', () => {});
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-playlist-'));
        t2.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        fs.writeFileSync(path.join(dir, 'exported.json'), exported);
        const { state, join, advance } = joinServer(t2);
        const rider = await loadPlayer({ mode: 'play', sessId: 'playlist01' });
        const sp = await loadPlayer({ mode: 'drive', sessId: 'scriptpl01' });
        t2.after(() => {
            rider.close();
            sp.close();
        });

        const stops = { sp: { left: [], right: [] }, rider: { left: [], right: [] } };
        for (const ch of ['left', 'right']) {
            sp.$(sp.window).on(`stopped-at-target-${ch}`, () => stops.sp[ch].push(sp.clock.now));
            rider.$(rider.window).on(`stopped-at-target-${ch}`, () => stops.rider[ch].push(rider.clock.now));
        }

        state.startPlaylistDriver({ sessId: 'playlist01', directory: dir, channels: ['left', 'right'] });
        join(rider);
        join(sp);
        rider.$('#initialize-audio a').trigger('click');
        advance(250); // the playlist's first tick loads the file, as the script player loads it now
        await loadInto(sp, exported, 'exported.json');
        advance(9500);

        for (const ch of ['left', 'right']) {
            assert.equal(stops.sp[ch].length, 1, `script player ${ch} stopped once`);
            assert.equal(stops.rider[ch].length, 1, `playlist rider ${ch} stopped once`);
            assert.ok(
                Math.abs(stops.sp[ch][0] - stops.rider[ch][0]) <= 100,
                `${ch}: script player ${stops.sp[ch][0]} ms, playlist rider ${stops.rider[ch][0]} ms`,
            );
        }
        assert.ok(Math.abs(stops.sp.left[0] - stops.sp.right[0]) <= 100, 'both channels stop together');
        assert.deepEqual(sp.errors, []);
        assert.deepEqual(rider.errors, []);
    });
});
