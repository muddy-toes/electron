'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { channelMessageAfter, cleanChannelMessage } = require('../../server/message-limits.js');

test("a playing channel's volume ramp moves on by the time passed, and ends at its target", () => {
    const fade = { active: true, volume: 70, rampTarget: 0, rampRate: 10 };
    assert.deepEqual(channelMessageAfter(fade, 3000), { ...fade, volume: 40 });
    assert.deepEqual(channelMessageAfter(fade, 60000), { ...fade, volume: 0, rampRate: 0 });
});

test("a stopped channel's ramps stay where the STOP left them", () => {
    const stopped = { active: false, volume: 32, rampTarget: 100, rampRate: 1, freq: 500, freqRampRate: 2 };
    assert.deepEqual(channelMessageAfter(stopped, 120000), stopped);
});

test("a frequency ramp moves as a player's does, 0.1 Hz at a time, every 100 ms", () => {
    const at = (freqRampRate) => channelMessageAfter({ active: true, freq: 100, freqRampRate }, 60000).freq;
    assert.equal(at(0.04), 100);
    assert.equal(at(0.06), 160);
    assert.equal(at(-0.03), 100);
    assert.equal(at(-5), 10);
});

test('a fade with stopAtTarget is stopped once it reaches its target, and not before', () => {
    const fade = { active: true, volume: 50, rampTarget: 0, rampRate: 10, stopAtTarget: true };
    assert.equal(channelMessageAfter(fade, 4900).active, true);
    assert.equal(channelMessageAfter(fade, 5000).active, false);
});

test("a playlist step's numbers stored as text ramp as numbers", () => {
    const step = { active: true, volume: '70', rampTarget: '0', rampRate: '10', freq: '100', freqRampRate: '1' };
    const after = channelMessageAfter(step, 1000);
    assert.equal(after.volume, 60);
    assert.equal(after.freq, 110);
});

test('a channel update is stored as riders play it: numbers clamped to their ranges, so a late rider catches up from there', () => {
    const sent = cleanChannelMessage({
        sessId: 'clamped001',
        active: true,
        volume: 400,
        freq: 5,
        fmDepth: 5000,
        rampTarget: 0,
        rampRate: 10,
        freqRampRate: -40,
        tOn: 90,
        tAtt: 70,
        amDepth: null,
    });
    assert.deepEqual(
        {
            volume: sent.volume,
            freq: sent.freq,
            fmDepth: sent.fmDepth,
            freqRampRate: sent.freqRampRate,
            tOn: sent.tOn,
            tAtt: sent.tAtt,
        },
        { volume: 100, freq: 10, fmDepth: 1000, freqRampRate: -10, tOn: 60, tAtt: 60 },
    );
    assert.equal(sent.amDepth, null, 'an empty field stays empty');
    // Live riders are silent after 10 s; one joining at 30 s is silent too, not at 100
    assert.equal(channelMessageAfter(sent, 30000).volume, 0);
    // A playlist's stored step, not cleaned on the way in, is clamped on the way out
    assert.equal(channelMessageAfter({ active: true, volume: '400', rampTarget: 0, rampRate: 10 }, 5000).volume, 50);
});
