'use strict';

// The TwoBridge's frame reader, against the box's reply sizes.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// devices/twobridge/protocol.js is an ES module in a package without "type", which the browser loads
// as one; Node warns when it finds that out. Every other warning still shows.
process.removeAllListeners('warning');
process.on('warning', warning => {
    if (warning.code !== 'MODULE_TYPELESS_PACKAGE_JSON') console.warn(warning);
});

const protocol = import(
    pathToFileURL(path.join(__dirname, '..', '..', '..', 'public', 'js', 'devices', 'twobridge', 'protocol.js')).href
);

function frameOf(crc8, command, payload) {
    const body = [command, ...payload];
    return [0xAA, body.length + 1, ...body, crc8(body)];
}

test("a reply is at most the box's longest, a 22-byte payload", async () => {
    const { crc8, decode } = await protocol;

    assert.equal(decode(frameOf(crc8, 0x83, new Array(22).fill(0))).consumed, 26);
    assert.deepEqual(decode(frameOf(crc8, 0x83, new Array(23).fill(0))), { error: 'bad-length' });
});
