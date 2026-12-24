const net = require('node:net');
const { logger, generateToken, validSessId, trustProxySetting } = require('./utils');
const {
    SERVER_PLAYS_AM_MODES,
    channelMessageAfter,
    cleanChannelMessage,
    cleanPainMessage,
    cleanBottleSeconds,
    refusalStop,
} = require('./message-limits');
const { DEFAULT_AM_MODE, modeOf } = require('../shared/am-modes.js');
const proxyaddr = require('proxy-addr');

// Events a socket may send: a burst of EVENT_BURST, refilled at EVENT_RATE a second. A
// driver applying changes, a script playing or a rider tapping emoji stays far below
// it; a client flooding the server, each event a database write and a send to every
// rider, is cut to that rate.
const EVENT_BURST = 100;
const EVENT_RATE = 20;

// Joining a session, and asking for its state, have an allowance of their own. A page
// that reconnects sends what it queued while offline first, and only then registers:
// sharing the allowance, a long enough queue used it up and the registration that
// followed was dropped, leaving the driver without its session.
const JOIN_EVENTS = new Set(['registerDriver', 'registerRider', 'requestLast']);
const JOIN_BURST = 10;
const JOIN_RATE = 1;

// New sessions one address may start in NEW_SESSION_WINDOW_MS. A driver's page drives
// one; a client starting many would fill the database and, made public, the home
// page's list. Counted by address, not by socket, which a client can open anew. Loopback
// and private-network proxies are trusted by default (security.trustProxy); a proxy
// reaching the server from a public address is not, so every client has its address.
const MAX_NEW_SESSIONS_PER_ADDRESS = 10;
const NEW_SESSION_WINDOW_MS = 60 * 60 * 1000;

// An allowance of burst events, refilled at rate a second. take() spends one if there
// is one left and says whether there was.
function allowance(burst, rate) {
    let left = burst;
    let checkedAt = Date.now();
    return {
        take() {
            const now = Date.now();
            left = Math.min(burst, left + (now - checkedAt) / 1000 * rate);
            checkedAt = now;
            if (left < 1) return false;
            left -= 1;
            return true;
        },
    };
}

// Who an address is, for the session cap: an IPv4 address itself, an IPv6 one by its
// /56, the block a home or a server is given, in which a client may pick any address.
// An IPv4 address written as IPv6 (::ffff:192.0.2.1) is the IPv4 one.
function addressKey(address) {
    if (!net.isIPv6(address)) return address;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return mapped[1];
    const [head, tail] = address.split('%')[0].split('::');
    const parts = (text) => {
        if (!text) return [];
        return text.split(':').flatMap((part) => {
            if (!part.includes('.')) return [parseInt(part, 16)];
            const [a, b, c, d] = part.split('.').map(Number);
            return [a * 256 + b, c * 256 + d];
        });
    };
    const first = parts(head);
    const last = tail === undefined ? [] : parts(tail);
    const groups = [...first, ...Array(8 - first.length - last.length).fill(0), ...last];
    return `${groups.slice(0, 3).map((g) => g.toString(16)).join(':')}:${(groups[3] & 0xff00).toString(16)}::/56`;
}

// As Express compiles its trust proxy setting
function compileTrust(value) {
    if (value === true) return () => true;
    if (typeof value === 'number') return (address, hop) => hop < value;
    if (typeof value === 'string') value = value.split(',').map((v) => v.trim());
    return proxyaddr.compile(value || []);
}

