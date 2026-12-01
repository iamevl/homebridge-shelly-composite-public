'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { DeviceMonitor } = require('../src/device-monitor');

function createMonitor(options = {}) {
    let output = false;
    let online = true;
    let requests = 0;

    const states = [];
    const availability = [];

    const rpc = {
        async getSwitchStatus(id) {
            requests++;

            if (!online) {
                throw new Error('Device unreachable');
            }

            return {
                id,
                output,
                apower: output ? 100 : 0
            };
        }
    };

    const monitor = new DeviceMonitor({
        rpc,
        onStatus: status => states.push(status),
        onAvailability: state => availability.push(state),
        ...options
    });

    return {
        monitor,
        states,
        availability,
        setOutput: value => { output = value; },
        setOnline: value => { online = value; },
        requests: () => requests
    };
}

test('Initial availability is unknown', () => {
    const { monitor } = createMonitor();

    assert.equal(monitor.available, null);
    assert.equal(monitor.lastStatus, null);
    assert.equal(monitor.lastSuccess, null);
    assert.equal(monitor.running, false);
});

test('Reject invalid polling interval', () => {
    assert.throws(
        () => createMonitor({ interval: 500 }),
        /Polling interval/
    );
});

test('Successful poll marks device online', async () => {
    const { monitor, availability } = createMonitor();

    const status = await monitor.poll();

    assert.equal(status.output, false);
    assert.equal(monitor.available, true);
    assert.deepEqual(availability, [true]);
    assert.ok(monitor.lastSuccess);
});

test('Detect external relay state changes', async () => {
    const device = createMonitor();

    await device.monitor.poll();

    device.setOutput(true);
    await device.monitor.poll();

    assert.equal(device.monitor.lastStatus.output, true);
    assert.equal(device.states.length, 2);
    assert.deepEqual(device.availability, [true]);
});

test('Mark unreachable device unavailable', async () => {
    const device = createMonitor();

    device.setOnline(false);

    const result = await device.monitor.poll();

    assert.equal(result, null);
    assert.equal(device.monitor.available, false);
    assert.equal(device.monitor.lastError, 'Device unreachable');
    assert.deepEqual(device.availability, [false]);
});

test('Preserve last known state during outage', async () => {
    const device = createMonitor();

    device.setOutput(true);
    await device.monitor.poll();

    const lastSuccess = device.monitor.lastSuccess;

    device.setOnline(false);
    await device.monitor.poll();

    assert.equal(device.monitor.available, false);
    assert.equal(device.monitor.lastStatus.output, true);
    assert.equal(device.monitor.lastSuccess, lastSuccess);
    assert.equal(device.states.length, 1);
});

test('Avoid repeated availability notifications', async () => {
    const device = createMonitor();

    device.setOnline(false);

    await device.monitor.poll();
    await device.monitor.poll();
    await device.monitor.poll();

    assert.deepEqual(device.availability, [false]);
});

test('Automatically recover after outage', async () => {
    const device = createMonitor();

    await device.monitor.poll();

    device.setOnline(false);
    await device.monitor.poll();

    device.setOutput(true);
    device.setOnline(true);
    await device.monitor.poll();

    assert.equal(device.monitor.available, true);
    assert.equal(device.monitor.lastStatus.output, true);
    assert.equal(device.monitor.lastError, null);
    assert.deepEqual(
        device.availability,
        [true, false, true]
    );
});

test('Deduplicate overlapping polling requests', async () => {
    const device = createMonitor();

    const first = device.monitor.poll();
    const second = device.monitor.poll();
    const third = device.monitor.poll();

    assert.equal(first, second);
    assert.equal(second, third);

    await Promise.all([first, second, third]);

    assert.equal(device.requests(), 1);
});

test('Return accurate monitoring snapshot', async () => {
    const device = createMonitor();

    await device.monitor.poll();

    const snapshot = device.monitor.getSnapshot();

    assert.equal(snapshot.available, true);
    assert.equal(snapshot.status.output, false);
    assert.equal(snapshot.lastError, null);
    assert.ok(snapshot.lastSuccess);
});

test('Start and stop background polling', async () => {
    const device = createMonitor({ interval: 1000 });

    try {
        device.monitor.start();
        await device.monitor.poll();

        assert.equal(device.monitor.running, true);
        assert.equal(device.requests(), 1);

        await delay(1100);

        assert.ok(device.requests() >= 2);

        device.monitor.stop();

        const stoppedCount = device.requests();

        await delay(1100);

        assert.equal(device.monitor.running, false);
        assert.equal(device.requests(), stoppedCount);
    } finally {
        device.monitor.stop();
    }
});

test('Repeated start does not duplicate polling', async () => {
    const device = createMonitor();

    try {
        device.monitor.start();
        device.monitor.start();
        device.monitor.start();

        await device.monitor.poll();

        assert.equal(device.requests(), 1);
    } finally {
        device.monitor.stop();
    }
});

test('Restart during pending request creates only one timer', async () => {
    let release;
    let requests = 0;

    const pending = new Promise(resolve => {
        release = resolve;
    });

    const monitor = new DeviceMonitor({
        interval: 1000,
        rpc: {
            async getSwitchStatus(id) {
                requests++;

                if (requests === 1) {
                    await pending;
                }

                return { id, output: false };
            }
        }
    });

    try {
        monitor.start();

        assert.equal(requests, 1);

        monitor.stop();
        monitor.start();

        release();

        await monitor.poll();

        assert.equal(requests, 1);
        assert.equal(monitor.running, true);

        await delay(1100);

        assert.equal(requests, 2);

        monitor.stop();

        await delay(1100);

        assert.equal(requests, 2);
        assert.equal(monitor.running, false);

    } finally {
        release();
        monitor.stop();
    }
});
