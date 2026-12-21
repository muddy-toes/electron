'use strict';

// The reference recording of the player page. It plays fixed sessions through the real
// page (see helpers/player-harness.js) and compares what the page did to its audio, and sent to
// the server, with test/fixtures/player-reference.txt, line by line.
//
// A refactor must leave the recording as it is. A change meant to alter what plays
// updates it, in its own commit that says what changed:
//
//   UPDATE_REFERENCE=1 node --experimental-vm-modules --test test/player/reference.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadPlayer } = require('../helpers/player-harness.js');

const REFERENCE = path.join(__dirname, '..', 'fixtures', 'player-reference.txt');

// A channel update as the driver's page sends it, with the fields left out set as a
// page with Pro Mode on sends them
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

async function riderSession() {
    const page = await loadPlayer({ mode: 'play', sessId: 'reference1' });
    const { socket, clock, lines } = page;
    const step = (name, ms, fn) => {
        lines.push(`--- ${name}`);
        fn();
        clock.advance(ms);
    };

    step('start riding', 0, () => page.$('#initialize-audio a').trigger('click'));
    step('left plays', 1000, () => socket.receive('left', channel({ volume: 60, freq: 700 })));
    step(
        'volume ramp to 80 at 5 %/s',
        4500,
        () => socket.receive('left', channel({ volume: 60, freq: 700, rampRate: 5, rampTarget: 80 })),
    );
    step(
        'AM',
        1000,
        () => socket.receive('left', channel({ volume: 80, freq: 700, amType: 'sine', amDepth: 30, amFreq: 2 })),
    );
    step('second AM and FM', 1000, () =>
        socket.receive(
            'left',
            channel({
                volume: 80,
                freq: 700,
                amType: 'sine',
                amDepth: 30,
                amFreq: 2,
                amType2: 'square',
                amDepth2: 20,
                amFreq2: 1,
                fmType: 'sine',
                fmDepth: 100,
                fmFreq: 3,
            }),
        ));
    step('frequency ramp', 1500, () => socket.receive('left', channel({ volume: 80, freq: 700, freqRampRate: 5 })));
    step(
        'on/off cycle',
        3500,
        () => socket.receive('left', channel({ volume: 80, freq: 700, tOn: 1, tOff: 0.5, tAtt: 0.3 })),
    );
    step('right plays', 1000, () => socket.receive('right', channel({ volume: 40, freq: 1000 })));
    step('pain on the left', 2500, () => socket.receive('pain-left', {
        volume: 0.5,
        frequency: 600,
        numberOfShocks: 3,
        shockDuration: 0.2,
        timeBetweenShocks: 0.3,
    }));
    step('left stops', 1000, () => socket.receive('left', channel({ active: false, volume: 80, freq: 700 })));
    step('the rider stops', 1000, () => page.$('#rider-stop button').trigger('click'));
    step('an update while stopped', 1000, () => socket.receive('right', channel({ volume: 90, freq: 900 })));

    assert.deepEqual(page.errors, []);
    page.close();
    return lines;
}

// Waits for work jsdom does outside the page's clock, such as reading a file
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function driverSession() {
    const page = await loadPlayer({ mode: 'drive', sessId: 'reference2' });
    const { socket, clock, lines, $ } = page;
    const win = page.window;
    const step = async (name, ms, fn) => {
        lines.push(`--- ${name}`);
        await fn();
        clock.advance(ms);
    };
    const set = (ch, values) => {
        for (const [name, value] of Object.entries(values)) {
            $(`#${ch}-channel-column [name="${name}"]`).val(value);
        }
    };

    await step('registered', 0, () => socket.receive('driverToken', 'token-ref'));
    await step('apply left', 1000, () => {
        set('left', { volume: 70, frequency: 800 });
        $('#left-channel-column .apply-btn').trigger('click');
    });
    await step('apply right with a ramp', 2000, () => {
        set('right', { volume: 20, frequency: 1200, 'ramp-target': 40, 'ramp-rate': 10 });
        $('#right-channel-column .apply-btn').trigger('click');
    });
    await step('pain on the right', 2000, () => page.module('/js/player/channels.js').executePain('right', {
        volume: 0.4,
        frequency: 900,
        numberOfShocks: 2,
        shockDuration: 0.3,
        timeBetweenShocks: 0.2,
    }));
    await step('STOP left', 1000, () => $('#left-channel-column .stop-btn').trigger('click'));

    const script = {
        left: [
            { stamp: 0, message: channel({ volume: 30, freq: 600 }) },
            { stamp: 3000, message: channel({ volume: 60, freq: 650 }) },
        ],
        right: [{ stamp: 1000, message: channel({ volume: 25, freq: 1500 }) }],
        'pain-left': [{
            stamp: 2000,
            message: { volume: 0.3, frequency: 500, numberOfShocks: 1, shockDuration: 0.2, timeBetweenShocks: 0.1 },
        }],
    };
    await step('load a script', 2500, async () => {
        const picker = win.document.getElementById('load-file-picker');
        const file = new win.File([JSON.stringify(script)], 'reference.json', { type: 'application/json' });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        $(picker).trigger('change');
        for (let i = 0; i < 20; i++) await settle();
    });
    await step('pause', 2000, () => $('#playPauseButton').trigger('click'));
    await step('play', 4000, () => $('#playPauseButton').trigger('click'));
    await step('cancel the script', 1000, () => $('#cancel-script').trigger('click'));

    assert.deepEqual(page.errors, []);
    page.close();
    return lines;
}

test('the player page plays the reference sessions as recorded', async () => {
    const lines = [
        '=== rider',
        ...await riderSession(),
        '=== driver',
        ...await driverSession(),
    ];
    const recording = `${lines.join('\n')}\n`;

    if (process.env.UPDATE_REFERENCE) {
        fs.mkdirSync(path.dirname(REFERENCE), { recursive: true });
        fs.writeFileSync(REFERENCE, recording);
        return;
    }
    const expected = fs.readFileSync(REFERENCE, 'utf8').split('\n');
    const actual = recording.split('\n');
    const first = actual.findIndex((line, i) => line !== expected[i]);
    assert.equal(
        first,
        -1,
        `The recording differs from line ${first + 1}:\n` +
            `  expected: ${expected[first]}\n  actual:   ${actual[first]}\n` +
            'Run with UPDATE_REFERENCE=1 if the change is meant, and say what changed.',
    );
    assert.equal(actual.length, expected.length);
});
