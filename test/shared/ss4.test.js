'use strict';

// The one shared SmartStim 4 converter, field by field as the approved table decides,
// with a differential run against the two old converters and bounded behaviour on
// malformed input.
//
// Chrome's recorded results (test/fixtures/ss4-chrome/*.json and
// session_files/.ss4-chrome/*.json) are recorded later with a local dev server and
// Playwright in Chrome by tools/record-ss4-chrome.js. Until then the agreement test skips
// loudly rather than passing as 0 = 0.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { convertSS4 } = require('../../shared/ss4.js');
const { readScript } = require('../../shared/script-reader.js');
const { cleanChannelMessage } = require('../../server/message-limits.js');
const { seededRandom } = require('../helpers/arbitrary.js');

const ROOT = path.join(__dirname, '..', '..');
const DOM = new JSDOM('');
const DOMParserClass = DOM.window.DOMParser;
test.after(() => DOM.window.close());

const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'ss4-chrome');
const INPUTS = path.join(FIXTURES, 'inputs');
const REAL_DIR = path.join(ROOT, 'session_files');
const REAL_RESULTS = path.join(REAL_DIR, '.ss4-chrome');

const FIELDS = [
    'active',
    'volume',
    'freq',
    'rampRate',
    'rampTarget',
    'freqRampRate',
    'amType',
    'amDepth',
    'amFreq',
    'amType2',
    'amDepth2',
    'amFreq2',
    'fmType',
    'fmDepth',
    'fmFreq',
    'tOn',
    'tOff',
    'tAtt',
];

const DEFAULT_STEP = {
    active: true,
    volume: 25,
    freq: 600,
    rampRate: 0,
    rampTarget: 0,
    freqRampRate: 0,
    amType: 'none',
    amDepth: 0,
    amFreq: 0,
    amType2: 'none',
    amDepth2: 0,
    amFreq2: 0,
    fmType: 'none',
    fmDepth: 0,
    fmFreq: 0,
    tOn: 0.1,
    tOff: 0,
    tAtt: 0.1,
};

function session(tracks, attrs = 'Name="Test" Creator="Tester" Description="Setup" Channels="2"') {
    return `<Session ${attrs}><Tracks>${tracks}</Tracks></Session>`;
}

function subtrack(tags = '', index = 0) {
    return `<Subtrack Index="${index}">${tags}</Subtrack>`;
}

function track(subtracks, time = '10') {
    return `<Track Time="${time}"><Subtracks Length="${subtracks.length}">${subtracks.join('')}</Subtracks></Track>`;
}

function pair(left = '', right = '', time = '10') {
    return track([subtrack(left, 0), subtrack(right, 1)], time);
}

function convert(xml) {
    return convertSS4(xml, DOMParserClass);
}

function ok(xml) {
    const result = convert(xml);
    assert.equal(result.ok, true, result.reason);
    return result.script;
}

function refused(xml) {
    const result = convert(xml);
    assert.equal(result.ok, false, 'expected a refusal');
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0, 'a refusal has a reason');
    assert.equal('script' in result, false, 'a refusal is not partial');
    return result;
}

function msg(script, channel, index) {
    return script[channel][index].message;
}

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

// F14: cleanChannelMessage adds sessId: undefined, so delete it before comparing.
function assertCleans(message, label) {
    const expected = { ...message, amMode: 'relative' };
    const cleaned = cleanChannelMessage(expected, ['fixed', 'relative']);
    assert.ok(cleaned, `${label}: cleanChannelMessage accepts relative`);
    delete cleaned.sessId;
    assert.deepEqual(cleaned, expected, `${label}: cleanChannelMessage leaves the step unchanged`);
}

