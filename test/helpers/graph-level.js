'use strict';

// Reads a channel's envelope output from the page's fake Web Audio graph. The carrier
// oscillator and the channel's two AM modulators are given known values, and the graph
// is evaluated at a time, by default now.

function channelLevelFromGraph(page, ch, { carrier = 1, w1 = 0, w2 = 0, t } = {}) {
    const audio = page.module('/js/player/audio.js');
    const name = String(ch).toLowerCase();
    const side = name === 'l' ? 'left' : name === 'r' ? 'right' : name;
    if (side !== 'left' && side !== 'right') throw new Error(`Unknown channel ${ch}`);
    const osc = audio[side === 'left' ? 'leftOsc' : 'rightOsc'];
    const mods = side === 'left' ? [audio.modL, audio.modL2] : [audio.modR, audio.modR2];
    const envelope = osc.envelope;
    const context = envelope.context;
    const at = t ?? context.currentTime;
    const values = new Map([[osc.oscillator, carrier], [mods[0].oscillator, w1], [mods[1].oscillator, w2]]);
    for (const [oscillator, value] of values) context.sourceValues.set(oscillator, value);
    for (const source of oscillatorsInto(context, envelope, at)) {
        if (source._soundingAt(at) && !values.has(source)) {
            throw new Error(`An oscillator sounding into the ${side} channel at ${at} has no value in this call`);
        }
    }
    return context.signalAt(envelope, at);
}

// The oscillators upstream of `node` at `t`, through node inputs and the inputs to their
// params. An oscillator's own params (an FM modulator on its frequency) do not set its level,
// so the walk stops at it.
function oscillatorsInto(context, node, t) {
    const found = new Set();
    const seen = new Set();
    const visit = (target) => {
        if (seen.has(target)) return;
        seen.add(target);
        for (const source of context._feedersAt(target, t)) {
            if (source.kind === 'oscillator') {
                found.add(source);
                continue;
            }
            visit(source);
            for (const param of Object.values(source)) {
                if (param && param.owner === source && Array.isArray(param._events)) visit(param);
            }
        }
    };
    visit(node);
    for (const param of Object.values(node)) {
        if (param && param.owner === node && Array.isArray(param._events)) visit(param);
    }
    return found;
}

module.exports = { channelLevelFromGraph };
