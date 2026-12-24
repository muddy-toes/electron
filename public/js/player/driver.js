/*
 * The driver's page: registering as the session's driver, with the token this browser
 * keeps for it, and sending riders the driver's channel changes, shocks, bottle prompts
 * and session settings. The script bar, the rider count and the riders' responses are
 * the driver's too.
 */

import { DEFAULT_AM_MODE, modeDefaults } from '/shared/am-modes.js';
import { proModeField } from '../pro-mode.js';
import { highlightDriveInfo } from './bottle.js';
import { transientMessage } from './session.js';
import { camUrlList, features } from '../page-settings.js';
import { advertise, advertised, advertisedModes, liveMode, noteRegistration } from './live-mode.js';
import * as updates from './channel-updates.js';
import * as channels from './channels.js';
import { showPromode } from '../pro-mode.js';

// ---------------------------------------------------------------------------

export class Driver {
    #session;
    #scriptPlayer;
    #bottle;
    #autoBottle;
    // The server sends a driverToken on every registration, the first and each one
    // after a reconnect. The listeners and the timer are set up on the first only:
    // setting them up again would double each of them on every reconnect.
    #setUp = false;
    // Each channel's settings as this page last sent them, or meant to while offline,
    // its volume and frequency moved along by its ramps
    #lastSent = {};
    // Whether the server had advertised, at the last driverToken
    #advertised = false;
    // Between a registerDriver and its driverToken the page has not heard which modes
    // the server plays: channel messages are held as if offline, and the resend after
    // the driverToken sends the latest
    #registering = false;
    // Each channel's settings as its form shows them now, for a message
    #dataFor = {};

    constructor(session, { scriptPlayer, bottle, autoBottle }) {
        this.#session = session;
        this.#scriptPlayer = scriptPlayer;
        this.#bottle = bottle;
        this.#autoBottle = autoBottle;
    }

