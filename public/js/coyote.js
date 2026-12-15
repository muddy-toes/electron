// Coyote Device Management
// Handles Web Bluetooth connection and command sending

class CoyoteDevice {
    constructor() {
        this.device = null;
        this.server = null;
        this.service = null;
        this.version = null;  // 'v2' or 'v3'
        this.connected = false;
        this.eStopped = false;  // E-stop state - when true, send loop outputs zero

        // Protocol handlers
        this.v2Protocol = new CoyoteV2Protocol();
        this.v3Protocol = new CoyoteV3Protocol();

        // V2 characteristics
        this.charIntensity = null;
        this.charWaveA = null;
        this.charWaveB = null;

        // V3 characteristics
        this.charWrite = null;

        // Stops the send loop's clock (oscillator-sample.js startDeviceClock)
        this.stopClock = null;

        // Soft ramp state
        this.ramping = false;
        this.rampStartTime = 0;
        this.rampDuration = 5000;  // 5 seconds default

        // Current intensity (for ramping)
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;

        // Load settings
        this.settings = this.loadSettings();
        // Always start with zero intensity for safety - user must explicitly raise it
        this.settings.maxIntensityA = 0;
        this.settings.maxIntensityB = 0;

        // Callbacks
        this.onStatusChange = null;
        this.onError = null;
    }

    // Default settings
    static get defaultSettings() {
        return {
            maxIntensityA: 0,        // 0-100 percentage
            maxIntensityB: 0,
            freqBandLow: 300,         // Hz
            freqBandHigh: 700,        // Hz
            freqMappingMode: 'fixed', // 'fixed' or 'centered'
            freqCenterWidth: 200,     // Hz (total width, so +/- half this from center)
            softRampEnabled: true,
            softRampDuration: 5000,   // ms
            panelCollapsed: true
        };
    }

    loadSettings() {
        try {
            const saved = localStorage.getItem('coyoteSettings');
            if (saved) {
                return { ...CoyoteDevice.defaultSettings, ...JSON.parse(saved) };
            }
        } catch (e) {
            console.warn('Failed to load coyote settings:', e);
        }
        return { ...CoyoteDevice.defaultSettings };
    }

    saveSettings() {
        try {
            localStorage.setItem('coyoteSettings', JSON.stringify(this.settings));
        } catch (e) {
            console.warn('Failed to save coyote settings:', e);
        }
    }

    // Check if Web Bluetooth is supported
    static isSupported() {
        return typeof navigator !== 'undefined' &&
               typeof navigator.bluetooth !== 'undefined';
    }

    // Scan for V2 devices
    async scanV2() {
        return this.scan('v2');
    }

    // Scan for V3 devices
    async scanV3() {
        return this.scan('v3');
    }

    // Scan for devices
    async scan(version) {
        if (!CoyoteDevice.isSupported()) {
            throw new Error('Web Bluetooth is not supported in this browser');
        }

        if (this.connected) {
            throw new Error('Already connected. Disconnect first.');
        }

        const config = version === 'v2' ? COYOTE_V2 : COYOTE_V3;

        this.updateStatus('scanning');

        try {
            this.device = await navigator.bluetooth.requestDevice({
                filters: [{ namePrefix: config.NAME_PREFIX }],
                optionalServices: [config.SERVICE_UUID]
            });

            this.device.addEventListener('gattserverdisconnected', () => this.handleDisconnect());

            await this.connect(version);

        } catch (e) {
            this.updateStatus('disconnected');
            if (e.name === 'NotFoundError') {
                throw new Error('No device selected');
            }
            throw e;
        }
    }

    // Connect to discovered device
    async connect(version) {
        if (!this.device) {
            throw new Error('No device to connect to');
        }

        this.version = version;
        const config = version === 'v2' ? COYOTE_V2 : COYOTE_V3;

        this.updateStatus('connecting');

        try {
            this.server = await this.device.gatt.connect();
            this.service = await this.server.getPrimaryService(config.SERVICE_UUID);

            if (version === 'v2') {
                this.charIntensity = await this.service.getCharacteristic(config.CHAR_INTENSITY);
                this.charWaveA = await this.service.getCharacteristic(config.CHAR_WAVE_A);
                this.charWaveB = await this.service.getCharacteristic(config.CHAR_WAVE_B);
            } else {
                this.charWrite = await this.service.getCharacteristic(config.CHAR_WRITE);

                // Send BF initialization command with maximum device soft limits.
                // Intensity control is handled in software via mapAmplitudeToIntensity().
                // BF soft limits persist across power cycles on the device, so we always
                // reset to maximum on connect to avoid leaving a restrictive limit behind.
                const bfCmd = this.v3Protocol.encodeBFCommand(
                    200, 200,  // Always max - software controls actual intensity
                    160, 160,  // Frequency balance
                    0, 0       // Intensity balance
                );
                await this.charWrite.writeValue(bfCmd);
            }

            this.connected = true;
            this.updateStatus('connected');

            // Start soft ramp if enabled
            if (this.settings.softRampEnabled) {
                this.startSoftRamp();
            }

            // Start send loop
            this.startSendLoop();

        } catch (e) {
            this.handleDisconnect();
            throw e;
        }
    }

