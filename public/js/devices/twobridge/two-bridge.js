// @ts-check
/*
 * Envelope output to a box running the TwoBridge firmware, over Web Serial.
 *
 * Follows the host rules of the TwoBridge firmware's host guide (§6): connecting, the
 * gate, the stall watchdog, the heartbeat and when to stop. Five hooks are Electron's:
 * the constructor takes an optional `toCommand`, so Electron can map its own intensity
 * and frequency settings;
 * `stopOutput()` runs the stop sequence with the link kept open, for the panel's E-STOP,
 * and resolves what it did (`TWO_BRIDGE_STOPS`);
 * `isPlaying` reports the gate, which a stall stop can close without the panel asking;
 * `beatIfDue()` lets the audio-clocked send loop drive the heartbeat too, which a hidden
 * tab's throttled timer would starve;
 * `onEnded` gets, after a lost link's error, what was lost (`TWO_BRIDGE_LOSSES`) and the error
 * behind it, so the panel can say why rather than only that it was lost.
 *
 * Play and pause are handled in the order they arrive, by `#inTurn`.
 *
 * No command arms the box: it opens its own output session when the operator enters
 * Bridge on it, and any stop sends it back to its menu. From a host's first frame in that
 * session, the firmware stops output 2 s after the last frame it receives. The stall
 * rule here is the first line: no frame for 1 s takes the power to zero and
 * keeps the box in Bridge with its knob levels, so a hiccup costs a dip rather than the
 * session; none for 3 s runs the stop sequence. The firmware is the backstop when the
 * page is gone. The heartbeat keeps a paused box inside its window.
 */

import {
    CARRIER_RANGE,
    OPCODES,
    RESPONSES,
    SERIAL_OPTIONS,
    STROBE_HZ_MIN,
    STROBE_HZ_MAX,
    encode,
    encodeSetPower,
    encodeSetStrobeHz,
    deviceStateOf,
    firmwareIdentityOf,
    PROTOCOL_VERSION,
    commandOf,
    NO_MINIMUM,
    supplyOf,
    containsVendorStatusLine,
    VENDOR_PROBE,
    FrameReader,
} from './protocol.js';


const STALL_MILLISECONDS = 1000;
const STALL_STOP_MILLISECONDS = 3000;
const WATCHDOG_MILLISECONDS = 100;
// One request the box misses leaves 1.5 s between frames, inside its 2 s window.
const HEARTBEAT_MILLISECONDS = 750;
const HEARTBEAT_TIMEOUT_MILLISECONDS = 500;
// How often the page's own timer looks whether a beat is due.
const HEARTBEAT_POLL_MILLISECONDS = 50;
const MAX_HEARTBEAT_FAILURES = 3;
const PING_TIMEOUT_MILLISECONDS = 1000;
const VENDOR_PROBE_TIMEOUT_MILLISECONDS = 500;
const STOP_STATE_TIMEOUT_MILLISECONDS = 300;
const ESTOP_ATTEMPTS = 3;
const ESTOP_TIMEOUT_MILLISECONDS = 100;
const RAMP_MILLISECONDS = 100;

const DECODER = new TextDecoder('ascii');

// What a frame stall calls for: power to zero, or the stop sequence.
export const STALLS = Object.freeze({
    dip: 'dip',
    stop: 'stop',
});

// Why a session ended, as the strip reports it.
export const TWO_BRIDGE_ERRORS = Object.freeze({
    pingFailed: 'ping-failed',
    vendorFirmware: 'vendor-firmware',
    newerFirmware: 'newer-firmware',
    olderFirmware: 'older-firmware',
    connectionLost: 'connection-lost',
});

// What the user's stop did, as stopOutput resolves it, so the panel says E-STOPPED only
// for a box that was stopped
export const TWO_BRIDGE_STOPS = Object.freeze({
    // An ESTOP was acknowledged
    stopped: 'stopped',
    // SET_POWER 0 0 and every ESTOP went out to a box in Bridge, and none was acknowledged
    unconfirmed: 'unconfirmed',
    // The box was not in Bridge, by a fresh STATE or the last one: in its own modes it is
    // the operator's, so it got no ESTOP, and SET_POWER 0 0, which it ignores there
    notInBridge: 'not-in-bridge',
    // No link to send on
    noLink: 'no-link',
});

