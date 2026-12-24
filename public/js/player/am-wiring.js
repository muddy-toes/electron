/*
 * Each AM mode's audio wiring: what entering and leaving the mode does to the channel's
 * graph, and how its modulators are connected. Fixed keeps the load-time graph and adds
 * its modulators to the volume's gain, as electron always has.
 */

import { leftOsc, modL, modL2, modR, modR2, rightOsc } from './audio.js';

export const AM_WIRING = new Map([
    [
        'fixed',
        {
            enter() {},
            leave() {},
            connectModulators(ch, [on1, on2]) {
                const osc = ch === 'left' ? leftOsc : rightOsc;
                const [mod1, mod2] = ch === 'left' ? [modL, modL2] : [modR, modR2];
                if (on1) osc.amp(mod1);
                if (on2) osc.amp(mod2);
            },
        },
    ],
]);

export const PLAYABLE_AM_MODES = [...AM_WIRING.keys()];
