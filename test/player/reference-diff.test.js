'use strict';

// The reference recording before the transport fix, against the current recording: only
// the transport fields stopAtTarget and amFollowsRamp on channel emits, and the reviewed
// cancel stop hunk, may differ.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURES = path.join(__dirname, '..', 'fixtures');
const MAIN = path.join(FIXTURES, 'player-reference-main.txt');
const CURRENT = path.join(FIXTURES, 'player-reference.txt');

// The cancel fade stopping at its target, reviewed 2026-12-23.
const CANCEL_STOP_REMOVED = [
    '15.200 R.volume linear 0 @15.3',
    '15.200 R.am.depth cancel @15.2',
    '15.200 R.am.depth set 0 @15.2',
    '15.200 R.am.depth linear 0 @15.3',
    '15.200 R.am2.depth cancel @15.2',
    '15.200 R.am2.depth set 0 @15.2',
    '15.200 R.am2.depth linear 0 @15.3',
];
const CANCEL_STOP_ADDED = [
    '15.200 R.volume linear 0 @15.25',
    '15.200 R.envelope.gain cancel @15.2',
    '15.200 R.envelope.gain set 1 @15.2',
    '15.200 R.envelope.gain linear 0 @15.25',
    '15.200 R.osc stop @15.25',
];

function withoutTransportFields(text) {
    return text.split('\n').map((line) => {
        const match = line.match(/^(.*\bemit (?:left|right) )(\{.*)$/);
        if (!match) return line;
        const data = JSON.parse(match[2]);
        delete data.stopAtTarget;
        delete data.amFollowsRamp;
        return match[1] + JSON.stringify(data);
    });
}

function countBlock(lines, block) {
    let count = 0;
    for (let i = 0; i + block.length <= lines.length; i++) {
        if (block.every((line, j) => lines[i + j] === line)) count++;
    }
    return count;
}

function replaceBlock(lines, from, to) {
    const at = lines.findIndex((_, i) => from.every((line, j) => lines[i + j] === line));
    assert.notEqual(at, -1, 'the allowed hunk is missing from the pre-task recording');
    lines.splice(at, from.length, ...to);
}

test('the current reference recording differs from main only in transport fields and the reviewed cancel stop hunk', () => {
    const before = withoutTransportFields(fs.readFileSync(MAIN, 'utf8'));
    const after = withoutTransportFields(fs.readFileSync(CURRENT, 'utf8'));

    // Self-check: the reviewed hunk is really present in the fixtures, so this allowlist
    // cannot go stale and silently allow nothing.
    assert.equal(countBlock(after, CANCEL_STOP_ADDED), 1, 'the allowed added hunk is present once');
    assert.equal(countBlock(before, CANCEL_STOP_REMOVED), 1, 'the allowed removed hunk is present once');

    replaceBlock(before, CANCEL_STOP_REMOVED, CANCEL_STOP_ADDED);
    assert.deepEqual(after, before);
});
