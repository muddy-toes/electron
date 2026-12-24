'use strict';

// Relative's audio wiring: its levels match the shared formula through volume ramps,
// its carrier is as loud as Fixed's, switching modes keeps the AM analysers fed, and
// repeated switching creates one Relative stage per channel.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

function channel(fields) {
    return {
        active: true,
        volume: 50,
        freq: 500,
        amType: 'none',
        amDepth: 10,
        amFreq: 0,
        amType2: 'none',
        amDepth2: 10,
        amFreq2: 0,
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

function amPair(message) {
    return [
        { type: message.amType, depth: message.amDepth, freq: message.amFreq },
        { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
    ];
}

async function loadRidingPage(sessId, features = {}) {
    const page = await loadPlayer({ mode: 'play', sessId, features });
    page.$('#initialize-audio a').trigger('click');
    page.clock.advance(0);
    return page;
}

test('the graph helper measures after the mode fade: modeFade at 0.5 halves the reading', async () => {
    const page = await loadRidingPage('relfade01');
    try {
        page.socket.receive('left', channel({ volume: 50 }));
        page.clock.advance(1000);
        const audio = page.module('/js/player/audio.js');
        const osc = audio.leftOsc;
        assert.ok(osc.modeFade, 'the channel has a mode fade gain stage');
        assert.ok(Math.abs(osc.modeFade.gain.value - 1) < 1e-12, `at full: ${osc.modeFade.gain.value}`);
        const before = channelLevelFromGraph(page, 'left');
        assert.ok(Math.abs(before - 0.5) < 1e-6, `before the fade: ${before}`);
        audio.setGainNow(osc.modeFade.gain, 0.5);
        const after = channelLevelFromGraph(page, 'left');
        assert.ok(Math.abs(after - 0.25) < 1e-6, `at modeFade 0.5: ${after}`);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('Relative levels from the graph match the formula, through volume ramps', async () => {
    const page = await loadRidingPage('rellevel01');
    try {
        const { socket, clock } = page;
        const audio = page.module('/js/player/audio.js');
        const osc = audio.leftOsc;
        const step = channel({
            amMode: 'relative',
            volume: 50,
            amType: 'sine',
            amDepth: -60,
            amFreq: 2,
        });
        socket.receive('left', step);
        clock.advance(1000);
        const [d1] = appliedDepths('relative', ...amPair(step));
        assert.ok(Math.abs(d1 + 0.6) < 1e-12, `the applied relative depth is -0.6: ${d1}`);
        for (const w1 of [1, -1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1 });
            const expected = channelLevel('relative', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value,
                am: [d1 * w1, 0],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `steady w1=${w1}: graph ${actual} against formula ${expected}`,
            );
            const value = w1 === 1 ? 0.2 : 0.8;
            assert.ok(Math.abs(actual - value) < 1e-6, `steady w1=${w1}: ${actual} against ${value}`);
        }

        const ramped = channel({
            amMode: 'relative',
            volume: 50,
            rampRate: 10,
            rampTarget: 80,
            amType: 'sine',
            amDepth: -60,
            amFreq: 2,
        });
        socket.receive('left', ramped);
        for (let tick = 1; tick <= 30; tick++) {
            clock.advance(100);
            for (const w1 of [1, -1]) {
                const actual = channelLevelFromGraph(page, 'left', { w1 });
                const expected = channelLevel('relative', {
                    volume: osc.output.gain.value,
                    envelope: osc.envelope.gain.value,
                    am: [d1 * w1, 0],
                });
                assert.ok(
                    Math.abs(actual - expected) < 1e-6,
                    `tick ${tick} w1=${w1}: graph ${actual} against formula ${expected}`,
                );
            }
        }
        assert.equal(page.$('#left-channel-column input[name="volume"]').val(), '80.000');

        const both = channel({
            amMode: 'relative',
            volume: 50,
            amType: 'sine',
            amDepth: 100,
            amFreq: 2,
            amType2: 'sine',
            amDepth2: -100,
            amFreq2: 2,
        });
        socket.receive('left', both);
        clock.advance(1000);
        const [b1, b2] = appliedDepths('relative', ...amPair(both));
        assert.ok(Math.abs(b1 - 0.5) < 1e-12 && Math.abs(b2 + 0.5) < 1e-12, `both on: ${b1}, ${b2}`);
        for (const w of [-1, 0, 1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1: w, w2: w });
            const expected = channelLevel('relative', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value,
                am: [b1 * w, b2 * w],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `+100/-100 at w=${w}: graph ${actual} against formula ${expected}`,
            );
            assert.ok(Math.abs(actual - 0.5) < 1e-6, `+100/-100 at w=${w}: ${actual} against V 0.5`);
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('at the same volume number Relative carrier is as loud as Fixed', async () => {
    const page = await loadRidingPage('relcarr01');
    try {
        const { socket, clock } = page;
        socket.receive('left', channel({ amMode: 'fixed', volume: 50 }));
        clock.advance(1000);
        const fixed = channelLevelFromGraph(page, 'left');
        assert.ok(Math.abs(fixed - 0.5) < 1e-6, `Fixed carrier: ${fixed}`);
        socket.receive('left', channel({ amMode: 'relative', volume: 50 }));
        clock.advance(1000);
        const relative = channelLevelFromGraph(page, 'left');
        assert.ok(Math.abs(relative - 0.5) < 1e-6, `Relative carrier: ${relative}`);
        assert.ok(Math.abs(relative - fixed) < 1e-9, `Relative ${relative} against Fixed ${fixed}`);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('Fixed -> Relative -> Fixed -> Relative: levels match each mode, and the AM analysers keep their input', async () => {
    const page = await loadRidingPage('relswitch1');
    try {
        const { socket, clock } = page;
        const audio = page.module('/js/player/audio.js');
        const context = page.audio();
        const pairs = [['wavLa', 'modL'], ['wavLa2', 'modL2'], ['wavRa', 'modR'], ['wavRa2', 'modR2']];
        const fields = {
            volume: 50,
            amType: 'sine',
            amDepth: 50,
            amFreq: 2,
            amType2: 'square',
            amDepth2: 30,
            amFreq2: 1,
        };
        for (const mode of ['fixed', 'relative', 'fixed', 'relative']) {
            const step = channel({ ...fields, amMode: mode });
            socket.receive('left', step);
            socket.receive('right', step);
            clock.advance(1000);
            for (const ch of ['left', 'right']) {
                const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
                const [d1, d2] = appliedDepths(mode, ...amPair(step));
                for (const [w1, w2] of [[-1, -1], [0, 0], [1, 1], [1, -1]]) {
                    const actual = channelLevelFromGraph(page, ch, { w1, w2 });
                    const expected = channelLevel(mode, {
                        volume: osc.output.gain.value,
                        envelope: osc.envelope.gain.value,
                        am: [d1 * w1, d2 * w2],
                    });
                    assert.ok(
                        Math.abs(actual - expected) < 1e-6,
                        `${mode} ${ch} w=(${w1},${w2}): graph ${actual} against formula ${expected}`,
                    );
                }
            }
            // p5 restarts an oscillator on every start, calling oscillator.disconnect()
            // on its inner node; the AM analysers must still be fed by the modulators.
            for (const [wavName, modName] of pairs) {
                const wav = audio[wavName];
                const mod = audio[modName];
                context.sourceValues.set(mod.oscillator, 0.5);
                const expected = context.signalAt(mod.output);
                const got = wav.waveform('float')[0];
                assert.ok(Math.abs(got) > 0.05, `${mode} ${wavName} lost its modulator input: ${got}`);
                assert.ok(
                    Math.abs(got - expected) < 0.03,
                    `${mode} ${wavName}: waveform ${got} against signal ${expected}`,
                );
            }
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('Relative enter on a channel whose modulators were never connected', async () => {
    const page = await loadRidingPage('relnever1');
    try {
        const { socket, clock } = page;
        const audio = page.module('/js/player/audio.js');
        const mod = audio.modL;
        const panner = mod.panner.stereoPanner ?? mod.panner.input;
        assert.equal(panner._outputs.size, 0, 'the modulators start with no panner-to-volume link');
        const step = channel({
            amMode: 'relative',
            volume: 50,
            amType: 'sine',
            amDepth: 50,
            amFreq: 2,
        });
        socket.receive('left', step);
        clock.advance(1000);
        assert.equal(panner._outputs.size, 0, 'Relative adds no panner-to-volume link');
        const [d1] = appliedDepths('relative', ...amPair(step));
        for (const w1 of [1, -1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1 });
            const expected = channelLevel('relative', {
                volume: audio.leftOsc.output.gain.value,
                envelope: audio.leftOsc.envelope.gain.value,
                am: [d1 * w1, 0],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `w1=${w1}: graph ${actual} against formula ${expected}`,
            );
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a thousand alternating messages leave one Relative stage per channel', async () => {
    const page = await loadRidingPage('relstage1', { promode: false });
    try {
        const { socket, clock } = page;
        const audio = page.module('/js/player/audio.js');
        const context = page.audio();
        const gainsBefore = new Set([...context._nodes].filter((node) => node.kind === 'gain'));
        for (let i = 0; i < 1000; i++) {
            const ch = i < 500 ? 'left' : 'right';
            const index = i % 500;
            const mode = index % 2 === 0 ? 'fixed' : 'relative';
            socket.receive(ch, channel({ amMode: mode, volume: 50 }));
        }
        clock.advance(1000);
        const created = [...context._nodes].filter((node) => node.kind === 'gain' && !gainsBefore.has(node));
        assert.ok(created.length <= 4, `gain nodes created after load: ${created.length}, at most 2 per channel`);
        for (const ch of ['left', 'right']) {
            const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
            const stage = osc.relStage;
            assert.ok(stage, `${ch} has its Relative stage`);
            assert.equal(stage._outputs.size, 1, `${ch} Relative stage has one output`);
            assert.ok(stage._outputs.has(osc.envelope), `${ch} Relative stage feeds the envelope`);
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a Relative stop never raises the level: the AM is held through the 50 ms fade, then zeroed', async (t) => {
    const cases = [];
    for (const depth of [100, -100]) {
        cases.push({ name: `single ${depth}`, fields: { amDepth: depth }, ws: [[-1, 0], [1, 0]] });
        for (const depth2 of [100, -100]) {
            cases.push({
                name: `both ${depth}/${depth2}`,
                fields: { amDepth: depth, amType2: 'sine', amDepth2: depth2, amFreq2: 3 },
                ws: [[-1, -1], [-1, 1], [1, -1], [1, 1]],
            });
        }
    }
    for (const [index, c] of cases.entries()) {
        await t.test(c.name, async () => {
            const page = await loadRidingPage(`relstop${index.toString(36).padStart(3, '0')}`);
            try {
                const { socket, clock } = page;
                const audio = page.module('/js/player/audio.js');
                const step = channel({ amMode: 'relative', volume: 60, amType: 'sine', amFreq: 2, ...c.fields });
                socket.receive('left', step);
                clock.advance(1000);
                const [d1, d2] = appliedDepths('relative', ...amPair(step));
                const atClick = c.ws.map(([w1, w2]) => channelLevelFromGraph(page, 'left', { w1, w2 }));
                c.ws.forEach(([w1, w2], i) => {
                    const expected = channelLevel('relative', { volume: 0.6, envelope: 1, am: [d1 * w1, d2 * w2] });
                    assert.ok(Math.abs(atClick[i] - expected) < 1e-6, `at the click w=(${w1},${w2}): ${atClick[i]}`);
                });
                socket.receive('left', { active: false, amMode: 'relative' });
                const t0 = clock.now;
                for (let ms = 0; ms <= 50; ms++) {
                    c.ws.forEach(([w1, w2], i) => {
                        const level = channelLevelFromGraph(page, 'left', { w1, w2 });
                        assert.ok(
                            level <= atClick[i] + 1e-9,
                            `${c.name} ${clock.now - t0} ms into the stop w=(${w1},${w2}): ` +
                                `${level} above ${atClick[i]} at the click`,
                        );
                    });
                    clock.advance(1);
                }
                clock.advance(10);
                assert.equal(Boolean(audio.leftOsc.started), false, 'the channel stopped');
                assert.equal(audio.modL.output.gain.value, 0, 'AM 1 is zeroed at the stop end');
                assert.equal(audio.modL2.output.gain.value, 0, 'AM 2 is zeroed at the stop end');
                assert.deepEqual(page.errors, []);
            } finally {
                page.close();
            }
        });
    }
});

test('a Fixed stop still fades its AM to 0 with the volume over 50 ms', async () => {
    const page = await loadRidingPage('fixstop001');
    try {
        const { socket, clock } = page;
        const audio = page.module('/js/player/audio.js');
        socket.receive('left', channel({ amMode: 'fixed', volume: 60, amType: 'sine', amDepth: 40, amFreq: 2 }));
        clock.advance(1000);
        assert.ok(Math.abs(audio.modL.output.gain.value - 0.4) < 1e-12, 'AM 1 plays its depth');
        socket.receive('left', { active: false });
        clock.advance(25);
        const gain = audio.modL.output.gain.value;
        assert.ok(Math.abs(gain - 0.2) < 1e-9, `AM 1 halfway down the stop fade: ${gain}`);
        clock.advance(30);
        assert.equal(audio.modL.output.gain.value, 0, 'AM 1 at 0 after the stop fade');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
