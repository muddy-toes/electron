'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { channelMessageAfter } = require('../messageLimits.js');

test('a playing channel\'s volume ramp moves on by the time passed, and ends at its target', () => {
    const fade = { active: true, volume: 70, rampTarget: 0, rampRate: 10 };
    assert.deepEqual(channelMessageAfter(fade, 3000), { ...fade, volume: 40 });
    assert.deepEqual(channelMessageAfter(fade, 60000), { ...fade, volume: 0, rampRate: 0 });
});

test('a stopped channel\'s ramps stay where the STOP left them', () => {
    const stopped = { active: false, volume: 32, rampTarget: 100, rampRate: 1, freq: 500, freqRampRate: 2 };
    assert.deepEqual(channelMessageAfter(stopped, 120000), stopped);
});

test('a frequency ramp moves as a player\'s does, 0.1 Hz at a time, every 100 ms', () => {
    const at = (freqRampRate) => channelMessageAfter({ active: true, freq: 100, freqRampRate }, 60000).freq;
    assert.equal(at(0.04), 100);
    assert.equal(at(0.06), 160);
    assert.equal(at(-0.03), 100);
    assert.equal(at(-5), 10);
});

test('a playlist step\'s numbers stored as text ramp as numbers', () => {
    const step = { active: true, volume: '70', rampTarget: '0', rampRate: '10', freq: '100', freqRampRate: '1' };
    const after = channelMessageAfter(step, 1000);
    assert.equal(after.volume, 60);
    assert.equal(after.freq, 110);
});