test('one test per table row', async (t) => {
    await t.test("row 1: an omitted tag on a later track takes SmartStim's default", () => {
        const script = ok(session(
            pair('<PAM_Act V="True" /><PAM_MD V="25" /><PAM_MF V="6" />') +
                pair('') +
                pair('<VolC V="0,004" />') +
                pair('<Vol V="0,8" />'),
        ));
        assert.deepEqual(
            [msg(script, 'left', 0).amType, msg(script, 'left', 0).amDepth, msg(script, 'left', 0).amFreq],
            ['sine', 25, 6],
        );
        assert.deepEqual(
            [msg(script, 'left', 1).amType, msg(script, 'left', 1).amDepth, msg(script, 'left', 1).amFreq],
            ['none', 0, 0],
        );
        assert.equal(msg(script, 'left', 1).volume, 25, 'track 2 with no Vol');
        assert.equal(msg(script, 'left', 1).freq, 600, 'track 2 with no BF');
        assert.equal(msg(script, 'left', 2).rampRate, 0.2);
        assert.equal(msg(script, 'left', 2).rampTarget, 50);
        assert.equal(msg(script, 'left', 3).rampRate, 0, 'no VolC after a VolC track');
        assert.equal(msg(script, 'left', 3).rampTarget, 0);
        assert.deepEqual(Object.keys(msg(script, 'left', 1)).sort(), [...FIELDS].sort(), 'every field each step');
    });

    await t.test("row 2: the first track and Relative's defaults", (t2) => {
        const script = ok(session(pair('')));
        assert.deepEqual(msg(script, 'left', 0), DEFAULT_STEP);
        assert.deepEqual(msg(script, 'right', 0), DEFAULT_STEP);
        assert.deepEqual(msg(script, 'left', 1), DEFAULT_STEP, 'the final end step repeats the defaults');

        const file = path.join(REAL_DIR, 'Joan_Vixen-Butterfly.SmrtStm4');
        if (!fs.existsSync(file)) {
            t2.skip(`SKIPPED, NOT PASSED: ${file} does not exist`);
            return;
        }
        const real = ok(fs.readFileSync(file, 'utf8'));
        assert.equal(msg(real, 'left', 0).volume, 25);
        assert.equal(msg(real, 'left', 0).freq, 600);
    });

    await t.test('row 3: every converted step carries active: true', () => {
        const script = ok(session(pair('') + pair('<Vol V="0,5" />')));
        for (const channel of ['left', 'right']) {
            for (const step of script[channel]) assert.equal(step.message.active, true);
        }
    });

    await t.test('row 4: Vol clamps to [0,1], scales x100 and halves', () => {
        const script = ok(session(
            pair('<Vol V="0,887" />') +
                pair('<Vol V="1,8" />') +
                pair('<Vol V="-0,2" />') +
                pair(''),
        ));
        assert.equal(msg(script, 'left', 0).volume, 44.35);
        assert.equal(msg(script, 'left', 1).volume, 50);
        assert.equal(msg(script, 'left', 2).volume, 0);
        assert.equal(msg(script, 'left', 3).volume, 25);
    });

    await t.test('row 5: VolC sets the rate and target, negative ramping down', () => {
        const script = ok(session(
            pair('<VolC V="0,0008" />') +
                pair('<VolC V="-0,01" />') +
                pair('<VolC V="0,4" />') +
                pair('') +
                pair('<VolC V="0" />'),
        ));
        assert.deepEqual([msg(script, 'left', 0).rampRate, msg(script, 'left', 0).rampTarget], [0.04, 50]);
        assert.deepEqual([msg(script, 'left', 1).rampRate, msg(script, 'left', 1).rampTarget], [0.5, 0]);
        assert.deepEqual([msg(script, 'left', 2).rampRate, msg(script, 'left', 2).rampTarget], [10, 50]);
        assert.deepEqual([msg(script, 'left', 3).rampRate, msg(script, 'left', 3).rampTarget], [0, 0]);
        assert.deepEqual([msg(script, 'left', 4).rampRate, msg(script, 'left', 4).rampTarget], [0, 0]);
    });

    await t.test('row 6: BF and BFC clamp and scale', () => {
        const script = ok(session(
            pair('<BF V="6000" /><BFC V="1" />') +
                pair('<BF V="0" /><BFC V="-1,5" />') +
                pair('<BFC V="10" />') +
                pair(''),
        ));
        assert.equal(msg(script, 'left', 0).freq, 3000);
        assert.equal(msg(script, 'left', 0).freqRampRate, 0.1);
        assert.equal(msg(script, 'left', 1).freq, 10);
        assert.equal(msg(script, 'left', 1).freqRampRate, -0.15);
        assert.equal(msg(script, 'left', 2).freq, 600);
        assert.equal(msg(script, 'left', 2).freqRampRate, 1);
        assert.equal(msg(script, 'left', 3).freq, 600);
        assert.equal(msg(script, 'left', 3).freqRampRate, 0);
    });

    await t.test('row 7: FM gated by BFM_Act, its sign kept, its size bounded by BF and 1000', () => {
        const script = ok(session(
            pair('<BF V="380,1" /><BFM_Act V="True" /><BFM_MD V="-380" /><BFM_MF V="6" />') +
                pair('<BFM_Act V="True" /><BFM_MF V="6" />') +
                pair('<BFM_MD V="-380" /><BFM_MF V="6" />') +
                pair('<BF V="300" /><BFM_Act V="True" /><BFM_MD V="700" />') +
                pair('<BF V="300" /><BFM_Act V="True" /><BFM_MD V="-700" />') +
                pair('<BF V="1528" /><BFM_Act V="True" /><BFM_MD V="1528" />') +
                pair('<BF V="1528" /><BFM_Act V="True" /><BFM_MD V="-1528" />'),
        ));
        assert.deepEqual(
            [msg(script, 'left', 0).fmType, msg(script, 'left', 0).fmDepth, msg(script, 'left', 0).fmFreq],
            ['sine', -380, 6],
        );
        assert.deepEqual([msg(script, 'left', 1).fmType, msg(script, 'left', 1).fmDepth], ['sine', 0]);
        assert.equal(msg(script, 'left', 2).fmType, 'none');
        assert.equal(msg(script, 'left', 3).fmDepth, 300);
        assert.equal(msg(script, 'left', 4).fmDepth, -300);
        assert.equal(msg(script, 'left', 5).fmDepth, 1000);
        assert.equal(msg(script, 'left', 6).fmDepth, -1000);
    });

    await t.test('row 8: patterns come only from *_Act', () => {
        const script = ok(session(
            pair('<PAM_Act V="True" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="Saw" Length="360" />') +
                pair('<PAM_Pattern Type="Saw" Length="360" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="Square" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="BiPolar" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="UniPolar" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="SineSquare10" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="SineSquare90" />') +
                pair('<PAM_Act V="True" /><PAM_Pattern><Point I="0" V="1" /></PAM_Pattern>') +
                pair('<PAM_Act V="True" /><PAM_Pattern Type="Bogus" />'),
        ));
        const types = script.left.slice(0, 10).map((step) => step.message.amType);
        assert.deepEqual(types, [
            'sine',
            'sawtooth',
            'none',
            'square',
            'square',
            'square',
            'square',
            'sine',
            'sine',
            'sine',
        ]);
    });

    await t.test('row 9: AM gated by *_Act, signed depth kept, frequency clamped', () => {
        const script = ok(session(
            pair('<PAM_Act V="True" /><PAM_MD V="-25" /><PAM_MF V="6" />') +
                pair('<PAM_Act V="True" /><PAM_MD V="-120" /><PAM_MF V="6" />') +
                pair('<PAM_Act V="True" /><PAM_MF V="1783,62" />') +
                pair('<PAM_MD V="-25" /><PAM_MF V="6" />') +
                pair('<PAM_Act V="True" /><PAM_MF V="6" />') +
                pair('<SAM_Act V="True" /><SAM_MD V="-30" /><SAM_MF V="4" />'),
        ));
        assert.deepEqual(
            [msg(script, 'left', 0).amType, msg(script, 'left', 0).amDepth, msg(script, 'left', 0).amFreq],
            ['sine', -25, 6],
        );
        assert.equal(msg(script, 'left', 1).amDepth, -100);
        assert.equal(msg(script, 'left', 2).amFreq, 100);
        assert.equal(msg(script, 'left', 3).amType, 'none');
        assert.equal(msg(script, 'left', 4).amDepth, 0, 'Act and MF but no MD is silent AM');
        assert.deepEqual(
            [msg(script, 'left', 5).amType2, msg(script, 'left', 5).amDepth2, msg(script, 'left', 5).amFreq2],
            ['sine', -30, 4],
        );
    });

    await t.test('row 10: TOn, TOff and TAtt clamp per channel', () => {
        const script = ok(session(
            pair('<TOn V="80" />') +
                pair('<TOn V="80" /><TAtt V="60" />') +
                pair('') +
                track([subtrack('<TOn V="2" />', 0), subtrack('<TOn V="3" />', 1)]) +
                track([subtrack('<TOn V="2" /><TAtt V="5" />', 0), subtrack('', 1)]),
        ));
        assert.equal(msg(script, 'left', 0).tOn, 60);
        assert.equal(msg(script, 'left', 1).tAtt, 60);
        assert.deepEqual(
            [msg(script, 'left', 2).tOn, msg(script, 'left', 2).tOff, msg(script, 'left', 2).tAtt],
            [0.1, 0, 0.1],
        );
        assert.deepEqual([msg(script, 'left', 3).tOn, msg(script, 'right', 3).tOn], [2, 3]);
        assert.equal(msg(script, 'left', 4).tAtt, 2, 'TAtt is capped by TOn');
    });

    await t.test('row 11: tracks are back to back and the last plays in full', () => {
        const script = ok(session(
            pair('<Vol V="0,2" />', '', '120') + pair('<Vol V="0,4" />', '', '5,2') + pair('<Vol V="0,6" />', '', '60'),
        ));
        assert.deepEqual(script.left.map((step) => step.stamp), [0, 120000, 125200, 185200]);
        assert.deepEqual(script.right.map((step) => step.stamp), [0, 120000, 125200, 185200]);
        assert.deepEqual(script.left[3].message, script.left[2].message, 'end step repeats last track');
        assert.deepEqual(script.right[3].message, script.right[2].message);
        refused(session(pair('', '', 'abc')));
        refused(
            `<Session Channels="2"><Tracks><Track><Subtracks Length="2"><Subtrack /><Subtrack /></Subtracks></Track></Tracks></Session>`,
        );
        const skipped = ok(session(pair('<Vol V="0,2" />', '', '0') + pair('<Vol V="0,4" />', '', '5')));
        assert.deepEqual(skipped.left.map((step) => step.stamp), [0, 5000]);
        assert.equal(msg(skipped, 'left', 0).volume, 20, 'the Time <= 0 track is skipped');
    });

    await t.test('row 12: subtrack document order wins, nesting is ignored, other counts refuse', () => {
        const outOfOrder = ok(`<Session Channels="2"><Tracks><Track Time="1"><Subtracks Length="2">
            <Subtrack Index="1"><Vol V="0,2" /></Subtrack>
            <Subtrack Index="0"><Vol V="0,8" /></Subtrack>
        </Subtracks></Track></Tracks></Session>`);
        assert.equal(msg(outOfOrder, 'left', 0).volume, 10);
        assert.equal(msg(outOfOrder, 'right', 0).volume, 40);

        const nested = ok(session(pair(
            `<Vol V="0,2" /><Track Time="999"><Subtracks Length="2"><Subtrack><Vol V="0,9" /></Subtrack><Subtrack /></Subtracks></Track>`,
        )));
        assert.equal(nested.left.length, 2, 'only one track plus its end step');
        assert.equal(msg(nested, 'left', 0).volume, 10);

        refused(session(track([subtrack('<Vol V="0,5" />', 0)], '1')));
        refused(session(track([subtrack('', 0), subtrack('', 1), subtrack('', 2)], '1')));
        refused('<Session Channels="1"><Tracks></Tracks></Session>');
        refused('<Session><Tracks></Tracks></Session>');
    });

    await t.test('row 13: number and boolean syntax is strict', () => {
        const parsed = ok(session(pair('<Vol V="0,887" /><TOn V="1.5" /><PAM_Act V="true" />')));
        assert.equal(msg(parsed, 'left', 0).volume, 44.35);
        assert.equal(msg(parsed, 'left', 0).tOn, 1.5);
        assert.equal(msg(parsed, 'left', 0).amType, 'sine');
        const falseCase = ok(session(pair('<PAM_Act V="FALSE" />')));
        assert.equal(msg(falseCase, 'left', 0).amType, 'none');

        refused(session(pair('<Vol V="1,2,3" />')));
        refused(session(pair('<Vol V="1e400" />')));
        refused(session(pair('<Vol />')));
        refused(session(pair('<PAM_Act V="yes" />')));
        refused(session(pair('<TOn V="NaN" />')));
        refused(session(pair('<BF V="-1e999" />')));
    });

    // Row 13 amended (2026-12-24): exponents and leading-dot decimals parse as .NET
    // double.Parse does; real TJ-Progasm mod VolC values use them.
    await t.test('row 13 (amended): exponents, leading-dot decimals and surrounding whitespace parse', () => {
        const exponent = ok(session(pair('<VolC V="5E-05" />')));
        assert.equal(msg(exponent, 'left', 0).rampRate, 0.0025, 'VolC 5E-05: 0.00005 x 100, halved');
        assert.equal(msg(exponent, 'left', 0).rampTarget, 50, 'a rising VolC targets 100, halved');

        const clamped = ok(session(pair('<Vol V="1e5" /><PAM_Act V="True" /><PAM_MF V="1e5" /><BF V="1E+5" />')));
        assert.equal(msg(clamped, 'left', 0).volume, 50, 'Vol 1e5 clamps to 1, halved');
        assert.equal(msg(clamped, 'left', 0).amFreq, 100);
        assert.equal(msg(clamped, 'left', 0).freq, 3000);

        for (const text of [',5', '.5', ' 0,5 ', ' .5', '0,5 ', '+,5', '5e-1', '0.05E1']) {
            const script = ok(session(pair(`<Vol V="${text}" />`)));
            assert.equal(msg(script, 'left', 0).volume, 25, `Vol "${text}" is 0.5`);
        }
        const negative = ok(session(pair('<PAM_Act V="True" /><PAM_MD V="-.25E2" /><PAM_MF V="6" />')));
        assert.equal(msg(negative, 'left', 0).amDepth, -25);
        const time = ok(session(pair('', '', ' 1,5E1 ')));
        assert.deepEqual(time.left.map((step) => step.stamp), [0, 15000]);

        refused(session(pair('<Vol V="1e" />')));
        refused(session(pair('<Vol V="e5" />')));
        refused(session(pair('<Vol V="." />')));
        refused(session(pair('<Vol V="0x10" />')));
        refused(session(pair('<Vol V="Infinity" />')));
    });

    await t.test('row 14: metadata maps as today and every other tag is ignored', () => {
        const script = ok(session(
            pair(
                `<Vol V="0,4" /><PAM_Act V="True" /><PAM_MD V="20" /><PAM_MF V="2" />
                 <PAM_MDC V="5" /><SAM_MDC V="5" /><BFM_MDC V="5" /><BFM_MFC V="5" />
                 <PAM_PS V="10" /><BF_Pattern Type="Saw" /><TOffset V="1" />
                 <PAM_C_Min V="1" /><PAM_C_Max V="2" />`,
            ),
            `Name="Slow" Creator="Alice" Description="Blend" Creation="01/02/2003 04:05:06"
             Modification="02/02/2003 04:05:06" Channels="2"`,
        ));
        assert.deepEqual(script.meta, {
            version: 3,
            amMode: 'relative',
            driverName: 'Alice',
            driverComments: 'Slow Blend',
        });
        assert.deepEqual(Object.keys(msg(script, 'left', 0)).sort(), [...FIELDS].sort());
        assert.equal(msg(script, 'left', 0).volume, 20);
        assert.equal(msg(script, 'left', 0).amDepth, 20);
    });
});

