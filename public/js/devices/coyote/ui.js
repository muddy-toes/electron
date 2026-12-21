// Coyote UI Management
// Handles UI bindings and updates for Coyote panel. What every device panel shares
// (settings, sliders, frequency mapping, keys, errors) is DevicePanel, in device-panel.js.

(function () {
    let panel = null;

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initCoyoteUI);
    } else {
        initCoyoteUI();
    }

    function initCoyoteUI() {
        // Check if feature is enabled (feature_coyote is set by server-side template)
        if (typeof feature_coyote === 'undefined' || !feature_coyote) {
            return;
        }

        if (!document.getElementById('coyote-panel') || !window.coyoteDevice) return;

        // Panel stays hidden until user clicks "Enable Coyote BT" button
        // Just set up callbacks and settings, don't show panel yet
        panel = new DevicePanel('coyote', window.coyoteDevice);
        panel.showSettings();

        window.coyoteDevice.onStatusChange = updateStatusUI;
        window.coyoteDevice.onError = error => panel.reportError(error);
        window.coyoteDevice.onConnectionLost = message => panel.showError(message);

        // While the page's audio is paused, the status line resumes it
        document.getElementById('coyote-status-text').addEventListener('click', resumeAudioIfPaused);

        // Start live value update loop
        setInterval(updateLiveValues, 200);
    }

    // Enable Coyote BT - called from button click
    window.enableCoyoteBT = function () {
        if (!panel) return;
        if (panel.isShown()) return panel.close(window.coyoteDisconnect);

        // Check browser support
        if (!CoyoteDevice.isSupported()) {
            panel.show({ restoreExpanded: false });
            document.getElementById('coyote-browser-warning').style.display = 'block';
            document.getElementById('coyote-scan-buttons').style.display = 'none';
            document.querySelector('#coyote-panel .coyote-settings').style.display = 'none';
            return;
        }

        panel.show();
    };

    // The last status the device reported, which the status line shows when nothing
    // overrides it
    let lastStatus = 'disconnected';
    let lastDeviceName = null;

    // The status line: the device's status, or while connected what keeps it silent, an
    // E-STOP or the page's audio paused while a channel plays. Run on every status change
    // and with the live values, as Escape can E-STOP, and the browser pause the audio,
    // without a click here.
    function renderStatusText() {
        const statusText = document.getElementById('coyote-status-text');
        if (!statusText) return;

        const device = window.coyoteDevice;
        let cls = lastStatus;
        let text;
        if (lastStatus === 'connected' && device.eStopped) {
            cls = 'estopped';
            text = 'Status: E-STOPPED: press Resume to play again (connected to ' + (lastDeviceName || 'device') + ')';
        } else if (lastStatus === 'connected' && isPausedWhilePlaying()) {
            cls = 'paused';
            text = "Status: Silent: the page's audio is paused. Click here to resume it";
        } else {
            text = {
                disconnected: 'Status: Disconnected',
                scanning: 'Status: Scanning...',
                connecting: 'Status: Connecting...',
                connected: 'Status: Connected to ' + (lastDeviceName || 'device'),
            }[lastStatus];
        }

        statusText.classList.remove('connected', 'disconnected', 'scanning', 'connecting', 'estopped', 'paused');
        statusText.classList.add(cls);
        if (statusText.textContent !== text) statusText.textContent = text;
    }

    function resumeAudioIfPaused() {
        if (!window.coyoteDevice.connected || isAudioRunning()) return;
        getAudioContext().resume().then(updateLiveValues, e => panel.reportError(e));
    }

    function updateStatusUI(status, deviceName) {
        const statusText = document.getElementById('coyote-status-text');
        const scanButtons = document.getElementById('coyote-scan-buttons');
        const disconnectButtons = document.getElementById('coyote-disconnect-buttons');

        if (!statusText) return;

        lastStatus = status;
        lastDeviceName = deviceName;
        renderStatusText();

        switch (status) {
            case 'disconnected':
                scanButtons.style.display = 'flex';
                disconnectButtons.style.display = 'none';
                enableScanButtons(true);
                // Reset intensity sliders to zero for safety
                panel.resetMax();
                break;
            case 'scanning':
                enableScanButtons(false);
                break;
            case 'connected':
                scanButtons.style.display = 'none';
                disconnectButtons.style.display = 'flex';
                // Now the version is known, the strengths follow it
                panel.showSettings();
                break;
        }
        updateLiveValues();
        updateResumeButton();
    }

    // What is being sent, in the header, so a closed panel still shows it
    function updateLiveValues() {
        const summary = document.getElementById('coyote-summary');
        if (!window.coyoteDevice.connected) {
            summary.textContent = '';
            return;
        }

        // What keeps it silent goes first, so a closed panel shows it too
        const state = window.coyoteDevice.getState();
        const silent = window.coyoteDevice.eStopped ? '· E-STOPPED ' : isPausedWhilePlaying() ? '· audio paused ' : '';
        summary.textContent = silent + '· A ' + state.intensityA + '/' + state.maxA + ' · B ' + state.intensityB + '/' +
            state.maxA;
        // Escape can E-STOP without a click here
        updateResumeButton();
    }

    // This panel's scan buttons only: other device panels share the class
    function enableScanButtons(enabled) {
        const buttons = document.querySelectorAll('#coyote-panel .coyote-scan-btn');
        buttons.forEach(btn => {
            btn.disabled = !enabled;
        });
    }

    // Global functions for onclick handlers
    window.toggleCoyotePanel = function () {
        if (panel) panel.toggle();
    };

    window.coyoteScan = async function (version) {
        if (!panel) return;
        panel.clearError();

        try {
            if (version === 'v2') {
                await window.coyoteDevice.scanV2();
            } else {
                await window.coyoteDevice.scanV3();
            }
        } catch (e) {
            // What cancelled it has set the status, and a newer attempt may be connected
            if (e.message === CoyoteDevice.cancelled) return;
            console.error('Scan failed:', e);
            updateStatusUI('disconnected', null);
            if (e.message !== 'No device selected') {
                panel.showError('Connection failed: ' + describeError(e));
            }
        }
    };

    window.coyoteDisconnect = async function () {
        try {
            await window.coyoteDevice.disconnect();
        } catch (e) {
            console.error('Disconnect failed:', e);
        }
    };

    window.coyoteEmergencyStop = async function () {
        try {
            await window.coyoteDevice.emergencyStop();
            updateLiveValues();
        } catch (e) {
            console.error('Emergency stop failed:', e);
        }
    };

    window.coyoteResume = function () {
        window.coyoteDevice.clearEmergencyStop();
        updateLiveValues();
    };

    // The Resume button, and the status line that says why it is there
    function updateResumeButton() {
        renderStatusText();
        const resumeBtn = document.getElementById('coyote-resume-btn');
        if (!resumeBtn) return;

        if (window.coyoteDevice.connected && window.coyoteDevice.eStopped) {
            resumeBtn.style.display = 'inline-block';
        } else {
            resumeBtn.style.display = 'none';
        }
    }

    window.updateCoyoteSetting = function (setting, value) {
        if (panel) panel.updateSetting(setting, value);
    };

    // Frequency mapping mode toggle
    window.setFreqMappingMode = function (mode) {
        if (panel) panel.setFreqMappingMode(mode);
    };
})();
