'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const {
    ApplianceController
} = require('../src/appliance-controller');

function fixture(options = {}) {
    const state = {
        supply: false,
        trigger: false,
        heating: false,
        powerOffline: false,
        triggerOffline: false,
        lockout: false,
        pulseFails: false,
        powerFails: false,
        invalidTelemetry: false,
        ...options.state
    };

    const writes = [];

    function device(kind) {
        return {
            rpc: { allowWrites: true },
            identityGuard: {},
            closed: false,

            getSnapshot() {
                return {
                    closed: false,
                    writePending: false,
                    pulseLockout:
                        kind === 'trigger' && state.lockout
                };
            },

            async getSwitchStatus() {
                if (kind === 'power') {
                    if (state.powerOffline) {
                        throw new Error('Power offline');
                    }

                    return {
                        id: 0,
                        output: state.supply,
                        apower: state.invalidTelemetry
                            ? null
                            : state.supply && state.heating
                                ? 1754.9 : 0
                    };
                }

                if (state.triggerOffline) {
                    throw new Error('Trigger offline');
                }

                return {
                    id: 0,
                    output: state.trigger
                };
            },

            async setSwitch(on) {
                writes.push(`${kind}:${on}`);

                if (kind === 'power') {
                    state.supply = on;

                    if (!on) {
                        state.heating = false;
                    }

                    if (state.powerFails) {
                        throw new Error('Uncertain power write');
                    }
                } else {
                    state.trigger = on;
                }

                return { id: 0, output: on };
            },

            async pulseSwitch(durationMs, { signal } = {}) {
                signal?.throwIfAborted();

                writes.push('trigger:pulse');

                if (state.pulseFails) {
                    state.lockout = true;
                    throw new Error('Uncertain pulse');
                }

                state.trigger = false;
                state.heating = state.supply;

                return {
                    acknowledged: true,
                    released: true,
                    durationMs,
                    status: {
                        id: 0,
                        output: false
                    }
                };
            }
        };
    }

    const power = device('power');
    const trigger = device('trigger');

    const controller = new ApplianceController({
        power,
        trigger,
        startupDelayMs: 20,
        triggerPulseMs: 100,
        confirmationIntervalMs: 5,
        startupTimeoutMs: 1000,
        shutdownTimeoutMs: 1000,
        allowShutdown: true,
        ...options.controller
    });

    return {
        controller,
        state,
        writes,
        power,
        trigger
    };
}

test('Normal startup and shutdown', async () => {
    const { controller, writes } = fixture();

    const started = await controller.setState(true);

    assert.equal(started.confirmedState, 'ACTIVE');

    assert.deepEqual(writes, [
        'power:true',
        'trigger:pulse'
    ]);

    const stopped = await controller.setState(false);

    assert.equal(stopped.supplyOffVerified, true);

    assert.deepEqual(writes, [
        'power:true',
        'trigger:pulse',
        'power:false'
    ]);

    await controller.close();
});

test('Already active appliance receives no additional pulse', async () => {
    const { controller, writes } = fixture({
        state: { supply: true, heating: true }
    });

    const result = await controller.setState(true);

    assert.equal(result.confirmedState, 'ACTIVE');
    assert.deepEqual(writes, []);
});

test('Ambiguous powered standby receives no pulse', async () => {
    const { controller, writes } = fixture({
        state: { supply: true }
    });

    await assert.rejects(
        controller.setState(true),
        /ambiguous/
    );

    assert.deepEqual(writes, []);
});

test('Duplicate ON requests share one startup', async () => {
    const { controller, writes } = fixture();

    const first = controller.setState(true);
    const second = controller.setState(true);

    assert.equal(first, second);

    await Promise.all([first, second]);

    assert.deepEqual(writes, [
        'power:true',
        'trigger:pulse'
    ]);
});

test('OFF cancels startup before trigger pulse', async () => {
    const { controller, writes } = fixture({
        controller: { startupDelayMs: 500 }
    });

    const startup = controller.setState(true);
    const rejected = assert.rejects(startup);

    for (let i = 0; i < 100; i++) {
        if (writes.includes('power:true')) break;
        await sleep(5);
    }

    assert.ok(writes.includes('power:true'));

    const stopped = await controller.setState(false);

    await rejected;

    assert.equal(stopped.supplyOffVerified, true);

    assert.deepEqual(writes, [
        'power:true',
        'power:false'
    ]);
});

