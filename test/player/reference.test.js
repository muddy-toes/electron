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
const { riderSession, driverSession } = require('../helpers/reference-sessions.js');

const REFERENCE = path.join(__dirname, '..', 'fixtures', 'player-reference.txt');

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
