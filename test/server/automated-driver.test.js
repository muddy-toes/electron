'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const AutomatedDriver = require('../../server/automated-driver.js');
const automatedDriverConfig = require('../../server/automated-driver-config.js');

function driver() {
    return new AutomatedDriver('AUTOtest01', {
        ...automatedDriverConfig,
        startVolume: 40,
        initialFrequency: 500,
        painIntensity: 5,
        minFMDepth: 10,
        maxFMDepth: 50,
        minAMDepth: 10,
        maxAMDepth: 50,
        minAMDepth2: 10,
        maxAMDepth2: 50,
        minFrequency: 200,
        maxFrequency: 800,
    });
}

// What the driver sends its riders, recorded
function recorder() {
    const sent = [];
    return {
        sent,
        state: {
            getRiderSockets: () => [{ emit: (event, msg) => sent.push(msg) }],
            storeLastMessage() {},
            getVerbose: () => false,
        },
    };
}

test('shocks last and rest within the configured ranges', () => {
    const d = driver();
    const { sent, state } = recorder();
    for (let i = 0; i < 500; i++) d.processPain(d.leftChannel, 'left', state);
    for (const msg of sent) {
        assert.ok(
            msg.shockDuration >= automatedDriverConfig.painMinShockLength &&
                msg.shockDuration <= automatedDriverConfig.painMaxShockLength,
        );
        assert.ok(
            msg.timeBetweenShocks >= automatedDriverConfig.painMinTimeBetweenShocks &&
                msg.timeBetweenShocks <= automatedDriverConfig.painMaxTimeBetweenShocks,
        );
    }
});

test('AM and FM depths are numbers', () => {
    const d = driver();
    for (let i = 0; i < 200; i++) {
        d.toggleFM(d.leftChannel, 10);
        d.toggleAM(d.leftChannel, 10);
        for (const key of ['fmDepth', 'amDepth', 'amDepth2']) assert.equal(typeof d.leftChannel[key], 'number', key);
    }
});
