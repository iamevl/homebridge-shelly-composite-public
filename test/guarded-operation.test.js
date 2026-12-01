'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { IdentityGuard } = require('../src/identity-guard');
const { RelayCoordinator } = require('../src/relay-coordinator');
const { RelayController } = require('../src/relay-controller');

function setup() {
    let identity = 'expected-shelly';
    let online = true;
    let output = false;

    const operations = [];

    const rpc = {
        async getDeviceInfo() {
            operations.push('identify');

            if (!online) {
                throw new Error('Device unavailable');
            }

            return { id: identity };
        },

        async getSwitchStatus(id) {
            operations.push('read');
            return { id, output };
        },

        async setSwitch(on, id) {
            operations.push('write');
            output = on;
            return { id, output };
        }
    };

    const guard = new IdentityGuard({
        rpc,
        expectedDeviceId: 'expected-shelly'
    });

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: guard
    });

    const controller = new RelayController({
        rpc: coordinator,
        allowWrites: true
    });

    return {
        rpc,
        guard,
        coordinator,
        controller,
        operations,
        setIdentity: value => { identity = value; },
        setOnline: value => { online = value; }
    };
}

test('Verify identity before switching', async () => {
    const env = setup();

    const status = await env.controller.setState(true);

    assert.equal(status.output, true);

    assert.deepEqual(
        env.operations,
        ['identify', 'write']
    );
});

test('Block switching when hardware identity differs', async () => {
    const env = setup();

    env.setIdentity('unexpected-shelly');

    await assert.rejects(
        env.controller.setState(true),
        /Hardware identity mismatch/
    );

    assert.deepEqual(
        env.operations,
        ['identify']
    );

    assert.equal(env.coordinator.available, false);
});

test('Block switching when identity cannot be retrieved', async () => {
    const env = setup();

    env.setOnline(false);

    await assert.rejects(
        env.controller.setState(true),
        /Device unavailable/
    );

    assert.deepEqual(
        env.operations,
        ['identify']
    );
});

test('Require fresh identity verification for every write', async () => {
    const env = setup();

    await env.controller.setState(true);
    await env.controller.setState(false);

    assert.deepEqual(
        env.operations,
        ['identify', 'write', 'identify', 'write']
    );
});

test('Reject replacement hardware after previous success', async () => {
    const env = setup();

    await env.controller.setState(true);

    env.setIdentity('replacement-shelly');

    await assert.rejects(
        env.controller.setState(false),
        /Hardware identity mismatch/
    );

    assert.deepEqual(
        env.operations,
        ['identify', 'write', 'identify']
    );
});

test('Keep identity verification inside operation queue', async () => {
    const env = setup();

    await Promise.all([
        env.coordinator.getSwitchStatus(),
        env.controller.setState(true),
        env.coordinator.getSwitchStatus()
    ]);

    assert.deepEqual(
        env.operations,
        ['identify', 'read', 'identify', 'write', 'identify', 'read']
    );
});

test('Disabled controller performs no identity or write requests', async () => {
    const env = setup();

    const controller = new RelayController({
        rpc: env.coordinator
    });

    await assert.rejects(
        controller.setState(true),
        /Relay control is disabled/
    );

    assert.equal(env.operations.length, 0);
});

test('Reject invalid identity guard', () => {
    const env = setup();

    assert.throws(
        () => new RelayCoordinator({
            rpc: env.rpc,
            identityGuard: {}
        }),
        /Invalid identity guard/
    );
});

test('Prevent switching after shutdown during identity verification', async () => {
    let started;
    let release;
    let writes = 0;

    const verificationStarted = new Promise(resolve => {
        started = resolve;
    });

    const pendingVerification = new Promise(resolve => {
        release = resolve;
    });

    const rpc = {
        async getDeviceInfo() {
            started();
            await pendingVerification;

            return { id: 'expected-shelly' };
        },

        async getSwitchStatus(id) {
            return { id, output: false };
        },

        async setSwitch(on, id) {
            writes++;
            return { id, output: on };
        }
    };

    const guard = new IdentityGuard({
        rpc,
        expectedDeviceId: 'expected-shelly'
    });

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: guard
    });

    const operation = coordinator.setSwitch(true);

    const rejected = assert.rejects(
        operation,
        /coordinator is closed/
    );

    await verificationStarted;

    coordinator.close();
    release();

    await rejected;

    assert.equal(writes, 0);
    assert.equal(coordinator.writePending, false);
});

