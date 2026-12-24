'use strict';

// The device outputs read the level each channel's mode plays through the shared
// deviceLevel, follow a mode change's stop and fade, and never rise during a stop.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, deviceLevel } = require('../../shared/am-modes.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

let sequence = 0;
function freshId() {
    return `dl${++sequence}`;
}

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

async function openPage(label) {
    const page = await loadPlayer({ mode: 'play', sessId: freshId() });
    page.label = label;
    // jsdom's HTMLElement source has p5 think it is Safari, which takes its byte
    // waveform path; the page's floats are read as in the other browsers
    page.window.p5.prototype._isSafari = () => false;
    page.$('#initialize-audio a').trigger('click');
    page.clock.advance(0);
    return page;
}

function sides(page, ch) {
    const audio = page.module('/js/player/audio.js');
    return {
        osc: ch === 'left' ? audio.leftOsc : audio.rightOsc,
        mods: ch === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2],
    };
}

function deviceAmp(page, ch) {
    const sample = page.module('/js/devices/oscillator-sample.js').sampleOscillators();
    return ch === 'left' ? sample.leftAmp : sample.rightAmp;
}

function setSources(page, ch, w1, w2) {
    const { osc, mods } = sides(page, ch);
    const context = page.audio();
    context.sourceValues.set(osc.oscillator, 1);
    context.sourceValues.set(mods[0].oscillator, w1);
    context.sourceValues.set(mods[1].oscillator, w2);
}

function ampAt(page, ch, w1, w2) {
    setSources(page, ch, w1, w2);
    return deviceAmp(page, ch);
}

const W_SINGLE = [-1, -0.5, 0, 0.5, 1];
const W_COMBOS = [[-1, 0], [1, 0]];
const WAVES = ['sine', 'square', 'sawtooth', 'triangle'];

function deviceFormulaPeak(mode, message) {
    const [d1, d2] = appliedDepths(mode, ...amPair(message));
    let peak = 0;
    for (const w1 of W_SINGLE) {
        for (const w2 of W_SINGLE) {
            const level = deviceLevel(mode, {
                volume: message.volume / 100,
                envelope: 1,
                am: [d1 * w1, d2 * w2],
            });
            peak = Math.max(peak, level);
        }
    }
    return peak;
}

test('end to end, both modes: the device level equals the audio level at the same instant', async (t) => {
    const page = await openPage('end to end');
    t.after(() => page.close());
    const { socket, clock } = page;
    for (const mode of ['fixed', 'relative']) {
        for (const wave of WAVES) {
            for (const depth of [100, -100]) {
                for (const both of [false, true]) {
                    const fields = {
                        amMode: mode,
                        volume: 50,
                        amType: wave,
                        amDepth: depth,
                        amFreq: 2,
                    };
                    if (both) {
                        fields.amType2 = WAVES[(WAVES.indexOf(wave) + 1) % WAVES.length];
                        fields.amDepth2 = depth;
                        fields.amFreq2 = 1;
                    }
                    const message = channel(fields);
                    socket.receive('left', message);
                    socket.receive('right', message);
                    clock.advance(1000);
                    for (const ch of ['left', 'right']) {
                        for (const w1 of W_SINGLE) {
                            for (const w2 of W_SINGLE) {
                                const graph = channelLevelFromGraph(page, ch, { w1, w2 });
                                const expected = mode === 'fixed'
                                    ? Math.min(Math.abs(graph), 1)
                                    : Math.min(Math.max(graph, 0), 1);
                                const actual = deviceAmp(page, ch);
                                assert.ok(
                                    Math.abs(actual - expected) < 1e-9,
                                    `${mode} ${wave} depth ${depth} ${both ? 'both' : 'single'} ${ch} ` +
                                        `w=(${w1},${w2}): device ${actual} against ${expected}`,
                                );
                            }
                        }
                    }
                    assert.deepEqual(page.errors, []);
                }
            }
        }
    }
});