test('Uncertain pulse prevents automatic retry', async () => {
    const { controller, writes } = fixture({
        state: { pulseFails: true }
    });

    await assert.rejects(controller.setState(true));

    assert.equal(
        controller.getSnapshot().startupBlocked,
        true
    );

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, [
        'power:true',
        'trigger:pulse'
    ]);
});

test('Uncertain Main Power write prevents further startup writes', async () => {
    const { controller, writes } = fixture({
        state: { powerFails: true }
    });

    await assert.rejects(controller.setState(true));
    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, ['power:true']);
});

test('Unavailable trigger blocks startup', async () => {
    const { controller, writes } = fixture({
        state: { triggerOffline: true }
    });

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Unavailable supply blocks startup', async () => {
    const { controller, writes } = fixture({
        state: { powerOffline: true }
    });

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Missing telemetry blocks startup', async () => {
    const { controller, writes } = fixture({
        state: { invalidTelemetry: true }
    });

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Existing pulse lockout blocks startup', async () => {
    const { controller, writes } = fixture({
        state: { lockout: true }
    });

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Read-only configuration prevents startup', async () => {
    const { controller, power, writes } = fixture();

    power.rpc.allowWrites = false;

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Unauthorised shutdown produces no writes', async () => {
    const { controller, writes } = fixture({
        state: { supply: true, heating: true },
        controller: { allowShutdown: false }
    });

    await assert.rejects(controller.setState(false));

    assert.deepEqual(writes, []);
});

test('Authorised supply shutdown works with unavailable trigger', async () => {
    const { controller, writes } = fixture({
        state: {
            supply: true,
            heating: true,
            triggerOffline: true
        }
    });

    const result = await controller.setState(false);

    assert.equal(result.supplyOffVerified, true);
    assert.equal(result.confirmed, false);

    assert.deepEqual(writes, ['power:false']);
});

test('Shutdown does not clear existing trigger lockout', async () => {
    const { controller, state, writes } = fixture({
        state: {
            supply: true,
            heating: true,
            lockout: true
        }
    });

    const result = await controller.setState(false);

    assert.equal(result.supplyOffVerified, true);
    assert.equal(result.state, 'FAULT');
    assert.equal(state.lockout, true);

    assert.deepEqual(writes, ['power:false']);
});

test('Thermostat inactivity causes no automatic restart', async () => {
    const { controller, state, writes } = fixture();

    await controller.setState(true);

    state.heating = false;

    await sleep(30);

    assert.deepEqual(writes, [
        'power:true',
        'trigger:pulse'
    ]);
});

test('Controller construction and closure cause no writes', async () => {
    const { controller, writes } = fixture();

    await controller.close();

    await assert.rejects(controller.setState(true));

    assert.deepEqual(writes, []);
});

test('Pending shutdown rejects ON and coalesces duplicate OFF', async () => {
    const { controller, writes } = fixture({
        controller: { startupDelayMs: 500 }
    });
    try {
        const startup = controller.setState(true);
        const rejected = assert.rejects(startup);
        for (let i = 0; i < 100 && !writes.length; i++) await sleep(5);
        assert.deepEqual(writes, ['power:true']);
        const off = controller.setState(false);
        assert.equal(controller.setState(false), off);
        await assert.rejects(controller.setState(true), /priority/);
        await rejected;
        assert.equal((await off).supplyOffVerified, true);
        assert.deepEqual(writes, ['power:true', 'power:false']);
    } finally {
        await controller.close();
    }
});

test('Contradictory intermediate shutdown observation rejects OFF confirmation', async () => {
    const { controller, power } = fixture({
        state: { supply: true, heating: true }
    });
    const read = power.getSwitchStatus.bind(power);
    let reads = 0;
    power.getSwitchStatus = async () => {
        const status = await read();
        if (++reads === 4) return { ...status, output: true, apower: 1754.9 };
        return status;
    };
    try {
        await assert.rejects(controller.setState(false), /Contradictory/);
    } finally {
        await controller.close();
    }
});