test('Verify hardware identity before reading relay state', async () => {
    const env = setup();

    const status = await env.coordinator.getSwitchStatus();

    assert.equal(status.output, false);

    assert.deepEqual(
        env.operations,
        ['identify', 'read']
    );

    assert.equal(env.coordinator.available, true);
});

test('Reject monitoring of unexpected hardware', async () => {
    const env = setup();

    env.setIdentity('unexpected-shelly');

    await assert.rejects(
        env.coordinator.getSwitchStatus(),
        /Hardware identity mismatch/
    );

    assert.deepEqual(
        env.operations,
        ['identify']
    );

    assert.equal(env.coordinator.available, false);
    assert.equal(env.coordinator.lastStatus, null);
});

test('Reject monitoring when identity is unavailable', async () => {
    const env = setup();

    env.setOnline(false);

    await assert.rejects(
        env.coordinator.getSwitchStatus(),
        /Device unavailable/
    );

    assert.deepEqual(
        env.operations,
        ['identify']
    );

    assert.equal(env.coordinator.available, false);
});

test('Preserve last confirmed state when hardware changes', async () => {
    const env = setup();

    await env.coordinator.getSwitchStatus();

    const previous = env.coordinator.lastStatus;

    env.setIdentity('replacement-shelly');

    await assert.rejects(
        env.coordinator.getSwitchStatus(),
        /Hardware identity mismatch/
    );

    assert.equal(env.coordinator.available, false);
    assert.equal(env.coordinator.lastStatus, previous);

    assert.deepEqual(
        env.operations,
        ['identify', 'read', 'identify']
    );
});

test('Recover monitoring when expected hardware returns', async () => {
    const env = setup();

    env.setIdentity('unexpected-shelly');

    await assert.rejects(
        env.coordinator.getSwitchStatus()
    );

    env.setIdentity('expected-shelly');

    const status = await env.coordinator.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(env.coordinator.available, true);
    assert.equal(env.coordinator.lastError, null);
});

test('Prevent relay read after shutdown during verification', async () => {
    let started;
    let release;
    let reads = 0;

    const verificationStarted = new Promise(resolve => {
        started = resolve;
    });

    const pendingVerification = new Promise(resolve => {
        release = resolve;
    });

    const rpc = {
        async getDeviceInfo() {
            started();
            await pendingVerification;

            return { id: 'expected-shelly' };
        },

        async getSwitchStatus(id) {
            reads++;
            return { id, output: false };
        },

        async setSwitch() {
            throw new Error('Unexpected write');
        }
    };

    const guard = new IdentityGuard({
        rpc,
        expectedDeviceId: 'expected-shelly'
    });

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: guard
    });

    const operation = coordinator.getSwitchStatus();

    const rejected = assert.rejects(
        operation,
        /coordinator is closed/
    );

    await verificationStarted;

    coordinator.close();
    release();

    await rejected;

    assert.equal(reads, 0);
});

test('Reject reconciliation against replacement hardware', async () => {
    let identity = 'expected-shelly';

    const operations = [];

    const rpc = {
        async getDeviceInfo() {
            operations.push('identify');
            return { id: identity };
        },

        async getSwitchStatus(id) {
            operations.push('read');
            return { id, output: true };
        },

        async setSwitch() {
            operations.push('write');
            identity = 'replacement-shelly';

            throw new Error('Verification failed');
        }
    };

    const guard = new IdentityGuard({
        rpc,
        expectedDeviceId: 'expected-shelly'
    });

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: guard
    });

    await assert.rejects(
        coordinator.setSwitch(true),
        /Verification failed/
    );

    assert.deepEqual(
        operations,
        ['identify', 'write', 'identify']
    );

    assert.equal(coordinator.available, false);
    assert.equal(coordinator.lastStatus, null);
});
