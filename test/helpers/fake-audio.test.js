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

test('a param refuses a time before its last cancel, as rampGain cancels, and reads on from it', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const gain = ctx.createGain();
    source.connect(gain);
    gain.gain.setValueAtTime(0, 0);
    gain.gain.linearRampToValueAtTime(1, 1);
    near(ctx.signalAt(gain, 0.25), 0.25, 'before the cancel');

    ctx._time = 0.5;
    gain.gain.cancelScheduledValues(0.5);
    gain.gain.setValueAtTime(0.5, 0.5);
    gain.gain.linearRampToValueAtTime(0, 1.5);

    assert.throws(() => ctx.signalAt(gain, 0.25), /Cannot evaluate gain\.gain at 0\.25.*0\.5/);
    assert.equal(ctx.signalAt(gain, 0.5), 0.5);
    near(ctx.signalAt(gain, 1), 0.25, 'after the cancel');
    assert.equal(gain.gain.value, 0.5, '.value still reads');
});

test('a cancel at a past time and a cancel and hold refuse earlier times; an event set in the past plays from now', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const ramp = () => {
        const gain = ctx.createGain();
        source.connect(gain);
        gain.gain.setValueAtTime(0, 0);
        gain.gain.linearRampToValueAtTime(1, 10);
        return gain;
    };
    const [cancelled, held, late] = [ramp(), ramp(), ramp()];
    const flat = ctx.createGain();
    source.connect(flat);
    flat.gain.setValueAtTime(0.4, 0);
    ctx._time = 5;

    // A cancel from 0 at 5 erased what was played from 0 to 5: 5 is the first known time
    cancelled.gain.cancelScheduledValues(0);
    assert.throws(() => ctx.signalAt(cancelled, 3), /Cannot evaluate gain\.gain at 3/);
    assert.equal(ctx.signalAt(cancelled, 5), 0);

    // A cancel and hold at a future 7 drops the ramp's course from 0 to 7
    held.gain.cancelAndHoldAtTime(7);
    assert.throws(() => ctx.signalAt(held, 3), /Cannot evaluate gain\.gain at 3/);
    assert.throws(() => ctx.signalAt(held, 6), /Cannot evaluate gain\.gain at 6/);
    near(ctx.signalAt(held, 7), 0.7, 'held at 7');
    near(ctx.signalAt(held, 9), 0.7, 'still held');

    // An event set in the past plays from now, as in a browser. Filed ahead of the ramp's end it
    // moves the ramp's start, and the ramp as played is lost.
    late.gain.setValueAtTime(0.2, 1);
    assert.throws(() => ctx.signalAt(late, 3), /Cannot evaluate gain\.gain at 3/);
    assert.equal(ctx.signalAt(late, 5), 0.2);
    near(ctx.signalAt(late, 7.5), 0.6, 'ramping on from 0.2 at 5');

    // Filed after everything else it leaves the past alone
    flat.gain.setValueAtTime(0.9, 1);
    assert.equal(ctx.signalAt(flat, 3), 0.4);
    assert.equal(ctx.signalAt(flat, 5), 0.9);
});

test('a start or stop timed in the past counts from the call, and the recorded times are kept', () => {
    const ctx = new FakeAudioContext();
    const events = [];
    ctx.onEvent((event) => {
        if (event.type === 'start' || event.type === 'stop') events.push([event.type, event.at]);
    });
    ctx._time = 5;
    const early = ctx.createOscillator();
    ctx.sourceValues.set(early, 1);
    early.start(0);
    assert.equal(early.started, 0);
    assert.equal(ctx.signalAt(early, 3), 0);
    assert.equal(ctx.signalAt(early, 5), 1);

    const late = ctx.createOscillator();
    ctx.sourceValues.set(late, 1);
    late.start(5);
    ctx._time = 6;
    late.stop(0);
    assert.equal(late.stopped, 0);
    assert.equal(ctx.signalAt(late, 5.5), 1);
    assert.equal(ctx.signalAt(late, 6), 0);

    // A source that has stopped stays stopped: a second stop() cannot bring back its past
    const ended = ctx.createOscillator();
    ctx.sourceValues.set(ended, 1);
    ended.start(6);
    ended.stop(7);
    ctx._time = 8;
    ended.stop(9);
    assert.equal(ctx.signalAt(ended, 6.5), 1);
    assert.equal(ctx.signalAt(ended, 7.5), 0);
    assert.equal(ctx.signalAt(ended, 8.5), 0);

    assert.deepEqual(events, [['start', 0], ['start', 5], ['stop', 0], ['start', 6], ['stop', 7], ['stop', 9]]);
});

