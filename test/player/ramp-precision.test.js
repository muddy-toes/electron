'use strict';

// Ramps keep the true frequency and volume at full precision inside the player and play
// them at full precision; only the fields' display values are rounded. Slow SS4 ramps
// move instead of freezing, electron's own ramps keep their steps, and the server's
// catch-up agrees with the page on when a ramp ends.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelMessageAfter, cleanChannelMessage } = require('../../server/message-limits.js');
const { channelLevelFromGraph } = require('../helpers/graph-level.js');

async function drive(sessId) {
    const page = await loadPlayer({ mode: 'drive', sessId });
    page.socket.receive('driverToken', `token-${sessId}`);
    page.clock.advance(0);
    page.field = (name) => page.$(`#left-channel-column [name="${name}"]`);
    page.set = (values) => {
        for (const [name, value] of Object.entries(values)) page.field(name).val(value);
    };
    page.apply = () => page.$('#left-channel-column .apply-btn').trigger('click');
    return page;
}

function lastVolumeTarget(page) {
    const lines = page.lines.filter((line) => / L\.volume linear /.test(line));
    assert.ok(lines.length > 0, 'the page scheduled a volume ramp');
    const match = lines[lines.length - 1].match(/ L\.volume linear ([^ ]+) @/);
    return Number(match[1]);
}

