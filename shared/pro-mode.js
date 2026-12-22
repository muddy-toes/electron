/*
 * What counts as Pro Mode, in one place for the server and the player: a message uses it
 * when it has a second AM waveform or when its on/off pulse cycle runs. Served to the page
 * at /shared/pro-mode.js; the server require()s it.
 */

/**
 * The on/off cycle runs when both an on time and an off time are above 0. The values may
 * be numbers or numeric strings; `>` compares both.
 */
export function onOffCycleRuns(tOn, tOff) {
    return tOn > 0 && tOff > 0;
}

/**
 * Whether a message uses Pro Mode: it names a second AM waveform other than 'none', or its
 * on/off cycle runs.
 */
export function usesProMode(msg) {
    if (msg === null || typeof msg !== 'object') return false;
    return (msg.amType2 !== undefined && msg.amType2 !== 'none') || onOffCycleRuns(msg.tOn, msg.tOff);
}
