// @ts-check
/*
 * The box's serial protocol, as the TwoBridge firmware speaks it, and the mapping
 * from an envelope frame to the two values it takes.
 *
 * Follows the TwoBridge firmware's host guide ("TwoBridge Host Guide.md", shipped with
 * the firmware): its frames, commands and STATE (§3–5), its mapping (§7) and its supply
 * bands (§8). A change to the firmware's protocol needs the same change here.
 *
 * Wire layout: [0xAA][LEN][CMD][payload…][CRC8]. LEN counts CMD through CRC8.
 */

// The live frequency band, Electron's frequency control (config.js `dataTypes.frequency`):
// what `commandOf` maps from by default.
export const CARRIER_RANGE = Object.freeze({ lower: 100, upper: 3000 });
const MINIMUM_SPAN_OCTAVES = 2;


export const SERIAL_OPTIONS = Object.freeze({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' });

export const OPCODES = Object.freeze({
    ping: 0x01,
    setPower: 0x02,
    // 0x03 is unassigned: no command arms the box.
    getState: 0x04,
    estop: 0x05,
    setStrobeHz: 0x06,
});

export const RESPONSES = Object.freeze({
    pong: 0x81,
    state: 0x82,
    ack: 0xFE,
});

const START_OF_FRAME = 0xAA;
const MAX_PAYLOAD = 22;
const STATE_LENGTH = 21;

// SET_POWER carries a normalised amplitude, which the firmware scales linearly
// under the knob volume. The strobe is the firmware's activity band.
export const AMPLITUDE_MAX = 0xFFFF;
export const STROBE_HZ_MIN = 80;
export const STROBE_HZ_MAX = 980;

// Where the box's knobs stop, in the numbers its VOL page shows.
export const VOLUME_MAX = 300;

export const NO_MINIMUM = Object.freeze({ a: 0, b: 0 });


/*
 * CRC8, polynomial 0x07, initial value 0x00.
 */
export function crc8(bytes) {
    let crc = 0;
    for (const value of bytes) {
        crc ^= value;
        for (let bit = 0; bit < 8; bit++) {
            crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xFF : (crc << 1) & 0xFF;
        }
    }
    return crc;
}


/*
 * An outgoing frame for `opcode` with `payload`.
 */
export function encode(opcode, payload = []) {
    const body = [opcode, ...payload];
    return Uint8Array.of(START_OF_FRAME, body.length + 1, ...body, crc8(body));
}


export function encodeSetPower(a, b) {
    return encode(OPCODES.setPower, littleEndianWords(a, b));
}


export function encodeSetStrobeHz(a, b) {
    return encode(OPCODES.setStrobeHz, littleEndianWords(a, b));
}


/*
 * One frame from the front of `bytes`: `{ frame: { command, payload }, consumed }`,
 * null while the frame is incomplete, or `{ error }` when the front is not a frame.
 */
export function decode(bytes) {
    if (bytes.length === 0) return null;
    if (bytes[0] !== START_OF_FRAME) return { error: 'bad-start' };
    if (bytes.length < 2) return null;

    const length = bytes[1];
    if (length < 2 || length > MAX_PAYLOAD + 2) return { error: 'bad-length' };

    const total = 2 + length;
    if (bytes.length < total) return null;

    const body = bytes.slice(2, total - 1);
    if (crc8(body) !== bytes[total - 1]) return { error: 'bad-crc' };

    return { frame: { command: body[0], payload: body.slice(1) }, consumed: total };
}


/*
 * What the box is doing, STATE byte 16. The box opens its own output session when
 * the operator enters Bridge, and accepts output commands only in "bridge"; the byte
 * says why one was dropped. A value this build does not know reads as "unknown",
 * which is treated like any mode but bridge.
 */
export const MODES = Object.freeze({
    0: 'menu',
    1: 'bridge',
    2: 'continuous',
    3: 'amp wave',
    4: 'feel wave',
    5: 'wave editor',
});


/*
 * The 21-byte STATE payload, or null for any other length. The volumes are the
 * knobs as the box's VOL page shows them, in quarters: `shownQA / 4` is the
 * VOL number, 0 is Off.
 */
export function deviceStateOf(payload) {
    if (payload.length !== STATE_LENGTH) {
        return null;
    }

    const word = (index) => payload[index] | (payload[index + 1] << 8);
    return {
        actualA: word(0),
        actualB: word(2),
        shownQA: word(4),
        shownQB: word(6),
        requestedA: word(8),
        requestedB: word(10),
        strobeHzA: word(12),
        strobeHzB: word(14),
        mode: MODES[payload[16]] ?? 'unknown',
        buttonPressed: payload[17] !== 0,
        supplyAdc: word(18),
        uartOverruns: payload[20],
    };
}


// The protocol this page speaks: PROTO_VERSION in the firmware's protocol.h. A box whose
// PONG names another is refused, since its commands may be numbered differently.
export const PROTOCOL_VERSION = 3;


/*
 * The PONG payload as `{ version, protocol }`, or null when it is shorter than the
 * version. A box from before the protocol byte sends the version alone, which reads as
 * protocol 0, one no host speaks. The byte after the protocol is the preset format, which
 * this page ignores since it sends no preset command; later bytes are left alone too.
 */
export function firmwareIdentityOf(payload) {
    if (payload.length < 4) {
        return null;
    }

    return {
        version: new TextDecoder('ascii').decode(Uint8Array.from(payload.slice(0, 4))),
        protocol: payload.length > 4 ? payload[4] : 0,
    };
}


/*
 * The box's supply from STATE's raw `supplyAdc`, as its firmware reads it for its menu
 * icon and battery screen: `{ kind: "unknown" }` for no reading (0), `"mains"`, `"empty"`
 * below the low-battery stop line, or `{ kind: "battery", percent }`, whole-number
 * division as `battery_percent()` does. `"switchedOff"` is the firmware's off verdict
 * (`BATTERY_ADC_OFF`): with the front switch off the serial cable keeps the controller
 * running and the supply reads near zero. The percent is a share of the voltage span,
 * not of the charge left.
 */
export const SUPPLY_ADC = Object.freeze({ switchedOff: 100, empty: 430, full: 580, mains: 610 });

export function supplyOf(adc) {
    if (adc === 0) return { kind: 'unknown' };
    if (adc < SUPPLY_ADC.switchedOff) return { kind: 'switchedOff' };
    if (adc >= SUPPLY_ADC.mains) return { kind: 'mains' };
    if (adc < SUPPLY_ADC.empty) return { kind: 'empty' };
    if (adc >= SUPPLY_ADC.full) return { kind: 'battery', percent: 100 };
    return {
        kind: 'battery',
        percent: Math.trunc(((adc - SUPPLY_ADC.empty) * 100) / (SUPPLY_ADC.full - SUPPLY_ADC.empty)),
    };
}


/*
 * Recognising a box that runs its original firmware, whose "Commander" protocol
 * answers each CR-ended text command with a colon-separated status line. The probe sets
 * both channel levels to zero, so a stock box at worst goes quiet; the TwoBridge
 * firmware drops it as unframed bytes.
 */
export const VENDOR_PROBE = new TextEncoder().encode('A0\rB0\r');

export function containsVendorStatusLine(text) {
    return text.split(/\r?\n|\r/).some((line) => /^\d{1,3}:\d{1,3}:\d{1,3}:\d{1,3}:\d{1,3}:\d{1,2}:[LHD]:/.test(line));
}


/*
 * A frame envelope as the two values the box takes per channel, its carrier mapped
 * against `trackRange`: a session's own band while one plays, the live dial band
 * otherwise. Each amplitude is raised onto its channel's min power, `minimum.a` and
 * `minimum.b` in 0…1, so a silent envelope stands there; the ramp gain scales after
 * that, so a fade still reaches zero.
 */
export function commandOf(frame, trackRange = CARRIER_RANGE, minimum = NO_MINIMUM) {
    return {
        amplitudeA: mapAmplitude(withMinimum(frame.leftAmplitude, minimum.a) * frame.gain),
        amplitudeB: mapAmplitude(withMinimum(frame.rightAmplitude, minimum.b) * frame.gain),
        strobeHzA: mapStrobe(frame.leftFrequency, trackRange),
        strobeHzB: mapStrobe(frame.rightFrequency, trackRange),
    };
}


/*
 * Linear over 0…1 into 0…max. Non-finite input is 0.
 */
export function mapAmplitude(amplitude, max = AMPLITUDE_MAX) {
    return Math.round(clamp01(amplitude) * max);
}


/*
 * Log-normalised from the carrier range, widened to two octaves when narrower, into the
 * strobe band: the box's feel. A non-positive or non-finite frequency is the band's
 * bottom.
 */
export function mapStrobe(frequency, range, min = STROBE_HZ_MIN, max = STROBE_HZ_MAX) {
    if (!(frequency > 0)) {
        return min;
    }

    const { logLower, logSpan } = widenedLogRange(range);
    const position = clamp01((Math.log2(frequency) - logLower) / logSpan);
    return Math.round(min + position * (max - min));
}


/*
 * The receive side: bytes as they arrive, frames as they complete. Anything that is not
 * a frame is dropped a byte at a time until the stream lines up on a start byte again.
 */
export class FrameReader {
    #buffer = [];

    push(bytes) {
        this.#buffer.push(...bytes);

        const frames = [];
        while (this.#buffer.length > 0) {
            const result = decode(this.#buffer);
            if (result === null) {
                break;
            }
            if (result.error) {
                this.#buffer.shift();
                continue;
            }

            frames.push(result.frame);
            this.#buffer.splice(0, result.consumed);
        }
        return frames;
    }
}


function littleEndianWords(a, b) {
    const wordA = Math.min(Math.max(Math.round(a), 0), 0xFFFF);
    const wordB = Math.min(Math.max(Math.round(b), 0), 0xFFFF);
    return [wordA & 0xFF, wordA >> 8, wordB & 0xFF, wordB >> 8];
}

function withMinimum(amplitude, minimum) {
    // A non-finite amplitude is no signal at all, and fails safe to 0 like the mapping.
    if (!Number.isFinite(amplitude)) {
        return 0;
    }

    const lower = clamp01(minimum);
    return lower + clamp01(amplitude) * (1 - lower);
}

function clamp01(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.min(Math.max(value, 0), 1);
}


/*
 * A track's carrier range as log2 bounds, `{ logLower, logSpan }`: narrower than two
 * octaves, it is widened around its centre, so a near-constant carrier sits mid-band
 * instead of being stretched across all of it. Bounds below 1 Hz count as 1 Hz.
 */
export function widenedLogRange(trackRange) {
    const lower = Math.log2(Math.max(trackRange.lower, 1));
    const upper = Math.log2(Math.max(trackRange.upper, 1));
    const logSpan = Math.max(upper - lower, MINIMUM_SPAN_OCTAVES);
    return { logLower: (lower + upper) / 2 - logSpan / 2, logSpan };
}