test("Fixed device behaviour is today's, abs included", async (t) => {
    const page = await openPage('fixed today');
    t.after(() => page.close());
    const { socket, clock } = page;
    socket.receive('left', channel({ amMode: 'fixed', volume: 10, amType: 'sine', amDepth: 100, amFreq: 2 }));
    clock.advance(1000);

    const atMinus = ampAt(page, 'left', -1, 0);
    const expectedMinus = Math.abs(0.1 - Math.SQRT1_2);
    assert.ok(
        Math.abs(atMinus - expectedMinus) < 1e-9,
        `V 0.1, AM 100, w -1: ${atMinus} against |0.1 - 0.7071| = ${expectedMinus}`,
    );
    assert.ok(atMinus > 0, 'the absolute value is positive');

    const atPlus = ampAt(page, 'left', 1, 0);
    const expectedPlus = Math.min(0.1 + Math.SQRT1_2, 1);
    assert.ok(
        Math.abs(atPlus - expectedPlus) < 1e-9,
        `V 0.1, AM 100, w 1: ${atPlus} against ${expectedPlus}`,
    );
    assert.deepEqual(page.errors, []);
});

test('pain in Relative with AM at +100 and -100: shocks at exactly the pain volume, silence between', async (t) => {
    const cases = [
        { name: 'single +100', fields: { amType: 'sine', amDepth: 100, amFreq: 2 }, ws: W_SINGLE.map((w) => [w, 0]) },
        { name: 'single -100', fields: { amType: 'sine', amDepth: -100, amFreq: 2 }, ws: W_SINGLE.map((w) => [w, 0]) },
        {
            name: 'both +100/-100',
            fields: {
                amType: 'sine',
                amDepth: 100,
                amFreq: 2,
                amType2: 'square',
                amDepth2: -100,
                amFreq2: 1,
            },
            ws: W_SINGLE.flatMap((w1) => W_SINGLE.map((w2) => [w1, w2])),
        },
    ];
    for (const c of cases) {
        await t.test(c.name, async (t2) => {
            const page = await openPage(`pain ${c.name}`);
            t2.after(() => page.close());
            const { socket, clock } = page;
            socket.receive('left', channel({ amMode: 'relative', volume: 60, ...c.fields }));
            clock.advance(1000);

            const channels = page.module('/js/player/channels.js');
            const check = (label, expected) => {
                for (const [w1, w2] of c.ws) {
                    const graph = channelLevelFromGraph(page, 'left', { w1, w2 });
                    assert.ok(
                        Math.abs(graph - expected) < 1e-9,
                        `${c.name} ${label} w=(${w1},${w2}): graph ${graph} against ${expected}`,
                    );
                    const amp = deviceAmp(page, 'left');
                    assert.ok(
                        Math.abs(amp - expected) < 1e-9,
                        `${c.name} ${label} w=(${w1},${w2}): leftAmp ${amp} against ${expected}`,
                    );
                }
            };

            channels.executePain('left', {
                volume: 0.4,
                frequency: 600,
                timeBetweenShocks: 0.1,
                shockDuration: 0.1,
                numberOfShocks: 2,
            });
            check('before the first shock', 0);
            clock.advance(100);
            check('in the first shock', 0.4);
            clock.advance(100);
            check('between the shocks', 0);
            clock.advance(100);
            check('in the second shock', 0.4);
            assert.deepEqual(page.errors, []);
        });
    }
});

