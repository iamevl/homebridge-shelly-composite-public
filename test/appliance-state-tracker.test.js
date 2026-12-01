'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ApplianceStateTracker
} = require('../src/appliance-state-tracker');

function sample(timestamp, options = {}) {
    const {
        powerW = 1754.9,
        supplyOn = true,
        triggerOn = false,
        powerAvailable = true,
        triggerAvailable = true,
        powerTimestamp = timestamp,
        triggerTimestamp = timestamp,
        pulseLockout = false
    } = options;

    return {
        power: {
            available: powerAvailable,
            lastSuccess: powerTimestamp,
            status: {
                output: supplyOn,
                apower: powerW
            }
        },
        trigger: {
            available: triggerAvailable,
            lastSuccess: triggerTimestamp,
            status: {
                output: triggerOn
            }
        },
        pulseLockout
    };
}

function confirmedTracker() {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    const result = tracker.observe(
        sample(105000),
        105000
    );

    assert.equal(result.confirmedState, 'ACTIVE');

    return tracker;
}

test('Default tracker configuration', () => {
    const tracker = new ApplianceStateTracker();

    assert.deepEqual(tracker.options, {
        idlePowerThresholdW: 10,
        activePowerThresholdW: 100,
        confirmationSamples: 2,
        maxSampleAgeMs: 15000,
        maxSampleSkewMs: 5000
    });
});

test('Tracker configuration is immutable', () => {
    const tracker = new ApplianceStateTracker();

    assert.equal(
        Object.isFrozen(tracker.options),
        true
    );
});

for (const [state, options] of [
    ['OFF', { supplyOn: false, powerW: 0 }],
    ['IDLE', { powerW: 0 }],
    ['ACTIVE', { powerW: 1754.9 }]
]) {
    test(`${state} requires two distinct samples`, () => {
        const tracker = new ApplianceStateTracker();

        const first = tracker.observe(
            sample(100000, options),
            100000
        );

        assert.equal(first.state, state);
        assert.equal(first.confirmed, false);
        assert.equal(first.consecutiveSamples, 1);

        const second = tracker.observe(
            sample(105000, options),
            105000
        );

        assert.equal(second.state, state);
        assert.equal(second.confirmed, true);
        assert.equal(second.confirmedState, state);
        assert.equal(second.consecutiveSamples, 2);
    });
}

test('Duplicate observation cannot confirm state', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    for (let i = 1; i <= 10; i++) {
        const result = tracker.observe(
            sample(100000),
            100000 + i
        );

        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 1);
    }
});

test('Updating only power cannot confirm state', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    const result = tracker.observe(
        sample(105000, {
            triggerTimestamp: 100000
        }),
        105000
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Updating only trigger cannot confirm state', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    const result = tracker.observe(
        sample(105000, {
            powerTimestamp: 100000
        }),
        105000
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Asynchronous updates confirm once both advance', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    tracker.observe(
        sample(105000, {
            triggerTimestamp: 100000
        }),
        105000
    );

    const result = tracker.observe(
        sample(105000),
        105001
    );

    assert.equal(result.confirmedState, 'ACTIVE');
    assert.equal(result.consecutiveSamples, 2);
});

test('Confirmation counter does not grow indefinitely', () => {
    const tracker = confirmedTracker();

    for (let i = 1; i <= 20; i++) {
        const timestamp = 105000 + i * 5000;

        const result = tracker.observe(
            sample(timestamp),
            timestamp
        );

        assert.equal(result.confirmedState, 'ACTIVE');
        assert.equal(result.consecutiveSamples, 2);
    }
});

test('Fresh duplicate preserves existing confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000),
        105001
    );

    assert.equal(result.confirmedState, 'ACTIVE');
    assert.equal(result.consecutiveSamples, 2);
});

test('Custom three-sample confirmation', () => {
    const tracker = new ApplianceStateTracker({
        confirmationSamples: 3
    });

    for (let i = 1; i <= 3; i++) {
        const timestamp = 100000 + i * 5000;

        const result = tracker.observe(
            sample(timestamp),
            timestamp
        );

        assert.equal(result.consecutiveSamples, i);
        assert.equal(result.confirmed, i === 3);
    }
});

