/*
 * Pro Mode: the player's extra controls, for SmartStim 4 files: a second AM and the
 * on/off cycle. Shown or hidden with the toggler, and remembered in a cookie.
 */

let promode = false;

// The values the Pro Mode fields play with while Pro Mode is off: a continuous signal,
// and no second AM
const PROMODE_NEUTRAL = { ton: 0.1, tatt: 0.1, toff: 0, 'am2-type': 'none' };

/**
 * A Pro Mode field's value as a driver plays and sends it. With Pro Mode off its fields
 * are hidden, but they played all the same: an on/off cycle or a second AM, from a
 * script played earlier or set before Pro Mode was turned off, went on with no control
 * in sight to change it. Riders play what the driver sent, so on their page, where
 * window.drivesProFields is not set, the field is what it says.
 */
export function proModeField(name, value) {
    if (window.drivesProFields !== true || promode || !(name in PROMODE_NEUTRAL)) return value;
    return PROMODE_NEUTRAL[name];
}

/** Applies the choice saved in the cookie, if there is one */
export function loadPromode() {
    // The cookie holds "true" or "false" as text; togglePromode takes a boolean, and did
    // nothing with the text, so the saved choice was never applied
    const savedPromode = getPromodeCookie();
    if (savedPromode === 'true' || savedPromode === 'false') {
        togglePromode(savedPromode === 'true');
    }
}

/**
 * Shows or hides the Pro Mode controls, and names what the button does next. Neither
 * saves the choice nor tells the session: for a session's own setting, on the driver's
 * page after a reload.
 */
export function showPromode(on) {
    promode = on;
    if (on) $('.promode').slideDown();
    else $('.promode').slideUp();
    $('#promode-toggler').text(on ? 'Disable Pro Mode' : 'Enable Pro Mode');
}

/** Shows or hides the Pro Mode controls: as `forcemode` says, or the other way round */
export function togglePromode(forcemode = null) {
    if (forcemode === false || (forcemode === null && promode === true)) {
        showPromode(false);
        setPromodeCookie('false', 30); // Save the user's choice in a cookie
        $(document).trigger('promode-off');
    } else if (forcemode === true || (forcemode === null && promode === false)) {
        showPromode(true);
        setPromodeCookie('true', 30); // Save the user's choice in a cookie
        $(document).trigger('promode-on');
    }
}

function setPromodeCookie(value, days) {
    const name = 'promode';
    const d = new Date();
    d.setTime(d.getTime() + (days * 24 * 60 * 60 * 1000));
    const expires = `expires=${d.toUTCString()}`;
    document.cookie = `${name}=${value};${expires};path=/`;
}

function getPromodeCookie() {
    const name = 'promode';
    const nameEQ = `${name}=`;
    const ca = document.cookie.split(';');
    for (let i = 0; i < ca.length; i++) {
        let c = ca[i];
        while (c.charAt(0) === ' ') c = c.substring(1, c.length);
        if (c.indexOf(nameEQ) === 0) return c.substring(nameEQ.length, c.length);
    }
    return null;
}

/** The toggler in the page's header */
export function initPromodeToggler() {
    $('#promode-toggler').on('click', () => togglePromode());
}