test("a mode change's stop and fade in reach the device", async (t) => {
    const cases = [
        {
            name: 'Fixed to Relative +100',
            from: channel({ amMode: 'fixed', volume: 30, amType: 'sine', amDepth: 40, amFreq: 2 }),
            to: channel({ amMode: 'relative', volume: 40, amType: 'sine', amDepth: 100, amFreq: 2 }),
        },
        {
            name: 'Fixed to Relative -100',
            from: channel({ amMode: 'fixed', volume: 30, amType: 'sine', amDepth: 40, amFreq: 2 }),
            to: channel({ amMode: 'relative', volume: 40, amType: 'sine', amDepth: -100, amFreq: 2 }),
        },
        {
            name: 'Relative -100 to Fixed',
            from: channel({ amMode: 'relative', volume: 60, amType: 'sine', amDepth: -100, amFreq: 2 }),
            to: channel({ amMode: 'fixed', volume: 20, amType: 'sine', amDepth: 100, amFreq: 2 }),
        },
    ];
    for (const c of cases) {
        await t.test(c.name, async (t2) => {
            const page = await openPage(c.name);
            t2.after(() => page.close());
            const { socket, clock } = page;
            socket.receive('left', c.from);
            clock.advance(1000);
            const toMode = c.to.amMode;
            const steady = deviceFormulaPeak(toMode, c.to);
            assert.ok(steady > 0, 'the steady device peak is above 0');
            const t0 = clock.now;
            socket.receive('left', c.to);
            const check = (elapsed) => {
                let peak = 0;
                for (const w1 of W_SINGLE) {
                    for (const w2 of W_SINGLE) {
                        peak = Math.max(peak, ampAt(page, 'left', w1, w2));
                    }
                }
                const bound = steady * Math.max(0, elapsed / 500) + 1e-6;
                assert.ok(
                    peak <= bound,
                    `${c.name} at ${elapsed} ms: leftAmp peak ${peak} exceeds ${bound}`,
                );
                return peak;
            };
            check(0);
            let reached = false;
            for (let ms = 10; ms <= 1000; ms += 10) {
                clock.advance(10);
                const elapsed = clock.now - t0;
                const peak = check(elapsed);
                if (!reached && elapsed >= 600) {
                    assert.ok(
                        Math.abs(peak - steady) <= 1e-3,
                        `${c.name} at ${elapsed} ms: leftAmp peak ${peak} against steady ${steady}`,
                    );
                    reached = true;
                }
            }
            assert.ok(reached, 'the steady device peak check ran');
            assert.deepEqual(page.errors, []);
        });
    }
});

// The device level, from the formula, for a channel whose audio graph is at `graph`
function deviceFromGraph(mode, graph) {
    return mode === 'fixed' ? Math.min(Math.abs(graph), 1) : Math.min(Math.max(graph, 0), 1);
}

// leftAmp at w1, w2, checked against the device formula on the audio graph at the same instant
function checkedAmp(page, mode, w1, w2, label) {
    const graph = channelLevelFromGraph(page, 'left', { w1, w2 });
    const amp = deviceAmp(page, 'left');
    const expected = deviceFromGraph(mode, graph);
    // The analysers read the AM as 32-bit floats, and a depth of 40 is not exact in them
    assert.ok(
        Math.abs(amp - expected) < 1e-6,
        `${label} w=(${w1},${w2}): leftAmp ${amp} against ${expected} from the graph's ${graph}`,
    );
    return amp;
}

// The stop cases: Fixed holds a depth of -100 to 0, so that case plays no AM
const STOP_CASES = [
    { mode: 'fixed', depth: 100, label: 'fixed depth 100' },
    { mode: 'fixed', depth: -100, label: 'fixed depth -100, held to 0: no AM' },
    { mode: 'relative', depth: 100, label: 'relative depth 100' },
    { mode: 'relative', depth: -100, label: 'relative depth -100' },
];

// The device reads a stopped oscillator as silence, and a stop counts it stopped from the
// click, so through the 50 ms stop fade leftAmp is 0 whatever the level math gives
function assertSilentThroughStop(page, label) {
    const { clock } = page;
    const audio = page.module('/js/player/audio.js');
    const t0 = clock.now;
    for (let ms = 0; ms <= 60; ms++) {
        assert.equal(audio.leftOsc.started, false, `${label} ${clock.now - t0} ms into the stop: stopped`);
        for (const [w1, w2] of W_COMBOS) {
            assert.equal(
                ampAt(page, 'left', w1, w2),
                0,
                `${label} ${clock.now - t0} ms into the stop w=(${w1},${w2}): leftAmp is silence`,
            );
        }
        clock.advance(1);
    }
}

