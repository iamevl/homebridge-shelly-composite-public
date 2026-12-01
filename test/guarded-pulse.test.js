'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayCoordinator } = require('../src/relay-coordinator');
const { IdentityGuard } = require('../src/identity-guard');

function deferred() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

function setup(t, options = {}) {
    const operations = [];

    const state = {
        output: options.initialOn === true,
        identity: 'mock-trigger',
        mode: 'normal',
        pulses: 0,
        writes: 0,
        closed: false,
        beforeRead: null,
        beforeIdentity: null,
        afterPulse: null
    };

    let timer = null;

    const rpc = {
        allowWrites: options.allowWrites !== false,

        async getDeviceInfo() {
            operations.push('identity');

            if (state.beforeIdentity) {
                await state.beforeIdentity();
            }

            if (state.mode === 'identity-offline') {
                throw new Error('Identity unavailable');
            }

            return { id: state.identity };
        },

        async getSwitchStatus(id) {
            operations.push('read');

            if (state.beforeRead) {
                await state.beforeRead();
            }

            if (state.mode === 'offline') {
                throw new Error('Device unavailable');
            }

            if (state.mode === 'invalid-status') {
                return { id, output: 'unknown' };
            }

            return { id, output: state.output };
        },

        async setSwitch(on, id) {
            operations.push('write');
            state.writes++;
            state.output = on;

            return { id, output: on };
        },

        async pulseSwitch(durationMs, id) {
            operations.push('pulse');
            state.pulses++;

            const wasOn = state.output;

            state.output = true;

            if (state.mode !== 'stuck') {
                timer = setTimeout(() => {
                    state.output = false;
                }, durationMs);
            }

            if (state.afterPulse) {
                await state.afterPulse();
            }

            if (state.mode === 'uncertain') {
                throw new Error('Pulse response lost');
            }

            if (state.mode === 'malformed') {
                return { acknowledged: false };
            }

            return {
                acknowledged: true,
                wasOn,
                durationMs
            };
        },

        close() {
            operations.push('close');
            state.closed = true;
        }
    };

    if (options.noPulse) {
        delete rpc.pulseSwitch;
    }

    const guard = options.noGuard
        ? null
        : new IdentityGuard({
            rpc,
            expectedDeviceId: 'mock-trigger'
        });

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: guard,
        switchId: options.switchId ?? 0
    });

    t.after(() => {
        clearTimeout(timer);
        coordinator.close();
    });

    return {
        coordinator,
        state,
        operations,
        rpc
    };
}

test('Guarded pulse verifies identity and release', async t => {
    const f = setup(t);

    const result = await f.coordinator.pulseSwitch(100);

    assert.deepEqual(result, {
        acknowledged: true,
        released: true,
        durationMs: 100,
        status: { id: 0, output: false }
    });

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse',
        'identity', 'read'
    ]);

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);
    assert.equal(f.state.output, false);
    assert.equal(f.coordinator.getSnapshot().available, true);
    assert.equal(f.coordinator.getSnapshot().writePending, false);
});

test('Guarded pulse supports configured channel', async t => {
    const f = setup(t, { switchId: 1 });

    const result = await f.coordinator.pulseSwitch(100);

    assert.equal(result.status.id, 1);
    assert.equal(result.released, true);
});

test('Reject incorrect pulse channel', async t => {
    const f = setup(t);

    await assert.rejects(
        f.coordinator.pulseSwitch(100, { id: 1 }),
        /Incorrect relay channel/
    );

    assert.equal(f.operations.length, 0);
});

test('Reject invalid pulse durations', async t => {
    const f = setup(t);

    for (const value of [
        undefined, null, '100', true,
        NaN, Infinity, -1, 0, 99, 100.5, 5001
    ]) {
        await assert.rejects(
            f.coordinator.pulseSwitch(value),
            /Invalid pulse duration/
        );
    }

    assert.equal(f.operations.length, 0);
});

test('Read-only coordinator blocks pulse', async t => {
    const f = setup(t, { allowWrites: false });

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Relay control is disabled/
    );

    assert.equal(f.operations.length, 0);
});

test('Pulse requires hardware identity guard', async t => {
    const f = setup(t, { noGuard: true });

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Hardware identity guard required/
    );

    assert.equal(f.operations.length, 0);
});

test('Reject transport without pulse support', async t => {
    const f = setup(t, { noPulse: true });

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Timed pulse RPC unavailable/
    );

    assert.equal(f.operations.length, 0);
});