test('halving after clamping to SmartStim ranges', () => {
    const script = ok(session(
        pair('<Vol V="1,8" />') +
            pair('<Vol V="-0,2" />') +
            pair('<VolC V="0,4" />') +
            pair('<VolC V="-0,4" />'),
    ));
    assert.equal(msg(script, 'left', 0).volume, 50, 'Vol 1.8 is clamped to 1, then x100 / 2: not 90');
    assert.equal(msg(script, 'left', 1).volume, 0);
    assert.equal(msg(script, 'left', 2).rampRate, 10, '0.4 x100 / 2 = 20, then clamped to 10, not 5');
    assert.equal(msg(script, 'left', 2).rampTarget, 50);
    assert.equal(msg(script, 'left', 3).rampRate, 10);
    assert.equal(msg(script, 'left', 3).rampTarget, 0);
});

test(
    'an SmartStim 4 file converts to a script: volumes halved, ramps to the table targets, tracks back to back',
    () => {
        const ss4 = `<?xml version="1.0"?>
        <Session Creator="Someone" Name="Slow" Description="build" Channels="2">
          <Tracks>
          <Track Time="2,5">
            <Subtracks Length="2">
            <Subtrack Index="0"><Vol V="0,4"/><BF V="800"/><VolC V="0,1"/><TOn V="1"/><TOff V="0,5"/><TAtt V="0,2"/><PAM_MD V="0"/><PAM_MF V="0"/></Subtrack>
            <Subtrack Index="1"><Vol V="0,2"/><BF V="1200"/><VolC V="-0,1"/><PAM_MD V="-30"/><PAM_MF V="2"/></Subtrack>
            </Subtracks>
          </Track>
          <Track Time="1">
            <Subtracks Length="2">
            <Subtrack Index="0"><Vol V="0,6"/></Subtrack>
            <Subtrack Index="1"><BF V="1000"/></Subtrack>
            </Subtracks>
          </Track>
          </Tracks>
        </Session>`;
        const dom = new JSDOM('');
        try {
            const result = convertSS4(ss4, dom.window.DOMParser);
            assert.equal(result.ok, true, result.reason);
            const script = result.script;
            // Table row 14 (output): metadata maps as before, version 3 and amMode relative.
            assert.deepEqual(script.meta, {
                version: 3,
                amMode: 'relative',
                driverName: 'Someone',
                driverComments: 'Slow build',
            });
            // Table row 11: tracks play back to back, plus the final end step, with no 1 s gap.
            assert.equal(script.left.length, 3);
            assert.deepEqual(script.left.map((s) => s.stamp), [0, 2500, 3500]);

            const [left, right] = [script.left[0].message, script.right[0].message];
            // Table row 4: Vol 0,4 is clamped, x100 and halved to 20.
            assert.equal(left.volume, 20);
            assert.equal(left.freq, 800);
            // Table row 5: VolC 0,1 is x100, halved and targets 50, not 0.1 and 100.
            assert.equal(left.rampRate, 5);
            assert.equal(left.rampTarget, 50);
            assert.deepEqual([left.tOn, left.tOff, left.tAtt], [1, 0.5, 0.2]);
            // Table row 8: no PAM_Act leaves the AM off rather than inferred.
            assert.equal(left.amType, 'none');

            // Table row 5: negative VolC ramps down to 0 at the halved rate.
            assert.equal(right.rampRate, 5);
            assert.equal(right.rampTarget, 0);
            // Table row 9: PAM_MD -30 keeps its sign in Relative, now -30 not 30.
            assert.equal(right.amDepth, -30);
            // Table row 8: PAM_MD and PAM_MF without PAM_Act leave AM off, not sine.
            assert.equal(right.amType, 'none');

            // Table row 4: Vol 0,6 on the second track is halved to 30, not 60; row 1: BF absent -> 600.
            assert.equal(script.left[1].message.volume, 30);
            assert.equal(script.left[1].message.freq, 600);
            assert.equal(script.right[1].message.freq, 1000);
            // Table row 1: an omitted Vol on the second track takes the default 25, not undefined.
            assert.equal(script.right[1].message.volume, 25);
            // Table row 11: the final end step repeats the last track's state at the total time.
            assert.deepEqual(script.left[2].message, script.left[1].message);
        } finally {
            dom.window.close();
        }
    },
);

