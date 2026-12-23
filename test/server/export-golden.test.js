'use strict';

// The v1 exports of a Fixed session, recorded before the AM modes change any behaviour:
// one driven through socketHandler's events directly, and one driven by the real driver
// page over the page-server bridge. A refactor must leave both as they are:
//
//   UPDATE_GOLDEN=1 node --experimental-vm-modules --test test/server/export-golden.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FakeSocket } = require('../helpers/fake-socket.js');
const { joinServer } = require('../helpers/page-server.js');
const { loadPlayer } = require('../helpers/player-harness.js');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const FIXED_GOLDEN = path.join(FIXTURES, 'export-fixed-v1.json');
const PAGE_GOLDEN = path.join(FIXTURES, 'export-page-v1.json');
const FIXED_FULL_GOLDEN = path.join(FIXTURES, 'export-fixed-v1-full.json');
const PAGE_FULL_GOLDEN = path.join(FIXTURES, 'export-page-v1-full.json');

const settle = () => new Promise((resolve) => setImmediate(resolve));

// A channel update with every field a driver page sends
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

// The keys the design accepts on a message but the v1 goldens do not pin down
function withoutAcceptedExtras(exported) {
    const out = JSON.parse(exported);
    for (const [channelName, entries] of Object.entries(out)) {
        if (channelName === 'meta' || !Array.isArray(entries)) continue;
        for (const entry of entries) {
            delete entry.message.stopAtTarget;
            delete entry.message.amFollowsRamp;
        }
    }
    return out;
}

