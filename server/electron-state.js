// places to store the current state of the application
// Now using SQLite for persistence so driver can reconnect and resume
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const AutomatedDriver = require('./automated-driver.js');
const PlaylistDriver = require('./playlist-driver.js');
const { appPath, logger, validSessId } = require('./utils.js');
const { usesProMode } = require('../shared/pro-mode.js');
const { knownModes, modeOf, toNumber } = require('../shared/am-modes.js');

const KNOWN_AM_MODES = new Set(knownModes());

const channels = ['left', 'right', 'pain-left', 'pain-right', 'bottle'];

// How long a driver who disconnects keeps the session, to reload the page or ride out a
// network drop, before riders are told the driver is gone and anyone can take over.
const DRIVER_GRACE_MS = 5000;

// The same, for the sessions found in the database at startup: their drivers and riders
// reconnect on their own after a restart, which can take a while if it was a slow deploy.
const STARTUP_GRACE_MS = 60000;

class ElectronState {
    constructor(config = {}) {
        this.config = config;

        // Initialize SQLite database
        const dbPath = appPath(config.dbPath || './electron-state.sqlite3');
        this.db = new Database(dbPath); // , { verbose: logger });
        this.db.pragma('journal_mode = WAL'); // Better concurrent access
        // In WAL mode, NORMAL waits for the disk at checkpoints rather than at every
        // commit. A power cut can lose the last commits, never corrupt the database: here,
        // at most a session's last few seconds of messages.
        this.db.pragma('synchronous = NORMAL');
        // Each statement is prepared once, on first use
        this.statements = new Map();

        // Create tables if they don't exist
        this.initDatabase();

        this.expireSavedSessions();
        this.savedSessionsTimer = setInterval(() => this.expireSavedSessions(), 3600000);
        this.savedSessionsTimer.unref();

        // In-memory caches for performance (sockets can't be serialized).
        // Keyed by ids a client chooses, so they have no prototype: a key such as
        // 'constructor' must find nothing rather than a built-in function.
        this.driverSockets = Object.create(null); // stores sockets for people driving sessions
        this.riders = Object.create(null); // stores all sockets for people riding each session
        this.automatedDrivers = Object.create(null); // stores automated drivers by their session ids
        this.trafficLights = Object.create(null); // dictionary binding sockets to red / yellow / green traffic lights
        this.emojiResponses = Object.create(null); // dictionary binding sockets to emoji responses
        this.driverGrace = Object.create(null); // timers of sessions whose driver may still reconnect
        this.declaredModesBySocket = new WeakMap(); // the AM modes each socket's page declared it plays

        logger('[] startup');
        if (this.config.verbose) logger('[] verbose logging enabled');
        if (this.config.memoryMonitor) logger('[] memoryMonitor logging enabled');

        this.awaitReturningDrivers();
        this.logActiveSessionCount();
    }

    // Sessions in the database are from before a restart, and none of their sockets is
    // connected any more. Each gets the grace of a dropped driver: one whose driver
    // returns carries on, the rest are opened to a new driver or, with no riders, ended.
    // Without this a session left by a crash stayed listed, and kept its driver's token,
    // until something else happened to sweep it.
    // An automated session ends at once: its driver ran in the process that stopped, and
    // no one may take it over, so its riders would play its last settings for good.
    awaitReturningDrivers() {
        for (const { sess_id } of this.statement('SELECT sess_id FROM sessions').all()) {
            if (sess_id.startsWith('AUTO')) {
                logger('[%s] Automated session from before the restart, ending it', sess_id);
                this.endSession(sess_id);
            } else {
                this.startDriverGrace(sess_id, STARTUP_GRACE_MS);
            }
        }
    }

