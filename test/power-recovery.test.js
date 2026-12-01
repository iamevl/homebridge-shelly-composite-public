'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateGroups } = require('../src/config-validator');
const example = require('../examples/kitchen-plinth-heater-sequenced.json');
const groups = () => structuredClone(example.groups);

test('heater example is read-only and recovers OFF', () => {
    const g = groups();
    assert.equal(validateGroups(g), true);
    for (const d of g[0].devices) {
        assert.equal(d.powerRecovery, 'off');
        assert.equal(d.allowWrites, false);
    }
    assert.equal(g[0].sequence.allowShutdown, false);
});
for (const preference of ['off', 'on', 'restore']) {
    test('supply accepts recovery ' + preference, () => {
        const g = groups();
        g[0].devices[0].powerRecovery = preference;
        assert.equal(validateGroups(g), true);
    });
}
for (const preference of ['on', 'restore', 'invalid', null]) {
    test('trigger rejects recovery ' + preference, () => {
        const g = groups();
        g[0].devices[1].powerRecovery = preference;
        assert.throws(() => validateGroups(g));
    });
}
test('omitted recovery preference remains compatible', () => {
    const g = groups();
    for (const d of g[0].devices) delete d.powerRecovery;
    assert.equal(validateGroups(g), true);
});
