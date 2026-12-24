'use strict';

// Ramps keep the true frequency and volume at full precision inside the player and play
// them at full precision; only the fields' display values are rounded. Slow SS4 ramps
// move instead of freezing, electron's own ramps keep their steps, and the server's
// catch-up agrees with the page on when a ramp ends.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');
const { channelMessageAfter } = require('../../server/message-limits.js');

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
