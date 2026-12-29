'use strict';

// Loads the script analyzer page (/analyze/) in jsdom with its module script run, as the
// player harness runs the player's. Plotly is a stand-in that keeps the last traces and
// layout each chart was drawn with; the CDN scripts are not fetched.

const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');
const { ORIGIN, serveLocally, takeModuleScripts, linkModules } = require('./player-harness.js');

const ROOT = path.join(__dirname, '..', '..');
const RUN_MODULES = '/__run-modules.js';

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function loadAnalyzer() {
    const errors = [];
    const plots = {};
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e) => errors.push(e.stack || String(e)));
    virtualConsole.on('error', (...args) => errors.push(args.map(String).join(' ')));

    const template = path.join(ROOT, 'views', 'pages', 'analyze.ejs');
    const rendered = ejs.render(fs.readFileSync(template, 'utf8'), {}, { filename: template });
    const { html, entries } = takeModuleScripts(rendered);
    const modules = new Map();
    const handlers = {};
    const whole = {};
    let modulesRan = null;
    const runModules = requestInterceptor(async (request) => {
        if (new URL(request.url).pathname !== RUN_MODULES) return undefined;
        const roots = await linkModules(dom.getInternalVMContext(), entries, modules);
        dom.window.__runModules = () => {
            modulesRan = Promise.all(
                roots.map((module) => module.evaluate().catch((e) => errors.push(e.stack || String(e)))),
            );
        };
        return new Response('__runModules();', { status: 200, headers: { 'content-type': 'text/javascript' } });
    });
    const dom = new JSDOM(html, {
        url: `${ORIGIN}/analyze/`,
        runScripts: 'dangerously',
        resources: { interceptors: [runModules, serveLocally] },
        virtualConsole,
        beforeParse(win) {
            win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {} });
            win.Plotly = {
                // As Plotly does, a purge takes the div's handlers with it
                purge(div) {
                    delete plots[div.id];
                    delete div.on;
                    for (const key of Object.keys(handlers)) {
                        if (key.startsWith(`${div.id} `)) delete handlers[key];
                    }
                },
                // As Plotly does: the layout drawn is the div's, and the div takes handlers
                react(div, traces, layout) {
                    // A layout of the page's own, not the div's back, sets where a reset goes
                    if (layout !== div.layout) whole[div.id] = layout.xaxis?.range;
                    plots[div.id] = { traces, layout };
                    div.layout = layout;
                    div.on ??= (event, handler) => {
                        (handlers[`${div.id} ${event}`] ??= []).push(handler);
                    };
                },
            };
            win.console.log = () => {};
        },
    });
    // The parser waits on the page's scripts, the CDN stand-ins included, so the page is
    // whole only at its load event; analyze.js has run once its module has evaluated
    await new Promise((resolve) => {
        if (dom.window.document.readyState === 'complete') resolve();
        else dom.window.addEventListener('load', resolve, { once: true });
    });
    for (let i = 0; i < 1000 && !modulesRan; i++) await settle();
    if (!modulesRan) throw new Error('the analyzer page never ran its module');
    await modulesRan;

    function choose(text, filename) {
        const input = dom.window.document.getElementById('fileInput');
        const file = new dom.window.File([text], filename, { type: 'application/json' });
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        for (const id of Object.keys(plots)) delete plots[id];
        input.dispatchEvent(new dom.window.Event('change'));
    }

    async function load(script, filename = 'script.json') {
        choose(JSON.stringify(script), filename);
        for (let i = 0; i < 1000 && !plots.plot3; i++) await settle();
        if (!plots.plot3) throw new Error(`the analyzer drew no charts for ${filename}: ${errors.join('; ')}`);
    }

    // A file the analyzer should refuse: settles once its error shows
    async function loadRaw(text, filename = 'script.json') {
        choose(text, filename);
        const shown = () => !dom.window.document.getElementById('errorMessage')?.classList.contains('hidden');
        for (let i = 0; i < 1000 && !shown(); i++) await settle();
        if (!shown()) throw new Error(`the analyzer showed no error for ${filename}`);
    }

    // A zoom on a chart's time axis, as Plotly makes one: the range on the div's layout, then
    // its relayout event. With no range, a reset to the whole session.
    function zoom(id, range) {
        const div = dom.window.document.getElementById(id);
        const xaxis = { ...div.layout.xaxis };
        xaxis.range = range || whole[id];
        div.layout = { ...div.layout, xaxis };
        for (const handler of handlers[`${id} plotly_relayout`] || []) handler({});
    }

    return {
        zoom,
        loadRaw,
        window: dom.window,
        errors,
        plots,
        load,
        flavorText: () => dom.window.document.getElementById('flavorText').textContent,
        close: () => dom.window.close(),
    };
}

module.exports = { loadAnalyzer };
