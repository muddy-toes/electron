/*
 * Reads a script file in one place for the player page, the playlist driver and the
 * analyzer: either a complete script with absolute stamps and every step's AM mode set,
 * or a refusal with a reason. A refused file changes nothing. Served to the page at
 * /shared/script-reader.js; the server require()s it.
 */

import { MODE_DEPENDENT_FIELDS, modeDefaults, modeOf, normalizeDepth } from './am-modes.js';

const CHANNELS = ['left', 'right', 'pain-left', 'pain-right', 'bottle'];
const STAMP_REQUIRED = new Set(['left', 'right', 'pain-left', 'pain-right']);
const MODE_CHANNELS = new Set(['left', 'right']);

function fail(reason) {
    return { ok: false, reason };
}

function isPlainObject(value) {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setOwn(object, key, value) {
    Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

// A JSON-like copy, with no reference shared with the input, and '__proto__' kept as an
// ordinary key rather than changing a prototype.
function cloneValue(value, seen = new WeakMap()) {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
        const out = [];
        seen.set(value, out);
        for (let i = 0; i < value.length; i++) out[i] = cloneValue(value[i], seen);
        return out;
    }
    const out = {};
    seen.set(value, out);
    for (const key of Object.keys(value)) setOwn(out, key, cloneValue(value[key], seen));
    return out;
}

function describe(value) {
    try {
        const text = JSON.stringify(value);
        if (text !== undefined) return text.length > 80 ? `${text.slice(0, 77)}...` : text;
    } catch {
        // fall through to the type
    }
    return typeof value;
}

function readMeta(raw) {
    const meta = isRecord(raw) ? raw : null;
    let version = 1;
    if (meta && meta.version !== undefined) {
        const value = meta.version;
        if (value === 1 || value === 2 || value === 3) version = value;
        else if (value === '1' || value === '2' || value === '3') version = Number(value);
        else return { ok: false, reason: `unsupported meta.version: ${describe(value)}` };
    }

    let amMode = 'fixed';
    if (version === 3) {
        if (!meta || !Object.hasOwn(meta, 'amMode') || meta.amMode === undefined) {
            return { ok: false, reason: 'version 3 script has no meta.amMode' };
        }
        amMode = modeOf(meta.amMode);
        if (amMode === null) return { ok: false, reason: `unknown meta.amMode: ${describe(meta.amMode)}` };
    }

    const strings = {};
    for (const key of ['driverName', 'driverComments']) {
        const value = meta ? meta[key] : undefined;
        // A name or comment that is not text is dropped, never a reason to refuse the file
        strings[key] = typeof value === 'string' ? value : undefined;
    }

    return {
        ok: true,
        meta: {
            version,
            amMode,
            driverName: strings.driverName,
            driverComments: strings.driverComments,
        },
    };
}

function readMessage(rawMessage) {
    if (!isRecord(rawMessage)) return { message: {}, messageMode: undefined, hasMode: false };
    const message = cloneValue(rawMessage);
    const hasMode = Object.hasOwn(rawMessage, 'amMode') && rawMessage.amMode !== undefined;
    const messageMode = hasMode ? rawMessage.amMode : undefined;
    delete message['amMode'];
    for (const key of ['stopAtTarget', 'amFollowsRamp']) {
        if (message[key] === true) setOwn(message, key, true);
        else delete message[key];
    }
    return { message, messageMode, hasMode };
}

/**
 * Reads a script's text (or a plain object) into a complete script or a refusal.
 * Returns `{ ok: true, script, meta, firstStamp, duration, notes: { flooredDeltas } }`
 * or `{ ok: false, reason }`.
 * `duration` is the playing length in ms, from firstStamp to the last step.
 */
export function readScript(input) {
    try {
        let raw;
        if (typeof input === 'string') {
            const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
            try {
                raw = JSON.parse(text);
            } catch (error) {
                return fail(`invalid JSON: ${error.message}`);
            }
        } else if (isPlainObject(input)) {
            raw = input;
        } else {
            return fail('script must be a JSON string or a plain object');
        }
        if (!isPlainObject(raw)) return fail('script is not an object');

        const metaResult = readMeta(raw.meta);
        if (!metaResult.ok) return fail(metaResult.reason);
        const { meta } = metaResult;

        const script = {};
        let flooredDeltas = 0;
        let tooLarge;
        for (const channel of CHANNELS) {
            if (!Object.hasOwn(raw, channel)) continue;
            const rawSteps = raw[channel];
            if (rawSteps === undefined) continue;
            if (!Array.isArray(rawSteps)) return fail(`${channel} is not an array`);

            let sum = 0;
            let previous;
            let previousMode;
            const steps = [];
            // A version 1 bottle channel whose first step has no stamp was never summed:
            // its later stamps stayed as they were written
            const rawStamps = meta.version === 1 && rawSteps.length > 0 && isRecord(rawSteps[0]) &&
                rawSteps[0].stamp === undefined;
            for (let index = 0; index < rawSteps.length; index++) {
                const rawStep = rawSteps[index];
                if (!isRecord(rawStep)) {
                    return fail(`${channel} step ${index} is not an object`);
                }
                const hasStamp = rawStep.stamp !== undefined;
                if (!hasStamp && STAMP_REQUIRED.has(channel)) {
                    return fail(`${channel} step ${index} has no stamp`);
                }
                let stamp;
                if (hasStamp) {
                    const rawStamp = rawStep.stamp;
                    if (typeof rawStamp !== 'number' || !Number.isFinite(rawStamp)) {
                        return fail(`${channel} step ${index} stamp is not a finite number`);
                    }
                    if (rawStamps) {
                        stamp = rawStamp;
                    } else if (meta.version === 1) {
                        let delta = rawStamp;
                        if (delta < 0) {
                            delta = 0;
                            flooredDeltas++;
                        }
                        sum += delta;
                        if (!Number.isFinite(sum)) {
                            return fail(`${channel} step ${index} stamp sum is not finite`);
                        }
                        stamp = sum;
                    } else {
                        if (previous !== undefined && rawStamp < previous) {
                            return fail(`${channel} step ${index} stamp decreases from ${previous}`);
                        }
                        previous = rawStamp;
                        stamp = rawStamp;
                    }
                }
                // Past this a player's timer, stepping by 250 ms, rounds back to where it was.
                // Refused after the length check, so a file that is also too long says so
                if (hasStamp && tooLarge === undefined && Math.abs(stamp) > Number.MAX_SAFE_INTEGER) {
                    tooLarge =
                        `${channel} step ${index} stamp is too large to count from exactly (over ${Number.MAX_SAFE_INTEGER} ms)`;
                }

                const rawMessage = rawStep.message;
                const { message, messageMode, hasMode: hasMessageMode } = readMessage(rawMessage);
                let mode = 'fixed';
                if (meta.version === 3) {
                    const hasStepMode = Object.hasOwn(rawStep, 'amMode') && rawStep.amMode !== undefined;
                    if (hasStepMode && modeOf(rawStep.amMode) === null) {
                        return fail(`${channel} step ${index} has unknown amMode: ${describe(rawStep.amMode)}`);
                    }
                    if (hasMessageMode && modeOf(messageMode) === null) {
                        return fail(`${channel} step ${index} has unknown amMode: ${describe(messageMode)}`);
                    }
                    if (hasStepMode && hasMessageMode && rawStep.amMode !== messageMode) {
                        return fail(`${channel} step ${index} has two different amMode values`);
                    }
                    mode = hasStepMode ? rawStep.amMode : hasMessageMode ? messageMode : meta.amMode;
                } else if (MODE_CHANNELS.has(channel) && parseFloat(message.fmDepth) < 0) {
                    // A negative FM depth is a version 3 feature: before it, it played as 0.
                    // Judged with parseFloat, as the page reads its field: '-5abc' plays as -5
                    setOwn(message, 'fmDepth', 0);
                }

                const step = {};
                for (const key of Object.keys(rawStep)) {
                    if (key === 'stamp' || key === 'message' || key === 'amMode') continue;
                    setOwn(step, key, cloneValue(rawStep[key]));
                }
                if (hasStamp) setOwn(step, 'stamp', stamp);
                // A step that starts its channel, or moves it into another mode, takes that
                // mode's defaults for any depth it omits: the depths left on the form were
                // the old mode's numbers, and play louder or softer in the new one
                if (MODE_CHANNELS.has(channel) && (index === 0 || mode !== previousMode)) {
                    const defaults = modeDefaults(mode);
                    for (const field of MODE_DEPENDENT_FIELDS) {
                        // A depth that is not a number is as one left out: the player would
                        // otherwise fill it from the old mode's live value
                        const value = message[field];
                        if (value === undefined || value === null || normalizeDepth(mode, value) === null) {
                            setOwn(message, field, defaults[field]);
                        }
                    }
                }
                previousMode = mode;
                setOwn(step, 'message', message);
                setOwn(step, 'amMode', mode);
                steps.push(step);
            }
            setOwn(script, channel, steps);
        }

        let firstStep = Infinity;
        let lastStep = 0;
        for (const channel of CHANNELS) {
            const steps = script[channel];
            if (!steps || steps.length === 0) continue;
            if (steps[0].stamp === undefined) continue;
            for (const step of steps) {
                if (step.stamp === undefined) continue;
                if (step.stamp < firstStep) firstStep = step.stamp;
                if (step.stamp > lastStep) lastStep = step.stamp;
            }
        }
        const firstStamp = firstStep === Infinity ? 0 : firstStep > 1000 ? firstStep - 1000 : 0;
        const duration = firstStep === Infinity ? 0 : lastStep - firstStamp;
        if (duration > 2 ** 31 - 1) return fail('script is longer than 24 days');
        if (tooLarge !== undefined) return fail(tooLarge);

        return {
            ok: true,
            script,
            meta,
            firstStamp,
            duration,
            notes: { flooredDeltas },
        };
    } catch (error) {
        return fail(`script could not be read: ${error && error.message ? error.message : describe(error)}`);
    }
}