test('a frequency ramp of 0.03 Hz per step moves 0.3 Hz over 10 steps, while the field shows 0.1 Hz', async () => {
    const page = await drive('rampfrq001');
    try {
        const { clock } = page;
        page.set({ frequency: 600, 'freq-ramp-rate': 0.03 });
        page.apply();
        clock.advance(1000);
        const audio = page.module('/js/player/audio.js');
        const played = audio.leftOsc.oscillator.frequency.value;
        assert.ok(Math.abs(played - 600.3) < 1e-9, `played frequency is 600.3: ${played}`);
        assert.equal(page.field('frequency').val(), '600.3', 'the display rounds to 0.1 Hz');
        const { stepAfter } = page.module('/js/player/script-player.js');
        assert.ok(
            Math.abs(stepAfter({ freq: 600, freqRampRate: 0.03 }, 1000).freq - 600.3) < 1e-9,
            'the script catch-up sum agrees',
        );
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a volume ramp at rampRate 0.005 moves at its full precision', async () => {
    const page = await drive('rampvol001');
    try {
        const { clock } = page;
        page.set({ volume: 50, 'ramp-target': 60, 'ramp-rate': 0.005 });
        page.apply();
        clock.advance(1000);
        assert.equal(page.field('volume').val(), '50.005', 'ten ticks move 0.005, not 0.010');
        const played = lastVolumeTarget(page);
        assert.ok(Math.abs(played - 0.50005) < 1e-9, `played volume is 0.50005: ${played}`);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test("electron's own ramps keep their whole 0.1 Hz and rampRate/10 steps", async () => {
    const page = await drive('rampown001');
    try {
        const { clock } = page;
        page.set({ frequency: 700, 'freq-ramp-rate': 5, volume: 50, 'ramp-target': 60, 'ramp-rate': 10 });
        page.apply();
        clock.advance(1000);
        const audio = page.module('/js/player/audio.js');
        assert.equal(page.field('frequency').val(), '750.0');
        assert.ok(Math.abs(audio.leftOsc.oscillator.frequency.value - 750) < 1e-9);
        assert.equal(page.field('volume').val(), '60.000');
        assert.ok(Math.abs(lastVolumeTarget(page) - 0.6) < 1e-9);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test("the server's channelMessageAfter agrees with the page on when a slow ramp ends", async () => {
    const volume = { active: true, volume: 50, rampTarget: 50.0098, rampRate: 0.005 };
    assert.equal(channelMessageAfter(volume, 1800).rampRate, 0.005);
    const ended = channelMessageAfter(volume, 1900);
    assert.equal(ended.rampRate, 0);
    assert.equal(ended.volume, 50.0098, 'the server snaps to the target when reached');

    const page = await drive('rampend002');
    try {
        const { clock } = page;
        page.set({ volume: 50, 'ramp-target': 50.0098, 'ramp-rate': 0.005 });
        page.apply();
        clock.advance(1800);
        assert.equal(Number(page.field('ramp-rate').val()), 0.005, 'still ramping at 1.8 s');
        clock.advance(100);
        assert.equal(Number(page.field('ramp-rate').val()), 0, 'ended at 1.9 s');
        assert.equal(page.field('volume').val(), '50.010', 'display rounded to 0.001');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }

    const freq = { active: true, freq: 2999.8, freqRampRate: 0.03 };
    assert.equal(channelMessageAfter(freq, 600).freqRampRate, 0.03);
    const freqEnded = channelMessageAfter(freq, 700);
    assert.equal(freqEnded.freq, 3000);
    assert.equal(freqEnded.freqRampRate, 0);

    const freqPage = await drive('rampend003');
    try {
        freqPage.set({ frequency: 2999.8, 'freq-ramp-rate': 0.03 });
        freqPage.apply();
        freqPage.clock.advance(600);
        assert.equal(Number(freqPage.field('freq-ramp-rate').val()), 0.03, 'still ramping at 600 ms');
        freqPage.clock.advance(100);
        assert.equal(Number(freqPage.field('freq-ramp-rate').val()), 0, 'ended at 700 ms');
        assert.equal(freqPage.field('frequency').val(), '3000.0');
        assert.deepEqual(freqPage.errors, []);
    } finally {
        freqPage.close();
    }
});

// The step at which a page's ramp ends, counted in the page's 100 ms ticks after Apply,
// and the step at which channelMessageAfter ends the same message's ramp
function pageEndStep(page, rateField, limit) {
    for (let step = 1; step <= limit; step++) {
        page.clock.advance(100);
        if (Number(page.field(rateField).val()) === 0) return step;
    }
    return null;
}

function serverEndStep(message, rateKey, limit) {
    for (let step = 1; step <= limit; step++) {
        if (channelMessageAfter(message, step * 100)[rateKey] === 0) return step;
    }
    return null;
}

test('page and server end a frequency ramp that lands exactly on 10 or 3000 Hz at the same step', async () => {
    // Summed tick by tick these ended a step early: 18 - 0.1 * 80 came to 9.99999999999997
    const cases = [
        { freq: 18, freqRampRate: -0.1, bound: '10.0' },
        { freq: 2980.5, freqRampRate: 0.3, bound: '3000.0' },
        { freq: 2999, freqRampRate: 0.1, bound: '3000.0' },
        { freq: 11, freqRampRate: -0.2, bound: '10.0' },
    ];
    const page = await drive('rampbnd001');
    try {
        for (const { freq, freqRampRate, bound } of cases) {
            const message = { active: true, freq, freqRampRate };
            const expected = serverEndStep(message, 'freqRampRate', 1000);
            assert.ok(expected !== null);
            page.set({ frequency: freq, 'freq-ramp-rate': freqRampRate });
            page.apply();
            const step = pageEndStep(page, 'freq-ramp-rate', 1000);
            assert.equal(step, expected, `${freq} by ${freqRampRate}: page step ${step}, server step ${expected}`);
            assert.equal(page.field('frequency').val(), bound);
            const before = channelMessageAfter(message, (expected - 1) * 100);
            assert.equal(before.freq, Number(bound), 'the server is on the bound the step before it ends');
            assert.equal(before.freqRampRate, freqRampRate);
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('page and server end a volume ramp to 0 or 100 at the same step', async () => {
    // Summed tick by tick these ended a step early, judged a float hair inside the 0.0005
    const cases = [
        { volume: 0.001, rampTarget: 0, rampRate: 0.001 },
        { volume: 0.004, rampTarget: 0, rampRate: 0.007 },
        { volume: 99.996, rampTarget: 100, rampRate: 0.001 },
        { volume: 99.9, rampTarget: 100, rampRate: 0.001 },
        { volume: 99.5, rampTarget: 100, rampRate: 0.3 },
        { volume: 0.5, rampTarget: 0, rampRate: 0.3 },
    ];
    const page = await drive('rampbnd002');
    try {
        for (const { volume, rampTarget, rampRate } of cases) {
            const message = { active: true, volume, rampTarget, rampRate };
            const expected = serverEndStep(message, 'rampRate', 2000);
            assert.ok(expected !== null);
            page.set({ volume, 'ramp-target': rampTarget, 'ramp-rate': rampRate });
            page.apply();
            const step = pageEndStep(page, 'ramp-rate', 2000);
            assert.equal(step, expected, `${volume} to ${rampTarget} at ${rampRate}: page ${step}, server ${expected}`);
            assert.equal(Number(page.field('volume').val()), rampTarget);
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test("a slow ramp keeps the driver's fields, what it sends and a rider's fields rounded, and plays at full precision", async () => {
    const page = await drive('rampshow01');
    const rider = await loadPlayer({ mode: 'play', sessId: 'rampshow01' });
    try {
        rider.$('#initialize-audio a').trigger('click');
        rider.clock.advance(0);
        const riderField = (name) => rider.$(`#left-channel-column [name="${name}"]`);

        page.set({ frequency: 600, 'freq-ramp-rate': 0.03, volume: 50, 'ramp-target': 60, 'ramp-rate': 0.007 });
        page.apply();
        // A copy: the page keeps what it sent as its lastSent, and moves it on with the ramps
        const sent = { ...page.socket.emitted.filter((e) => e.event === 'left').at(-1).data };
        assert.equal(sent.freq, 600);
        rider.socket.receive('left', { ...sent });
        page.clock.advance(700);
        rider.clock.advance(700);

        const audio = page.module('/js/player/audio.js');
        const played = audio.leftOsc.oscillator.frequency.value;
        assert.ok(Math.abs(played - 600.21) < 1e-9, `played at full precision: ${played}`);
        assert.ok(Math.abs(lastVolumeTarget(page) - 0.500049) < 1e-9, 'the volume plays at full precision');
        assert.equal(page.field('frequency').val(), '600.2');
        assert.equal(page.field('volume').val(), '50.005');

        // What a reconnecting driver resends: lastSent with the ramps' progress
        const from = page.socket.emitted.length;
        page.socket.receive('connect');
        page.socket.receive('driverToken', 'token-rampshow01');
        page.clock.advance(0);
        const resent = page.socket.emitted.slice(from).filter((e) => e.event === 'left');
        assert.equal(resent.length, 1);
        assert.equal(resent[0].data.freq, 600.2);
        assert.equal(resent[0].data.volume, 50.005);

        // The rider runs the same ramp, shown the same way
        assert.equal(riderField('frequency').val(), '600.2');
        assert.equal(riderField('volume').val(), '50.005');
        // A rider joining now, caught up by the server
        const caughtUp = channelMessageAfter(sent, 700);
        assert.equal(caughtUp.freq, 600.2);

        // An emptied field is repaired from the last applied value, as shown
        page.field('frequency').val('');
        page.apply();
        assert.equal(page.field('frequency').val(), '600.2');
        assert.deepEqual(page.errors, []);
        assert.deepEqual(rider.errors, []);
    } finally {
        page.close();
        rider.close();
    }
});

// A channel a page plays: its oscillator started and the page showing it playing
function pagePlays(page, ch = 'left') {
    const osc = page.module('/js/player/audio.js')[`${ch}Osc`];
    return Boolean(osc.started) && page.$('#controls').attr(`data-${ch}-playing`) === 'true';
}

async function riderPage(sessId) {
    const rider = await loadPlayer({ mode: 'play', sessId });
    rider.$('#initialize-audio a').trigger('click');
    rider.clock.advance(0);
    return rider;
}

test('a fade to stop with nothing left to fade stops the channel on the page, as the server says', async (t) => {
    const atTarget = [
        ['rampRate 0', { active: true, volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true }],
        ['no rampRate', { active: true, volume: 30, rampTarget: 30, stopAtTarget: true }],
        ['a running rate', { active: true, volume: 30, rampTarget: 30, rampRate: 1, stopAtTarget: true }],
    ];
    for (const [label, message] of atTarget) {
        await t.test(label, async () => {
            assert.equal(channelMessageAfter(message, 100).active, false, 'the server reports it stopped');
            const rider = await riderPage('rampstop01');
            try {
                rider.socket.receive('left', { sessId: 'rampstop01', ...message });
                rider.clock.advance(1000);
                assert.equal(pagePlays(rider), false, 'the rider stopped the channel');
                assert.deepEqual(rider.errors, []);
            } finally {
                rider.close();
            }
        });
    }

    await t.test('on the driver page, which sends the stop on its next resend', async () => {
        const page = await drive('rampstop02');
        try {
            let stops = 0;
            page.$(page.window).on('stopped-at-target-left', () => stops++);
            page.set({ volume: 30, 'ramp-target': 30, 'ramp-rate': 0 });
            const channels = page.module('/js/player/channels.js');
            channels.applyChanges('left', { stopAtTarget: true });
            page.$(page.window).trigger('applied-left', [{ stopAtTarget: true }]);
            const sent = page.socket.emitted.filter((e) => e.event === 'left').at(-1).data;
            assert.equal(sent.stopAtTarget, true);
            assert.equal(channelMessageAfter(sent, 100).active, false, 'the server reports it stopped');
            page.clock.advance(1000);
            assert.equal(pagePlays(page), false, 'the driver stopped the channel');
            assert.equal(stops, 1, 'it stopped once');
            const from = page.socket.emitted.length;
            page.socket.receive('connect');
            page.socket.receive('driverToken', 'token-rampstop02');
            page.clock.advance(0);
            const resent = page.socket.emitted.slice(from).filter((e) => e.event === 'left');
            assert.equal(resent.length, 1);
            assert.equal(resent[0].data.active, false, 'the resend carries the stop');
            assert.deepEqual(page.errors, []);
        } finally {
            page.close();
        }
    });
});

test('a channel the server keeps playing is not stopped by stopAtTarget', async (t) => {
    const playingOn = [
        ['an Apply without stopAtTarget', { active: true, volume: 30, rampTarget: 30, rampRate: 0 }],
        ['a fade to stop still running', { active: true, volume: 30, rampTarget: 0, rampRate: 1, stopAtTarget: true }],
        ['a target it has no rate to reach', {
            active: true,
            volume: 30,
            rampTarget: 50,
            rampRate: 0,
            stopAtTarget: true,
        }],
    ];
    for (const [label, message] of playingOn) {
        await t.test(label, async () => {
            assert.equal(channelMessageAfter(message, 1000).active, true, 'the server keeps it playing');
            const rider = await riderPage('rampkeep01');
            try {
                rider.socket.receive('left', { sessId: 'rampkeep01', ...message });
                rider.clock.advance(1000);
                assert.equal(pagePlays(rider), true, 'the rider plays on');
                assert.deepEqual(rider.errors, []);
            } finally {
                rider.close();
            }
        });
    }

    await t.test('a message that replaces the stop before it lands', async () => {
        const rider = await riderPage('rampkeep02');
        try {
            const stop = { active: true, volume: 30, rampTarget: 30, rampRate: 0, stopAtTarget: true };
            rider.socket.receive('left', { sessId: 'rampkeep02', ...stop });
            rider.socket.receive('left', { sessId: 'rampkeep02', ...stop, stopAtTarget: undefined });
            rider.clock.advance(1000);
            assert.equal(pagePlays(rider), true, 'the rider plays the later message');
            assert.deepEqual(rider.errors, []);
        } finally {
            rider.close();
        }
    });
});

// A rider page given an earlier message, if any, then the message the server relays, and
// whether it plays after ms: what live riders do, against what a late joiner is caught up to
async function pageAgainstServer(sessId, before, message, ms) {
    const stored = cleanChannelMessage({ sessId, ...message });
    const server = channelMessageAfter(stored, ms).active;
    const rider = await riderPage(sessId);
    try {
        if (before) {
            rider.socket.receive('left', { sessId, ...cleanChannelMessage({ sessId, ...before }) });
            rider.clock.advance(200);
        }
        rider.socket.receive('left', { ...stored });
        rider.clock.advance(ms);
        assert.deepEqual(rider.errors, []);
        return { server, page: pagePlays(rider) };
    } finally {
        rider.close();
    }
}

test('a page honours stopAtTarget only when the message names its own volume and target, as the server does', async (t) => {
    const cases = [
        ['a missing rampTarget, volume 50', null, { active: true, volume: 50, rampRate: 0, stopAtTarget: true }, true],
        ['a null rampTarget, volume 0', null, {
            active: true,
            volume: 0,
            rampTarget: null,
            rampRate: 0,
            stopAtTarget: true,
        }, true],
        ['a null volume, rampTarget 0', null, {
            active: true,
            volume: null,
            rampTarget: 0,
            rampRate: 0,
            stopAtTarget: true,
        }, true],
        [
            'a missing rampTarget after an earlier target of 30',
            { active: true, volume: 40, rampTarget: 30, rampRate: 0 },
            { active: true, volume: 30, rampRate: 0, stopAtTarget: true },
            true,
        ],
        [
            'a missing volume after an earlier volume of 30',
            { active: true, volume: 30, rampTarget: 50, rampRate: 0 },
            { active: true, rampTarget: 30, rampRate: 0, stopAtTarget: true },
            true,
        ],
        ['a negative rampRate at the target', null, {
            active: true,
            volume: 30,
            rampTarget: 30,
            rampRate: -2,
            stopAtTarget: true,
        }, false],
        ['numbers as text at the target', null, {
            active: true,
            volume: '30',
            rampTarget: '30',
            rampRate: '0',
            stopAtTarget: true,
        }, false],
        ['volume 30.0004, target 30', null, {
            active: true,
            volume: 30.0004,
            rampTarget: 30,
            rampRate: 0,
            stopAtTarget: true,
        }, false],
        ['volume 30.0006, target 30', null, {
            active: true,
            volume: 30.0006,
            rampTarget: 30,
            rampRate: 0,
            stopAtTarget: true,
        }, true],
        ['volume 150, target 100', null, {
            active: true,
            volume: 150,
            rampTarget: 100,
            rampRate: 0,
            stopAtTarget: true,
        }, false],
        ['Relative at the target', null, {
            active: true,
            amMode: 'relative',
            volume: 30,
            rampTarget: 30,
            rampRate: 0,
            stopAtTarget: true,
            amType: 'sine',
            amDepth: -40,
            amFreq: 2,
        }, false],
    ];
    let n = 0;
    for (const [label, before, message, plays] of cases) {
        await t.test(label, async () => {
            const result = await pageAgainstServer(`edgestop${String(n++).padStart(2, '0')}`, before, message, 1000);
            assert.equal(result.server, plays, 'the server catch-up');
            assert.equal(result.page, plays, 'the page agrees with the server');
        });
    }

    await t.test('a running ramp with no rampTarget plays on past where the default target was', async () => {
        const message = { active: true, volume: 48, rampRate: 10, stopAtTarget: true };
        const result = await pageAgainstServer('edgestop99', null, message, 3000);
        assert.equal(result.server, true, 'the server catch-up');
        assert.equal(result.page, true, 'the page agrees with the server');
    });
});

test('a stopped channel given a fade to stop already at its target stays stopped, silent throughout', async () => {
    const rider = await riderPage('rampstay01');
    try {
        const audio = rider.module('/js/player/audio.js');
        const osc = audio.leftOsc;
        let starts = 0;
        const start = osc.start;
        osc.start = function (...args) {
            starts++;
            return start.apply(this, args);
        };
        const silent = (label) => {
            assert.equal(Boolean(osc.started), false, `${label}: the oscillator is not started`);
            for (const w1 of [-1, 1]) {
                const level = channelLevelFromGraph(rider, 'left', { w1, w2: w1 });
                assert.ok(Math.abs(level) < 1e-12, `${label}: level ${level}`);
            }
        };
        silent('before');
        rider.socket.receive('left', {
            sessId: 'rampstay01',
            active: true,
            volume: 30,
            rampTarget: 30,
            rampRate: 0,
            stopAtTarget: true,
            amType: 'sine',
            amDepth: 20,
            amFreq: 2,
        });
        for (let ms = 0; ms <= 1000; ms += 10) {
            silent(`at ${ms} ms`);
            rider.clock.advance(10);
        }
        assert.equal(starts, 0, 'the oscillator was never started');
        assert.equal(rider.$('#controls').attr('data-left-playing'), 'false', 'shown stopped');
        assert.deepEqual(rider.errors, []);
    } finally {
        rider.close();
    }
});

test('a seek inside a step whose ramp ended a float hair off its shown target sends nothing new', async (t) => {
    t.mock.method(console, 'log', () => {});
    const page = await drive('rampseek01');
    try {
        const { $, clock } = page;
        // A script's 0.07 times 100: shown as 7.000 once the ramp has reached it
        const step = {
            active: true,
            volume: 20,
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
            rampTarget: 0.07 * 100,
            rampRate: 10,
            freqRampRate: 0,
        };
        assert.notEqual(step.rampTarget, 7);
        const script = { left: [{ stamp: 0, message: step }, { stamp: 100000, message: { ...step, volume: 30 } }] };
        const picker = page.window.document.getElementById('load-file-picker');
        const file = new page.window.File([JSON.stringify(script)], 'hair.json', { type: 'application/json' });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        page.$(picker).trigger('change');
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
        clock.advance(5000);
        assert.equal(page.field('volume').val(), '7.000', 'the ramp reached its target');
        assert.equal(Number(page.field('ramp-rate').val()), 0);

        $('.progress-container')[0].getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10 });
        const from = page.socket.emitted.length;
        $('#progressHandle').trigger('mousedown');
        $(page.window.document).trigger($.Event('mousemove', { clientX: 10 }));
        $(page.window.document).trigger('mouseup');
        // The resume itself: a hair's fade, sent with amFollowsRamp and no stop, is gone
        const sent = page.socket.emitted.slice(from).filter((e) => e.event === 'left').map((e) => ({ ...e.data }));
        assert.deepEqual(sent, [], 'the channel is already where its step has got to');
        assert.equal(page.field('volume').val(), '7.000');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