test('negative AM and FM depths are kept (bead electrondev-8ss); every step is active', () => {
    const script = ok(session(
        pair(
            '<PAM_Act V="True" /><PAM_MD V="-25" /><PAM_MF V="6" /><SAM_Act V="True" /><SAM_MD V="-30" /><SAM_MF V="4" />',
        ) +
            pair('<BF V="500" /><BFM_Act V="True" /><BFM_MD V="-380" /><BFM_MF V="6" />'),
    ));
    assert.equal(msg(script, 'left', 0).amDepth, -25);
    assert.equal(msg(script, 'left', 0).amDepth2, -30);
    assert.equal(msg(script, 'left', 1).fmDepth, -380, 'FM depth keeps its sign');
    for (const channel of ['left', 'right']) {
        for (const step of script[channel]) {
            assert.equal(step.message.active, true);
        }
    }
});

// The table's differences from the old converters, by row and field. Everything else the
// differential test expects to match once the old output is read at absolute stamps and
// halved scale.
const DIFFERS = {
    browser: {
        1: [
            'amType',
            'amDepth',
            'amFreq',
            'amType2',
            'amDepth2',
            'amFreq2',
            'fmType',
            'fmDepth',
            'fmFreq',
            'volume',
            'freq',
            'rampRate',
            'rampTarget',
            'tAtt',
        ],
        2: ['volume', 'freq'],
        3: ['active'],
        5: ['rampRate', 'rampTarget'],
        6: ['freqRampRate'],
        7: ['fmType', 'fmDepth', 'fmFreq'],
        8: ['amType', 'amType2', 'fmType'],
        9: ['amDepth', 'amDepth2', 'amFreq', 'amFreq2', 'amType', 'amType2'],
        10: ['tAtt'],
        11: ['stamp'],
    },
    server: {
        1: ['volume', 'freq', 'amDepth', 'amDepth2', 'fmDepth', 'fmFreq', 'rampRate', 'rampTarget', 'freqRampRate'],
        2: ['volume', 'freq'],
        5: ['rampRate', 'rampTarget'],
        6: ['freqRampRate'],
        7: ['fmType', 'fmDepth', 'fmFreq'],
        8: ['amType', 'amType2', 'fmType'],
        9: ['amDepth', 'amDepth2', 'amFreq', 'amFreq2', 'amType', 'amType2'],
        11: ['stamp'],
    },
};

function allowedDiff(source, row, field) {
    return DIFFERS[source][row].includes(field);
}

function loadLegacyBrowser() {
    const source = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'legacy', 'ss4.js'), 'utf8')
        .replace('export function convertSS4ToElectron', 'function convertSS4ToElectron');
    const factory = new Function('DOMParser', `${source}\nreturn convertSS4ToElectron;`);
    return factory(DOMParserClass);
}

function loadLegacyServer() {
    const source = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'legacy', 'playlist-driver.js'), 'utf8');
    const legacyRequire = (specifier) =>
        specifier.startsWith('.') ? require(path.resolve(ROOT, 'server', specifier)) : require(specifier);
    const module = { exports: {} };
    new Function('require', 'module', 'exports', source)(legacyRequire, module, module.exports);
    const Legacy = module.exports;
    const fake = {
        getSubtrackValue: Legacy.prototype.getSubtrackValue,
        convertSS4Step: Legacy.prototype.convertSS4Step,
    };
    return (xml) => Legacy.prototype.convertSS4ToElectron.call(fake, xml);
}

function directChild(node, name) {
    if (!node) return null;
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && (child.localName || child.nodeName) === name) return child;
    }
    return null;
}

function directChildren(node, name) {
    const out = [];
    if (!node) return out;
    for (let child = node.firstChild; child; child = child.nextSibling) {
        if (child.nodeType === 1 && (child.localName || child.nodeName) === name) out.push(child);
    }
    return out;
}

function trackTimes(xml) {
    const doc = new DOMParserClass().parseFromString(xml, 'text/xml');
    const tracks = directChild(doc.documentElement, 'Tracks');
    return directChildren(tracks, 'Track').map((trackNode) => {
        const raw = trackNode.getAttribute('Time');
        return Number(raw.replace(',', '.'));
    });
}

function checkAllowed(source, row, field, actual, expected, label) {
    if (Object.is(actual, expected)) return;
    assert.ok(
        allowedDiff(source, row, field),
        `${label}: ${source} row ${row} ${field}: new ${JSON.stringify(actual)} vs old-based ${
            JSON.stringify(expected)
        }`,
    );
}

