/*
 * The signal monitor: p5's sketch, in its global mode, which draws the visualization
 * picked in the tabs above it from the channels' analysers.
 */

import { makeAnalysers } from './audio.js';
import { drawLissajous } from './visualization/lissajous.js';
import { makePalette } from './visualization/palette.js';
import { drawSpectrum } from './visualization/spectrum.js';
import { drawVuGauges } from './visualization/vugauges.js';
import { drawVuMeter } from './visualization/vumeter.js';
import { drawWaveform } from './visualization/waveform.js';

// Initialize visualization. Should match class="tablinks active" in player.ejs.
let visualization = 'Waveform';

// The tabs above the monitor: data-visualization names the one each shows
export function initVisualizationTabs() {
    $('.tablinks').on('click', (evt) => {
        // Get all elements with class="tablinks" and remove the class "active"
        const tablinks = document.getElementsByClassName('tablinks');
        for (let i = 0; i < tablinks.length; i++) {
            tablinks[i].className = tablinks[i].className.replace(' active', '');
        }

        // Add an "active" class to the button that opened the tab
        evt.currentTarget.className += ' active';
        visualization = evt.currentTarget.dataset.visualization;

        // Start the new one on a clean canvas. Each frame only fades the last one, at
        // 100 of 255, which in 8 bits stalls a few levels short of the background: the
        // gauges' white faces, say, stayed as a ghost behind the spectrum for good.
        background(30);
    });
}

// The p5.js setup() function
function setup() {
    const canvas = createCanvas(930, 200); // width calculated from styles.css sketch-holder-wrapper
    canvas.parent('sketch-holder');
    noFill();
    background(30); // alpha

    makeAnalysers();
    makePalette();
}

// The p5.js draw() function, continuously executed
function draw() {
    background(30, 30, 30, 100);

    if (visualization === 'Waveform') {
        drawWaveform();
    } else if (visualization === 'VU Meter') {
        drawVuMeter();
    } else if (visualization === 'VU Gauges') {
        drawVuGauges();
    } else if (visualization === 'Spectrum') {
        drawSpectrum();
    } else if (visualization === 'Lissajous') {
        drawLissajous();
    }
}

// p5's global mode starts the sketch on the page's load, from these
window.setup = setup;
window.draw = draw;
