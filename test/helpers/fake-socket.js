'use strict';

// A stand-in for a server-side socket.io socket, enough to drive socketHandler without a
// network. receive() is what a client sending an event looks like to the server: it passes
// the socket.use middleware first, as socket.io does, then reaches the handler. Anything
// a handler throws reaches the caller, where socket.io would let it end the process.

class FakeSocket {
    constructor(id, address = '127.0.0.1') {
        this.id = id;
        this.handshake = { headers: {}, address };
        this.handlers = new Map();
        this.middleware = [];
        this.sent = [];
    }

    on(event, handler) {
        this.handlers.set(event, handler);
    }

    use(fn) {
        this.middleware.push(fn);
    }

    emit(event, payload) {
        this.sent.push([event, payload]);
    }

    receive(event, payload) {
        const packet = [event, payload];
        let index = 0;
        const next = () => {
            if (index < this.middleware.length) {
                this.middleware[index++](packet, next);
            } else {
                this.handlers.get(event)?.(payload);
            }
        };
        next();
    }

    disconnect(close) {
        this.handlers.get('disconnect')?.(close ? 'server namespace disconnect' : 'transport close');
    }

    // The payloads of every event of this name sent to the client, oldest first.
    sentNamed(event) {
        return this.sent.filter(([name]) => name === event).map(([, payload]) => payload);
    }
}

module.exports = { FakeSocket };
