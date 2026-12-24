'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appliedDepths, channelLevel, knownModes } = require('../shared/am-modes.js');
const { SERVER_PLAYS_AM_MODES, cleanChannelMessage } = require('../server/message-limits.js');
const { FakeSocket } = require('./helpers/fake-socket.js');
const { joinServer } = require('./helpers/page-server.js');
const { loadPlayer } = require('./helpers/player-harness.js');
const { channelLevelFromGraph } = require('./helpers/graph-level.js');

test('the server never advertises or accepts a mode the page cannot play', async (t) => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'ordering01' });
    const pageModes = page.module('/js/player/channel-updates.js').PLAYS_AM_MODES;
    assert.deepEqual(page.errors, []);
    page.close();

    for (const mode of SERVER_PLAYS_AM_MODES) {
        assert.ok(pageModes.includes(mode), `the page can play ${mode}`);
    }

    t.mock.method(console, 'log', () => {});
    const { server } = joinServer(t);
    const driver = new FakeSocket('ordering-driver');
    server(driver);
    driver.receive('registerDriver', { sessId: 'ordering01' });
    const [advertised] = driver.sentNamed('amModes');
    assert.ok(advertised, 'the driver is told the modes');
    assert.deepEqual(advertised.supported, [...SERVER_PLAYS_AM_MODES]);
    for (const mode of advertised.supported) {
        assert.ok(pageModes.includes(mode), `the server advertises only modes the page can play: ${mode}`);
    }

    for (const mode of knownModes()) {
        const accepted = cleanChannelMessage({ sessId: 's', active: true, amMode: mode }) !== null;
        assert.equal(accepted, SERVER_PLAYS_AM_MODES.includes(mode), `cleanChannelMessage for ${mode}`);
    }
    assert.equal(
        cleanChannelMessage({ sessId: 's', active: true }) !== null,
        SERVER_PLAYS_AM_MODES.includes('fixed'),
        'a message without amMode is Fixed',
    );
    for (const bad of ['bogus', 'Fixed', null, 7, ['fixed']]) {
        assert.equal(cleanChannelMessage({ sessId: 's', active: true, amMode: bad }), null, String(bad));
    }
});

test('a driver page and a solo page loading a v3 file with Relative steps either refuse it or apply each Relative step with its mode in the form and in the emit', async () => {
    const script = {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { active: true, volume: 50, freq: 500 } },
            { stamp: 300000, message: { active: true, volume: 60, freq: 600 } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 40, freq: 400 } }],
    };
    for (const { mode, sessId } of [{ mode: 'drive', sessId: 'ordering02' }, { mode: 'play', sessId: 'solo' }]) {
        const page = await loadPlayer({ mode, sessId, amMode: 'relative' });
        try {
            if (mode === 'drive') {
                page.socket.receive('driverToken', `token-${sessId}`);
                page.clock.advance(0);
            }
            const picker = page.window.document.getElementById('load-file-picker');
            const file = new page.window.File([JSON.stringify(script)], 'relative.json', {
                type: 'application/json',
            });
            Object.defineProperty(picker, 'files', { value: [file], configurable: true });
            page.$(picker).trigger('change');
            for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));

            const status = page.$('#status-message').text();
            const emitted = page.socket.emitted
                .filter((e) => (e.event === 'left' || e.event === 'right') && e.data && e.data.active !== undefined)
                .map((e) => e.data);
            const refused = emitted.length === 0 && /does not play|refus|cannot load|unsupported/i.test(status);
            if (refused) {
                assert.deepEqual(emitted, [], `${mode}: a refused file applies no steps`);
            } else {
                assert.ok(emitted.length >= 2, `${mode}: the Relative steps applied`);
                for (const message of emitted) {
                    assert.equal(message.amMode, 'relative', `${mode}: the emit carries the step's mode`);
                }
                const channels = page.module('/js/player/channels.js');
                assert.equal(typeof channels.formMode, 'function', `${mode}: the form can report its mode`);
                assert.equal(channels.formMode('left'), 'relative', `${mode}: the left form mode`);
                assert.equal(channels.formMode('right'), 'relative', `${mode}: the right form mode`);
            }
            assert.deepEqual(page.errors, []);
        } finally {
            page.close();
        }
    }
});

test('a Relative-instance solo page plays a v1 file in Fixed, and its form and graph say Fixed', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo', amMode: 'relative' });
    try {
        const channels = page.module('/js/player/channels.js');
        assert.equal(channels.formMode('left'), 'relative', 'the solo page starts in the instance mode');
        assert.equal(channels.formMode('right'), 'relative', 'the solo page starts in the instance mode');

        const message = {
            active: true,
            volume: 60,
            freq: 500,
            amType: 'sine',
            amDepth: 40,
            amFreq: 2,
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
        };
        const script = {
            meta: { version: 1 },
            left: [{ stamp: 0, message }, { stamp: 300000, message }],
            right: [{ stamp: 0, message }, { stamp: 300000, message }],
        };
        const picker = page.window.document.getElementById('load-file-picker');
        const file = new page.window.File([JSON.stringify(script)], 'v1-fixed.json', {
            type: 'application/json',
        });
        Object.defineProperty(picker, 'files', { value: [file], configurable: true });
        page.$(picker).trigger('change');
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
        page.clock.advance(1500);

        const audio = page.module('/js/player/audio.js');
        const [d1, d2] = appliedDepths(
            'fixed',
            { type: message.amType, depth: message.amDepth, freq: message.amFreq },
            { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
        );
        for (const ch of ['left', 'right']) {
            assert.equal(channels.formMode(ch), 'fixed', `${ch}: the v1 step sets the form to Fixed`);
            assert.equal(channels.soundingMode(ch), 'fixed', `${ch}: the channel sounds in Fixed`);
            const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
            for (const w1 of [-1, 1]) {
                const actual = channelLevelFromGraph(page, ch, { w1 });
                const expected = channelLevel('fixed', {
                    volume: osc.output.gain.value,
                    envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                    am: [d1 * w1, d2 * 0],
                });
                assert.ok(
                    Math.abs(actual - expected) < 1e-6,
                    `${ch} w1=${w1}: graph ${actual} against Fixed formula ${expected}`,
                );
            }
        }
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});