test('Explicit single-sample configuration', () => {
    const tracker = new ApplianceStateTracker({
        confirmationSamples: 1
    });

    const result = tracker.observe(
        sample(100000),
        100000
    );

    assert.equal(result.confirmedState, 'ACTIVE');
});

test('Maximum sample age boundary is inclusive', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(100000),
        115000
    );

    assert.equal(result.state, 'ACTIVE');
    assert.equal(result.consecutiveSamples, 1);
});

test('Sample one millisecond beyond age limit is rejected', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(100000),
        115001
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Confirmed state invalidated when samples expire', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000),
        120001
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmedState, null);
    assert.equal(result.consecutiveSamples, 0);
});

test('Stale supply observation is unavailable', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(120000, {
            powerTimestamp: 100000
        }),
        120000
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.supplyOn, null);
    assert.equal(result.powerW, null);
});

test('Stale trigger observation is unavailable', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(120000, {
            triggerTimestamp: 100000
        }),
        120000
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.triggerOn, null);
});

test('Maximum timestamp skew boundary is inclusive', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(105000, {
            triggerTimestamp: 100000
        }),
        105000
    );

    assert.equal(result.state, 'ACTIVE');
    assert.equal(result.consecutiveSamples, 1);
});

test('Timestamp skew beyond limit invalidates confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(115001, {
            triggerTimestamp: 110000
        }),
        115001
    );

    assert.equal(result.state, 'UNCERTAIN');
    assert.equal(result.reason, 'SAMPLE_TIMESTAMP_SKEW');
    assert.equal(result.confirmed, false);
});

test('Future supply timestamp rejected', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(100000, {
            powerTimestamp: 100001
        }),
        100000
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Future trigger timestamp rejected', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.observe(
        sample(100000, {
            triggerTimestamp: 100001
        }),
        100000
    );

    assert.equal(result.state, 'UNAVAILABLE');
});

for (const [name, timestamp] of [
    ['null', null],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['negative', -1],
    ['fractional', 99999.5],
    ['string', '100000'],
    ['boolean', true],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1]
]) {
    test(`Reject malformed supply timestamp: ${name}`, () => {
        const tracker = new ApplianceStateTracker();

        const result = tracker.observe(
            sample(100000, {
                powerTimestamp: timestamp
            }),
            100000
        );

        assert.equal(result.state, 'UNAVAILABLE');
        assert.equal(result.confirmed, false);
    });
}

test('Missing timestamp is unavailable', () => {
    const tracker = new ApplianceStateTracker();

    const input = sample(100000);

    delete input.trigger.lastSuccess;

    const result = tracker.observe(input, 100000);

    assert.equal(result.state, 'UNAVAILABLE');
});

for (const [name, options, state] of [
    ['pulse lockout', { pulseLockout: true }, 'FAULT'],
    ['closed trigger', { triggerOn: true }, 'FAULT'],
    ['offline supply', { powerAvailable: false }, 'UNAVAILABLE'],
    ['offline trigger', { triggerAvailable: false }, 'UNAVAILABLE'],
    ['invalid wattage', { powerW: null }, 'UNAVAILABLE'],
    ['intermediate wattage', { powerW: 50 }, 'UNCERTAIN'],
    [
        'contradictory supply',
        { supplyOn: false, powerW: 1754.9 },
        'UNCERTAIN'
    ]
]) {
    test(`${name} immediately invalidates confirmation`, () => {
        const tracker = confirmedTracker();

        const result = tracker.observe(
            sample(110000, options),
            110000
        );

        assert.equal(result.state, state);
        assert.equal(result.confirmed, false);
        assert.equal(result.confirmedState, null);
        assert.equal(result.candidateState, null);
        assert.equal(result.consecutiveSamples, 0);
    });
}

test('Known lockout remains visible with stale telemetry', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, {
            pulseLockout: true
        }),
        130000
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.reason, 'PULSE_LOCKOUT');
    assert.equal(result.available, false);
    assert.equal(result.confirmed, false);
});

test('Fresh recovery requires new consecutive samples', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            powerAvailable: false
        }),
        110000
    );

    const first = tracker.observe(
        sample(115000),
        115000
    );

    assert.equal(first.confirmed, false);
    assert.equal(first.consecutiveSamples, 1);

    const second = tracker.observe(
        sample(120000),
        120000
    );

    assert.equal(second.confirmedState, 'ACTIVE');
});