    // Disconnect from device
    async disconnect() {
        // Send zero intensity before disconnecting
        if (this.connected) {
            try {
                await this.sendZero();
            } catch (e) {
                console.warn('Failed to send zero on disconnect:', e);
            }
        }

        this.stopSendLoop();

        if (this.server && this.server.connected) {
            this.server.disconnect();
        }

        this.handleDisconnect();
    }

    // Handle disconnection
    handleDisconnect() {
        this.connected = false;
        this.device = null;
        this.server = null;
        this.service = null;
        this.charIntensity = null;
        this.charWaveA = null;
        this.charWaveB = null;
        this.charWrite = null;
        this.ramping = false;
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;
        this.settings.maxIntensityA = 0;
        this.settings.maxIntensityB = 0;
        this.saveSettings();
        this.stopSendLoop();
        this.updateStatus('disconnected');
    }

    // Emergency stop - immediately zero intensity and stay zeroed
    async emergencyStop() {
        this.eStopped = true;
        this.ramping = false;
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;

        if (this.connected) {
            try {
                await this.sendZero();
            } catch (e) {
                console.error('Emergency stop failed:', e);
            }
        }
    }

    // Clear e-stop state and start soft ramp
    clearEmergencyStop() {
        this.eStopped = false;
        this.startSoftRamp();
    }

    // Send zero intensity
    async sendZero() {
        if (this.version === 'v2') {
            await this.sendV2Commands(0, 0, 50, 50);
        } else {
            await this.sendV3Command(0, 0, 50, 50);
        }
    }

    // Start soft ramp
    startSoftRamp() {
        this.eStopped = false;  // Clear e-stop when starting ramp
        this.ramping = true;
        this.rampStartTime = Date.now();
        this.rampDuration = this.settings.softRampDuration;
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;
    }

    // Start the send loop
    startSendLoop() {
        this.stopSendLoop();
        this.sampleTick = 0;
        this.v3Slots = [];
        this.stopClock = startDeviceClock(() => this.sendLoop());
    }

    // Stop the send loop
    stopSendLoop() {
        if (this.stopClock) {
            this.stopClock();
            this.stopClock = null;
        }
        this.v3Slots = [];
    }

    // The soft ramp's current factor, 0-1. Ends the ramp once it has run its course.
    currentRampFactor() {
        if (!this.ramping) return 1;

        const elapsed = Date.now() - this.rampStartTime;
        if (elapsed >= this.rampDuration) {
            this.ramping = false;
            return 1;
        }
        return elapsed / this.rampDuration;
    }

    // Main send loop - samples every 25ms, sends every 100ms.
    // Both versions take one packet per 100ms. A V3 B0 packet carries four 25ms slots
    // per channel, so V3 gets every sample. V2 takes one value per packet, the latest
    // sample.
    sendLoop() {
        if (!this.connected) return;

        const packetDue = ++this.sampleTick % SAMPLES_PER_PACKET === 0;

        // If e-stopped, just keep sending zero
        if (this.eStopped) {
            this.v3Slots = [];
            if (packetDue) this.sendZero();
            return;
        }

        const sample = sampleOscillators();
        const bands = frequencyBandsOf(this.settings, sample);
        const ramp = this.currentRampFactor();

        const leftAmp = sample.leftAmp * ramp;
        const rightAmp = sample.rightAmp * ramp;
        const periodA = mapFrequencyToPeriod(sample.leftFreq, bands.lowA, bands.highA);
        const periodB = mapFrequencyToPeriod(sample.rightFreq, bands.lowB, bands.highB);

        try {
            if (this.version === 'v2') {
                if (!packetDue) return;

                const targetA = mapAmplitudeToIntensity(leftAmp, this.settings.maxIntensityA, COYOTE_V2.MAX_INTENSITY);
                const targetB = mapAmplitudeToIntensity(rightAmp, this.settings.maxIntensityB, COYOTE_V2.MAX_INTENSITY);
                this.currentIntensityA = targetA;
                this.currentIntensityB = targetB;
                this.sendV2Commands(targetA, targetB, periodA, periodB);
            } else {
                this.v3Slots.push({
                    ampA: leftAmp,
                    ampB: rightAmp,
                    periodA,
                    periodB
                });
                if (this.v3Slots.length < SAMPLES_PER_PACKET) return;

                const slots = this.v3Slots;
                this.v3Slots = [];
                this.sendV3Slots(slots);
            }
        } catch (e) {
            console.error('Coyote send error:', e);
            if (this.onError) this.onError(e);
        }
    }