// What was lost, when a session ends with connectionLost: onEnded's second argument,
// `{ kind, cause }`, with the error behind it as cause where there is one.
export const TWO_BRIDGE_LOSSES = Object.freeze({
    // The port's disconnect event: the cable, or the USB-serial adapter, went
    unplugged: 'unplugged',
    // The port stopped giving data, and gave no fresh readable to read on from
    readEnded: 'read-ended',
    // A write to the port failed
    writeFailed: 'write-failed',
    // The box left MAX_HEARTBEAT_FAILURES heartbeats in a row unanswered
    noHeartbeat: 'no-heartbeat',
});


/*
 * The sticky latch deciding whether frames may drive the device, and the record the
 * stall rule and the resend rule read.
 *
 * Once closed — a pause, a stall, a loss — frames are refused until an explicit open,
 * which only a play makes: a gap can never silently resume output. A frame is applied
 * only when the gate accepts and the box is in Bridge. `heard` stamps a frame the box
 * refused for being out of Bridge, so the stall rule measures the player and a return
 * to Bridge after a long menu stay is not a stall. `forgetUnlike` drops a pair the box
 * no longer reports holding, so the next frame writes it again. `stallOf` says what a
 * gap calls for; `dipped` records the power zero a dip wrote, so the next frame writes
 * the real power again. A dip is skipped only when the box is known to hold zero
 * already. Time arrives as `now`.
 */
export class FrameGate {
    #isAccepting = false;
    #lastFrameAt = null;
    #lastPower = null;
    #lastStrobe = null;

    get isAccepting() {
        return this.#isAccepting;
    }

    open(now) {
        this.#isAccepting = true;
        this.#lastFrameAt = now;
        this.#lastPower = null;
        this.#lastStrobe = null;
    }

    close() {
        this.#isAccepting = false;
        this.#lastFrameAt = null;
        this.#lastPower = null;
        this.#lastStrobe = null;
    }

    allowsFrame(isInBridge) {
        return this.#isAccepting && isInBridge;
    }

    heard(now) {
        this.#lastFrameAt = now;
    }

