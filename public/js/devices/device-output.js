// Device output: what every output device shares
// A device class (coyote.js) extends DeviceOutput and adds its own link and packets.
// This holds what each does the same way: its settings in localStorage, the max
// intensities that start at zero, the soft ramp, the 25 ms clock with one sample of both
// channels per tick, and the reset when the link goes. Escape stops every device.
// A device whose settings have max intensities gets them at zero on every start and
// disconnect; one with a ceiling of its own, such as the 2B's knobs, has none.

// Writes one packet at a time over a link. A packet that comes while a write is busy
// waits, and a newer one replaces it, so a slow link never builds a queue of stale
// packets. send() resolves true once its packet is written, false if one replaced it;
// drain() resolves once nothing is being written and nothing waits.
class LatestWinsWriter {
    constructor(write, onError) {
        this.write = write;
        this.onError = onError;
        this.busy = false;
        this.pending = null;
        this.drained = [];
    }

    send(packet) {
        if (!this.busy) return this.run(packet);

        this.clear();
        return new Promise(resolve => {
            this.pending = { packet, resolve };
        });
    }

    drain() {
        if (!this.busy && !this.pending) return Promise.resolve();
        return new Promise(resolve => this.drained.push(resolve));
    }

    // Drops the packet that waits, if any
    clear() {
        if (this.pending) {
            this.pending.resolve(false);
            this.pending = null;
        }
    }

    async run(packet) {
        this.busy = true;
        let written = true;
        try {
            await this.write(packet);
        } catch (e) {
            written = false;
            if (this.onError) this.onError(e);
        }
        this.busy = false;

        const next = this.pending;
        this.pending = null;
        if (next) {
            this.run(next.packet).then(next.resolve);
        } else {
            this.drained.splice(0).forEach(resolve => resolve());
        }
        return written;
    }
}

// An error's message, with its kind for the browser's own errors (NetworkError,
// NotFoundError, ...), which say most about what Bluetooth or the serial port did
function describeError(e) {
    if (!e) return 'unknown error';
    const message = e.message || String(e);
    return e.name && e.name !== 'Error' ? e.name + ': ' + message : message;
}

class DeviceOutput {
    constructor(storageKey, defaultSettings) {
        this.storageKey = storageKey;
        this.defaultSettings = defaultSettings;
        this.connected = false;

        // Stops the clock (oscillator-sample.js startDeviceClock) while it runs
        this.clockStop = null;

        // Soft ramp state
        this.ramping = false;
        this.rampStartTime = 0;
        this.rampDuration = 5000;

        // Whether the last sample was silent because the page's audio was not running
        this.audioWasSilent = false;

        this.settings = this.loadSettings();
        // Always start with zero intensity for safety - user must explicitly raise it
        this.zeroMaxIntensities();

        // Callbacks
        this.onStatusChange = null;
        this.onError = null;

        DeviceOutput.devices.push(this);

        // Leaving the page ends output on the device rather than leaving it to the link
        // to drop. Best effort: the browser may close the link first.
        if (typeof window !== 'undefined') {
            window.addEventListener('pagehide', () => {
                if (this.stoppable) this.disconnect();
            });
        }
    }

    loadSettings() {
        try {
            const saved = localStorage.getItem(this.storageKey);
            if (saved) {
                // A number saved as null, as NaN is, or as anything else that is not a
                // number, falls back to its default
                const settings = { ...this.defaultSettings, ...JSON.parse(saved) };
                for (const [key, value] of Object.entries(this.defaultSettings)) {
                    if (typeof value === 'number' && !Number.isFinite(settings[key])) {
                        settings[key] = value;
                    }
                }
                return settings;
            }
        } catch (e) {
            console.warn('Failed to load ' + this.storageKey + ':', e);
        }
        return { ...this.defaultSettings };
    }

    saveSettings() {
        try {
            localStorage.setItem(this.storageKey, JSON.stringify(this.settings));
        } catch (e) {
            console.warn('Failed to save ' + this.storageKey + ':', e);
        }
    }

