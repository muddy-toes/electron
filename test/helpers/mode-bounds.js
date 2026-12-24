'use strict';

// The mode-fade bound helpers shared by the boundary, file-mode and transport tests:
// a cross-mode start rises no faster than a linear 0.5 s ramp, on the audio and the
// device, and reaches its steady peak once the fade has ended.

const assert = require('node:assert/strict');
const { appliedDepths, channelLevel } = require('../../shared/am-modes.js');
const { channelLevelFromGraph } = require('./graph-level.js');

const W_COMBOS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];

function amPair(message) {
    return [
        { type: message.amType, depth: message.amDepth, freq: message.amFreq },
        { type: message.amType2, depth: message.amDepth2, freq: message.amFreq2 },
    ];
}

function formulaPeak(mode, message) {
    const [d1, d2] = appliedDepths(mode, ...amPair(message));
    let peak = 0;
    for (const [w1, w2] of W_COMBOS) {
        const level = channelLevel(mode, {
            volume: message.volume / 100,
            envelope: 1,
            am: [d1 * w1, d2 * w2],
        });
        peak = Math.max(peak, Math.abs(level));
    }
    return peak;
}

function graphPeak(page, ch = 'left') {
    let peak = 0;
    for (const [w1, w2] of W_COMBOS) {
        peak = Math.max(peak, Math.abs(channelLevelFromGraph(page, ch, { w1, w2 })));
    }
    return peak;
}

function devicePeak(page, ch = 'left') {
    const audio = page.module('/js/player/audio.js');
    const sample = page.module('/js/devices/oscillator-sample.js');
    const osc = ch === 'left' ? audio.leftOsc : audio.rightOsc;
    const mods = ch === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2];
    const context = page.audio();
    let peak = 0;
    for (const [w1, w2] of W_COMBOS) {
        context.sourceValues.set(osc.oscillator, 1);
        context.sourceValues.set(mods[0].oscillator, w1);
        context.sourceValues.set(mods[1].oscillator, w2);
        peak = Math.max(peak, sample.sampleOscillators()[ch === 'left' ? 'leftAmp' : 'rightAmp']);
    }
    return peak;
}

function checkBoundAt(page, t0, steadyPeakAfter, label) {
    const elapsed = page.clock.now - t0;
    const peak = graphPeak(page);
    const bound = steadyPeakAfter * Math.max(0, elapsed / 500) + 1e-6;
    assert.ok(peak <= bound, `${label} at ${elapsed} ms: peak ${peak} exceeds ${bound}`);
    const device = devicePeak(page);
    assert.ok(device <= bound, `${label} at ${elapsed} ms: device peak ${device} exceeds ${bound}`);
    return peak;
}

function assertModeFadeBound(page, t0, steadyPeakAfter, { label = '', reach = true, duration = 1000, onTick } = {}) {
    assert.ok(steadyPeakAfter > 0, 'the steady formula peak is above 0');
    checkBoundAt(page, t0, steadyPeakAfter, label);
    let reached = false;
    for (let ms = 10; ms <= duration; ms += 10) {
        page.clock.advance(10);
        const elapsed = page.clock.now - t0;
        if (onTick) onTick(elapsed);
        const peak = checkBoundAt(page, t0, steadyPeakAfter, label);
        if (reach && !reached && elapsed >= 600) {
            assert.ok(
                Math.abs(peak - steadyPeakAfter) <= 1e-3,
                `${label} at ${elapsed} ms: ${peak} against steady peak ${steadyPeakAfter}`,
            );
            const device = devicePeak(page);
            assert.ok(
                Math.abs(device - steadyPeakAfter) <= 1e-3,
                `${label} at ${elapsed} ms: device peak ${device} against steady peak ${steadyPeakAfter}`,
            );
            reached = true;
        }
    }
    if (reach && duration >= 600) assert.ok(reached, 'the steady peak check ran');
}

function levelsAt(page, ch = 'left', combos = W_COMBOS) {
    return combos.map(([w1, w2]) => channelLevelFromGraph(page, ch, { w1, w2 }));
}

// A fade to stop or a mode change never raises the level above what it was at the click
function assertWithinClick(page, atClick, label, ch = 'left', combos = W_COMBOS) {
    levelsAt(page, ch, combos).forEach((level, i) => {
        const bound = Math.abs(atClick[i]) + 1e-6;
        const [w1, w2] = combos[i];
        assert.ok(
            Math.abs(level) <= bound,
            `${label} w=(${w1},${w2}): ${level} exceeds ${bound}`,
        );
    });
}

// A resume fade's level stays under its line: the level each w combination has at the
// step, scaled by the share of the fade done
function assertUnderFadeLine(
    pages,
    targetLevels,
    share,
    label,
    { channels = ['left', 'right'], combos = W_COMBOS } = {},
) {
    for (const [who, page] of pages) {
        for (const ch of channels) {
            combos.forEach(([w1, w2], index) => {
                const level = channelLevelFromGraph(page, ch, { w1, w2 });
                const line = Math.abs(targetLevels[index]) * share + 1e-6;
                assert.ok(
                    Math.abs(level) <= line,
                    `${who} ${ch} ${label} w=(${w1},${w2}): ${level} exceeds ${line}`,
                );
            });
        }
    }
}

module.exports = {
    W_COMBOS,
    amPair,
    formulaPeak,
    graphPeak,
    devicePeak,
    checkBoundAt,
    assertModeFadeBound,
    levelsAt,
    assertWithinClick,
    assertUnderFadeLine,
};
