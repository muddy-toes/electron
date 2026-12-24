'use strict';

// The Sunday Drive corpus, driven by ear on Fixed before PR #11's AM hold: every left and
// right step through the real driver page applies the pre-PR #11 AM depths, apart from a
// recorded STOP (active: false), which now stops its channel rather than starting it at
// its values as the pre-PR #11 replay did.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readScript } = require('../../shared/script-reader.js');
const { loadPlayer } = require('../helpers/player-harness.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));

// b8cfd18^1:public/js/electron.js, the AM block: active when the frequency is above 0,
// the depth above 0 and the type is not none; both active halves both; inactive is 0.
function prePr11Depths(data) {
    const amDepth = 0.01 * parseFloat(data.amDepth);
    const amFrequency = parseFloat(data.amFreq);
    const amType = data.amType;
    const amDepth2 = 0.01 * parseFloat(data.amDepth2);
    const amFrequency2 = parseFloat(data.amFreq2);
    const amType2 = data.amType2;
    const amActive = amFrequency > 0 && amDepth > 0 && amType !== 'none';
    const amActive2 = amFrequency2 > 0 && amDepth2 > 0 && amType2 !== 'none';
    let d1 = amActive ? amDepth : 0;
    let d2 = amActive2 ? amDepth2 : 0;
    if (amActive && amActive2) {
        d1 /= 2;
        d2 /= 2;
    }
    return [d1, d2];
}

function lastLinearTarget(param) {
    for (let i = param._events.length - 1; i >= 0; i--) {
        if (param._events[i].op === 'linear') return param._events[i].value;
    }
    return undefined;
}

// Today's script player ends when its rounded percent first displays 100, which drops
// the left/right steps stamped after that tick. Count them, and the STOP steps that do
// play, from the file's own stamps.
function stepsSkippedByEndRule(read) {
    const { firstStamp, duration } = read;
    if (!(duration > 0)) return { skipped: 0, stops: 0 };
    const percentAt = (tick) => Math.min(100, (250 * tick / duration * 100).toFixed(0));
    let tick = Math.max(1, Math.floor(0.995 * duration / 250) - 1);
    while (percentAt(tick) < 100) tick++;
    while (tick > 1 && percentAt(tick - 1) >= 100) tick--;
    const endTimer = firstStamp + 250 * tick;
    let skipped = 0;
    let stops = 0;
    for (const ch of ['left', 'right']) {
        for (const step of read.script[ch] ?? []) {
            if (step.stamp > endTimer) skipped++;
            else if (step.message.active === false) stops++;
        }
    }
    return { skipped, stops };
}

// The gain a modulator is heading to: its last linear ramp's target, or its value
function modulatorTarget(param) {
    return lastLinearTarget(param) ?? param.value;
}

test(
    'Fixed applies the pre-PR #11 AM depths at every Sunday Drive step',
    { timeout: 1800000 },
    async (t) => {
        if (process.env.RUN_CORPUS !== '1') {
            t.skip('SKIPPED, NOT PASSED: set RUN_CORPUS=1 to run the Sunday Drive corpus');
            return;
        }
        const dir = path.join(__dirname, '..', '..', 'electron_json');
        const files = fs.existsSync(dir)
            ? fs.readdirSync(dir).filter((f) => /^Sunday Drive.*\.json$/.test(f))
            : [];
        if (files.length === 0) {
            t.skip(`SKIPPED, NOT PASSED: no Sunday Drive files in ${dir}`);
            return;
        }
        assert.equal(files.length, 97);
        const limit = Number(process.env.SUNDAY_DRIVE_LIMIT);
        const runFiles = Number.isInteger(limit) && limit > 0 ? files.slice(0, limit) : files;

        const started = Date.now();
        let stepsChecked = 0;
        let stopsChecked = 0;
        let expectedTotal = 0;
        let skippedTotal = 0;
        let stopsTotal = 0;
        for (const [index, name] of runFiles.entries()) {
            const text = fs.readFileSync(path.join(dir, name), 'utf8');
            const read = readScript(text);
            assert.equal(read.ok, true, `${name}: ${read.reason}`);
            const expectedSteps = (read.script.left?.length ?? 0) + (read.script.right?.length ?? 0);
            const { skipped, stops } = stepsSkippedByEndRule(read);
            const expectedApplied = expectedSteps - skipped;
            expectedTotal += expectedSteps;
            skippedTotal += skipped;
            stopsTotal += stops;

            const page = await loadPlayer({ mode: 'drive', sessId: `sunday${String(index).padStart(3, '0')}` });
            try {
                page.socket.receive('driverToken', `token-${name}`);
                page.clock.advance(0);
                const audio = page.module('/js/player/audio.js');
                let pageSteps = 0;
                let pageStops = 0;
                const failures = [];
                const emit = page.socket.emit.bind(page.socket);
                page.socket.emit = (event, data) => {
                    const isStep = (event === 'left' || event === 'right') && data &&
                        data.stopAtTarget !== true && data.amFollowsRamp !== true;
                    if (isStep && data.active === false) {
                        // A STOP step: the channel is stopped, its modulators taken to 0
                        const mods = event === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2];
                        if (page.$('#controls').attr(`data-${event}-playing`) !== 'false') {
                            failures.push(`${name} ${event}: a STOP step left the channel playing`);
                        }
                        for (const [which, mod] of mods.entries()) {
                            const actual = modulatorTarget(mod.output.gain);
                            if (actual !== 0) {
                                failures.push(`${name} ${event} mod ${which}: ${actual} at a STOP, not 0`);
                            }
                        }
                        pageSteps++;
                        pageStops++;
                        stepsChecked++;
                        stopsChecked++;
                    } else if (isStep) {
                        const expected = prePr11Depths(data);
                        const mods = event === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2];
                        for (const [which, mod] of mods.entries()) {
                            const actual = lastLinearTarget(mod.output.gain);
                            if (!Number.isFinite(actual) || Math.abs(actual - expected[which]) >= 1e-12) {
                                failures.push(
                                    `${name} ${event} mod ${which}: ${actual} against pre-PR #11 ${expected[which]}`,
                                );
                            }
                        }
                        pageSteps++;
                        stepsChecked++;
                    }
                    return emit(event, data);
                };

                const picker = page.window.document.getElementById('load-file-picker');
                const file = new page.window.File([text], name, { type: 'application/json' });
                Object.defineProperty(picker, 'files', { value: [file], configurable: true });
                page.$(picker).trigger('change');
                for (let i = 0; i < 20; i++) await settle();
                // The 100 ms ramp tick writes no AM gain outside a resume fade, and no
                // corpus step has amFollowsRamp; dropping its timer keeps 362 hours of
                // script time from running millions of ticks while every step still
                // applies through the real ScriptPlayer#tick. The load's pending
                // timeouts only show status messages or re-apply the resume preamble,
                // which is not a file step.
                for (const [id, timer] of [...page.clock.timers.entries()]) {
                    if (timer.every === 100 || timer.every === null) page.clock.timers.delete(id);
                }

                const span = Math.max(0, read.duration - read.firstStamp);
                page.clock.advance(span + expectedSteps * 250 + 1000);
                assert.deepEqual(failures, [], `${name}: pre-PR #11 AM depths`);
                assert.equal(pageSteps, expectedApplied, `${name}: applied left/right steps`);
                assert.equal(pageStops, stops, `${name}: STOP steps that stopped their channel`);
                assert.deepEqual(page.errors, [], `${name}: page errors`);
            } finally {
                page.close();
            }
        }
        if (runFiles.length === files.length) {
            assert.equal(expectedTotal, 36224);
            assert.equal(stepsChecked, 36224 - skippedTotal);
        }
        assert.equal(stepsChecked, expectedTotal - skippedTotal);
        assert.equal(stopsChecked, stopsTotal);
        console.log(
            `Sunday Drive corpus: ${runFiles.length} files, ${stepsChecked} steps applied `
                + `(${stepsChecked - stopsChecked} at their pre-PR #11 depths, ${stopsChecked} STOPs), `
                + `${skippedTotal} skipped by today's end rule (of ${expectedTotal}) in `
                + `${((Date.now() - started) / 1000).toFixed(1)} s`,
        );
    },
);
