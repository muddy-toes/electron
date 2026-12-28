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

test("a frequency ramp moves as a player's does, at full precision every 100 ms", () => {
    const at = (freqRampRate) => channelMessageAfter({ active: true, freq: 100, freqRampRate }, 60000).freq;
    assert.equal(at(0.04), 124);
    assert.equal(at(0.06), 136);
    assert.equal(at(-0.03), 82);
    assert.equal(at(-5), 10);
    assert.equal(channelMessageAfter({ active: true, freq: 600, freqRampRate: 0.03 }, 1000).freq, 600.3);
});

test('a fade with stopAtTarget is stopped once it reaches its target, and not before', () => {
    const fade = { active: true, volume: 50, rampTarget: 0, rampRate: 10, stopAtTarget: true };
    assert.equal(channelMessageAfter(fade, 4900).active, true);
    assert.equal(channelMessageAfter(fade, 5000).active, false);
});

test('a fade whose sum ends a float hair off its target is stopped at the step a page reaches it', () => {
    // 20 - 0.1 * 182 is 1.8000000000000007, not 1.8; a page's ramp is at 1.800 there and stops
    const fade = { active: true, volume: 20, rampTarget: 1.8, rampRate: 1, stopAtTarget: true };
    const before = channelMessageAfter(fade, 18100);
    assert.equal(before.active, true);
    assert.ok(Math.abs(before.volume - 1.9) < 1e-9, `at 18100 ms: ${before.volume}`);
    const at = channelMessageAfter(fade, 18200);
    assert.equal(at.active, false, 'stopped at 18200 ms');
    assert.equal(at.volume, 1.8);
    assert.equal(at.rampRate, 0);

    const ordinary = channelMessageAfter({ ...fade, stopAtTarget: false }, 18200);
    assert.equal(ordinary.active, true);
    assert.equal(ordinary.volume, 1.8);
    assert.equal(ordinary.rampRate, 0, 'an ordinary ramp ends there too');
});

test('ramps judge their target as reached by the one shared rule', async () => {
    const { rampReached } = await import('../../shared/limits.js');
    assert.equal(rampReached(1.8000000000000007, 1.8), true);
    assert.equal(rampReached(8.881784197001252e-16, 0), true);
    assert.equal(rampReached('1.800', 1.8), true);
    assert.equal(rampReached(1.8004, 1.8), true);
    assert.equal(rampReached(1.801, 1.8), false);
    assert.equal(rampReached(NaN, 0), false);
    assert.equal(rampReached(0, undefined), false);
    assert.equal(rampReached(null, 0), false);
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
    const negative = cleanChannelMessage({ sessId: 'clamped002', active: true, fmDepth: -5000 });
    assert.equal(negative.fmDepth, -1000, 'a negative FM depth is held to -1000, not raised to 0');
    assert.equal(cleanChannelMessage({ sessId: 'clamped003', active: true, fmDepth: -380 }).fmDepth, -380);
    // A playlist's stored step, not cleaned on the way in, is clamped on the way out
    assert.equal(channelMessageAfter({ active: true, volume: '400', rampTarget: 0, rampRate: 10 }, 5000).volume, 50);
});
