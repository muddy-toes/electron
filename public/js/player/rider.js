/*
 * A rider's page: joining the session, starting to ride, and following the driver,
 * whose channel changes, shocks, bottle prompts and settings arrive over the socket.
 * The rider can stop riding at any time, and the page stops by itself when the session
 * ends or the server is out of reach for long.
 */

import { executePain, stopChannel } from './channels.js';
import * as updates from './channel-updates.js';
import { camUrlList, features } from '../page-settings.js';

// How long a rider plays on without the server, through a network blip, before both
// channels are stopped: the driver can no longer change or stop them.
const LINK_LOST_STOP_MS = 10000;

// ---------------------------------------------------------------------------

export class Rider {
    /** Whether the rider has started riding: until then the driver's changes are ignored */
    riding = false;
    #session;
    #bottle;
    #linkLostTimer = null;
    #stoppedForLostLink = false;
    #connectedBefore = false;
    #currentEmoji = null;

    constructor(session, bottle) {
        this.#session = session;
        this.#bottle = bottle;
    }

    start() {
        const socket = this.#session.socket;
        const { sessId } = this.#session;

        socket.on('disconnect', (reason) => {
            if (window.console) console.log('Disconnected (%s), reconnecting...', reason);
            clearTimeout(this.#linkLostTimer);
            // The idle timeout disconnects on purpose, and nothing reconnects until the
            // rider returns: stop at once
            const wait = reason === 'io client disconnect' ? 0 : LINK_LOST_STOP_MS;
            this.#linkLostTimer = setTimeout(() => this.#stopForLostLink(), wait);
        });

        // socket.io 4 fires connect on every reconnect; it has no reconnect event on the
        // socket. Join again, and catch up with the driver: a change or a STOP sent while
        // this page was offline never reached it.
        socket.on('connect', () => {
            clearTimeout(this.#linkLostTimer);
            this.#linkLostTimer = null;
            if (this.#connectedBefore) {
                if (window.console) console.log('Reconnected, re-registering with session...');
                socket.emit('registerRider', { sessId, amModes: updates.PLAYS_AM_MODES ?? ['fixed'] });
                if (this.riding) socket.emit('requestLast', { sessId });
                $(window).trigger('traffic-light');
                if (this.#currentEmoji) socket.emit('emojiResponse', { sessId, emoji: this.#currentEmoji });
                if (this.#stoppedForLostLink && this.riding) {
                    $('#status-message').html('<p>Reconnected: following the driver again.</p>');
                }
            }
            this.#stoppedForLostLink = false;
            this.#connectedBefore = true;
        });

        // let the server know we want to join this session and display an error
        // message if it fails
        $('#status-message').html(
            `<p>Joined session with Session ID ${sessId}. To start riding, click the button below.</p>`,
        );
        socket.emit('registerRider', { sessId, amModes: updates.PLAYS_AM_MODES ?? ['fixed'] });
        // Turned away on joining, or on joining again after a reconnect: the session has
        // ended meanwhile. A rider who was riding is stopped, since nothing can change or
        // stop their channels any more; they played on, for good.
        socket.on('riderRejected', () => {
            $('#initialize-audio').hide();
            if (this.riding) {
                this.riding = false;
                stopChannel('left');
                stopChannel('right');
                $('#rider-stop').hide();
                $('#status-message').html(`<p>Session ${sessId} has ended, so the audio is stopped.</p>`);
                return;
            }
            $('#status-message').html(`<p>Could not join session ${sessId}. Please check the Session ID.</p>`);
        });

        $('#initialize-audio').show();
        $('#initialize-audio a').on('click', () => {
            this.riding = true;
            socket.emit('requestLast', { sessId });
            $('#initialize-audio').hide();
            $('#rider-stop').show();
            $('#status-message').html('<p>Have a good ride!</p>');
            return false;
        });

        $('#rider-stop button').on('click', () => this.#stopRiding());
        document.addEventListener('keyup', (e) => {
            if (e.key === 'Escape') this.#stopRiding();
        });

        $('#ride-info').show();

        // show traffic light / emoji response container
        if (!sessId.match(/^AUTO\d+/)) {
            $('#response-items').show();
        }

        // event listeners for traffic light system
        if (features.trafficLight) {
            $(window).on('traffic-light', () => {
                const data = {
                    sessId,
                    color: $('#traffic-light button.active').data('traffic-light'),
                };
                socket.emit('trafficLight', data);
                return false;
            });
        }

        // emoji response system
        $(window).on('emoji-response', (e, emoji) => {
            this.#currentEmoji = emoji || null;
            socket.emit('emojiResponse', { sessId, emoji });
        });

        socket.on('driverLost', () => {
            const driveUrl = document.location.href.replace('/play/', '/drive/');
            $('#status-message').html(
                '<p><b>The driver has left.</b>  Give this url to someone else and they can become the driver:<br/><b></b></p>',
            );
            $('#status-message b').last().text(driveUrl);
        });

        socket.on('driverGained', () => {
            $(window).trigger('traffic-light');
            $('#status-message').html('<p>A new driver has arrived!</p>');
        });

        socket.on('driverReturned', () => {
            $(window).trigger('traffic-light');
            if ($('#status-message').text().match(/driver has left/)) {
                $('#status-message').html('<p>Your driver has returned!</p>');
            }
        });

        // receive pain events
        ['pain-left', 'pain-right'].forEach((channel) => {
            socket.on(channel, (msg) => {
                if (window.console) console.log('PAIN %o, %o', channel, msg);
                if (!this.riding) return;
                const channelName = channel === 'pain-left' ? 'left' : 'right';
                executePain(channelName, msg);
            });
        });

        socket.on('bottle', (msg) => {
            if (!this.riding) return;
            if (!msg || !msg.bottleDuration || isNaN(parseInt(msg.bottleDuration))) return;
            this.#bottle.countdown(parseInt(msg.bottleDuration));
        });

        // This is the rider updateFlags.  There is another for drivers
        socket.on('updateFlags', (msg) => showFlags(msg));

        initializeCamUrlWarningDismissal();
        $('button.apply-btn').remove();
        $('button.pain-btn').remove();
        $('button.stop-btn').remove();
        $('#phone-stop-bar').remove(); // a rider has their own STOP
        $('#drive-info').remove();
        $('#promode-toggler').remove();
    }

    #stopForLostLink() {
        this.#linkLostTimer = null;
        if (!this.riding) return;
        stopChannel('left');
        stopChannel('right');
        this.#stoppedForLostLink = true;
        $('#status-message').html(
            '<p>Lost the connection to the session, so the audio is stopped. It follows the driver again once reconnected.</p>',
        );
    }

    // A rider's own stop, by button or Escape: both channels fall silent, and so does
    // any device following them, and the driver's changes are ignored until the rider
    // starts again, from wherever the driver is then. Riders have no channel STOP
    // buttons, since those send to the whole session, so Escape stopped only devices.
    #stopRiding() {
        if (!this.riding) return;
        this.riding = false;
        stopChannel('left');
        stopChannel('right');
        $('#rider-stop').hide();
        $('#initialize-audio a').text('Audio stopped. Click here to ride again');
        $('#initialize-audio').show();
        $('#status-message').html(
            "<p>You stopped the audio. The driver's changes are ignored until you start again.</p>",
        );
    }
}

// ---------------------------------------------------------------------------

function initializeCamUrlWarningDismissal() {
    $('#cam-url .cam-url-link a').on('click', () => {
        $('#cam-url .cam-url-warning').slideUp();
    });
}

// The session's settings as the rider sees them: blindfold, Pro Mode, the driver's name,
// cam, comments, and the file playing
function showFlags(msg) {
    if (msg['blindfoldRiders']) {
        $('#controls').slideUp();
        $('#file-playing-blindfold').hide();
        $('#nocontrols').fadeIn();
    } else if (msg['blindfoldRiders'] === false) {
        $('#nocontrols').fadeOut();
        $('#file-playing-blindfold').show();
        $('#controls').slideDown();
    }

    if (msg['proMode'] !== undefined) {
        if (msg['proMode']) {
            $('.promode').slideDown();
        }
        else {
            $('.promode').slideUp();
        }
    }

    const name = (msg['driverName'] || 'Anonymous').replace(/[^A-Za-z0-9' !@.^&-]/g, '');
    $('#driver-nametag .nametag').text(name);

    if (msg['camUrl']) {
        if (camUrlList.length === 0) {
            const $camLink = $('<a target="_blank"></a>');
            $camLink.attr('href', msg['camUrl']);
            $camLink.text(msg['camUrl']);
            $('#cam-url .cam-url-link').empty().append($camLink);
            initializeCamUrlWarningDismissal();
            $('#cam-url .cam-url-warning').show();
        } else {
            const camlistItem = camUrlList.filter((item) => item.name === msg['camUrl'])[0];
            if (camlistItem !== undefined) {
                if (camlistItem['url'] === undefined && camlistItem['message'] !== undefined) {
                    $('#cam-url .cam-url-link').text(camlistItem['message']);
                } else {
                    const $camListLink = $('<a target="_blank"></a>');
                    $camListLink.attr('href', camlistItem['url']);
                    $camListLink.text(camlistItem['name']);
                    $('#cam-url .cam-url-link').empty().append($camListLink);
                }
            }
        }
        $('#cam-url').fadeIn();
    } else {
        $('#cam-url').fadeOut();
    }

    if (msg['filePlaying']) {
        $('#file-playing .file-playing-info').text(msg['filePlaying']);
        $('#file-playing .file-driver-info').text(`by ${msg['fileDriver'] || 'Unknown'}`);
        $('#file-playing').fadeIn();
    } else {
        $('#file-playing').fadeOut();
    }

    if (msg['driverComments']) {
        $('#comments .message').text(msg['driverComments']);
        $('#comments').fadeIn();
    } else {
        $('#comments').fadeOut();
    }
}