function compareBrowser(newMsg, old, label) {
    if (!('amType' in old)) {
        if (!Object.is(newMsg.amType, 'none')) checkAllowed('browser', 8, 'amType', newMsg.amType, 'none', label);
    } else if (!Object.is(newMsg.amType, old.amType)) {
        checkAllowed('browser', 8, 'amType', newMsg.amType, old.amType, label);
    }
    if (!('amType2' in old)) {
        if (!Object.is(newMsg.amType2, 'none')) {
            checkAllowed('browser', 8, 'amType2', newMsg.amType2, 'none', label);
        }
    } else if (!Object.is(newMsg.amType2, old.amType2)) {
        checkAllowed('browser', 8, 'amType2', newMsg.amType2, old.amType2, label);
    }
    if (!('amDepth' in old)) {
        checkAllowed('browser', 1, 'amDepth', newMsg.amDepth, 0, label);
    } else {
        assert.equal(Math.abs(newMsg.amDepth), clamp(Math.abs(old.amDepth), 0, 100), `${label}: |amDepth|`);
    }
    if (!('amDepth2' in old)) {
        checkAllowed('browser', 1, 'amDepth2', newMsg.amDepth2, 0, label);
    } else {
        assert.equal(
            Math.abs(newMsg.amDepth2),
            clamp(Math.abs(old.amDepth2), 0, 100),
            `${label}: |amDepth2|`,
        );
    }
    if (!('amFreq' in old)) {
        checkAllowed('browser', 1, 'amFreq', newMsg.amFreq, 0, label);
    } else {
        assert.equal(newMsg.amFreq, clamp(old.amFreq, 0, 100), `${label}: amFreq`);
    }
    if (!('amFreq2' in old)) {
        checkAllowed('browser', 1, 'amFreq2', newMsg.amFreq2, 0, label);
    } else {
        assert.equal(newMsg.amFreq2, clamp(old.amFreq2, 0, 100), `${label}: amFreq2`);
    }
    if (!('fmType' in old)) {
        if (!Object.is(newMsg.fmType, 'none')) checkAllowed('browser', 7, 'fmType', newMsg.fmType, 'none', label);
    } else if (!Object.is(newMsg.fmType, old.fmType)) {
        checkAllowed('browser', 7, 'fmType', newMsg.fmType, old.fmType, label);
    }
    if (!('fmDepth' in old)) {
        checkAllowed('browser', 1, 'fmDepth', newMsg.fmDepth, 0, label);
    } else {
        const smartBf = clamp('freq' in old ? old.freq : 600, 0, 6000);
        // The old converters dropped BFM_MD's sign; the new one keeps it (row 7)
        const expected = clamp(Math.abs(old.fmDepth), 0, Math.min(1000, smartBf));
        assert.equal(Math.abs(newMsg.fmDepth), expected, `${label}: |fmDepth|`);
    }
    if (!('fmFreq' in old)) {
        checkAllowed('browser', 1, 'fmFreq', newMsg.fmFreq, 0, label);
    } else {
        assert.equal(newMsg.fmFreq, clamp(old.fmFreq, 0, 100), `${label}: fmFreq`);
    }
    if (!('volume' in old)) {
        checkAllowed('browser', 1, 'volume', newMsg.volume, 25, label);
    } else {
        assert.equal(newMsg.volume, clamp(old.volume, 0, 100) / 2, `${label}: volume`);
    }
    if (!('freq' in old)) {
        checkAllowed('browser', 1, 'freq', newMsg.freq, 600, label);
    } else {
        assert.equal(newMsg.freq, clamp(old.freq, 10, 3000), `${label}: freq`);
    }
    if (!('rampRate' in old)) {
        checkAllowed('browser', 1, 'rampRate', newMsg.rampRate, 0, label);
        checkAllowed('browser', 1, 'rampTarget', newMsg.rampTarget, 0, label);
    } else {
        assert.equal(newMsg.rampRate, Math.min(10, Math.abs(old.rampRate) / 2), `${label}: rampRate`);
        assert.equal(newMsg.rampTarget, old.rampRate > 0 ? 50 : 0, `${label}: rampTarget`);
    }
    if (!('freqRampRate' in old)) {
        checkAllowed('browser', 1, 'freqRampRate', newMsg.freqRampRate, 0, label);
    } else {
        assert.equal(newMsg.freqRampRate, clamp(old.freqRampRate / 10, -10, 10), `${label}: freqRampRate`);
    }
    if (!('tOn' in old)) {
        checkAllowed('browser', 1, 'tOn', newMsg.tOn, 0.1, label);
    } else {
        assert.equal(newMsg.tOn, clamp(old.tOn, 0, 60), `${label}: tOn`);
    }
    if (!('tOff' in old)) {
        checkAllowed('browser', 1, 'tOff', newMsg.tOff, 0, label);
    } else {
        assert.equal(newMsg.tOff, clamp(old.tOff, 0, 60), `${label}: tOff`);
    }
    if (!('tAtt' in old)) {
        assert.equal(newMsg.tAtt, Math.min(0.1, newMsg.tOn), `${label}: tAtt default`);
    } else {
        assert.equal(newMsg.tAtt, clamp(old.tAtt, 0, newMsg.tOn), `${label}: tAtt`);
    }
}

function compareServer(newMsg, old, label) {
    for (const [key, row] of [['amType', 8], ['amType2', 8], ['fmType', 7]]) {
        if (!Object.is(newMsg[key], old[key])) {
            checkAllowed('server', row, key, newMsg[key], old[key], label);
        }
    }
    for (const key of ['amDepth', 'amDepth2']) {
        const oldDepth = Math.abs(old[key]);
        if (oldDepth === 10 && (newMsg[key] === 0 || Math.abs(newMsg[key]) === 10)) continue;
        assert.equal(Math.abs(newMsg[key]), clamp(oldDepth, 0, 100), `${label}: |${key}|`);
    }
    for (const key of ['amFreq', 'amFreq2', 'fmFreq']) {
        assert.equal(newMsg[key], clamp(old[key], 0, 100), `${label}: ${key}`);
    }
    {
        const smartBf = clamp('freq' in old ? old.freq : 600, 0, 6000);
        const cap = Math.min(1000, smartBf);
        if (old.fmDepth === 10 && newMsg.fmDepth === 0) {
            assert.ok(allowedDiff('server', 1, 'fmDepth'));
        } else {
            assert.equal(Math.abs(newMsg.fmDepth), clamp(Math.abs(old.fmDepth), 0, cap), `${label}: |fmDepth|`);
        }
    }
    if (!('volume' in old)) {
        checkAllowed('server', 1, 'volume', newMsg.volume, 25, label);
    } else {
        assert.equal(newMsg.volume, clamp(old.volume, 0, 100) / 2, `${label}: volume`);
    }
    if (!('freq' in old)) {
        checkAllowed('server', 1, 'freq', newMsg.freq, 600, label);
    } else {
        assert.equal(newMsg.freq, clamp(old.freq, 10, 3000), `${label}: freq`);
    }
    const rawRate = old.rampRate;
    assert.equal(newMsg.rampRate, Math.min(10, Math.abs(rawRate) * 50), `${label}: rampRate`);
    assert.equal(newMsg.rampTarget, rawRate > 0 ? 50 : 0, `${label}: rampTarget`);
    if ('rampTarget' in old) {
        assert.equal(newMsg.rampTarget, old.rampTarget / 2, `${label}: rampTarget old halved`);
    }
    assert.equal(newMsg.freqRampRate, clamp(old.freqRampRate / 10, -10, 10), `${label}: freqRampRate`);
    assert.equal(newMsg.tOn, clamp(old.tOn, 0, 60), `${label}: tOn`);
    assert.equal(newMsg.tOff, clamp(old.tOff, 0, 60), `${label}: tOff`);
    assert.equal(newMsg.tAtt, clamp(old.tAtt, 0, newMsg.tOn), `${label}: tAtt`);
    assert.equal(newMsg.active, true);
}

