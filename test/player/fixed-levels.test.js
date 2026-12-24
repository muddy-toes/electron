'use strict';

// Fixed's AM level: each reference step matches the shared Fixed formula, a step at
// volume 0 still plays its AM, and a depth change ramps with the volume's own ramp time.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const W_COMBOS = [[-1, -1], [0, 0], [1, 1], [1, -1]];
const OFF = { type: 'none', depth: 0, freq: 0 };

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

function assertFixedLevel(page, amByChannel, label) {
    const audio = page.module('/js/player/audio.js');
    for (const ch of ['left', 'right']) {
        const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
        if (!osc.started) continue;
        const [am1, am2] = amByChannel[ch] || [OFF, OFF];
        const [d1, d2] = appliedDepths('fixed', am1, am2);
        for (const [w1, w2] of W_COMBOS) {
            const actual = channelLevelFromGraph(page, ch, { w1, w2 });
            const expected = channelLevel('fixed', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value,
                am: [d1 * w1, d2 * w2],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `${label} ${ch} w=(${w1},${w2}): graph ${actual} against formula ${expected}`,
            );
        }
    }
}

async function loadScript(page, script, filename = 'fixed.json') {
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([JSON.stringify(script)], filename, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await settle();
}

test("each reference step's effective level matches the Fixed formula", async () => {
    await test('rider session', async () => {
        const page = await loadPlayer({ mode: 'play', sessId: 'reffixed1' });
        try {
            const { socket, clock, $ } = page;
            const ams = { left: [OFF, OFF], right: [OFF, OFF] };
            const receive = (ch, message) => {
                if (ch === 'left' || ch === 'right') ams[ch] = amPair(message);
                socket.receive(ch, message);
            };
            const step = (name, ms, fn) => {
                fn();
                clock.advance(ms);
                assertFixedLevel(page, ams, `rider ${name}`);
            };

            step('start riding', 0, () => $('#initialize-audio a').trigger('click'));
            step('left plays', 1000, () => receive('left', channel({ volume: 60, freq: 700 })));
            step(
                'volume ramp to 80 at 5 %/s',
                4500,
                () => receive('left', channel({ volume: 60, freq: 700, rampRate: 5, rampTarget: 80 })),
            );
            step(
                'AM',
                1000,
                () => receive('left', channel({ volume: 80, freq: 700, amType: 'sine', amDepth: 30, amFreq: 2 })),
            );
            step('second AM and FM', 1000, () =>
                receive(
                    'left',
                    channel({
                        volume: 80,
                        freq: 700,
                        amType: 'sine',
                        amDepth: 30,
                        amFreq: 2,
                        amType2: 'square',
                        amDepth2: 20,
                        amFreq2: 1,
                        fmType: 'sine',
                        fmDepth: 100,
                        fmFreq: 3,
                    }),
                ));
            step(
                'frequency ramp',
                1500,
                () => receive('left', channel({ volume: 80, freq: 700, freqRampRate: 5 })),
            );
            step(
                'on/off cycle',
                3500,
                () => receive('left', channel({ volume: 80, freq: 700, tOn: 1, tOff: 0.5, tAtt: 0.3 })),
            );
            step('right plays', 1000, () => receive('right', channel({ volume: 40, freq: 1000 })));
            step('pain on the left', 2500, () => receive('pain-left', {
                volume: 0.5,
                frequency: 600,
                numberOfShocks: 3,
                shockDuration: 0.2,
                timeBetweenShocks: 0.3,
            }));
            step('left stops', 1000, () => receive('left', channel({ active: false, volume: 80, freq: 700 })));
            step('the rider stops', 1000, () => $('#rider-stop button').trigger('click'));
            step('an update while stopped', 1000, () => receive('right', channel({ volume: 90, freq: 900 })));

            assert.deepEqual(page.errors, []);
        } finally {
            page.close();
        }
    });

    await test('driver session', async () => {
        const page = await loadPlayer({ mode: 'drive', sessId: 'reffixed2' });
        try {
            const { socket, clock, $ } = page;
            const win = page.window;
            const ams = { left: [OFF, OFF], right: [OFF, OFF] };
            const emit = socket.emit.bind(socket);
            socket.emit = (event, data) => {
                if ((event === 'left' || event === 'right') && data) ams[event] = amPair(data);
                return emit(event, data);
            };
            const step = async (name, ms, fn) => {
                await fn();
                clock.advance(ms);
                assertFixedLevel(page, ams, `driver ${name}`);
            };
            const set = (ch, values) => {
                for (const [name, value] of Object.entries(values)) {
                    $(`#${ch}-channel-column [name="${name}"]`).val(value);
                }
            };

            await step('registered', 0, () => socket.receive('driverToken', 'token-ref'));
            await step('apply left', 1000, () => {
                set('left', { volume: 70, frequency: 800 });
                $('#left-channel-column .apply-btn').trigger('click');
            });
            await step('apply right with a ramp', 2000, () => {
                set('right', { volume: 20, frequency: 1200, 'ramp-target': 40, 'ramp-rate': 10 });
                $('#right-channel-column .apply-btn').trigger('click');
            });
            await step('pain on the right', 2000, () => page.module('/js/player/channels.js').executePain('right', {
                volume: 0.4,
                frequency: 900,
                numberOfShocks: 2,
                shockDuration: 0.3,
                timeBetweenShocks: 0.2,
            }));
            await step('STOP left', 1000, () => $('#left-channel-column .stop-btn').trigger('click'));

            const script = {
                left: [
                    { stamp: 0, message: channel({ volume: 30, freq: 600 }) },
                    { stamp: 3000, message: channel({ volume: 60, freq: 650 }) },
                ],
                right: [{ stamp: 1000, message: channel({ volume: 25, freq: 1500 }) }],
                'pain-left': [{
                    stamp: 2000,
                    message: {
                        volume: 0.3,
                        frequency: 500,
                        numberOfShocks: 1,
                        shockDuration: 0.2,
                        timeBetweenShocks: 0.1,
                    },
                }],
            };
            await step('load a script', 2500, async () => {
                const picker = win.document.getElementById('load-file-picker');
                const file = new win.File([JSON.stringify(script)], 'fixed.json', { type: 'application/json' });
                Object.defineProperty(picker, 'files', { value: [file], configurable: true });
                $(picker).trigger('change');
                for (let i = 0; i < 20; i++) await settle();
            });
            await step('pause', 2000, () => $('#playPauseButton').trigger('click'));
            await step('play', 4000, () => $('#playPauseButton').trigger('click'));
            await step('cancel the script', 1000, () => $('#cancel-script').trigger('click'));

            assert.deepEqual(page.errors, []);
        } finally {
            page.close();
        }
    });
});

test('a v1 step with V = 0 and AM 50 plays the AM at 0.355', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'fixedv0am1' });
    try {
        page.socket.receive('driverToken', 'token-fixedv0am1');
        page.clock.advance(0);
        await loadScript(page, {
            meta: { version: 1 },
            left: [
                {
                    stamp: 0,
                    message: channel({ volume: 0, amType: 'sine', amDepth: 50, amFreq: 2 }),
                },
                { stamp: 300000, message: channel({ volume: 50 }) },
            ],
        });
        page.clock.advance(1000);

        const level = channelLevelFromGraph(page, 'left', { w1: 1 });
        const expected = Math.SQRT1_2 * 0.5;
        assert.ok(Math.abs(level - expected) < 1e-6, `AM alone at ${level}, expected ${expected}`);
        assert.ok(Math.abs(level - 0.355) < 0.002, `AM alone at ${level}, expected about 0.355`);
        const inverted = channelLevelFromGraph(page, 'left', { w1: -1 });
        assert.ok(Math.abs(inverted + expected) < 1e-6, `inverted AM at ${inverted}, expected ${-expected}`);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a depth change ramps over the volume ramp time: 0.5 s while playing, at once from stopped', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'fixedramp1' });
    try {
        const { socket, clock, $ } = page;
        $('#initialize-audio a').trigger('click');
        clock.advance(0);
        socket.receive('left', channel({ volume: 50 }));
        clock.advance(1000);

        const audio = page.module('/js/player/audio.js');
        socket.receive('left', channel({ volume: 50, amType: 'sine', amDepth: 40, amFreq: 2 }));
        clock.advance(250);
        const midway = channelLevelFromGraph(page, 'left', { w1: 1 });
        const midwayExpected = 0.5 + Math.SQRT1_2 * 0.4 * 0.5;
        assert.ok(
            Math.abs(midway - midwayExpected) < 1e-3,
            `half way through the depth ramp: ${midway} against ${midwayExpected}`,
        );
        clock.advance(250);
        const full = channelLevelFromGraph(page, 'left', { w1: 1 });
        const fullExpected = 0.5 + Math.SQRT1_2 * 0.4;
        assert.ok(Math.abs(full - fullExpected) < 1e-6, `depth ramp ended: ${full} against ${fullExpected}`);

        $('#left-channel-column .stop-btn').trigger('click');
        clock.advance(100);
        const fromStopped = channel({ volume: 50, amType: 'sine', amDepth: 40, amFreq: 2 });
        socket.receive('left', fromStopped);
        assert.ok(
            Math.abs(audio.modL.output.gain.value - 0.4) < 1e-6,
            `at once from stopped: ${audio.modL.output.gain.value}`,
        );
        clock.advance(100);
        const stoppedStart = channelLevelFromGraph(page, 'left', { w1: 1 });
        assert.ok(
            Math.abs(stoppedStart - fullExpected) < 1e-6,
            `from stopped after the attack: ${stoppedStart} against ${fullExpected}`,
        );
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a resume to a V 0, AM 50 step plays the AM at 0.355 and writes no non-finite param value', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'fixedv0am2' });
    try {
        const { $, clock } = page;
        const audio = page.audio();
        const nonFinite = [];
        audio.onEvent((event) => {
            if (event.type !== 'param') return;
            if (event.value !== undefined && !Number.isFinite(event.value)) nonFinite.push(event);
            if (event.timeConstant !== undefined && !Number.isFinite(event.timeConstant)) nonFinite.push(event);
        });
        page.socket.receive('driverToken', 'token-fixedv0am2');
        clock.advance(0);
        const step = channel({ volume: 0, amType: 'sine', amDepth: 50, amFreq: 2 });
        await loadScript(page, {
            meta: { version: 1 },
            left: [
                { stamp: 0, message: step },
                { stamp: 300000, message: step },
            ],
        });
        clock.advance(1000);
        $('#playPauseButton').trigger('click');
        clock.advance(200);
        $('#playPauseButton').trigger('click');
        clock.advance(500);

        const level = channelLevelFromGraph(page, 'left', { w1: 1 });
        const expected = Math.SQRT1_2 * 0.5;
        assert.ok(Math.abs(level - expected) < 1e-6, `resumed AM alone at ${level}, expected ${expected}`);
        assert.ok(Math.abs(level - 0.355) < 0.002, `resumed AM alone at ${level}, expected about 0.355`);
        assert.deepEqual(nonFinite, [], 'no non-finite param write');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
