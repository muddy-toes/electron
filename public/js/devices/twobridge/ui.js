// TwoBridge UI Management
// Handles the TwoBridge panel: connecting and what ended the last connection, the box's mode,
// knobs and supply, min power, Swap A/B, the start ramp, Start output and E-STOP. What
// every device panel shares (settings, frequency mapping) is DevicePanel, in
// device-panel.js.
// The panel's buttons and fields are wired by DevicePanel.bindControls().

import { DevicePanel } from '../device-panel.js';
import { describeError } from '../device-output.js';
import { isAudioRunning, isPausedWhilePlaying } from '../oscillator-sample.js';
import { TwoBridgeDevice, twoBridgeDevice } from './device.js';
import { VOLUME_MAX } from './protocol.js';
import { features } from '../../page-settings.js';

const MODE_LABELS = {
    menu: 'Menu',
    bridge: 'Bridge',
    continuous: 'Continuous',
    'amp wave': 'Amp Wave',
    'feel wave': 'Feel Wave',
    'wave editor': 'Wave Editor',
};

// A knob's arc: three quarters of the circle, of which the volume takes its share.
const KNOB_CIRCUMFERENCE = 2 * Math.PI * 40;
const KNOB_ARC = KNOB_CIRCUMFERENCE * 0.75;

const $ = id => document.getElementById(id);

let panel = null;

// The ending render last showed, so each opens the panel only once
let shownEnding = null;

function device() {
    return twoBridgeDevice;
}

function initTwoBridgeUI() {
    if (!features.twobridge) return;
    if (!$('twobridge-panel') || !device()) return;

    panel = new DevicePanel('twobridge', device());
    panel.showSettings();
    panel.bindControls({
        enable: enableTwoBridge,
        toggle: () => panel.toggle(),
        start: twoBridgeStart,
        estop: twoBridgeEmergencyStop,
        connect: twoBridgeConnect,
        reconnect: twoBridgeReconnect,
        disconnect: twoBridgeDisconnect,
    }, updateTwoBridgeSetting);
    showMinimum();
    showStartRamp();
    device().onStatusChange = render;
    $('twobridge-status-text').addEventListener('click', resumeAudioIfPaused);
    device().onError = error => panel.reportError(error);

    render();
    setInterval(render, 200);
}

// The header's Enable TwoBridge: shows the panel, or hides it and disconnects
function enableTwoBridge() {
    if (!panel) return;
    if (panel.isShown()) return panel.close(twoBridgeDisconnect);

    if (!TwoBridgeDevice.isSupported()) {
        panel.show({ restoreExpanded: false });
        $('twobridge-browser-warning').style.display = 'block';
        $('twobridge-scan-buttons').style.display = 'none';
        $('twobridge-settings').style.display = 'none';
        panel.setExpanded(true);
        return;
    }

    panel.show();
}

// Everything from the device's state: run on every status change, and five times a
// second, as a stall, a lost Bridge or Escape can end output without a click here.
function render() {
    const twoBridge = device();
    const state = twoBridge.getState();
    const connected = twoBridge.connected;

    // While connected, what keeps the box silent comes first: an E-STOP, or the page's
    // audio paused while playing, which the status line then resumes when clicked
    const statusText = $('twobridge-status-text');
    statusText.classList.remove('connected', 'disconnected', 'connecting', 'estopped', 'paused');
    if (connected && twoBridge.eStopped) {
        statusText.classList.add('estopped');
        statusText.textContent = 'Status: E-STOPPED: select Bridge on the box, then press Start output';
    } else if (connected && twoBridge.playing && isPausedWhilePlaying()) {
        statusText.classList.add('paused');
        statusText.textContent = "Status: Silent: the page's audio is paused. Click here to resume it";
    } else if (connected) {
        statusText.classList.add('connected');
        statusText.textContent = 'Status: Connected';
    } else if (twoBridge.connecting) {
        statusText.classList.add('connecting');
        statusText.textContent = 'Status: Connecting...';
    } else {
        statusText.classList.add('disconnected');
        statusText.textContent = 'Status: Disconnected';
    }

    // What the box reports, while connected
    $('twobridge-facts').textContent = connected ? factsText(state) : '';
    const mode = $('twobridge-mode');
    mode.hidden = !connected;
    if (connected) {
        const [tone, text] = modeOf(state);
        mode.dataset.tone = tone;
        mode.textContent = text;
    }
    $('twobridge-device').hidden = !connected;
    $('twobridge-disconnect-buttons').style.display = connected ? 'flex' : 'none';
    if (connected) {
        showKnob($('twobridge-knob-a'), 'A', state.volumeA);
        showKnob($('twobridge-knob-b'), 'B', state.volumeB);
    }
    $('twobridge-swap').checked = twoBridge.swapChannels;

    // Not connected: what ended the last connection, and the ways back
    const ending = connected ? null : twoBridge.ending;
    $('twobridge-ended').hidden = ending === null;
    $('twobridge-ended-title').textContent = ending?.title ?? '';
    $('twobridge-ended-detail').textContent = ending?.detail ?? '';
    $('twobridge-reconnect-btn').hidden = ending?.isFinal ?? false;
    $('twobridge-reconnect-btn').disabled = twoBridge.connecting;
    $('twobridge-scan-buttons').style.display = connected || !TwoBridgeDevice.isSupported() ? 'none' : 'flex';
    $('twobridge-connect-btn').disabled = twoBridge.connecting;

    renderSummary(state, ending);
    $('twobridge-start-btn').style.display = connected && !twoBridge.playing ? 'inline-block' : 'none';

    // A new ending opens a collapsed panel, which hides it, once
    if (ending !== null && ending !== shownEnding && panel?.isShown()) panel.setExpanded(true);
    shownEnding = ending;
}