function differential(xml, label, browserConvert, serverConvert) {
    const newResult = convert(xml);
    assert.equal(newResult.ok, true, `${label}: converts (${newResult.reason})`);
    const newScript = newResult.script;
    const times = trackTimes(xml);
    const valid = [];
    let newStart = 0;
    let oldStart = 0;
    for (let index = 0; index < times.length; index++) {
        const time = times[index];
        if (!(time > 0)) continue;
        valid.push({ index, newStamp: newStart, oldStamp: oldStart });
        newStart += time * 1000;
        oldStart += time * 1000 + 1000;
    }

    const oldBrowser = browserConvert(xml);
    const oldServer = serverConvert(xml);
    assert.equal(newScript.meta.version, 3);
    assert.equal(newScript.meta.amMode, 'relative');
    assert.equal(newScript.meta.driverName, oldBrowser.meta.driverName);
    assert.equal(newScript.meta.driverComments, oldBrowser.meta.driverComments);
    assert.equal(newScript.meta.driverName, oldServer.meta.driverName);
    assert.equal(newScript.meta.driverComments, oldServer.meta.driverComments);

    for (const channel of ['left', 'right']) {
        const steps = newScript[channel];
        assert.equal(steps.length, valid.length + 1, `${label} ${channel}: steps plus end step`);
        for (let k = 0; k < valid.length; k++) {
            assert.equal(steps[k].stamp, valid[k].newStamp, `${label} ${channel} track ${valid[k].index}: stamp`);
        }
        if (valid.length > 0) {
            const last = steps[steps.length - 1];
            assert.equal(last.stamp, newStart, `${label} ${channel}: end stamp`);
            assert.deepEqual(
                last.message,
                steps[steps.length - 2].message,
                `${label} ${channel}: end repeats the last track`,
            );
        }

        const browserByStamp = new Map((oldBrowser[channel] || []).map((step) => [step.stamp, step.message]));
        const serverByStamp = new Map((oldServer[channel] || []).map((step) => [step.stamp, step.message]));
        for (let k = 0; k < valid.length; k++) {
            const v = valid[k];
            const where = `${label} ${channel} track ${v.index}`;
            const newMsg = steps[k].message;
            assertCleans(newMsg, where);
            const oldB = browserByStamp.get(v.oldStamp);
            const oldS = serverByStamp.get(v.oldStamp);
            assert.ok(oldS, `${where}: old server has a step`);
            if (!oldB) {
                assert.deepEqual(newMsg, DEFAULT_STEP, `${where}: browser omitted an empty subtrack`);
            } else {
                compareBrowser(newMsg, oldB, where);
            }
            compareServer(newMsg, oldS, where);
        }
    }
    assert.equal(readScript(newScript).ok, true, `${label}: readScript accepts the script`);
}

const craftedDifferentialFiles = ['basic.SmrtStm4', 'defaults.SmrtStm4', 'patterns.SmrtStm4'];

test(
    'differential: the old converters over the real files, differing only where the table says',
    { timeout: 120000 },
    async (t) => {
        const browserConvert = loadLegacyBrowser();
        const serverConvert = loadLegacyServer();

        await t.test('crafted files', () => {
            for (const name of craftedDifferentialFiles) {
                const file = path.join(INPUTS, name);
                differential(fs.readFileSync(file, 'utf8'), `crafted ${name}`, browserConvert, serverConvert);
            }
        });

        await t.test('session_files/*.SmrtStm4', (t2) => {
            if (!fs.existsSync(REAL_DIR)) {
                t2.skip(`SKIPPED, NOT PASSED: ${REAL_DIR} does not exist`);
                return;
            }
            const files = fs.readdirSync(REAL_DIR).filter((name) => /\.SmrtStm4$/i.test(name)).sort();
            if (files.length === 0) {
                t2.skip(`SKIPPED, NOT PASSED: ${REAL_DIR} has no .SmrtStm4 files`);
                return;
            }
            for (const name of files) {
                differential(
                    fs.readFileSync(path.join(REAL_DIR, name), 'utf8'),
                    name,
                    browserConvert,
                    serverConvert,
                );
            }
            assert.ok(files.length > 0);
        });
    },
);

function listJson(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
}

test("jsdom agrees with Chrome's recorded results", async (t) => {
    await t.test('crafted inputs', (t2) => {
        const results = listJson(FIXTURES).filter((name) => !fs.statSync(path.join(FIXTURES, name)).isDirectory());
        if (results.length === 0) {
            t2.skip(`SKIPPED, NOT PASSED: no recorded Chrome results in ${FIXTURES}`);
            return;
        }
        const inputs = fs.readdirSync(INPUTS).filter((name) => /\.(SmrtStm4|ss4|xml)$/i.test(name)).sort();
        assert.ok(inputs.length > 0, 'crafted inputs exist');
        for (const name of inputs) {
            const base = name.replace(/\.(SmrtStm4|ss4|xml)$/i, '');
            const resultFile = path.join(FIXTURES, `${base}.json`);
            assert.ok(fs.existsSync(resultFile), `missing recorded Chrome result for ${name}`);
            const recorded = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
            const actual = convert(fs.readFileSync(path.join(INPUTS, name), 'utf8'));
            assert.deepEqual(actual, recorded, `jsdom differs from Chrome for ${name}`);
        }
    });

    await t.test('session_files real files', (t2) => {
        if (!fs.existsSync(REAL_RESULTS)) {
            t2.skip(`SKIPPED, NOT PASSED: no recorded Chrome results in ${REAL_RESULTS}`);
            return;
        }
        const results = listJson(REAL_RESULTS);
        if (results.length === 0) {
            t2.skip(`SKIPPED, NOT PASSED: no recorded Chrome results in ${REAL_RESULTS}`);
            return;
        }
        if (!fs.existsSync(REAL_DIR)) {
            t2.skip(`SKIPPED, NOT PASSED: ${REAL_DIR} does not exist`);
            return;
        }
        const files = fs.readdirSync(REAL_DIR).filter((name) => /\.SmrtStm4$/i.test(name)).sort();
        for (const name of files) {
            const base = name.replace(/\.SmrtStm4$/i, '');
            const resultFile = path.join(REAL_RESULTS, `${base}.json`);
            assert.ok(fs.existsSync(resultFile), `missing recorded Chrome result for ${name}`);
            const recorded = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
            const actual = convert(fs.readFileSync(path.join(REAL_DIR, name), 'utf8'));
            assert.deepEqual(actual, recorded, `jsdom differs from Chrome for ${name}`);
        }
    });
});