    initDatabase() {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                sess_id TEXT PRIMARY KEY,
                driver_token TEXT,
                session_start_time INTEGER DEFAULT 0,
                created_at INTEGER DEFAULT (strftime('%s','now') * 1000),
                updated_at INTEGER DEFAULT (strftime('%s','now') * 1000)
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_flags (
                sess_id TEXT,
                flag_name TEXT,
                flag_value TEXT,
                PRIMARY KEY (sess_id, flag_name),
                FOREIGN KEY (sess_id) REFERENCES sessions(sess_id) ON DELETE CASCADE
            )
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                sess_id TEXT,
                channel TEXT,
                stamp INTEGER,
                message TEXT,
                created_at INTEGER DEFAULT (strftime('%s','now') * 1000),
                FOREIGN KEY (sess_id) REFERENCES sessions(sess_id) ON DELETE CASCADE
            )
        `);

        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_session_channel 
            ON messages(sess_id, channel)
        `);

        this.db.exec(`
            CREATE TABLE IF NOT EXISTS message_stamps (
                sess_id TEXT,
                channel TEXT,
                stamp INTEGER,
                PRIMARY KEY (sess_id, channel),
                FOREIGN KEY (sess_id) REFERENCES sessions(sess_id) ON DELETE CASCADE
            )
        `);

        logger('[] Database initialized');
    }

    getCamUrlList() {
        return this.config.camUrlList;
    }

    getVerbose() {
        return this.config.verbose;
    }

    initSessionData(sessId) {
        // Check if session exists
        const existing = this.statement('SELECT sess_id FROM sessions WHERE sess_id = ?').get(sessId);

        if (!existing) {
            // Create new session
            this.statement('INSERT INTO sessions (sess_id, session_start_time) VALUES (?, 0)').run(sessId);
            this.updateMessageStamps(sessId);
        }

        // Set default flags for new driver
        this.setSessionFlag(sessId, 'driverName', 'Anonymous');

        // Only new sessions get the default camUrl; a new driver keeps the existing one
        if (!existing && this.config.camUrlList && this.config.camUrlList.length > 0) {
            const defaultItem = this.config.camUrlList.filter((item) => item.default)[0];
            if (defaultItem !== undefined) {
                this.setSessionFlag(sessId, 'camUrl', defaultItem.name);
            }
        }

        // Remove certain flags
        this.statement('DELETE FROM session_flags WHERE sess_id = ? AND flag_name IN (?, ?)').run(
            sessId,
            'filePlaying',
            'fileDriver',
        );

        // Only update if we have a real driver, not automated
        if (this.driverSockets[sessId]) {
            const sessionflags = this.getSessionFlags(sessId);
            this.driverSockets[sessId].emit('updateFlags', sessionflags);
            if (this.riders[sessId]) {
                this.riders[sessId].forEach((s) => {
                    s.emit('updateFlags', sessionflags);
                });
            }
        }

        this.logActiveSessionCount();
        if (this.config.memoryMonitor) logger('[%s] memoryMonitor: initSessionData %o', sessId, process.memoryUsage());
    }

    cleanupSessionData(sessId) {
        if (!sessId) return;
        if (!validSessId(sessId)) {
            logger('[%s] Invalid session id in cleanupSessionData, refusing to cleanup.', sessId);
            return;
        }

        this.endSession(sessId);
        this.sweepStaleSessions();

        this.logActiveSessionCount();
        if (this.config.memoryMonitor) {
            logger('[%s] memoryMonitor: cleanupSessionData %o', sessId, process.memoryUsage());
        }
    }

    // A session nobody is in: no driver, none who may still reconnect, no automated
    // driver and no riders.
    isStale(sessId) {
        return !this.driverSockets[sessId] && !this.driverGrace[sessId] && !this.automatedDrivers[sessId] &&
            !this.riders[sessId]?.length;
    }

    // Ends every stale session: those left behind when, say, their riders' sockets
    // went away without the last one ending the session.
    sweepStaleSessions() {
        logger('[] Stale session cleanup...');
        const stale = this.statement('SELECT sess_id from sessions').all()
            .map((session) => session.sess_id)
            .filter((sessId) => this.isStale(sessId));
        for (const sessId of stale) {
            this.endSession(sessId);
        }
    }

    endSession(sessId) {
        // Save session script file if enabled. Not an automated session's: one left from
        // before a restart has no driver in automatedDrivers to say so, but its ID does.
        // A session with nothing since its steps were last cleared, as when a script ended,
        // holds only the channels as they stood, kept at stamp 0 for riders who join: no
        // recording. It saved those as a script of two steps.
        const recorded = this.statement('SELECT 1 FROM messages WHERE sess_id = ? AND stamp > 0 LIMIT 1').get(sessId);
        if (this.config.savedSessionsPath && !this.automatedDrivers[sessId] && !sessId.startsWith('AUTO') && recorded) {
            try {
                const sessionMessages = this.getSessionMessages(sessId);
                if (sessionMessages !== 'No messages stored') {
                    const savedSessionsDir = appPath(this.config.savedSessionsPath);
                    if (!fs.existsSync(savedSessionsDir)) {
                        fs.mkdirSync(savedSessionsDir, { recursive: true });
                    }
                    let filePath;
                    let i = 0;
                    do {
                        filePath = path.join(savedSessionsDir, `${sessId}${i > 0 ? ` (${i})` : ''}.json`);
                        i++;
                    } while (fs.existsSync(filePath));
                    fs.writeFileSync(filePath, sessionMessages, 'utf8');
                    logger('[%s] Session saved to %s', sessId, filePath);
                }
            } catch (err) {
                logger('[%s] Error saving session to file: %s', sessId, err.message);
            }
        }

        // Delete from database (cascades to related tables)
        this.statement('DELETE FROM sessions WHERE sess_id = ?').run(sessId);

        // Clean up in-memory data
        delete this.automatedDrivers[sessId];
        delete this.driverSockets[sessId];
        if (this.riders[sessId]) {
            for (const socket of this.riders[sessId]) {
                delete this.trafficLights[socket.id];
                delete this.emojiResponses[socket.id];
            }
        }
        delete this.riders[sessId];
        clearTimeout(this.driverGrace[sessId]);
        delete this.driverGrace[sessId];

        logger('[%s] End session', sessId);
    }

    logActiveSessionCount() {
        const total_riders = Object.values(this.riders).map((i) => i.length).reduce((i, n) => i + n, 0);
        logger(
            '[] Active sessions: %d, total riders: %d',
            this.statement('SELECT COUNT(*) as count FROM sessions').get().count,
            total_riders,
        );
    }

    setSessionFlag(sessId, flagname, flagval) {
        this.statement(`
            INSERT OR REPLACE INTO session_flags (sess_id, flag_name, flag_value) 
            VALUES (?, ?, ?)
        `).run(sessId, flagname, JSON.stringify(flagval));
    }

    getSessionFlags(sessId) {
        const flags = this.statement(`
            SELECT flag_name, flag_value 
            FROM session_flags 
            WHERE sess_id = ?
        `).all(sessId);

        const result = {};
        for (const flag of flags) {
            try {
                result[flag.flag_name] = JSON.parse(flag.flag_value);
            } catch (_e) {
                result[flag.flag_name] = flag.flag_value;
            }
        }
        return result;
    }

    getPublicSessions() {
        const publicSessions = this.statement(`
            SELECT s.sess_id, sf.flag_value as driver_name
            FROM sessions s
            LEFT JOIN session_flags sf ON s.sess_id = sf.sess_id AND sf.flag_name = 'driverName'
            WHERE EXISTS (
                SELECT 1 FROM session_flags 
                WHERE sess_id = s.sess_id 
                AND flag_name = 'publicSession' 
                AND flag_value = 'true'
            )
        `).all();

        return publicSessions.map(session => {
            const sessId = session.sess_id;
            const ridercount = this.riders[sessId]?.length || 0;
            let name;
            try {
                name = session.driver_name ? JSON.parse(session.driver_name) : sessId;
            } catch (_e) {
                name = session.driver_name || sessId;
            }
            return { sessId, name, riders: ridercount };
        });
    }

    setDriverSocket(sessId, socket) {
        this.driverSockets[sessId] = socket;
        clearTimeout(this.driverGrace[sessId]);
        delete this.driverGrace[sessId];
    }

    addDriverToken(sessId, token, socket) {
        this.setDriverSocket(sessId, socket);
        this.initSessionData(sessId);

        // Update the token after initSessionData so we don't pre-create the
        // session row and prevent initSessionData from detecting a new session.
        this.statement(`
            UPDATE sessions SET driver_token = ?, updated_at = ? WHERE sess_id = ?
        `).run(token, Date.now(), sessId);
    }

    sessionActive(sessId) {
        const existing = this.statement('SELECT sess_id FROM sessions WHERE sess_id = ?').get(sessId);
        return existing ? true : false;
    }

    driverTokenExists(sessId) {
        if (sessId in this.automatedDrivers) return true;

        const result = this.statement('SELECT driver_token FROM sessions WHERE sess_id = ?').get(sessId);
        return result !== undefined && result.driver_token;
    }

    validateDriverToken(sessId, driverToken) {
        const result = this.statement('SELECT sess_id, driver_token FROM sessions WHERE sess_id = ?').get(sessId);
        if (!result) return false;
        // A session without a driver has a NULL token, which must never match
        return !!result.driver_token && result.driver_token === driverToken;
    }

    addRiderSocket(sessId, socket) {
        // A socket that registers again is already riding: adding it twice would send it
        // every message twice, and only one copy would be removed when it disconnects
        if (this.riders[sessId]?.includes(socket)) return;

        if (this.riders[sessId]) {
            this.riders[sessId].push(socket);
        } else {
            this.riders[sessId] = [socket];
        }
        if (this.config.memoryMonitor) logger('[%s] memoryMonitor: addRiderSocket %o', sessId, process.memoryUsage());
    }

    validateRider(sessId, socket) {
        if (this.riders[sessId]) {
            return this.riders[sessId].includes(socket);
        }
        return false;
    }

    getRiderSockets(sessId) {
        if (!(sessId in this.riders)) {
            return [];
        }
        return this.riders[sessId];
    }

    getDriverSocket(sessId) {
        return this.driverSockets[sessId];
    }

    // The modes a page says it can play: at most eight known ids, and always Fixed.
    // Anything else, or no declaration at all, is Fixed only.
    declareModes(socket, declaration) {
        let modes = new Set(['fixed']);
        if (Array.isArray(declaration) && declaration.length <= 8) {
            let allKnown = true;
            for (let i = 0; i < declaration.length; i++) {
                if (!KNOWN_AM_MODES.has(declaration[i])) {
                    allKnown = false;
                    break;
                }
            }
            if (allKnown) modes = new Set([...declaration, 'fixed']);
        }
        this.declaredModesBySocket.set(socket, modes);
    }

    declaredModes(socket) {
        return this.declaredModesBySocket.get(socket) ?? new Set(['fixed']);
    }

    // Sends a channel update to the sockets, cutting off any page that cannot play its
    // mode after the loop: one page's disconnect cannot make the next miss the update.
    emitChannel(sessId, channel, message, sockets = this.getRiderSockets(sessId)) {
        const mode = modeOf(message?.amMode);
        const outdated = [];
        for (const socket of [...sockets]) {
            if (!this.declaredModes(socket).has(mode)) {
                const isDriver = this.getDriverSocket(sessId) === socket;
                socket.emit(isDriver ? 'driverRejected' : 'riderRejected', { reason: 'outdated' });
                outdated.push(socket);
                continue;
            }
            socket.emit(channel, message);
        }
        for (const socket of outdated) socket.disconnect(true);
        return outdated;
    }

    // One transaction: one commit, rather than one for each of its writes
    storeLastMessage(sessId, channel, message) {
        this.db.transaction(() => this.storeLastMessageNow(sessId, channel, message))();
    }

    storeLastMessageNow(sessId, channel, message) {
        // Ensure session exists
        const session = this.statement('SELECT session_start_time FROM sessions WHERE sess_id = ?').get(sessId);
        if (!session) return;

        const now = Date.now();

        // Update session start time if needed
        if (session.session_start_time === 0) {
            this.statement('UPDATE sessions SET session_start_time = ? WHERE sess_id = ?').run(now, sessId);
        }

        const stamp_offset = this.getMessageOffset(sessId, channel);

        this.updateMessageStamps(sessId, channel);

        const m = this.forRiders(message);

        // Store message
        // created_at to the millisecond: the column's default is whole seconds
        this.statement(`
            INSERT INTO messages (sess_id, channel, stamp, message, created_at) 
            VALUES (?, ?, ?, ?, ?)
        `).run(sessId, channel, stamp_offset, JSON.stringify(m), now);

        if (this.config.memoryMonitor) logger('[%s] memoryMonitor: storeLastMessage %o', sessId, process.memoryUsage());
    }

    // Deletes the session's stored messages, which start over from now. With keepChannels
    // the last left and right updates are kept, as the first of the new ones: they are
    // what riders who join or reconnect are sent.
    clearLastMessages(sessId, options = {}) {
        this.db.transaction(() => this.clearLastMessagesNow(sessId, options))();
    }

    clearLastMessagesNow(sessId, { keepChannels = false } = {}) {
        const now = Date.now();
        const kept = keepChannels
            ? ['left', 'right'].map((channel) =>
                this.statement(`
                SELECT channel, message, created_at FROM messages
                WHERE sess_id = ? AND channel = ? ORDER BY id DESC LIMIT 1
            `).get(sessId, channel)
            ).filter(Boolean)
            : [];

        // Delete all messages for this session
        this.statement('DELETE FROM messages WHERE sess_id = ?').run(sessId);
        const insert = this.statement(
            'INSERT INTO messages (sess_id, channel, stamp, message, created_at) VALUES (?, ?, 0, ?, ?)',
        );
        for (const row of kept) {
            insert.run(sessId, row.channel, row.message, row.created_at);
        }

        // Reset session start time
        this.statement('UPDATE sessions SET session_start_time = ? WHERE sess_id = ?').run(now, sessId);

        this.updateMessageStamps(sessId);

        if (this.config.memoryMonitor) {
            logger('[%s] memoryMonitor: clearLastMessages %o', sessId, process.memoryUsage());
        }
    }

    updateMessageStamps(sessId, channel = null) {
        const now = Date.now();
        const updateStamp = this.statement(
            'INSERT OR REPLACE INTO message_stamps (sess_id, channel, stamp) VALUES (?, ?, ?)',
        );

        if (channel !== null) {
            updateStamp.run(sessId, channel, now);
        } else {
            for (const ch of channels) {
                updateStamp.run(sessId, ch, now);
            }
        }
    }

    getMessageOffset(sessId, channel) {
        const now = Date.now();
        const stampRow = this.statement('SELECT stamp FROM message_stamps WHERE sess_id = ? AND channel = ?').get(
            sessId,
            channel,
        );
        const previousStamp = stampRow?.stamp || now;
        return now - previousStamp;
    }

    setRiderTrafficLight(sessId, socket, color) {
        const sockets = this.getRiderSockets(sessId);
        const invalidColor = ['R', 'Y', 'G', 'N'].indexOf(color) === -1;
        if (sockets.indexOf(socket) === -1 || invalidColor) {
            return;
        }
        this.trafficLights[socket.id] = color;
    }

    getRiderTrafficLight(socket) {
        // valid values: R (red), Y (yellow), G (green), N (none)
        if (socket.id in this.trafficLights) {
            return this.trafficLights[socket.id];
        }
        return 'N';
    }

    setRiderEmoji(sessId, socket, emoji) {
        const sockets = this.getRiderSockets(sessId);
        if (sockets.indexOf(socket) === -1) return;
        if (emoji && this.isValidEmoji(emoji)) {
            this.emojiResponses[socket.id] = emoji;
        } else {
            delete this.emojiResponses[socket.id];
        }
    }

    isValidEmoji(str) {
        if (typeof str !== 'string' || str.length > 20) return false;
        const emojiRegex = /^[\p{Emoji_Presentation}\p{Emoji}\uFE0F\u200D]+$/u;
        return emojiRegex.test(str);
    }

    getRiderEmojis(sessId) {
        const riderSockets = this.getRiderSockets(sessId);
        const emojis = [];
        riderSockets.forEach((socket) => {
            if (this.emojiResponses[socket.id]) {
                emojis.push(this.emojiResponses[socket.id]);
            }
        });
        return emojis;
    }

    getLastMessage(sessId, channel) {
        const result = this.statement(`
            SELECT stamp, message, created_at 
            FROM messages 
            WHERE sess_id = ? AND channel = ? 
            ORDER BY id DESC 
            LIMIT 1
        `).get(sessId, channel);

        if (!result) return null;

        return {
            stamp: result.stamp,
            message: JSON.parse(result.message),
            at: result.created_at,
        };
    }

    getSessionMessages(sessId) {
        const sessionFlags = this.getSessionFlags(sessId);

        // Get all messages for this session grouped by channel
        const messages = this.statement(`
            SELECT channel, stamp, message
            FROM messages
            WHERE sess_id = ?
            ORDER BY id ASC
        `).all(sessId);

        if (messages.length === 0) {
            return 'No messages stored';
        }

        const parsed = messages.map(m => ({
            channel: m.channel,
            stamp: m.stamp,
            message: JSON.parse(m.message),
        }));

        // Detect if promode was used in any message
        const promodeKeys = this.config?.promodeKeys || ['amType2', 'amDepth2', 'amFreq2', 'tOn', 'tOff', 'tAtt'];
        let usesPromode = false;
        for (const { message } of parsed) {
            if (usesProMode(message)) {
                usesPromode = true;
                break;
            }
        }

        // A session that played another mode needs absolute stamps and per-step modes;
        // stops do not count as playing a mode.
        // A row whose stored amMode is unknown is judged, and written, as Fixed.
        const effectiveMode = (message) => modeOf(message.amMode) ?? 'fixed';
        const hasMode = (channel) => channel === 'left' || channel === 'right';
        const instanceMode = modeOf(this.config?.amMode) ?? 'fixed';
        const usesOtherMode = parsed.some(({ channel, message }) =>
            hasMode(channel) && message.active === true && effectiveMode(message) !== 'fixed'
        );
        // A negative FM depth is a version 3 feature too: version 1 readers play it as 0
        const usesNegativeFm = parsed.some(({ channel, message }) =>
            hasMode(channel) && message.active === true && toNumber(message.fmDepth) < 0
        );
        const version3 = usesOtherMode || usesNegativeFm;

        const meta = {
            driverName: sessionFlags['driverName'],
            driverComments: sessionFlags['driverComments'],
            version: version3 ? 3 : 1,
            ...(version3 ? { amMode: instanceMode } : {}),
            fileType: 'e l e c t r o n script',
        };
        const data_to_return = { meta };

        // Group messages by channel
        for (const channel of channels) {
            let sum = 0;
            const channelMessages = parsed
                .filter((entry) => entry.channel === channel)
                .map(({ stamp, message: msg }) => {
                    delete msg.sessId;
                    delete msg.driverToken;
                    // Filter promode keys if not used
                    if (!usesPromode) {
                        promodeKeys.forEach(key => delete msg[key]);
                    }
                    if (version3) {
                        // A negative delta (a backward clock step) counts as 0, as the reader
                        // floors one in a version 1 file, so the absolute stamps never decrease.
                        sum += stamp > 0 ? stamp : 0;
                        if (hasMode(channel)) {
                            const storedMode = effectiveMode(msg);
                            if (storedMode === instanceMode) delete msg.amMode;
                            else msg.amMode = storedMode;
                        }
                        return { stamp: sum, message: msg };
                    }
                    if (msg.amMode === 'fixed') delete msg.amMode;
                    return { stamp, message: msg };
                });

            if (channelMessages.length > 0) {
                data_to_return[channel] = channelMessages;
            }
        }

        return JSON.stringify(data_to_return);
    }

    getRiderData(sessId) {
        const riderSockets = this.getRiderSockets(sessId);
        const riderData = { 'G': 0, 'Y': 0, 'R': 0, 'N': 0, 'total': 0 };

        riderSockets.forEach((s) => {
            const color = this.getRiderTrafficLight(s);
            riderData[color]++;
            riderData.total++;
        });
        return riderData;
    }

    onDisconnect(socket) {
        const remote_ip = socket.handshake.headers['x-forwarded-for'] || socket.handshake.address;

        for (const sessId in this.riders) {
            const index = this.riders[sessId].indexOf(socket);
            if (index > -1) {
                this.riders[sessId].splice(index, 1);
                delete this.trafficLights[socket.id];
                delete this.emojiResponses[socket.id];

                const ridersLeft = this.riders[sessId].length;
                logger('[%s] Rider left from %s (session riders: %d)', sessId, remote_ip, ridersLeft);

                // A driver who may still reconnect keeps the session: their timeout ends it
                if (ridersLeft === 0 && this.isStale(sessId)) {
                    logger('[%s] Last rider left, no driver present, ending session', sessId);
                    this.cleanupSessionData(sessId);
                }

                if (this.config.memoryMonitor) {
                    logger('[%s] memoryMonitor: onDisconnect-rider-left %o', sessId, process.memoryUsage());
                }
            }
        }

        // A socket can ride one session and drive another, so this runs for riders too
        for (const sessId in this.driverSockets) {
            if (this.driverSockets[sessId] === socket) {
                logger(
                    '[%s] Driver disconnected from %s (session riders: %d)',
                    sessId,
                    remote_ip,
                    this.riders[sessId]?.length || 0,
                );

                delete this.driverSockets[sessId];

                // Give the driver time to reconnect before opening it up
                this.startDriverGrace(sessId, DRIVER_GRACE_MS);
            }
        }
    }

    // Holds the session for a driver who has gone, for ms: if they have not come back by
    // then, riders are told and anyone may take over; with no riders the session ends.
    startDriverGrace(sessId, ms) {
        clearTimeout(this.driverGrace[sessId]);
        this.driverGrace[sessId] = setTimeout(() => this.guarded(sessId, 'driver timeout', () => {
            delete this.driverGrace[sessId];
            if (this.driverSockets[sessId] || this.automatedDrivers[sessId]) return;

            this.statement('UPDATE sessions SET driver_token = NULL WHERE sess_id = ?').run(sessId);
            if (this.riders[sessId] && this.riders[sessId].length > 0) {
                this.riders[sessId].forEach((s) => {
                    const rider_ip = s.handshake.headers['x-forwarded-for'] || s.handshake.address;
                    logger('[%s] Send driverLost to rider at %s', sessId, rider_ip);
                    s.emit('driverLost');
                });

                if (this.config.memoryMonitor) {
                    logger('[%s] memoryMonitor: onDisconnect-driver-lost %o', sessId, process.memoryUsage());
                }
            } else {
                logger('[%s] Driver left, no riders present, ending session', sessId);
                this.cleanupSessionData(sessId);
            }
        }), ms);
    }

    // Runs fn, logging what it throws: an error thrown in a timer ends the process, and
    // with it every session.
    guarded(sessId, what, fn) {
        try {
            fn();
        } catch (err) {
            logger('[%s] Error in %s: %s', sessId, what, err?.stack || err);
        }
    }

    startAutomatedDriver(sessId, automatedDriverConfig) {
        if (this.driverTokenExists(sessId)) {
            return false;
        }

        if (!this.automatedDrivers[sessId]) {
            this.automatedDrivers[sessId] = new AutomatedDriver(sessId, automatedDriverConfig);
            this.initSessionData(sessId);
            const driverNames = this.config.automatedSession?.driverNames || ['Autodriver'];
            const driverName = driverNames[Math.floor(Math.random() * driverNames.length)];
            this.setSessionFlag(sessId, 'driverName', driverName);
            this.setSessionFlag(sessId, 'publicSession', automatedDriverConfig['publicSession']);
            this.setSessionFlag(sessId, 'blindfoldRiders', false);
            this.setSessionFlag(sessId, 'proMode', automatedDriverConfig['proMode']);
            this.setSessionFlag(sessId, 'driverComments', automatedDriverConfig['driverComments']);
            this.automatedDrivers[sessId].run(this);
            return true;
        }
        return false;
    }

    unregisterAutomatedDriver(sessId) {
        this.cleanupSessionData(sessId);
    }

    startPlaylistDriver(playlistConfig) {
        const sessId = playlistConfig.sessId;
        const dir = appPath(String(playlistConfig.directory));
        // A session the player page refuses, which no rider could join
        if (typeof sessId !== 'string' || !validSessId(sessId)) {
            logger('[] Configured playlist sessId must be 10 letters, digits, - or _: %s', sessId);
            return false;
        }
        let isDirectory;
        try {
            isDirectory = fs.lstatSync(dir).isDirectory();
        } catch (err) {
            // A missing directory threw here and stopped the server at startup
            logger('[] Configured playlist directory cannot be read: %s (%s)', dir, err.code || err);
            return false;
        }
        if (!isDirectory) {
            logger('[] Configured playlist directory is not a directory: %s', dir);
            return false;
        }
        // Without its channels the playlist threw on every tick once a rider joined
        if (!Array.isArray(playlistConfig.channels)) {
            logger("[] Configured playlist has no channels list, for example ['left', 'right', 'bottle']");
            return false;
        }

        this.automatedDrivers[sessId] = new PlaylistDriver(sessId, { ...playlistConfig, directory: dir });
        this.initSessionData(sessId);
        this.setSessionFlag(sessId, 'driverName', playlistConfig.driverName || 'Playlistdriver');
        this.setSessionFlag(sessId, 'publicSession', playlistConfig.public);
        this.setSessionFlag(sessId, 'blindfoldRiders', false);
        this.setSessionFlag(sessId, 'proMode', true);
        this.setSessionFlag(sessId, 'driverComments', playlistConfig.driverComments);
        this.setSessionFlag(sessId, 'camUrl', playlistConfig.camUrl);
        this.automatedDrivers[sessId].run(this);
        return true;
    }

    // A channel update as riders get it: with Pro Mode off, without its fields. Live
    // riders got them and riders who joined later did not, so the two played differently.
    forRiders(message) {
        const m = { ...message };
        if (!this.config?.features?.promode) {
            this.config?.promodeKeys?.forEach((key) => {
                delete m[key];
            });
        }
        return m;
    }

    // The prepared statement for sql, prepared on its first use
    statement(sql) {
        let statement = this.statements.get(sql);
        if (!statement) {
            statement = this.db.prepare(sql);
            this.statements.set(sql, statement);
        }
        return statement;
    }

    // Deletes saved session files older than savedSessionsDays. Run at startup and then
    // hourly; at every session's end, it read the whole folder each time.
    expireSavedSessions() {
        if (!this.config.savedSessionsPath || !(this.config.savedSessionsDays > 0)) return;
        try {
            const maxAgeMs = this.config.savedSessionsDays * 86400000;
            const now = Date.now();
            const dir = appPath(this.config.savedSessionsPath);
            if (!fs.existsSync(dir)) return;
            for (const file of fs.readdirSync(dir)) {
                const filePath = path.join(dir, file);
                const stat = fs.statSync(filePath);
                if (stat.isFile() && now - stat.mtime.getTime() > maxAgeMs) {
                    fs.unlinkSync(filePath);
                    logger('[] Removed expired savedSession file %s', file);
                }
            }
        } catch (e) {
            logger('[] Error deleting expired savedSession files: %s', e);
        }
    }

    close() {
        // Graceful shutdown
        clearInterval(this.savedSessionsTimer);
        this.db.close();
        logger('[] Database connection closed');
    }
}

module.exports = ElectronState;
