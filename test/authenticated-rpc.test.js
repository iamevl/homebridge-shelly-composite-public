'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { ShellyRPC } = require('../src/shelly-rpc');

const password = 'fictional-password';
const realm = 'mock-shelly';

const hash = value =>
    createHash('sha256')
        .update(value)
        .digest('hex');

async function setup(t, options = {}) {
    let pulseTimer = null;

    const state = {
        nonce: 'mock-nonce-1',
        requests: [],
        counters: [],
        nonceCounters: new Map(),
        replayRejections: 0,
        lastAuthorization: null,
        writes: 0,
        relay: false,
        rejectWrite: false,
        bypassAuthentication: false,
        malformedResponse: false,
        throttle: false,
        throttleAuthenticated: false,
        throttleWrite: false,
        uncertainWrite: false
    };

    const server = http.createServer(async (req, res) => {
        let body = '';

        for await (const chunk of req) {
            body += chunk;
        }

        const rpc = JSON.parse(body);
        const authorization = req.headers.authorization;

        state.requests.push({
            method: rpc.method,
            authenticated: Boolean(authorization)
        });

        res.setHeader(
            'Content-Type',
            'application/json'
        );

        function challenge() {
            res.writeHead(401, {
                'WWW-Authenticate':
                    `Digest realm="${realm}", ` +
                    `nonce="${state.nonce}", ` +
                    'algorithm=SHA-256, qop="auth"'
            });

            res.end('{}');
        }

        if (state.throttle ||
            (state.throttleAuthenticated && authorization) ||
            (state.throttleWrite && rpc.method === 'Switch.Set')) {
            res.writeHead(429, {
                'Retry-After': '120'
            });

            return res.end('{}');
        }

        if (state.malformedResponse) {
            return res.end('fictional-sensitive-response');
        }

        if (state.bypassAuthentication &&
            rpc.method === 'Switch.GetStatus') {
            return res.end(JSON.stringify({
                id: rpc.id,
                result: {
                    id: rpc.params.id,
                    output: state.relay
                }
            }));
        }

        if (!authorization) {
            return challenge();
        }

        const fields = Object.fromEntries(
            [...authorization.matchAll(
                /(\w+)=(?:"([^"]*)"|([^,\s]+))/g
            )].map(match => [
                match[1],
                match[2] ?? match[3]
            ])
        );

        const expected = hash([
            hash(`admin:${realm}:${password}`),
            state.nonce,
            fields.nc,
            fields.cnonce,
            'auth',
            hash('POST:/rpc')
        ].join(':'));

        if (fields.username !== 'admin' ||
            fields.realm !== realm ||
            fields.nonce !== state.nonce ||
            fields.uri !== '/rpc' ||
            fields.algorithm !== 'SHA-256' ||
            fields.qop !== 'auth' ||
            fields.response !== expected) {
            return challenge();
        }

        if (!/^[a-f0-9]{8}$/i.test(fields.nc || '') ||
            !/^[a-f0-9]+$/i.test(fields.cnonce || '')) {
            return challenge();
        }

        const sessionKey = JSON.stringify([
            fields.username,
            fields.nonce,
            fields.cnonce
        ]);

        const counter = Number.parseInt(fields.nc, 16);

        const previousCounter =
            state.nonceCounters.get(sessionKey) ?? 0;

        if (counter <= previousCounter) {
            state.replayRejections++;
            return challenge();
        }

        state.nonceCounters.set(sessionKey, counter);
        state.lastAuthorization = authorization;
        state.counters.push(fields.nc);

        let result;

        switch (rpc.method) {
            case 'Shelly.GetDeviceInfo':
                result = {
                    id: 'mock-shelly',
                    gen: 4,
                    auth_en: true
                };
                break;

            case 'WiFi.GetStatus':
                result = {
                    status: 'got ip',
                    rssi: -65
                };
                break;

            case 'Switch.GetStatus':
                result = {
                    id: rpc.params.id,
                    output: state.relay
                };
                break;

            case 'Switch.Set':
                if (state.rejectWrite) {
                    return challenge();
                }

                const wasOn = state.relay;

                state.writes++;
                state.relay = rpc.params.on;

                clearTimeout(pulseTimer);

                if (typeof rpc.params.toggle_after === 'number') {
                    pulseTimer = setTimeout(() => {
                        state.relay = !rpc.params.on;
                    }, rpc.params.toggle_after * 1000);
                }

                if (state.uncertainWrite) {
                    return req.socket.destroy();
                }

                result = typeof rpc.params.toggle_after === 'number'
                    ? { was_on: wasOn }
                    : {};
                break;

            default:
                res.writeHead(400);
                return res.end('{}');
        }

        res.end(JSON.stringify({
            id: rpc.id,
            result
        }));
    });

    await new Promise(resolve =>
        server.listen(0, '127.0.0.1', resolve)
    );

    t.after(async () => {
        clearTimeout(pulseTimer);
        server.closeAllConnections();

        await new Promise(resolve =>
            server.close(resolve)
        );
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        port: server.address().port,
        password,
        ...options
    });

    return { client, state };
}

