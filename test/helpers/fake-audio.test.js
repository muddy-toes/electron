'use strict';

// The fake Web Audio graph: connections, scheduled sources and the evaluator that reads
// a node's signal at a time, both on its own and on the player page.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FakeAudioContext } = require('./fake-audio.js');
const { loadPlayer } = require('./player-harness.js');
const { channelLevelFromGraph } = require('./graph-level.js');

function near(actual, expected, message) {
    assert.ok(
        Math.abs(actual - expected) < 1e-6,
        `${message || 'value'}: expected ${actual} to be within 1e-6 of ${expected}`,
    );
}

// A channel update as the driver's page sends it, with the fields left out set as a
// page with Pro Mode on sends them
function channel(fields) {
    return {
        active: true,
        volume: 50,
        freq: 500,
        amType: 'none',
        amDepth: 10,
        amFreq: 0,
        amType2: 'none',
        amDepth2: 10,
        amFreq2: 0,
        fmType: 'none',
        fmDepth: 10,
        fmFreq: 0,
        rampRate: 0,
        rampTarget: 50,
        freqRampRate: 0,
        tOn: 0.1,
        tOff: 0,
        tAtt: 0.1,
        ...fields,
    };
}

test('disconnecting a destination that is not connected throws InvalidAccessError', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createGain();
    const dest = ctx.createGain();

    assert.throws(
        () => source.disconnect(dest),
        (error) => error instanceof DOMException && error.name === 'InvalidAccessError',
    );

    source.connect(dest);
    source.disconnect(dest);
    assert.equal(source._outputs.size, 0);
    assert.throws(
        () => source.disconnect(dest),
        (error) => error instanceof DOMException && error.name === 'InvalidAccessError',
    );
});

test('connections are a Set: connecting twice connects once', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createGain();
    const dest = ctx.createGain();

    source.connect(dest);
    source.connect(dest);
    assert.equal(source._outputs.size, 1);
    assert.equal(source._outputs.has(dest), true);

    source.disconnect();
    assert.equal(source._outputs.size, 0);
});

test('the evaluator: a gain of 0.5 halves, a param input adds, a centred panner gives 0.7071', () => {
    const ctx = new FakeAudioContext();
    const carrier = ctx.createOscillator();
    carrier.start(0);
    ctx.sourceValues.set(carrier, 1);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.5, 0);
    carrier.connect(gain);
    assert.equal(ctx.signalAt(gain, 0), 0.5);

    const mod = ctx.createOscillator();
    mod.start(0);
    ctx.sourceValues.set(mod, 0.25);
    mod.connect(gain.gain);
    near(ctx.signalAt(gain, 0), 0.75, 'gain with a param input');

    const panner = ctx.createStereoPanner();
    panner.pan.setValueAtTime(0, 0);
    carrier.connect(panner);
    near(ctx.signalAt(panner, 0), Math.SQRT1_2, 'centred panner');
    panner.pan.setValueAtTime(-1, 1);
    assert.equal(ctx.signalAt(panner, 2), 1);
    panner.pan.setValueAtTime(1, 3);
    assert.equal(ctx.signalAt(panner, 4), 1);
});

test('an analyser reads its input as float and clamped byte samples', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 0.5);
    const analyser = ctx.createAnalyser();
    source.connect(analyser);

    const floats = new Float32Array(4);
    analyser.getFloatTimeDomainData(floats);
    assert.deepEqual([...floats], [0.5, 0.5, 0.5, 0.5]);

    const bytes = new Uint8Array(4);
    analyser.getByteTimeDomainData(bytes);
    assert.deepEqual([...bytes], [192, 192, 192, 192]);

    ctx.sourceValues.set(source, 2);
    analyser.getByteTimeDomainData(bytes);
    assert.deepEqual([...bytes], [255, 255, 255, 255]);
    ctx.sourceValues.set(source, -2);
    analyser.getByteTimeDomainData(bytes);
    assert.deepEqual([...bytes], [0, 0, 0, 0]);
});

test('a gain ramped linearly from 0 to 1 over 1 s reads 0.5 at the midpoint', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const gain = ctx.createGain();
    source.connect(gain);
    gain.gain.setValueAtTime(0, 0);
    gain.gain.linearRampToValueAtTime(1, 1);

    assert.equal(ctx.signalAt(gain, 0), 0);
    near(ctx.signalAt(gain, 0.5), 0.5, 'midpoint');
    assert.equal(ctx.signalAt(gain, 1), 1);
});

test('an unmodelled node kind throws', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const delay = ctx.createDelay();
    const gain = ctx.createGain();
    source.connect(delay);
    delay.connect(gain);

    assert.throws(() => ctx.signalAt(gain, 0), { message: 'Unmodelled node delay' });
    assert.throws(() => ctx.signalAt(delay, 0), { message: 'Unmodelled node delay' });
});

test('a source is silent before its start and from its stop', () => {
    const ctx = new FakeAudioContext();
    const first = ctx.createOscillator();
    const second = ctx.createOscillator();
    ctx.sourceValues.set(first, 1);
    ctx.sourceValues.set(second, 1);
    first.start(0);
    first.stop(1.05);
    second.start(1);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(1, 0);
    first.connect(gain);
    second.connect(gain);

    assert.equal(ctx.signalAt(second, 0.5), 0);
    assert.equal(ctx.signalAt(gain, 0.5), 1);
    assert.equal(ctx.signalAt(gain, 1.02), 2);
    assert.equal(ctx.signalAt(gain, 1.05), 1);
    assert.equal(ctx.signalAt(gain, 1.06), 1);
});

test('on a page: a centred AM reaches the volume gain at 0.71', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'amlevel' });
    const { socket, clock, $ } = page;
    $('#initialize-audio a').trigger('click');
    clock.advance(0);
    socket.receive('left', channel({ volume: 50, amType: 'sine', amDepth: 40, amFreq: 2 }));
    clock.advance(1000);

    near(channelLevelFromGraph(page, 'left', { w1: 1 }), 0.5 + Math.SQRT1_2 * 0.4, 'channel level');

    assert.deepEqual(page.errors, []);
    page.close();
});