test('Reject invalid cancellation signal', async t => {
    const f = setup(t);

    await assert.rejects(
        f.coordinator.pulseSwitch(100, { signal: {} }),
        /Invalid cancellation signal/
    );

    assert.equal(f.operations.length, 0);
});

test('Wrong hardware identity blocks pulse', async t => {
    const f = setup(t);

    f.state.identity = 'replacement-device';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Hardware identity mismatch/
    );

    assert.deepEqual(f.operations, ['identity']);
    assert.equal(f.state.pulses, 0);
});

test('Unavailable identity blocks pulse', async t => {
    const f = setup(t);

    f.state.mode = 'identity-offline';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Identity unavailable/
    );

    assert.equal(f.state.pulses, 0);
});

test('Initially closed trigger blocks pulse', async t => {
    const f = setup(t, { initialOn: true });

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay must be OFF/
    );

    assert.deepEqual(f.operations, ['identity', 'read']);
    assert.equal(f.state.pulses, 0);
    assert.equal(f.state.writes, 0);
});

test('Unavailable trigger status blocks pulse', async t => {
    const f = setup(t);

    f.state.mode = 'offline';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Device unavailable/
    );

    assert.equal(f.state.pulses, 0);
});

test('Malformed trigger status blocks pulse', async t => {
    const f = setup(t);

    f.state.mode = 'invalid-status';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Invalid relay status/
    );

    assert.equal(f.state.pulses, 0);
});

test('Pre-cancelled pulse performs no operations', async t => {
    const f = setup(t);
    const controller = new AbortController();

    controller.abort();

    await assert.rejects(
        f.coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    assert.equal(f.operations.length, 0);
});

test('Cancellation during preflight blocks pulse', async t => {
    const f = setup(t);
    const controller = new AbortController();

    f.state.beforeRead = async () => {
        controller.abort();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    assert.equal(f.state.pulses, 0);
    assert.equal(f.coordinator.getSnapshot().writePending, false);
});

test('Cancellation after dispatch still verifies release', async t => {
    const f = setup(t);
    const controller = new AbortController();

    f.state.afterPulse = async () => {
        controller.abort();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse',
        'identity', 'read'
    ]);

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.output, false);
    assert.equal(f.coordinator.getSnapshot().writePending, false);
});

test('Reject overlapping pulses and persistent writes', async t => {
    const f = setup(t);

    const first = f.coordinator.pulseSwitch(100);

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /already pending/
    );

    await assert.rejects(
        f.coordinator.setSwitch(true),
        /already pending/
    );

    await first;

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);
});

test('Pending persistent write blocks pulse', async t => {
    const f = setup(t);

    const first = f.coordinator.setSwitch(false);

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /already pending/
    );

    await first;

    assert.equal(f.state.pulses, 0);
});

test('Queued reads wait until pulse release verification', async t => {
    const f = setup(t);

    const pulse = f.coordinator.pulseSwitch(100);
    const read = f.coordinator.getSwitchStatus();

    const [, status] = await Promise.all([pulse, read]);

    assert.equal(status.output, false);

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse',
        'identity', 'read',
        'identity', 'read'
    ]);
});

test('Pulse waits for existing read to complete', async t => {
    const f = setup(t);
    const started = deferred();
    const release = deferred();

    f.state.beforeRead = async () => {
        started.resolve();
        await release.promise;
    };

    const read = f.coordinator.getSwitchStatus();

    await started.promise;

    const pulse = f.coordinator.pulseSwitch(100);

    try {
        assert.equal(f.state.pulses, 0);
    } finally {
        f.state.beforeRead = null;
        release.resolve();

        await Promise.all([read, pulse]);
    }

    assert.equal(f.state.pulses, 1);
});

test('Uncertain pulse reconciles without retransmission', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Pulse response lost/
    );

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);
    assert.equal(f.state.output, false);
    assert.equal(
        f.coordinator.getSnapshot().lastStatus.output,
        false
    );
});

test('Malformed acknowledgement requires release verification', async t => {
    const f = setup(t);

    f.state.mode = 'malformed';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Invalid pulse acknowledgement/
    );

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.output, false);

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse',
        'identity', 'read'
    ]);
});

test('Stuck trigger reports unconfirmed release', async t => {
    const f = setup(t);

    f.state.mode = 'stuck';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay release not confirmed/
    );

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);
    assert.equal(f.state.output, true);
    assert.equal(f.coordinator.getSnapshot().available, false);
});