test('Negotiate authentication on initial read', async t => {
    const { client, state } = await setup(t);

    const status = await client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(state.requests.length, 2);

    assert.deepEqual(
        state.requests.map(r => r.authenticated),
        [false, true]
    );

    assert.equal(state.writes, 0);
});

test('Reuse cached authentication on subsequent reads', async t => {
    const { client, state } = await setup(t);

    await client.getSwitchStatus();
    await client.getWiFiStatus();

    assert.equal(state.requests.length, 3);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000002'
    ]);
});

test('Recover when server replaces authentication nonce', async t => {
    const { client, state } = await setup(t);

    await client.getSwitchStatus();

    state.nonce = 'mock-nonce-2';

    const status = await client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(state.requests.length, 4);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000001'
    ]);
});

test('Reject missing credentials without retry', async t => {
    const { client, state } = await setup(t, {
        password: undefined
    });

    await assert.rejects(
        client.getSwitchStatus(),
        /authentication required/
    );

    assert.equal(state.requests.length, 1);
    assert.equal(state.writes, 0);
});

test('Reject incorrect credentials and suspend requests', async t => {
    const { client, state } = await setup(t, {
        password: 'incorrect-fictional-password'
    });

    await assert.rejects(
        client.getSwitchStatus(),
        /authentication failed/
    );

    assert.equal(state.requests.length, 2);

    await assert.rejects(
        client.getSwitchStatus(),
        /temporarily suspended/
    );

    assert.equal(state.requests.length, 2);
});

test('Authentication does not grant relay write permission', async t => {
    const { client, state } = await setup(t);

    await assert.rejects(
        client.setSwitch(true),
        /Relay control is disabled/
    );

    assert.equal(state.requests.length, 0);
    assert.equal(state.writes, 0);
});

test('Authenticate using read before initial relay write', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    const status = await client.setSwitch(true);

    assert.equal(status.output, true);
    assert.equal(state.writes, 1);

    assert.deepEqual(
        state.requests.map(r => r.method),
        [
            'Switch.GetStatus',
            'Switch.GetStatus',
            'Switch.Set',
            'Switch.GetStatus'
        ]
    );
});

test('Never repeat authentication-rejected relay write', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.rejectWrite = true;

    await assert.rejects(
        client.setSwitch(true),
        /write not retried/
    );

    assert.equal(state.writes, 0);

    assert.equal(
        state.requests.filter(
            r => r.method === 'Switch.Set'
        ).length,
        1
    );

    assert.equal(state.relay, false);
});

test('Never repeat relay write after uncertain outcome', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.uncertainWrite = true;

    await assert.rejects(client.setSwitch(true));

    assert.equal(state.writes, 1);

    const recovered = await client.getSwitchStatus();

    assert.equal(recovered.output, true);

    assert.equal(
        state.requests.filter(
            r => r.method === 'Switch.Set'
        ).length,
        1
    );
});

test('Serialise concurrent authenticated reads', async t => {
    const { client, state } = await setup(t);

    await Promise.all([
        client.getSwitchStatus(),
        client.getWiFiStatus(),
        client.getDeviceInfo()
    ]);

    assert.equal(state.requests.length, 4);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000002',
        '00000003'
    ]);
});

