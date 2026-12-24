'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScript } = require('../../shared/script-reader.js');

const TOOLS = path.join(__dirname, '..', '..', 'tools');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-tools-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeJson(dir, name, value) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
    return file;
}

function runTool(script, args) {
    return spawnSync(process.execPath, [path.join(TOOLS, script), ...args], { encoding: 'utf8' });
}

test("session-duration takes a v3 file's duration from the script reader", (t) => {
    const dir = tempDir(t);
    const text = JSON.stringify({
        meta: { version: 3, amMode: 'fixed' },
        left: [
            { stamp: 0, message: { active: true, volume: 30 } },
            { stamp: 30000, message: { active: true, volume: 40 } },
            { stamp: 125000, message: { active: true, volume: 50 } },
        ],
        right: [{ stamp: 60000, message: { active: true, volume: 20 } }],
    });
    const read = readScript(text);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.duration, 125000);
    const file = writeJson(dir, 'v3.json', text);

    const result = runTool('session-duration.js', [file]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Duration: 2m 5s'), result.stdout);
});

test("session-duration prints a late-starting file's playing length", (t) => {
    const dir = tempDir(t);
    const text = JSON.stringify({
        meta: { version: 2 },
        left: [
            { stamp: 60000, message: { active: true, volume: 30 } },
            { stamp: 120000, message: { active: true, volume: 40 } },
        ],
    });
    const read = readScript(text);
    assert.equal(read.ok, true, read.reason);
    assert.equal(read.duration, 61000);
    const file = writeJson(dir, 'late.json', text);

    const result = runTool('session-duration.js', [file]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Duration: 1m 1s'), result.stdout);
});

test('session-duration prints a refusal reason and exits 1', (t) => {
    const dir = tempDir(t);
    const text = JSON.stringify({
        meta: { version: 3 },
        left: [{ stamp: 0, message: { active: true, volume: 30 } }],
    });
    const read = readScript(text);
    assert.equal(read.ok, false);
    const file = writeJson(dir, 'refused.json', text);

    const result = runTool('session-duration.js', [file]);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), read.reason);
});

test('merge-sessions refuses a v3 input with the version message and exit code 1', (t) => {
    const dir = tempDir(t);
    const v1File = writeJson(dir, 'one.json', {
        meta: { version: 1 },
        left: [{ stamp: 0, message: { active: true, volume: 30 } }],
    });
    const v3File = writeJson(dir, 'three.json', {
        meta: { version: 3, amMode: 'fixed' },
        left: [{ stamp: 0, message: { active: true, volume: 30 } }],
    });
    const message = `merge-sessions handles version 1 files only: ${v3File} is version 3`;

    for (
        const [args, outputName] of [
            [[v3File, v1File, path.join(dir, 'first.json')], 'first.json'],
            [[v1File, v3File, path.join(dir, 'second.json')], 'second.json'],
        ]
    ) {
        const result = runTool('merge-sessions.js', args);
        assert.equal(result.status, 1);
        assert.ok(result.stderr.includes(message), result.stderr);
        assert.equal(fs.existsSync(path.join(dir, outputName)), false);
    }
});

test('merge-sessions quotes the version it refuses, so text and a number read differently', (t) => {
    const dir = tempDir(t);
    const v1File = writeJson(dir, 'one.json', { meta: { version: 1 }, left: [] });
    for (
        const [version, shown] of [
            ['1', '"1"'],
            ['3', '"3"'],
            [2, '2'],
            [null, 'null'],
        ]
    ) {
        const file = writeJson(dir, `odd-${shown.replace(/\W/g, '')}.json`, { meta: { version }, left: [] });
        const result = runTool('merge-sessions.js', [v1File, file, path.join(dir, 'out.json')]);
        assert.equal(result.status, 1, shown);
        assert.ok(
            result.stderr.includes(`merge-sessions handles version 1 files only: ${file} is version ${shown}`),
            result.stderr,
        );
        assert.equal(fs.existsSync(path.join(dir, 'out.json')), false);
    }
});

test('merge-sessions merges two v1 inputs as today', (t) => {
    const dir = tempDir(t);
    const first = {
        meta: { driverName: 'One', version: 1, fileType: 'e l e c t r o n script' },
        left: [{ stamp: 0, message: { active: true, volume: 30 } }],
        right: [{ stamp: 100, message: { active: true, volume: 20 } }],
    };
    const second = {
        meta: { driverName: 'Two', version: 1, fileType: 'e l e c t r o n script' },
        left: [{ stamp: 500, message: { active: true, volume: 40 } }],
        bottle: [{ stamp: 0, message: { bottleDuration: 5 } }],
    };
    const firstFile = writeJson(dir, 'first.json', first);
    const secondFile = writeJson(dir, 'second.json', second);
    const outFile = path.join(dir, 'merged.json');

    const result = runTool('merge-sessions.js', [firstFile, secondFile, outFile]);
    assert.equal(result.status, 0, result.stderr);
    const expected = {
        meta: first.meta,
        left: [...first.left, ...second.left],
        right: [...first.right],
        bottle: [...second.bottle],
    };
    assert.equal(fs.readFileSync(outFile, 'utf8'), JSON.stringify(expected));
});
