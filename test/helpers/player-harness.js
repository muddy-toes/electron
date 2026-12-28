'use strict';

// Loads the real player page in jsdom: the page as the server renders it, and every
// script it names, in order, from public/: jQuery, p5 and p5.sound, the player scripts.
// Only the edges are fake: Web Audio (fake-audio.js), the socket, the canvas and the
// clock, which the test moves. What the page does to the audio is kept as a log of
// readable lines, one per change to a channel's oscillators, gains and wiring.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ejs = require('ejs');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const {
    FakeAudioContext,
    FakeOfflineAudioContext,
    FakeAudioParam,
    FakeAudioNode,
    FakeAudioWorkletNode,
    FakeOscillator,
} = require('./fake-audio.js');
const { seededRandom } = require('./arbitrary.js');

const ROOT = path.join(__dirname, '..', '..');
const ORIGIN = 'http://electron.test';

// Timers, animation frames, Date.now and performance.now on one clock, in ms
class FakeClock {
    constructor() {
        this.now = 0;
        this.timers = new Map();
        this.nextId = 1;
        this.onTick = () => {};
    }

    setTimeout(fn, ms = 0, ...args) {
        const id = this.nextId++;
        this.timers.set(id, { fn, args, at: this.now + Math.max(0, Number(ms) || 0), every: null });
        return id;
    }

    setInterval(fn, ms = 0, ...args) {
        const id = this.nextId++;
        const every = Math.max(1, Number(ms) || 0);
        this.timers.set(id, { fn, args, at: this.now + every, every });
        return id;
    }

    clear(id) {
        this.timers.delete(id);
    }

    // Runs every timer due within ms, in time order, moving the clock to each in turn
    advance(ms) {
        const until = this.now + ms;
        for (;;) {
            let nextId = null;
            let next = null;
            for (const [id, timer] of this.timers) {
                if (
                    timer.at <= until &&
                    (next === null || timer.at < next.at || (timer.at === next.at && id < nextId))
                ) {
                    nextId = id;
                    next = timer;
                }
            }
            if (next === null) break;
            this.now = next.at;
            this.onTick(this.now);
            if (next.every) next.at += next.every;
            else this.timers.delete(nextId);
            next.fn(...next.args);
        }
        this.now = until;
        this.onTick(this.now);
    }
}

class FakeSocket {
    constructor(log) {
        this.log = log;
        this.handlers = {};
        this.connected = true;
        this.id = 'fake-socket';
        this.emitted = [];
    }

    on(event, fn) {
        (this.handlers[event] ||= []).push(fn);
        return this;
    }

    off() {
        return this;
    }

    emit(event, data) {
        this.emitted.push({ event, data });
        this.log(`emit ${event} ${JSON.stringify(data)}`);
        return this;
    }

    // What the server sends the page
    receive(event, data) {
        for (const fn of this.handlers[event] || []) fn(data);
    }
}

// Answers every request the page makes, so none reaches the network: its own files from
// public/, and anything else, the socket.io client included (the harness defines io()
// itself) and the CDN stylesheet, as empty
const PUBLIC = path.join(ROOT, 'public');
const serveLocally = requestInterceptor(async (request) => {
    const { origin, pathname } = new URL(request.url);
    const file = path.join(PUBLIC, decodeURIComponent(pathname));
    if (origin !== ORIGIN || pathname === '/socket.io/socket.io.js' || !file.startsWith(PUBLIC + path.sep)) {
        return new Response('', { status: 200 });
    }
    try {
        const type = file.endsWith('.js')
            ? 'text/javascript'
            : file.endsWith('.css')
            ? 'text/css'
            : 'application/octet-stream';
        return new Response(await fs.promises.readFile(file), { status: 200, headers: { 'content-type': type } });
    } catch {
        return new Response('', { status: 404 });
    }
});

const DEFAULT_FEATURES = {
    promode: true,
    trafficLight: true,
    emojiResponses: false,
    coyote: false,
    twobridge: false,
};

function renderPlayer(features, amMode = 'fixed') {
    const template = path.join(ROOT, 'views', 'pages', 'player.ejs');
    return ejs.render(
        fs.readFileSync(template, 'utf8'),
        {
            automatedSession: false,
            flags: { driverName: 'Anonymous' },
            features,
            amMode,
            camUrlList: [],
            bottleImage: 'bottle.png',
            playlistSession: false,
            emojiPicker: {},
            autoBottle: null,
            idleTimeoutHours: 6,
            version: 'test',
        },
        { filename: template },
    );
}

const round = (v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v);

