'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayController } = require('../src/relay-controller');

function setup(options = {}) {
    let output = false;
    let writes = 0;
    let mode = 'normal';

    const rpc = {
        async setSwitch(on, id) {
            writes++;

            if (mode === 'failure') {
                throw new Error('Communication failure');
            }

            if (mode === 'uncertain') {
                output = on;
                throw new Error('Verification unavailable');
            }

            if (mode === 'invalid') {
                return { id, output: 'unknown' };
            }

            if (mode === 'wrong-id') {
                return { id: id + 1, output: on };
            }

            if (mode !== 'mismatch') {
                output = on;
            }

            return { id, output };
        }
    };

    const controller = new RelayController({
        rpc,
        ...options
    });

    return {
        controller,
        writes: () => writes,
        output: () => output,
        setMode: value => { mode = value; }
    };
}

test('Reject invalid RPC client', () => {
    assert.throws(
        () => new RelayController({ rpc: {} }),
        /Invalid RPC client/
    );
});

test('Reject invalid switch ID', () => {
    assert.throws(
        () => setup({ switchId: -1 }),
        /Invalid switch ID/
    );
});

test('Disable relay writes by default', async () => {
    const env = setup();

    await assert.rejects(
        env.controller.setState(true),
        /Relay control is disabled/
    );

    assert.equal(env.writes(), 0);
    assert.equal(env.output(), false);
});

test('Require explicit boolean write permission', async () => {
    const env = setup({ allowWrites: 'true' });

    await assert.rejects(
        env.controller.setState(true),
        /Relay control is disabled/
    );

    assert.equal(env.writes(), 0);
});

test('Reject invalid requested relay state', async () => {
    const env = setup({ allowWrites: true });

    await assert.rejects(
        env.controller.setState('on'),
        /Relay state must be boolean/
    );

    assert.equal(env.writes(), 0);
});

test('Switch on and verify actual state', async () => {
    const env = setup({ allowWrites: true });

    const status = await env.controller.setState(true);

    assert.equal(status.output, true);
    assert.equal(env.output(), true);
    assert.equal(env.writes(), 1);
    assert.equal(env.controller.busy, false);
});

test('Switch off and verify actual state', async () => {
    const env = setup({ allowWrites: true });

    await env.controller.setState(true);

    const status = await env.controller.setState(false);

    assert.equal(status.output, false);
    assert.equal(env.output(), false);
    assert.equal(env.writes(), 2);
});

test('Reject overlapping switching commands', async () => {
    let release;
    let writes = 0;

    const pending = new Promise(resolve => {
        release = resolve;
    });

    const controller = new RelayController({
        allowWrites: true,
        rpc: {
            async setSwitch(on, id) {
                writes++;
                await pending;
                return { id, output: on };
            }
        }
    });

    const first = controller.setState(true);

    try {
        assert.equal(controller.busy, true);

        await assert.rejects(
            controller.setState(false),
            /already in progress/
        );

        assert.equal(writes, 1);

    } finally {
        release();
        await first;
    }

    assert.equal(controller.busy, false);
});

test('Reject mismatched actual relay state', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('mismatch');

    await assert.rejects(
        env.controller.setState(true),
        /does not match requested state/
    );

    assert.equal(env.writes(), 1);
    assert.equal(env.output(), false);

    assert.equal(
        env.controller.lastConfirmedStatus.output,
        false
    );
});

test('Reject invalid verification response', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('invalid');

    await assert.rejects(
        env.controller.setState(true),
        /Invalid relay verification response/
    );

    assert.equal(env.writes(), 1);
    assert.equal(env.controller.lastConfirmedStatus, null);
});

test('Reject incorrect relay identifier', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('wrong-id');

    await assert.rejects(
        env.controller.setState(true),
        /Invalid relay verification response/
    );

    assert.equal(env.writes(), 1);
});

test('Never automatically retry failed commands', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('failure');

    await assert.rejects(
        env.controller.setState(true),
        /Communication failure/
    );

    assert.equal(env.writes(), 1);
    assert.equal(env.controller.busy, false);
    assert.equal(env.controller.lastConfirmedStatus, null);
});

test('Handle uncertain switching outcome without retry', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('uncertain');

    await assert.rejects(
        env.controller.setState(true),
        /Verification unavailable/
    );

    assert.equal(env.output(), true);
    assert.equal(env.writes(), 1);
    assert.equal(env.controller.lastConfirmedStatus, null);
    assert.equal(env.controller.busy, false);
});

test('Recover after a failed operation', async () => {
    const env = setup({ allowWrites: true });

    env.setMode('failure');

    await assert.rejects(
        env.controller.setState(true)
    );

    env.setMode('normal');

    const status = await env.controller.setState(false);

    assert.equal(status.output, false);
    assert.equal(env.controller.lastError, null);
    assert.equal(env.writes(), 2);
});

test('Maintain independent relay control', async () => {
    const main = setup({ allowWrites: true });
    const heat = setup({ allowWrites: true });

    await main.controller.setState(true);

    assert.equal(main.output(), true);
    assert.equal(heat.output(), false);
    assert.equal(heat.writes(), 0);

    await heat.controller.setState(true);
    await main.controller.setState(false);

    assert.equal(main.output(), false);
    assert.equal(heat.output(), true);
    assert.equal(heat.writes(), 1);
});

test('Return accurate controller snapshot', async () => {
    const env = setup({ allowWrites: true });

    await env.controller.setState(true);

    const snapshot = env.controller.getSnapshot();

    assert.equal(snapshot.allowWrites, true);
    assert.equal(snapshot.busy, false);
    assert.equal(snapshot.lastConfirmedStatus.output, true);
    assert.equal(snapshot.lastError, null);
});
