'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayCoordinator } = require('../src/relay-coordinator');

function deferred() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

function setup() {
    let output = false;
    let mode = 'normal';

    const operations = [];

    const coordinator = new RelayCoordinator({
        rpc: {
            async getSwitchStatus(id) {
                operations.push('read');

                if (mode === 'offline') {
                    throw new Error('Device unavailable');
                }

                return { id, output };
            },

            async setSwitch(on, id) {
                operations.push('write');

                if (mode === 'offline') {
                    throw new Error('Device unavailable');
                }

                if (mode === 'mismatch') {
                    return { id, output };
                }

                output = on;

                if (mode === 'uncertain') {
                    throw new Error('Verification failed');
                }

                return { id, output };
            }
        }
    });

    return {
        coordinator,
        operations,
        setMode: value => { mode = value; }
    };
}

test('Reject invalid RPC client', () => {
    assert.throws(
        () => new RelayCoordinator({ rpc: {} }),
        /Invalid RPC client/
    );
});

test('Serialise read write and subsequent read', async () => {
    const env = setup();

    const results = await Promise.all([
        env.coordinator.getSwitchStatus(),
        env.coordinator.setSwitch(true),
        env.coordinator.getSwitchStatus()
    ]);

    assert.deepEqual(
        env.operations,
        ['read', 'write', 'read']
    );

    assert.deepEqual(
        results.map(status => status.output),
        [false, true, true]
    );
});

test('Wait for pending read before switching', async () => {
    const started = deferred();
    const release = deferred();
    const operations = [];

    const coordinator = new RelayCoordinator({
        rpc: {
            async getSwitchStatus(id) {
                operations.push('read-start');
                started.resolve();

                await release.promise;

                operations.push('read-end');
                return { id, output: false };
            },

            async setSwitch(on, id) {
                operations.push('write');
                return { id, output: on };
            }
        }
    });

    const read = coordinator.getSwitchStatus();

    await started.promise;

    const write = coordinator.setSwitch(true);

    try {
        assert.deepEqual(operations, ['read-start']);
    } finally {
        release.resolve();
        await Promise.all([read, write]);
    }

    assert.deepEqual(
        operations,
        ['read-start', 'read-end', 'write']
    );
});

test('Reject overlapping write commands', async () => {
    const env = setup();

    const first = env.coordinator.setSwitch(true);

    await assert.rejects(
        env.coordinator.setSwitch(false),
        /already pending/
    );

    await first;

    assert.deepEqual(env.operations, ['write']);
});

test('Reject incorrect relay channel', async () => {
    const env = setup();

    await assert.rejects(
        env.coordinator.getSwitchStatus(1),
        /Incorrect relay channel/
    );

    await assert.rejects(
        env.coordinator.setSwitch(true, 1),
        /Incorrect relay channel/
    );

    assert.equal(env.operations.length, 0);
});

test('Reject invalid switching state', async () => {
    const env = setup();

    await assert.rejects(
        env.coordinator.setSwitch('on'),
        /Relay state must be boolean/
    );

    assert.equal(env.operations.length, 0);
});

test('Reconcile uncertain outcome using read only', async () => {
    const env = setup();

    env.setMode('uncertain');

    await assert.rejects(
        env.coordinator.setSwitch(true),
        /Verification failed/
    );

    assert.deepEqual(
        env.operations,
        ['write', 'read']
    );

    const snapshot = env.coordinator.getSnapshot();

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.lastStatus.output, true);
    assert.equal(snapshot.writePending, false);
});

test('Reconcile mismatched relay state', async () => {
    const env = setup();

    env.setMode('mismatch');

    await assert.rejects(
        env.coordinator.setSwitch(true),
        /does not match requested state/
    );

    assert.deepEqual(
        env.operations,
        ['write', 'read']
    );

    assert.equal(
        env.coordinator.getSnapshot().lastStatus.output,
        false
    );
});

test('Mark device unavailable if reconciliation fails', async () => {
    const env = setup();

    env.setMode('offline');

    await assert.rejects(
        env.coordinator.setSwitch(true),
        /Device unavailable/
    );

    assert.deepEqual(
        env.operations,
        ['write', 'read']
    );

    assert.equal(
        env.coordinator.getSnapshot().available,
        false
    );
});

test('Recover after communication failure', async () => {
    const env = setup();

    env.setMode('offline');

    await assert.rejects(
        env.coordinator.getSwitchStatus()
    );

    env.setMode('normal');

    const status = await env.coordinator.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(
        env.coordinator.getSnapshot().available,
        true
    );
});

test('Reject operations after coordinator shutdown', async () => {
    const env = setup();

    env.coordinator.close();

    await assert.rejects(
        env.coordinator.getSwitchStatus(),
        /coordinator is closed/
    );

    await assert.rejects(
        env.coordinator.setSwitch(true),
        /coordinator is closed/
    );

    assert.equal(env.operations.length, 0);
    assert.equal(
        env.coordinator.getSnapshot().closed,
        true
    );
});

test('Prevent queued write executing after shutdown', async () => {
    const started = deferred();
    const release = deferred();

    let writes = 0;

    const coordinator = new RelayCoordinator({
        rpc: {
            async getSwitchStatus(id) {
                started.resolve();
                await release.promise;
                return { id, output: false };
            },

            async setSwitch(on, id) {
                writes++;
                return { id, output: on };
            }
        }
    });

    const read = coordinator.getSwitchStatus();

    await started.promise;

    const write = coordinator.setSwitch(true);

    const rejected = assert.rejects(
        write,
        /coordinator is closed/
    );

    coordinator.close();

    release.resolve();

    await read;
    await rejected;

    assert.equal(writes, 0);
    assert.equal(coordinator.writePending, false);
});

test('Maintain independent coordinator queues', async () => {
    const main = setup();
    const heat = setup();

    await main.coordinator.setSwitch(true);

    assert.deepEqual(main.operations, ['write']);
    assert.deepEqual(heat.operations, []);

    const status = await heat.coordinator.getSwitchStatus();

    assert.equal(status.output, false);
});

test('Coordinator closes its RPC transport exactly once', () => {
    let closures = 0;

    const coordinator = new RelayCoordinator({
        rpc: {
            async getSwitchStatus(id) {
                return { id, output: false };
            },

            async setSwitch(on, id) {
                return { id, output: on };
            },

            close() {
                closures++;
            }
        }
    });

    coordinator.close();
    coordinator.close();

    assert.equal(closures, 1);
    assert.equal(coordinator.getSnapshot().closed, true);
});
