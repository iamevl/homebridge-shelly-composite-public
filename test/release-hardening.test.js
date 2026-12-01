'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { OperationJournal } = require('../src/operation-journal');
const { ApplianceStateTracker } = require('../src/appliance-state-tracker');

test('recreated journal cannot clear interrupted operation', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-journal-'));
    try {
        const options = { directory, identity: 'test-appliance' };
        const first = new OperationJournal(options);
        first.begin('START');
        const second = new OperationJournal(options);
        assert.equal(second.isBlocked(), true);
        assert.throws(() => second.complete());
        assert.throws(() => second.begin('STOP'));
        assert.equal(second.isBlocked(), true);
        first.complete();
        assert.equal(second.isBlocked(), false);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

function sample(p, t) {
    return {
        power: { available: true, lastSuccess: p, status: { output: false, apower: 0 } },
        trigger: { available: true, lastSuccess: t, status: { output: false } },
        pulseLockout: false
    };
}

test('snapshots cannot confirm a rejected future observation', () => {
    const tracker = new ApplianceStateTracker({ confirmationSamples: 1 });
    assert.equal(tracker.observe(sample(200, 200), 100).confirmed, false);
    assert.equal(tracker.snapshot(200).confirmed, false);
    assert.equal(tracker.observe(sample(201, 201), 201).confirmed, true);
});

test('partial updates cannot preserve expired confirmation', () => {
    const tracker = new ApplianceStateTracker({
        confirmationSamples: 1, maxSampleAgeMs: 100, maxSampleSkewMs: 50
    });
    assert.equal(tracker.observe(sample(100, 150), 150).confirmed, true);
    assert.equal(tracker.observe(sample(180, 150), 180).confirmed, true);
    assert.equal(tracker.observe(sample(190, 150), 201).confirmed, false);
});

test('repeated snapshots never increase confirmation count', () => {
    const tracker = new ApplianceStateTracker({ confirmationSamples: 2 });
    tracker.observe(sample(100, 100), 100);
    assert.equal(tracker.snapshot(101).consecutiveSamples, 1);
    assert.equal(tracker.snapshot(102).confirmed, false);
    assert.equal(tracker.observe(sample(103, 103), 103).confirmed, true);
});
