// Coyote Device Management
// Handles Web Bluetooth connection and command sending. What every output device shares
// (settings, soft ramp, clock, reset on disconnect) is DeviceOutput, in device-output.js.

class CoyoteDevice extends DeviceOutput {
    constructor() {
        super('coyoteSettings', CoyoteDevice.defaultSettings);

        this.device = null;
        this.server = null;
        this.service = null;
        this.version = null;  // 'v2' or 'v3'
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

        // Clock ticks since the loop started, and the V3 samples for the next packet
        this.sampleTick = 0;
        this.v3Slots = [];

        // Current intensity, for the live display
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;

        // One packet on the link at a time: while one is being written, only the newest
        // waits. Overlapping writes fail on Web Bluetooth, and a queue would play late.
        this.writer = new LatestWinsWriter(packet => this.writePacket(packet), e => {
            console.error('Coyote send error:', e);
            this.reportError(e);
        });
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

        // Only the chooser's NotFoundError means nothing was picked. Connecting raises one
        // too, when the device lacks a service or characteristic, and that is a failure
        // to show.
        try {
            const filters = [{ namePrefix: config.NAME_PREFIX }];
            if (config.MANUFACTURER_ID !== undefined) {
                filters.push({ manufacturerData: [{ companyIdentifier: config.MANUFACTURER_ID }] });
            }
            this.device = await navigator.bluetooth.requestDevice({
                filters,
                optionalServices: [config.SERVICE_UUID]
            });
        } catch (e) {
            this.updateStatus('disconnected');
            if (e.name === 'NotFoundError') {
                throw new Error('No device selected');
            }
            throw e;
        }

        // Only while it is still this page's device: a link an earlier attempt closes
        // later must not end the next one
        const device = this.device;
        device.addEventListener('gattserverdisconnected', () => {
            if (this.device === device) this.handleDisconnect();
        });

        try {
            await this.connect(version);
        } catch (e) {
            this.updateStatus('disconnected');
            throw e;
        }
    }

    // Connect to discovered device. A disconnect while this runs resets the device, which
    // ends the attempt: the link is held in locals until the end, so a cancelled attempt
    // leaves nothing on the device and closes what it opened.
    async connect(version) {
        const device = this.device;
        if (!device) {
            throw new Error('No device to connect to');
        }

        this.version = version;
        const config = version === 'v2' ? COYOTE_V2 : COYOTE_V3;

        this.updateStatus('connecting');

        try {
            const server = await withTimeout(device.gatt.connect(), CoyoteDevice.connectTimeout,
                'The Coyote did not answer within ' + CoyoteDevice.connectTimeout / 1000 + ' seconds');
            const service = await server.getPrimaryService(config.SERVICE_UUID);

            let charIntensity = null, charWaveA = null, charWaveB = null, charWrite = null;
            if (version === 'v2') {
                charIntensity = await service.getCharacteristic(config.CHAR_INTENSITY);
                charWaveA = await service.getCharacteristic(config.CHAR_WAVE_A);
                charWaveB = await service.getCharacteristic(config.CHAR_WAVE_B);
            } else {
                charWrite = await service.getCharacteristic(config.CHAR_WRITE);

                // Send BF initialization command with maximum device soft limits.
                // Intensity control is handled in software via mapAmplitudeToIntensity().
                // BF soft limits persist across power cycles on the device, so we always
                // reset to maximum on connect to avoid leaving a restrictive limit behind.
                const bfCmd = this.v3Protocol.encodeBFCommand(
                    200, 200,  // Always max - software controls actual intensity
                    160, 160,  // Frequency balance
                    0, 0       // Intensity balance
                );
                await charWrite.writeValue(bfCmd);
            }

            if (this.device !== device) {
                throw new Error(CoyoteDevice.cancelled);
            }
            this.server = server;
            this.service = service;
            this.charIntensity = charIntensity;
            this.charWaveA = charWaveA;
            this.charWaveB = charWaveB;
            this.charWrite = charWrite;

            this.connected = true;
            // A new link starts playing: an E-STOP from before it does not carry over
            this.eStopped = false;
            this.updateStatus('connected');

            // Start soft ramp if enabled
            if (this.settings.softRampEnabled) {
                this.startSoftRamp();
            }

            // Start send loop
            this.startClock();

        } catch (e) {
            // Close the link, or cancel the attempt that timed out: a Coyote left
            // connected stops advertising, so it would show in no chooser until the page
            // closed
            device.gatt.disconnect();

            // Cancelled: the disconnect has reset the device already, and there is no
            // failure to show
            if (this.device !== device) {
                throw new Error(CoyoteDevice.cancelled);
            }
            this.handleDisconnect();
            throw e;
        }
    }

