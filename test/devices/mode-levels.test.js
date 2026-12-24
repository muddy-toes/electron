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

test('a stop in either mode never raises the device level through the 50 ms fade', async (t) => {
    for (const mode of ['fixed', 'relative']) {
        for (const depth of [100, -100]) {
            const label = `${mode} depth ${depth}`;
            await t.test(label, async (t2) => {
                const page = await openPage(label);
                t2.after(() => page.close());
                const { socket, clock } = page;
                socket.receive(
                    'left',
                    channel({ amMode: mode, volume: 60, amType: 'sine', amDepth: depth, amFreq: 2 }),
                );
                clock.advance(1000);
                const atClick = W_COMBOS.map(([w1, w2]) => ampAt(page, 'left', w1, w2));
                assert.ok(Math.max(...atClick) > 0, `${label}: the channel sounds at the click`);
                socket.receive('left', { active: false, amMode: mode });
                const t0 = clock.now;
                for (let ms = 0; ms <= 50; ms++) {
                    W_COMBOS.forEach(([w1, w2], i) => {
                        const amp = ampAt(page, 'left', w1, w2);
                        assert.ok(
                            amp <= atClick[i] + 1e-9,
                            `${label} ${clock.now - t0} ms into the stop w=(${w1},${w2}): ` +
                                `${amp} above ${atClick[i]} at the click`,
                        );
                    });
                    clock.advance(1);
                }
                assert.deepEqual(page.errors, []);
            });
        }
    }
});

test('a stop part way into a mode fade never raises the device level through the 50 ms fade', async (t) => {
    for (const mode of ['fixed', 'relative']) {
        for (const depth of [100, -100]) {
            const other = mode === 'fixed' ? 'relative' : 'fixed';
            const label = `${mode} depth ${depth}, stopped 17 ms into the mode fade`;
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
                    channel({ amMode: mode, volume: 60, amType: 'sine', amDepth: depth, amFreq: 2 }),
                );
                clock.advance(17);
                const modeFade = page.module('/js/player/audio.js').leftOsc.modeFade.gain.value;
                assert.ok(
                    modeFade > 0 && modeFade < 1,
                    `${label}: the mode fade is part way at the click: ${modeFade}`,
                );
                const atClick = W_COMBOS.map(([w1, w2]) => ampAt(page, 'left', w1, w2));
                assert.ok(Math.max(...atClick) > 0, `${label}: the channel sounds at the click`);
                socket.receive('left', { active: false, amMode: mode });
                const t0 = clock.now;
                for (let ms = 0; ms <= 50; ms++) {
                    W_COMBOS.forEach(([w1, w2], i) => {
                        const amp = ampAt(page, 'left', w1, w2);
                        assert.ok(
                            amp <= atClick[i] + 1e-9,
                            `${label} ${clock.now - t0} ms into the stop w=(${w1},${w2}): ` +
                                `${amp} above ${atClick[i]} at the click`,
                        );
                    });
                    clock.advance(1);
                }
                assert.deepEqual(page.errors, []);
            });
        }
    }
});
