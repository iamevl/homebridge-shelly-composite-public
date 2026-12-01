'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IdentityGuard } = require('../src/identity-guard');

function setup() {
    let id = 'shelly1g4-test-device';
    let online = true;
    let requests = 0;

    const guard = new IdentityGuard({
        expectedDeviceId: 'shelly1g4-test-device',

        rpc: {
            async getDeviceInfo() {
                requests++;

                if (!online) {
                    throw new Error('Device unavailable');
                }

                return { id, gen: 4 };
            }
        }
    });

    return {
        guard,
        setId: value => { id = value; },
        setOnline: value => { online = value; },
        requests: () => requests
    };
}

test('Reject invalid RPC client', () => {
    assert.throws(
        () => new IdentityGuard({
            rpc: {},
            expectedDeviceId: 'test-device'
        }),
        /Invalid RPC client/
    );
});

test('Require expected hardware identity', () => {
    assert.throws(
        () => new IdentityGuard({
            rpc: {
                async getDeviceInfo() {}
            }
        }),
        /Expected device ID is required/
    );
});

test('Initial hardware identity is unverified', () => {
    const env = setup();

    assert.equal(env.guard.verified, false);
    assert.equal(env.guard.actualDeviceId, null);
    assert.equal(env.requests(), 0);
});

test('Verify matching hardware identity', async () => {
    const env = setup();

    await env.guard.verify();

    assert.equal(env.guard.verified, true);
    assert.equal(env.requests(), 1);
    assert.ok(env.guard.lastVerified > 0);
});

test('Normalise hardware identity case', async () => {
    const env = setup();

    env.setId('SHELLY1G4-TEST-DEVICE');

    await env.guard.verify();

    assert.equal(env.guard.verified, true);
});

test('Reject incorrect physical device', async () => {
    const env = setup();

    env.setId('different-shelly-device');

    await assert.rejects(
        env.guard.verify(),
        /Hardware identity mismatch/
    );

    assert.equal(env.guard.verified, false);
});

test('Reject missing hardware identity', async () => {
    const env = setup();

    env.setId(undefined);

    await assert.rejects(
        env.guard.verify(),
        /Invalid hardware identity response/
    );

    assert.equal(env.guard.verified, false);
});

test('Reject unavailable device', async () => {
    const env = setup();

    env.setOnline(false);

    await assert.rejects(
        env.guard.verify(),
        /Device unavailable/
    );

    assert.equal(env.guard.verified, false);
});

test('Never reuse previous successful verification', async () => {
    const env = setup();

    await env.guard.verify();

    env.setId('replacement-device');

    await assert.rejects(
        env.guard.verify(),
        /Hardware identity mismatch/
    );

    assert.equal(env.guard.verified, false);
    assert.equal(env.guard.lastVerified, null);
    assert.equal(env.requests(), 2);
});

test('Recover when expected device returns', async () => {
    const env = setup();

    env.setOnline(false);

    await assert.rejects(env.guard.verify());

    env.setOnline(true);

    await env.guard.verify();

    assert.equal(env.guard.verified, true);
    assert.equal(env.guard.lastError, null);
});

test('Return accurate identity snapshot', async () => {
    const env = setup();

    await env.guard.verify();

    const snapshot = env.guard.getSnapshot();

    assert.equal(snapshot.verified, true);

    assert.equal(
        snapshot.expectedDeviceId,
        snapshot.actualDeviceId
    );

    assert.equal(snapshot.lastError, null);
});