    forgetUnlike(state) {
        // The box resets amplitude and rate on its own (re-entering Bridge, any stop).
        // It reports the rate clamped to its band, so the comparison clamps too.
        if (!samePair([state.requestedA, state.requestedB], this.#lastPower)) {
            this.#lastPower = null;
        }
        if (
            this.#lastStrobe !== null
            && !samePair([state.strobeHzA, state.strobeHzB], this.#lastStrobe.map(clampStrobe))
        ) {
            this.#lastStrobe = null;
        }
    }

    take(command, now) {
        // What of `command` has to be written: each pair only when it changed.
        const power = [command.amplitudeA, command.amplitudeB];
        const strobe = [command.strobeHzA, command.strobeHzB];
        const writes = {
            power: samePair(power, this.#lastPower) ? null : power,
            strobe: samePair(strobe, this.#lastStrobe) ? null : strobe,
        };

        this.#lastPower = power;
        this.#lastStrobe = strobe;
        this.#lastFrameAt = now;
        return writes;
    }

    stallOf(now, isInBridge) {
        if (!this.#isAccepting || !isInBridge || this.#lastFrameAt === null) {
            return null;
        }

        const gap = now - this.#lastFrameAt;
        if (gap > STALL_STOP_MILLISECONDS) {
            return STALLS.stop;
        }
        if (gap > STALL_MILLISECONDS && !samePair([0, 0], this.#lastPower)) {
            return STALLS.dip;
        }
        return null;
    }

    dipped() {
        this.#lastPower = [0, 0];
    }
}


/*
 * The box's own rise: power goes from 0 to what the frames ask over 100 ms, from the
 * first frame written after a play or a dip, whatever gain the frames carry. A play
 * whose frames reach the box late, once it enters Bridge, still rises. Time arrives
 * as `now`.
 */
export class PowerRamp {
    // "pending" until the first frame, "rising" from `#since`, then "done".
    #phase = 'done';
    #since = 0;

    restart() {
        this.#phase = 'pending';
    }

    gainAt(now) {
        if (this.#phase === 'pending') {
            this.#phase = 'rising';
            this.#since = now;
            return 0;
        }
        if (this.#phase === 'rising') {
            const gain = (now - this.#since) / RAMP_MILLISECONDS;
            if (gain < 1) {
                return gain;
            }
            this.#phase = 'done';
        }
        return 1;
    }
}


/*
 * Owns the link and every safety rule over it: the gate, the stall watchdog, the
 * heartbeat, and the stop sequence — SET_POWER 0 0, then for a box in Bridge ESTOP until
 * acknowledged. A box in one of its own modes is the operator's, and is left playing.
 *
 * A sink for DeviceOutput: `start()` plays, `send(frame)` applies, `stop()` pauses.
 * Frames wait in a buffer of one, as the phone's sink keeps them: a frame the line
 * cannot take yet is replaced by the next rather than queued behind it, so a slow line
 * costs latency on one frame and never piles up. A pause, and a short frame stall,
 * write SET_POWER 0 0 and leave the box in Bridge with its knob levels; the stop
 * sequence, on a long stall, a loss or a disconnect, sends it back to its menu. A play
 * only opens the gate. A play and a dip each restart the `PowerRamp`, which every frame
 * written passes through.
 *
 * Plays and pauses run one at a time in the order called, as the bridge handles the
 * player's messages. A disconnect does not wait its turn; it closes the link at once.
 *
 * In Bridge is what the last STATE reply says, as `Device.Status.inBridge` is the
 * bridge's, and false until one arrives. `onStatus({ version, mode, volumeA, volumeB,
 * supply })` reports the device; `mode` is what the box is doing, and it plays for a host
 * only in "bridge"; the volumes are the box's VOL numbers, 0 for Off; `supply` is `supplyOf`'s. `onEnded(error, loss)` fires once, null for a
 * disconnect asked for; `loss` is set for connectionLost.
 *
 * A box that leaves PING unanswered is sent the vendor firmware's probe before the
 * connect gives up, so a box on its original firmware is named as one rather than as a silent box.
 */
export class TwoBridge {
    onStatus = null;
    onEnded = null;

    #transport;
    #reader = new FrameReader();
    #gate = new FrameGate();
    #ramp = new PowerRamp();

    // The link runs connecting → open → closed, through closing when it fails or is
    // disconnected: the stop sequence still goes out then.
    #link = 'connecting';
    #version = null;
    #state = null;

    // What the carrier maps against: the session's band, or the live dial band.
    #trackRange = CARRIER_RANGE;

    // Each channel's min power, which the next frame is raised onto.
    #minimum = NO_MINIMUM;
    #toCommand;

    // The newest frame's command not yet on the line, held while a write is.
    #latest = null;
    #isWriting = false;

    // One outstanding request per response it waits for.
    #waiters = new Map();

    // Set only while the vendor probe waits: the text heard so far, and its answer.
    #vendorProbe = null;
    #heartbeatTimer = null;
    #nextBeatAt = 0;
    #watchdogTimer = null;
    #heartbeatFailures = 0;
    #transitions = Promise.resolve();

    constructor(transport, toCommand = null) {
        this.#transport = transport;
        this.#toCommand = toCommand ?? ((frame) => commandOf(frame, this.#trackRange, this.#minimum));
        transport.listen({
            data: (bytes) => this.#receive(bytes),
            disconnected: (loss) => this.#lose(loss),
        });
    }

    get version() {
        return this.#version;
    }

    // Whether frames drive the box: false before a play, after a pause and after any stop,
    // the stall stop included.
    get isPlaying() {
        return this.#link === 'open' && this.#gate.isAccepting;
    }

    async connect() {
        let identity;
        try {
            const payload = await this.#request(OPCODES.ping, RESPONSES.pong, PING_TIMEOUT_MILLISECONDS);
            identity = firmwareIdentityOf(payload);
            if (!identity) {
                throw new Error('PONG is shorter than a version');
            }
        }
        catch (error) {
            // A disconnect asked for meanwhile has closed the link: no probe, no verdict
            if (this.#link !== 'connecting') {
                throw new Error(TWO_BRIDGE_ERRORS.connectionLost, { cause: error });
            }
            const isVendor = await this.#probeVendor();
            return this.#refuse(isVendor ? TWO_BRIDGE_ERRORS.vendorFirmware : TWO_BRIDGE_ERRORS.pingFailed, error);
        }
        // A disconnect asked for while the PONG was on its way has closed the link, and
        // the session has ended: opening it now left the page connected to a closed port.
        if (this.#link !== 'connecting') {
            throw new Error(TWO_BRIDGE_ERRORS.connectionLost);
        }
        if (identity.protocol !== PROTOCOL_VERSION) {
            return this.#refuse(
                identity.protocol > PROTOCOL_VERSION
                    ? TWO_BRIDGE_ERRORS.newerFirmware
                    : TWO_BRIDGE_ERRORS.olderFirmware,
            );
        }

        this.#version = identity.version;
        this.#link = 'open';
        await this.#request(OPCODES.getState, RESPONSES.state, PING_TIMEOUT_MILLISECONDS).catch(() => {});

        // A disconnect or a lost link while STATE was awaited is closing the session and
        // will tell onEnded: the connect fails rather than report a link that is going.
        if (this.#link !== 'open') {
            throw new Error(TWO_BRIDGE_ERRORS.connectionLost);
        }

        this.#nextBeatAt = performance.now() + HEARTBEAT_MILLISECONDS;
        this.#heartbeatTimer = setInterval(() => this.beatIfDue(), HEARTBEAT_POLL_MILLISECONDS);
        this.#watchdogTimer = setInterval(() => this.#watch(performance.now()), WATCHDOG_MILLISECONDS);
        this.#report();
    }

    start() {
        return this.#inTurn(() => this.#play());
    }

    setTrackRange(range) {
        this.#trackRange = range;
    }

    setMinimum(channelA, channelB) {
        this.#minimum = { a: channelA, b: channelB };
    }

    send(frame) {
        // The stall rule again where frames arrive, which the bridge does not need: a
        // hidden tab runs the interval once a second, and a long gap must never resume.
        const now = performance.now();
        this.#watch(now);
        if (!this.#gate.isAccepting) {
            return;
        }
        if (!this.#isInBridge) {
            this.#gate.heard(now);
            return;
        }

        this.#latest = this.#toCommand(frame);
        this.#writeFrames();
    }

    stop() {
        return this.#inTurn(() => this.#pause());
    }

    // The user's stop: SET_POWER 0 0, then for a box in Bridge ESTOP until acknowledged.
    // The box leaves Bridge for its menu showing `Host stopped`; the link stays open and
    // only a play reopens the gate. Resolves what it did, one of TWO_BRIDGE_STOPS.
    stopOutput() {
        return this.#inTurn(() => this.#quiesce());
    }

    // A heartbeat on fixed 750 ms deadlines, from whichever clock gets there first: this
    // page's timer, or the audio-clocked send loop, which a hidden tab does not throttle.
    // After a gap the deadlines start again from now rather than beating in a burst.
    beatIfDue() {
        const now = performance.now();
        if (this.#link !== 'open' || now < this.#nextBeatAt) {
            return;
        }

        this.#nextBeatAt += HEARTBEAT_MILLISECONDS;
        if (this.#nextBeatAt <= now) {
            this.#nextBeatAt = now + HEARTBEAT_MILLISECONDS;
        }
        this.#beat();
    }

    async disconnect() {
        if (this.#link === 'closed' || this.#link === 'closing') {
            return;
        }

        this.#link = 'closing';
        await this.#quiesce();
        this.#close(null);
    }


    // --- playing and pausing -----------------------------------------------

    #inTurn(transition) {
        // A failed turn is the caller's to see, and never stalls the turns after it.
        const turn = this.#transitions.then(transition);
        this.#transitions = turn.catch(() => {});
        return turn;
    }

    #play() {
        if (this.#link !== 'open') {
            return;
        }

        this.#gate.open(performance.now());
        this.#ramp.restart();
    }

    #pause() {
        if (!this.#gate.isAccepting) {
            return;
        }

        this.#gate.close();
        this.#write(encodeSetPower(0, 0));
    }

    async #writeFrames() {
        if (this.#isWriting) {
            return;
        }

        // The gate is read again per frame, so a pause or quiesce that lands mid-write
        // drops what queued behind it; its stamp is the moment the line took the frame,
        // so a line that has backed up reads as a stall.
        this.#isWriting = true;
        while (this.#latest !== null && this.#gate.allowsFrame(this.#isInBridge)) {
            const now = performance.now();
            const { power, strobe } = this.#gate.take(ramped(this.#latest, this.#ramp.gainAt(now)), now);
            this.#latest = null;
            await Promise.all([
                power && this.#write(encodeSetPower(...power)),
                strobe && this.#write(encodeSetStrobeHz(...strobe)),
            ]);
        }
        this.#latest = null;
        this.#isWriting = false;
    }

    get #isInBridge() {
        return this.#state?.mode === 'bridge';
    }