test('Keep configured password out of client diagnostics', async t => {
    const { client } = await setup(t);

    await client.getSwitchStatus();

    assert.ok(
        !JSON.stringify(client).includes(password)
    );

    assert.ok(
        !require('node:util')
            .inspect(client, { showHidden: true })
            .includes(password)
    );
});

test('Suspend requests following HTTP 429', async t => {
    const { client, state } = await setup(t);

    state.throttle = true;

    await assert.rejects(
        client.getSwitchStatus(),
        /HTTP 429/
    );

    assert.equal(state.requests.length, 1);

    await assert.rejects(
        client.getSwitchStatus(),
        /temporarily suspended/
    );

    assert.equal(state.requests.length, 1);
});

test('Respect throttle during authentication negotiation', async t => {
    const { client, state } = await setup(t);

    state.throttleAuthenticated = true;

    await assert.rejects(
        client.getSwitchStatus(),
        /HTTP 429/
    );

    assert.equal(state.requests.length, 2);

    await assert.rejects(
        client.getSwitchStatus(),
        /temporarily suspended/
    );

    assert.equal(state.requests.length, 2);
});

test('Never repeat throttled relay write', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.throttleWrite = true;

    await assert.rejects(
        client.setSwitch(true),
        /HTTP 429/
    );

    assert.equal(state.writes, 0);

    assert.equal(
        state.requests.filter(
            r => r.method === 'Switch.Set'
        ).length,
        1
    );

    const requestCount = state.requests.length;

    await assert.rejects(
        client.getSwitchStatus(),
        /temporarily suspended/
    );

    assert.equal(state.requests.length, requestCount);
});

test('Block relay write when configured authentication is not established', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    state.bypassAuthentication = true;

    await assert.rejects(
        client.setSwitch(true),
        /Authentication not established; write blocked/
    );

    assert.equal(state.writes, 0);
    assert.equal(state.requests.length, 1);

    assert.equal(
        state.requests[0].method,
        'Switch.GetStatus'
    );
});

test('Sanitise malformed authenticated device response', async t => {
    const { client, state } = await setup(t);

    await client.getSwitchStatus();

    state.malformedResponse = true;

    await assert.rejects(
        client.getSwitchStatus(),
        error => {
            assert.match(
                error.message,
                /Invalid JSON RPC response/
            );

            assert.ok(
                !error.message.includes(
                    'fictional-sensitive-response'
                )
            );

            return true;
        }
    );
});

test('Share timeout signal across authentication and write preflight', async t => {
    const signals = [];
    const methods = [];

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(
            new URL(url).hostname,
            '127.0.0.1'
        );

        const rpc = JSON.parse(options.body);

        signals.push(options.signal);
        methods.push(rpc.method);

        if (!options.headers.Authorization) {
            return new Response('{}', {
                status: 401,
                headers: {
                    'WWW-Authenticate':
                        'Digest realm="mock-shelly", ' +
                        'nonce="timeout-nonce", ' +
                        'algorithm=SHA-256, qop="auth"'
                }
            });
        }

        return new Response(JSON.stringify({
            id: rpc.id,
            result: rpc.method === 'Switch.Set'
                ? {}
                : { id: rpc.params.id, output: true }
        }), {
            status: 200
        });
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        password,
        allowWrites: true
    });

    await client.setSwitch(true);

    assert.deepEqual(methods, [
        'Switch.GetStatus',
        'Switch.GetStatus',
        'Switch.Set',
        'Switch.GetStatus'
    ]);

    assert.equal(signals[0], signals[1]);
    assert.equal(signals[1], signals[2]);

    // Post-write confirmation has its own timeout.
    assert.notEqual(signals[2], signals[3]);
});

test('Reject RPC operations after client closure', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    client.close();

    await assert.rejects(
        client.getSwitchStatus(),
        /RPC client is closed/
    );

    await assert.rejects(
        client.setSwitch(true),
        /RPC client is closed/
    );

    assert.equal(state.requests.length, 0);
    assert.equal(state.writes, 0);
});

