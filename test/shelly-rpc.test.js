'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { ShellyRPC } = require('../src/shelly-rpc');

let server;
let port;
let relay = false;
let writes = 0;
let mode = 'normal';

before(async () => {
    server = http.createServer(async (req, res) => {
        let body = '';

        for await (const chunk of req) {
            body += chunk;
        }

        const rpc = JSON.parse(body);

        res.setHeader('Content-Type', 'application/json');

        if (mode === 'timeout') {
            return;
        }

        if (mode === 'http-error') {
            res.writeHead(503);
            return res.end('{}');
        }

        if (mode === 'invalid-json') {
            return res.end('invalid JSON');
        }

        if (mode === 'rpc-error') {
            return res.end(JSON.stringify({
                id: rpc.id,
                error: {
                    code: -103,
                    message: 'Simulated RPC failure'
                }
            }));
        }

        let result;

        switch (rpc.method) {
            case 'Shelly.GetDeviceInfo':
                result = {
                    id: 'mock-shelly',
                    gen: 4,
                    model: 'MOCK'
                };
                break;

            case 'WiFi.GetStatus':
                result = {
                    status: 'got ip',
                    ssid: 'Mock-IoT',
                    rssi: -65
                };
                break;

            case 'Switch.GetStatus':
                result = {
                    id: rpc.params.id,
                    output: relay,
                    apower: relay ? 100 : 0,
                    voltage: 240,
                    current: relay ? 0.417 : 0
                };

                if (mode === 'invalid-status') {
                    result.output = 'unknown';
                }
                break;

            case 'Switch.Set':
                writes++;
                relay = rpc.params.on;
                result = {};
                break;

            default:
                return res.end(JSON.stringify({
                    id: rpc.id,
                    error: {
                        code: -32601,
                        message: 'Unknown method'
                    }
                }));
        }

        res.end(JSON.stringify({
            id: mode === 'wrong-id' ? 999 : rpc.id,
            result
        }));
    });

    await new Promise(resolve => {
        server.listen(0, '127.0.0.1', resolve);
    });

    port = server.address().port;
});

after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
});

function client(options = {}) {
    return new ShellyRPC({
        host: '127.0.0.1',
        port,
        ...options
    });
}

test('Reject invalid IPv4 address', () => {
    assert.throws(
        () => new ShellyRPC({ host: 'invalid' }),
        /IPv4/
    );
});

test('Retrieve device information', async () => {
    const info = await client().getDeviceInfo();
    assert.equal(info.gen, 4);
});

test('Retrieve WiFi status', async () => {
    const status = await client().getWiFiStatus();
    assert.equal(status.status, 'got ip');
    assert.equal(status.rssi, -65);
});

test('Retrieve relay and power status', async () => {
    const status = await client().getSwitchStatus();
    assert.equal(status.output, false);
    assert.equal(status.apower, 0);
    assert.equal(status.voltage, 240);
});

test('Block writes by default', async () => {
    const beforeWrites = writes;

    await assert.rejects(
        client().setSwitch(true),
        /Relay control is disabled/
    );

    assert.equal(writes, beforeWrites);
    assert.equal(relay, false);
});

test('Switch simulated relay on and off', async () => {
    const device = client({ allowWrites: true });

    const on = await device.setSwitch(true);
    assert.equal(on.output, true);
    assert.equal(on.apower, 100);

    const off = await device.setSwitch(false);
    assert.equal(off.output, false);
    assert.equal(off.apower, 0);
});

test('Reject invalid switch state', async () => {
    await assert.rejects(
        client({ allowWrites: true }).setSwitch('on'),
        /boolean/
    );
});

test('Reject invalid switch ID', async () => {
    await assert.rejects(
        client().getSwitchStatus(-1),
        /Invalid switch ID/
    );
});

test('Handle HTTP failure', async () => {
    mode = 'http-error';

    try {
        await assert.rejects(
            client().getSwitchStatus(),
            /HTTP 503/
        );
    } finally {
        mode = 'normal';
    }
});

test('Handle RPC failure', async () => {
    mode = 'rpc-error';

    try {
        await assert.rejects(
            client().getSwitchStatus(),
            /Simulated RPC failure/
        );
    } finally {
        mode = 'normal';
    }
});

test('Reject malformed JSON', async () => {
    mode = 'invalid-json';

    try {
        await assert.rejects(
            client().getSwitchStatus()
        );
    } finally {
        mode = 'normal';
    }
});

test('Reject mismatched RPC response ID', async () => {
    mode = 'wrong-id';

    try {
        await assert.rejects(
            client().getSwitchStatus(),
            /invalid RPC result/
        );
    } finally {
        mode = 'normal';
    }
});

test('Reject invalid relay status', async () => {
    mode = 'invalid-status';

    try {
        await assert.rejects(
            client().getSwitchStatus(),
            /Invalid switch status/
        );
    } finally {
        mode = 'normal';
    }
});

test('Handle request timeout', async () => {
    mode = 'timeout';

    try {
        await assert.rejects(
            client({ timeout: 250 }).getSwitchStatus(),
            /timeout/i
        );
    } finally {
        mode = 'normal';
    }
});

test('Recover after communication failure', async () => {
    const status = await client().getSwitchStatus();
    assert.equal(status.output, false);
});