test('Hardware replacement blocks release status read', async t => {
    const f = setup(t);

    f.state.afterPulse = async () => {
        f.state.identity = 'replacement-device';
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Hardware identity mismatch/
    );

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse', 'identity'
    ]);

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);
});

test('Unavailable release status rejects pulse result', async t => {
    const f = setup(t);

    f.state.afterPulse = async () => {
        f.state.mode = 'offline';
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Device unavailable/
    );

    assert.equal(f.state.pulses, 1);
    assert.equal(f.coordinator.getSnapshot().available, false);
});

test('Closed coordinator blocks pulse', async t => {
    const f = setup(t);

    f.coordinator.close();

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Relay coordinator is closed/
    );

    assert.equal(f.state.pulses, 0);
    assert.deepEqual(f.operations, ['close']);
});

test('Closure during identity verification prevents pulse', async t => {
    const f = setup(t);

    f.state.beforeIdentity = async () => {
        f.coordinator.close();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Relay coordinator is closed/
    );

    assert.equal(f.state.pulses, 0);
});

test('Closure after dispatch prevents further RPC requests', async t => {
    const f = setup(t);

    f.state.afterPulse = async () => {
        f.coordinator.close();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Relay coordinator is closed/
    );

    assert.deepEqual(f.operations, [
        'identity', 'read', 'pulse', 'close'
    ]);

    assert.equal(f.state.pulses, 1);
    assert.equal(f.coordinator.getSnapshot().writePending, false);
});

test('Coordinator releases operation lock after failure', async t => {
    const f = setup(t);

    f.state.mode = 'offline';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    assert.equal(f.coordinator.getSnapshot().writePending, false);

    f.state.mode = 'normal';

    const result = await f.coordinator.pulseSwitch(100);

    assert.equal(result.released, true);
    assert.equal(f.state.pulses, 1);
});

test('Initial pulse diagnostics are unknown', t => {
    const f = setup(t);
    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, null);
    assert.equal(snapshot.lastPulseError, null);
    assert.equal(snapshot.lastPulseReleaseVerified, null);
    assert.equal(snapshot.lastPulseCompletedAt, null);
});

test('Successful pulse records confirmed diagnostics', async t => {
    const f = setup(t);
    const started = Date.now();

    await f.coordinator.pulseSwitch(100);

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, 'confirmed');
    assert.equal(snapshot.lastPulseError, null);
    assert.equal(snapshot.lastPulseReleaseVerified, true);
    assert.ok(snapshot.lastPulseCompletedAt >= started);
    assert.ok(snapshot.lastPulseCompletedAt <= Date.now());
});

test('Pending pulse exposes incomplete diagnostics', async t => {
    const f = setup(t);
    const started = deferred();
    const release = deferred();

    f.state.afterPulse = async () => {
        started.resolve();
        await release.promise;
    };

    const operation = f.coordinator.pulseSwitch(100);

    await started.promise;

    try {
        const snapshot = f.coordinator.getSnapshot();

        assert.equal(snapshot.lastPulseOutcome, 'pending');
        assert.equal(snapshot.lastPulseError, null);
        assert.equal(snapshot.lastPulseReleaseVerified, null);
        assert.equal(snapshot.lastPulseCompletedAt, null);
        assert.equal(snapshot.writePending, true);
    } finally {
        release.resolve();
        await operation;
    }
});

test('Uncertain pulse retains failure after successful reconciliation', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Pulse response lost/
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.lastPulseOutcome, 'unconfirmed');
    assert.match(snapshot.lastPulseError, /Pulse response lost/);
    assert.equal(snapshot.lastPulseReleaseVerified, true);
    assert.ok(Number.isFinite(snapshot.lastPulseCompletedAt));
});

test('Ordinary monitoring preserves pulse failure diagnostics', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    const before = f.coordinator.getSnapshot();

    f.state.mode = 'normal';

    for (let i = 0; i < 3; i++) {
        await f.coordinator.getSwitchStatus();
    }

    const after = f.coordinator.getSnapshot();

    assert.equal(after.available, true);

    for (const key of [
        'lastPulseOutcome',
        'lastPulseError',
        'lastPulseReleaseVerified',
        'lastPulseCompletedAt'
    ]) {
        assert.equal(after[key], before[key]);
    }

    assert.equal(f.state.pulses, 1);
});

