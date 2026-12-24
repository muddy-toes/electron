/*
 * Each AM mode's audio wiring: what entering and leaving the mode does to the channel's
 * graph, and how its modulators are connected. Fixed keeps the load-time graph and adds
 * its modulators to the volume's gain, as electron always has.
 */

import { leftOsc, modL, modL2, modR, modR2, rightOsc } from './audio.js';

const SIDES = {
    left: { osc: leftOsc, mods: [modL, modL2] },
    right: { osc: rightOsc, mods: [modR, modR2] },
};

// Per channel: the mode its wiring is in, the Relative stage once made, which Fixed
// panner-to-volume links exist, and which existed when the channel entered Relative.
const wiringState = new Map(
    Object.keys(SIDES).map((ch) => [ch, {
        wired: 'fixed',
        relStage: null,
        fixedLinks: [false, false],
        restoreLinks: [false, false],
    }]),
);

function stateOf(ch) {
    const state = wiringState.get(ch);
    if (!state) throw new Error(`Unknown channel ${ch}`);
    return state;
}

function pannerNodeOf(mod) {
    return mod.panner.stereoPanner ?? mod.panner.input;
}

function enterRelative(ch) {
    const state = stateOf(ch);
    if (state.wired === 'relative') return;
    const { osc, mods } = SIDES[ch];
    if (!state.relStage) {
        state.relStage = osc.output.context.createGain();
        state.relStage.gain.value = 1;
        osc.relStage = state.relStage;
    }
    state.restoreLinks = mods.map((mod, i) => {
        const linked = state.fixedLinks[i] || mod.connection === osc.output.gain;
        if (!linked) return false;
        pannerNodeOf(mod).disconnect(osc.output.gain);
        mod.connection = null;
        state.fixedLinks[i] = false;
        return true;
    });
    // The Relative stage sits between the volume and the envelope: the modulators add
    // to its gain, so the AM follows the volume directly with no panner's 0.71 factor.
    osc.output.disconnect(osc.envelope);
    osc.output.connect(state.relStage);
    state.relStage.connect(osc.envelope);
    mods.forEach((mod) => mod.output.connect(state.relStage.gain));
    state.wired = 'relative';
}

function leaveRelative(ch) {
    const state = stateOf(ch);
    if (state.wired === 'fixed') return;
    const { osc, mods } = SIDES[ch];
    const stage = state.relStage;
    mods.forEach((mod) => mod.output.disconnect(stage.gain));
    osc.output.disconnect(stage);
    stage.disconnect(osc.envelope);
    osc.output.connect(osc.envelope);
    mods.forEach((mod, i) => {
        if (!state.restoreLinks[i]) return;
        osc.amp(mod);
        state.fixedLinks[i] = true;
    });
    state.restoreLinks = [false, false];
    state.wired = 'fixed';
}

export const AM_WIRING = new Map([
    [
        'fixed',
        {
            enter() {},
            leave() {},
            connectModulators(ch, [on1, on2]) {
                const state = stateOf(ch);
                if (state.wired !== 'fixed') return;
                const { osc, mods } = SIDES[ch];
                [on1, on2].forEach((on, i) => {
                    if (!on || state.fixedLinks[i]) return;
                    osc.amp(mods[i]);
                    state.fixedLinks[i] = true;
                });
            },
        },
    ],
    [
        'relative',
        {
            enter: enterRelative,
            leave: leaveRelative,
            connectModulators() {},
        },
    ],
]);

export const PLAYABLE_AM_MODES = [...AM_WIRING.keys()];
