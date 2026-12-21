'use strict';

// The player page's module scripts run in the harness as in a browser: in order, after
// the classic scripts, with their imports.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('./player-harness.js');

test("the 2B panel's and the emoji responses' modules load and run in the player page", async (t) => {
    const page = await loadPlayer({ features: { twobridge: true, emojiResponses: true } });
    t.after(() => page.close());
    assert.deepEqual(page.errors, []);
    assert.equal(typeof page.module('/js/devices/twob/device.js').twoBDevice, 'object', 'device.js made the device');
    assert.equal(typeof page.window.toggleTwoBPanel, 'function', 'ui.js gave its panel its functions');
});
