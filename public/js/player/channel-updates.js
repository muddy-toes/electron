/*
 * A channel's settings from the server: the driver's changes on a rider's page, and on
 * the driver's own page the session's last settings, after a reload. They set the
 * channel's controls, in the ranges the controls take, and start or stop the channel.
 */

import { MODE_DEPENDENT_FIELDS, modeDefaults, modeOf, normalizeDepth } from '/shared/am-modes.js';
import { CHANNEL_LIMITS, honoursStopAtTarget } from '/shared/limits.js';
import * as sampler from '../devices/oscillator-sample.js';
import * as channels from './channels.js';
import { liveMode } from './live-mode.js';

// The modes this page plays: those both its channels and its device sampler play. Either
// cached from before modes has no list and plays Fixed alone.
const SAMPLED_AM_MODES = sampler.SAMPLES_AM_MODES ?? ['fixed'];
export const PLAYS_AM_MODES = Object.freeze(
    (channels.PLAYABLE_AM_MODES ?? ['fixed']).filter((mode) => SAMPLED_AM_MODES.includes(mode)),
);

function setSelect($channelCol, name, value) {
    const $select = $channelCol.find(`select[name="${name}"]`);
    const before = $select.val();
    $select.val(value);
    if ($select.val() !== before) $select.selectmenu('refresh');
}

// A field's value held to its range in shared/limits.js
function clamp(value, [min, max]) {
    let n = NaN;
    if (value === null) n = 0;
    else if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
        n = Number(value);
    }
    return Math.max(min, Math.min(max, n));
}

let fileLoaded = () => false;
let driverCatchUp = false;

/** Whether the page has a script file loaded, for the driver's catch-up rule */
export function setFileLoadedCheck(check) {
    fileLoaded = typeof check === 'function' ? check : () => false;
}

/** The driver's page is asking for the session's last settings */
export function expectDriverCatchUp() {
    driverCatchUp = true;
}

/** Follows the server's channel updates while `mayPlay()` */
export function followChannelUpdates(session, mayPlay) {
    ['left', 'right'].forEach((channel) => {
        session.socket.on(channel, (msg) => {
            const message = msg && typeof msg === 'object' ? msg : {};
            if (window.console) {
                console.log(
                    'UPD %s, %s, %o, %o, %o, %o',
                    channel,
                    session.mode,
                    mayPlay(),
                    msg,
                    message.volume,
                    message['volume'],
                );
            }
            if (!mayPlay()) return;

            const mode = modeOf(message.amMode);
            if (mode === null || !PLAYS_AM_MODES.includes(mode)) {
                session.playing[channel] = false;
                channels.stopChannel(channel);
                return;
            }

            const $channelCol = $(`#${channel}-channel-column`);
            const catchUpMismatch = session.mode === 'drive' && driverCatchUp && mode !== liveMode() && !fileLoaded();
            const previousMode = typeof channels.formMode === 'function'
                ? channels.formMode(channel)
                : modeOf($channelCol.find('input[name="am-mode"]').val() ?? undefined) ?? 'fixed';
            const modeChanged = mode !== previousMode;
            if (typeof channels.setFormMode === 'function') {
                channels.setFormMode(channel, mode, { convert: false });
            } else {
                $channelCol.find('input[name="am-mode"]').val(mode);
            }
            const defaults = modeChanged ? modeDefaults(mode) : null;
            const depthField = (key) => {
                const value = message[key];
                const normalized = value === null || value === undefined ? null : normalizeDepth(mode, value);
                // On a mode change, a depth that is not a number is as one left out: repairFields
                // would fill it from the old mode's live value
                if (modeChanged && (!Object.hasOwn(message, key) || normalized === null)) {
                    return defaults[key];
                }
                if (value === null) return 0;
                if (value === undefined) return NaN;
                return normalized === null ? NaN : normalized;
            };
            $channelCol.find('input[name="volume"]').val(clamp(message.volume, CHANNEL_LIMITS.volume));
            $channelCol.find('input[name="frequency"]').val(clamp(message.freq, CHANNEL_LIMITS.freq));
            setSelect($channelCol, 'am-type', message.amType);
            $channelCol.find('input[name="am-frequency"]').val(clamp(message.amFreq, CHANNEL_LIMITS.amFreq));
            setSelect($channelCol, 'am2-type', message.amType2);
            $channelCol.find('input[name="am2-frequency"]').val(clamp(message.amFreq2, CHANNEL_LIMITS.amFreq2));
            const depthInputs = { amDepth: 'am-depth', amDepth2: 'am2-depth' };
            for (const key of MODE_DEPENDENT_FIELDS) {
                $channelCol.find(`input[name="${depthInputs[key]}"]`).val(depthField(key));
            }
            setSelect($channelCol, 'fm-type', message.fmType);
            $channelCol.find('input[name="fm-depth"]').val(clamp(message.fmDepth, CHANNEL_LIMITS.fmDepth));
            $channelCol.find('input[name="fm-frequency"]').val(clamp(message.fmFreq, CHANNEL_LIMITS.fmFreq));
            $channelCol.find('input[name="ramp-rate"]').val(clamp(message.rampRate, CHANNEL_LIMITS.rampRate));
            $channelCol.find('input[name="ramp-target"]').val(clamp(message.rampTarget, CHANNEL_LIMITS.rampTarget));
            $channelCol.find('input[name="freq-ramp-rate"]').val(
                clamp(message.freqRampRate, CHANNEL_LIMITS.freqRampRate),
            );
            $channelCol.find('input[name="ton"]').val(clamp(message.tOn, CHANNEL_LIMITS.tOn));
            const ton_current = parseFloat($channelCol.find('input[name="ton"]').val());
            $channelCol.find('input[name="toff"]').val(clamp(message.tOff, CHANNEL_LIMITS.tOff));
            $channelCol.find('input[name="tatt"]').val(clamp(message.tAtt, [0, ton_current]));
            channels.refreshControls(channel);
            if (catchUpMismatch) {
                const live = liveMode();
                session.playing[channel] = false;
                channels.stopChannel(channel);
                if (typeof channels.setFormMode === 'function') {
                    channels.setFormMode(channel, live, { convert: true });
                } else {
                    $channelCol.find('input[name="am-mode"]').val(live);
                }
                channels.refreshControls(channel);
                const { sessId, driverToken } = session;
                session.emitNow(
                    channel,
                    { ...message, sessId, driverToken, active: false, amMode: mode },
                    'riders get this stop once it is back',
                );
                return;
            }
            session.playing[channel] = !!message.active;
            if (message.active) {
                channels.applyChanges(channel, {
                    stopAtTarget: honoursStopAtTarget(message),
                    amFollowsRamp: message.amFollowsRamp === true,
                });
            } else {
                channels.stopChannel(channel);
            }
        });
    });
}