test('Prevent relay write after closure during authentication', async t => {
    const methods = [];

    let started;
    let release;

    const entered = new Promise(resolve => {
        started = resolve;
    });

    const pending = new Promise(resolve => {
        release = resolve;
    });

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(
            new URL(url).hostname,
            '127.0.0.1'
        );

        const rpc = JSON.parse(options.body);

        methods.push(rpc.method);

        assert.equal(rpc.method, 'Switch.GetStatus');

        if (!options.headers.Authorization) {
            return new Response('{}', {
                status: 401,
                headers: {
                    'WWW-Authenticate':
                        'Digest realm="mock-shelly", ' +
                        'nonce="shutdown-nonce", ' +
                        'algorithm=SHA-256, qop="auth"'
                }
            });
        }

        started(options.signal);

        await pending;

        return new Response(JSON.stringify({
            id: rpc.id,
            result: {
                id: rpc.params.id,
                output: false
            }
        }), {
            status: 200
        });
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        password,
        allowWrites: true
    });

    const operation = client.setSwitch(true);

    const rejected = assert.rejects(
        operation,
        /RPC client is closed/
    );

    const signal = await entered;

    client.close();

    assert.equal(signal.aborted, true);

    release();

    await rejected;

    assert.deepEqual(methods, [
        'Switch.GetStatus',
        'Switch.GetStatus'
    ]);
});

test('Closing one authenticated client preserves another', async t => {
    const first = await setup(t);
    const second = await setup(t);

    await first.client.getSwitchStatus();
    await second.client.getSwitchStatus();

    first.client.close();
    first.client.close();

    await assert.rejects(
        first.client.getSwitchStatus(),
        /RPC client is closed/
    );

    const status = await second.client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(second.state.requests.length, 3);
});

test('Reject replayed authentication header before relay execution', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    const response = await fetch(client.baseUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: state.lastAuthorization
        },
        body: JSON.stringify({
            id: 1,
            method: 'Switch.Set',
            params: {
                id: 0,
                on: true
            }
        })
    });

    assert.equal(response.status, 401);

    await response.body?.cancel();

    assert.equal(state.replayRejections, 1);
    assert.equal(state.writes, 0);
    assert.equal(state.relay, false);
});

test('Continue legitimate communication following rejected replay', async t => {
    const { client, state } = await setup(t);

    await client.getSwitchStatus();

    const response = await fetch(client.baseUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: state.lastAuthorization
        },
        body: JSON.stringify({
            id: 1,
            method: 'Switch.GetStatus',
            params: { id: 0 }
        })
    });

    assert.equal(response.status, 401);

    await response.body?.cancel();

    const status = await client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(state.replayRejections, 1);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000002'
    ]);
});

test('Maintain unique counters across authenticated switching', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    const enabled = await client.setSwitch(true);
    const disabled = await client.setSwitch(false);

    assert.equal(enabled.output, true);
    assert.equal(disabled.output, false);

    assert.equal(state.writes, 2);
    assert.equal(state.replayRejections, 0);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000002',
        '00000003',
        '00000004',
        '00000005'
    ]);
});

test('Accept independent authentication sessions on same device', async t => {
    const { client, state } = await setup(t);

    const second = new ShellyRPC({
        host: client.host,
        port: client.port,
        password
    });

    await client.getSwitchStatus();
    await second.getSwitchStatus();

    await client.getSwitchStatus();
    await second.getSwitchStatus();

    assert.equal(state.nonceCounters.size, 2);
    assert.equal(state.replayRejections, 0);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000001',
        '00000002',
        '00000002'
    ]);
});


