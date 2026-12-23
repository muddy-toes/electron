'use strict';

// A Web Audio API that plays nothing and keeps a log. AudioParams follow their automation
// (set, linear and exponential ramps, setTarget, cancel) so that reading .value gives what
// a browser would, at the fake context's currentTime. A test reads the log through
// `onEvent`, which the player harness uses to name the nodes and params that matter.

class FakeAudioParam {
    constructor(context, owner, name, value) {
        this.context = context;
        this.owner = owner;
        this.name = name;
        this.defaultValue = value;
        this.minValue = -3.4028234663852886e38;
        this.maxValue = 3.4028234663852886e38;
        this.automationRate = 'a-rate';
        this._base = value;
        this._events = [];
        // Before this time the schedule has been rewritten, by a cancel or by an event filed ahead
        // of a later one, so what the param played then is not known
        this._knownFrom = -Infinity;
    }

    get value() {
        return this._valueAt(this.context.currentTime);
    }

    // As the spec has it: setValueAtTime(v, currentTime)
    set value(v) {
        this._add('value', v, this.context.currentTime);
    }

    _valueAt(t) {
        let value = this._base;
        let time = 0;
        for (const e of this._events) {
            if (e.time > t) {
                if (e.op === 'linear' && e.time > time) {
                    return value + (e.value - value) * (t - time) / (e.time - time);
                }
                if (e.op === 'exponential' && e.time > time && value > 0 && e.value > 0) {
                    return value * Math.pow(e.value / value, (t - time) / (e.time - time));
                }
                break;
            }
            if (e.op === 'target') {
                const next = this._events.find((n) => n.time > e.time && n.op !== 'target');
                const until = next && next.time <= t ? next.time : t;
                value = e.value + (value - e.value) * Math.exp(-(until - e.time) / e.timeConstant);
                time = until;
                if (until < t) continue;
                return value;
            }
            value = e.value;
            time = e.time;
        }
        return value;
    }

    _forgetBefore(time) {
        this._knownFrom = Math.max(this._knownFrom, Number(time) || 0, this.context.currentTime);
    }

    // The value at `t` for the evaluator, which refuses a time whose schedule was rewritten
    _evaluateAt(t) {
        if (t < this._knownFrom) {
            const where = `${this.owner ? this.owner.kind : 'param'}.${this.name}`;
            throw new Error(
                `Cannot evaluate ${where} at ${t}: its schedule was rewritten at ${this._knownFrom}, `
                    + 'so what it played before then is not known',
            );
        }
        return this._valueAt(t);
    }

    _add(op, value, time, extra = {}) {
        const at = Math.max(0, Number(time) || 0);
        // A browser plays an event timed in the past from now; the log keeps the time it was given
        const event = { op, value: Number(value), time: Math.max(at, this.context.currentTime), ...extra };
        let i = this._events.length;
        while (i > 0 && this._events[i - 1].time > event.time) i--;
        // Filed before a later event, it changes the course toward that event, played or not
        if (i < this._events.length) this._forgetBefore(this.context.currentTime);
        this._events.splice(i, 0, event);
        this.context._emit({ type: 'param', target: this, op, value: event.value, at, ...extra });
        return this;
    }

    setValueAtTime(value, time) {
        return this._add('set', value, time);
    }
    linearRampToValueAtTime(value, time) {
        return this._add('linear', value, time);
    }
    exponentialRampToValueAtTime(value, time) {
        return this._add('exponential', value, time);
    }

    setTargetAtTime(value, time, timeConstant) {
        return this._add('target', value, time, { timeConstant: Number(timeConstant) });
    }

    setValueCurveAtTime(values, time, duration) {
        const last = values[values.length - 1];
        return this._add('set', last, Number(time) + Number(duration));
    }

    cancelScheduledValues(time) {
        // What the param has reached by then is kept, as a browser holds the value it played
        const held = this._valueAt(Math.min(time, this.context.currentTime));
        this._events = this._events.filter((e) => e.time < time);
        if (this._events.length === 0) this._base = held;
        this._forgetBefore(time);
        this.context._emit({ type: 'param', target: this, op: 'cancel', at: Number(time) });
        return this;
    }

