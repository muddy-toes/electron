'use strict';

// A rider page fed seeded arbitrary channel messages never throws, never leaves a
// channel half-switched between its two AM wirings, and ends silent after a stop.
// Every 25 messages it is left alone for 600 ms, and then each channel must play what
// its form says: the modulators at their applied depths, the graph at the formula.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel, modeOf, modeSpec } = require('../../shared/am-modes.js');
const { arbitraryJson, mutateLeaf, seededRandom } = require('../helpers/arbitrary.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

function channel(fields) {
    return {
        active: true,
        volume: 50,
        freq: 500,
        amType: 'sine',
        amDepth: 20,
        amFreq: 2,
        amType2: 'square',
        amDepth2: 10,
        amFreq2: 1,
        fmType: 'none',
        fmDepth: 10,
        fmFreq: 0,
        rampRate: 0,
        rampTarget: 50,
        freqRampRate: 0,
        tOn: 0.1,
        tOff: 0,
        tAtt: 0.1,
        ...fields,
    };
}

const W_COMBOS = [[-1, -1], [1, 1]];
const QUIET_EVERY = 25;
const QUIET_MS = 600;

function sides(page, ch) {
    const audio = page.module('/js/player/audio.js');
    return {
        osc: ch === 'left' ? audio.leftOsc : audio.rightOsc,
        mods: ch === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2],
    };
}

