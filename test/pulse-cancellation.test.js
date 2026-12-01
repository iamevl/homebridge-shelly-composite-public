'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShellyRPC } = require('../src/shelly-rpc');
const { RelayCoordinator } = require('../src/relay-coordinator');
const { IdentityGuard } = require('../src/identity-guard');

function deferred() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

function success(rpc, result) {
    return new Response(JSON.stringify({
        id: rpc.id,
        result
    }), {
        status: 200
    });
}

function challenge() {
    return new Response('{}', {
        status: 401,
        headers: {
            'WWW-Authenticate':
                'Digest realm="mock-shelly", ' +
                'nonce="cancellation-test-nonce", ' +
                'algorithm=SHA-256, qop="auth"'
        }
    });
}

function setup(t, handler, authenticated = false) {
    const methods = [];

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(new URL(url).hostname, '127.0.0.1');

        const rpc = JSON.parse(options.body);

        methods.push(rpc.method);

        return handler(rpc, options);
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        allowWrites: true,
        ...(authenticated
            ? { password: 'fictional-test-password' }
            : {})
    });

    t.after(() => client.close());

    return { client, methods };
}

test('Reject invalid caller cancellation signal', async t => {
    const f = setup(t, () => {
        assert.fail('Unexpected network request');
    });

    await assert.rejects(
        f.client.pulseSwitch(100, 0, {}),
        /Invalid cancellation signal/
    );

    assert.deepEqual(f.methods, []);
});

test('Pre-cancelled RPC pulse performs no requests', async t => {
    const controller = new AbortController();

    controller.abort();

    const f = setup(t, () => {
        assert.fail('Unexpected network request');
    });

    await assert.rejects(
        f.client.pulseSwitch(100, 0, controller.signal),
        { name: 'AbortError' }
    );

    assert.deepEqual(f.methods, []);
});

test('Cancellation while queued prevents pulse transmission', async t => {
    const controller = new AbortController();
    const entered = deferred();
    const release = deferred();

    const f = setup(t, async rpc => {
        assert.equal(rpc.method, 'Switch.GetStatus');

        entered.resolve();

        await release.promise;

        return success(rpc, {
            id: 0,
            output: false
        });
    });

    const read = f.client.getSwitchStatus();

    await entered.promise;

    const pulse = f.client.pulseSwitch(
        100, 0, controller.signal
    );

    const rejected = assert.rejects(pulse, {
        name: 'AbortError'
    });

    controller.abort();

    release.resolve();

    await read;
    await rejected;

    assert.deepEqual(f.methods, ['Switch.GetStatus']);
});

test('Cancellation during authentication prevents pulse transmission', async t => {
    const controller = new AbortController();
    const entered = deferred();
    const release = deferred();

    const f = setup(t, async (rpc, options) => {
        assert.equal(rpc.method, 'Switch.GetStatus');

        if (!options.headers.Authorization) {
            return challenge();
        }

        entered.resolve(options.signal);

        await release.promise;

        return success(rpc, {
            id: 0,
            output: false
        });
    }, true);

    const pulse = f.client.pulseSwitch(
        100, 0, controller.signal
    );

    const rejected = assert.rejects(
        pulse,
        /abort/i
    );

    const transportSignal = await entered.promise;

    controller.abort();

    assert.equal(transportSignal.aborted, false);

    release.resolve();

    await rejected;

    assert.deepEqual(f.methods, [
        'Switch.GetStatus',
        'Switch.GetStatus'
    ]);
});

test('Cancellation during HTTP 401 handling blocks further transmission', async t => {
    const controller = new AbortController();

    const f = setup(t, async rpc => {
        assert.equal(rpc.method, 'Switch.GetStatus');

        return {
            status: 401,
            headers: new Headers({
                'WWW-Authenticate':
                    'Digest realm="mock-shelly", ' +
                    'nonce="cancellation-test-nonce", ' +
                    'algorithm=SHA-256, qop="auth"'
            }),
            body: {
                async cancel() {
                    controller.abort();
                }
            }
        };
    }, true);

    await assert.rejects(
        f.client.pulseSwitch(
            100, 0, controller.signal
        ),
        /abort/i
    );

    assert.deepEqual(f.methods, ['Switch.GetStatus']);
});