test('malformed XML: a refusal or finite in-range values, never an exception', async (t) => {
    const assertStepSafe = (step, label) => {
        const message = step.message;
        for (const key of FIELDS) {
            if (key === 'active' || key === 'amType' || key === 'amType2' || key === 'fmType') continue;
            assert.equal(typeof message[key], 'number', `${label}: ${key} is a number`);
            assert.ok(Number.isFinite(message[key]), `${label}: ${key} is finite`);
        }
        assert.equal(message.active, true, `${label}: active`);
        assertCleans(message, label);
    };

    const cases = [
        `<Session Channels="2"><Tracks><Track Time="1"><Subtracks Length="2"><Subtrack><Vol /></Subtrack><Subtrack /></Subtracks></Track></Tracks></Session>`,
        session(pair('<Vol V="1,2,3" />')),
        session(pair('<Vol V="1e999" />')),
        session(pair('<Vol V="NaN" />')),
        session(pair('<TOn V="NaN" />')),
        session(pair('<BF V="1e400" />')),
        session(pair('<PAM_Act V="1" />')),
        `<Session Channels="2"><Tracks><Track Time="-5"><Subtracks Length="2"><Subtrack /><Subtrack /></Subtracks></Track></Tracks></Session>`,
        `<Session Channels="2"></Session>`,
        `<Session Channels="2"><Tracks></Tracks></Session>`,
        `<Session Channels="2"><Tracks><Track Time="1"><Subtracks Length="2"><Subtrack /></Subtracks></Track></Tracks></Session>`,
        `<Session Channels="2"><Tracks><Track Time="1"><Subtracks Length="2"><Subtrack /><Subtrack /><Subtrack /></Subtracks></Track></Tracks></Session>`,
        '<Session Channels="2"><Tracks><Track Time="1"></Track></Tracks></Session>',
        '<Session><Tracks><Track Time="1"><Subtracks Length="2"><Subtrack /><Subtrack /></Subtracks></Track></Tracks>',
    ];
    for (const [index, xml] of cases.entries()) {
        let result;
        assert.doesNotThrow(() => {
            result = convert(xml);
        }, `malformed case ${index} threw`);
        if (result.ok) {
            for (const channel of ['left', 'right']) {
                for (const [stepIndex, step] of result.script[channel].entries()) {
                    assertStepSafe(step, `malformed case ${index} ${channel} ${stepIndex}`);
                }
            }
        } else {
            assert.equal(typeof result.reason, 'string');
            assert.ok(result.reason.length > 0);
        }
    }

    const realFile = path.join(REAL_DIR, 'Joan_Vixen-Squeeze.SmrtStm4');
    if (!fs.existsSync(realFile)) {
        t.skip(`SKIPPED, NOT PASSED: ${realFile} does not exist`);
        return;
    }

    const original = fs.readFileSync(realFile, 'utf8');
    const attrs = [...original.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g)].map((match) => ({
        index: match.index,
        length: match[0].length,
        valueOffset: match[0].indexOf('"') + 1,
        valueLength: match[2].length,
    }));
    assert.ok(attrs.length > 0);
    const validValues = ['0', '1', '-1', '0,5', '1,5', '2', '10', '60', '120', '3000', '6000', '0.5', 'True', 'False'];
    const badValues = ['', 'NaN', 'abc', '1,2,3', '1e999', '-5', 'yes'];
    const random = seededRandom(20261223);
    let okCount = 0;
    for (let i = 0; i < 2000; i++) {
        const attr = attrs[Math.floor(random() * attrs.length)];
        const pool = random() < 0.75 ? validValues : badValues;
        const value = pool[Math.floor(random() * pool.length)];
        const start = attr.index + attr.valueOffset;
        const mutated = original.slice(0, start) + value + original.slice(start + attr.valueLength);
        let result;
        assert.doesNotThrow(() => {
            result = convert(mutated);
        }, `mutation ${i} threw`);
        if (!result.ok) {
            assert.equal(typeof result.reason, 'string');
            continue;
        }
        okCount++;
        const read = readScript(result.script);
        assert.equal(read.ok, true, `mutation ${i}: readScript accepts (${read.reason})`);
        for (const channel of ['left', 'right']) {
            for (const [stepIndex, step] of result.script[channel].entries()) {
                assertStepSafe(step, `mutation ${i} ${channel} ${stepIndex}`);
            }
        }
    }
    assert.ok(okCount >= 500, `at least 25% of mutations ok, got ${okCount} of 2000`);
});

test('time is linear in the file size, nested Tracks and Subtracks included', () => {
    const depth = 2000;
    const nested = (count) => {
        let tracks = '';
        for (let i = 0; i < count; i++) {
            const inner =
                '<Track Time="9"><Subtracks Length="2"><Subtrack><Vol V="0,9" /></Subtrack></Subtracks></Track>';
            tracks += `<Track Time="1"><Subtracks Length="2"><Subtrack><Vol V="0,5" />${inner}</Subtrack>` +
                `<Subtrack><Vol V="0,5" /><Subtracks><Subtrack><Vol V="0,9" /></Subtrack></Subtracks></Subtrack>` +
                '</Subtracks></Track>';
        }
        return session(tracks);
    };
    const small = nested(depth);
    const large = nested(depth * 4);
    let start = performance.now();
    const smallResult = convert(small);
    const tSmall = performance.now() - start;
    assert.equal(smallResult.ok, true, smallResult.reason);
    start = performance.now();
    const largeResult = convert(large);
    const tLarge = performance.now() - start;
    assert.equal(largeResult.ok, true, largeResult.reason);
    assert.ok(tLarge < 8 * tSmall + 50, `t(4N)=${tLarge.toFixed(1)} ms, t(N)=${tSmall.toFixed(1)} ms`);
    assert.ok(tLarge < 2000, `t(4N)=${tLarge.toFixed(1)} ms`);
});

function nestedIn(inner) {
    return session(pair(`<Vol V="0,5">${inner}</Vol>`));
}

// Elements k deep below a Vol, which is 6 deep (Session, Tracks, Track, Subtracks,
// Subtrack, Vol): the file nests 6 + k deep
function chain(k) {
    return '<a>'.repeat(k) + '</a>'.repeat(k);
}

