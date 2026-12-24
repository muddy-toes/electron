'use strict';

// A rider page fed seeded arbitrary channel messages never throws, never leaves a
// channel half-switched between its two AM wirings, and ends silent after a stop.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { channelLevel } = require('../../shared/am-modes.js');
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

function assertStartedChannelsMatch(page, label) {
    const audio = page.module('/js/player/audio.js');
    const channels = page.module('/js/player/channels.js');
    for (const ch of ['left', 'right']) {
        const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
        if (!osc.started) continue;
        const mode = channels.soundingMode(ch);
        assert.ok(mode === 'fixed' || mode === 'relative', `${label} ${ch}: sounding mode ${mode}`);
        assert.equal(channels.formMode(ch), mode, `${label} ${ch}: form mode against sounding mode`);
        const mods = ch === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2];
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

test('a rider page survives 500 arbitrary messages and ends silent', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'fuzzride01' });
    try {
        page.$('#initialize-audio a').trigger('click');
        page.clock.advance(0);
        const { socket, clock } = page;
        const random = seededRandom(20261223);
        const base = channel({});
        const fields = ['left', 'right'];
        for (let i = 0; i < 500; i++) {
            let message;
            if (i % 2 === 0) {
                message = structuredClone(base);
                message.amMode = random() < 0.5 ? 'relative' : 'fixed';
                message = mutateLeaf(random, message);
            } else {
                message = arbitraryJson(random, 3);
            }
            const ch = fields[random() < 0.5 ? 0 : 1];
            socket.receive(ch, message);
            clock.advance(50);
            if (page.errors.length > 0) {
                assert.deepEqual(page.errors, [], `message ${i} threw: ${JSON.stringify(message)}`);
            }
            assertStartedChannelsMatch(page, `message ${i} on ${ch}`);
        }

        for (const ch of fields) socket.receive(ch, { active: false });
        clock.advance(1000);
        for (const ch of fields) {
            const audio = page.module('/js/player/audio.js');
            const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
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
});