    // Disconnect from device
    async disconnect() {
        // Stop sampling first, so the zero below is the last packet sent
        this.stopClock();

        if (this.connected) {
            this.writer.clear();
            this.writer.send(this.zeroPacket());
            // An E-STOP meanwhile replaces this zero with its own: wait for whichever
            // goes last, so the link never closes on a level above zero
            await this.writer.drain();
        }

        // Closes the link, or aborts a connect still under way
        if (this.device) {
            this.device.gatt.disconnect();
        }

        this.handleDisconnect();
    }

    // Handle disconnection
    handleDisconnect() {
        this.writer.clear();
        this.device = null;
        this.server = null;
        this.service = null;
        this.charIntensity = null;
        this.charWaveA = null;
        this.charWaveB = null;
        this.charWrite = null;
        this.v3Slots = [];
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;
        this.resetOutput();
    }

    // Emergency stop - immediately zero intensity and stay zeroed
    async emergencyStop() {
        this.eStopped = true;
        this.ramping = false;
        this.v3Slots = [];
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;

        if (this.connected) {
            // The zero goes next, ahead of any packet still waiting
            this.writer.clear();
            await this.writer.send(this.zeroPacket());
        }
    }

    // Clear e-stop state and start soft ramp
    clearEmergencyStop() {
        this.eStopped = false;
        this.startSoftRamp();
    }

    // Start soft ramp
    startSoftRamp() {
        super.startSoftRamp();
        this.eStopped = false;  // Clear e-stop when starting ramp
        this.currentIntensityA = 0;
        this.currentIntensityB = 0;
    }

    startClock() {
        this.sampleTick = 0;
        this.v3Slots = [];
        super.startClock();
    }

    // Each 25ms tick takes a sample; every fourth sends a packet, so one per 100ms.
    // A V3 B0 packet carries four 25ms slots per channel, so V3 gets every sample. V2
    // takes one value per packet, the latest sample.
    tick() {
        if (!this.connected) return;

        const packetDue = ++this.sampleTick % SAMPLES_PER_PACKET === 0;

        // If e-stopped, just keep sending zero
        if (this.eStopped) {
            this.v3Slots = [];
            if (packetDue) this.writer.send(this.zeroPacket());
            return;
        }

        try {
            const output = this.sampleOutput();
            const periodA = mapFrequencyToPeriod(output.freqA, output.bands.lowA, output.bands.highA);
            const periodB = mapFrequencyToPeriod(output.freqB, output.bands.lowB, output.bands.highB);

            if (this.version === 'v2') {
                if (!packetDue) return;

                this.currentIntensityA = mapAmplitudeToIntensity(output.ampA, this.settings.maxIntensityA, COYOTE_V2.MAX_INTENSITY);
                this.currentIntensityB = mapAmplitudeToIntensity(output.ampB, this.settings.maxIntensityB, COYOTE_V2.MAX_INTENSITY);
                this.writer.send({ v2: [this.currentIntensityA, this.currentIntensityB, periodA, periodB] });
            } else {
                this.v3Slots.push({
                    ampA: output.ampA,
                    ampB: output.ampB,
                    periodA,
                    periodB
                });
                if (this.v3Slots.length < SAMPLES_PER_PACKET) return;

                const slots = this.v3Slots;
                this.v3Slots = [];
                this.writer.send({ v3: this.v3Packet(slots) });
            }
        } catch (e) {
            console.error('Coyote send error:', e);
            this.reportError(e);

            // A sample that throws goes out as silence, as the 2B's does, so the device
            // never plays on from the last level: the samples gathered go, and each
            // packet due meanwhile is zero
            this.v3Slots = [];
            this.currentIntensityA = 0;
            this.currentIntensityB = 0;
            if (packetDue) this.writer.send(this.zeroPacket());
        }
    }

