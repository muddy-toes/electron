'use strict';

// What a driver's page sends riders when it registers again after a dropped connection:
// each channel as it last sent it, never what the fields hold but no Apply has sent.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');

test('a reconnecting driver resends what it applied, with its ramps moved on, not edits it has not applied', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'reconnect1' });
    const { socket, clock, $ } = page;
    const set = (ch, values) => {
        for (const [name, value] of Object.entries(values)) {
            $(`#${ch}-channel-column [name="${name}"]`).val(value);
        }
    };
    // The channel updates the page sends from here on
    const sentFrom = (from) => socket.emitted.slice(from).filter((e) => e.event === 'left' || e.event === 'right');
    const reconnect = () => {
        const from = socket.emitted.length;
        socket.receive('connect');
        socket.receive('driverToken', 'token-rec');
        clock.advance(0);
        return sentFrom(from);
    };

    socket.receive('driverToken', 'token-rec');
    clock.advance(0);

    set('left', { volume: 40, frequency: 600 });
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(500);
    // Typed, not applied
    set('left', { volume: 90, frequency: 900 });

    let resent = reconnect();
    assert.deepEqual(resent.map((e) => e.event), ['left'], 'a channel never sent is not resent');
    assert.equal(resent[0].data.volume, 40);
    assert.equal(resent[0].data.freq, 600);
    assert.equal(resent[0].data.active, true);

    // A ramp a second in: riders start where the driver's ramp is, not where it began
    set('right', { volume: 20, frequency: 1200, 'ramp-target': 40, 'ramp-rate': 10 });
    $('#right-channel-column .apply-btn').trigger('click');
    clock.advance(1000);
    resent = reconnect();
    const right = resent.find((e) => e.event === 'right').data;
    assert.ok(right.volume > 28 && right.volume < 32, `the ramp's progress, not 20: ${right.volume}`);
    assert.equal(right.rampRate, 10);
    assert.equal(resent.find((e) => e.event === 'left').data.volume, 40);

    // A stopped channel is resent stopped
    $('#left-channel-column .stop-btn').trigger('click');
    clock.advance(1000);
    resent = reconnect();
    assert.equal(resent.find((e) => e.event === 'left').data.active, false);

    assert.deepEqual(page.errors, []);
    page.close();
});

test('an Apply before the first driverToken is never resent after a later reconnect', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'reconnect2' });
    const { socket, clock, $ } = page;
    const sentFrom = (from) => socket.emitted.slice(from).filter((e) => e.event === 'left' || e.event === 'right');

    // Applied while the page waits for its first registration: held, not sent
    $('#left-channel-column [name="volume"]').val(40);
    $('#left-channel-column .apply-btn').trigger('click');
    clock.advance(500);
    assert.deepEqual(sentFrom(0), [], 'nothing goes out before the driverToken');

    socket.receive('driverToken', 'token-early');
    clock.advance(0);
    assert.equal(socket.emitted.some((e) => e.event === 'requestLast'), true, 'the page asked for the catch-up');

    const from = socket.emitted.length;
    socket.receive('connect');
    socket.receive('driverToken', 'token-early');
    clock.advance(0);
    assert.deepEqual(sentFrom(from), [], 'the early Apply is not resent: the server has the session as it was');
    assert.deepEqual(page.errors, []);
    page.close();
});