test('Stuck trigger retains unconfirmed release diagnostics', async t => {
    const f = setup(t);

    f.state.mode = 'stuck';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay release not confirmed/
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, 'unconfirmed');
    assert.match(snapshot.lastPulseError, /release not confirmed/);
    assert.notEqual(snapshot.lastPulseReleaseVerified, true);
    assert.ok(Number.isFinite(snapshot.lastPulseCompletedAt));
});

test('Cancellation after dispatch retains release evidence', async t => {
    const f = setup(t);
    const controller = new AbortController();

    f.state.afterPulse = async () => {
        controller.abort();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, 'unconfirmed');
    assert.equal(snapshot.lastPulseReleaseVerified, true);
    assert.ok(snapshot.lastPulseError);
    assert.ok(Number.isFinite(snapshot.lastPulseCompletedAt));
});

test('Rejected preflight preserves previous pulse diagnostics', async t => {
    const f = setup(t);

    await f.coordinator.pulseSwitch(100);

    const before = f.coordinator.getSnapshot();

    f.state.output = true;

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay must be OFF/
    );

    const after = f.coordinator.getSnapshot();

    for (const key of [
        'lastPulseOutcome',
        'lastPulseError',
        'lastPulseReleaseVerified',
        'lastPulseCompletedAt'
    ]) {
        assert.equal(after[key], before[key]);
    }

    assert.equal(f.state.pulses, 1);
});

test('Rejected initial preflight does not invent pulse history', async t => {
    const f = setup(t, { initialOn: true });

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, null);
    assert.equal(snapshot.lastPulseError, null);
    assert.equal(snapshot.lastPulseReleaseVerified, null);
    assert.equal(snapshot.lastPulseCompletedAt, null);
    assert.equal(f.state.pulses, 0);
});

test('Closure after dispatch retains unconfirmed pulse outcome', async t => {
    const f = setup(t);

    f.state.afterPulse = async () => {
        f.coordinator.close();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Relay coordinator is closed/
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, 'unconfirmed');
    assert.match(snapshot.lastPulseError, /coordinator is closed/);
    assert.notEqual(snapshot.lastPulseReleaseVerified, true);
    assert.ok(Number.isFinite(snapshot.lastPulseCompletedAt));
});

test('Initial coordinator has no pulse lockout', t => {
    const f = setup(t);
    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.pulseLockout, false);
    assert.equal(snapshot.pulseLockoutReason, null);
    assert.equal(snapshot.pulseLockoutAt, null);
});

test('Successful pulse does not activate lockout', async t => {
    const f = setup(t);

    await f.coordinator.pulseSwitch(100);

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.pulseLockout, false);
    assert.equal(snapshot.pulseLockoutReason, null);
    assert.equal(snapshot.pulseLockoutAt, null);
});

test('Preflight rejection does not activate lockout', async t => {
    const f = setup(t, { initialOn: true });

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay must be OFF/
    );

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        false
    );

    f.state.output = false;

    const result = await f.coordinator.pulseSwitch(100);

    assert.equal(result.released, true);
    assert.equal(f.state.pulses, 1);
});

test('Uncertain pulse activates retained lockout', async t => {
    const f = setup(t);
    const started = Date.now();

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Pulse response lost/
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.pulseLockout, true);
    assert.match(
        snapshot.pulseLockoutReason,
        /Pulse response lost/
    );

    assert.ok(snapshot.pulseLockoutAt >= started);
    assert.ok(snapshot.pulseLockoutAt <= Date.now());

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.lastPulseReleaseVerified, true);
});

test('Lockout prevents subsequent pulse transmission', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    f.state.mode = 'normal';

    const before = [...f.operations];

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /uncertain pulse lockout/
    );

    assert.deepEqual(f.operations, before);
    assert.equal(f.state.pulses, 1);
});

test('Lockout prevents persistent ON and OFF writes', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    const before = [...f.operations];

    for (const on of [true, false]) {
        await assert.rejects(
            f.coordinator.setSwitch(on),
            /uncertain pulse lockout/
        );
    }

    assert.deepEqual(f.operations, before);
    assert.equal(f.state.writes, 0);
});

test('Monitoring recovery cannot clear pulse lockout', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    const before = f.coordinator.getSnapshot();

    f.state.mode = 'normal';

    for (let i = 0; i < 5; i++) {
        const status =
            await f.coordinator.getSwitchStatus();

        assert.equal(status.output, false);
    }

    const after = f.coordinator.getSnapshot();

    assert.equal(after.available, true);
    assert.equal(after.pulseLockout, true);

    assert.equal(
        after.pulseLockoutReason,
        before.pulseLockoutReason
    );

    assert.equal(
        after.pulseLockoutAt,
        before.pulseLockoutAt
    );
});