    // --- safety ------------------------------------------------------------

    async #quiesce() {
        // The gate first, so a frame arriving mid-sequence is refused.
        this.#gate.close();
        if (this.#link !== 'open' && this.#link !== 'closing') {
            return TWO_BRIDGE_STOPS.noLink;
        }

        // Power zero at once; the box ignores it outside Bridge.
        this.#write(encodeSetPower(0, 0));

        // ESTOP ends whatever the box is doing, so only a Bridge session gets one: a
        // fresh STATE decides, as the heartbeat's can be 750 ms old, or the last one.
        await this.#request(OPCODES.getState, RESPONSES.state, STOP_STATE_TIMEOUT_MILLISECONDS).catch(() => {});
        if (this.#isInBridge) {
            return this.#estop();
        }
        return TWO_BRIDGE_STOPS.notInBridge;
    }

    async #estop() {
        for (let attempt = 0; attempt < ESTOP_ATTEMPTS; attempt++) {
            try {
                await this.#request(OPCODES.estop, RESPONSES.ack, ESTOP_TIMEOUT_MILLISECONDS);
                return TWO_BRIDGE_STOPS.stopped;
            }
            catch {
                // Unacknowledged: the SET_POWER 0 0 before it still stands.
            }
        }
        return TWO_BRIDGE_STOPS.unconfirmed;
    }

    #watch(now) {
        const stall = this.#gate.stallOf(now, this.#isInBridge);
        if (stall === STALLS.stop) {
            this.#quiesce();
        }
        else if (stall === STALLS.dip) {
            this.#gate.dipped();
            this.#write(encodeSetPower(0, 0));
            this.#ramp.restart();
        }
    }

    async #beat() {
        // GET_STATE is the keepalive while idle in Bridge, and its reply drives the strip.
        try {
            await this.#request(OPCODES.getState, RESPONSES.state, HEARTBEAT_TIMEOUT_MILLISECONDS);
            this.#heartbeatFailures = 0;
        }
        catch (error) {
            this.#heartbeatFailures += 1;
            if (this.#heartbeatFailures >= MAX_HEARTBEAT_FAILURES) {
                this.#lose({ kind: TWO_BRIDGE_LOSSES.noHeartbeat, cause: error });
            }
        }
    }

    async #lose(loss) {
        // As far as the port allows: the stop sequence, then the strip is told. The first
        // loss is the one told: the others follow from it.
        if (this.#link !== 'open') {
            return;
        }

        this.#link = 'closing';
        await this.#quiesce();
        this.#close(TWO_BRIDGE_ERRORS.connectionLost, loss);
    }

    #close(error, loss = null) {
        if (this.#link === 'closed') {
            return;
        }

        this.#link = 'closed';
        clearInterval(this.#heartbeatTimer);
        clearInterval(this.#watchdogTimer);
        for (const waiter of this.#waiters.values()) waiter.reject(new Error('closed'));
        this.#waiters.clear();
        this.#transport.close();
        this.onEnded?.(error, loss);
    }


    // --- the link ----------------------------------------------------------

    #write(bytes) {
        // Settles once the port has taken the bytes; a failure ends the session instead
        // of rejecting.
        return this.#transport.write(bytes).catch((error) =>
            this.#lose({ kind: TWO_BRIDGE_LOSSES.writeFailed, cause: error })
        );
    }

    #request(opcode, response, timeout) {
        // A request already waiting for the same reply is joined, not asked again.
        const waiting = this.#waiters.get(response);
        if (waiting) {
            return waiting.reply;
        }

        const reply = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.#waiters.get(response)?.timer === timer) this.#waiters.delete(response);
                reject(new Error('timed out'));
            }, timeout);

            this.#waiters.set(response, {
                timer,
                resolve: (payload) => {
                    clearTimeout(timer);
                    resolve(payload);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.#write(encode(opcode));
        });
        this.#waiters.get(response).reply = reply;
        return reply;
    }

    // Ends a connect before the link opens, so nothing more reaches the box.
    async #refuse(reason, cause) {
        this.#link = 'closed';
        await this.#transport.close();
        throw new Error(reason, { cause });
    }

    #probeVendor() {
        return new Promise((resolve) => {
            const timer = setTimeout(() => this.#endVendorProbe(false), VENDOR_PROBE_TIMEOUT_MILLISECONDS);
            this.#vendorProbe = { text: '', resolve, timer };
            this.#transport.write(VENDOR_PROBE).catch(() => this.#endVendorProbe(false));
        });
    }

    #endVendorProbe(isVendor) {
        const probe = this.#vendorProbe;
        if (probe === null) {
            return;
        }

        this.#vendorProbe = null;
        clearTimeout(probe.timer);
        probe.resolve(isVendor);
    }

    #receive(bytes) {
        if (this.#vendorProbe !== null) {
            this.#vendorProbe.text += DECODER.decode(bytes);
            if (containsVendorStatusLine(this.#vendorProbe.text)) this.#endVendorProbe(true);
        }

        for (const frame of this.#reader.push(bytes)) {
            if (frame.command === RESPONSES.state) {
                this.#absorb(deviceStateOf(frame.payload));
            }

            const waiter = this.#waiters.get(frame.command);
            if (waiter) {
                this.#waiters.delete(frame.command);
                waiter.resolve(frame.payload);
            }
        }
    }

    #absorb(state) {
        if (state === null) {
            return;
        }

        this.#state = state;
        this.#gate.forgetUnlike(state);
        this.#report();
    }

    #report() {
        this.onStatus?.({
            version: this.#version,
            mode: this.#state?.mode ?? null,
            volumeA: this.#state === null ? null : this.#state.shownQA / 4,
            volumeB: this.#state === null ? null : this.#state.shownQB / 4,
            supply: this.#state === null ? null : supplyOf(this.#state.supplyAdc),
        });
    }
}


