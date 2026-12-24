'use strict';

// Every real script file in the shared corpora is read whole by readScript. A missing
// directory, or one holding no .json files, is skipped loudly rather than passing as 0 = 0.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScript } = require('../../shared/script-reader.js');

const ROOT = path.join(__dirname, '..', '..');
const CORPORA = [
    { label: 'electron_json', dir: path.join(__dirname, '..', '..', 'electron_json') },
    { label: 'saved_sessions', dir: path.join(ROOT, 'saved_sessions') },
];

for (const { label, dir } of CORPORA) {
    test(
        `every script file in ${label} is accepted, counted against the directory, and its floored deltas reported`,
        { timeout: 120000 },
        (t) => {
            if (!fs.existsSync(dir)) {
                t.skip(`SKIPPED, NOT PASSED: ${dir} does not exist`);
                return;
            }
            const files = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
            if (files.length === 0) {
                t.skip(`SKIPPED, NOT PASSED: ${dir} has no .json files`);
                return;
            }
            let accepted = 0;
            let flooredDeltas = 0;
            for (const name of files) {
                const text = fs.readFileSync(path.join(dir, name), 'utf8');
                const result = readScript(text);
                assert.equal(result.ok, true, `${name}: ${result.reason}`);
                accepted++;
                flooredDeltas += result.notes.flooredDeltas;
            }
            assert.equal(accepted, files.length);
            console.log(`${label}: ${accepted} files accepted, ${flooredDeltas} floored deltas`);
        },
    );
}