test('Out-of-order power sample invalidates confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(110000, {
            powerTimestamp: 104999,
            triggerTimestamp: 105000
        }),
        110000
    );

    assert.equal(result.state, 'UNCERTAIN');
    assert.equal(result.reason, 'OUT_OF_ORDER_SAMPLE');
    assert.equal(result.confirmed, false);
});

test('Out-of-order trigger sample invalidates confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(110000, {
            powerTimestamp: 105000,
            triggerTimestamp: 104999
        }),
        110000
    );

    assert.equal(result.reason, 'OUT_OF_ORDER_SAMPLE');
    assert.equal(result.confirmed, false);
});

test('Excessive gap starts a new confirmation sequence', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(125001),
        125001
    );

    assert.equal(result.state, 'ACTIVE');
    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Clock regression invalidates confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(104000),
        104000
    );

    assert.equal(
        result.confirmationReason,
        'CLOCK_REGRESSION'
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.confirmedState, null);
});

test('Clock regression preserves known lockout fault', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(104000, {
            pulseLockout: true
        }),
        104000
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.reason, 'PULSE_LOCKOUT');
    assert.equal(result.confirmed, false);
});

test('Reset clears confirmation history', () => {
    const tracker = confirmedTracker();

    tracker.reset();

    const result = tracker.observe(
        sample(110000),
        110000
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Thermostat inactivity withdraws active confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(110000, { powerW: 0 }),
        110000
    );

    assert.equal(result.state, 'IDLE');
    assert.equal(result.supplyOn, true);
    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Thermostat cycling requires independent reconfirmation', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, { powerW: 0 }),
        110000
    );

    const idle = tracker.observe(
        sample(115000, { powerW: 0 }),
        115000
    );

    assert.equal(idle.confirmedState, 'IDLE');

    const firstActive = tracker.observe(
        sample(120000),
        120000
    );

    assert.equal(firstActive.confirmed, false);

    const secondActive = tracker.observe(
        sample(125000),
        125000
    );

    assert.equal(secondActive.confirmedState, 'ACTIVE');
    assert.equal(secondActive.supplyOn, true);
});

test('Custom consumption thresholds are respected', () => {
    const tracker = new ApplianceStateTracker({
        idlePowerThresholdW: 5,
        activePowerThresholdW: 200
    });

    const result = tracker.observe(
        sample(100000, { powerW: 100 }),
        100000
    );

    assert.equal(result.state, 'UNCERTAIN');
    assert.equal(result.confirmed, false);
});

test('Independent tracker instances do not share history', () => {
    const first = confirmedTracker();
    const second = new ApplianceStateTracker();

    assert.equal(first.confirmedState, 'ACTIVE');

    const result = second.observe(
        sample(110000),
        110000
    );

    assert.equal(result.confirmed, false);
});

test('Tracker does not modify input observations', () => {
    const tracker = new ApplianceStateTracker();

    const input = sample(100000);
    const original = structuredClone(input);

    Object.freeze(input.power.status);
    Object.freeze(input.trigger.status);
    Object.freeze(input.power);
    Object.freeze(input.trigger);
    Object.freeze(input);

    tracker.observe(input, 100000);

    assert.deepEqual(input, original);
});

test('Returned result cannot modify retained result', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(110000),
        110000
    );

    result.confirmedState = 'OFF';
    result.consecutiveSamples = 999;

    assert.equal(
        tracker.lastResult.confirmedState,
        'ACTIVE'
    );

    assert.equal(
        tracker.lastResult.consecutiveSamples,
        2
    );
});

for (const [name, options] of [
    ['zero samples', { confirmationSamples: 0 }],
    ['negative samples', { confirmationSamples: -1 }],
    ['fractional samples', { confirmationSamples: 1.5 }],
    ['string samples', { confirmationSamples: '2' }],
    ['infinite samples', { confirmationSamples: Infinity }],
    ['zero age', { maxSampleAgeMs: 0 }],
    ['negative age', { maxSampleAgeMs: -1 }],
    ['fractional age', { maxSampleAgeMs: 15000.5 }],
    ['string age', { maxSampleAgeMs: '15000' }],
    ['negative skew', { maxSampleSkewMs: -1 }],
    ['fractional skew', { maxSampleSkewMs: 1.5 }],
    ['string skew', { maxSampleSkewMs: '5000' }],
    ['skew exceeds age', { maxSampleSkewMs: 16000 }],
    ['invalid idle threshold', { idlePowerThresholdW: -1 }],
    ['invalid active threshold', { activePowerThresholdW: 5 }]
]) {
    test(`Reject invalid configuration: ${name}`, () => {
        assert.throws(
            () => new ApplianceStateTracker(options),
            /Invalid/
        );
    });
}

