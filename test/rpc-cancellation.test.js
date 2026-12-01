'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ShellyRPC } = require('../src/shelly-rpc');

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function response(result) {
    return new Response(JSON.stringify({id: 1, result}));
}

test('RPC cancellation behind pending read prevents Switch.Set', async t => {
    const entered = deferred(), release = deferred();
    const methods = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const {method} = JSON.parse(options.body);
        methods.push(method);
        entered.resolve();
        await release.promise;
        return response({id: 0, output: false});
    });
    const rpc = new ShellyRPC({host: '127.0.0.1', allowWrites: true});
    t.after(() => rpc.close());
    const read = rpc.getSwitchStatus();
    await entered.promise;
    const cancel = new AbortController();
    const rejected = assert.rejects(rpc.setSwitch(true, 0, cancel.signal));
    cancel.abort();
    release.resolve();
    await read;
    await rejected;
    assert.deepEqual(methods, ['Switch.GetStatus']);
});

test('RPC cancellation after dispatch retains acknowledgement and status read', async t => {
    const entered = deferred(), release = deferred();
    const methods = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const {method} = JSON.parse(options.body);
        methods.push(method);
        if (method === 'Switch.Set') {
            entered.resolve();
            await release.promise;
            assert.equal(options.signal.aborted, false);
            return response({was_on: false});
        }
        return response({id: 0, output: true});
    });
    const rpc = new ShellyRPC({host: '127.0.0.1', allowWrites: true});
    t.after(() => rpc.close());
    const cancel = new AbortController();
    const pending = rpc.setSwitch(true, 0, cancel.signal);
    await entered.promise;
    cancel.abort();
    release.resolve();
    assert.equal((await pending).output, true);
    assert.deepEqual(methods, ['Switch.Set', 'Switch.GetStatus']);
});
