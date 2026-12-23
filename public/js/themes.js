/*
 * The light and dark themes, with the toggler in each page's header, the choice
 * remembered in a cookie. The server sends each page in the theme picked, or with none
 * picked in the system's (the dark stylesheet's media, in partials/head.ejs): the toggle
 * flips the one showing. Flipping it to the system's own theme drops the pick, so the
 * page follows the system again, as it changes.
 */

const THEME_COOKIE_DAYS = 30;
const SYSTEM_DARK = '(prefers-color-scheme: dark)';

function isDark() {
    return window.matchMedia(document.getElementById('darkmode-stylesheet').media).matches;
}

// The button says what a click does: the theme showing, the system's or the one picked
function nameToggler() {
    const button = document.getElementById('theme-toggler');
    if (button) button.textContent = isDark() ? 'Disable Dark Mode' : 'Enable Dark Mode';
}

// Tells what draws in the theme's colours itself, as the analyzer's charts, to redraw
function themeChanged() {
    nameToggler();
    document.dispatchEvent(new Event('themechange'));
}

function toggleTheme() {
    const dark = !isDark();
    const stylesheet = document.getElementById('darkmode-stylesheet');
    if (dark === window.matchMedia(SYSTEM_DARK).matches) {
        stylesheet.media = SYSTEM_DARK;
        setThemeCookie('', -1);
    } else {
        stylesheet.media = dark ? 'all' : 'not all';
        setThemeCookie(dark ? 'dark' : 'light', THEME_COOKIE_DAYS);
    }
    themeChanged();
}

function setThemeCookie(value, days) {
    const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toUTCString();
    document.cookie = `theme=${value};expires=${expires};path=/;SameSite=Lax`;
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('theme-toggler')?.addEventListener('click', toggleTheme);
    nameToggler();
    // With no theme picked the page follows the system's, as it changes
    window.matchMedia(SYSTEM_DARK).addEventListener('change', themeChanged);
});