for (const [name, now] of [
    ['negative', -1],
    ['fractional', 100000.5],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['string', '100000'],
    ['null', null]
]) {
    test(`Reject invalid observation time: ${name}`, () => {
        const tracker = new ApplianceStateTracker();

        assert.throws(
            () => tracker.observe(sample(100000), now),
            /Invalid observation time/
        );
    });
}

// BEGIN TIMESTAMP RECOVERY REGRESSION TESTS

function assertFreshRecovery(tracker) {
    const first = tracker.observe(
        sample(115000),
        115000
    );

    assert.equal(first.confirmed, false);
    assert.equal(first.consecutiveSamples, 1);

    const second = tracker.observe(
        sample(120000),
        120000
    );

    assert.equal(second.confirmedState, 'ACTIVE');
    assert.equal(second.consecutiveSamples, 2);
}

test('Historical communications recovery cannot contribute to confirmation', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            powerAvailable: false,
            powerTimestamp: 105000
        }),
        110000
    );

    const historical = tracker.observe(
        sample(107000),
        110001
    );

    assert.equal(historical.confirmed, false);
    assert.equal(historical.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Rejected intermediate observation prevents historical replay', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, { powerW: 50 }),
        110000
    );

    const historical = tracker.observe(
        sample(108000),
        110001
    );

    assert.equal(historical.confirmed, false);
    assert.equal(historical.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Partial power update establishes timestamp high-water mark', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            triggerTimestamp: 105000
        }),
        110000
    );

    const regressed = tracker.observe(
        sample(108000),
        110001
    );

    assert.equal(
        regressed.reason,
        'OUT_OF_ORDER_SAMPLE'
    );

    assert.equal(regressed.confirmed, false);
    assert.equal(regressed.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Partial trigger update establishes timestamp high-water mark', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            powerTimestamp: 105000
        }),
        110000
    );

    const regressed = tracker.observe(
        sample(108000),
        110001
    );

    assert.equal(
        regressed.reason,
        'OUT_OF_ORDER_SAMPLE'
    );

    assert.equal(regressed.confirmed, false);
    assert.equal(regressed.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Clock regression preserves historical recovery boundary', () => {
    const tracker = confirmedTracker();

    const regression = tracker.observe(
        sample(104000),
        104000
    );

    assert.equal(
        regression.confirmationReason,
        'CLOCK_REGRESSION'
    );

    for (const timestamp of [
        104001,
        104500,
        105000
    ]) {
        const result = tracker.observe(
            sample(timestamp),
            timestamp
        );

        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 0);
    }

    assertFreshRecovery(tracker);
});

test('Historical observations cannot establish lockout recovery', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            pulseLockout: true
        }),
        110000
    );

    const historical = tracker.observe(
        sample(108000),
        110001
    );

    assert.equal(historical.confirmed, false);
    assert.equal(historical.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Recovery boundary rejects equal timestamps', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            pulseLockout: true
        }),
        110000
    );

    const result = tracker.observe(
        sample(110000),
        110001
    );

    assert.equal(
        result.reason,
        'RECOVERY_SAMPLE_REQUIRED'
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Recovery requires both devices to advance beyond boundary', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            powerAvailable: false
        }),
        110000
    );

    const partial = tracker.observe(
        sample(112000, {
            triggerTimestamp: 110000
        }),
        112000
    );

    assert.equal(partial.confirmed, false);
    assert.equal(partial.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Recovery rejects fresh trigger with historical power', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            triggerAvailable: false
        }),
        110000
    );

    const partial = tracker.observe(
        sample(112000, {
            powerTimestamp: 110000
        }),
        112000
    );

    assert.equal(partial.confirmed, false);
    assert.equal(partial.consecutiveSamples, 0);

    assertFreshRecovery(tracker);
});

