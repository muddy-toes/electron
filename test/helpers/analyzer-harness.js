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
    const runModules = requestInterceptor(async (request) => {
        if (new URL(request.url).pathname !== RUN_MODULES) return undefined;
        const roots = await linkModules(dom.getInternalVMContext(), entries, modules);
        dom.window.__runModules = () => {
            for (const module of roots) module.evaluate().catch((e) => errors.push(e.stack || String(e)));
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
                purge(div) {
                    delete plots[div.id];
                },
                react(div, traces, layout) {
                    plots[div.id] = { traces, layout };
                },
            };
            win.console.log = () => {};
        },
    });
    for (let i = 0; i < 50 && !modules.size; i++) await settle();
    for (let i = 0; i < 20; i++) await settle();

    async function load(script, filename = 'script.json') {
        const input = dom.window.document.getElementById('fileInput');
        const file = new dom.window.File([JSON.stringify(script)], filename, { type: 'application/json' });
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        input.dispatchEvent(new dom.window.Event('change'));
        for (let i = 0; i < 50 && !plots.plot2; i++) await settle();
    }

    return {
        window: dom.window,
        errors,
        plots,
        load,
        flavorText: () => dom.window.document.getElementById('flavorText').textContent,
        close: () => dom.window.close(),
    };
}

module.exports = { loadAnalyzer };