test('Malformed acknowledgement activates lockout', async t => {
    const f = setup(t);

    f.state.mode = 'malformed';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Invalid pulse acknowledgement/
    );

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        true
    );

    assert.equal(f.state.pulses, 1);
});

test('Unconfirmed contact release activates lockout', async t => {
    const f = setup(t);

    f.state.mode = 'stuck';

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Trigger relay release not confirmed/
    );

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        true
    );

    assert.equal(f.state.output, true);
    assert.equal(f.state.writes, 0);
});

test('Cancellation after dispatch activates lockout', async t => {
    const f = setup(t);
    const controller = new AbortController();

    f.state.afterPulse = async () => {
        controller.abort();
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    const snapshot = f.coordinator.getSnapshot();

    assert.equal(snapshot.pulseLockout, true);
    assert.equal(snapshot.lastPulseReleaseVerified, true);
    assert.equal(f.state.pulses, 1);
});

test('Hardware replacement during pulse activates lockout', async t => {
    const f = setup(t);

    f.state.afterPulse = async () => {
        f.state.identity = 'replacement-device';
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Hardware identity mismatch/
    );

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        true
    );
});

test('Pulse lockout remains isolated to affected coordinator', async t => {
    const trigger = setup(t);
    const independent = setup(t);

    trigger.state.mode = 'uncertain';

    await assert.rejects(
        trigger.coordinator.pulseSwitch(100)
    );

    assert.equal(
        trigger.coordinator.getSnapshot().pulseLockout,
        true
    );

    assert.equal(
        independent.coordinator.getSnapshot().pulseLockout,
        false
    );

    const status =
        await independent.coordinator.setSwitch(true);

    assert.equal(status.output, true);
    assert.equal(independent.state.writes, 1);

    await independent.coordinator.setSwitch(false);

    assert.equal(independent.state.output, false);
});

test('Delayed execution after OFF reconciliation retains lockout', async t => {
    const f = setup(t);

    // Simulate a command accepted for later execution,
    // but whose response is lost before execution occurs.
    f.rpc.pulseSwitch = async () => {
        f.operations.push('pulse');
        f.state.pulses++;

        throw new Error('Delayed command response lost');
    };

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /Delayed command response lost/
    );

    const reconciled = f.coordinator.getSnapshot();

    assert.equal(reconciled.lastStatus.output, false);
    assert.equal(reconciled.lastPulseReleaseVerified, true);
    assert.equal(reconciled.pulseLockout, true);

    // Simulate delayed execution after reconciliation.
    f.state.output = true;

    const active =
        await f.coordinator.getSwitchStatus();

    assert.equal(active.output, true);

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /uncertain pulse lockout/
    );

    // Simulate eventual device-managed release.
    f.state.output = false;

    const released =
        await f.coordinator.getSwitchStatus();

    assert.equal(released.output, false);

    await assert.rejects(
        f.coordinator.pulseSwitch(100),
        /uncertain pulse lockout/
    );

    assert.equal(f.state.pulses, 1);
    assert.equal(f.state.writes, 0);

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        true
    );
});

test('Rejected lockout requests preserve original fault evidence', async t => {
    const f = setup(t);

    f.state.mode = 'uncertain';

    await assert.rejects(
        f.coordinator.pulseSwitch(100)
    );

    const before = f.coordinator.getSnapshot();

    for (let i = 0; i < 3; i++) {
        await assert.rejects(
            f.coordinator.pulseSwitch(100),
            /uncertain pulse lockout/
        );
    }

    const after = f.coordinator.getSnapshot();

    for (const key of [
        'lastPulseOutcome',
        'lastPulseError',
        'lastPulseReleaseVerified',
        'lastPulseCompletedAt',
        'pulseLockout',
        'pulseLockoutReason',
        'pulseLockoutAt'
    ]) {
        assert.equal(after[key], before[key]);
    }

    assert.equal(f.state.pulses, 1);
});

test('Confirmed pulse permits subsequent valid pulse', async t => {
    const f = setup(t);

    const first =
        await f.coordinator.pulseSwitch(100);

    const second =
        await f.coordinator.pulseSwitch(100);

    assert.equal(first.released, true);
    assert.equal(second.released, true);
    assert.equal(f.state.pulses, 2);
    assert.equal(f.state.output, false);

    assert.equal(
        f.coordinator.getSnapshot().pulseLockout,
        false
    );
});
