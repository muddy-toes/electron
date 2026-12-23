/*
 * A channel's settings from the server: the driver's changes on a rider's page, and on
 * the driver's own page the session's last settings, after a reload. They set the
 * channel's controls, in the ranges the controls take, and start or stop the channel.
 */

import { modeOf } from '/shared/am-modes.js';
import { CHANNEL_LIMITS } from '/shared/limits.js';
import * as channels from './channels.js';

export const PLAYS_AM_MODES = Object.freeze([...(channels.PLAYABLE_AM_MODES ?? ['fixed'])]);

// A field's value held to its range in shared/limits.js
function clamp(value, [min, max]) {
    return Math.max(min, Math.min(max, value));
}

/** Follows the server's channel updates while `mayPlay()` */
export function followChannelUpdates(session, mayPlay) {
    ['left', 'right'].forEach((channel) => {
        session.socket.on(channel, (msg) => {
            if (window.console) {
                console.log(
                    'UPD %s, %s, %o, %o, %o, %o',
                    channel,
                    session.mode,
                    mayPlay(),
                    msg,
                    msg.volume,
                    msg['volume'],
                );
            }
            if (!mayPlay()) return;

            const mode = modeOf(msg.amMode);
            if (mode === null || !PLAYS_AM_MODES.includes(mode)) {
                session.playing[channel] = false;
                channels.stopChannel(channel);
                return;
            }

            const $channelCol = $(`#${channel}-channel-column`);
            $channelCol.find('input[name="volume"]').val(clamp(msg.volume, CHANNEL_LIMITS.volume));
            $channelCol.find('input[name="frequency"]').val(clamp(msg.freq, CHANNEL_LIMITS.freq));
            $channelCol.find('select[name="am-type"]').val(msg.amType).selectmenu('refresh');
            $channelCol.find('input[name="am-depth"]').val(clamp(msg.amDepth, CHANNEL_LIMITS.amDepth));
            $channelCol.find('input[name="am-frequency"]').val(clamp(msg.amFreq, CHANNEL_LIMITS.amFreq));
            $channelCol.find('select[name="am2-type"]').val(msg.amType2).selectmenu('refresh');
            $channelCol.find('input[name="am2-depth"]').val(clamp(msg.amDepth2, CHANNEL_LIMITS.amDepth2));
            $channelCol.find('input[name="am2-frequency"]').val(clamp(msg.amFreq2, CHANNEL_LIMITS.amFreq2));
            $channelCol.find('select[name="fm-type"]').val(msg.fmType).selectmenu('refresh');
            $channelCol.find('input[name="fm-depth"]').val(clamp(msg.fmDepth, CHANNEL_LIMITS.fmDepth));
            $channelCol.find('input[name="fm-frequency"]').val(clamp(msg.fmFreq, CHANNEL_LIMITS.fmFreq));
            $channelCol.find('input[name="ramp-rate"]').val(clamp(msg.rampRate, CHANNEL_LIMITS.rampRate));
            $channelCol.find('input[name="ramp-target"]').val(clamp(msg.rampTarget, CHANNEL_LIMITS.rampTarget));
            $channelCol.find('input[name="freq-ramp-rate"]').val(clamp(msg.freqRampRate, CHANNEL_LIMITS.freqRampRate));
            $channelCol.find('input[name="ton"]').val(clamp(msg.tOn, CHANNEL_LIMITS.tOn));
            const ton_current = parseFloat($channelCol.find('input[name="ton"]').val());
            $channelCol.find('input[name="toff"]').val(clamp(msg.tOff, CHANNEL_LIMITS.tOff));
            $channelCol.find('input[name="tatt"]').val(clamp(msg.tAtt, [0, ton_current]));
            channels.refreshControls(channel);
            session.playing[channel] = !!msg.active;
            if (msg.active) {
                channels.applyChanges(channel, {
                    stopAtTarget: msg.stopAtTarget === true,
                    amFollowsRamp: msg.amFollowsRamp === true,
                });
            } else {
                channels.stopChannel(channel);
            }
        });
    });
}