    // A max intensity as the strength a Coyote 3 gets at full volume, on the 0-200 scale
    // DG-LAB's app shows. None for a V2, which takes 0-2047 instead.
    strengthOf(percent) {
        if (this.version === 'v2') return null;
        return mapAmplitudeToIntensity(1, percent, COYOTE_V3.MAX_INTENSITY);
    }

    // One B0 packet holding four 25ms slots. The level goes in the strength byte, as it
    // did when a packet carried one sample: strength 80 at 12% waveform intensity feels
    // far stronger than strength 10 at 100%. So the strength is the packet's loudest
    // sample, and each slot's waveform intensity is its share of that.
    v3Packet(slots) {
        const a = this.v3Channel(slots.map(slot => slot.ampA), this.settings.maxIntensityA);
        const b = this.v3Channel(slots.map(slot => slot.ampB), this.settings.maxIntensityB);

        // The live display shows the effective intensity of the newest slot
        this.currentIntensityA = Math.round(a.strength * a.waves[a.waves.length - 1] / 100);
        this.currentIntensityB = Math.round(b.strength * b.waves[b.waves.length - 1] / 100);

        return this.v3Protocol.encodeB0Command(
            a.strength, b.strength,
            slots.map(slot => slot.periodA), a.waves,
            slots.map(slot => slot.periodB), b.waves
        );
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

    // Zero intensity, in this version's packet
    zeroPacket() {
        if (this.version === 'v2') {
            return { v2: [0, 0, 50, 50] };
        }
        return { v3: this.v3Protocol.encodeSimpleB0(0, 0, 50, 50) };
    }

    // Writes one packet; the writer makes sure no two overlap
    async writePacket(packet) {
        if (packet.v2) {
            await this.sendV2Commands(...packet.v2);
        } else if (this.charWrite) {
            await this.charWrite.writeValueWithoutResponse(packet.v3);
        }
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

    // The device's name, or its model for one that advertises none
    deviceName() {
        if (!this.device) return null;
        return this.device.name || (this.version === 'v2' ? 'Coyote V2' : 'Coyote V3');
    }

    // Update status and notify callback
    updateStatus(status) {
        super.updateStatus(status, this.deviceName());
    }

    // Get current state for UI display
    getState() {
        return {
            connected: this.connected,
            version: this.version,
            deviceName: this.deviceName(),
            intensityA: this.currentIntensityA,
            intensityB: this.currentIntensityB,
            maxA: this.version === 'v2' ? COYOTE_V2.MAX_INTENSITY : COYOTE_V3.MAX_INTENSITY,
            ramping: this.ramping
        };
    }
}

// One packet per 100ms holds this many 25ms samples
const SAMPLES_PER_PACKET = 4;

// How long a connect may take before it gives up. Chrome itself can wait
// for a device that never answers for as long as the page is open
CoyoteDevice.connectTimeout = 30000;

// The error of a connect that a disconnect ended before it completed
CoyoteDevice.cancelled = 'Connection cancelled';

// The promise, or an error with this message once it has taken longer than ms
function withTimeout(promise, ms, message) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Global instance
if (typeof window !== 'undefined') {
    window.CoyoteDevice = CoyoteDevice;
    window.coyoteDevice = new CoyoteDevice();
}
