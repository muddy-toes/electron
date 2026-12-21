/*
 * The light and dark themes, with the toggler in each page's header, the choice
 * remembered in a cookie. The server sends each page in the theme picked, or with none
 * picked in the system's (the dark stylesheet's media, in partials/head.ejs): the toggle
 * flips the one showing.
 */

const THEME_COOKIE_DAYS = 30;

function toggleTheme() {
    const stylesheet = document.getElementById('darkmode-stylesheet');
    const dark = !window.matchMedia(stylesheet.media).matches;
    stylesheet.media = dark ? 'all' : 'not all';
    setThemeCookie(dark ? 'dark' : 'light', THEME_COOKIE_DAYS);
}

function setThemeCookie(value, days) {
    const expires = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toUTCString();
    document.cookie = `theme=${value};expires=${expires};path=/;SameSite=Lax`;
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('theme-toggler')?.addEventListener('click', toggleTheme);
});
