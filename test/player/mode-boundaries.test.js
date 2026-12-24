'use strict';

// A channel never changes mode while sounding: every cross-mode start rises through
// the 0.5 s mode fade, and an active: false message only ever stops.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');
const {
    W_COMBOS,
    amPair,
    assertModeFadeBound,
    checkBoundAt,
    formulaPeak,
    graphPeak,
} = require('../helpers/mode-bounds.js');

let sequence = 0;
function freshId() {
    return `mb${++sequence}`;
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

async function openPage(mode, label) {
    const page = await loadPlayer({ mode, sessId: freshId() });
    // jsdom's HTMLElement source has p5 think it is Safari, which takes its byte
    // waveform path; the page's floats are read as in the other browsers
    page.window.p5.prototype._isSafari = () => false;
    if (mode === 'play') {
        page.$('#initialize-audio a').trigger('click');
        page.clock.advance(0);
    }
    page.label = label;
    return page;
}

function stepFields({ tAtt, cycle, volume = 60, amDepth = 60 }) {
    return {
        volume,
        amType: 'sine',
        amDepth,
        amFreq: 2,
        tOn: cycle ? 1 : 0.1,
        tOff: cycle ? 0.5 : 0,
        tAtt,
    };
}

function combos() {
    const out = [];
    for (const tAtt of [0, 0.1]) {
        for (const cycle of [false, true]) {
            for (const pageMode of ['play', 'drive']) {
                out.push({ tAtt, cycle, pageMode });
            }
        }
    }
    return out;
}

function comboLabel({ tAtt, cycle, pageMode }) {
    return `tAtt ${tAtt} ${cycle ? 'cycle' : 'no cycle'} ${pageMode}`;
}

// Each samples 8 page setups for a second or more: seconds alone, several times that beside the
// rest of the suite, past its 10 s default
const SLOW = { timeout: 60000 };

test('a cross-mode message while playing rises through the 0.5 s mode fade', SLOW, async (t) => {
    for (const combo of combos()) {
        await t.test(comboLabel(combo), async (t2) => {
            const { tAtt, cycle, pageMode } = combo;
            const page = await openPage(pageMode, comboLabel(combo));
            t2.after(() => page.close());
            const { socket, clock } = page;
            const fields = stepFields({ tAtt, cycle });
            socket.receive('left', channel({ ...fields, amMode: 'fixed', volume: 30, amDepth: 40 }));
            clock.advance(200);
            const after = channel({ ...fields, amMode: 'relative', volume: 60, amDepth: 60 });
            const t0 = clock.now;
            socket.receive('left', after);
            assertModeFadeBound(page, t0, formulaPeak('relative', after), { label: comboLabel(combo) });
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a cross-mode start after a stop rises through the 0.5 s mode fade', SLOW, async (t) => {
    for (const combo of combos()) {
        await t.test(comboLabel(combo), async (t2) => {
            const { tAtt, cycle, pageMode } = combo;
            const page = await openPage(pageMode, comboLabel(combo));
            t2.after(() => page.close());
            const { socket, clock } = page;
            const fields = stepFields({ tAtt, cycle });
            socket.receive('left', channel({ ...fields, amMode: 'fixed', volume: 30, amDepth: 40 }));
            clock.advance(100);
            socket.receive('left', { active: false, amMode: 'fixed' });
            clock.advance(200);
            const audio = page.module('/js/player/audio.js');
            assert.equal(Boolean(audio.leftOsc.started), false, 'the channel stopped');
            const after = channel({ ...fields, amMode: 'relative', volume: 60, amDepth: 60 });
            const t0 = clock.now;
            socket.receive('left', after);
            assertModeFadeBound(page, t0, formulaPeak('relative', after), { label: comboLabel(combo) });
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a cross-mode start followed by a same-mode step 100 ms later does not shorten the fade', SLOW, async (t) => {
    for (const combo of combos()) {
        await t.test(comboLabel(combo), async (t2) => {
            const { tAtt, cycle, pageMode } = combo;
            const page = await openPage(pageMode, comboLabel(combo));
            t2.after(() => page.close());
            const { socket, clock } = page;
            const fields = stepFields({ tAtt, cycle });
            socket.receive('left', channel({ ...fields, amMode: 'fixed', volume: 30, amDepth: 40 }));
            clock.advance(100);
            socket.receive('left', { active: false, amMode: 'fixed' });
            clock.advance(200);
            const after = channel({ ...fields, amMode: 'relative', volume: 60, amDepth: 60 });
            const t0 = clock.now;
            socket.receive('left', after);
            let sentStep = false;
            assertModeFadeBound(page, t0, formulaPeak('relative', after), {
                label: comboLabel(combo),
                onTick(elapsed) {
                    if (!sentStep && elapsed === 100) {
                        sentStep = true;
                        socket.receive('left', after);
                    }
                },
            });
            assert.equal(sentStep, true, 'the same-mode step was applied at 100 ms');
            assert.deepEqual(page.errors, []);
        });
    }
});

test(
    'a stream of 50 messages alternating modes every 100 ms never exceeds the line from the first boundary',
    SLOW,
    async (t) => {
        for (const combo of combos()) {
            await t.test(comboLabel(combo), async (t2) => {
                const { tAtt, cycle, pageMode } = combo;
                const page = await openPage(pageMode, comboLabel(combo));
                t2.after(() => page.close());
                const { socket, clock } = page;
                const fields = stepFields({ tAtt, cycle, volume: 40, amDepth: 50 });
                socket.receive('left', channel({ ...fields, amMode: 'fixed', volume: 30, amDepth: 40 }));
                clock.advance(100);
                const step = channel({ ...fields });
                const steady = Math.max(formulaPeak('fixed', step), formulaPeak('relative', step));
                let index = 0;
                const sendNext = () => {
                    const mode = index % 2 === 0 ? 'relative' : 'fixed';
                    index++;
                    socket.receive('left', { ...step, amMode: mode });
                };
                const t0 = clock.now;
                sendNext();
                checkBoundAt(page, t0, steady, comboLabel(combo));
                for (let ms = 10; ms <= 6000; ms += 10) {
                    clock.advance(10);
                    if (ms % 100 === 0 && index < 50) sendNext();
                    checkBoundAt(page, t0, steady, comboLabel(combo));
                }
                assert.equal(index, 50, 'all 50 messages were sent');
                assert.deepEqual(page.errors, []);
            });
        }
    },
);

test('a message with active: false only ever stops, even in another mode', async (t) => {
    for (const pageMode of ['play', 'drive']) {
        await t.test(pageMode, async (t2) => {
            const page = await openPage(pageMode, pageMode);
            t2.after(() => page.close());
            const { socket, clock } = page;
            const audio = page.module('/js/player/audio.js');
            const channels = page.module('/js/player/channels.js');
            const m = channel({ volume: 60, amType: 'sine', amDepth: 50, amFreq: 2, amMode: 'relative' });

            socket.receive('left', { ...m, active: false });
            clock.advance(1000);
            assert.equal(Boolean(audio.leftOsc.started), false, `${pageMode}: a never-started channel stays stopped`);
            assert.equal(channels.soundingMode('left'), null, `${pageMode}: still never sounded`);
            assert.equal(graphPeak(page), 0, `${pageMode}: never-started channel is silent`);

            socket.receive('left', channel({ volume: 50, amType: 'sine', amDepth: 40, amFreq: 2, amMode: 'fixed' }));
            clock.advance(200);
            assert.equal(Boolean(audio.leftOsc.started), true, `${pageMode}: Fixed channel plays`);
            socket.receive('left', { ...m, active: false });
            clock.advance(100);
            assert.equal(Boolean(audio.leftOsc.started), false, `${pageMode}: a stop stops the channel`);
            assert.equal(channels.soundingMode('left'), 'fixed', `${pageMode}: the stop did not change mode`);
            assert.equal(graphPeak(page), 0, `${pageMode}: silent after the stop`);
            clock.advance(1000);
            assert.equal(Boolean(audio.leftOsc.started), false, `${pageMode}: still stopped 1 s later`);
            assert.equal(graphPeak(page), 0, `${pageMode}: still silent 1 s later`);
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a pain-end restore across a mode change fades in', async (t) => {
    for (const combo of combos()) {
        await t.test(comboLabel(combo), async (t2) => {
            const { tAtt, cycle, pageMode } = combo;
            const page = await openPage(pageMode, comboLabel(combo));
            t2.after(() => page.close());
            const { socket, clock } = page;
            const fields = stepFields({ tAtt, cycle });
            const channels = page.module('/js/player/channels.js');
            socket.receive('left', channel({ ...fields, amMode: 'fixed', volume: 30, amDepth: 40 }));
            clock.advance(200);
            const startedAt = clock.now;
            channels.executePain('left', {
                volume: 0.5,
                frequency: 600,
                numberOfShocks: 1,
                shockDuration: 0.1,
                timeBetweenShocks: 0,
            });
            const after = channel({ ...fields, amMode: 'relative', volume: 60, amDepth: 60 });
            socket.receive('left', after);
            assert.equal(channels.painRunning('left'), true, 'the pain sequence holds the relative apply');
            clock.advance(100);
            assert.equal(clock.now, startedAt + 100, 'the pain restore ran at 100 ms');
            assert.equal(channels.painRunning('left'), false, 'the pain sequence ended');
            assertModeFadeBound(page, clock.now, formulaPeak('relative', after), { label: comboLabel(combo) });
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a Relative message omitting amDepth on a Fixed form takes the Relative default, before repairFields', async (t) => {
    const cases = [
        {
            name: 'amDepth omitted',
            mutate: (message) => {
                delete message.amDepth;
            },
            expected: [0, 35],
        },
        {
            name: 'amDepth null',
            mutate: (message) => {
                message.amDepth = null;
            },
            expected: [0, 35],
        },
        {
            name: 'amDepth2 omitted',
            mutate: (message) => {
                delete message.amDepth2;
            },
            expected: [25, 0],
        },
        {
            name: 'amDepth2 null',
            mutate: (message) => {
                message.amDepth2 = null;
            },
            expected: [25, 0],
        },
        // Unparseable counts as omitted: repairFields would fill it from the Fixed depth
        ...['abc', '', ' ', true, {}, []].map((value) => ({
            name: `amDepth ${JSON.stringify(value)}`,
            mutate: (message) => {
                message.amDepth = value;
            },
            expected: [0, 35],
        })),
        ...['abc', false].map((value) => ({
            name: `amDepth2 ${JSON.stringify(value)}`,
            mutate: (message) => {
                message.amDepth2 = value;
            },
            expected: [25, 0],
        })),
    ];
    for (const c of cases) {
        await t.test(c.name, async (t2) => {
            const page = await openPage('play', c.name);
            t2.after(() => page.close());
            const { socket, clock } = page;
            socket.receive(
                'left',
                channel({
                    amMode: 'fixed',
                    volume: 50,
                    amType: 'sine',
                    amDepth: 30,
                    amFreq: 2,
                    amType2: 'square',
                    amDepth2: 40,
                    amFreq2: 1,
                }),
            );
            clock.advance(1000);
            const relative = channel({
                amMode: 'relative',
                volume: 50,
                amType: 'sine',
                amDepth: 25,
                amFreq: 2,
                amType2: 'square',
                amDepth2: 35,
                amFreq2: 1,
            });
            c.mutate(relative);
            socket.receive('left', relative);
            clock.advance(1000);

            assert.equal(page.$('#left-channel-column input[name="am-mode"]').val(), 'relative');
            assert.equal(Number(page.$('#left-channel-column input[name="am-depth"]').val()), c.expected[0]);
            assert.equal(Number(page.$('#left-channel-column input[name="am2-depth"]').val()), c.expected[1]);

            const audio = page.module('/js/player/audio.js');
            const [d1, d2] = appliedDepths('relative', {
                type: 'sine',
                depth: c.expected[0],
                freq: 2,
            }, {
                type: 'square',
                depth: c.expected[1],
                freq: 1,
            });
            for (const [w1, w2] of W_COMBOS) {
                const actual = channelLevelFromGraph(page, 'left', { w1, w2 });
                const expected = channelLevel('relative', {
                    volume: audio.leftOsc.output.gain.value,
                    envelope: audio.leftOsc.envelope.gain.value,
                    am: [d1 * w1, d2 * w2],
                });
                assert.ok(
                    Math.abs(actual - expected) < 1e-6,
                    `${c.name} w=(${w1},${w2}): graph ${actual} against formula ${expected}`,
                );
            }
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a Fixed fade to stop the AM follows, after Relative at -60, starts with no AM and holds it in [0, depth]', async (t) => {
    for (const pageMode of ['play', 'drive']) {
        await t.test(pageMode, async (t2) => {
            const page = await openPage(pageMode, pageMode);
            t2.after(() => page.close());
            const { socket, clock } = page;
            const audio = page.module('/js/player/audio.js');
            socket.receive(
                'left',
                channel({ amMode: 'relative', volume: 60, amType: 'sine', amDepth: -60, amFreq: 2 }),
            );
            clock.advance(1000);
            assert.ok(Math.abs(audio.modL.output.gain.value + 0.6) < 1e-12, 'Relative plays its -60 depth');
            const fade = channel({
                amMode: 'fixed',
                volume: 60,
                amType: 'sine',
                amDepth: 30,
                amFreq: 2,
                rampRate: 10,
                rampTarget: 0,
                amFollowsRamp: true,
                stopAtTarget: true,
            });
            socket.receive('left', fade);
            const [d1] = appliedDepths('fixed', ...amPair(fade));
            const t0 = clock.now;
            const steadyPeak = formulaPeak('fixed', fade);
            while (audio.leftOsc.started && clock.now < t0 + 8000) {
                const elapsed = clock.now - t0;
                for (const [name, mod, depth] of [['AM 1', audio.modL, d1], ['AM 2', audio.modL2, 0]]) {
                    const gain = mod.output.gain.value;
                    assert.ok(
                        gain >= -1e-12 && gain <= depth + 1e-12,
                        `${pageMode} ${name} at ${elapsed} ms: ${gain} outside [0, ${depth}]`,
                    );
                }
                checkBoundAt(page, t0, steadyPeak, pageMode);
                clock.advance(10);
            }
            assert.equal(Boolean(audio.leftOsc.started), false, 'the fade stopped the channel');
            assert.deepEqual(page.errors, []);
        });
    }
});

const MODE_FADE_STOP_CASES = [];
for (const mode of ['fixed', 'relative']) {
    const other = mode === 'fixed' ? 'relative' : 'fixed';
    const single = mode === 'fixed' ? { amDepth: 100 } : { amDepth: -100 };
    const both = mode === 'fixed'
        ? { amDepth: 100, amType2: 'square', amDepth2: 50, amFreq2: 1 }
        : { amDepth: 100, amType2: 'square', amDepth2: -100, amFreq2: 1 };
    for (
        const [am, fields, ws] of [
            ['single', single, [[-1, 0], [1, 0]]],
            ['both', both, W_COMBOS],
        ]
    ) {
        for (const offset of [5, 17, 100]) MODE_FADE_STOP_CASES.push({ mode, other, am, fields, ws, offset });
    }
}

function modeFadeStopLabel({ mode, am, offset }) {
    return `${mode} ${am} AM, stopped ${offset} ms into the mode fade`;
}

// The channel playing in the other mode, then switched to `mode` and stopped `offset` ms
// into the mode fade; returns the message it was switched with and when
function stopIntoModeFade(page, { mode, other, fields, ws, offset }, label) {
    const { socket, clock } = page;
    const step = channel({ volume: 60, amType: 'sine', amFreq: 2, ...fields, amMode: mode });
    socket.receive('left', channel({ volume: 60, amType: 'sine', amDepth: 30, amFreq: 2, amMode: other }));
    clock.advance(1000);
    socket.receive('left', step);
    const boundary = clock.now;
    clock.advance(offset);
    const modeFade = page.module('/js/player/audio.js').leftOsc.modeFade.gain.value;
    assert.ok(modeFade > 0 && modeFade < 1, `${label}: the mode fade is part way at the click: ${modeFade}`);
    const atClick = ws.map(([w1, w2]) => Math.abs(channelLevelFromGraph(page, 'left', { w1, w2 })));
    assert.ok(Math.max(...atClick) > 0, `${label}: the channel sounds at the click`);
    socket.receive('left', { active: false, amMode: mode });
    const t0 = clock.now;
    for (let ms = 0; ms <= 50; ms++) {
        ws.forEach(([w1, w2], i) => {
            const level = Math.abs(channelLevelFromGraph(page, 'left', { w1, w2 }));
            assert.ok(
                level <= atClick[i] + 1e-9,
                `${label} ${clock.now - t0} ms into the stop w=(${w1},${w2}): ${level} above ${atClick[i]}`,
            );
        });
        clock.advance(1);
    }
    clock.advance(50);
    assert.equal(Boolean(page.module('/js/player/audio.js').leftOsc.started), false, `${label}: stopped`);
    return { step, boundary };
}

test('a stop part way into a mode fade never raises the level: the mode fade is held', SLOW, async (t) => {
    for (const c of MODE_FADE_STOP_CASES) {
        await t.test(modeFadeStopLabel(c), async (t2) => {
            const page = await openPage('play', modeFadeStopLabel(c));
            t2.after(() => page.close());
            stopIntoModeFade(page, c, modeFadeStopLabel(c));
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a same-mode restart after a stop inside a mode fade reaches its full steady level', SLOW, async (t) => {
    for (const c of MODE_FADE_STOP_CASES) {
        await t.test(modeFadeStopLabel(c), async (t2) => {
            const label = modeFadeStopLabel(c);
            const page = await openPage('play', label);
            t2.after(() => page.close());
            const { step, boundary } = stopIntoModeFade(page, c, label);
            page.socket.receive('left', step);
            const t0 = page.clock.now;
            const steady = formulaPeak(c.mode, step);
            assert.ok(steady > 0, 'the steady formula peak is above 0');
            for (let ms = 10; ms <= 1000; ms += 10) {
                page.clock.advance(10);
                const peak = graphPeak(page);
                // The restart resumes the mode fade: under the 0.5 s line from the boundary
                checkBoundAt(page, boundary, steady, `${label} restart at ${ms} ms`);
                assert.ok(peak <= steady + 1e-6, `${label} restart at ${ms} ms: ${peak} over steady ${steady}`);
                if (page.clock.now - t0 >= 600) {
                    assert.ok(
                        Math.abs(peak - steady) <= 1e-3,
                        `${label} restart at ${ms} ms: ${peak} against steady peak ${steady}`,
                    );
                }
            }
            assert.equal(page.module('/js/player/audio.js').leftOsc.modeFade.gain.value, 1, 'the mode fade is full');
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a cross-mode restart after a stop inside a mode fade fades in over 0.5 s from 0', SLOW, async (t) => {
    for (const c of MODE_FADE_STOP_CASES) {
        await t.test(modeFadeStopLabel(c), async (t2) => {
            const label = modeFadeStopLabel(c);
            const page = await openPage('play', label);
            t2.after(() => page.close());
            stopIntoModeFade(page, c, label);
            const back = channel({ volume: 60, amType: 'sine', amDepth: 30, amFreq: 2, amMode: c.other });
            page.socket.receive('left', back);
            assertModeFadeBound(page, page.clock.now, formulaPeak(c.other, back), { label });
            assert.deepEqual(page.errors, []);
        });
    }
});

test('a stop and a same-mode restart inside a mode fade never shorten it', SLOW, async (t) => {
    for (const mode of ['relative', 'fixed']) {
        const other = mode === 'fixed' ? 'relative' : 'fixed';
        for (const tAtt of [0, 0.1]) {
            for (const stopAt of [20, 100]) {
                for (const gap of [10, 50]) {
                    const label = `${mode} tAtt ${tAtt}, stop at ${stopAt} ms, restart ${gap} ms later`;
                    await t.test(label, async (t2) => {
                        const page = await openPage('play', label);
                        t2.after(() => page.close());
                        const { socket, clock } = page;
                        socket.receive(
                            'left',
                            channel({ ...stepFields({ tAtt, cycle: false, amDepth: 30 }), amMode: other }),
                        );
                        clock.advance(1000);
                        const step = channel({ ...stepFields({ tAtt, cycle: false, amDepth: 50 }), amMode: mode });
                        socket.receive('left', step);
                        assertModeFadeBound(page, clock.now, formulaPeak(mode, step), {
                            label,
                            onTick: (elapsed) => {
                                if (elapsed === stopAt) socket.receive('left', { active: false, amMode: mode });
                                if (elapsed === stopAt + gap) socket.receive('left', step);
                            },
                        });
                        assert.deepEqual(page.errors, []);
                    });
                }
            }
        }
    }
});

test('a pain sequence that starts inside a mode fade leaves the rest of the fade to run after it', SLOW, async (t) => {
    for (const mode of ['relative', 'fixed']) {
        const other = mode === 'fixed' ? 'relative' : 'fixed';
        for (const tAtt of [0, 0.1]) {
            for (const end of ['restore', 'stop then restart']) {
                const label = `${mode} tAtt ${tAtt}, pain 100 ms into the mode fade, ${end}`;
                await t.test(label, async (t2) => {
                    const page = await openPage('play', label);
                    t2.after(() => page.close());
                    const { socket, clock } = page;
                    const channels = page.module('/js/player/channels.js');
                    const audio = page.module('/js/player/audio.js');
                    socket.receive(
                        'left',
                        channel({ ...stepFields({ tAtt, cycle: false, amDepth: 30 }), amMode: other }),
                    );
                    clock.advance(1000);
                    const step = channel({ ...stepFields({ tAtt, cycle: false, amDepth: 50 }), amMode: mode });
                    socket.receive('left', step);
                    clock.advance(100);
                    const held = audio.leftOsc.modeFade.gain.value;
                    assert.ok(held > 0.1 && held < 0.3, `${label}: the mode fade is part way: ${held}`);
                    channels.executePain('left', {
                        volume: 0.5,
                        frequency: 600,
                        numberOfShocks: 1,
                        shockDuration: 0.1,
                        timeBetweenShocks: 0,
                    });
                    if (end === 'stop then restart') {
                        clock.advance(50);
                        socket.receive('left', { active: false, amMode: mode });
                        clock.advance(200);
                        socket.receive('left', step);
                    } else {
                        clock.advance(100);
                    }
                    assert.equal(channels.painRunning('left'), false, `${label}: the pain sequence ended`);
                    // The mode fade carries on from where the pain sequence found it, at its own
                    // rate: under the 0.5 s line that reaches the held value now
                    const resumedFrom = clock.now - held * 500;
                    const steady = formulaPeak(mode, step);
                    let reached = false;
                    for (let ms = 0; ms <= 1000; ms += 10) {
                        checkBoundAt(page, resumedFrom, steady, `${label} ${ms} ms after the pain`);
                        if (ms >= 600) {
                            const peak = graphPeak(page);
                            assert.ok(
                                Math.abs(peak - steady) <= 1e-3,
                                `${label} at ${ms} ms: ${peak} against ${steady}`,
                            );
                            reached = true;
                        }
                        clock.advance(10);
                    }
                    assert.ok(reached);
                    assert.equal(audio.leftOsc.modeFade.gain.value, 1, `${label}: the mode fade is full`);
                    assert.deepEqual(page.errors, []);
                });
            }
        }
    }
});
