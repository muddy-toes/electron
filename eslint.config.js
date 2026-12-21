'use strict';

// ESLint's recommended rules, and a few that keep the code in today's JavaScript: const,
// arrow callbacks, template strings, shorthand, === and no shadowed names. Layout is
// dprint's (`npm run format`).
// Run with `npm run lint`; most findings fix themselves with `npx eslint --fix`.
//
// The player's page scripts are classic scripts that share globals, loaded by the
// views in the order they need. The names below are those globals, listed so the lint
// passes and catches new ones; restructuring the front end into ES modules is meant
// to replace each with an import, and to empty these lists.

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

// Set by the views: socket.io's client, and the page's settings from the server
const viewGlobals = Object.fromEntries([
    'io',
    'feature_promode',
    'feature_trafficLight',
    'feature_emojiResponses',
    'feature_coyote',
    'feature_twobridge',
    'idleTimeoutHours',
    'camUrlList',
    'autoBottleConfig',
    'emojiPickerConfig',
].map((name) => [name, 'readonly']));

// Defined by one page script and used by another
const sharedGlobals = Object.fromEntries([
    // config.js
    'electronConfig',
    // sketch.js: the channels, their modulators, analysers and colours
    'leftOsc',
    'rightOsc',
    'modL',
    'modR',
    'modL2',
    'modR2',
    'fModL',
    'fModR',
    // sketch.js's gain ramps, on the branches that fix the fades
    'rampGain',
    'setGainNow',
    'rampVolume',
    'fadeOutAndStop',
    // player/visualization/*.js
    'drawLissajous',
    'drawSpectrum',
    'drawVuGauges',
    'drawVuMeter',
    'drawWaveform',
    // player/channels.js
    'applyChanges',
    'executePain',
    'stopChannel',
    // pro-mode.js
    'loadPromode',
    'proModeField',
    'togglePromode',
    // devices/: device-output.js, oscillator-sample.js, coyote/*.js, device-panel.js
    'DeviceOutput',
    'LatestWinsWriter',
    'sampleOscillators',
    'startDeviceClock',
    'frequencyBandsOf',
    'isAudioRunning',
    'isPausedWhilePlaying',
    'describeError',
    'mapAmplitudeToIntensity',
    'mapFrequencyToPeriod',
    'CoyoteV2Protocol',
    'CoyoteV3Protocol',
    'COYOTE_V2',
    'COYOTE_V3',
    'CoyoteDevice',
    'DevicePanel',
    'TwoBDevice',
].map((name) => [name, 'readonly']));

// Declared by sketch.js and assigned in its setup(): the analysers and the colours
const setupGlobals = Object.fromEntries([
    'fftL',
    'fftR',
    'wavL',
    'wavR',
    'leftColor',
    'rightColor',
    'textColor',
    'lissajousColor',
].map((name) => [name, 'writable']));

// Assigned without a declaration, so they are globals by accident: sketch.js's level
// analysers, and the waveforms the visualizations read
const undeclaredGlobals = Object.fromEntries([
    'wavLa',
    'wavLa2',
    'wavLf',
    'wavRa',
    'wavRa2',
    'wavRf',
    'waveform',
    'waveformL',
    'waveformR',
].map((name) => [name, 'writable']));

// The page scripts loaded as ES modules
const moduleScripts = [
    'public/js/emoji-picker.js',
    'public/js/emoji-response.js',
    'public/js/devices/twob/**/*.js',
    'public/js/player/main.js',
    'public/js/player/session.js',
    'public/js/player/ss4.js',
    'public/js/player/bottle.js',
    'public/js/player/script-player.js',
    'public/js/player/channel-updates.js',
    'public/js/player/rider.js',
    'public/js/player/driver.js',
];

module.exports = [
    { ignores: ['node_modules/', 'public/js/vendor/'] },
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
                ...sharedGlobals,
                ...setupGlobals,
                ...undeclaredGlobals,
            },
        },
        rules: {
            // A classic script's top-level names are what the others use
            'no-unused-vars': ['warn', { vars: 'local', args: 'none', caughtErrors: 'none' }],
            // The script that defines a shared global, listed above, is not redeclaring it
            'no-redeclare': ['error', { builtinGlobals: false }],
        },
    },
    {
        files: moduleScripts,
        languageOptions: { sourceType: 'module' },
    },
];
