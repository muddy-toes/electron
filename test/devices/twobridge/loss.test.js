'use strict';

// The TwoBridge link's lost links and E-STOP, run against a fake serial port whose box answers
// PING, GET_STATE (in Bridge) and ESTOP until a test tells it otherwise.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// two-bridge.js is an ES module in a package without "type", which the browser loads as one;
// Node warns when it finds that out. Every other warning still shows.
process.removeAllListeners('warning');
process.on('warning', warning => {
    if (warning.code !== 'MODULE_TYPELESS_PACKAGE_JSON') console.warn(warning);
});

const js = name =>
    pathToFileURL(path.join(__dirname, '..', '..', '..', 'public', 'js', 'devices', 'twobridge', name)).href;
const modules = Promise.all([import(js('two-bridge.js')), import(js('protocol.js'))]);

// A port with a box on it. mode: 'ok', 'failWrites' (every write rejects), 'silent'
// (writes go, nothing answers) or 'noAck' (all but ESTOP is answered). boxMode is the
// mode its STATE reports: 0 menu, 1 Bridge, 2 Continuous.
function fakePort({ encode, OPCODES, RESPONSES, PROTOCOL_VERSION }) {
    const port = { mode: 'ok', boxMode: 1, handlers: null, closed: false };
    port.listen = handlers => {
        port.handlers = handlers;
    };
    port.close = async () => {
        port.closed = true;
    };
    port.write = async bytes => {
        if (port.mode === 'failWrites') {
            throw new DOMException('The device has been lost.', 'NetworkError');
        }
        if (port.mode === 'silent') return;
        const opcode = bytes[2];
        let reply = null;
        if (opcode === OPCODES.ping) {
            // version, protocol, preset format
            reply = encode(RESPONSES.pong, [...new TextEncoder().encode('1.00'), PROTOCOL_VERSION, 0]);
        } else if (opcode === OPCODES.getState) {
            // 21 bytes: the mode, supply on mains
            reply = encode(RESPONSES.state, [...Array(16).fill(0), port.boxMode, 0, 0x64, 0x02, 0]);
        } else if (opcode === OPCODES.estop && port.mode !== 'noAck') {
            reply = encode(RESPONSES.ack);
        }
        if (reply) setTimeout(() => port.handlers.data(reply), 1);
    };
    return port;
}

// A connected session, and a promise of what onEnded is told
async function session() {
    const [{ TwoBridge }, protocol] = await modules;
    const port = fakePort(protocol);
    const sink = new TwoBridge(port, command => command);
    const ended = new Promise(resolve => {
        sink.onEnded = (error, loss) => resolve({ error, loss });
    });
    await sink.connect();
    return { sink, port, ended };
}

test('an unplugged cable ends the session as connection-lost, unplugged', async () => {
    const [{ TWO_BRIDGE_ERRORS, TWO_BRIDGE_LOSSES }] = await modules;
    const { port, ended } = await session();
    port.handlers.disconnected({ kind: TWO_BRIDGE_LOSSES.unplugged, cause: null });

    const { error, loss } = await ended;
    assert.equal(error, TWO_BRIDGE_ERRORS.connectionLost);
    assert.deepEqual(loss, { kind: TWO_BRIDGE_LOSSES.unplugged, cause: null });
});

test('a failed write ends the session as write-failed, with the write error', async () => {
    const [{ TWO_BRIDGE_ERRORS, TWO_BRIDGE_LOSSES }] = await modules;
    const { port, ended } = await session();
    port.mode = 'failWrites';

    const { error, loss } = await ended;
    assert.equal(error, TWO_BRIDGE_ERRORS.connectionLost);
    assert.equal(loss.kind, TWO_BRIDGE_LOSSES.writeFailed);
    assert.equal(loss.cause.name, 'NetworkError');
    assert.equal(loss.cause.message, 'The device has been lost.');
});

test('a box that stops answering ends the session as no-heartbeat', async () => {
    const [{ TWO_BRIDGE_ERRORS, TWO_BRIDGE_LOSSES }] = await modules;
    const { port, ended } = await session();
    port.mode = 'silent';

    const { error, loss } = await ended;
    assert.equal(error, TWO_BRIDGE_ERRORS.connectionLost);
    assert.equal(loss.kind, TWO_BRIDGE_LOSSES.noHeartbeat);
    assert.equal(loss.cause.message, 'timed out');
});

test('a disconnect asked for ends with no error and no loss', async () => {
    const { sink, ended } = await session();
    await sink.disconnect();

    assert.deepEqual(await ended, { error: null, loss: null });
});

test('stopOutput resolves stopped once the box acknowledges the ESTOP', async () => {
    const [{ TWO_BRIDGE_STOPS }] = await modules;
    const { sink } = await session();
    assert.equal(await sink.stopOutput(), TWO_BRIDGE_STOPS.stopped);
    await sink.disconnect();
});

test('stopOutput resolves unconfirmed when every ESTOP goes unacknowledged', async () => {
    const [{ TWO_BRIDGE_STOPS }] = await modules;
    const { sink, port } = await session();
    port.mode = 'noAck';
    assert.equal(await sink.stopOutput(), TWO_BRIDGE_STOPS.unconfirmed);
    await sink.disconnect();
});

test('stopOutput resolves not-in-bridge, and sends no ESTOP, for a box in its own mode', async () => {
    const [{ TWO_BRIDGE_STOPS }, { OPCODES }] = await modules;
    const { sink, port } = await session();
    port.boxMode = 2;
    const sent = [];
    const write = port.write;
    port.write = bytes => {
        sent.push(bytes[2]);
        return write(bytes);
    };

    assert.equal(await sink.stopOutput(), TWO_BRIDGE_STOPS.notInBridge);
    assert.equal(sent.includes(OPCODES.estop), false, 'no ESTOP to a box in its own mode');
    await sink.disconnect();
});

test('stopOutput resolves no-link once the session has ended', async () => {
    const [{ TWO_BRIDGE_STOPS }] = await modules;
    const { sink } = await session();
    await sink.disconnect();
    assert.equal(await sink.stopOutput(), TWO_BRIDGE_STOPS.noLink);
});

test('a disconnect while the box is answering PING ends the connect as connection-lost', async () => {
    const [{ TwoBridge, TWO_BRIDGE_ERRORS, TWO_BRIDGE_STOPS }, protocol] = await modules;
    const port = fakePort(protocol);
    port.boxMode = 0;
    const sink = new TwoBridge(port, command => command);
    // The PING is out, its PONG not yet in
    const connecting = sink.connect();
    const disconnecting = sink.disconnect();

    await assert.rejects(connecting, { message: TWO_BRIDGE_ERRORS.connectionLost });
    await disconnecting;
    assert.equal(await sink.stopOutput(), TWO_BRIDGE_STOPS.noLink);
});