test('nesting deeper than 16 elements refuses before the text is parsed', () => {
    const atCap = ok(nestedIn(chain(10)));
    assert.equal(msg(atCap, 'left', 0).volume, 25, '16 deep converts');
    const tooDeep = refused(nestedIn(chain(11)));
    assert.match(tooDeep.reason, /nest deeper than 16/);

    // Refused without parsing: a parser that is never called
    class NoParser {
        parseFromString() {
            throw new Error('parsed');
        }
    }
    const result = convertSS4(nestedIn(chain(8000)), NoParser);
    assert.equal(result.ok, false);
    assert.match(result.reason, /nest deeper than 16/);

    // Self-closing elements, end tags and what holds no elements are not counted
    ok(nestedIn('<a/>'.repeat(50) + chain(10)));
    ok(nestedIn(`<!-- ${'<a>'.repeat(50)} -->${chain(10)}`));
    ok(nestedIn(`<![CDATA[${'<a>'.repeat(50)}]]>${chain(10)}`));
    ok(`<?xml version="1.0" encoding="utf-8"?>${nestedIn(`<?pi ${'<a>'.repeat(50)} ?>${chain(10)}`)}`);
    ok(nestedIn(`<a b="x>y" c='/>'>${chain(9)}</a>`));
    refused(nestedIn(`<a b="x>y" c='/>'>${chain(10)}</a>`));

    // What would hide elements from the count is refused: a '<' inside a tag, as an
    // unclosed quote would read on to, and a document type declaration, whose entities
    // a browser expands into elements and jsdom leaves as text
    refused(nestedIn(`<a b="${chain(20)}" />`));
    refused(`<Session Channels="2" '>${chain(20)}<Tracks></Tracks></Session>`);
    refused(`<Session Channels="2"></Tracks ${chain(20)}></Session>`);
    const doctype = refused(`<!DOCTYPE Session [<!ENTITY e "${chain(20)}">]>${nestedIn('&e;')}`);
    assert.match(doctype.reason, /document type/);
    refused(`<!DOCTYPE Session>${nestedIn('')}`);
});

test('a 1 MB file nested to the cap converts in bounded time', () => {
    let tracks = '';
    const inner = `<Vol V="0,5">${chain(10)}</Vol>`;
    while (tracks.length < 1000000) tracks += pair(inner, inner, '1');
    const xml = session(tracks);
    assert.ok(xml.length >= 1000000 && xml.length < 1100000, `${xml.length} bytes`);
    const start = performance.now();
    const result = convert(xml);
    const elapsed = performance.now() - start;
    assert.equal(result.ok, true, result.reason);
    assert.ok(elapsed < 3000, `1 MB at depth 16: ${elapsed.toFixed(1)} ms`);
});

test('time is linear in the nesting depth, under the cap: depth N and 4N', () => {
    // Elements nested k deep in every subtrack, Tracks and Subtracks among them, in a
    // file of 2000 tracks: N = 2 and 4N = 8 levels below the Subtrack, 7 and 13 deep in all
    const names = ['Track', 'Subtracks', 'Subtrack'];
    const nest = (k) => {
        let open = '';
        let close = '';
        for (let i = 0; i < k; i++) {
            const name = names[i % names.length];
            open += `<${name} Time="9">`;
            close = `</${name}>${close}`;
        }
        return open + close;
    };
    const file = (k) => {
        let tracks = '';
        for (let i = 0; i < 2000; i++) tracks += pair(`<Vol V="0,5" />${nest(k)}`, `<Vol V="0,5" />${nest(k)}`, '1');
        return session(tracks);
    };
    const n = 2;
    const small = file(n);
    const large = file(4 * n);
    convert(small);
    let start = performance.now();
    const smallResult = convert(small);
    const tSmall = performance.now() - start;
    assert.equal(smallResult.ok, true, smallResult.reason);
    start = performance.now();
    const largeResult = convert(large);
    const tLarge = performance.now() - start;
    assert.equal(largeResult.ok, true, largeResult.reason);
    assert.equal(largeResult.script.left.length, 2001, 'nested Tracks are not played');
    assert.ok(tLarge < 8 * tSmall + 50, `t(4N)=${tLarge.toFixed(1)} ms, t(N)=${tSmall.toFixed(1)} ms`);
    assert.ok(tLarge < 2000, `t(4N)=${tLarge.toFixed(1)} ms`);
});

test('parse errors refuse', () => {
    const parseError = (xml) => {
        const result = refused(xml);
        assert.equal(result.reason, 'XML parse error', `${JSON.stringify(xml.slice(0, 60))}: ${result.reason}`);
    };
    // Unclosed tags
    parseError('<Session Channels="2"><Tracks>');
    parseError(session(pair('<Vol V="0,5">')));
    parseError('<Session Channels="2"><Tracks></Tracks>');
    parseError(session(pair('<Vol V="0,5"')));
    // Mismatched tags
    parseError('<Session Channels="2"><Tracks></Trax></Session>');
    parseError(session(pair('<Vol V="0,5"></VolC>')));
    parseError('<Session Channels="2"><Tracks></Session></Tracks>');
    // Not XML
    parseError('not xml at all');
    parseError('');
    parseError('{"meta": {"version": 3}, "left": []}');
    parseError('<Session Channels="2"><Tracks></Tracks></Session><Session Channels="2" />');
    parseError(session(pair('<Vol V="0,5" V="0,6" />')));
    // A parsererror element anywhere in the document, as browsers report an error
    parseError('<parsererror />');
    parseError(session(pair('<parsererror />')));
    parseError(
        session(pair('<parsererror xmlns="http://www.mozilla.org/newlayout/xml/parsererror.xml">x</parsererror>')),
    );
    parseError(session(pair('', '<x:parsererror xmlns:x="urn:x" />')));
});

test('a session with no track to play refuses', () => {
    for (
        const xml of [
            '<Session Channels="2" />',
            '<Session Channels="2"></Session>',
            '<Session Channels="2"><Tracks /></Session>',
            session(''),
            session(pair('', '', '0')),
            session(pair('', '', '0') + pair('', '', '-5') + pair('', '', '0,0')),
        ]
    ) {
        const result = refused(xml);
        assert.equal(result.reason, 'no tracks to play', xml);
    }
    assert.equal(ok(session(pair('', '', '0') + pair('', '', '2'))).left.length, 2);
});

test('a programming error inside the converter is logged with its stack and still refuses; a Refusal is not logged', (t) => {
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args));
    // A parser whose document throws a TypeError part way, as a bug in the converter would
    class BrokenParser {
        parseFromString() {
            return {
                documentElement: {
                    localName: 'Session',
                    nodeName: 'Session',
                    getAttribute: () => {
                        throw new TypeError('a bug, not a bad file');
                    },
                    getElementsByTagName: () => [],
                    getElementsByTagNameNS: () => [],
                    childNodes: [],
                    children: [],
                },
                getElementsByTagName: () => [],
                getElementsByTagNameNS: () => [],
            };
        }
    }
    let result;
    assert.doesNotThrow(() => {
        result = convertSS4('<Session Channels="2" />', BrokenParser);
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'SmartStim 4 file could not be read');
    assert.equal(logged.length, 1, 'the programming error was logged once');
    const text = logged[0].map((part) => (part instanceof Error ? part.stack : String(part))).join(' ');
    assert.match(text, /TypeError: a bug, not a bad file/);
    assert.match(text, /\n\s+at /, 'the log carries the stack');

    logged.length = 0;
    assert.equal(refused('<Session Channels="2"><Tracks><Track /></Tracks></Session>').reason, 'Track has no Time');
    assert.equal(refused('<Session Channels="3" />').ok, false);
    assert.deepEqual(logged, [], 'a refusal of a bad file is not logged');
});
