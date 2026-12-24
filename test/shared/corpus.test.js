'use strict';

// Every real script file in the shared corpora is read whole by readScript. A missing
// directory, or one holding no .json files, is skipped loudly rather than passing as 0 = 0.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { readScript } = require('../../shared/script-reader.js');
const { convertSS4 } = require('../../shared/ss4.js');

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
            const isJson = (name) => /\.json$/i.test(name);
            const files = fs.readdirSync(dir).filter(isJson);
            if (files.length === 0) {
                t.skip(`SKIPPED, NOT PASSED: ${dir} has no .json files`);
                return;
            }
            let accepted = 0;
            let flooredDeltas = 0;
            const refusals = [];
            for (const name of files) {
                let result;
                try {
                    result = readScript(fs.readFileSync(path.join(dir, name), 'utf8'));
                } catch (error) {
                    result = { ok: false, reason: `could not be read: ${error.message}` };
                }
                if (!result.ok) {
                    refusals.push({ name, reason: result.reason });
                    continue;
                }
                accepted++;
                flooredDeltas += result.notes.flooredDeltas;
            }
            assert.deepEqual(refusals, [], `${refusals.length} of ${files.length} files refused`);
            assert.equal(accepted, fs.readdirSync(dir).filter(isJson).length);
            console.log(`${label}: ${accepted} files accepted, ${flooredDeltas} floored deltas`);
        },
    );
}

test(
    'every SmartStim 4 file in session_files converts and passes readScript, counted against the directory',
    { timeout: 120000 },
    (t) => {
        const dir = path.join(ROOT, 'session_files');
        if (!fs.existsSync(dir)) {
            t.skip(`SKIPPED, NOT PASSED: ${dir} does not exist`);
            return;
        }
        const files = fs.readdirSync(dir).filter((name) => /\.SmrtStm4$/i.test(name));
        if (files.length === 0) {
            t.skip(`SKIPPED, NOT PASSED: ${dir} has no .SmrtStm4 files`);
            return;
        }
        const dom = new JSDOM('');
        t.after(() => dom.window.close());
        let converted = 0;
        let read = 0;
        const refusals = [];
        for (const name of files) {
            const text = fs.readFileSync(path.join(dir, name), 'utf8');
            const result = convertSS4(text, dom.window.DOMParser);
            if (!result.ok) {
                refusals.push({ name, reason: result.reason });
                continue;
            }
            converted++;
            const readResult = readScript(result.script);
            if (!readResult.ok) {
                refusals.push({ name, reason: readResult.reason });
                continue;
            }
            read++;
        }
        assert.deepEqual(refusals, [], `${refusals.length} of ${files.length} SmartStim 4 files refused`);
        assert.equal(converted, files.length);
        assert.equal(read, files.length);
        console.log(`session_files: ${converted} SmartStim 4 files converted, ${read} accepted by readScript`);
    },
);
