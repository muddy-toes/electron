/*
 * The one SmartStim 4 session file (.SmrtStm4, .ss4) converter, shared by the player
 * page and the server. It reads a file as SmartStim plays it, returns either a version 3
 * script with meta.amMode 'relative' that readScript accepts, or a refusal with a reason.
 *
 * Compatibility Note:
 *   This does not support the SineSquare modulation types because
 *   in the > 1000 SmrtStim4 files I have, not one uses them.
 *
 *   It also doesn't support ramping on all settings like SmartStim
 *   did, mostly because the extra controls in the UI are way too
 *   much.  I could add and hide them like with the freq-ramp which
 *   I did add, but there hasn't been enough demand to get me to
 *   do it yet.
 *
 * SineSquare modulation types are now mapped to electron's nearest waveform (the first
 * half of the range to square, the second to sine); local SmartStim files use none of them.
 */

import { normalizeDepth } from './am-modes.js';
import { CHANNEL_LIMITS } from './limits.js';
import { readScript } from './script-reader.js';

class Refusal extends Error {}

function refuse(reason) {
    throw new Refusal(reason);
}

function clamp(value, [min, max]) {
    return Math.min(max, Math.max(min, value));
}

function localName(node) {
    return node.localName || node.nodeName;
}

// Real files nest 7 to 8 elements deep. jsdom's parser takes time quadratic in the
// nesting depth (8000 deep took 1.5 s), so the text is measured before it is parsed.
const MAX_NESTING = 16;

// How deep the text's elements nest, read in one pass without parsing it, or a refusal
// reason. Up to the first well-formedness error, where both parsers stop, this is the
// depth they build. Comments, CDATA and processing instructions hold no elements, and a
// quoted attribute value may hold '>'. A document type declaration could declare
// entities, which a browser expands into elements and jsdom leaves as text, so it refuses.
function nestingRefusal(text) {
    const n = text.length;
    let depth = 0;
    let i = 0;
    while (i < n) {
        const lt = text.indexOf('<', i);
        if (lt < 0) return null;
        const next = text[lt + 1];
        if (next === '!') {
            if (text.startsWith('<!--', lt)) {
                const end = text.indexOf('-->', lt + 4);
                if (end < 0) return null;
                i = end + 3;
            } else if (text.startsWith('<![CDATA[', lt)) {
                const end = text.indexOf(']]>', lt + 9);
                if (end < 0) return null;
                i = end + 3;
            } else if (text.startsWith('<!DOCTYPE', lt)) {
                return 'document type declarations are not read';
            } else {
                return 'XML parse error';
            }
            continue;
        }
        if (next === '?') {
            const end = text.indexOf('?>', lt + 2);
            if (end < 0) return null;
            i = end + 2;
            continue;
        }
        // A start or end tag. No '<' may appear in one, quoted or not: read on past it,
        // the tags after it would go uncounted.
        let j = lt + 1;
        let quote = null;
        for (; j < n; j++) {
            const c = text[j];
            if (c === '<') return 'XML parse error';
            if (quote !== null) {
                if (c === quote) quote = null;
            } else if (c === '"' || c === "'") {
                quote = c;
            } else if (c === '>') {
                break;
            }
        }
        if (j >= n) return null;
        if (next === '/') {
            depth--;
        } else if (text[j - 1] !== '/') {
            depth++;
            if (depth > MAX_NESTING) return `elements nest deeper than ${MAX_NESTING}`;
        }
        i = j + 1;
    }
    return null;
}

function hasParsererror(doc) {
    if (typeof doc.getElementsByTagNameNS === 'function' && doc.getElementsByTagNameNS('*', 'parsererror').length > 0) {
        return true;
    }
    return doc.getElementsByTagName('parsererror').length > 0;
}

function directChild(node, name) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1) continue;
        if (localName(child) === name) return child;
    }
    return null;
}

function directChildren(node, name, out = []) {
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && localName(child) === name) out.push(child);
    }
    return out;
}

// The first direct child with each name, as SmartStim's node[name] lookup sees them.
function tagMap(subtrack) {
    const tags = new Map();
    for (let child = subtrack.firstChild; child; child = child.nextSibling) {
        if (child.nodeType !== 1) continue;
        const name = localName(child);
        if (!tags.has(name)) tags.set(name, child);
    }
    return tags;
}

