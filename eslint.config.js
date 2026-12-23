'use strict';

// ESLint's recommended rules, and a few that keep the code in today's JavaScript: const,
// arrow callbacks, template strings, shorthand, === and no shadowed names. Layout is
// dprint's (`npm run format`).
// Run with `npm run lint`; most findings fix themselves with `npx eslint --fix`.
//
// The page scripts are ES modules, all but the analyzer's, which uses Plotly from its
// CDN. They use as globals what the vendored libraries give (jQuery, p5, socket.io) and
// the page's settings the views write. shared/ holds what the server and the page both
// use.

const js = require('@eslint/js');
const globals = require('globals');

// p5's global mode: the functions and constants the page scripts call without a prefix
const p5Globals = Object.fromEntries([
    'p5',
    'createCanvas',
    'background',
    'color',
    'fill',
    'noFill',
    'stroke',
    'noStroke',
    'strokeWeight',
    'line',
    'rect',
    'ellipse',
    'arc',
    'beginShape',
    'vertex',
    'endShape',
    'text',
    'textAlign',
    'textSize',
    'textStyle',
    'push',
    'pop',
    'translate',
    'scale',
    'rotate',
    'angleMode',
    'map',
    'lerp',
    'constrain',
    'sin',
    'cos',
    'width',
    'height',
    'sampleRate',
    'getAudioContext',
    'PI',
    'TWO_PI',
    'DEGREES',
    'RADIANS',
    'LEFT',
    'CENTER',
    'BOTTOM',
    'BASELINE',
    'BOLD',
].map((name) => [name, 'readonly']));

// socket.io's client, which the server serves
const viewGlobals = Object.fromEntries([
    'io',
].map((name) => [name, 'readonly']));


// The page scripts loaded as ES modules
const moduleScripts = [
    'public/js/emoji-picker.js',
    'public/js/emoji-response.js',
    'public/js/devices/**/*.js',
    'public/js/automated.js',
    'public/js/automated-session.js',
    'public/js/copy-buttons.js',
    'public/js/folds.js',
    'public/js/home.js',
    'public/js/page-settings.js',
    'public/js/emoji-tab-builder.js',
    'public/js/player/**/*.js',
    'public/js/pro-mode.js',
    'public/js/select-menus.js',
    'public/js/themes.js',
    'public/js/traffic-light.js',
];

module.exports = [
    { ignores: ['node_modules/', 'public/js/vendor/', 'test/fixtures/legacy/', 'claude-tmp/'] },
    js.configs.recommended,
    {
        files: ['**/*.js'],
        rules: {
            'no-undef': 'error',
            'no-unused-vars': ['warn', { args: 'none', caughtErrors: 'none' }],
            'prefer-const': 'error',
            'no-var': 'error',
            'object-shorthand': 'error',
            'prefer-arrow-callback': 'error',
            'prefer-template': 'error',
            'no-else-return': 'error',
            curly: ['error', 'multi-line'],
            eqeqeq: 'error',
            'no-shadow': 'error',
        },
    },
    {
        files: ['*.js', 'server/**/*.js', 'tools/**/*.js', 'test/**/*.js'],
        languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    },
    {
        files: ['public/js/**/*.js'],
        languageOptions: {
            sourceType: 'script',
            globals: {
                ...globals.browser,
                ...globals.jquery,
                ...p5Globals,
                ...viewGlobals,
            },
        },
        rules: {
            // A classic script's top-level names are what the others use
            'no-unused-vars': ['warn', { vars: 'local', args: 'none', caughtErrors: 'none' }],
        },
    },
    {
        files: moduleScripts,
        languageOptions: { sourceType: 'module' },
    },
    {
        // Run on the audio thread, with an AudioWorklet's globals only
        files: ['public/js/**/*.worklet.js'],
        languageOptions: { sourceType: 'module', globals: { ...globals.audioWorklet } },
    },
    {
        // Run by the server and the page both: plain JavaScript, no globals of either
        files: ['shared/**/*.js'],
        languageOptions: { sourceType: 'module', globals: {} },
    },
];
