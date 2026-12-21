/*
 * A channel's settings from the server: the driver's changes on a rider's page, and on
 * the driver's own page the session's last settings, after a reload. They set the
 * channel's controls, in the ranges the controls take, and start or stop the channel.
 */

import { applyChanges, stopChannel } from './channels.js';

// helper function to keep values in the correct ranges
function clamp(a, b, c) {
    return Math.max(b, Math.min(c, a));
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

            const $channelCol = $(`#${channel}-channel-column`);
            // NOTE: If you change any of these ranges, also change it in applyChanges in public/js/player/channels.js
            $channelCol.find('input[name="volume"]').val(clamp(msg.volume, 0, 100));
            $channelCol.find('input[name="frequency"]').val(clamp(msg.freq, 10, 3000));
            $channelCol.find('select[name="am-type"]').val(msg.amType).selectmenu('refresh');
            $channelCol.find('input[name="am-depth"]').val(clamp(msg.amDepth, 0, 100));
            $channelCol.find('input[name="am-frequency"]').val(clamp(msg.amFreq, 0, 100));
            $channelCol.find('select[name="am2-type"]').val(msg.amType2).selectmenu('refresh');
            $channelCol.find('input[name="am2-depth"]').val(clamp(msg.amDepth2, 0, 100));
            $channelCol.find('input[name="am2-frequency"]').val(clamp(msg.amFreq2, 0, 100));
            $channelCol.find('select[name="fm-type"]').val(msg.fmType).selectmenu('refresh');
            $channelCol.find('input[name="fm-depth"]').val(clamp(msg.fmDepth, 0, 1000));
            $channelCol.find('input[name="fm-frequency"]').val(clamp(msg.fmFreq, 0, 100));
            $channelCol.find('input[name="ramp-rate"]').val(clamp(msg.rampRate, 0, 10));
            $channelCol.find('input[name="ramp-target"]').val(clamp(msg.rampTarget, 0, 100));
            $channelCol.find('input[name="freq-ramp-rate"]').val(clamp(msg.freqRampRate, -10, 10));
            $channelCol.find('input[name="ton"]').val(clamp(msg.tOn, 0, 60));
            const ton_current = parseFloat($channelCol.find('input[name="ton"]').val());
            $channelCol.find('input[name="toff"]').val(clamp(msg.tOff, 0, 60));
            $channelCol.find('input[name="tatt"]').val(clamp(msg.tAtt, 0, ton_current));
            session.playing[channel] = !!msg.active;
            if (msg.active) {
                applyChanges(channel);
            } else {
                stopChannel(channel);
            }
        });
    });
}