// A real file (TJ-Progasm mod) stores very small rates as 5E-05, as double.Parse reads
// them; an out-of-range exponent parses to Infinity and is refused below.
const NUMBER = /^[+-]?(?:\d+(?:[.,]\d+)?|[.,]\d+)(?:[eE][+-]?\d+)?$/;

function parseNumberText(raw) {
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (!NUMBER.test(text)) return null;
    const value = Number(text.replace(',', '.'));
    return Number.isFinite(value) ? value : null;
}

function parseBooleanText(raw) {
    if (typeof raw !== 'string') return null;
    const text = raw.trim().toLowerCase();
    if (text === 'true') return true;
    if (text === 'false') return false;
    return null;
}

function tagNumber(tags, name, fallback) {
    const tag = tags.get(name);
    if (!tag) return fallback;
    const raw = tag.getAttribute('V');
    if (raw === null) refuse(`missing V on ${name}`);
    const value = parseNumberText(raw);
    if (value === null) refuse(`invalid number for ${name}`);
    return value;
}

function tagBoolean(tags, name, fallback) {
    const tag = tags.get(name);
    if (!tag) return fallback;
    const raw = tag.getAttribute('V');
    if (raw === null) refuse(`missing V on ${name}`);
    const value = parseBooleanText(raw);
    if (value === null) refuse(`invalid boolean for ${name}`);
    return value;
}

function waveformForType(type) {
    if (type === 'Square' || type === 'BiPolar' || type === 'UniPolar') return 'square';
    if (type === 'Saw') return 'sawtooth';
    const match = /^SineSquare(\d+)$/.exec(type);
    if (match) {
        const n = Number(match[1]);
        if (n >= 50 && n <= 90) return 'sine';
        if (n >= 10 && n <= 40) return 'square';
    }
    return 'sine';
}

function patternType(tags, name, active) {
    if (!active) return 'none';
    const pattern = tags.get(name);
    if (!pattern) return 'sine';
    const type = pattern.getAttribute('Type');
    if (type === null) return 'sine';
    return waveformForType(type);
}

function convertSubtrack(subtrack) {
    const tags = tagMap(subtrack);

    const volume = clamp(tagNumber(tags, 'Vol', 0.5), [0, 1]) * 100 / 2;

    const volC = tagNumber(tags, 'VolC', 0);
    const rampRate = Math.min(CHANNEL_LIMITS.rampRate[1], Math.abs(volC) * 100 / 2);
    const rampTarget = volC > 0 ? 50 : 0;

    const smartBf = clamp(tagNumber(tags, 'BF', 600), [0, 6000]);
    const freq = clamp(smartBf, CHANNEL_LIMITS.freq);
    const bfC = tagNumber(tags, 'BFC', 0);
    const freqRampRate = clamp(bfC / 10, CHANNEL_LIMITS.freqRampRate);

    const pamActive = tagBoolean(tags, 'PAM_Act', false);
    const amType = patternType(tags, 'PAM_Pattern', pamActive);
    const amRawDepth = tagNumber(tags, 'PAM_MD', 0);
    const amDepth = normalizeDepth('relative', amRawDepth) ?? 0;
    const amFreq = clamp(tagNumber(tags, 'PAM_MF', 0), CHANNEL_LIMITS.amFreq);

    const samActive = tagBoolean(tags, 'SAM_Act', false);
    const amType2 = patternType(tags, 'SAM_Pattern', samActive);
    const amRawDepth2 = tagNumber(tags, 'SAM_MD', 0);
    const amDepth2 = normalizeDepth('relative', amRawDepth2) ?? 0;
    const amFreq2 = clamp(tagNumber(tags, 'SAM_MF', 0), CHANNEL_LIMITS.amFreq2);

    const fmActive = tagBoolean(tags, 'BFM_Act', false);
    const fmType = patternType(tags, 'BFM_Pattern', fmActive);
    const fmRawDepth = tagNumber(tags, 'BFM_MD', 0);
    const fmBound = Math.min(CHANNEL_LIMITS.fmDepth[1], smartBf);
    // || 0: a -0 from BFM_MD="-0" or a 0 Hz BF is kept as 0, as JSON would store it
    const fmDepth = clamp(fmRawDepth, [-fmBound, fmBound]) || 0;
    const fmFreq = clamp(tagNumber(tags, 'BFM_MF', 0), CHANNEL_LIMITS.fmFreq);

    const tOn = clamp(tagNumber(tags, 'TOn', 0.1), CHANNEL_LIMITS.tOn);
    const tOff = clamp(tagNumber(tags, 'TOff', 0), CHANNEL_LIMITS.tOff);
    const tAtt = clamp(tagNumber(tags, 'TAtt', 0.1), [0, tOn]);

    return {
        active: true,
        volume,
        freq,
        rampRate,
        rampTarget,
        freqRampRate,
        amType,
        amDepth,
        amFreq,
        amType2,
        amDepth2,
        amFreq2,
        fmType,
        fmDepth,
        fmFreq,
        tOn,
        tOff,
        tAtt,
    };
}