/*
 * The box's serial port through Web Serial, on whatever USB-serial cable is plugged in.
 *
 * `request()` opens the browser's port chooser, unfiltered: the box has no USB of its own,
 * so no USB ID identifies it, and a port is a TwoBridge only once it answers PING. It must run
 * inside a user gesture. `reopen(info)` finds a port already allowed by its cable's USB
 * IDs, as `info` gives them, and falls back to the chooser. The read loop runs until the
 * port goes or is closed; going is reported once.
 */
export class SerialTransport {
    #port;
    #handlers = null;
    #reader = null;
    #writer = null;
    #isClosed = false;

    static async request() {
        return SerialTransport.#open(await navigator.serial.requestPort());
    }

    static async reopen(info) {
        // A cable pulled and plugged back is a new port object, so it is found by its IDs.
        const ports = await navigator.serial.getPorts();
        const port = ports.find((each) => sameCable(each.getInfo(), info));
        return port ? SerialTransport.#open(port) : SerialTransport.request();
    }

    constructor(port) {
        this.#port = port;
    }

    get info() {
        return this.#port.getInfo();
    }

    listen(handlers) {
        this.#handlers = handlers;
        this.#port.addEventListener(
            'disconnect',
            () => this.#disconnected({ kind: TWO_BRIDGE_LOSSES.unplugged, cause: null }),
        );
        this.#read();
    }

    write(bytes) {
        this.#writer ??= this.#port.writable.getWriter();
        return this.#writer.write(bytes);
    }

    async close() {
        if (this.#isClosed) {
            return;
        }

        this.#isClosed = true;
        await this.#reader?.cancel().catch(() => {});
        this.#writer?.releaseLock();
        await this.#port.close().catch(() => {});
    }

    async #read() {
        // A recoverable error — a framing or parity fault — leaves a fresh readable;
        // a lost device leaves none. The last error is what ended the reading.
        let lastError = null;
        while (this.#port.readable && !this.#isClosed) {
            this.#reader = this.#port.readable.getReader();
            try {
                while (true) {
                    const { value, done } = await this.#reader.read();
                    if (done) break;
                    this.#handlers.data(value);
                }
            }
            catch (error) {
                // Read on from the next readable, if there is one.
                lastError = error;
            }
            finally {
                this.#reader.releaseLock();
            }
        }

        this.#disconnected({ kind: TWO_BRIDGE_LOSSES.readEnded, cause: lastError });
    }

    #disconnected(loss) {
        if (!this.#isClosed) {
            this.#handlers.disconnected(loss);
        }
    }

    static async #open(port) {
        await port.open(SERIAL_OPTIONS);
        return new SerialTransport(port);
    }
}


function sameCable(info, other) {
    return info.usbVendorId === other.usbVendorId && info.usbProductId === other.usbProductId;
}

function samePair(pair, last) {
    return last !== null && pair[0] === last[0] && pair[1] === last[1];
}

function clampStrobe(hz) {
    return Math.min(Math.max(hz, STROBE_HZ_MIN), STROBE_HZ_MAX);
}

function ramped(command, gain) {
    return {
        ...command,
        amplitudeA: Math.round(command.amplitudeA * gain),
        amplitudeB: Math.round(command.amplitudeB * gain),
    };
}
