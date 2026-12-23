'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { knownModes } = require('../shared/am-modes.js');
const { SERVER_PLAYS_AM_MODES, cleanChannelMessage } = require('../server/message-limits.js');
const { FakeSocket } = require('./helpers/fake-socket.js');
const { joinServer } = require('./helpers/page-server.js');
const { loadPlayer } = require('./helpers/player-harness.js');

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
