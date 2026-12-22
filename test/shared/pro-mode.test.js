'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { onOffCycleRuns, usesProMode } = require('../../shared/pro-mode.js');

test('the on/off cycle runs with a positive on time and a positive off time', () => {
    assert.equal(onOffCycleRuns(1, 1), true);
    assert.equal(onOffCycleRuns(1, 0), false);
    assert.equal(onOffCycleRuns(0, 1), false);
    assert.equal(onOffCycleRuns(0, 0), false);
    assert.equal(onOffCycleRuns(0.1, 0), false);
    assert.equal(onOffCycleRuns('1', '1'), true);
    assert.equal(onOffCycleRuns(undefined, 1), false);
    assert.equal(onOffCycleRuns(null, 1), false);
});

test('a message uses Pro Mode with a second AM waveform, or a running on/off cycle', () => {
    assert.equal(usesProMode(null), false);
    assert.equal(usesProMode(undefined), false);
    assert.equal(usesProMode('x'), false);
    assert.equal(usesProMode({}), false);
    assert.equal(usesProMode({ amType2: 'none' }), false);
    assert.equal(usesProMode({ amType2: 'sine' }), true);
    assert.equal(usesProMode({ tOn: 1, tOff: 1, tAtt: 0 }), true);
    assert.equal(usesProMode({ tOn: 0.1, tOff: 0, tAtt: 0.1 }), false);
    assert.equal(usesProMode({ amType2: 'none', tOn: 1, tOff: 1 }), true);
});
