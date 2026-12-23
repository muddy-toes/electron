'use strict';

// The mode a page lives in: the instance's AM mode from page settings, except on the
// driver's page, which stays Fixed until the server's latest registerDriver reply
// advertises a mode it plays.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');

test('a driver page stays Fixed until the server advertises its modes, and a new registration forgets them', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'livemode01' });
    const settings = page.module('/js/page-settings.js');
    const live = page.module('/js/player/live-mode.js');
    assert.equal(settings.instanceAmMode, 'fixed');
    assert.equal(live.advertised(), false);
    assert.equal(live.liveMode(), 'fixed');

    live.advertise({ instance: 'fixed', supported: ['fixed'] });
    assert.equal(live.advertised(), true);
    assert.equal(live.liveMode(), 'fixed');

    live.noteRegistration();
    assert.equal(live.advertised(), false);
    assert.equal(live.liveMode(), 'fixed');

    assert.deepEqual(page.errors, []);
    page.close();
});

test('advertise ignores a supported list that is not an array of known modes', async () => {
    const page = await loadPlayer({ mode: 'drive', sessId: 'livemode02', amMode: 'relative' });
    const live = page.module('/js/player/live-mode.js');
    // Relative page settings alone do not make a driver page play Relative
    assert.equal(live.liveMode(), 'fixed');
    live.noteRegistration();

    for (
        const payload of [
            null,
            {},
            { instance: 'relative', supported: 'relative' },
            { instance: 'relative', supported: ['fixed', 'bogus'] },
            { instance: 'relative', supported: ['__proto__'] },
            { instance: 'relative', supported: [7] },
        ]
    ) {
        live.advertise(payload);
        assert.equal(live.advertised(), false, JSON.stringify(payload));
        assert.equal(live.liveMode(), 'fixed', JSON.stringify(payload));
    }

    live.advertise({ instance: 'relative', supported: ['fixed', 'relative'] });
    assert.equal(live.advertised(), true);
    assert.equal(live.liveMode(), 'relative');

    // An invalid advertisement does not replace the one the server sent
    live.advertise({ instance: 'relative', supported: ['fixed', 'nope'] });
    assert.equal(live.advertised(), true);
    assert.equal(live.liveMode(), 'relative');

    // A server that does not play Relative holds the page in Fixed
    live.advertise({ instance: 'relative', supported: ['fixed'] });
    assert.equal(live.advertised(), true);
    assert.equal(live.liveMode(), 'fixed');

    assert.deepEqual(page.errors, []);
    page.close();
});

test('on a solo page, liveMode is the page-settings instance mode', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'solo', amMode: 'relative' });
    const settings = page.module('/js/page-settings.js');
    const live = page.module('/js/player/live-mode.js');
    assert.equal(settings.instanceAmMode, 'relative');
    assert.equal(live.liveMode(), settings.instanceAmMode);
    assert.equal(live.advertised(), false);
    assert.deepEqual(page.errors, []);
    page.close();
});

test('on a rider page, liveMode is the page-settings instance mode', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'livemode03', amMode: 'relative' });
    const settings = page.module('/js/page-settings.js');
    const live = page.module('/js/player/live-mode.js');
    assert.equal(settings.instanceAmMode, 'relative');
    assert.equal(live.liveMode(), settings.instanceAmMode);
    assert.deepEqual(page.errors, []);
    page.close();
});