function assertStartedChannelsMatch(page, label) {
    const channels = page.module('/js/player/channels.js');
    for (const ch of ['left', 'right']) {
        const { osc, mods } = sides(page, ch);
        if (!osc.started) continue;
        const mode = channels.soundingMode(ch);
        assert.ok(mode === 'fixed' || mode === 'relative', `${label} ${ch}: sounding mode ${mode}`);
        assert.equal(channels.formMode(ch), mode, `${label} ${ch}: form mode against sounding mode`);
        // The modulators' gains are what the form was applied to, mid-ramp included
        const [d1, d2] = mods.map((mod) => mod.output.gain.value);
        for (const [w1, w2] of W_COMBOS) {
            const actual = channelLevelFromGraph(page, ch, { w1, w2 });
            const expected = channelLevel(mode, {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                am: [d1 * w1, d2 * w2],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `${label} ${ch} ${mode} w=(${w1},${w2}): graph ${actual} against formula ${expected}`,
            );
        }
    }
}

// The AM pair the channel's form holds, as applyToChannel reads it
function formAm(page, ch) {
    const $col = page.$(`#${ch}-channel-column`);
    return [
        {
            type: $col.find('select[name="am-type"]').val(),
            depth: $col.find('input[name="am-depth"]').val(),
            freq: $col.find('input[name="am-frequency"]').val(),
        },
        {
            type: $col.find('select[name="am2-type"]').val(),
            depth: $col.find('input[name="am2-depth"]').val(),
            freq: $col.find('input[name="am2-frequency"]').val(),
        },
    ];
}

// Whether a message reaching a rider page starts the channel, and with a followed fade
function appliedBy(message) {
    const m = message && typeof message === 'object' ? message : {};
    const mode = modeOf(m.amMode);
    if (mode === null || !m.active) return null;
    return { followed: m.amFollowsRamp === true };
}

// After a quiet spell: each started channel plays its form. In a fade the AM follows in
// a mode whose AM does not follow the volume, the modulators are scaled down with the
// fade, so they are only held to the mode's depth range there.
function assertChannelsPlayTheirForms(page, label, followed) {
    const channels = page.module('/js/player/channels.js');
    for (const ch of ['left', 'right']) {
        const { osc, mods } = sides(page, ch);
        if (!osc.started) continue;
        const mode = channels.soundingMode(ch);
        const spec = modeSpec(mode);
        const depths = appliedDepths(mode, ...formAm(page, ch));
        if (followed[ch] && !spec.amFollowsVolume) {
            const [lo, hi] = spec.depthRange.map((d) => d / 100);
            mods.forEach((mod, i) => {
                const gain = mod.output.gain.value;
                assert.ok(
                    gain >= lo - 1e-12 && gain <= hi + 1e-12,
                    `${label} ${ch} ${mode} followed: AM ${i + 1} gain ${gain} outside the mode's [${lo}, ${hi}]`,
                );
            });
            continue;
        }
        mods.forEach((mod, i) => {
            const gain = mod.output.gain.value;
            assert.ok(
                Math.abs(gain - depths[i]) < 1e-9,
                `${label} ${ch} ${mode}: AM ${i + 1} gain ${gain} against applied depth ${depths[i]}`,
            );
        });
        for (const [w1, w2] of W_COMBOS) {
            const actual = channelLevelFromGraph(page, ch, { w1, w2 });
            const expected = channelLevel(mode, {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                am: [depths[0] * w1, depths[1] * w2],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `${label} ${ch} ${mode} w=(${w1},${w2}): graph ${actual} against its form's ${expected}`,
            );
        }
    }
}

const REAL_CHOICES = {
    volume: [0, 20, 60, 100],
    rampRate: [0, 0, 5, 10],
    rampTarget: [0, 30, 80],
};
const DEPTHS = { fixed: [0, 30, 100], relative: [-100, -60, 0, 25, 100] };

function pick(random, list) {
    return list[Math.min(list.length - 1, Math.floor(random() * list.length))];
}

// A message built from real fields, in a random mode with depths from its range, ramps
// and the transport's flags, before one leaf is mutated
function realMessage(random, base) {
    const message = structuredClone(base);
    const mode = random() < 0.5 ? 'relative' : 'fixed';
    message.amMode = mode;
    for (const [key, choices] of Object.entries(REAL_CHOICES)) message[key] = pick(random, choices);
    message.amDepth = pick(random, DEPTHS[mode]);
    message.amDepth2 = pick(random, DEPTHS[mode]);
    if (random() < 0.3) message.amFollowsRamp = true;
    if (random() < 0.3) message.stopAtTarget = true;
    return random() < 0.5 ? mutateLeaf(random, message) : message;
}

async function rideFuzz(seed, count, sessId) {
    const page = await loadPlayer({ mode: 'play', sessId });
    try {
        page.$('#initialize-audio a').trigger('click');
        page.clock.advance(0);
        const { socket, clock } = page;
        const random = seededRandom(seed);
        const base = channel({});
        const fields = ['left', 'right'];
        const followed = { left: false, right: false };
        for (let i = 0; i < count; i++) {
            const message = i % 2 === 0 ? realMessage(random, base) : arbitraryJson(random, 3);
            const ch = fields[random() < 0.5 ? 0 : 1];
            socket.receive(ch, message);
            const applied = appliedBy(message);
            if (applied) followed[ch] = applied.followed;
            clock.advance(50);
            if (page.errors.length > 0) {
                assert.deepEqual(page.errors, [], `message ${i} threw: ${JSON.stringify(message)}`);
            }
            assertStartedChannelsMatch(page, `seed ${seed} message ${i} on ${ch}`);
            if ((i + 1) % QUIET_EVERY === 0 || i === count - 1) {
                clock.advance(QUIET_MS);
                assertChannelsPlayTheirForms(page, `seed ${seed} quiet after message ${i}`, followed);
            }
        }

        for (const ch of fields) socket.receive(ch, { active: false });
        clock.advance(1000);
        for (const ch of fields) {
            const { osc } = sides(page, ch);
            assert.equal(Boolean(osc.started), false, `${ch} is stopped`);
            for (const [w1, w2] of W_COMBOS) {
                const level = channelLevelFromGraph(page, ch, { w1, w2 });
                assert.ok(Math.abs(level) < 1e-12, `${ch} w=(${w1},${w2}) after the stop: ${level}`);
            }
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
}

// Its 500 messages and their checks take seconds alone, more beside the rest of the suite
test('a rider page survives 500 arbitrary messages and ends silent', { timeout: 60000 }, async () => {
    await rideFuzz(20261223, 500, 'fuzzride01');
});

test('the quiet check sees a held AM deeper than its depth: Relative -60, then a Fixed fade the AM follows', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'fuzzride02' });
    try {
        page.$('#initialize-audio a').trigger('click');
        page.clock.advance(0);
        const { socket, clock } = page;
        socket.receive('left', channel({ amMode: 'relative', volume: 60, amDepth: -60, amType2: 'none' }));
        clock.advance(QUIET_MS);
        assertChannelsPlayTheirForms(page, 'Relative -60', { left: false, right: false });
        const fade = channel({
            amMode: 'fixed',
            volume: 60,
            amDepth: 30,
            amType2: 'none',
            rampRate: 10,
            rampTarget: 0,
            amFollowsRamp: true,
            stopAtTarget: true,
        });
        socket.receive('left', fade);
        clock.advance(50);
        assertStartedChannelsMatch(page, 'the Fixed fade');
        clock.advance(QUIET_MS);
        assertChannelsPlayTheirForms(page, 'the Fixed fade', { left: true, right: false });
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