test('Cancellation after dispatch preserves acknowledgement', async t => {
    const controller = new AbortController();

    const f = setup(t, async (rpc, options) => {
        assert.equal(rpc.method, 'Switch.Set');

        controller.abort();

        assert.equal(options.signal.aborted, false);

        return success(rpc, {
            was_on: false
        });
    });

    const result = await f.client.pulseSwitch(
        100, 0, controller.signal
    );

    assert.deepEqual(result, {
        acknowledged: true,
        wasOn: false,
        durationMs: 100
    });

    assert.deepEqual(f.methods, ['Switch.Set']);
});

test('Cancellation after dispatch preserves response body processing', async t => {
    const controller = new AbortController();

    const f = setup(t, async (rpc, options) => {
        assert.equal(rpc.method, 'Switch.Set');

        return {
            status: 200,
            ok: true,

            async json() {
                controller.abort();

                assert.equal(options.signal.aborted, false);

                return {
                    id: rpc.id,
                    result: {
                        was_on: false
                    }
                };
            }
        };
    });

    const result = await f.client.pulseSwitch(
        100, 0, controller.signal
    );

    assert.equal(result.acknowledged, true);
    assert.deepEqual(f.methods, ['Switch.Set']);
});

test('Cancellation does not poison subsequent RPC reads', async t => {
    const controller = new AbortController();

    const f = setup(t, async rpc => {
        assert.equal(rpc.method, 'Switch.GetStatus');

        return success(rpc, {
            id: 0,
            output: false
        });
    });

    controller.abort();

    await assert.rejects(
        f.client.pulseSwitch(
            100, 0, controller.signal
        )
    );

    const status = await f.client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.deepEqual(f.methods, ['Switch.GetStatus']);
});

test('Coordinator forwards exact caller cancellation signal', async t => {
    const controller = new AbortController();
    let receivedSignal;

    const rpc = {
        allowWrites: true,

        async getDeviceInfo() {
            return { id: 'mock-trigger' };
        },

        async getSwitchStatus(id) {
            return { id, output: false };
        },

        async setSwitch() {
            assert.fail('Unexpected persistent write');
        },

        async pulseSwitch(durationMs, id, signal) {
            receivedSignal = signal;

            return {
                acknowledged: true,
                wasOn: false,
                durationMs
            };
        }
    };

    const coordinator = new RelayCoordinator({
        rpc,
        identityGuard: new IdentityGuard({
            rpc,
            expectedDeviceId: 'mock-trigger'
        })
    });

    t.after(() => coordinator.close());

    const result = await coordinator.pulseSwitch(100, {
        signal: controller.signal
    });

    assert.equal(receivedSignal, controller.signal);
    assert.equal(result.released, true);
});

test('Real RPC transport preserves coordinator release verification after cancellation', async t => {
    const controller = new AbortController();

    const f = setup(t, async rpc => {
        switch (rpc.method) {
            case 'Shelly.GetDeviceInfo':
                return success(rpc, {
                    id: 'mock-trigger'
                });

            case 'Switch.GetStatus':
                return success(rpc, {
                    id: 0,
                    output: false
                });

            case 'Switch.Set':
                controller.abort();

                return success(rpc, {
                    was_on: false
                });

            default:
                assert.fail('Unexpected RPC method');
        }
    });

    const coordinator = new RelayCoordinator({
        rpc: f.client,
        identityGuard: new IdentityGuard({
            rpc: f.client,
            expectedDeviceId: 'mock-trigger'
        })
    });

    t.after(() => coordinator.close());

    await assert.rejects(
        coordinator.pulseSwitch(100, {
            signal: controller.signal
        }),
        { name: 'AbortError' }
    );

    assert.deepEqual(f.methods, [
        'Shelly.GetDeviceInfo',
        'Switch.GetStatus',
        'Switch.Set',
        'Shelly.GetDeviceInfo',
        'Switch.GetStatus'
    ]);

    const snapshot = coordinator.getSnapshot();

    assert.equal(snapshot.lastPulseOutcome, 'unconfirmed');
    assert.equal(snapshot.lastPulseReleaseVerified, true);
    assert.equal(snapshot.writePending, false);
});
