// 2B UI Management
// Handles UI bindings and updates for the 2B panel: connecting, the status line, Start
// output and E-STOP. What every device panel shares (settings, sliders, frequency
// mapping, keys, errors) is DevicePanel, in device-panel.js.
// Loaded as a module after twob-device.js, so window.twoBDevice exists when this runs.

const MODE_LABELS = {
    menu: 'Menu',
    bridge: 'Bridge',
    continuous: 'Continuous',
    'amp wave': 'Amp Wave',
    'feel wave': 'Feel Wave',
    'wave editor': 'Wave Editor',
    unknown: 'Unknown mode'
};

const $ = id => document.getElementById(id);

let panel = null;

function device() {
    return window.twoBDevice;
}

function initTwoBUI() {
    if (typeof feature_twobridge === 'undefined' || !feature_twobridge) return;
    if (!$('twob-panel') || !device()) return;

    panel = new DevicePanel('twob', device());
    panel.showSettings();
    device().onStatusChange = updateStatusUI;
    device().onError = handleError;

    setInterval(updateLiveValues, 200);
}

// Enable 2B - called from button click
window.enableTwoB = function() {
    if (!panel) return;

    if (!TwoBDevice.isSupported()) {
        panel.show({ restoreExpanded: false });
        $('twob-browser-warning').style.display = 'block';
        $('twob-scan-buttons').style.display = 'none';
        document.querySelector('#twob-panel .coyote-settings').style.display = 'none';
        panel.setExpanded(true);
        return;
    }

    panel.show();
};

function updateStatusUI(status) {
    const statusText = $('twob-status-text');
    if (!statusText) return;

    statusText.classList.remove('connected', 'disconnected', 'scanning', 'connecting');

    switch (status) {
        case 'disconnected':
            statusText.classList.add('disconnected');
            statusText.textContent = 'Status: Disconnected';
            $('twob-scan-buttons').style.display = 'flex';
            $('twob-disconnect-buttons').style.display = 'none';
            $('twob-live-values').style.display = 'none';
            $('twob-connect-btn').disabled = false;
            break;
        case 'connecting':
            statusText.classList.add('connecting');
            statusText.textContent = 'Status: Connecting...';
            $('twob-connect-btn').disabled = true;
            break;
        case 'connected': {
            const state = device().getState();
            const firmware = state.version ? ' (firmware ' + state.version + ')' : '';
            if (state.supply?.kind === 'switchedOff') {
                // Amber: the cable keeps its controller running, but nothing plays
                statusText.classList.add('connecting');
                statusText.textContent = 'Status: Connected to TwoBridge (2B)' + firmware + ' - switched off, switch it on';
            } else if (state.mode === 'bridge') {
                statusText.classList.add('connected');
                // At knob volume Off nothing comes out, whatever is sent
                const knobsOff = state.volumeA === 0 && state.volumeB === 0;
                statusText.textContent = 'Status: Connected to TwoBridge (2B)' + firmware + ' - Bridge'
                    + (state.playing ? '' : ', press Start output')
                    + (knobsOff ? ', turn up A and B on the box' : '');
            } else {
                // Amber: linked, but the box will not play until Bridge is selected on it
                statusText.classList.add('connecting');
                const mode = MODE_LABELS[state.mode] || 'waiting for status';
                statusText.textContent = 'Status: Connected to TwoBridge (2B)' + firmware + ' - ' + mode + ', select Bridge on the box';
            }
            $('twob-scan-buttons').style.display = 'none';
            $('twob-disconnect-buttons').style.display = 'flex';
            $('twob-live-values').style.display = 'block';
            break;
        }
    }
    updateStartButton();
}

function updateLiveValues() {
    if (!device().connected) return;

    const state = device().getState();
    $('twob-val-a').textContent = outputText(state.outputA, state.rateA);
    $('twob-val-b').textContent = outputText(state.outputB, state.rateB);
    $('twob-knob-a').textContent = knobText(state.volumeA);
    $('twob-knob-b').textContent = knobText(state.volumeB);
    $('twob-supply').textContent = supplyText(state.supply);
    // A stall, a lost Bridge or Escape can end output without a click here.
    updateStartButton();
}

// What is sent on a channel: its share of the knob level and its rate, or a dash while
// nothing is (not playing, or the box is out of Bridge).
function outputText(percent, rate) {
    return rate === null ? '–' : percent + '% @ ' + rate + ' Hz';
}

// A knob as the box's VOL page shows it: Off at 0, FINE's quarter steps as decimals.
function knobText(volume) {
    if (volume === null) return '–';
    return volume === 0 ? 'Off' : String(volume);
}

// The box's supply as the strip shows it, from the firmware's thresholds.
function supplyText(supply) {
    switch (supply?.kind) {
        case 'switchedOff': return 'Switched off';
        case 'mains': return 'Mains';
        case 'empty': return 'Battery empty';
        case 'battery': return 'Battery ' + supply.percent + '%';
        default: return '-';
    }
}

function handleError(error) {
    console.error('2B error:', error);
    panel.showError(error.message);
}

window.toggleTwoBPanel = function() {
    if (panel) panel.toggle();
};

window.twoBConnect = async function() {
    if (!panel) return;
    panel.clearError();

    try {
        await device().connect();
    } catch (e) {
        console.error('2B connect failed:', e);
        if (e.message !== 'No device selected') {
            panel.showError('Connection failed: ' + e.message);
        }
    }
};

window.twoBDisconnect = async function() {
    try {
        await device().disconnect();
    } catch (e) {
        console.error('2B disconnect failed:', e);
    }
};

window.twoBEmergencyStop = async function() {
    await device().emergencyStop();
    updateStartButton();
};

window.twoBStart = async function() {
    await device().start();
    updateStartButton();
};

function updateStartButton() {
    const startBtn = $('twob-start-btn');
    if (!startBtn) return;
    startBtn.style.display = device().connected && !device().playing ? 'inline-block' : 'none';
}

window.updateTwoBSetting = function(setting, value) {
    if (panel) panel.updateSetting(setting, value);
};

window.setTwoBFreqMappingMode = function(mode) {
    if (panel) panel.setFreqMappingMode(mode);
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTwoBUI);
} else {
    initTwoBUI();
}
