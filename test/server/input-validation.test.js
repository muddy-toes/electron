'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateAutomatedDriverInput } = require('../../server/input-validation.js');

const form = {
    'min-frequency': '400',
    'max-frequency': '900',
    'start-frequency': '500',
    'start-volume': '50',
    'fm-preset': '0',
    'am-preset': '0',
    'am2-preset': '0',
    'bottle-prompting': '0',
    'session-duration': '30',
    'pain-probability': '0',
    'pain-intensity': '4',
};

// What the middleware does with body: 'next', or the status it answers with
function validate(body) {
    let outcome = 'next';
    const res = {
        status: (code) => ({
            send: () => {
                outcome = code;
            },
        }),
    };
    validateAutomatedDriverInput({ body }, res, () => {});
    return outcome;
}

test('an automated driver form is let through when every field makes sense', () => {
    assert.equal(validate(form), 'next');
});

test('an automated driver form with a field sent twice is refused, not thrown on', () => {
    assert.equal(validate({ ...form, 'bottle-prompting': ['0', '1'] }), 400);
    assert.equal(validate({ ...form, 'min-frequency': ['400', '500'] }), 400);
});
