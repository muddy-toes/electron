#!/usr/bin/env node
'use strict';

// Records Chrome's convertSS4 results for the "jsdom agrees with Chrome's recorded
// results" test. Needs a local dev server serving shared/ss4.js and Playwright in Chrome:
//   node tools/record-ss4-chrome.js http://localhost:3000
// Crafted results go in test/fixtures/ss4-chrome/<input base>.json, and the real files'
// results in session_files/.ss4-chrome/<file base>.json (gitignored with session_files).

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'ss4-chrome');
const INPUTS = path.join(FIXTURES, 'inputs');
const REAL = path.join(ROOT, 'session_files');
const REAL_OUT = path.join(REAL, '.ss4-chrome');

function baseName(name) {
    return name.replace(/\.(SmrtStm4|ss4|xml)$/i, '');
}

async function main() {
    const baseUrl = (process.argv[2] || 'http://localhost:3000').replace(/\/?$/, '/');
    let chromium;
    try {
        ({ chromium } = require('playwright'));
    } catch (error) {
        console.error(
            'This script needs Playwright in Chrome: install it or use the snippet in '
                + 'test/shared/ss4.test.js from a Playwright session.',
        );
        throw error;
    }
    const browser = await chromium.launch({ channel: 'chrome' });
    try {
        const page = await browser.newPage();
        await page.goto(baseUrl);
        const moduleUrl = new URL('shared/ss4.js', baseUrl).href;
        const run = (text) =>
            page.evaluate(async ({ moduleUrl: url, text: source }) => {
                const { convertSS4 } = await import(url);
                return convertSS4(source, globalThis.window.DOMParser);
            }, { moduleUrl, text });

        const inputs = fs.readdirSync(INPUTS).filter((name) => /\.(SmrtStm4|ss4|xml)$/i.test(name)).sort();
        for (const name of inputs) {
            const result = await run(fs.readFileSync(path.join(INPUTS, name), 'utf8'));
            fs.writeFileSync(
                path.join(FIXTURES, `${baseName(name)}.json`),
                `${JSON.stringify(result, null, 2)}\n`,
            );
        }

        if (!fs.existsSync(REAL)) {
            console.log(`No ${REAL} directory: wrote ${inputs.length} crafted results only.`);
            return;
        }
        fs.mkdirSync(REAL_OUT, { recursive: true });
        const real = fs.readdirSync(REAL).filter((name) => /\.SmrtStm4$/i.test(name)).sort();
        for (const name of real) {
            const result = await run(fs.readFileSync(path.join(REAL, name), 'utf8'));
            fs.writeFileSync(
                path.join(REAL_OUT, `${baseName(name)}.json`),
                `${JSON.stringify(result, null, 2)}\n`,
            );
        }
        console.log(`Wrote ${inputs.length} crafted and ${real.length} real Chrome results.`);
    } finally {
        await browser.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
