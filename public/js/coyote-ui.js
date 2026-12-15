// Coyote UI Management
// Handles UI bindings and updates for Coyote panel. What every device panel shares
// (settings, sliders, frequency mapping, keys, errors) is DevicePanel, in device-panel.js.

(function() {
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
        window.coyoteDevice.onError = handleError;

        // Start live value update loop
        setInterval(updateLiveValues, 200);
    }

    // Enable Coyote BT - called from button click
    window.enableCoyoteBT = function() {
        if (!panel) return;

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

    function updateStatusUI(status, deviceName) {
        const statusText = document.getElementById('coyote-status-text');
        const scanButtons = document.getElementById('coyote-scan-buttons');
        const disconnectButtons = document.getElementById('coyote-disconnect-buttons');
        const liveValues = document.getElementById('coyote-live-values');

        if (!statusText) return;

        // Remove old status classes
        statusText.classList.remove('connected', 'disconnected', 'scanning', 'connecting');
        statusText.classList.add(status);

        switch (status) {
            case 'disconnected':
                statusText.textContent = 'Status: Disconnected';
                scanButtons.style.display = 'flex';
                disconnectButtons.style.display = 'none';
                liveValues.style.display = 'none';
                enableScanButtons(true);
                // Reset intensity sliders to zero for safety
                panel.resetMax();
                break;
            case 'scanning':
                statusText.textContent = 'Status: Scanning...';
                enableScanButtons(false);
                break;
            case 'connecting':
                statusText.textContent = 'Status: Connecting...';
                break;
            case 'connected':
                statusText.textContent = 'Status: Connected to ' + (deviceName || 'device');
                scanButtons.style.display = 'none';
                disconnectButtons.style.display = 'flex';
                liveValues.style.display = 'block';
                updateMaxDisplay();
                break;
        }
        updateResumeButton();
    }

    function updateMaxDisplay() {
        const state = window.coyoteDevice.getState();
        document.getElementById('coyote-max-a').textContent = state.maxA;
        document.getElementById('coyote-max-b').textContent = state.maxA;
    }

    function updateLiveValues() {
        if (!window.coyoteDevice.connected) return;

        const state = window.coyoteDevice.getState();
        document.getElementById('coyote-val-a').textContent = state.intensityA;
        document.getElementById('coyote-val-b').textContent = state.intensityB;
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

    function handleError(error) {
        console.error('Coyote error:', error);
    }

    // Global functions for onclick handlers
    window.toggleCoyotePanel = function() {
        if (panel) panel.toggle();
    };

    window.coyoteScan = async function(version) {
        if (!panel) return;
        panel.clearError();

        try {
            if (version === 'v2') {
                await window.coyoteDevice.scanV2();
            } else {
                await window.coyoteDevice.scanV3();
            }
        } catch (e) {
            console.error('Scan failed:', e);
            updateStatusUI('disconnected', null);
            if (e.message !== 'No device selected') {
                panel.showError('Connection failed: ' + e.message);
            }
        }
    };

    window.coyoteDisconnect = async function() {
        try {
            await window.coyoteDevice.disconnect();
        } catch (e) {
            console.error('Disconnect failed:', e);
        }
    };

    window.coyoteEmergencyStop = async function() {
        try {
            await window.coyoteDevice.emergencyStop();
            updateResumeButton();
        } catch (e) {
            console.error('Emergency stop failed:', e);
        }
    };

    window.coyoteResume = function() {
        window.coyoteDevice.clearEmergencyStop();
        updateResumeButton();
    };

    function updateResumeButton() {
        const resumeBtn = document.getElementById('coyote-resume-btn');
        if (!resumeBtn) return;

        if (window.coyoteDevice.connected && window.coyoteDevice.eStopped) {
            resumeBtn.style.display = 'inline-block';
        } else {
            resumeBtn.style.display = 'none';
        }
    }

    window.updateCoyoteSetting = function(setting, value) {
        if (panel) panel.updateSetting(setting, value);
    };

    // Frequency mapping mode toggle
    window.setFreqMappingMode = function(mode) {
        if (panel) panel.setFreqMappingMode(mode);
    };
})();