function assertSoundingAtClick(page, c) {
    const atClick = W_COMBOS.map(([w1, w2]) => ampAt(page, 'left', w1, w2));
    assert.ok(Math.max(...atClick) > 0, `${c.label}: the channel sounds at the click`);
    if (c.mode === 'fixed' && c.depth < 0) {
        assert.equal(atClick[0], atClick[1], `${c.label}: the AM plays nothing, the level is the same at every w`);
    } else {
        assert.notEqual(atClick[0], atClick[1], `${c.label}: the AM plays`);
    }
}

test('a stop in either mode takes the device to silence from the click on', async (t) => {
    for (const c of STOP_CASES) {
        await t.test(c.label, async (t2) => {
            const page = await openPage(c.label);
            t2.after(() => page.close());
            const { socket, clock } = page;
            socket.receive(
                'left',
                channel({ amMode: c.mode, volume: 60, amType: 'sine', amDepth: c.depth, amFreq: 2 }),
            );
            clock.advance(1000);
            assertSoundingAtClick(page, c);
            socket.receive('left', { active: false, amMode: c.mode });
            assertSilentThroughStop(page, c.label);
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a stop part way into a mode fade takes the device to silence from the click on', async (t) => {
    for (const c of STOP_CASES) {
        const other = c.mode === 'fixed' ? 'relative' : 'fixed';
        const label = `${c.label}, stopped 17 ms into the mode fade`;
        await t.test(label, async (t2) => {
            const page = await openPage(label);
            t2.after(() => page.close());
            const { socket, clock } = page;
            socket.receive(
                'left',
                channel({ amMode: other, volume: 60, amType: 'sine', amDepth: 30, amFreq: 2 }),
            );
            clock.advance(1000);
            socket.receive(
                'left',
                channel({ amMode: c.mode, volume: 60, amType: 'sine', amDepth: c.depth, amFreq: 2 }),
            );
            clock.advance(17);
            const modeFade = page.module('/js/player/audio.js').leftOsc.modeFade.gain.value;
            assert.ok(
                modeFade > 0 && modeFade < 1,
                `${label}: the mode fade is part way at the click: ${modeFade}`,
            );
            assertSoundingAtClick(page, { ...c, label });
            socket.receive('left', { active: false, amMode: c.mode });
            assertSilentThroughStop(page, label);
            assert.deepEqual(page.errors, []);
        });
    }
});

// The cases where the oscillator plays on while its level falls or changes
const PLAYING_CASES = [
    { mode: 'fixed', depth: 40 },
    { mode: 'fixed', depth: 100 },
    { mode: 'relative', depth: 100 },
    { mode: 'relative', depth: -100 },
];

test("the on/off cycle's off phase: the device follows the graph every 1 ms and never rises", async (t) => {
    const cycle = { tOn: 0.2, tOff: 0.1, tAtt: 0.05 };
    for (const c of PLAYING_CASES) {
        for (const inModeFade of [false, true]) {
            const label = `${c.mode} depth ${c.depth}${inModeFade ? ', in a mode fade' : ''}`;
            await t.test(label, async (t2) => {
                const page = await openPage(label);
                t2.after(() => page.close());
                const { socket, clock } = page;
                const audio = page.module('/js/player/audio.js');
                const message = channel({
                    amMode: c.mode,
                    volume: 40,
                    amType: 'sine',
                    amDepth: c.depth,
                    amFreq: 2,
                    ...cycle,
                });
                let fallAt;
                if (inModeFade) {
                    const other = c.mode === 'fixed' ? 'relative' : 'fixed';
                    socket.receive('left', { ...message, amMode: other, amDepth: 30 });
                    clock.advance(1000);
                    // The mode change starts the cycle again: its first off phase, 200 ms on
                    socket.receive('left', message);
                    fallAt = clock.now + 200;
                } else {
                    // The fourth off phase: on for 200 ms of every 300
                    socket.receive('left', message);
                    fallAt = clock.now + 1100;
                }
                clock.advance(fallAt - 20 - clock.now);

                let atFall = null;
                while (clock.now <= fallAt + 150) {
                    const elapsed = clock.now - fallAt;
                    const at = `${label} ${elapsed} ms from the off phase`;
                    assert.equal(audio.leftOsc.started, true, `${at}: the oscillator plays on`);
                    const amps = W_COMBOS.map(([w1, w2]) => checkedAmp(page, c.mode, w1, w2, at));
                    if (elapsed === 0) {
                        assert.equal(audio.leftOsc.envelope.gain.value, 1, `${at}: the envelope is open`);
                        const modeFade = audio.leftOsc.modeFade.gain.value;
                        if (inModeFade) {
                            assert.ok(modeFade > 0 && modeFade < 1, `${at}: the mode fade is part way: ${modeFade}`);
                        } else {
                            assert.equal(modeFade, 1, `${at}: no mode fade`);
                        }
                        assert.ok(Math.max(...amps) > 0, `${at}: the channel sounds as the fall begins`);
                        atFall = amps;
                    }
                    if (elapsed === 5) {
                        assert.equal(audio.leftOsc.envelope.gain.value, 0, `${at}: the envelope is closed`);
                    }
                    if (elapsed >= 0 && elapsed < cycle.tOff * 1000) {
                        amps.forEach((amp, i) => {
                            assert.ok(
                                amp <= atFall[i] + 1e-9,
                                `${at} w=(${W_COMBOS[i]}): ${amp} above ${atFall[i]} as the fall began`,
                            );
                        });
                    }
                    if (elapsed >= 5 && elapsed < cycle.tOff * 1000) {
                        amps.forEach((amp) => assert.equal(amp, 0, `${at}: silence in the off phase`));
                    }
                    clock.advance(1);
                }
                assert.ok(atFall, 'the fall was sampled');
                assert.deepEqual(page.errors, []);
            });
        }
    }
});

test("a pain sequence's end restore: the device follows the graph every 1 ms and never rises above the shock", async (t) => {
    const painVolume = 0.95;
    for (const c of PLAYING_CASES) {
        const label = `${c.mode} depth ${c.depth}`;
        await t.test(label, async (t2) => {
            const page = await openPage(label);
            t2.after(() => page.close());
            const { socket, clock } = page;
            const audio = page.module('/js/player/audio.js');
            const message = channel({ amMode: c.mode, volume: 20, amType: 'sine', amDepth: c.depth, amFreq: 2 });
            socket.receive('left', message);
            clock.advance(1000);
            // Below the shock at every w, so the bound is the shock's level
            const steady = deviceFormulaPeak(c.mode, message);
            assert.ok(steady > 0 && steady < painVolume, `${label}: the restored peak ${steady} is under the shock`);

            page.module('/js/player/channels.js').executePain('left', {
                volume: painVolume,
                frequency: 600,
                timeBetweenShocks: 0.1,
                shockDuration: 0.1,
                numberOfShocks: 1,
            });
            // The shock ends, and the channel is restored, 200 ms on
            const fallAt = clock.now + 200;
            clock.advance(190);

            let sawRestore = false;
            while (clock.now <= fallAt + 400) {
                const elapsed = clock.now - fallAt;
                const at = `${label} ${elapsed} ms from the shock's end`;
                assert.equal(audio.leftOsc.started, true, `${at}: the oscillator plays on`);
                const amps = W_COMBOS.map(([w1, w2]) => checkedAmp(page, c.mode, w1, w2, at));
                if (elapsed < 0) {
                    amps.forEach((amp) => assert.ok(Math.abs(amp - painVolume) < 1e-9, `${at}: in the shock`));
                } else {
                    amps.forEach((amp) => {
                        assert.ok(amp <= painVolume + 1e-9, `${at}: ${amp} above the shock's ${painVolume}`);
                        assert.ok(amp <= steady + 1e-6, `${at}: ${amp} above the restored peak ${steady}`);
                    });
                    if (elapsed === 0) {
                        amps.forEach((amp) => assert.equal(amp, 0, `${at}: the restore starts from silence`));
                    }
                    if (elapsed >= 300 && amps.some((amp) => amp > 0)) sawRestore = true;
                }
                clock.advance(1);
            }
            assert.ok(sawRestore, `${label}: the restored channel plays`);
            assert.deepEqual(page.errors, []);
        });
    }
});