test('a connection counts from when it was made until it was undone', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const gain = ctx.createGain();
    ctx._time = 1;
    source.connect(gain);
    ctx._time = 2;
    source.disconnect(gain);
    ctx._time = 3;
    source.connect(gain);
    ctx._time = 4;
    source.disconnect();

    assert.equal(ctx.signalAt(gain, 0.5), 0);
    assert.equal(ctx.signalAt(gain, 1), 1);
    assert.equal(ctx.signalAt(gain, 2), 0);
    assert.equal(ctx.signalAt(gain, 3.5), 1);
    assert.equal(ctx.signalAt(gain, 4), 0);
});

test('a panner with anything connected to its pan throws', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const panner = ctx.createStereoPanner();
    source.connect(panner);
    const mod = ctx.createOscillator();
    mod.start(0);
    ctx.sourceValues.set(mod, 0);
    mod.connect(panner.pan);

    assert.throws(() => ctx.signalAt(panner, 0), { message: 'Unmodelled input to stereoPanner.pan' });
    mod.disconnect(panner.pan);
    near(ctx.signalAt(panner, 0), Math.SQRT1_2, 'with the input gone');
});

test('a pan other than -1, 0 or 1 throws', () => {
    const ctx = new FakeAudioContext();
    const source = ctx.createOscillator();
    source.start(0);
    ctx.sourceValues.set(source, 1);
    const panner = ctx.createStereoPanner();
    source.connect(panner);
    panner.pan.setValueAtTime(0.5, 0);
    assert.throws(() => ctx.signalAt(panner, 0), { message: 'Unmodelled pan 0.5' });

    panner.pan.setValueAtTime(-1, 1);
    panner.pan.linearRampToValueAtTime(1, 2);
    assert.equal(ctx.signalAt(panner, 1), 1);
    near(ctx.signalAt(panner, 1.5), Math.SQRT1_2, 'centred on the way');
    assert.throws(() => ctx.signalAt(panner, 1.25), { message: 'Unmodelled pan -0.5' });
    assert.equal(ctx.signalAt(panner, 2), 1);

    panner.pan.setValueAtTime(2, 3);
    assert.throws(() => ctx.signalAt(panner, 3), { message: 'Unmodelled pan 2' });
});

test('on a page: an oscillator sounding into the channel without a value throws', async () => {
    const page = await loadPlayer({ mode: 'play', sessId: 'stray' });
    const { socket, clock, $ } = page;
    $('#initialize-audio a').trigger('click');
    clock.advance(0);
    socket.receive('left', channel({ volume: 50, amType: 'sine', amDepth: 40, amFreq: 2 }));
    clock.advance(1000);
    const audio = page.module('/js/player/audio.js');
    const ctx = audio.leftOsc.envelope.context;

    const stray = ctx.createOscillator();
    ctx.sourceValues.set(stray, 0.3);
    stray.connect(audio.leftOsc.output.gain);
    stray.start(ctx.currentTime);
    assert.throws(() => channelLevelFromGraph(page, 'left', { w1: 1 }), /oscillator .*no value/);

    stray.stop(ctx.currentTime);
    near(channelLevelFromGraph(page, 'left', { w1: 1 }), 0.5 + Math.SQRT1_2 * 0.4, 'once it has stopped');

    assert.deepEqual(page.errors, []);
    page.close();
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
