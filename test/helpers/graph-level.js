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
    context.sourceValues.set(osc.oscillator, carrier);
    context.sourceValues.set(mods[0].oscillator, w1);
    context.sourceValues.set(mods[1].oscillator, w2);
    return context.signalAt(envelope, t ?? context.currentTime);
}

module.exports = { channelLevelFromGraph };