module.exports = function (electronState) {
    const trustProxy = compileTrust(trustProxySetting(electronState.config?.security));
    // What the server advertises as this instance's mode, and the modes it plays
    const instance = modeOf(electronState.config?.amMode) ?? DEFAULT_AM_MODE;
    let warnedUntrustedProxy = false;
    // The sessions each address started recently, oldest first, with when
    const sessionStarts = new Map();

    // Whether address may start sessId now, counting it if so. A session the address
    // started within the hour, and lost, is not counted again: a driver whose session
    // ended while its phone slept, with no riders to keep it, gets it back.
    function mayStartSession(address, sessId) {
        const now = Date.now();
        const key = addressKey(address);
        const recent = (sessionStarts.get(key) || []).filter((start) => now - start.at < NEW_SESSION_WINDOW_MS);
        sessionStarts.set(key, recent);
        if (recent.some((start) => start.sessId === sessId)) return true;
        if (recent.length >= MAX_NEW_SESSIONS_PER_ADDRESS) return false;
        recent.push({ at: now, sessId });
        // Addresses whose starts have all aged out are forgotten
        for (const [other, starts] of sessionStarts) {
            if (starts.length === 0 || now - starts[starts.length - 1].at >= NEW_SESSION_WINDOW_MS) {
                sessionStarts.delete(other);
            }
        }
        return true;
    }

    return function (socket) {
        if (electronState.getVerbose()) logger('[] Socket connected from %s', remote_ip());

        // Behind a proxy that is not trusted (by default, one outside loopback and private
        // networks), every client has the proxy's address: the session cap counts them all
        // as one. Said once, with what the headers show, to tell how many proxies to trust.
        const forwardedFor = socket.handshake.headers['x-forwarded-for'];
        if (forwardedFor && !trustProxy(socket.handshake.address, 0) && !warnedUntrustedProxy) {
            warnedUntrustedProxy = true;
            logger(
                '[] A connection came through a proxy (x-forwarded-for: %s, from %s), but the proxy at %s is not trusted, so every client counts as %s. If it is your proxy, set TRUST_PROXY or security.trustProxy to trust it; see docs/DEPLOY.md.',
                forwardedFor,
                socket.handshake.address,
                socket.handshake.address,
                socket.handshake.address,
            );
        }

        const events = allowance(EVENT_BURST, EVENT_RATE);
        const joins = allowance(JOIN_BURST, JOIN_RATE);
        let eventsDropped = 0;
        let refusals = 0;

        function remote_ip() {
            return socket.handshake.headers['x-forwarded-for'] || socket.handshake.address;
        }

        // The client's address, for counting what it does, read as Express reads req.ip.
        // A client writes what it likes into x-forwarded-for, and each proxy appends the
        // address it was reached from: only the entries security.trustProxy says are
        // trusted proxies' count. Without it, the connection's own address.
        function remote_address() {
            const request = { headers: socket.handshake.headers, socket: { remoteAddress: socket.handshake.address } };
            return proxyaddr(request, trustProxy);
        }

        // socket.io does not catch what a handler throws, and an uncaught error ends the
        // process: one bad event, or a database error such as a full disk, would end every
        // session.  Log it and keep serving.
        function on(eventName, handler) {
            socket.on(eventName, (...args) => {
                try {
                    handler(...args);
                } catch (err) {
                    logger(
                        '[%s] Error handling %s from %s: %s',
                        args[0]?.sessId || '',
                        eventName,
                        remote_ip(),
                        err?.stack || err,
                    );
                }
            });
        }

        function updateRidersFlags(sessId) {
            const flags = electronState.getSessionFlags(sessId);
            if (electronState.getVerbose()) logger('[%s] updateRidersFlags, flags=%o', sessId, flags);

            electronState.getRiderSockets(sessId).forEach((s) => {
                s.emit('updateFlags', flags);
            });
        }

        // A refused left or right update: log it (the first and every hundredth), store
        // and relay a stop in its place, and tell the driver why.
        function refuseChannel(channel, msg) {
            const last = electronState.getLastMessage(msg.sessId, channel)?.message ?? null;
            const stop = electronState.forRiders(refusalStop(last));
            electronState.storeLastMessage(msg.sessId, channel, stop);
            electronState.emitChannel(msg.sessId, channel, stop);
            socket.emit('channelRefused', { channel, reason: 'amMode' });
            if (refusals++ % 100 === 0) {
                // never String() a non-string: its toString may be anything, or not callable
                const value = typeof msg.amMode === 'string'
                    ? JSON.stringify(msg.amMode.slice(0, 40))
                    : typeof msg.amMode;
                logger(
                    '[%s] Refused %s from %s: unsupported amMode %s (%d refused)',
                    msg.sessId,
                    channel,
                    remote_ip(),
                    value,
                    refusals,
                );
            }
        }

        // A session's state, sent to `to`: the last left and right settings, unless
        // withChannels is false, then its flags and whether it has a driver. False when
        // the socket was cut off for a stored row's mode, so nothing follows for it.
        function sendLast(sessId, to, withChannels = true) {
            const lastLeft = withChannels ? electronState.getLastMessage(sessId, 'left') : null;
            const lastRight = withChannels ? electronState.getLastMessage(sessId, 'right') : null;

            // As they stand now: a ramp the driver started has moved on since
            const now = Date.now();
            if (lastLeft !== undefined && lastLeft !== null) {
                const rejected = electronState.emitChannel(
                    sessId,
                    'left',
                    channelMessageAfter(lastLeft.message, now - lastLeft.at),
                    [to],
                );
                if (rejected.includes(to)) return false;
            }

            if (lastRight !== undefined && lastRight !== null) {
                const rejected = electronState.emitChannel(
                    sessId,
                    'right',
                    channelMessageAfter(lastRight.message, now - lastRight.at),
                    [to],
                );
                if (rejected.includes(to)) return false;
            }

            if (electronState.getVerbose()) {
                logger('[%s] sending updateFlags: %o', sessId, electronState.getSessionFlags(sessId));
            }
            to.emit('updateFlags', electronState.getSessionFlags(sessId));

            if (!electronState.driverTokenExists(sessId)) {
                to.emit('driverLost');
            }
            return true;
        }

        // Every client event takes an object payload with a valid sessId.  Drop
        // anything else before it reaches a handler and throws: a sessId such as
        // 'constructor' names a property every object has, which the handlers would
        // read as a session.
        // Payloads are flat, so one nested deeply is dropped too: relaying it to riders
        // would overflow the stack in socket.io's encoder and take the server down.
        socket.use(([eventName, msg], next) => {
            if (
                !msg || typeof msg !== 'object' || typeof msg.sessId !== 'string' || !validSessId(msg.sessId) ||
                nestedTooDeep(msg)
            ) {
                if (electronState.getVerbose()) logger('[] Dropped malformed %s event from %s', eventName, remote_ip());
                return;
            }
            if (!(JOIN_EVENTS.has(eventName) ? joins : events).take()) {
                // logged on the first drop and every hundredth after, not on each
                if (eventsDropped++ % 100 === 0) {
                    logger(
                        '[%s] Dropped %s from %s: over %d events a second (%d dropped)',
                        msg.sessId,
                        eventName,
                        remote_ip(),
                        EVENT_RATE,
                        eventsDropped,
                    );
                }
                return;
            }
            next();
        });

        // Enable this to log every incoming websocket event for debugging...
        // socket.onAny((eventName, ...args) => {
        //     console.log('Received event:', eventName, 'with args:', args);
        // });

        // ====== registerRider ======
        // a rider trying to join a session driven by someone else
        // (or an automated session)
        on('registerRider', (msg) => {
            const sessId = msg.sessId;
            electronState.declareModes(socket, msg.amModes);
            if (!electronState.sessionActive(sessId)) {
                // this session doesn't exist, apparently
                socket.emit('riderRejected');
                logger('[%s] User REJECTED as rider from %s', sessId, remote_ip());
                return;
            }

            // store the socket for this new rider
            electronState.addRiderSocket(sessId, socket);
            logger(
                '[%s] User APPROVED as rider from %s (session riders: %d)',
                sessId,
                remote_ip(),
                electronState.getRiderSockets(sessId).length,
            );
        });

        // ====== requestLast ======
        // send the last status for the left & right channels so this new rider
        // is synchronized with the current status
        on('requestLast', (msg) => {
            if (
                !msg.sessId ||
                (!electronState.validateRider(msg.sessId, socket) &&
                    electronState.getDriverSocket(msg.sessId) !== socket)
            ) {
                return;
            }
            sendLast(msg.sessId, socket);
        });

        // ====== registerDriver ======
        // new driver, let's generate a new authentication token... unless someone
        // else is already driving this session!
        on('registerDriver', (msg) => {
            const sessId = msg.sessId;
            electronState.declareModes(socket, msg.amModes);
            logger('[%s] User request to drive', sessId);

            // Why, so the page can say: 'invalid', 'sessionLimit', or 'driven' by someone else
            if (sessId.match(/^AUTO/)) {
                socket.emit('driverRejected', { reason: 'invalid' });
                logger(
                    '[%s] User REJECTED as driver from %s.  Cannot manually drive an AUTO session.',
                    sessId,
                    remote_ip(),
                );
            } else if (!validSessId(sessId)) {
                socket.emit('driverRejected', { reason: 'invalid' });
                logger('[%s] Invalid sessId received.  REJECTED driver from %s.', sessId, remote_ip());
            } else if (electronState.validateDriverToken(sessId, msg.driverToken)) {
                electronState.setDriverSocket(msg.sessId, socket);
                socket.emit('amModes', { instance, supported: [...SERVER_PLAYS_AM_MODES] });
                socket.emit('driverToken', msg.driverToken);
                logger(
                    '[%s] User RECONNECTED as driver from %s (session riders: %d)',
                    sessId,
                    remote_ip(),
                    electronState.getRiderSockets(msg.sessId).length,
                );
                // A page resuming after a dropped connection keeps its own settings
                if (!sendLast(msg.sessId, socket, msg.resume !== true)) return;
                electronState.getRiderSockets(msg.sessId).forEach((s) => {
                    s.emit('driverReturned');
                });
            } else if (
                !electronState.driverTokenExists(sessId) && !electronState.sessionActive(sessId) &&
                !mayStartSession(remote_address(), sessId)
            ) {
                socket.emit('driverRejected', { reason: 'sessionLimit' });
                logger(
                    '[%s] User REJECTED as driver from %s.  Already started %d sessions this hour.',
                    sessId,
                    remote_ip(),
                    MAX_NEW_SESSIONS_PER_ADDRESS,
                );
            } else if (!electronState.driverTokenExists(sessId)) {
                const token = generateToken();
                electronState.addDriverToken(sessId, token, socket);
                socket.emit('amModes', { instance, supported: [...SERVER_PLAYS_AM_MODES] });
                socket.emit('driverToken', token);
                if (!sendLast(msg.sessId, socket, msg.resume !== true)) return;
                logger(
                    '[%s] User APPROVED as driver from %s (session riders: %d)',
                    sessId,
                    remote_ip(),
                    electronState.getRiderSockets(msg.sessId).length,
                );
                electronState.getRiderSockets(msg.sessId).forEach((s) => {
                    s.emit('driverGained');
                });
                socket.emit('updateFlags', electronState.getSessionFlags(msg.sessId));
            } else {
                socket.emit('driverRejected', { reason: 'driven' });
                logger('[%s] User REJECTED as driver from %s', sessId, remote_ip());
            }
        });

        // ====== getSessionMessages ======
        on('getSessionMessages', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }
            const sessId = msg.sessId;
            if (electronState.getVerbose()) logger('[%s] getSessionMessages', sessId);
            socket.emit('sessionMessages', electronState.getSessionMessages(sessId));
        });

        // ====== clearSessionMessages ======
        on('clearSessionMessages', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }
            if (electronState.getVerbose()) logger('[%s] clearLastMessages', msg.sessId);
            // The channels as they stand are kept, as when a script ends: riders who join
            // or reconnect are sent them
            electronState.clearLastMessages(msg.sessId, { keepChannels: true });
            socket.emit('sessionMessagesCleared', { status: 'ok' });
        });

        // ====== setPublicSession ======
        on('setPublicSession', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }
            if (electronState.getVerbose()) logger('[%s] publicSession=%o', msg.sessId, msg.publicSession);
            electronState.setSessionFlag(msg.sessId, 'publicSession', msg.publicSession ? true : false);
        });

        // ====== setBlindfoldRiders ======
        on('setBlindfoldRiders', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }
            if (electronState.getVerbose()) logger('[%s] blindfoldRiders=%o', msg.sessId, msg.blindfoldRiders);
            electronState.setSessionFlag(msg.sessId, 'blindfoldRiders', msg.blindfoldRiders ? true : false);

            updateRidersFlags(msg.sessId);
        });

        // ====== setPromode ======
        on('setPromode', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }
            if (electronState.getVerbose()) logger('[%s] setPromode=%o', msg.sessId, msg.proMode);
            electronState.setSessionFlag(msg.sessId, 'proMode', msg.proMode ? true : false);
            updateRidersFlags(msg.sessId);
        });

        // ====== setSettings ======
        on('setSettings', (msg) => {
            if (
                !msg || typeof msg.sessId !== 'string' ||
                !electronState.validateDriverToken(msg.sessId, msg.driverToken)
            ) {
                return;
            }
            const currentFlags = electronState.getSessionFlags(msg.sessId);

            let name = msg.driverName;
            if (!name || typeof name !== 'string') {
                name = '';
            }
            else {
                name = name.replace(/[^A-Za-z0-9' !@.^&-]/g, '').slice(0, 100);
            }

            if (name === '') {
                name = 'Anonymous';
            }

            if (electronState.getVerbose() && currentFlags['driverName'] !== name) {
                logger('[%s] setSettings driverName, raw=%o, processed=%o', msg.sessId, msg.driverName, name);
            }
            electronState.setSessionFlag(msg.sessId, 'driverName', name);

            // camUrl and driverComments are left unchanged when missing or not a string
            if (typeof msg.camUrl === 'string') {
                let url = msg.camUrl.slice(0, 100);

                // I want to try to protect riders from bad urls as much as I can but not break
                // it either.  At least we can make sure it's an http/https url...
                const camUrlList = electronState.getCamUrlList();
                if (!camUrlList || camUrlList.length === 0) {
                    if (!url || !url.match(/^https?:\/\//i)) {
                        url = '';
                    }
                } else {
                    if (!camUrlList.some((item) => item.name === url)) {
                        url = '';
                    }
                }

                if (electronState.getVerbose() && currentFlags['camUrl'] !== url) {
                    logger('[%s] setSettings camUrl, raw=%o, processed=%o', msg.sessId, msg.camUrl, url);
                }
                electronState.setSessionFlag(msg.sessId, 'camUrl', url);
            }

            if (typeof msg.driverComments === 'string') {
                const comments = msg.driverComments.slice(0, 100);
                if (electronState.getVerbose() && currentFlags['driverComments'] !== comments) {
                    logger(
                        '[%s] setSettings driverComments, raw=%o, processed=%o',
                        msg.sessId,
                        msg.driverComments,
                        comments,
                    );
                }
                electronState.setSessionFlag(msg.sessId, 'driverComments', comments);
            }

            updateRidersFlags(msg.sessId);
            socket.emit('updateFlags', electronState.getSessionFlags(msg.sessId));
        });

        // ====== setFilePlaying ======
        on('setFilePlaying', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            let fileinfo = msg.filePlaying;
            if (!fileinfo || typeof fileinfo !== 'string') {
                fileinfo = '';
            }
            else {
                fileinfo = fileinfo.replace(/[^A-Za-z0-9' !@.^&-]/g, '');
            }

            let filedriver = msg.fileDriver;
            if (!filedriver || typeof filedriver !== 'string') {
                filedriver = '';
            }
            else {
                filedriver = filedriver.replace(/[^A-Za-z0-9' !@.^&-]/g, '');
            }

            if (electronState.getVerbose()) {
                logger(
                    '[%s] setFilePlaying, raw_fileinfo=%o, processed_fileinfo=%o, raw_filedriver=%o, processed_filedriver=%o',
                    msg.sessId,
                    msg.filePlaying,
                    fileinfo,
                    msg.fileDriver,
                    filedriver,
                );
            }

            electronState.setSessionFlag(msg.sessId, 'filePlaying', fileinfo);
            electronState.setSessionFlag(msg.sessId, 'fileDriver', filedriver);
            updateRidersFlags(msg.sessId);
            socket.emit('updateFlags', electronState.getSessionFlags(msg.sessId));

            // A script that ended or was cancelled. Its last channel updates are kept: the
            // driver has just faded the channels out, and a rider who reconnects now has
            // to be sent that, not nothing, or it plays on at the script's last step.
            if (fileinfo === '') {
                if (electronState.getVerbose()) logger('[%s] clearLastMessages on setFilePlaying to blank', msg.sessId);
                electronState.clearLastMessages(msg.sessId, { keepChannels: true });
            }
        });

        // ====== left ======
        // left channel updates... send them over to all riders
        on('left', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const clean = cleanChannelMessage(msg);
            if (clean === null) {
                refuseChannel('left', msg);
                return;
            }
            const update = electronState.forRiders(clean);
            if (electronState.getVerbose()) logger('[%s] left, %o', msg.sessId, JSON.stringify(update));

            // store the current status of the left channel for the future
            electronState.storeLastMessage(msg.sessId, 'left', update);
            // send real time updates to all riders
            electronState.emitChannel(msg.sessId, 'left', update);
        });

        // ====== right ======
        // right channel updates... send them over to all riders
        on('right', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const clean = cleanChannelMessage(msg);
            if (clean === null) {
                refuseChannel('right', msg);
                return;
            }
            const update = electronState.forRiders(clean);
            if (electronState.getVerbose()) logger('[%s] right, %o', msg.sessId, JSON.stringify(update));

            // store the current status of the right channel for the future
            electronState.storeLastMessage(msg.sessId, 'right', update);
            // send real time updates to all riders
            electronState.emitChannel(msg.sessId, 'right', update);
        });

        // ====== pain-left ======
        // left pain tool updates... send them over to all riders
        on('pain-left', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const pain = cleanPainMessage(msg);
            if (electronState.getVerbose()) logger('[%s] pain-left, %o', msg.sessId, JSON.stringify(pain));
            if (!pain) return;
            electronState.storeLastMessage(msg.sessId, 'pain-left', pain);
            electronState.getRiderSockets(msg.sessId).forEach((s) => {
                s.emit('pain-left', pain);
            });
        });

        // ====== pain-right ======
        // right pain tool updates... send them over to all riders
        on('pain-right', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const pain = cleanPainMessage(msg);
            if (electronState.getVerbose()) logger('[%s] pain-right, %o', msg.sessId, JSON.stringify(pain));
            if (!pain) return;
            electronState.storeLastMessage(msg.sessId, 'pain-right', pain);
            electronState.getRiderSockets(msg.sessId).forEach((s) => {
                s.emit('pain-right', pain);
            });
        });

        // ====== triggerBottle ======
        on('triggerBottle', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const secs = cleanBottleSeconds(msg.bottleDuration);

            if (electronState.getVerbose()) {
                logger(
                    '[%s] triggerBottle, raw_duration=%o, processed_duration=%o',
                    msg.sessId,
                    msg.bottleDuration,
                    secs,
                );
            }
            electronState.storeLastMessage(msg.sessId, 'bottle', { bottleDuration: secs });
            electronState.getRiderSockets(msg.sessId).forEach((s) => {
                s.emit('bottle', { bottleDuration: secs });
            });
        });

        // ====== getRiderCount ======
        // returns how many riders are currently connected to this session
        // and how many are there in each possible traffic light status
        // (green, yellow, red)
        on('getRiderCount', (msg) => {
            if (!msg.sessId || !electronState.validateDriverToken(msg.sessId, msg.driverToken)) {
                return;
            }

            const riderData = electronState.getRiderData(msg.sessId);
            if (electronState.config.features?.emojiResponses) {
                riderData.emojis = electronState.getRiderEmojis(msg.sessId);
            }
            socket.emit('riderCount', riderData);
        });

        // ====== trafficLight ======
        // handles the red / yellow / green traffic light system that riders
        // use to inform drivers about how they are doing
        on('trafficLight', (msg) => {
            if (!msg.sessId || !electronState.validateRider(msg.sessId, socket)) {
                return;
            }

            electronState.setRiderTrafficLight(msg.sessId, socket, msg.color);
            const riderData = electronState.getRiderData(msg.sessId);
            if (electronState.config.features?.emojiResponses) {
                riderData.emojis = electronState.getRiderEmojis(msg.sessId);
            }
            const driverSocket = electronState.getDriverSocket(msg.sessId);
            if (driverSocket) {
                driverSocket.emit('riderCount', riderData);
            }
        });

        // ====== emojiResponse ======
        // handles emoji reactions from riders displayed on the driver's screen
        on('emojiResponse', (msg) => {
            if (!msg.sessId || !electronState.validateRider(msg.sessId, socket)) {
                return;
            }

            electronState.setRiderEmoji(msg.sessId, socket, msg.emoji || null);
            const riderData = electronState.getRiderData(msg.sessId);
            if (electronState.config.features?.emojiResponses) {
                riderData.emojis = electronState.getRiderEmojis(msg.sessId);
                if (electronState.getVerbose()) logger('[%s] Emojis: %s', msg.sessId, riderData.emojis?.join(''));
            }
            const driverSocket = electronState.getDriverSocket(msg.sessId);
            if (driverSocket) {
                driverSocket.emit('riderCount', riderData);
            }
        });

        // ====== disconnect ======
        on('disconnect', () => {
            if (electronState.getVerbose()) logger('[] Socket disconnected from %s', remote_ip());
            electronState.onDisconnect(socket);
        });
    };
};


// Whether an event payload nests objects or arrays deeper than any client sends.
// Walked without recursion, so the check itself cannot overflow the stack.
const MAX_PAYLOAD_DEPTH = 4;

function nestedTooDeep(payload) {
    const pending = [[payload, 1]];
    while (pending.length > 0) {
        const [value, depth] = pending.pop();
        if (depth > MAX_PAYLOAD_DEPTH) return true;
        for (const key in value) {
            const child = value[key];
            if (child !== null && typeof child === 'object') pending.push([child, depth + 1]);
        }
    }
    return false;
}
