/*
 * An AudioWorklet where the browser offers none. A page reached over plain http from
 * another machine, a server on a home network, is not a secure context, and the browser
 * leaves an audio context's audioWorklet out while still naming AudioWorkletNode.
 * p5.sound then skips its own fallback, fails to load its processors, and never runs
 * the sketch's setup(): no visualizations, and no analysers for the devices. Its
 * fallback would not run here anyway: it evaluates the processors in an iframe, which
 * the page's Content-Security-Policy forbids.
 *
 * This one loads each module as a script from its own URL, a blob: one or the site's,
 * which the policy allows, and runs its processors on a ScriptProcessorNode, on the
 * page's thread. Loaded before p5.sound. Where the browser has an audioWorklet, it does
 * nothing.
 */
(() => {
    const Context = window.BaseAudioContext || window.AudioContext || window.webkitAudioContext;
    if (!Context || 'audioWorklet' in Context.prototype) return;
    if (typeof Context.prototype.createScriptProcessor !== 'function') return;

    // Frames a processor is given at a time: about 23 ms at 44.1 kHz
    const BUFFER_FRAMES = 1024;

    // Each context's processors, by name
    const registries = new WeakMap();
    function processorsOf(context) {
        if (!registries.has(context)) registries.set(context, new Map());
        return registries.get(context);
    }

    // The context whose module is running, and the port for the processor being made:
    // a module registers its processors as it runs, so modules load one at a time
    let loadingFor = null;
    let nextPort = null;
    let loading = Promise.resolve();

    // What a module expects to find around it on the audio thread. A function, not a
    // class: p5.sound's processors are compiled to call their base as a function.
    window.AudioWorkletProcessor = function AudioWorkletProcessor() {
        this.port = nextPort;
    };
    window.registerProcessor = (name, Processor) => {
        processorsOf(loadingFor).set(name, Processor);
    };
    function setClock(context) {
        window.sampleRate = context.sampleRate;
        window.currentTime = context.currentTime;
    }

    function load(context, url) {
        return new Promise((resolve, reject) => {
            loadingFor = context;
            setClock(context);
            const script = document.createElement('script');
            script.src = url;
            script.onload = () => {
                script.remove();
                resolve();
            };
            script.onerror = () => {
                script.remove();
                reject(new Error(`The audio module ${url} did not load`));
            };
            document.head.append(script);
        });
    }

    class AudioWorklet {
        #context;

        constructor(context) {
            this.#context = context;
        }

        addModule(url) {
            const loaded = loading.then(() => load(this.#context, url));
            loading = loaded.catch(() => {});
            return loaded;
        }
    }

    const worklets = new WeakMap();
    Object.defineProperty(Context.prototype, 'audioWorklet', {
        configurable: true,
        get() {
            if (!worklets.has(this)) worklets.set(this, new AudioWorklet(this));
            return worklets.get(this);
        },
    });

    function channelsOf(buffer) {
        const channels = [];
        for (let i = 0; i < buffer.numberOfChannels; i++) channels.push(buffer.getChannelData(i));
        return channels;
    }

    // Made with new, it returns the ScriptProcessorNode it runs the processor on, with
    // the port and parameters an AudioWorkletNode has. p5.sound expects that: it reads
    // a ScriptProcessorNode's bufferSize.
    window.AudioWorkletNode = function AudioWorkletNode(context, name, options = {}) {
        const Processor = processorsOf(context).get(name);
        if (!Processor) throw new DOMException(`No audio processor named ${name}`, 'InvalidStateError');

        const outputChannels = options.outputChannelCount?.[0] ?? 2;
        const node = context.createScriptProcessor(BUFFER_FRAMES, 2, outputChannels);
        const channel = new MessageChannel();
        nextPort = channel.port2;
        let processor;
        try {
            processor = new Processor({ ...options, processorOptions: options.processorOptions ?? {} });
        } finally {
            nextPort = null;
        }
        node.port = channel.port1;

        // A processor's parameters, as audio params nothing plays through
        node.parameters = new Map();
        for (const descriptor of Processor.parameterDescriptors ?? []) {
            const param = context.createGain().gain;
            param.value = descriptor.defaultValue ?? 0;
            node.parameters.set(descriptor.name, param);
        }

        node.onaudioprocess = (event) => {
            setClock(context);
            const parameters = {};
            for (const [key, param] of node.parameters) parameters[key] = new Float32Array([param.value]);
            processor.process([channelsOf(event.inputBuffer)], [channelsOf(event.outputBuffer)], parameters);
        };
        return node;
    };
})();