test('Repeated failure advances recovery boundary', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            powerAvailable: false
        }),
        110000
    );

    tracker.observe(
        sample(115000, {
            triggerAvailable: false
        }),
        115000
    );

    const historical = tracker.observe(
        sample(114000),
        115001
    );

    assert.equal(historical.confirmed, false);
    assert.equal(historical.consecutiveSamples, 0);

    const first = tracker.observe(
        sample(120000),
        120000
    );

    assert.equal(first.confirmed, false);
    assert.equal(first.consecutiveSamples, 1);

    const second = tracker.observe(
        sample(125000),
        125000
    );

    assert.equal(second.confirmedState, 'ACTIVE');
});

test('Persistent lockout prevents confirmation despite fresh telemetry', () => {
    const tracker = confirmedTracker();

    for (const timestamp of [
        110000,
        115000,
        120000,
        125000
    ]) {
        const result = tracker.observe(
            sample(timestamp, {
                pulseLockout: true
            }),
            timestamp
        );

        assert.equal(result.state, 'FAULT');
        assert.equal(result.reason, 'PULSE_LOCKOUT');
        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 0);
    }
});

test('Repeated historical observations cannot accumulate confirmation', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            pulseLockout: true
        }),
        110000
    );

    for (let i = 1; i <= 10; i++) {
        const result = tracker.observe(
            sample(110000),
            110000 + i
        );

        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 0);
    }

    assertFreshRecovery(tracker);
});

// END TIMESTAMP RECOVERY REGRESSION TESTS

// BEGIN SNAPSHOT AND CONFLICT REGRESSION TESTS

test('Initial snapshot is unavailable', () => {
    const tracker = new ApplianceStateTracker();

    const result = tracker.snapshot(100000);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Repeated snapshots cannot accumulate confirmation', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    for (let i = 1; i <= 10; i++) {
        const result = tracker.snapshot(100000 + i);

        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 1);
    }
});

test('Snapshot preserves confirmation at exact age boundary', () => {
    const tracker = confirmedTracker();

    const result = tracker.snapshot(120000);

    assert.equal(result.confirmedState, 'ACTIVE');
});

test('Snapshot withdraws expired confirmation without polling', () => {
    const tracker = confirmedTracker();

    const result = tracker.snapshot(120001);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
    assert.equal(result.confirmedState, null);
    assert.equal(result.consecutiveSamples, 0);
});

test('Snapshot expiry requires fresh consecutive recovery', () => {
    const tracker = confirmedTracker();

    tracker.snapshot(120001);

    const first = tracker.observe(
        sample(125000),
        125000
    );

    assert.equal(first.confirmed, false);
    assert.equal(first.consecutiveSamples, 1);

    const second = tracker.observe(
        sample(130000),
        130000
    );

    assert.equal(second.confirmedState, 'ACTIVE');
});

test('Snapshot preserves known lockout after telemetry expires', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            pulseLockout: true
        }),
        110000
    );

    const result = tracker.snapshot(130000);

    assert.equal(result.state, 'FAULT');
    assert.equal(result.reason, 'PULSE_LOCKOUT');
    assert.equal(result.confirmed, false);
});

test('Caller mutation cannot change retained valid observation', () => {
    const tracker = confirmedTracker();

    const input = sample(110000);

    tracker.observe(input, 110000);

    input.power.status.apower = 0;
    input.trigger.status.output = true;
    input.pulseLockout = true;

    const result = tracker.snapshot(110001);

    assert.equal(result.confirmedState, 'ACTIVE');
    assert.equal(result.powerW, 1754.9);
    assert.equal(result.triggerOn, false);
    assert.equal(result.pulseLockout, false);
});

test('Snapshot detects backwards clock adjustment', () => {
    const tracker = confirmedTracker();

    const result = tracker.snapshot(104000);

    assert.equal(
        result.confirmationReason,
        'CLOCK_REGRESSION'
    );

    assert.equal(result.confirmed, false);
});

test('Reset clears retained snapshot observation', () => {
    const tracker = confirmedTracker();

    tracker.reset();

    const result = tracker.snapshot(110000);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Identical duplicate remains valid after conflict hardening', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000),
        105001
    );

    assert.equal(result.confirmedState, 'ACTIVE');
});