for (const closeOn of [1, 2]) {
    test(`Reject closure during HTTP 401 response cancellation ${closeOn}`, async t => {
        const methods = [];
        const authentication = [];
        let cancellations = 0;

        const client = new ShellyRPC({
            host: '127.0.0.1',
            password,
            allowWrites: true
        });

        t.after(() => client.close());

        t.mock.method(globalThis, 'fetch', async (url, options) => {
            assert.equal(
                new URL(url).hostname,
                '127.0.0.1'
            );

            const rpc = JSON.parse(options.body);

            methods.push(rpc.method);
            authentication.push(
                Boolean(options.headers.Authorization)
            );

            assert.equal(rpc.method, 'Switch.GetStatus');

            return {
                status: 401,
                headers: new Headers({
                    'WWW-Authenticate':
                        'Digest realm="mock-shelly", ' +
                        'nonce="closure-regression-nonce", ' +
                        'algorithm=SHA-256, qop="auth"'
                }),
                body: {
                    async cancel() {
                        cancellations++;

                        if (cancellations === closeOn) {
                            client.close();

                            assert.equal(
                                options.signal.aborted,
                                true
                            );
                        }
                    }
                }
            };
        });

        await assert.rejects(
            client.setSwitch(true),
            /RPC client is closed/
        );

        assert.equal(cancellations, closeOn);
        assert.equal(methods.length, closeOn);

        assert.deepEqual(
            authentication,
            closeOn === 1 ? [false] : [false, true]
        );

        await assert.rejects(
            client.getSwitchStatus(),
            /RPC client is closed/
        );

        await assert.rejects(
            client.setSwitch(true),
            /RPC client is closed/
        );

        assert.equal(methods.length, closeOn);

        assert.ok(
            methods.every(
                method => method === 'Switch.GetStatus'
            )
        );
    });
}

async function waitForAuthenticatedPulseRelease(state) {
    const deadline = Date.now() + 2000;

    while (state.relay && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }

    assert.equal(state.relay, false);
}

function pulseWriteAttempts(state) {
    return state.requests.filter(
        request => request.method === 'Switch.Set'
    );
}

test('Authenticate before initial timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    const result = await client.pulseSwitch(100);

    assert.deepEqual(result, {
        acknowledged: true,
        wasOn: false,
        durationMs: 100
    });

    assert.deepEqual(state.requests, [
        {
            method: 'Switch.GetStatus',
            authenticated: false
        },
        {
            method: 'Switch.GetStatus',
            authenticated: true
        },
        {
            method: 'Switch.Set',
            authenticated: true
        }
    ]);

    assert.equal(state.writes, 1);

    await waitForAuthenticatedPulseRelease(state);

    assert.equal(state.requests.length, 3);
});

test('Reuse authenticated session for timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();
    await client.pulseSwitch(100);

    assert.deepEqual(state.counters, [
        '00000001',
        '00000002'
    ]);

    assert.equal(state.writes, 1);
    assert.equal(state.replayRejections, 0);

    await waitForAuthenticatedPulseRelease(state);
});

test('Incorrect credentials prevent timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true,
        password: 'incorrect-fictional-password'
    });

    await assert.rejects(
        client.pulseSwitch(100),
        /authentication failed/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 0);
    assert.equal(state.relay, false);
});

test('Missing credentials cannot execute authenticated pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true,
        password: undefined
    });

    await assert.rejects(
        client.pulseSwitch(100),
        /write not retried/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 1);
    assert.equal(state.relay, false);
});

test('Authentication does not grant timed pulse permission', async t => {
    const { client, state } = await setup(t);

    await assert.rejects(
        client.pulseSwitch(100),
        /Relay control is disabled/
    );

    assert.equal(state.requests.length, 0);
    assert.equal(state.writes, 0);
});

test('Never retry authentication-rejected timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.rejectWrite = true;

    await assert.rejects(
        client.pulseSwitch(100),
        /write not retried/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 1);
    assert.equal(state.relay, false);
});

test('Never retry throttled timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.throttleWrite = true;

    await assert.rejects(
        client.pulseSwitch(100),
        /HTTP 429/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 1);

    const count = state.requests.length;

    await assert.rejects(
        client.getSwitchStatus(),
        /temporarily suspended/
    );

    assert.equal(state.requests.length, count);
});

test('Block pulse when authentication is not established', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    state.bypassAuthentication = true;

    await assert.rejects(
        client.pulseSwitch(100),
        /Authentication not established; write blocked/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 0);
    assert.equal(state.requests.length, 1);
});

test('Uncertain authenticated pulse is never repeated', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.uncertainWrite = true;

    await assert.rejects(
        client.pulseSwitch(100)
    );

    assert.equal(state.writes, 1);

    await waitForAuthenticatedPulseRelease(state);

    const status = await client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(pulseWriteAttempts(state).length, 1);
});

test('Authenticated pulse releases after client closure', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.pulseSwitch(250);

    const count = state.requests.length;

    client.close();

    await waitForAuthenticatedPulseRelease(state);

    assert.equal(state.writes, 1);
    assert.equal(state.requests.length, count);
});