    start() {
        const session = this.#session;
        const socket = session.socket;
        const { sessId } = session;
        this.#advertised = advertised();
        updates.setFileLoadedCheck(() => this.#fileLoaded());

        // The Pro Mode fields play as they say only with Pro Mode on (pro-mode.js)
        window.drivesProFields = true;
        $('#status-message').html(`<p>Attempting to register as driver of Session ID ${sessId}.</p>`);
        // Each session's driver token is kept under its own key, for a driver who reloads
        // the page to get the session back. There was one slot for all sessions, so a
        // second driver tab overwrote the first's: opening it lost the first's token.
        // A token in the old slot for this session is carried over.
        const tokenKey = `driverToken:${sessId}`;
        if (localStorage.sessId === sessId && localStorage.storedToken && !localStorage.getItem(tokenKey)) {
            localStorage.setItem(tokenKey, localStorage.storedToken);
        }
        if (window.console) {
            console.log(
                'Attempting to register as driver of %s, with a stored token: %s',
                sessId,
                !!localStorage.getItem(tokenKey),
            );
        }
        noteRegistration();
        this.#registering = true;
        socket.emit('registerDriver', {
            sessId,
            driverToken: localStorage.getItem(tokenKey) || undefined,
            amModes: updates.PLAYS_AM_MODES ?? ['fixed'],
        });

        socket.on('amModes', (payload) => advertise(payload));

        socket.on('driverToken', (token) => {
            session.driverToken = token;
            localStorage.setItem(tokenKey, token);
            this.#registering = false;
            // The first registration replaces the page's channels with the session's
            // last settings, so what an Apply before it meant to send is not what this
            // page plays: resent after a later reconnect, riders played it
            if (!this.#setUp) {
                for (const ch of Object.keys(this.#lastSent)) delete this.#lastSent[ch];
            }
            this.#syncLiveMode();
            // The session's ID and the riders' link, each to copy, atop the driver's box;
            // the status line empties, and shows again for the next message
            const link = (`${window.location}`).replace('/drive/', '/play/');
            $('#session-id-text').text(sessId);
            $('#rider-link').text(link);
            $('#status-message').empty();

            // initialize box that displays how many riders are connected
            $('#drive-info').show();
            $('#session-panel').addClass('driving');
            socket.emit('getRiderCount', { sessId, driverToken: session.driverToken });

            // Registered again after a reconnect: what this page shows is the driver's
            // latest, changes made while offline included, so riders are sent that. On
            // the first registration the page takes the session's last settings instead,
            // for a driver who reloaded it.
            if (this.#setUp) {
                $(window).trigger('resend-left');
                $(window).trigger('resend-right');
                return;
            }
            updates.expectDriverCatchUp();
            socket.emit('requestLast', { sessId });
            this.#setUp = true;
            this.#setUpControls();
        });

        // Why the server refused: a server from before the reason says nothing, and meant
        // someone else was driving
        socket.on('driverRejected', (msg) => {
            const reasons = {
                invalid: 'This session ID cannot be driven. Please create a new session.',
                sessionLimit:
                    'Too many new sessions were started from your address in the last hour. Please try again later, or drive one you already started.',
                driven: 'Someone else is already driving this session. Please create a new one.',
                outdated: 'This page is out of date. Please reload it.',
            };
            const reason = reasons[msg?.reason] || reasons.driven;
            $('#status-message').append(
                $('<p>').text(reason).append('<br>Any changes you make will NOT be sent to riders.'),
            );
        });

        socket.on('channelRefused', (msg) => {
            const channel = typeof msg?.channel === 'string' ? msg.channel : 'channel';
            $('#status-message').append(
                $('<p>').text(`The server refused a ${channel} channel update: its A.M. mode is not supported.`),
            );
        });

        ['left', 'right'].forEach((channel) => this.#sendChannel(channel));
    }

    // An older cached script-player.js has none of the methods below. It plays its files
    // in the form's mode, so the forms are left as they are, in Fixed, rather than
    // settled to a mode its files were not made in.
    #fileLoaded() {
        const player = this.#scriptPlayer;
        return typeof player.hasLoaded === 'function' ? player.hasLoaded() : false;
    }

    #fileStepModes() {
        const player = this.#scriptPlayer;
        return typeof player.stepModes === 'function' ? player.stepModes() : [];
    }

    #fileOwns(ch) {
        const player = this.#scriptPlayer;
        return typeof player.owns === 'function' ? player.owns(ch) : true;
    }

    // Reads the advertisement since the latest registration: a rollback stops both
    // channels and unloads the file; otherwise every channel no file owns settles to the
    // live mode. A file that ended between a reconnect and its driverToken left its
    // channels in Fixed, the page's mode until the advertisement came back.
    // A rollback is an advertisement lost, or one that lacks a mode the loaded file's
    // steps or either form uses.
    #syncLiveMode() {
        const session = this.#session;
        const now = liveMode();
        const nowAdvertised = advertised();
        const supported = advertisedModes();
        const inUse = [...this.#fileStepModes()];
        if (typeof channels.formMode === 'function') inUse.push(channels.formMode('left'), channels.formMode('right'));
        const unplayable = inUse.some((mode) => !supported.includes(mode));
        const rollback = (this.#advertised && !nowAdvertised) || unplayable;
        if (rollback) {
            ['left', 'right'].forEach((ch) => {
                if (typeof channels.stopChannel === 'function') channels.stopChannel(ch);
                $(window).trigger(`stopped-${ch}`);
            });
            if (typeof channels.setFormMode === 'function' && typeof channels.formMode === 'function') {
                ['left', 'right'].forEach((ch) => {
                    channels.setFormMode(ch, now, { convert: true });
                    if (typeof channels.refreshControls === 'function') channels.refreshControls(ch);
                    this.#recordStopped(ch);
                });
            }
            if (typeof this.#scriptPlayer.drop === 'function') this.#scriptPlayer.drop();
        } else {
            ['left', 'right'].forEach((ch) => {
                if (this.#fileOwns(ch)) return;
                if (typeof channels.formMode === 'function' && channels.formMode(ch) === now) return;
                if (session.playing[ch]) {
                    if (typeof channels.stopChannel === 'function') channels.stopChannel(ch);
                    $(window).trigger(`stopped-${ch}`);
                }
                if (typeof channels.setFormMode !== 'function') return;
                const applied = typeof channels.hasApplied === 'function' ? channels.hasApplied(ch) : true;
                if (!applied) {
                    channels.setFormMode(ch, now, { convert: false });
                    const defaults = modeDefaults(now);
                    const $col = $(`#${ch}-channel-column`);
                    $col.find('input[name="am-depth"]').val(defaults.amDepth);
                    $col.find('input[name="am2-depth"]').val(defaults.amDepth2);
                } else {
                    channels.setFormMode(ch, now, { convert: true });
                }
                if (typeof channels.refreshControls === 'function') channels.refreshControls(ch);
                this.#recordStopped(ch);
            });
        }
        this.#advertised = nowAdvertised;
    }

    // A channel whose form took another mode: the resend carries a stop in its new mode,
    // not the values it last sent in the old one
    #recordStopped(ch) {
        if (!this.#lastSent[ch] || !this.#dataFor[ch]) return;
        this.#lastSent[ch] = { ...this.#dataFor[ch](), active: false };
    }

    // A channel message's mode: always its form's when that is not Fixed, so its numbers
    // are never played as Fixed; a Fixed one is stamped only once the server advertised
    #stampMode(channel) {
        if (typeof channels.formMode !== 'function') return undefined;
        const mode = channels.formMode(channel);
        if (mode !== DEFAULT_AM_MODE || advertised()) return mode;
        return undefined;
    }

    // Sends a channel message, or holds it as if offline until the server has replied to
    // the latest registration
    #emitChannel(channel, data, notSent) {
        if (this.#registering) return;
        this.#session.emitNow(channel, data, notSent);
    }

    // The session's settings, the bottle prompt, the rider count and the script bar,
    // once registered
    #setUpControls() {
        const session = this.#session;
        const socket = session.socket;
        const { sessId } = session;

        $('#public-session').on('change', (e) => {
            const new_state = $(e.currentTarget).is(':checked');
            socket.emit('setPublicSession', { sessId, driverToken: session.driverToken, publicSession: new_state });
        });

        $('#blindfold-riders').on('change', (e) => {
            const new_state = $(e.currentTarget).is(':checked');
            socket.emit('setBlindfoldRiders', {
                sessId,
                driverToken: session.driverToken,
                blindfoldRiders: new_state,
            });
        });

        $(document).on('promode-off', () => {
            socket.emit('setPromode', { sessId, driverToken: session.driverToken, proMode: false });
        });
        $(document).on('promode-on', () => {
            socket.emit('setPromode', { sessId, driverToken: session.driverToken, proMode: true });
        });

        $('.set-settings').on('click', () => {
            const name = $('#driver-name').val().replace(/[^A-Za-z0-9' !@.^&-]/g, '');
            const comments = $('#driver-comments').val().slice(0, 100);
            const url = $('#driver-cam-url').val();
            if (camUrlList.length === 0) {
                if (url && !url.match(/^https?:\/\//i)) {
                    $('#status-message').append('<p>Invalid Cam URL.  Has to be an HTTP/HTTPS URL.</p>');
                    return false;
                }
            } else {
                if (!camUrlList.some((item) => item.name === url)) {
                    $('#status-message').append('<p>Invalid Cam Selection.  Item not in list</p>');
                    return false;
                }
            }
            socket.emit('setSettings', {
                sessId,
                driverToken: session.driverToken,
                driverName: name,
                camUrl: url,
                driverComments: comments,
            });
        });

        $('#bottle-duration').on('input', () => {
            $('#bottle-duration-val').text($('#bottle-duration').val());
        });

        $('#trigger-bottle-prompt').on('click', () => {
            const secs = parseInt($('#bottle-duration').val()) || 0;
            session.emitNow('triggerBottle', { sessId, driverToken: session.driverToken, bottleDuration: secs });
            this.#bottle.countdown(secs);
            highlightDriveInfo(secs);
            // Reset auto-bottle timer so we don't get back-to-back bottles
            if ($('#auto-bottle-intensity').length && $('#auto-bottle-intensity').val() !== 'off') {
                this.#autoBottle.clear();
                this.#autoBottle.scheduleAfter(secs);
            }
        });

        $('#auto-bottle-intensity').on('change', () => {
            this.#autoBottle.schedule();
        });

        $('#rider-bottle-countdown-container').hide();

        socket.on('disconnect', (reason) => {
            if (window.console) console.log('Disconnected (%s), reconnecting...', reason);
        });

        // socket.io 4 fires connect on every reconnect. Register again as the driver of
        // this tab's session with this tab's token. It used the session and token in
        // localStorage, which are whichever driver tab registered last: a blip in one
        // tab took over another tab's session, and its own changes went nowhere.
        // resume: the server sends this page none of the session's last settings, which
        // would undo what the driver changed while offline.
        socket.on('connect', () => {
            if (window.console) console.log('Reconnected, registering again as driver');
            noteRegistration();
            this.#registering = true;
            socket.emit('registerDriver', {
                sessId,
                driverToken: session.driverToken,
                resume: true,
                amModes: updates.PLAYS_AM_MODES ?? ['fixed'],
            });
        });

        // This is the driver updateFlags, there is another for riders
        socket.on('updateFlags', (flags) => {
            $('#blindfold-riders').prop('checked', flags['blindfoldRiders'] ? true : false);
            $('#public-session').prop('checked', flags['publicSession'] ? true : false);
            $('#driver-name').val(flags['driverName']);
            $('#driver-cam-url').val(flags['camUrl']);
            $('#driver-comments').val(flags['driverComments']);
            if (flags['proMode'] !== undefined) showPromode(!!flags['proMode']);
        });

        // update the rider count every 5 seconds
        setInterval(() => {
            // Not queued while offline, where these piled up and went out at once
            if (socket.connected) socket.emit('getRiderCount', { sessId, driverToken: session.driverToken });
        }, 5000);

        socket.on('riderCount', (counts) => showRiderCount(counts));

        this.#initSaveLoad();
        socket.on('sessionMessagesCleared', () => {
            transientMessage('Steps Cleared');
        });
    }

    // The script bar, with the driver's Clear Steps and Save
    #initSaveLoad() {
        const session = this.#session;
        const socket = session.socket;
        const { sessId } = session;
        this.#scriptPlayer.initControls();

        $('#clear-steps').on('click', () => {
            if (confirm('Clear Steps - Are you sure?')) {
                socket.emit('clearSessionMessages', { sessId, driverToken: session.driverToken });
            }
        });

        $('#save-session-messages').on('click', () => {
            socket.emit('getSessionMessages', { sessId, driverToken: session.driverToken });
        });
        $('#save-session-messages').show();

        socket.on('connect_error', (msg) => {
            if (window.console) console.log('socket connect error: %o', msg);
        });

        socket.on('sessionMessages', (msg) => {
            if (window.File && window.FileReader && window.FileList && window.Blob) {
                const element = document.createElement('a');
                element.setAttribute('href', `data:application/json;charset=utf-8,${encodeURIComponent(msg)}`);
                element.setAttribute('download', `${sessId}.json`);
                element.style.display = 'none';
                document.body.appendChild(element);
                element.click();
                document.body.removeChild(element);
            } else {
                $('#messages-target').text(msg);
                $('#status-message').append('<p>The File APIs are not fully supported by your browser.</p>');
            }
        });
    }

    // Sends riders a channel's applies, stops and shocks, and after a reconnect the
    // channel as this page plays it
    #sendChannel(channel) {
        const session = this.#session;
        const lastSent = this.#lastSent;
        const $channelCol = $(`#${channel}-channel-column`);
        const stampMode = (ch) => this.#stampMode(ch);
        const emitChannel = (ch, data, notSent) => this.#emitChannel(ch, data, notSent);

        // helper function to assemble the data we want to send to the server,
        // including all signal generation parameters
        const getDataToSend = function (options = {}) {
            const data = {
                sessId: session.sessId,
                driverToken: session.driverToken,
                active: true,
                volume: parseFloat($channelCol.find('input[name="volume"]').val()),
                freq: parseFloat($channelCol.find('input[name="frequency"]').val()),
                amType: $channelCol.find('select[name="am-type"]').val(),
                amDepth: parseFloat($channelCol.find('input[name="am-depth"]').val()),
                amFreq: parseFloat($channelCol.find('input[name="am-frequency"]').val()),
                amType2: proModeField('am2-type', $channelCol.find('select[name="am2-type"]').val()),
                amDepth2: parseFloat($channelCol.find('input[name="am2-depth"]').val()),
                amFreq2: parseFloat($channelCol.find('input[name="am2-frequency"]').val()),
                fmType: $channelCol.find('select[name="fm-type"]').val(),
                fmDepth: parseFloat($channelCol.find('input[name="fm-depth"]').val()),
                fmFreq: parseFloat($channelCol.find('input[name="fm-frequency"]').val()),
                rampTarget: parseFloat($channelCol.find('input[name="ramp-target"]').val()),
                rampRate: parseFloat($channelCol.find('input[name="ramp-rate"]').val()),
                freqRampRate: parseFloat($channelCol.find('input[name="freq-ramp-rate"]').val()),
                tOn: parseFloat(proModeField('ton', $channelCol.find('input[name="ton"]').val())),
                tOff: parseFloat(proModeField('toff', $channelCol.find('input[name="toff"]').val())),
                tAtt: parseFloat(proModeField('tatt', $channelCol.find('input[name="tatt"]').val())),
            };
            const amMode = stampMode(channel);
            if (amMode !== undefined) data.amMode = amMode;
            if (options?.stopAtTarget === true) data.stopAtTarget = true;
            if (options?.amFollowsRamp === true) data.amFollowsRamp = true;
            return data;
        };

        // helper function to assemble the pain function data to send it to the server
        const getPainDataToSend = function () {
            return {
                sessId: session.sessId,
                driverToken: session.driverToken,
                volume: 0.01 * parseFloat($('input[name="pain-volume"]').val()),
                frequency: parseFloat($('input[name="pain-frequency"]').val()),
                shockDuration: parseFloat($('input[name="pain-duration"]').val()),
                timeBetweenShocks: parseFloat($('input[name="pain-time-between"]').val()),
                numberOfShocks: parseInt($('input[name="pain-number"]').val()),
            };
        };

        this.#dataFor[channel] = getDataToSend;

        // register event listeners for applying changes, stopping a channel and using
        // the pain tool (total 6 events, 3 per channel)
        const channelNotSent = 'riders get these settings once it is back';
        $(window).on(`applied-${channel}`, (e, options) => {
            const data = getDataToSend(options);
            data.active = true;
            lastSent[channel] = data;
            emitChannel(channel, data, channelNotSent);
            return false;
        });

        $(window).on(`stopped-${channel}`, () => {
            const data = getDataToSend();
            data.active = false;
            lastSent[channel] = data;
            emitChannel(channel, data, channelNotSent);
            return false;
        });

        // The fade message already told riders and the server to stop at its target;
        // this page stops too, and its next resend carries the stop.
        $(window).on(`stopped-at-target-${channel}`, () => {
            if (lastSent[channel]) lastSent[channel].active = false;
            return false;
        });

        // A ramp's progress, so a resend starts riders where the driver's ramp is
        $(window).on(`ramped-${channel}`, (e, values) => {
            if (lastSent[channel]) Object.assign(lastSent[channel], values);
        });

        // The channel as this page last sent it, with its ramps' progress, after a
        // reconnect: the fields may hold changes the driver has not applied, which
        // riders must not get. A channel this page has sent nothing for keeps what the
        // server has.
        $(window).on(`resend-${channel}`, () => {
            if (!lastSent[channel]) return false;
            const data = { ...lastSent[channel], active: session.playing[channel] };
            const amMode = stampMode(channel);
            if (amMode !== undefined) {
                data.amMode = amMode;
            } else {
                delete data.amMode;
            }
            emitChannel(channel, data, channelNotSent);
            return false;
        });

        $(window).on(`pain-${channel}`, () => {
            const data = getPainDataToSend();
            session.emitNow(`pain-${channel}`, data);
            return false;
        });
    }
}

// ---------------------------------------------------------------------------

// The riders' traffic lights as bars, their count, and their emoji responses
function showRiderCount(counts) {
    // render traffic light bars, based on the status of the riders
    if (features.trafficLight) {
        const total = counts.total;
        const bars = [
            { colorClass: 'red', value: counts.R },
            { colorClass: 'yellow', value: counts.Y },
            { colorClass: 'green', value: counts.G },
            { colorClass: 'none', value: counts.N },
        ];

        bars.forEach((bar) => {
            const element = document.querySelector(`.traffic-bar.${bar.colorClass}`);
            if (element) element.style.width = `${total === 0 ? 0 : (bar.value / total) * 100}%`;
        });
        // With no riders the bars are empty: the strip they would fill goes too
        $('.traffic-bar-container').toggle(total > 0);
    }

    // update the rider count on the page
    $('#rider-count-number').text(counts.total);

    // render emoji responses if present
    if (features.emojiResponses && counts.emojis) {
        const row = document.getElementById('emoji-responses-row');
        if (row) {
            row.innerHTML = '';
            counts.emojis.sort().forEach((emoji) => {
                const span = document.createElement('span');
                span.className = 'emoji-response';
                span.textContent = emoji;
                row.appendChild(span);
            });

            // shrink font if needed to fit on one row
            const count = counts.emojis.length;
            if (count > 0) {
                const containerWidth = (row.parentElement || row).offsetWidth;
                const emWidth = containerWidth / count / 16; // approximate em per emoji
                if (emWidth < 1.6) {
                    const size = Math.max(0.8, containerWidth / (count * 16 * 1.6));
                    row.style.fontSize = `${size}em`;
                } else {
                    row.style.fontSize = '1.2em';
                }
            }
        }
    }
}