    cancelAndHoldAtTime(time) {
        const held = this._valueAt(time);
        this._events = this._events.filter((e) => e.time < time);
        this._events.push({ op: 'set', value: held, time: Number(time) });
        this._forgetBefore(time);
        this.context._emit({ type: 'param', target: this, op: 'cancelAndHold', at: Number(time) });
        return this;
    }
}

class FakeAudioNode {
    constructor(context, kind, params = {}, extra = {}) {
        this.context = context;
        this.kind = kind;
        this.numberOfInputs = 1;
        this.numberOfOutputs = 1;
        this.channelCount = 2;
        this.channelCountMode = 'max';
        this.channelInterpretation = 'speakers';
        for (const [name, value] of Object.entries(params)) {
            this[name] = new FakeAudioParam(context, this, name, value);
        }
        Object.assign(this, extra);
        this._listeners = {};
        this._outputs = new Set();
        // Every connection's span, { destination, from, until }, so a past time sees the wiring it had
        this._links = [];
        context._nodes.add(this);
    }

    _unlink(destination) {
        for (const link of this._links) {
            if (link.destination === destination && link.until === null) link.until = this.context.currentTime;
        }
    }

    connect(destination, output, input) {
        if (!this._outputs.has(destination)) {
            this._links.push({ destination, from: this.context.currentTime, until: null });
        }
        this._outputs.add(destination);
        this.context._emit({ type: 'connect', target: this, destination });
        return destination instanceof FakeAudioNode ? destination : undefined;
    }

    disconnect(destination) {
        if (destination !== undefined) {
            if (!this._outputs.has(destination)) {
                throw new DOMException('The given destination is not connected', 'InvalidAccessError');
            }
            this._outputs.delete(destination);
            this._unlink(destination);
        } else {
            for (const output of this._outputs) this._unlink(output);
            this._outputs.clear();
        }
        this.context._emit({ type: 'disconnect', target: this, destination });
    }

    addEventListener(type, fn) {
        (this._listeners[type] ||= []).push(fn);
    }
    removeEventListener(type, fn) {
        this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn);
    }
}

// An AudioWorkletNode, whose processor never runs: a test posts its messages with
// `port.receive(data)`.
class FakeAudioWorkletNode extends FakeAudioNode {
    constructor(context, name, options = {}) {
        super(context, `worklet:${name}`, {}, { options, numberOfInputs: options.numberOfInputs ?? 1 });
        this.port = {
            onmessage: null,
            postMessage() {},
            receive: (data) => this.port.onmessage?.({ data }),
        };
    }
}

class FakeScheduledSource extends FakeAudioNode {
    constructor(context, kind, params, extra) {
        super(context, kind, params, extra);
        this.onended = null;
        this.started = null;
        this.stopped = null;
        // When the source sounds, for the evaluator: a time in the past means now, as in a browser
        this._startsAt = null;
        this._stopsAt = null;
    }

    start(when = 0) {
        this.started = Number(when) || 0;
        this._startsAt = Math.max(this.started, this.context.currentTime);
        this.context._emit({ type: 'start', target: this, at: this.started });
    }

    stop(when = 0) {
        this.stopped = Number(when) || 0;
        // A source that has already stopped stays stopped
        const now = this.context.currentTime;
        if (this._stopsAt === null || this._stopsAt > now) this._stopsAt = Math.max(this.stopped, now);
        this.context._emit({ type: 'stop', target: this, at: this.stopped });
    }

    _soundingAt(t) {
        return this._startsAt !== null && t >= this._startsAt && (this._stopsAt === null || t < this._stopsAt);
    }
}

class FakeOscillator extends FakeScheduledSource {
    constructor(context) {
        super(context, 'oscillator', { frequency: 440, detune: 0 });
        this._type = 'sine';
    }

    get type() {
        return this._type;
    }

