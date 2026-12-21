/*
 * The bottle prompt: a countdown over the rider's page, and on the driver's the same
 * countdown in small, and prompts sent by themselves at random times, as often as the
 * driver picks.
 */

import { autoBottleConfig } from '../page-settings.js';

// ---------------------------------------------------------------------------

export class BottleCountdown {
    #secs = 0;
    // The countdown's one timer: each prompt started its own, so a second prompt during
    // a countdown counted down two seconds every second
    #timer;

    /** Counts down from `secs`, or on from where it is */
    countdown(secs = 0) {
        clearTimeout(this.#timer);
        if (secs > 0) this.#secs = secs;
        if (this.#secs === 0) {
            $('#trigger-bottle-prompt').prop('disabled', false); // re-enable the trigger button
            $('.bottle-countdown, #rider-bottle-countdown').fadeOut(); // hide the blocker and driver's display
            return false;
        }

        setLastBottleTime();

        /* Most of this is positioning the bottle and digits.  I set their
         * opacities to 0.01 and show them to get their width, since you can't get
         * the width of a display:none object, then set the opacity to 1 to show it.
         *
         * The rider display is #rider-bottle-countdown which contains a .bottle-countdown and the
         * driver's display is just a .bottle-countdown because it's much simpler.
         */
        const center_line_px = $(window).width() / 2;
        const bottle_img = $('#rider-bottle-countdown img');
        bottle_img.css('opacity', '0.01');
        $('#rider-bottle-countdown').show(); // the modal background blocker
        const img_width = bottle_img.width();
        bottle_img.css('left', `${center_line_px - img_width / 2}px`).css('opacity', '1');
        $('#trigger-bottle-prompt').prop('disabled', true); // disable the trigger button while we're counting
        $('.bottle-countdown .seconds').text(this.#secs.toString());
        const rider_seconds_div = $('#rider-bottle-countdown .seconds');
        rider_seconds_div.css('opacity', '0.01');
        $('.bottle-countdown').css('display', 'inline-block');
        rider_seconds_div.css('left', `${center_line_px - (rider_seconds_div.width() / 2)}px`).css('opacity', '1');
        $('.bottle-countdown').fadeOut(800);
        this.#timer = setTimeout(() => {
            if (this.#secs > 0) {
                this.#secs--;
                this.countdown();
            }
        }, 1000);
    }
}

function setLastBottleTime() {
    const now = new Date();
    let hours = now.getHours();
    let ampm = 'AM';
    if (hours >= 12) ampm = 'PM';
    if (hours >= 13) hours -= 12;
    const timestr = `${hours}:${String(now.getMinutes()).padStart(2, '0')} ${ampm}`;
    $('.lastBottle').text(`Last bottle prompt at: ${timestr}`);
    $('.lastBottleTime').text(timestr);
}

/** Lights up the driver's session info for as long as a prompt counts down */
export function highlightDriveInfo(durationSecs) {
    const $driveInfo = $('#drive-info');
    $driveInfo.addClass('bottle-highlight');
    setTimeout(() => {
        $driveInfo.removeClass('bottle-highlight');
    }, durationSecs * 1000);
}

// ---------------------------------------------------------------------------

/**
 * The driver's automatic prompts: each at a random time within the range the site's
 * autoBottle config gives the intensity picked, the next once the last has counted down.
 */
export class AutoBottle {
    #session;
    #countdown;
    #timerId = null;
    #statusTimerId = null;
    #nextFireTime = null;

    constructor(session, countdown) {
        this.#session = session;
        this.#countdown = countdown;
    }

    schedule() {
        this.clear();
        const intensity = $('#auto-bottle-intensity').val();
        if (
            intensity === 'off' || !autoBottleConfig || !autoBottleConfig[intensity]
        ) {
            $('#auto-bottle-status').text('');
            return;
        }

        const range = autoBottleConfig[intensity];
        const minSecs = range[0];
        const maxSecs = range[1];
        const delaySecs = Math.floor(Math.random() * (maxSecs - minSecs + 1)) + minSecs;
        this.#nextFireTime = Date.now() + delaySecs * 1000;

        this.#timerId = setTimeout(() => {
            const secs = parseInt($('#bottle-duration').val()) || 5;
            const { sessId, driverToken } = this.#session;
            this.#session.emitNow('triggerBottle', { sessId, driverToken, bottleDuration: secs });
            this.#countdown.countdown(secs);
            highlightDriveInfo(secs);

            // Schedule the next one after the countdown finishes
            this.#timerId = null;
            this.#nextFireTime = null;
            if (this.#statusTimerId) {
                clearInterval(this.#statusTimerId);
                this.#statusTimerId = null;
            }
            $('#auto-bottle-status').text('');
            this.scheduleAfter(secs);
        }, delaySecs * 1000);

        this.#updateStatus();
        this.#statusTimerId = setInterval(() => this.#updateStatus(), 15000);
    }

    /** Schedules the next once a prompt of `secs` has counted down, unless turned off */
    scheduleAfter(secs) {
        const countdownMs = secs * 1000 + 500;
        setTimeout(() => {
            if ($('#auto-bottle-intensity').val() !== 'off') {
                this.schedule();
            }
        }, countdownMs);
    }

    clear() {
        if (this.#timerId) {
            clearTimeout(this.#timerId);
            this.#timerId = null;
        }
        if (this.#statusTimerId) {
            clearInterval(this.#statusTimerId);
            this.#statusTimerId = null;
        }
        this.#nextFireTime = null;
        $('#auto-bottle-status').text('');
    }

    #updateStatus() {
        if (!this.#nextFireTime) {
            $('#auto-bottle-status').text('');
            return;
        }
        const remainingSecs = Math.max(0, Math.round((this.#nextFireTime - Date.now()) / 1000));
        const mins = Math.floor(remainingSecs / 60);
        if (mins > 0) {
            $('#auto-bottle-status').text(`(next in ~${mins}m)`);
        } else {
            $('#auto-bottle-status').text('(next in <1m)');
        }
    }
}