// The page's audio objects, named: each channel's oscillator, its volume and envelope
// gains, and its AM, second AM and FM modulators, from the exports of player/audio.js
function labeller(audio) {
    const get = (name) => audio?.[name];
    const channels = [['L', 'leftOsc', 'modL', 'modL2', 'fModL'], ['R', 'rightOsc', 'modR', 'modR2', 'fModR']];
    return function label(target) {
        for (const [ch, oscName, am, am2, fm] of channels) {
            const osc = get(oscName);
            if (!osc) return null;
            if (target === osc.oscillator) return `${ch}.osc`;
            if (target === osc.oscillator?.frequency) return `${ch}.freq`;
            if (target === osc.output) return `${ch}.out`;
            if (target === osc.output?.gain) return `${ch}.volume`;
            if (target === osc.envelope) return `${ch}.envelope`;
            if (target === osc.envelope?.gain) return `${ch}.envelope.gain`;
            for (const [name, modName] of [['am', am], ['am2', am2], ['fm', fm]]) {
                const mod = get(modName);
                if (!mod) continue;
                if (target === mod.oscillator) return `${ch}.${name}.osc`;
                if (target === mod.oscillator?.frequency) return `${ch}.${name}.freq`;
                if (target === mod.output) return `${ch}.${name}.out`;
                if (target === mod.output?.gain) return `${ch}.${name}.depth`;
            }
        }
        return null;
    };
}

// jsdom runs no module scripts. The page's are taken out of its HTML and run, in their
// order, where a browser runs them: after the classic scripts, before DOMContentLoaded,
// from one classic script that takes their place at the end of the body. They run as ES
// modules, in the page's own context, with node:vm's SourceTextModule, which needs
// --experimental-vm-modules (npm test passes it).
const MODULE_SCRIPT = /[ \t]*<script type="module" src="([^"]+)"><\/script>\n?/g;
const RUN_MODULES = '/__run-modules.js';

function takeModuleScripts(html) {
    const entries = [];
    const rest = html.replace(MODULE_SCRIPT, (_, src) => {
        entries.push(new URL(src, ORIGIN).href);
        return '';
    });
    if (entries.length === 0) return { html, entries };
    if (!vm.SourceTextModule) throw new Error('The page has module scripts: run node with --experimental-vm-modules');
    return { html: rest.replace('</body>', `<script src="${RUN_MODULES}"></script>\n</body>`), entries };
}

// The modules from each entry on, read from public/ and linked in context, into `modules`,
// by URL
async function linkModules(context, entries, modules, moduleOverrides = {}) {
    const load = (url) => {
        if (!modules.has(url)) {
            const pathname = decodeURIComponent(new URL(url).pathname);
            const file = path.join(pathname.startsWith('/shared/') ? ROOT : PUBLIC, pathname);
            const source = Object.hasOwn(moduleOverrides, pathname)
                ? moduleOverrides[pathname]
                : fs.readFileSync(file, 'utf8');
            modules.set(url, new vm.SourceTextModule(source, { context, identifier: url }));
        }
        return modules.get(url);
    };
    const roots = entries.map(load);
    for (const module of roots) {
        if (module.status === 'unlinked') {
            await module.link((specifier, referrer) => load(new URL(specifier, referrer.identifier).href));
        }
    }
    return roots;
}