test('Nonce rotation does not cause timed pulse retransmission', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    await client.getSwitchStatus();

    state.nonce = 'mock-nonce-2';

    await assert.rejects(
        client.pulseSwitch(100),
        /write not retried/
    );

    assert.equal(state.writes, 0);
    assert.equal(pulseWriteAttempts(state).length, 1);

    const status = await client.getSwitchStatus();

    assert.equal(status.output, false);
    assert.equal(pulseWriteAttempts(state).length, 1);
});

test('Closed authenticated client cannot transmit timed pulse', async t => {
    const { client, state } = await setup(t, {
        allowWrites: true
    });

    client.close();

    await assert.rejects(
        client.pulseSwitch(100),
        /RPC client is closed/
    );

    assert.equal(state.requests.length, 0);
    assert.equal(state.writes, 0);
});

test('Prevent timed pulse after closure during authentication', async t => {
    const methods = [];

    let started;
    let release;

    const entered = new Promise(resolve => {
        started = resolve;
    });

    const pending = new Promise(resolve => {
        release = resolve;
    });

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(
            new URL(url).hostname,
            '127.0.0.1'
        );

        const rpc = JSON.parse(options.body);

        methods.push(rpc.method);

        assert.equal(rpc.method, 'Switch.GetStatus');

        if (!options.headers.Authorization) {
            return new Response('{}', {
                status: 401,
                headers: {
                    'WWW-Authenticate':
                        'Digest realm="mock-shelly", ' +
                        'nonce="shutdown-nonce", ' +
                        'algorithm=SHA-256, qop="auth"'
                }
            });
        }

        started(options.signal);

        await pending;

        return new Response(JSON.stringify({
            id: rpc.id,
            result: {
                id: rpc.params.id,
                output: false
            }
        }), {
            status: 200
        });
    });

    const client = new ShellyRPC({
        host: '127.0.0.1',
        password,
        allowWrites: true
    });

    const operation = client.pulseSwitch(500);

    const rejected = assert.rejects(
        operation,
        /RPC client is closed/
    );

    const signal = await entered;

    client.close();

    assert.equal(signal.aborted, true);

    release();

    await rejected;

    assert.deepEqual(methods, [
        'Switch.GetStatus',
        'Switch.GetStatus'
    ]);
});

for (const closeOn of [1, 2]) {
    test(`Reject timed pulse closure during HTTP 401 response cancellation ${closeOn}`, async t => {
        const methods = [];
        const authentication = [];
        let cancellations = 0;

        const client = new ShellyRPC({
            host: '127.0.0.1',
            password,
            allowWrites: true
        });

        t.after(() => client.close());

        t.mock.method(globalThis, 'fetch', async (url, options) => {
            assert.equal(
                new URL(url).hostname,
                '127.0.0.1'
            );

            const rpc = JSON.parse(options.body);

            methods.push(rpc.method);
            authentication.push(
                Boolean(options.headers.Authorization)
            );

            assert.equal(rpc.method, 'Switch.GetStatus');

            return {
                status: 401,
                headers: new Headers({
                    'WWW-Authenticate':
                        'Digest realm="mock-shelly", ' +
                        'nonce="closure-regression-nonce", ' +
                        'algorithm=SHA-256, qop="auth"'
                }),
                body: {
                    async cancel() {
                        cancellations++;

                        if (cancellations === closeOn) {
                            client.close();

                            assert.equal(
                                options.signal.aborted,
                                true
                            );
                        }
                    }
                }
            };
        });

        await assert.rejects(
            client.pulseSwitch(500),
            /RPC client is closed/
        );

        assert.equal(cancellations, closeOn);
        assert.equal(methods.length, closeOn);

        assert.deepEqual(
            authentication,
            closeOn === 1 ? [false] : [false, true]
        );

        await assert.rejects(
            client.getSwitchStatus(),
            /RPC client is closed/
        );

        await assert.rejects(
            client.pulseSwitch(500),
            /RPC client is closed/
        );

        assert.equal(methods.length, closeOn);

        assert.ok(
            methods.every(
                method => method === 'Switch.GetStatus'
            )
        );
    });
}