// The header, readable with the panel closed: the knobs and a dot, green while output
// can reach the box, amber while it can't or a connection ended with a reason
function renderSummary(state, ending) {
    const twoBridge = device();
    let summary = '';
    let tone = ending ? 'warn' : null;
    if (twoBridge.connecting) {
        summary = '· Connecting...';
        tone = null;
    } else if (twoBridge.connected) {
        // What keeps it silent goes first, so a closed panel shows it too
        const paused = twoBridge.playing && isPausedWhilePlaying();
        const silent = twoBridge.eStopped ? '· E-STOPPED ' : paused ? '· audio paused ' : '';
        const knobs = state.volumeA === null
            ? ''
            : `· A ${knobText(state.volumeA)} · B ${knobText(state.volumeB)}`;
        summary = (silent + knobs).trim();
        tone = isPlayable(state) && twoBridge.playing && !paused ? 'ok' : 'warn';
    }
    $('twobridge-summary').textContent = summary;
    const dot = $('twobridge-dot');
    dot.hidden = tone === null;
    if (tone !== null) dot.dataset.tone = tone;
}

// The mode as the box names it, and what to do. The box plays for the page only in
// Bridge, and only after Start output here.
function modeOf(state) {
    if (state.supply?.kind === 'switchedOff') return ['warn', 'Switch the box on'];
    if (state.mode === null) return ['warn', 'Waiting for the box'];
    if (state.mode === 'bridge') return state.playing ? ['ok', 'In Bridge'] : ['warn', 'In Bridge: press Start output'];
    return ['warn', `In ${MODE_LABELS[state.mode] || 'an unknown mode'}: switch the box to Bridge`];
}

function isPlayable(state) {
    return state.mode === 'bridge' && state.supply?.kind !== 'switchedOff';
}

function factsText(state) {
    const facts = [];
    if (state.version) facts.push(`firmware ${state.version}`);
    const supply = supplyText(state.supply);
    if (supply) facts.push(supply);
    return facts.join(' · ');
}

// A knob as the box's VOL page shows it: Off at 0, FINE's quarter steps as decimals.
function knobText(volume) {
    if (volume === null) return '–';
    return volume === 0 ? 'Off' : String(volume);
}

// One of the box's knobs as an arc over three quarters of a circle, with its volume in
// the middle: a dash while the box has said nothing, Off at zero.
function showKnob(svg, letter, volume) {
    const share = volume === null ? 0 : Math.min(volume / VOLUME_MAX, 1);
    const text = knobText(volume);
    const arc = (KNOB_ARC * share).toFixed(1);
    svg.querySelector('.value').setAttribute('stroke-dasharray', `${arc} ${KNOB_CIRCUMFERENCE.toFixed(1)}`);
    svg.querySelector('text').textContent = text;
    svg.setAttribute('aria-label', volume === null ? `Knob ${letter}` : `Knob ${letter} at ${text}`);
}

// The box's supply as the strip shows it, from the firmware's thresholds.
function supplyText(supply) {
    switch (supply?.kind) {
        case 'switchedOff':
            return 'Switched off';
        case 'mains':
            return 'Mains';
        case 'empty':
            return 'Battery empty';
        case 'battery':
            return `Battery ${supply.percent}%`;
        default:
            return '';
    }
}

function showMinimum() {
    for (const letter of ['a', 'b']) {
        const value = device().settings[`minimum${letter.toUpperCase()}`];
        $(`twobridge-minimum-${letter}`).value = value;
        $(`twobridge-minimum-${letter}-display`).textContent = `${value}%`;
    }
}

function showStartRamp() {
    const seconds = device().settings.startRampSeconds;
    $('twobridge-start-ramp').value = seconds;
    $('twobridge-start-ramp-display').textContent = `${seconds.toFixed(1)} s`;
}

// While the page's audio is paused, the status line resumes it
function resumeAudioIfPaused() {
    if (!device().connected || isAudioRunning()) return;
    getAudioContext().resume().then(render, e => panel.reportError(e));
}

// A failure has set the device's ending, which the panel shows; a cancelled chooser
// changes nothing.
async function connectWith(connect) {
    if (!panel) return;
    panel.clearError();
    try {
        await connect();
    } catch (e) {
        if (e.message === 'No device selected') {
            console.info('TwoBridge connect ended:', e.message);
        } else {
            // The link's codes (ping-failed, ...) carry what went wrong underneath
            console.error('TwoBridge connect failed:', e, ...(e.cause ? ['caused by', e.cause] : []));
        }
    }
    render();
}

function twoBridgeConnect() {
    return connectWith(() => device().connect());
}

function twoBridgeReconnect() {
    return connectWith(() => device().reconnect());
}

async function twoBridgeDisconnect() {
    try {
        await device().disconnect();
    } catch (e) {
        console.error('TwoBridge disconnect failed:', e);
        panel?.showError(`Disconnect failed: ${describeError(e)}`);
    }
}

async function twoBridgeEmergencyStop() {
    await device().emergencyStop();
    render();
}

async function twoBridgeStart() {
    await device().start();
    render();
}

// Swap A/B is the device's, not a saved setting
function updateTwoBridgeSetting(setting, value) {
    if (setting === 'swapChannels') {
        device().swapChannels = !!value;
        return;
    }
    panel.updateSetting(setting, value);
    if (setting === 'minimumA' || setting === 'minimumB') showMinimum();
    if (setting === 'startRampSeconds') showStartRamp();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTwoBridgeUI);
} else {
    initTwoBridgeUI();
}
