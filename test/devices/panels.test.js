'use strict';

// The player page's device panels and emoji responses, run as the page's modules: they
// load without errors, and the panels' controls are wired by their data attributes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlayer } = require('../helpers/player-harness.js');

test("the device panels' and the emoji responses' modules load and run in the player page", async (t) => {
    const page = await loadPlayer({ features: { coyote: true, twobridge: true, emojiResponses: true } });
    t.after(() => page.close());
    assert.deepEqual(page.errors, []);
    assert.equal(
        typeof page.module('/js/devices/twobridge/device.js').twoBridgeDevice,
        'object',
        'device.js made the device',
    );
    assert.equal(page.window.toggleTwoBridgePanel, undefined, 'the panels put nothing on window');
});

for (const prefix of ['coyote', 'twobridge']) {
    test(`the ${prefix} panel's Enable button shows it, and its header opens and closes it`, async (t) => {
        const page = await loadPlayer({ features: { coyote: true, twobridge: true } });
        t.after(() => page.close());
        const doc = page.window.document;
        const panel = doc.getElementById(`${prefix}-panel`);
        const content = panel.querySelector('.coyote-content');

        assert.ok(panel.classList.contains('hidden'));
        doc.getElementById(`${prefix}-toggler`).click();
        assert.ok(!panel.classList.contains('hidden'), 'Enable shows the panel');
        // jsdom has no Web Bluetooth or Web Serial: the panel says so
        assert.equal(doc.getElementById(`${prefix}-browser-warning`).style.display, 'block');

        const expanded = content.classList.contains('expanded');
        panel.querySelector('.coyote-header').click();
        assert.equal(content.classList.contains('expanded'), !expanded, 'the header toggles it');
        // A button in the header does not also toggle it
        panel.querySelector('.coyote-header [data-action="estop"]').click();
        assert.equal(content.classList.contains('expanded'), !expanded);
        assert.deepEqual(page.errors, []);
    });

    test(`the ${prefix} panel's frequency mapping and settings follow its fields`, async (t) => {
        const page = await loadPlayer({ features: { coyote: true, twobridge: true } });
        t.after(() => page.close());
        const doc = page.window.document;
        const device = prefix === 'coyote'
            ? page.module('/js/devices/coyote/coyote.js').coyoteDevice
            : page.module('/js/devices/twobridge/device.js').twoBridgeDevice;
        const el = (name) => doc.getElementById(`${prefix}-${name}`);

        // Its checkbox's click reaches the option: centered, once
        el('freq-centered-check').click();
        assert.equal(device.settings.freqMappingMode, 'centered');
        assert.ok(el('freq-centered-check').checked && !el('freq-fixed-check').checked);
        // A field of the fixed option taking the focus picks it (jsdom moves no focus
        // here, so the event a browser sends is sent)
        el('freq-low').dispatchEvent(new page.window.FocusEvent('focusin', { bubbles: true }));
        assert.equal(device.settings.freqMappingMode, 'fixed');
        assert.ok(el('freq-fixed-check').checked && !el('freq-centered-check').checked);
        // A number field sets its setting once changed
        el('freq-low').value = '250';
        el('freq-low').dispatchEvent(new page.window.Event('change'));
        assert.equal(Number(device.settings.freqBandLow), 250);
        assert.deepEqual(page.errors, []);
    });
}

test("an open panel's max keys move its max one step a press, and pass over a keydown with no key", async (t) => {
    const page = await loadPlayer({ features: { coyote: true } });
    t.after(() => page.close());
    const doc = page.window.document;
    const device = page.module('/js/devices/coyote/coyote.js').coyoteDevice;
    doc.getElementById('coyote-toggler').click();
    const content = doc.querySelector('#coyote-panel .coyote-content');
    if (!content.classList.contains('expanded')) doc.querySelector('#coyote-panel .coyote-header').click();

    const press = (init) => doc.dispatchEvent(new page.window.KeyboardEvent('keydown', { bubbles: true, ...init }));
    const before = device.settings.maxIntensityA;
    press({ key: 'b' });
    assert.equal(device.settings.maxIntensityA, before + 1, 'B moves channel A up a step');
    press({ key: 'b', repeat: true });
    press({ key: 'b', repeat: true });
    assert.equal(device.settings.maxIntensityA, before + 1, "a held key's repeats do not");
    doc.dispatchEvent(new page.window.Event('keydown', { bubbles: true }));
    assert.deepEqual(page.errors, [], 'a keydown with no key is passed over');
});

test("the channels' select menus are named by their labels", async (t) => {
    const page = await loadPlayer({ features: { promode: true } });
    t.after(() => page.close());
    const doc = page.window.document;
    const boxes = [...doc.querySelectorAll('[role=combobox]')];
    assert.equal(boxes.length, 6);
    const names = boxes.map((box) =>
        doc.getElementById(box.getAttribute('aria-labelledby'))?.textContent.replace(/\s+/g, ' ')
    );
    assert.deepEqual(names, ['A.M. Type', 'A.M. Type 2', 'F.M. Type', 'A.M. Type', 'A.M. Type 2', 'F.M. Type']);
});