test('Conflicting wattage invalidates confirmation', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, { powerW: 0 }),
        105001
    );

    assert.equal(result.state, 'UNCERTAIN');
    assert.equal(result.reason, 'CONFLICTING_SAMPLE');
    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 0);
});

test('Conflict detected within same activity range', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, { powerW: 1746.4 }),
        105001
    );

    assert.equal(result.reason, 'CONFLICTING_SAMPLE');
    assert.equal(result.confirmed, false);
});

test('Original observation cannot restore confirmation after conflict', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(105000, { powerW: 0 }),
        105001
    );

    const replay = tracker.observe(
        sample(105000),
        105002
    );

    assert.equal(replay.confirmed, false);
    assert.equal(replay.consecutiveSamples, 0);
});

test('Conflict recovery requires two new samples', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(105000, { powerW: 0 }),
        105001
    );

    const first = tracker.observe(
        sample(110000),
        110000
    );

    assert.equal(first.confirmed, false);
    assert.equal(first.consecutiveSamples, 1);

    const second = tracker.observe(
        sample(115000),
        115000
    );

    assert.equal(second.confirmedState, 'ACTIVE');
});

test('Trigger fault retains precedence over conflict', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, { triggerOn: true }),
        105001
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.reason, 'TRIGGER_NOT_RELEASED');
    assert.equal(result.confirmed, false);
});

test('Pulse lockout retains precedence over conflict', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, {
            powerW: 0,
            pulseLockout: true
        }),
        105001
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.reason, 'PULSE_LOCKOUT');
    assert.equal(result.confirmed, false);
});

test('Partial update conflict is detected', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            triggerTimestamp: 105000
        }),
        110000
    );

    const result = tracker.observe(
        sample(110000, { powerW: 1746.4 }),
        110001
    );

    assert.equal(result.reason, 'CONFLICTING_SAMPLE');
    assert.equal(result.confirmed, false);
});

test('Availability change is independent of sample conflict', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, {
            powerAvailable: false
        }),
        105001
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Legitimate new consumption reading remains accepted', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(110000, { powerW: 1746.4 }),
        110000
    );

    assert.equal(result.confirmedState, 'ACTIVE');
});

test('Snapshot expires when oldest device observation expires', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(110000, {
            triggerTimestamp: 105000
        }),
        110000
    );

    const result = tracker.snapshot(120001);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.confirmed, false);
});

test('Snapshots cannot complete asynchronous sample confirmation', () => {
    const tracker = new ApplianceStateTracker();

    tracker.observe(sample(100000), 100000);

    tracker.observe(
        sample(105000, {
            triggerTimestamp: 100000
        }),
        105000
    );

    const result = tracker.snapshot(105001);

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 1);
});

test('Repeated conflicting observations cannot accumulate confirmation', () => {
    const tracker = confirmedTracker();

    for (let i = 1; i <= 10; i++) {
        const result = tracker.observe(
            sample(105000, {
                powerW: i % 2 === 0 ? 1754.9 : 0
            }),
            105000 + i
        );

        assert.equal(result.confirmed, false);
        assert.equal(result.consecutiveSamples, 0);
    }
});

test('Snapshot cannot restore confirmation following conflict', () => {
    const tracker = confirmedTracker();

    tracker.observe(
        sample(105000, { powerW: 0 }),
        105001
    );

    const result = tracker.snapshot(105002);

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 0);
});

test('Conflicting supply output cannot confirm appliance state', () => {
    const tracker = confirmedTracker();

    const result = tracker.observe(
        sample(105000, {
            supplyOn: false,
            powerW: 0
        }),
        105001
    );

    assert.equal(result.confirmed, false);
    assert.equal(result.consecutiveSamples, 0);
});

for (const [name, now] of [
    ['negative', -1],
    ['fractional', 100000.5],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['string', '100000'],
    ['null', null]
]) {
    test(`Reject invalid snapshot time: ${name}`, () => {
        const tracker = confirmedTracker();

        assert.throws(
            () => tracker.snapshot(now),
            /Invalid observation time/
        );
    });
}

// END SNAPSHOT AND CONFLICT REGRESSION TESTS