    // A value from the panel: the soft ramp switch as a boolean, the mapping mode as is,
    // every other setting as a whole number. A field left empty, or holding no number,
    // keeps the setting as it was.
    setSetting(setting, value) {
        if (setting === 'softRampEnabled') {
            this.settings[setting] = !!value;
        } else if (setting === 'freqMappingMode') {
            this.settings[setting] = value;
        } else {
            const number = parseInt(value, 10);
            if (Number.isNaN(number)) return;
            this.settings[setting] = number;
        }
        this.saveSettings();
    }

    startSoftRamp(duration = this.settings.softRampDuration) {
        this.beginRamp(duration);
    }

    beginRamp(duration) {
        this.ramping = true;
        this.rampStartTime = Date.now();
        this.rampDuration = duration;
    }

    // The ramp a start gets, run again when the page's audio comes back after it was
    // not running: the ramp counts wall-clock time, so it may have run out while
    // nothing sounded. Leaves every other state, such as an E-STOP, as it is.
    rampAfterSilence() {
        if (this.settings.softRampEnabled) {
            this.beginRamp(this.settings.softRampDuration);
        }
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

    // Calls tick() every 25 ms until stopClock()
    startClock() {
        this.stopClock();
        this.clockStop = startDeviceClock(() => this.tick());
    }

    stopClock() {
        if (this.clockStop) {
            this.clockStop();
            this.clockStop = null;
        }
    }

    // Both channels now: amplitude (0-1, soft ramp applied, max intensity not yet),
    // frequency in Hz, and the band each frequency maps over. For a device that maps the
    // level before the ramp: the level without it, the ramp factor, and whether each
    // channel is on (its own volume above 0). While the page's audio is not running, both
    // channels are silent and off; when it runs again, so does the ramp.
    sampleOutput() {
        const sample = sampleOscillators();
        if (!sample.audible) {
            this.audioWasSilent = true;
        } else if (this.audioWasSilent) {
            this.audioWasSilent = false;
            this.rampAfterSilence();
        }
        const ramp = this.currentRampFactor();
        return {
            ampA: sample.leftAmp * ramp,
            ampB: sample.rightAmp * ramp,
            levelA: sample.leftAmp,
            levelB: sample.rightAmp,
            onA: sample.leftBaseAmp > 0,
            onB: sample.rightBaseAmp > 0,
            ramp,
            freqA: sample.leftFreq,
            freqB: sample.rightFreq,
            bands: frequencyBandsOf(this.settings, sample),
        };
    }

    get hasMaxIntensities() {
        return 'maxIntensityA' in this.defaultSettings;
    }

    zeroMaxIntensities() {
        if (!this.hasMaxIntensities) return;
        this.settings.maxIntensityA = 0;
        this.settings.maxIntensityB = 0;
    }

    // After the link has gone: stop the clock and the ramp, and put both max intensities
    // back to zero, so a reconnect starts silent
    resetOutput() {
        this.connected = false;
        this.ramping = false;
        this.stopClock();
        this.zeroMaxIntensities();
        this.saveSettings();
        this.updateStatus('disconnected');
    }

    updateStatus(...status) {
        if (this.onStatusChange) {
            this.onStatusChange(...status);
        }
    }

    reportError(error) {
        if (this.onError) {
            this.onError(error);
        }
    }

    // Whether an E-STOP, or leaving the page, has a link to stop. A device that can be
    // stopped while it connects says so here.
    get stoppable() {
        return this.connected;
    }

    // E-STOP on every stoppable device: one that is connected, or one that can be
    // stopped while it connects
    static stopAll() {
        DeviceOutput.devices
            .filter(device => device.stoppable)
            .forEach(device => device.emergencyStop());
    }
}

// Every device on the page, for Escape
DeviceOutput.devices = [];

// Escape is the E-STOP of every connected device, wherever focus is
if (typeof document !== 'undefined') {
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') DeviceOutput.stopAll();
    });
}

if (typeof window !== 'undefined') {
    window.describeError = describeError;
    window.LatestWinsWriter = LatestWinsWriter;
    window.DeviceOutput = DeviceOutput;
}
