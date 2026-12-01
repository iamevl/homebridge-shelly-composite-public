'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { RelayCoordinator } = require('../src/relay-coordinator');

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

test('already cancelled relay write never dispatches', async () => {
    let writes = 0;
    const relay = new RelayCoordinator({rpc: {
        getSwitchStatus: async () => ({id: 0, output: false}),
        setSwitch: async () => { writes++; }
    }});
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(relay.setSwitch(true, 0, controller.signal));
    assert.equal(writes, 0);
    assert.equal(relay.writePending, false);
});

test('cancellation while identity verification is pending prevents dispatch', async () => {
    const entered = deferred();
    const release = deferred();
    let writes = 0;
    const relay = new RelayCoordinator({
        rpc: {
            getSwitchStatus: async () => ({id: 0, output: false}),
            setSwitch: async () => { writes++; }
        },
        identityGuard: {verify: async () => {
            entered.resolve();
            await release.promise;
        }}
    });
    const controller = new AbortController();
    const pending = relay.setSwitch(true, 0, controller.signal);
    const rejected = assert.rejects(pending);
    await entered.promise;
    controller.abort();
    release.resolve();
    await rejected;
    assert.equal(writes, 0);
    assert.equal(relay.writePending, false);
});

test('queued write cancelled behind status read never dispatches', async () => {
    const entered = deferred();
    const release = deferred();
    let writes = 0;
    const relay = new RelayCoordinator({rpc: {
        getSwitchStatus: async () => {
            entered.resolve();
            await release.promise;
            return {id: 0, output: false};
        },
        setSwitch: async () => { writes++; }
    }});
    const read = relay.getSwitchStatus();
    await entered.promise;
    const controller = new AbortController();
    const rejected = assert.rejects(relay.setSwitch(true, 0, controller.signal));
    controller.abort();
    release.resolve();
    await read;
    await rejected;
    assert.equal(writes, 0);
    assert.equal(relay.writePending, false);
});

test('dispatched failure reconciles without retransmission despite cancellation', async () => {
    const entered = deferred();
    const release = deferred();
    const controller = new AbortController();
    let writes = 0;
    let reads = 0;
    const relay = new RelayCoordinator({rpc: {
        getSwitchStatus: async () => {
            reads++;
            return {id: 0, output: true};
        },
        setSwitch: async (on, id, signal) => {
            assert.equal(signal, controller.signal);
            writes++;
            entered.resolve();
            await release.promise;
            throw new Error('Uncertain delivery');
        }
    }});
    const rejected = assert.rejects(relay.setSwitch(true, 0, controller.signal), /Uncertain delivery/);
    await entered.promise;
    controller.abort();
    release.resolve();
    await rejected;
    assert.equal(writes, 1);
    assert.equal(reads, 1);
    assert.equal(relay.getSnapshot().lastStatus.output, true);
    assert.equal(relay.writePending, false);
});
