'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configureSequencedAccessory } = require('../src/sequenced-accessory');

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shelly-recovery-'));
    const writes = [];
    class Characteristic {
        onGet(fn) { this.get = fn; return this; }
        onSet(fn) { this.set = fn; return this; }
        updateValue() {}
    }
    const on = new Characteristic();
    const service = {
        setCharacteristic() { return this; },
        getCharacteristic(type) {
            return type === 'On' ? on : new Characteristic();
        }
    };
    const platform = {
        Service: { Switch: 'Switch' },
        Characteristic: { On: 'On', Name: 'Name' },
        api: { user: { storagePath: () => directory }, hap: {
            Characteristic, Formats: { FLOAT: 'float' },
            Perms: { PAIRED_READ: 'pr', NOTIFY: 'ev' },
            HapStatusError: Error,
            HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402,
                READ_ONLY_CHARACTERISTIC: -70404 }
        }},
        log: { warn() {} }, sequenceRuntimes: new Map()
    };
    const devices = ['power', 'trigger'].map(id => ({
        id, switchId: 0, expectedDeviceId: id, powerRecovery: 'off',
        rpc: {
            allowWrites: true,
            async getDeviceInfo() { return { id }; },
            async getSwitchConfig() { return { initial_state: 'off' }; },
            async getSwitchStatus() { return { id: 0, output: false, apower: 0 }; },
            async setSwitch(value) { writes.push([id, value]); return { id: 0, output: value }; },
            async pulseSwitch() { writes.push([id, 'pulse']); throw Error('Unexpected pulse'); },
            close() {}
        }
    }));
    configureSequencedAccessory(platform, {
        UUID: 'test', getServiceById: () => service
    }, { name: 'Test', sequence: {
        powerDeviceId: 'power', triggerDeviceId: 'trigger',
        allowShutdown: true, confirmationIntervalMs: 5
    }}, devices);
    t.after(() => {
        platform.sequenceRuntimes.get('test').stop();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return { on, devices, writes };
}

test('Hardware recovery mismatch blocks accessory startup without writes', async t => {
    const { on, devices, writes } = fixture(t);
    devices[0].rpc.getSwitchConfig = async () => ({ initial_state: 'on' });
    await assert.rejects(on.set(true));
    assert.deepEqual(writes, []);
    await on.set(false);
    assert.deepEqual(writes, []);
});

test('OFF cancels accessory startup while recovery read is pending', async t => {
    const { on, devices, writes } = fixture(t);
    let release, entered;
    const ready = new Promise(resolve => { entered = resolve; });
    devices[0].rpc.getSwitchConfig = () => new Promise(resolve => {
        release = resolve;
        entered();
    });
    const rejected = assert.rejects(on.set(true));
    await ready;
    try {
        await on.set(false);
        await assert.rejects(on.set(true));
    } finally {
        release({ initial_state: 'off' });
    }
    await rejected;
    assert.deepEqual(writes, []);
});