/**
 * A SmartStim 4 file's XML as a version 3 Relative script, or a refusal.
 * DOMParserClass is the page's window.DOMParser or jsdom's.
 */
export function convertSS4(text, DOMParserClass) {
    try {
        if (typeof text !== 'string') return { ok: false, reason: 'SmartStim 4 file is not text' };
        if (typeof DOMParserClass !== 'function') return { ok: false, reason: 'no XML parser' };
        const tooDeep = nestingRefusal(text);
        if (tooDeep !== null) return { ok: false, reason: tooDeep };
        const doc = new DOMParserClass().parseFromString(text, 'text/xml');
        if (!doc || !doc.documentElement) return { ok: false, reason: 'XML parse error' };
        if (hasParsererror(doc)) return { ok: false, reason: 'XML parse error' };

        const session = doc.documentElement;
        if (localName(session) !== 'Session') return { ok: false, reason: 'root element is not Session' };

        const channelsRaw = session.getAttribute('Channels');
        const channelsText = channelsRaw === null ? '' : channelsRaw.trim();
        if (!/^[+-]?\d+$/.test(channelsText) || Number(channelsText) !== 2) {
            return { ok: false, reason: 'Session Channels must be 2' };
        }

        const meta = {
            version: 3,
            amMode: 'relative',
            driverName: session.getAttribute('Creator'),
            driverComments: `${session.getAttribute('Name')} ${session.getAttribute('Description')}`,
        };
        const left = [];
        const right = [];
        let scriptTime = 0;
        let lastLeft = null;
        let lastRight = null;

        const tracksNode = directChild(session, 'Tracks');
        const tracks = tracksNode ? directChildren(tracksNode, 'Track') : [];
        for (const track of tracks) {
            const timeRaw = track.getAttribute('Time');
            if (timeRaw === null) refuse('Track has no Time');
            const time = parseNumberText(timeRaw);
            if (time === null) refuse('invalid Track Time');
            if (time <= 0) continue;

            const subtracksNode = directChild(track, 'Subtracks');
            const subtracks = subtracksNode ? directChildren(subtracksNode, 'Subtrack') : [];
            if (subtracks.length !== 2) refuse(`Track has ${subtracks.length} Subtracks; expected 2`);

            lastLeft = convertSubtrack(subtracks[0]);
            lastRight = convertSubtrack(subtracks[1]);
            left.push({ stamp: scriptTime, message: lastLeft });
            right.push({ stamp: scriptTime, message: lastRight });
            scriptTime += time * 1000;
        }

        if (lastLeft === null) return { ok: false, reason: 'no tracks to play' };
        left.push({ stamp: scriptTime, message: { ...lastLeft } });
        right.push({ stamp: scriptTime, message: { ...lastRight } });

        const script = { meta, left, right };
        const result = readScript(script);
        if (!result.ok) return { ok: false, reason: result.reason };
        return { ok: true, script };
    } catch (error) {
        if (error instanceof Refusal) return { ok: false, reason: error.message };
        // Not a bad file but a bug in the converter or the parser: logged with its stack,
        // so it is not mistaken for a refusal, and still refused, so a file never throws
        const log = globalThis.console;
        if (log && typeof log.error === 'function') {
            log.error('convertSS4: an unexpected error, refusing the file:', error);
        }
        return { ok: false, reason: 'SmartStim 4 file could not be read' };
    }
}
