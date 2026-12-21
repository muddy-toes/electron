'use strict';

// The device clock (startDeviceClock in oscillator-sample.js): a timer, and the page's
// audio through an AudioWorklet, which keeps running in a hidden tab where the timer is
// throttled.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');

const WORKLET = '/js/devices/device-clock.worklet.js';

async function startClock(page) {
    const made = [];
    const Base = page.window.AudioWorkletNode;
    page.window.AudioWorkletNode = class extends Base {
        constructor(...args) {
            super(...args);
            made.push(this);
        }
    };
    const ticks = [];
    const stop = page.module('/js/devices/oscillator-sample.js').startDeviceClock(() => ticks.push(page.clock.now));
    // The worklet's module loads in the background
    await new Promise((resolve) => setImmediate(resolve));
    return { made, ticks, stop, context: page.audio() };
}

test('the device clock loads its worklet and ticks 40 times a second on the timer', async (t) => {
    const page = await loadPlayer({ features: { coyote: true } });
    t.after(() => page.close());
    const { made, ticks, stop, context } = await startClock(page);

    assert.ok(context.audioWorklet.modules.includes(WORKLET), 'the worklet module was loaded');
    assert.equal(made.length, 1);
    assert.equal(made[0].kind, 'worklet:device-clock');
    assert.equal(made[0].options.numberOfInputs, 0);
    assert.equal(made[0].options.processorOptions.frames, 512);

    page.clock.advance(1000);
    assert.equal(ticks.length, 41, 'one at the start, then 40 a second');
    stop();
    page.clock.advance(1000);
    assert.equal(ticks.length, 41, 'stopped, it ticks no more');
    assert.equal(made[0].port.onmessage, null);
});

test("the device clock ticks on the audio's messages when the timer is held back", async (t) => {
    const page = await loadPlayer({ features: { coyote: true } });
    t.after(() => page.close());
    const { made, ticks, stop } = await startClock(page);
    const port = made[0].port;

    // A hidden tab: time passes without the timer firing, and the audio wakes the clock
    // every ~10.7 ms. Each wake-up runs the ticks that have come due.
    const start = page.clock.now;
    for (let ms = 10; ms <= 1000; ms += 10) {
        page.clock.now = start + ms;
        port.receive(null);
    }
    assert.equal(ticks.length, 41, 'one at the start, then 40 a second');

    // After a gap the clock resumes, rather than catching up in a burst
    page.clock.now += 5000;
    port.receive(null);
    assert.equal(ticks.length, 42);
    stop();
});

test('the device clock runs on the timer alone when it is stopped before its worklet loads', async (t) => {
    const page = await loadPlayer({ features: { coyote: true } });
    t.after(() => page.close());
    const made = [];
    const Base = page.window.AudioWorkletNode;
    page.window.AudioWorkletNode = class extends Base {
        constructor(...args) {
            super(...args);
            made.push(this);
        }
    };
    const stop = page.module('/js/devices/oscillator-sample.js').startDeviceClock(() => {});
    stop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(made.length, 0, 'no worklet node is made for a stopped clock');
});
