'use strict';

// A real server (ElectronState and socketHandler) with its own database, and the bridge
// between it and the player pages loaded by player-harness.js. Timers on both sides are
// mock timers, so one advance() moves the server and every joined page together.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ElectronState = require('../../server/electron-state.js');
const socketHandler = require('../../server/socket-handler.js');
const { FakeSocket } = require('./fake-socket.js');

// A database path in a fresh temp directory, removed when the test ends.
function tempDbPath(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electron-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'state.sqlite3');
}

// Starts a server for the test, with the server's timers mocked. join(page) joins a
// harness page to it and returns the server-side socket for that page.
function joinServer(t, { config } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const state = new ElectronState({ dbPath: tempDbPath(t), ...config });
    const server = socketHandler(state);
    const pages = [];
    let sockets = 0;
    t.after(() => {
        if (state.db.open) state.close();
    });

    function join(page) {
        const serverSocket = new FakeSocket(`page-${++sockets}`, '127.0.0.1');
        let connected = true;

        const serverEmit = serverSocket.emit.bind(serverSocket);
        serverSocket.emit = (event, payload) => {
            serverEmit(event, payload);
            if (connected) page.socket.receive(event, payload);
        };
        const serverDisconnect = serverSocket.disconnect.bind(serverSocket);
        serverSocket.disconnect = (close) => {
            if (!connected) {
                serverDisconnect(close);
                return;
            }
            connected = false;
            serverDisconnect(close);
            page.socket.connected = false;
            if (close) page.socket.receive('disconnect', 'io server disconnect');
        };

        server(serverSocket);

        // The page may have emitted its initial registration before it was joined; those
        // events still reach the server, as a page's queued events reach it on connect.
        const startup = page.socket.emitted.slice();
        const pageEmit = page.socket.emit.bind(page.socket);
        page.socket.emit = (event, data) => {
            pageEmit(event, data);
            if (connected) serverSocket.receive(event, data);
        };
        pages.push(page);
        for (const { event, data } of startup) {
            if (connected) serverSocket.receive(event, data);
        }
        return serverSocket;
    }

    // Moves the server's timers and every joined page's clock together, in step ms slices
    function advance(ms, step = 10) {
        let remaining = ms;
        while (remaining > 0) {
            const dt = Math.min(step, remaining);
            t.mock.timers.tick(dt);
            for (const page of pages) page.clock.advance(dt);
            remaining -= dt;
        }
    }

    return { state, server, join, advance };
}

module.exports = { joinServer, tempDbPath };
