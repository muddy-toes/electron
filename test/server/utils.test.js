'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_TRUST_PROXY, trustProxySetting, resolveBottleImage } = require('../../server/utils.js');

test('trustProxySetting defaults to loopback and private networks when unset or null', () => {
    assert.equal(DEFAULT_TRUST_PROXY, 'loopback, uniquelocal');
    assert.equal(trustProxySetting(undefined), 'loopback, uniquelocal');
    assert.equal(trustProxySetting({}), 'loopback, uniquelocal');
    assert.equal(trustProxySetting({ trustProxy: null }), 'loopback, uniquelocal');
    // An empty value, as TRUST_PROXY='' or a blank config entry, made Express throw at startup
    assert.equal(trustProxySetting({ trustProxy: '' }), 'loopback, uniquelocal');
    assert.equal(trustProxySetting({ trustProxy: '   ' }), 'loopback, uniquelocal');
});

test('trustProxySetting keeps every value that was set, including false and 0', () => {
    assert.equal(trustProxySetting({ trustProxy: false }), false);
    assert.equal(trustProxySetting({ trustProxy: 0 }), 0);
    assert.equal(trustProxySetting({ trustProxy: 1 }), 1);
    assert.equal(trustProxySetting({ trustProxy: 'loopback' }), 'loopback');
    assert.equal(trustProxySetting({ trustProxy: true }), true);
});

test('resolveBottleImage finds the moved default, keeps custom images in public/, and leaves missing names alone', (t) => {
    const publicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-bottle-'));
    t.after(() => fs.rmSync(publicDir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(publicDir, 'img'));
    fs.writeFileSync(path.join(publicDir, 'img', 'bottle.png'), '');
    fs.writeFileSync(path.join(publicDir, 'custom.png'), '');

    assert.deepEqual(resolveBottleImage(undefined, publicDir), {
        path: 'img/bottle.png',
        moved: false,
        found: true,
    });
    assert.deepEqual(resolveBottleImage('bottle.png', publicDir), {
        path: 'img/bottle.png',
        moved: true,
        found: true,
    });
    assert.deepEqual(resolveBottleImage('/bottle.png', publicDir), {
        path: 'img/bottle.png',
        moved: true,
        found: true,
    });
    assert.deepEqual(resolveBottleImage('img/bottle.png', publicDir), {
        path: 'img/bottle.png',
        moved: false,
        found: true,
    });
    assert.deepEqual(resolveBottleImage('custom.png', publicDir), {
        path: 'custom.png',
        moved: false,
        found: true,
    });
    assert.deepEqual(resolveBottleImage('missing.png', publicDir), {
        path: 'missing.png',
        moved: false,
        found: false,
    });
});