    set type(value) {
        this._type = value;
        this.context._emit({ type: 'oscillatorType', target: this, value });
    }

    setPeriodicWave() {}
}

class FakeAudioBuffer {
    constructor({ numberOfChannels = 1, length = 1, sampleRate = 44100 } = {}) {
        this.numberOfChannels = numberOfChannels;
        this.length = length;
        this.sampleRate = sampleRate;
        this.duration = length / sampleRate;
        this._channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    }

    getChannelData(i) {
        return this._channels[i];
    }
    copyFromChannel() {}
    copyToChannel() {}
}

class FakeAnalyser extends FakeAudioNode {
    constructor(context) {
        super(
            context,
            'analyser',
            {},
            { fftSize: 2048, minDecibels: -100, maxDecibels: -30, smoothingTimeConstant: 0.8 },
        );
    }

    get frequencyBinCount() {
        return this.fftSize / 2;
    }
    getFloatFrequencyData(array) {
        array.fill(-Infinity);
    }
    getByteFrequencyData(array) {
        array.fill(0);
    }
    getFloatTimeDomainData(array) {
        array.fill(this.context.signalAt(this));
    }
    getByteTimeDomainData(array) {
        const v = this.context.signalAt(this);
        array.fill(Math.max(0, Math.min(255, 128 + 128 * v)));
    }
}

class FakeAudioContext {
    constructor() {
        this.sampleRate = 44100;
        this.state = 'running';
        this.baseLatency = 0;
        this._time = 0;
        this._listeners = new Set();
        this._nodes = new Set();
        this.sourceValues = new Map();
        this.destination = new FakeAudioNode(this, 'destination', {}, { maxChannelCount: 2, numberOfOutputs: 0 });
        this.listener = {
            setPosition() {},
            setOrientation() {},
            positionX: new FakeAudioParam(this, null, 'positionX', 0),
            positionY: new FakeAudioParam(this, null, 'positionY', 0),
            positionZ: new FakeAudioParam(this, null, 'positionZ', 0),
        };
        this.onstatechange = null;
    }

    // Loads nothing, and keeps the modules' URLs. p5.sound 1.x loads its worklet
    // processors at start, and holds the sketch's setup() until they have loaded.
    get audioWorklet() {
        const modules = (this._worklets ||= []);
        return {
            modules,
            addModule: (url) => {
                modules.push(url);
                return Promise.resolve();
            },
        };
    }

    get currentTime() {
        return this._time;
    }

    // The nodes connected to `target`, a node or an AudioParam, at time `t`
    _feedersAt(target, t) {
        const feeders = [];
        for (const source of this._nodes) {
            const linked = source._links.some((link) =>
                link.destination === target && link.from <= t && (link.until === null || t < link.until)
            );
            if (linked) feeders.push(source);
        }
        return feeders;
    }

    _signalInto(target, t) {
        let sum = 0;
        for (const source of this._feedersAt(target, t)) sum += this.signalAt(source, t);
        return sum;
    }

    signalAt(node, t = this.currentTime) {
        if (node.kind === 'oscillator') {
            if (!node._soundingAt(t)) return 0;
            return this.sourceValues.get(node) ?? 0;
        }
        if (node.kind === 'gain') {
            const input = this._signalInto(node, t);
            const gain = node.gain._evaluateAt(t) + this._signalInto(node.gain, t);
            return input * gain;
        }
        if (node.kind === 'stereoPanner') {
            if (this._feedersAt(node.pan, t).length > 0) throw new Error('Unmodelled input to stereoPanner.pan');
            const input = this._signalInto(node, t);
            const pan = node.pan._evaluateAt(t);
            if (pan === -1 || pan === 1) return input;
            if (pan === 0) return input * Math.SQRT1_2;
            throw new Error(`Unmodelled pan ${pan}`);
        }
        if (node.kind === 'analyser') return this._signalInto(node, t);
        throw new Error(`Unmodelled node ${node.kind}`);
    }

    _emit(event) {
        for (const listener of this._listeners) listener(event);
    }