function compareGolden(file, exported) {
    const actual = withoutAcceptedExtras(exported);
    if (process.env.UPDATE_GOLDEN) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`);
        return;
    }
    const expected = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(actual, expected);
}

// A full export pins little unless it has rows of every kind in it
function assertCoversEveryKind(exported) {
    const out = JSON.parse(exported);
    const rows = ['left', 'right', 'pain-left', 'bottle'].flatMap((name) => out[name] ?? []);
    assert.ok(rows.some((row) => row.stamp > 0), 'a non-zero stamp');
    assert.ok(out['pain-left']?.length > 0, 'a pain-left row');
    assert.ok(out.bottle?.length > 0, 'a bottle row');
    const ramps = [...(out.left ?? []), ...(out.right ?? [])].filter((row) => row.message.rampRate > 0);
    assert.ok(ramps.length > 0, 'a ramp row');
    assert.ok(out.left.length > 1 && out.right.length > 1, 'a sequence of rows on each channel');
}

test('a Fixed session driven through socketHandler exports as the golden file', (t) => {
    t.mock.method(console, 'log', () => {});
    const { server } = joinServer(t);
    const sessId = 'goldenfix1';
    const driver = new FakeSocket('driver-golden');
    server(driver);
    driver.receive('registerDriver', { sessId });
    const [token] = driver.sentNamed('driverToken');
    assert.ok(token);

    const send = (event, message) => {
        t.mock.timers.tick(500);
        driver.receive(event, { sessId, driverToken: token, ...message });
    };

    // Left and right applies with AM
    send('left', channel({ volume: 60, freq: 500, amType: 'sine', amDepth: 40, amFreq: 2 }));
    send('right', channel({ volume: 40, freq: 800, amType: 'square', amDepth: 20, amFreq: 1 }));
    // A ramp
    send(
        'left',
        channel({ volume: 80, freq: 500, amType: 'sine', amDepth: 40, amFreq: 2, rampTarget: 20, rampRate: 10 }),
    );
    // A STOP
    send('left', channel({ active: false, volume: 60, freq: 500, amType: 'sine', amDepth: 40, amFreq: 2 }));
    // A pain shock
    send('pain-left', {
        volume: 0.5,
        frequency: 600,
        numberOfShocks: 3,
        shockDuration: 0.2,
        timeBetweenShocks: 0.3,
    });
    // A bottle
    send('triggerBottle', { bottleDuration: 8 });
    // A Pro Mode field
    send(
        'right',
        channel({
            volume: 40,
            freq: 800,
            amType: 'square',
            amDepth: 20,
            amFreq: 1,
            amType2: 'sine',
            amDepth2: 25,
            amFreq2: 1,
            tOn: 1,
            tOff: 0.5,
            tAtt: 0.2,
        }),
    );
    // Export everything, then clear and export what remains
    t.mock.timers.tick(500);
    driver.receive('getSessionMessages', { sessId, driverToken: token });
    const [full] = driver.sentNamed('sessionMessages');
    assert.ok(full, 'the full session exported');
    assertCoversEveryKind(full);
    send('clearSessionMessages', {});
    driver.receive('getSessionMessages', { sessId, driverToken: token });
    const exported = driver.sentNamed('sessionMessages')[1];
    assert.ok(exported, 'the session exported');

    compareGolden(FIXED_FULL_GOLDEN, full);
    compareGolden(FIXED_GOLDEN, exported);
});

test('a driver page session exports as the golden file', async (t) => {
    t.mock.method(console, 'log', () => {});
    const { join, advance } = joinServer(t);
    const page = await loadPlayer({ mode: 'drive', sessId: 'goldenpage' });
    join(page);
    advance(0);

    const { socket, $ } = page;
    const win = page.window;
    const set = (channelName, values) => {
        for (const [name, value] of Object.entries(values)) {
            $(`#${channelName}-channel-column [name="${name}"]`).val(value);
        }
    };

    // Apply each channel
    set('left', { volume: 70, frequency: 800, 'am-type': 'sine', 'am-depth': 30, 'am-frequency': 2 });
    $('#left-channel-column .apply-btn').trigger('click');
    advance(500);
    set('right', { volume: 25, frequency: 1200, 'ramp-target': 40, 'ramp-rate': 10 });
    $('#right-channel-column .apply-btn').trigger('click');
    advance(500);

    // A pain shock on the left, through its dialog, then a bottle prompt
    $('#left-channel-column .pain-btn').trigger('click');
    const startShocks = $('.ui-dialog-buttonpane button').filter((_, b) => $(b).text() === 'Start Shocks');
    assert.equal(startShocks.length, 1, 'the pain dialog has its Start Shocks button');
    startShocks.trigger('click');
    advance(3000);
    $('#trigger-bottle-prompt').trigger('click');
    advance(500);

    // A two-channel v1 script, then pause, Play, STOP and Cancel
    const script = {
        left: [
            { stamp: 0, message: channel({ volume: 30, freq: 600 }) },
            { stamp: 3000, message: channel({ volume: 60, freq: 650 }) },
        ],
        right: [
            { stamp: 0, message: channel({ volume: 20, freq: 1400 }) },
            { stamp: 4000, message: channel({ volume: 45, freq: 1500 }) },
        ],
    };
    const picker = win.document.getElementById('load-file-picker');
    const file = new win.File([JSON.stringify(script)], 'golden.json', { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    $(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
    advance(1000);

    $('#playPauseButton').trigger('click'); // pause
    advance(1000);
    $('#playPauseButton').trigger('click'); // Play
    advance(500);
    $('#left-channel-column .stop-btn').trigger('click'); // STOP
    advance(500);

    const exportedByPage = [];
    socket.on('sessionMessages', (msg) => exportedByPage.push(msg));
    const exportNow = () =>
        socket.emit('getSessionMessages', {
            sessId: 'goldenpage',
            driverToken: win.localStorage.getItem('driverToken:goldenpage'),
        });
    exportNow();
    assert.equal(exportedByPage.length, 1, 'the driver page got the full export');
    assertCoversEveryKind(exportedByPage[0]);

    $('#cancel-script').trigger('click'); // Cancel
    advance(500);

    exportNow();
    assert.equal(exportedByPage.length, 2, 'the driver page got the export');

    assert.deepEqual(page.errors, []);
    page.close();
    compareGolden(PAGE_FULL_GOLDEN, exportedByPage[0]);
    compareGolden(PAGE_GOLDEN, exportedByPage[1]);
});