    // Send one B0 packet holding four 25ms slots. The level goes in the strength byte, as it
    // did when a packet carried one sample: strength 80 at 12% waveform intensity feels
    // far stronger than strength 10 at 100%. So the strength is the packet's loudest
    // sample, and each slot's waveform intensity is its share of that.
    sendV3Slots(slots) {
        const a = this.v3Channel(slots.map(slot => slot.ampA), this.settings.maxIntensityA);
        const b = this.v3Channel(slots.map(slot => slot.ampB), this.settings.maxIntensityB);

        // The live display shows the effective intensity of the newest slot
        this.currentIntensityA = Math.round(a.strength * a.waves[a.waves.length - 1] / 100);
        this.currentIntensityB = Math.round(b.strength * b.waves[b.waves.length - 1] / 100);

        if (!this.charWrite) return;

        const cmd = this.v3Protocol.encodeB0Command(
            a.strength, b.strength,
            slots.map(slot => slot.periodA), a.waves,
            slots.map(slot => slot.periodB), b.waves
        );
        this.charWrite.writeValueWithoutResponse(cmd).catch(e => {
            console.error('Coyote send error:', e);
            if (this.onError) this.onError(e);
        });
    }

    // One channel's strength (0-200) and four waveform intensities (0-100)
    v3Channel(amps, maxPercent) {
        const peak = Math.max(...amps);
        if (peak <= 0) return { strength: 0, waves: amps.map(() => 0) };
        return {
            strength: mapAmplitudeToIntensity(peak, maxPercent, COYOTE_V3.MAX_INTENSITY),
            waves: amps.map(amp => Math.round(Math.max(amp, 0) / peak * 100))
        };
    }

    // Send V2 commands
    async sendV2Commands(intensityA, intensityB, periodA, periodB) {
        if (!this.charIntensity || !this.charWaveA || !this.charWaveB) return;

        const intensityBytes = this.v2Protocol.encodeIntensity(intensityA, intensityB);
        const waveABytes = this.v2Protocol.getWaveformBytes(periodA);
        const waveBBytes = this.v2Protocol.getWaveformBytes(periodB);

        // Write all three characteristics
        // Note: Writing in parallel can cause issues, so we sequence them
        await this.charIntensity.writeValueWithoutResponse(intensityBytes);
        await this.charWaveA.writeValueWithoutResponse(waveABytes);
        await this.charWaveB.writeValueWithoutResponse(waveBBytes);
    }

    // Send V3 command
    async sendV3Command(intensityA, intensityB, periodA, periodB) {
        if (!this.charWrite) return;

        const cmd = this.v3Protocol.encodeSimpleB0(intensityA, intensityB, periodA, periodB);
        await this.charWrite.writeValueWithoutResponse(cmd);
    }

    // Update status and notify callback
    updateStatus(status) {
        if (this.onStatusChange) {
            this.onStatusChange(status, this.device ? this.device.name : null);
        }
    }

    // Get current state for UI display
    getState() {
        return {
            connected: this.connected,
            version: this.version,
            deviceName: this.device ? this.device.name : null,
            intensityA: this.currentIntensityA,
            intensityB: this.currentIntensityB,
            maxA: this.version === 'v2' ? COYOTE_V2.MAX_INTENSITY : COYOTE_V3.MAX_INTENSITY,
            ramping: this.ramping
        };
    }
}

// One packet per 100ms holds this many 25ms samples
const SAMPLES_PER_PACKET = 4;

// Global instance
if (typeof window !== 'undefined') {
    window.CoyoteDevice = CoyoteDevice;
    window.coyoteDevice = new CoyoteDevice();
}
