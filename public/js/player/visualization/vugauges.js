import { DEFAULT_AM_MODE, channelLevel } from '/shared/am-modes.js';
import * as audio from '../audio.js';
import * as channels from '../channels.js';

function modeOf(channel) {
    return (typeof channels.soundingMode === 'function' ? channels.soundingMode(channel) : null) ?? DEFAULT_AM_MODE;
}

function envelopeOf(osc) {
    const envelope = osc.envelope ? osc.envelope.gain.value : 1;
    return envelope * (osc.modeFade ? osc.modeFade.gain.value : 1);
}

let targetLevelL = 50;
let targetLevelR = 30;
let currentLevelL = 0;
let currentLevelR = 0;

// The two meters span x 100 to 810 and the canvas's full 200 px height: drawn at this
// scale round their centre, they keep clear of the card's edges
const METERS_CENTRE = [455, 100];
const METERS_SCALE = 0.84;

export function drawVuGauges() {
    const { leftOsc, rightOsc, wavLa, wavLa2, wavRa, wavRa2 } = audio;
    // The card's own dark, as the other visualizations: no backdrop of its own
    background(30);
    angleMode(RADIANS);

    let leftMax = 0;
    let rightMax = 0;

    if (leftOsc.started) {
        const amplL = wavLa.waveform('float');
        const amplL2 = wavLa2.waveform('float');
        // NOTE: Total amplitude (volume + AM depth) can be greater than 1,
        // resulting in clipping and distortion of the tone.
        // However, we clamp the VU Meter to a maximum of 1.
        leftMax = Math.abs(channelLevel(modeOf('left'), {
            volume: leftOsc.getAmp(),
            envelope: envelopeOf(leftOsc),
            am: [amplL[0], amplL2[0]],
        }));
    }

    if (rightOsc.started) {
        const amplR = wavRa.waveform('float');
        const amplR2 = wavRa2.waveform('float');
        rightMax = Math.abs(channelLevel(modeOf('right'), {
            volume: rightOsc.getAmp(),
            envelope: envelopeOf(rightOsc),
            am: [amplR[0], amplR2[0]],
        }));
    }

    targetLevelL = map(leftMax, 0, 1, 0, 100);
    targetLevelR = map(rightMax, 0, 1, 0, 100);

    targetLevelL = constrain(targetLevelL, 0, 100);
    targetLevelR = constrain(targetLevelR, 0, 100);

    // Smooth the needle movement
    currentLevelL = lerp(currentLevelL, targetLevelL, 0.1);
    currentLevelR = lerp(currentLevelR, targetLevelR, 0.1);

    push();
    translate(width / 2, height / 2);
    scale(METERS_SCALE);
    translate(-METERS_CENTRE[0], -METERS_CENTRE[1]);

    // Draw left channel meter
    push();
    translate(0, 0);
    drawMeter(currentLevelL, 'L');
    pop();

    // Draw right channel meter
    push();
    translate(410, 0);
    drawMeter(currentLevelR, 'R');
    pop();

    pop();
}

function drawMeter(level, channel) {
    // Draw the meter housing
    drawMeterHousing();

    // Draw the scale
    drawScale();

    // Draw the needle
    drawNeedle(level);

    // Draw labels
    drawLabels(channel);

    // Draw LED indicators
    drawLEDs(level);
}

function drawMeterHousing() {
    // Outer bezel
    fill(60, 55, 50);
    stroke(80, 75, 70);
    strokeWeight(3);
    rect(100, 0, 300, 200, 15);

    // Inner housing
    fill(25, 20, 15);
    stroke(15, 10, 5);
    strokeWeight(2);
    rect(120, 20, 260, 160, 10);

    // Meter face (half circle - top half, larger to fill the box)
    fill(245, 240, 230);
    stroke(200, 195, 185);
    strokeWeight(1);
    arc(250, 150, 220, 220, PI, TWO_PI);

    // Center hub
    fill(40, 35, 30);
    stroke(60, 55, 50);
    strokeWeight(2);
    ellipse(250, 150, 12, 12);
}

function drawScale() {
    push();
    translate(250, 150);

    // Scale marks only (no numbers)
    const numTicks = 15; // More tick marks for finer resolution

    for (let i = 0; i <= numTicks; i++) {
        const angle = map(i, 0, numTicks, PI, 0); // Half circle from left to right (top half)
        const x1 = cos(angle) * 90;
        const y1 = -sin(angle) * 90; // NEGATIVE for top half
        const x2 = cos(angle) * 105;
        const y2 = -sin(angle) * 105; // NEGATIVE for top half

        // Color coding - last few marks in red zone
        if (i > numTicks * 0.8) {
            stroke(200, 50, 50); // Red zone
        } else {
            stroke(50, 45, 40);
        }

        // Major tick marks every 3rd mark
        if (i % 3 === 0) {
            strokeWeight(2);
        } else {
            strokeWeight(1);
        }

        line(x1, y1, x2, y2);
    }

    pop();
}

function drawNeedle(level) {
    push();
    translate(250, 150);

    // Convert level (0-100) to angle: 0% = PI (straight left), 100% = 0 (straight right)
    // But we need to reverse the direction so it goes upward (counter-clockwise)
    const clampedLevel = constrain(level, 0, 100);
    const angle = map(clampedLevel, 0, 100, PI, 0);
    rotate(-angle); // NEGATIVE rotation for counter-clockwise movement

    // Needle shadow
    push();
    translate(1, 1);
    stroke(0, 0, 0, 100);
    strokeWeight(3);
    line(0, 0, 85, 0); // Horizontal line pointing in the rotation direction
    pop();

    // Main needle
    stroke(200, 50, 50);
    strokeWeight(2);
    line(0, 0, 85, 0); // Horizontal line pointing in the rotation direction

    // Needle tip
    fill(200, 50, 50);
    noStroke();
    ellipse(85, 0, 3, 3);

    // Balance weight
    stroke(100, 95, 90);
    strokeWeight(4);
    line(0, 0, -8, 0); // Short line pointing backward

    pop();
}

function drawLabels(channel) {
    // VU label
    fill(50, 45, 40);
    textAlign(CENTER, CENTER);

    // Channel label
    textSize(16);
    textStyle(BOLD);
    text(channel, 250, 90);
}

function drawLEDs(level) {
    // Peak LEDs
    const ledY = 170;
    const ledSpacing = 25;
    const startX = 200;

    for (let i = 0; i < 5; i++) {
        const ledX = startX + i * ledSpacing;
        const threshold = 60 + i * 8;

        if (level > threshold) {
            if (i < 3) {
                fill(50, 200, 50); // Green
            } else if (i < 4) {
                fill(200, 200, 50); // Yellow
            } else {
                fill(200, 50, 50); // Red
            }
        } else {
            fill(30, 25, 20);
        }

        noStroke();
        ellipse(ledX, ledY, 8, 8);

        // LED housing
        stroke(60, 55, 50);
        strokeWeight(1);
        noFill();
        ellipse(ledX, ledY, 10, 10);
    }
}
