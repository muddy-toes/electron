'use strict';

// Math.random, the same every run
function seededRandom(seed) {
    let s = seed >>> 0;
    return function () {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Values an untrusted JSON payload can carry, including the ones JSON drops or tools
// treat specially.
const NUMBERS = [0, -0, 1, -1, 0.5, -0.5, 10, 100, 1e308, -1e308, NaN, Infinity, -Infinity];
const STRINGS = [
    '',
    ' ',
    '0',
    '1',
    '-1',
    '10.5',
    '50',
    ' 25 ',
    '1e3',
    'abc',
    'fixed',
    'relative',
    'Fixed',
    '__proto__',
    'constructor',
    'toString',
];
const SPECIALS = [null, true, false];
const LEAVES = [...NUMBERS, ...STRINGS, ...SPECIALS];
const KEYS = [
    'fixed',
    'relative',
    'Fixed',
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'type',
    'depth',
    'freq',
    'amDepth',
    'amDepth2',
    'value',
    'x',
];

function pick(random, list) {
    return list[Math.min(list.length - 1, Math.floor(random() * list.length))];
}

// A random JSON-like value: leaves of every kind above, arrays and objects up to `depth`.
function arbitraryJson(random, depth = 3) {
    if (depth <= 0) return pick(random, LEAVES);
    const kind = random();
    if (kind < 0.55) return pick(random, LEAVES);
    if (kind < 0.8) {
        const length = Math.floor(random() * 4);
        const out = [];
        for (let i = 0; i < length; i++) out.push(arbitraryJson(random, depth - 1));
        return out;
    }
    const length = Math.floor(random() * 4);
    const out = {};
    for (let i = 0; i < length; i++) {
        const key = pick(random, KEYS);
        Object.defineProperty(out, key, {
            value: arbitraryJson(random, depth - 1),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return out;
}

function isContainer(value) {
    return value !== null && typeof value === 'object';
}

// Replaces one leaf of a JSON value with an arbitraryJson. Containers are changed in
// place; the value to use as the result is returned (a leaf is replaced outright).
function mutateLeaf(random, value) {
    if (!isContainer(value)) return arbitraryJson(random);
    if (Array.isArray(value)) {
        if (value.length === 0) return arbitraryJson(random);
        const index = Math.floor(random() * value.length);
        value[index] = mutateLeaf(random, value[index]);
        return value;
    }
    const keys = Object.keys(value);
    if (keys.length === 0) return arbitraryJson(random);
    const key = pick(random, keys);
    Object.defineProperty(value, key, {
        value: mutateLeaf(random, value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
    });
    return value;
}

module.exports = { arbitraryJson, mutateLeaf, seededRandom };
