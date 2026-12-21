/*
 * The device clock's audio side: runs on the audio thread, and posts a message to the
 * page each time it has played `frames` frames. Loaded by startDeviceClock() in
 * oscillator-sample.js. The audio keeps running in a hidden tab, where the page's
 * timers are throttled, so its messages keep the device loop going there.
 */

class DeviceClockProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        this.frames = options.processorOptions.frames;
        this.played = 0;
    }

    // Called for every render quantum, 128 frames, whatever its output
    process(inputs, outputs) {
        this.played += outputs[0][0]?.length ?? 128;
        if (this.played >= this.frames) {
            this.played -= this.frames;
            this.port.postMessage(null);
        }
        return true;
    }
}

registerProcessor('device-clock', DeviceClockProcessor);
