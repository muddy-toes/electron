/*
 * The session this page takes part in: its mode and ID, from the URL, the socket to the
 * server, the driver's token once the server has given one, and whether each channel
 * is playing as the session has it.
 */

import { idleTimeoutHours } from '../page-settings.js';

// ---------------------------------------------------------------------------

export class Session {
    /** 'play' for a rider, 'drive' for the driver */
    mode;
    sessId;
    socket;
    /** Set once the server has registered this page as the driver */
    driverToken = '';
    /**
     * Whether each channel is playing as the session has it: started by Apply or a
     * channel update, stopped by STOP or one. Not the oscillator's own state: a pain
     * sequence plays on a stopped channel's oscillator, and the channel stays stopped.
     */
    playing = { left: false, right: false };

    constructor() {
        const pathParts = window.location.pathname.split('/');
        this.mode = pathParts[2];
        this.sessId = pathParts[3];
        this.socket = io({
            reconnection: true, // Enable auto-reconnection (default: true)
            reconnectionAttempts: Infinity, // Number of attempts (default: Infinity)
            reconnectionDelay: 1000, // Initial delay in ms (default: 1000)
            reconnectionDelayMax: 5000, // Maximum delay (default: 5000)
            randomizationFactor: 0.5, // Randomization factor (default: 0.5)
        });
    }

    /** Follows the channels' starts and stops on this page */
    trackPlaying() {
        $(window).on(
            'applied-left applied-right stopped-left stopped-right stopped-at-target-left stopped-at-target-right',
            (e) => {
                const parts = e.type.split('-');
                const kind = parts[0];
                const channel = parts[parts.length - 1];
                this.playing[channel] = kind === 'applied';
            },
        );
    }

    /**
     * Disconnects a tab hidden for idleTimeoutHours (6 unless configured; 0 never), so
     * riders left open in the background do not pile up on long sessions. Back on the
     * tab, the rider reconnects with a button.
     */
    disconnectWhenIdle() {
        const IDLE_TIMEOUT_MS = idleTimeoutHours * 60 * 60 * 1000;
        if (this.sessId === 'solo' || !(IDLE_TIMEOUT_MS > 0)) return;
        let idleTimer = null;
        let idleDisconnected = false;

        $('#idle-reconnect-btn').on('click', () => {
            $('#idle-disconnect-overlay').css('display', 'none');
            idleDisconnected = false;
            this.socket.connect();
        });

        document.addEventListener('visibilitychange', () => {
            if (document.hidden) {
                if (!idleDisconnected) {
                    idleTimer = setTimeout(() => {
                        if (window.console) console.log('Tab idle, disconnecting');
                        idleDisconnected = true;
                        this.socket.disconnect();
                    }, IDLE_TIMEOUT_MS);
                }
            } else {
                if (idleTimer) {
                    clearTimeout(idleTimer);
                    idleTimer = null;
                }
                if (idleDisconnected) {
                    $('#idle-disconnect-overlay').css('display', 'flex');
                }
            }
        });
    }

    /**
     * Sends a driver's event to riders, or nothing while offline. socket.io queues what
     * is emitted while offline and sends it all on reconnect: shocks or a bottle prompt
     * clicked during an outage reached every rider minutes later, at once. Not volatile:
     * socket.io drops a volatile event whenever another went out in the same tick, as a
     * script step's channel update and shock do, even while connected.
     * A channel update not sent is not lost: the driver's settings as they are then are
     * sent once reconnected. A shock or bottle prompt is, and the driver is told.
     */
    emitNow(event, data, notSent = 'that was not sent to riders') {
        if (this.socket.connected) {
            this.socket.emit(event, data);
            return;
        }
        $('#status-message .not-sent').remove();
        $('#status-message').append(`<p class="not-sent"><b>Not connected to the server: ${notSent}.</b></p>`);
    }
}

// ---------------------------------------------------------------------------

let transientCount = 1;

/** A status line that slides away after 5 seconds */
export function transientMessage(text) {
    const tidx = transientCount++;
    // As text: messages can carry a loaded file's comments, which must not run as HTML
    $('#status-message').append($(`<p class="transient" id="transient${tidx}"></p>`).text(text));
    setTimeout(() => {
        $(`#transient${tidx}`).slideUp(1000, function () {
            $(this).remove();
        });
    }, 5000);
}