// Loads the player page at /player/<mode>/<sessId>. Returns the window, the clock, the
// fake socket and the log, which only holds what happened after the page had loaded
// unless `fromStart`.
async function loadPlayer(
    {
        mode = 'play',
        sessId = 'reference1',
        features = {},
        amMode = 'fixed',
        fromStart = false,
        moduleOverrides = {},
    } = {},
) {
    const lines = [];
    const errors = [];
    const clock = new FakeClock();
    let recording = fromStart;
    const log = (line) => {
        if (recording) lines.push(`${(clock.now / 1000).toFixed(3)} ${line}`);
    };
    const socket = new FakeSocket(log);
    // p5.sound and its bundled Tone.js each make an audio context; the clock moves both
    const contexts = [];
    let label = () => null;

    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e) => errors.push(e.stack || String(e)));
    virtualConsole.on('error', (...args) => errors.push(args.map(String).join(' ')));

    const modules = new Map();
    const { html, entries } = takeModuleScripts(renderPlayer({ ...DEFAULT_FEATURES, ...features }, amMode));
    // The module scripts' place: linked first, then run as the page reaches it. A module
    // body runs as evaluate() is called, so they run in order and before the next script.
    const runModules = requestInterceptor(async (request) => {
        if (new URL(request.url).pathname !== RUN_MODULES) return undefined;
        const roots = await linkModules(dom.getInternalVMContext(), entries, modules, moduleOverrides);
        dom.window.__runModules = () => {
            for (const module of roots) {
                module.evaluate().catch((e) => errors.push(e.stack || String(e)));
            }
        };
        return new Response('__runModules();', { status: 200, headers: { 'content-type': 'text/javascript' } });
    });
    // Asked for only once the page is parsed, so dom is set by then
    const dom = new JSDOM(html, {
        url: `${ORIGIN}/player/${mode}/${sessId}`,
        runScripts: 'dangerously',
        resources: { interceptors: [runModules, serveLocally] },
        virtualConsole,
        beforeParse(win) {
            win.setTimeout = (fn, ms, ...a) => clock.setTimeout(fn, ms, ...a);
            win.setInterval = (fn, ms, ...a) => clock.setInterval(fn, ms, ...a);
            win.clearTimeout = (id) => clock.clear(id);
            win.clearInterval = (id) => clock.clear(id);
            win.requestAnimationFrame = () => 0;
            win.cancelAnimationFrame = () => {};
            win.Date.now = () => clock.now;
            win.performance.now = () => clock.now;
            win.Math.random = seededRandom(1);
            win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {} });
            win.HTMLCanvasElement.prototype.getContext = function () {
                return new Proxy(
                    { canvas: this },
                    {
                        get: (obj, key) => (key in obj ?
                            obj[key]
                            : key === 'getImageData' ?
                            () => ({ data: new Uint8ClampedArray(4) })
                            : key === 'measureText' ?
                            () => ({ width: 0 })
                            : () => {}),
                        set: () => true,
                    },
                );
            };
            win.AudioContext = class extends FakeAudioContext {
                constructor() {
                    super();
                    this._time = clock.now / 1000;
                    contexts.push(this);
                    this.onEvent((event) => record(event));
                }
            };
            win.webkitAudioContext = win.AudioContext;
            win.OfflineAudioContext = FakeOfflineAudioContext;
            win.AudioParam = FakeAudioParam;
            win.AudioNode = FakeAudioNode;
            win.OscillatorNode = FakeOscillator;
            // There, as in a browser: p5.sound polyfills worklets on a page without it
            win.AudioWorkletNode = FakeAudioWorkletNode;
            win.io = () => socket;
            // p5.sound's bundled Tone.js clock ticks from a worker; nothing here uses it
            win.URL.createObjectURL = () => 'blob:fake';
            win.URL.revokeObjectURL = () => {};
            win.Worker = class {
                postMessage() {}
                addEventListener() {}
                terminate() {}
            };
        },
    });
    const win = dom.window;

    clock.onTick = (ms) => {
        for (const c of contexts) c._time = ms / 1000;
    };

    function record(event) {
        if (!recording) return;
        const who = label(event.target);
        if (!who) return;
        if (event.type === 'param') {
            const value = event.value === undefined ? '' : ` ${round(event.value)}`;
            const extra = event.timeConstant === undefined ? '' : ` tc=${round(event.timeConstant)}`;
            log(`${who} ${event.op}${value} @${round(event.at)}${extra}`);
        } else if (event.type === 'connect' || event.type === 'disconnect') {
            const to = event.destination === undefined ? 'all' : label(event.destination);
            if (to) log(`${who} ${event.type} ${to}`);
        } else if (event.type === 'oscillatorType') {
            log(`${who} type ${event.value}`);
        } else {
            log(`${who} ${event.type} @${round(event.at)}`);
        }
    }

    await new Promise((resolve) => win.addEventListener('load', resolve));
    // p5 1.x starts the sketch a few promise steps after the load, once p5.sound's worklet
    // modules have loaded, and only then calls setup(), which makes the analysers
    await new Promise((resolve) => setImmediate(resolve));
    if (!win.p5?.instance?._setupDone) errors.push("p5 did not run the sketch's setup()");
    label = labeller(modules.get(`${ORIGIN}/js/player/audio.js`)?.namespace);
    clock.advance(0);
    socket.receive('connect');
    clock.advance(0);
    recording = true;

    return {
        window: win,
        $: win.jQuery,
        clock,
        socket,
        lines,
        errors,
        audio: () => win.eval('getAudioContext()'),
        // A page module's exports, by its path: module('/js/player/channels.js')
        module: (pathname) => modules.get(`${ORIGIN}${pathname}`)?.namespace,
        close: () => win.close(),
    };
}

module.exports = { loadPlayer, FakeClock, ORIGIN, serveLocally, takeModuleScripts, linkModules };
