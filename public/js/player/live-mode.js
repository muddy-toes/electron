/*
 * The mode this page lives in: the instance's AM mode from its page settings, except on
 * the driver's page, which stays Fixed until the server's reply to the latest
 * registerDriver advertises that it plays the instance's mode.
 */

import { DEFAULT_AM_MODE, knownModes } from '/shared/am-modes.js';
import { instanceAmMode } from '../page-settings.js';

const KNOWN_MODES = new Set(knownModes());

// The server's advertisement since the latest registration, or null
let advertisement = null;

function driverPage() {
    return window.location.pathname.split('/')[2] === 'drive';
}

/** A registerDriver is being sent: forget the advertisement before this one */
export function noteRegistration() {
    advertisement = null;
}

/** Keep the server's reply, if its supported list is an array of known mode ids */
export function advertise(payload) {
    if (!payload || typeof payload !== 'object') return;
    const supported = payload.supported;
    if (!Array.isArray(supported)) return;
    for (const id of supported) {
        if (!KNOWN_MODES.has(id)) return;
    }
    advertisement = { instance: payload.instance, supported: [...supported] };
}

/** Whether the server has advertised since the latest registration */
export function advertised() {
    return advertisement !== null;
}

/** The modes the server advertised since the latest registration, or Fixed alone */
export function advertisedModes() {
    return advertisement ? [...advertisement.supported] : [DEFAULT_AM_MODE];
}

/** The mode this page's channels live in */
export function liveMode() {
    if (!driverPage()) return instanceAmMode;
    if (advertisement && advertisement.supported.includes(instanceAmMode)) return instanceAmMode;
    return DEFAULT_AM_MODE;
}
