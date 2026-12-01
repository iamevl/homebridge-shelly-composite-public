'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { ShellyRPC } = require('../src/shelly-rpc');

async function fixture(t, options = {}) {
    let relay = options.initialOn === true;
    let timer = null;
    const requests = [];

    const server = http.createServer(async (req, res) => {
        let body = '';

        for await (const chunk of req) {
            body += chunk;
        }

        const rpc = JSON.parse(body);

        requests.push(rpc);

        res.setHeader('Content-Type', 'application/json');

        const respond = result => res.end(
            JSON.stringify({ id: rpc.id, result })
        );

        if (rpc.method === 'Switch.GetStatus') {
            return respond({
                id: rpc.params.id,
                output: relay
            });
        }

        if (rpc.method !== 'Switch.Set') {
            return res.end(JSON.stringify({
                id: rpc.id,
                error: {
                    code: -32601,
                    message: 'Unexpected method'
                }
            }));
        }

        if (options.mode === 'unauthorised') {
            res.writeHead(401);
            return res.end('{}');
        }

        if (options.mode === 'throttled') {
            res.writeHead(429, { 'Retry-After': '30' });
            return res.end('{}');
        }

        if (options.mode === 'http-error') {
            res.writeHead(503);
            return res.end('{}');
        }

        const wasOn = relay;

        relay = rpc.params.on;

        clearTimeout(timer);

        if (typeof rpc.params.toggle_after === 'number') {
            timer = setTimeout(() => {
                relay = !rpc.params.on;
            }, rpc.params.toggle_after * 1000);
        }

        if (options.mode === 'lost-response') {
            return req.socket.destroy();
        }

        if (options.mode === 'malformed') {
            return respond({ was_on: 'false' });
        }

        if (options.mode === 'missing-ack') {
            return respond({});
        }

        if (options.mode === 'null-ack') {
            return respond(null);
        }

        return respond({ was_on: wasOn });
    });

    await new Promise(resolve => {
        server.listen(0, '127.0.0.1', resolve);
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        port: server.address().port,
        timeout: 1000,
        allowWrites: options.allowWrites !== false
    });

    t.after(async () => {
        client.close();
        clearTimeout(timer);
        server.closeAllConnections();

        await new Promise(resolve => {
            server.close(resolve);
        });
    });

    return {
        client,
        requests,
        relayState: () => relay,
        writes: () => requests.filter(
            request => request.method === 'Switch.Set'
        )
    };
}

async function waitForRelease(f, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;

    while (f.relayState() && Date.now() < deadline) {
        await delay(20);
    }

    assert.equal(f.relayState(), false);
}

test('Pulse sends correct RPC parameters', async t => {
    const f = await fixture(t);

    const result = await f.client.pulseSwitch(500, 0);

    assert.deepEqual(f.writes(), [{
        id: 1,
        method: 'Switch.Set',
        params: {
            id: 0,
            on: true,
            toggle_after: 0.5
        }
    }]);

    assert.deepEqual(result, {
        acknowledged: true,
        wasOn: false,
        durationMs: 500
    });
});

test('Pulse acknowledgement does not require status read', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(100);

    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].method, 'Switch.Set');
});

test('Pulse supports explicit relay channel', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(250, 1);

    assert.equal(f.writes()[0].params.id, 1);
    assert.equal(f.writes()[0].params.toggle_after, 0.25);
});

test('Pulse supports minimum duration', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(100);

    assert.equal(f.writes()[0].params.toggle_after, 0.1);
});

test('Pulse supports maximum duration', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(5000);

    assert.equal(f.writes()[0].params.toggle_after, 5);
});

test('Read-only client blocks pulse without network access', async t => {
    const f = await fixture(t, { allowWrites: false });

    await assert.rejects(
        f.client.pulseSwitch(500),
        /Relay control is disabled/
    );

    assert.equal(f.requests.length, 0);
    assert.equal(f.relayState(), false);
});

test('Invalid pulse durations blocked before network access', async t => {
    const f = await fixture(t);

    for (const value of [
        undefined, null, true, false,
        '500', {}, [], NaN, Infinity,
        -1, 0, 99, 100.5, 5001
    ]) {
        await assert.rejects(
            f.client.pulseSwitch(value),
            /Invalid pulse duration/
        );
    }

    assert.equal(f.requests.length, 0);
});

test('Invalid relay channels blocked before network access', async t => {
    const f = await fixture(t);

    for (const value of [-1, 0.5, '0', null, NaN]) {
        await assert.rejects(
            f.client.pulseSwitch(500, value),
            /Invalid switch ID/
        );
    }

    assert.equal(f.requests.length, 0);
});

for (const mode of ['malformed', 'missing-ack', 'null-ack']) {
    test(`Reject ${mode} without retransmission`, async t => {
        const f = await fixture(t, { mode });

        await assert.rejects(
            f.client.pulseSwitch(100),
            /Invalid pulse acknowledgement/
        );

        assert.equal(f.writes().length, 1);

        await waitForRelease(f);
    });
}

test('Unexpected prior ON state is reported without retry', async t => {
    const f = await fixture(t, { initialOn: true });

    await assert.rejects(
        f.client.pulseSwitch(100),
        /Trigger was already ON/
    );

    assert.equal(f.writes().length, 1);

    await waitForRelease(f);
});

test('Authentication rejection does not retry pulse', async t => {
    const f = await fixture(t, { mode: 'unauthorised' });

    await assert.rejects(
        f.client.pulseSwitch(500),
        /write not retried/
    );

    assert.equal(f.writes().length, 1);
    assert.equal(f.relayState(), false);
});

test('Throttling does not retry pulse', async t => {
    const f = await fixture(t, { mode: 'throttled' });

    await assert.rejects(
        f.client.pulseSwitch(500),
        /HTTP 429/
    );

    assert.equal(f.writes().length, 1);
    assert.equal(f.relayState(), false);
});

test('HTTP failure does not retry pulse', async t => {
    const f = await fixture(t, { mode: 'http-error' });

    await assert.rejects(
        f.client.pulseSwitch(500),
        /HTTP 503/
    );

    assert.equal(f.writes().length, 1);
});

test('Lost response does not retransmit executed pulse', async t => {
    const f = await fixture(t, { mode: 'lost-response' });

    await assert.rejects(
        f.client.pulseSwitch(100)
    );

    assert.equal(f.writes().length, 1);

    await waitForRelease(f);
});

test('Simulated device releases without further commands', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(100);

    await waitForRelease(f);

    assert.equal(f.requests.length, 1);
});

test('Simulated release continues after client closure', async t => {
    const f = await fixture(t);

    await f.client.pulseSwitch(250);

    f.client.close();

    await waitForRelease(f);

    assert.equal(f.requests.length, 1);
});

test('Closed client cannot transmit pulse', async t => {
    const f = await fixture(t);

    f.client.close();

    await assert.rejects(
        f.client.pulseSwitch(500),
        /RPC client is closed/
    );

    assert.equal(f.requests.length, 0);
});

test('Persistent switching remains unchanged', async t => {
    const f = await fixture(t);

    const on = await f.client.setSwitch(true);

    assert.equal(on.output, true);
    assert.deepEqual(f.writes()[0].params, {
        id: 0,
        on: true
    });

    const off = await f.client.setSwitch(false);

    assert.equal(off.output, false);
    assert.deepEqual(f.writes()[1].params, {
        id: 0,
        on: false
    });
});
