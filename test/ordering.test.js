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

async function loadScriptFile(page, script, name) {
    const picker = page.window.document.getElementById('load-file-picker');
    const file = new page.window.File([JSON.stringify(script)], name, { type: 'application/json' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    page.$(picker).trigger('change');
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

function relativeScript() {
    const am = { amType: 'sine', amFreq: 2, amType2: 'square', amFreq2: 1, tOn: 0.1, tOff: 0, tAtt: 0.1 };
    return {
        meta: { version: 3, amMode: 'relative' },
        left: [
            { stamp: 0, message: { active: true, volume: 50, freq: 500, amDepth: -40, amDepth2: 20, ...am } },
            { stamp: 60000, message: { active: true, volume: 60, freq: 600, amDepth: 30, amDepth2: -10, ...am } },
            { stamp: 300000, message: { active: true, volume: 60, freq: 600, amDepth: 30, amDepth2: -10, ...am } },
        ],
        right: [{ stamp: 0, message: { active: true, volume: 40, freq: 400, amDepth: 25, amDepth2: 0, ...am } }],
    };
}

function emittedChannelMessages(page) {
    return page.socket.emitted
        .filter((e) => (e.event === 'left' || e.event === 'right') && e.data && e.data.active !== undefined)
        .map((e) => e.data);
}

test('a driver page refuses a v3 file with Relative steps', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'ordering02', amMode: 'relative' });
    try {
        page.socket.receive('driverToken', 'token-ordering02');
        page.clock.advance(0);
        await loadScriptFile(page, relativeScript(), 'relative.json');
        page.clock.advance(1000);
        assert.match(page.$('#status-message').text(), /the server does not play Relative yet/);
        assert.deepEqual(emittedChannelMessages(page), [], 'a refused file applies no steps');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test('a solo page loading a v3 Relative file applies each Relative step with its mode in the form and the graph', async () => {
    // A Fixed instance: the file's own mode, not the page's, sets the steps' mode
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    try {
        const script = relativeScript();
        const channels = page.module('/js/player/channels.js');
        const audio = page.module('/js/player/audio.js');
        assert.equal(channels.formMode('left'), 'fixed', 'the solo page starts in the instance mode');
        await loadScriptFile(page, script, 'relative.json');
        assert.doesNotMatch(page.$('#status-message').text(), /does not play/, 'the solo page accepts the file');
        for (const ch of ['left', 'right']) {
            assert.equal(channels.formMode(ch), 'relative', `${ch}: the form starts in the file's mode`);
            assert.equal(channels.soundingMode(ch), 'relative', `${ch}: the fade up sounds in the file's mode`);
        }

        const checkGraph = (ch, message, label) => {
            assert.equal(channels.formMode(ch), 'relative', `${label}: the form mode`);
            assert.equal(channels.soundingMode(ch), 'relative', `${label}: the sounding mode`);
            const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
            const [d1, d2] = appliedDepths(
                'relative',
                { type: message.amType, depth: message.amDepth, freq: message.amFreq },
                { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
            );
            for (const [w1, w2] of [[-1, -1], [1, 1], [1, -1], [-1, 1]]) {
                const actual = channelLevelFromGraph(page, ch, { w1, w2 });
                const expected = channelLevel('relative', {
                    volume: osc.output.gain.value,
                    envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                    am: [d1 * w1, d2 * w2],
                });
                assert.ok(
                    Math.abs(actual - expected) < 1e-6,
                    `${label} w=(${w1},${w2}): graph ${actual} against Relative formula ${expected}`,
                );
            }
        };
        page.clock.advance(2000);
        checkGraph('left', script.left[0].message, 'left step 0');
        checkGraph('right', script.right[0].message, 'right step 0');
        page.clock.advance(60000);
        checkGraph('left', script.left[1].message, 'left step 1');

        assert.deepEqual(emittedChannelMessages(page), [], 'a solo page plays for itself, and sends no channel');
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
    }
});

test("a solo page seeking back into a mixed file's Fixed step resumes it in Fixed", async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo' });
    try {
        const am = {
            amType: 'sine',
            amFreq: 2,
            amType2: 'none',
            amDepth2: 10,
            amFreq2: 0,
            tOn: 0.1,
            tOff: 0,
            tAtt: 0.1,
        };
        const fixedStep = { active: true, volume: 50, freq: 500, amDepth: 40, ...am };
        const relativeStep = { active: true, volume: 50, freq: 500, amDepth: -40, ...am };
        const script = {
            meta: { version: 3, amMode: 'relative' },
            left: [
                { stamp: 0, amMode: 'fixed', message: fixedStep },
                { stamp: 60000, message: relativeStep },
                { stamp: 120000, message: relativeStep },
            ],
        };
        const channels = page.module('/js/player/channels.js');
        const audio = page.module('/js/player/audio.js');
        await loadScriptFile(page, script, 'mixed.json');
        assert.equal(channels.soundingMode('left'), 'fixed', 'the first step fades up in Fixed');
        page.clock.advance(62000);
        assert.equal(channels.formMode('left'), 'relative', 'the second step plays in Relative');
        assert.equal(channels.soundingMode('left'), 'relative', 'the second step sounds in Relative');

        // Drag the handle back to 10%, inside the first step
        const { $ } = page;
        $('.progress-container')[0].getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10 });
        $('#progressHandle').trigger('mousedown');
        $(page.window.document).trigger($.Event('mousemove', { clientX: 10 }));
        $(page.window.document).trigger('mouseup');
        assert.equal(channels.formMode('left'), 'fixed', "the seek's resume is in the step in effect's mode");
        assert.equal(channels.soundingMode('left'), 'fixed', "the seek's resume sounds in the step's mode");
        page.clock.advance(8000);
        assert.equal(channels.formMode('left'), 'fixed', 'the form stays Fixed through the fade up');
        assert.equal(channels.soundingMode('left'), 'fixed', 'the channel stays Fixed through the fade up');
        const osc = audio.leftOsc;
        const [d1] = appliedDepths(
            'fixed',
            { type: fixedStep.amType, depth: fixedStep.amDepth, freq: fixedStep.amFreq },
            { type: fixedStep.amType2, depth: fixedStep.amDepth2, freq: fixedStep.amFreq2 },
        );
        for (const w1 of [-1, 1]) {
            const actual = channelLevelFromGraph(page, 'left', { w1 });
            const expected = channelLevel('fixed', {
                volume: osc.output.gain.value,
                envelope: osc.envelope.gain.value * osc.modeFade.gain.value,
                am: [d1 * w1, 0],
            });
            assert.ok(
                Math.abs(actual - expected) < 1e-6,
                `w1=${w1}: graph ${actual} against Fixed formula ${expected}`,
            );
        }
        assert.ok(osc.output.gain.value > 0.4, `the channel faded back up: ${osc.output.gain.value}`);
        assert.deepEqual(page.errors, []);
    } finally {
        page.close();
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
        // From the load's own fade up, before the first tick, and on through it: the fade
        // up played in the page's mode, then stopped and faded into the step's
        for (const ch of ['left', 'right']) {
            assert.equal(channels.formMode(ch), 'fixed', `${ch}: the form is Fixed once the load settles`);
            assert.equal(channels.soundingMode(ch), 'fixed', `${ch}: the fade up sounds in Fixed`);
        }
        const t0 = page.clock.now;
        while (page.clock.now < t0 + 1500) {
            page.clock.advance(50);
            const at = page.clock.now - t0;
            for (const ch of ['left', 'right']) {
                assert.equal(channels.formMode(ch), 'fixed', `${ch} at ${at} ms: the form mode`);
                assert.equal(channels.soundingMode(ch), 'fixed', `${ch} at ${at} ms: the sounding mode`);
            }
        }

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