    onEvent(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
    }

    resume() {
        this.state = 'running';
        return Promise.resolve();
    }
    suspend() {
        this.state = 'suspended';
        return Promise.resolve();
    }
    close() {
        this.state = 'closed';
        return Promise.resolve();
    }
    addEventListener() {}
    removeEventListener() {}

    createGain() {
        return new FakeAudioNode(this, 'gain', { gain: 1 });
    }
    createOscillator() {
        return new FakeOscillator(this);
    }
    createStereoPanner() {
        return new FakeAudioNode(this, 'stereoPanner', { pan: 0 });
    }
    createAnalyser() {
        return new FakeAnalyser(this);
    }
    createDelay() {
        return new FakeAudioNode(this, 'delay', { delayTime: 0 });
    }

    createBiquadFilter() {
        return new FakeAudioNode(
            this,
            'biquadFilter',
            { frequency: 350, detune: 0, Q: 1, gain: 0 },
            { type: 'lowpass', getFrequencyResponse() {} },
        );
    }

    createDynamicsCompressor() {
        return new FakeAudioNode(
            this,
            'dynamicsCompressor',
            { threshold: -24, knee: 30, ratio: 12, attack: 0.003, release: 0.25 },
            { reduction: 0 },
        );
    }

    createWaveShaper() {
        return new FakeAudioNode(this, 'waveShaper', {}, { curve: null, oversample: 'none' });
    }
    createConvolver() {
        return new FakeAudioNode(this, 'convolver', {}, { buffer: null, normalize: true });
    }
    createChannelSplitter(n = 6) {
        return new FakeAudioNode(this, 'channelSplitter', {}, { numberOfOutputs: n });
    }
    createChannelMerger(n = 6) {
        return new FakeAudioNode(this, 'channelMerger', {}, { numberOfInputs: n });
    }

    createPanner() {
        return new FakeAudioNode(
            this,
            'panner',
            { positionX: 0, positionY: 0, positionZ: 0, orientationX: 1, orientationY: 0, orientationZ: 0 },
            { panningModel: 'equalpower', distanceModel: 'inverse', setPosition() {}, setOrientation() {} },
        );
    }

    createScriptProcessor(bufferSize = 1024) {
        return new FakeAudioNode(this, 'scriptProcessor', {}, { bufferSize, onaudioprocess: null });
    }

    createBufferSource() {
        return new FakeScheduledSource(
            this,
            'bufferSource',
            { playbackRate: 1, detune: 0 },
            { buffer: null, loop: false, loopStart: 0, loopEnd: 0 },
        );
    }

    createConstantSource() {
        return new FakeScheduledSource(this, 'constantSource', { offset: 1 });
    }
    createBuffer(numberOfChannels, length, sampleRate) {
        return new FakeAudioBuffer({ numberOfChannels, length, sampleRate });
    }

    createMediaStreamSource() {
        return new FakeAudioNode(this, 'mediaStreamSource');
    }
    createMediaElementSource() {
        return new FakeAudioNode(this, 'mediaElementSource');
    }
    createPeriodicWave() {
        return {};
    }

    decodeAudioData(data, ok) {
        const buffer = new FakeAudioBuffer();
        if (ok) ok(buffer);
        return Promise.resolve(buffer);
    }
}

class FakeOfflineAudioContext extends FakeAudioContext {
    constructor(channels, length, sampleRate) {
        super();
        this.length = length;
        this.sampleRate = sampleRate || 44100;
        this.oncomplete = null;
    }

    startRendering() {
        const renderedBuffer = new FakeAudioBuffer({ numberOfChannels: 1, length: this.length || 1 });
        if (this.oncomplete) this.oncomplete({ renderedBuffer });
        return Promise.resolve(renderedBuffer);
    }
}

module.exports = {
    FakeAudioContext,
    FakeOfflineAudioContext,
    FakeAudioParam,
    FakeAudioNode,
    FakeAudioWorkletNode,
    FakeOscillator,
};
