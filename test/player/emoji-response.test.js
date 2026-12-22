'use strict';

// emoji-response.js, the page's emoji box script: on a page without the box it does
// nothing, rather than throwing when it first clears the emoji.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const ORIGIN = 'http://electron.test';

// The page's module script, run as a module in the page's own context, as the player
// harness runs them
async function runModule(dom, pathname) {
    const context = dom.getInternalVMContext();
    const modules = new Map();
    const load = (url) => {
        if (!modules.has(url)) {
            const file = path.join(ROOT, 'public', decodeURIComponent(new URL(url).pathname));
            modules.set(url, new vm.SourceTextModule(fs.readFileSync(file, 'utf8'), { context, identifier: url }));
        }
        return modules.get(url);
    };
    const root = load(`${ORIGIN}${pathname}`);
    await root.link((specifier, referrer) => load(new URL(specifier, referrer.identifier).href));
    await root.evaluate();
}

test('the emoji responses module does nothing on a page without its emoji box', async (t) => {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', (e) => errors.push(e.stack || String(e)));
    virtualConsole.on('error', (...args) => errors.push(args.map(String).join(' ')));

    const dom = new JSDOM(
        `<!DOCTYPE html><html><body>
            <script type="application/json" id="page-settings">{"features":{"emojiResponses":true},"emojiPicker":{}}</script>
        </body></html>`,
        {
            url: `${ORIGIN}/player/play/playlist01`,
            runScripts: 'dangerously',
            virtualConsole,
            beforeParse(win) {
                const $ = () => ({
                    ready(cb) {
                        cb();
                    },
                    trigger() {},
                });
                win.$ = $;
                win.jQuery = $;
            },
        },
    );
    t.after(() => dom.window.close());
    assert.equal(dom.window.document.getElementById('current-emoji'), null);

    await runModule(dom, '/js/emoji-response.js');
    assert.deepEqual(errors, []);
});
