'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ShellyRPC } = require('../src/shelly-rpc');

class MockCharacteristic {
    constructor(name, uuid) {
        this.displayName = name;
        this.UUID = uuid;
    }

    setProps(props) {
        this.props = props;
        return this;
    }

    getDefaultValue() {
        return 0;
    }

    onGet(handler) {
        this.getter = handler;
        return this;
    }

    onSet(handler) {
        this.setter = handler;
        return this;
    }

    updateValue(value) {
        this.value = value;
        return this;
    }
}

class MockService {
    constructor(type, name, subtype) {
        this.UUID = type.UUID;
        this.displayName = name;
        this.subtype = subtype;
        this.characteristics = new Map();
    }

    getCharacteristic(name) {
        const custom = typeof name === 'function';
        const key = custom ? name.UUID : name;

        if (!this.characteristics.has(key)) {
            this.characteristics.set(
                key,
                custom ? new name() : new MockCharacteristic()
            );
        }

        return this.characteristics.get(key);
    }

    testCharacteristic(name) {
        const key = typeof name === 'function'
            ? name.UUID
            : name;

        return this.characteristics.has(key);
    }

    removeCharacteristic(characteristic) {
        for (const [key, item] of this.characteristics) {
            if (item === characteristic) {
                this.characteristics.delete(key);
            }
        }
    }

    setCharacteristic(name, value) {
        this.getCharacteristic(name).updateValue(value);
        return this;
    }
}

const Service = {
    Switch: { UUID: 'switch' },
    AccessoryInformation: { UUID: 'information' }
};

class MockAccessory {
    constructor(name, uuid) {
        this.displayName = name;
        this.UUID = uuid;
        this.context = {};
        this.services = [
            new MockService(
                Service.AccessoryInformation,
                'Information'
            )
        ];
    }

    getService(type) {
        return this.services.find(
            service => service.UUID === type.UUID
        );
    }

    getServiceById(type, subtype) {
        return this.services.find(
            service => service.UUID === type.UUID &&
                       service.subtype === subtype
        );
    }

    addService(type, name, subtype) {
        const service = new MockService(
            type, name, subtype
        );

        this.services.push(service);
        return service;
    }

    removeService(service) {
        this.services = this.services.filter(
            item => item !== service
        );
    }
}

class MockHapError extends Error {
    constructor(status) {
        super(`HAP error: ${status}`);
        this.hapStatus = status;
    }
}

function setup(t) {
    const api = new EventEmitter();
    const registered = [];
    const updated = [];
    const removed = [];
    const warnings = [];
    const errors = [];

    const devices = {
        '127.0.0.2': {
            online: true,
            output: false
        },
        '127.0.0.3': {
            online: true,
            output: true
        }
    };

    t.mock.method(
        ShellyRPC.prototype,
        'getSwitchStatus',
        async function(id) {
            const device = devices[this.host];

            if (!device || !device.online) {
                throw new Error('Mock device unreachable');
            }

            return {
                id,
                output: device.output,
                ...device.telemetry
            };
        }
    );

    const writes = t.mock.method(
        ShellyRPC.prototype,
        'setSwitch',
        async function() {
            throw new Error('Unexpected relay write');
        }
    );

    api.hap = {
        Service,
        Characteristic: Object.assign(
            MockCharacteristic,
            {
                Name: 'Name',
                On: 'On',
                Manufacturer: 'Manufacturer',
                Model: 'Model',
                SerialNumber: 'SerialNumber'
            }
        ),
        Formats: { FLOAT: 'float' },
        Perms: {
            PAIRED_READ: 'pr',
            PAIRED_WRITE: 'pw',
            NOTIFY: 'ev'
        },
        uuid: {
            generate: value => value
        },
        HapStatusError: MockHapError,
        HAPStatus: {
            SERVICE_COMMUNICATION_FAILURE: -70402,
            READ_ONLY_CHARACTERISTIC: -70404
        }
    };

    api.platformAccessory = MockAccessory;

    api.registerPlatformAccessories =
        (plugin, platform, items) =>
            registered.push(...items);

    api.updatePlatformAccessories =
        items => updated.push(...items);

    api.unregisterPlatformAccessories =
        (plugin, platform, items) =>
            removed.push(...items);

    let Platform;

    api.registerPlatform =
        (plugin, platform, constructor) => {
            Platform = constructor;
        };

    require('../src/index')(api);

    const config = {
        groups: [
            {
                id: 'mock-heater',
                name: 'Mock Heater',
                devices: [
                    {
                        id: 'main',
                        name: 'Main Power',
                        host: '127.0.0.2'
                    },
                    {
                        id: 'heat',
                        name: 'Heat',
                        host: '127.0.0.3'
                    }
                ]
            }
        ]
    };

    const log = {
        info() {},
        warn: message => warnings.push(message),
        error: message => errors.push(message)
    };

    const platform = new Platform(log, config, api);

    t.after(() => api.emit('shutdown'));

    async function settle() {
        await Promise.all(
            [...platform.monitors.values()]
                .map(monitor => monitor.poll())
        );
    }

    function accessory() {
        return [...platform.accessories.values()][0];
    }

    function characteristic(id) {
        return accessory()
            .getServiceById(Service.Switch, id)
            .getCharacteristic('On');
    }

    return {
        api,
        config,
        platform,
        devices,
        registered,
        updated,
        removed,
        warnings,
        errors,
        writes,
        settle,
        accessory,
        characteristic
    };
}

test('Create one accessory containing two switches', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    assert.equal(env.registered.length, 1);
    assert.equal(env.platform.accessories.size, 1);
    assert.equal(env.platform.monitors.size, 2);

    const switches = env.accessory().services.filter(
        service => service.UUID === Service.Switch.UUID
    );

    assert.equal(switches.length, 2);
});

test('Report independent relay states', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    assert.equal(
        await env.characteristic('main').getter(),
        false
    );

    assert.equal(
        await env.characteristic('heat').getter(),
        true
    );
});

test('Reject HomeKit writes in development mode', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    await assert.rejects(
        env.characteristic('main').setter(true),
        error => error.hapStatus === -70404
    );

    assert.equal(env.writes.mock.callCount(), 0);
    assert.equal(env.devices['127.0.0.2'].output, false);
});

test('Synchronise externally changed relay state', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    env.devices['127.0.0.2'].output = true;
    await env.settle();

    assert.equal(
        env.characteristic('main').value,
        true
    );
});

test('Report unavailable device and recover', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    env.devices['127.0.0.2'].online = false;
    await env.settle();

    assert.equal(
        env.characteristic('main').value.hapStatus,
        -70402
    );

    await assert.rejects(
        env.characteristic('main').getter(),
        error => error.hapStatus === -70402
    );

    assert.equal(
        env.characteristic('heat').value,
        true
    );

    env.devices['127.0.0.2'].online = true;
    env.devices['127.0.0.2'].output = true;

    await env.settle();

    assert.equal(
        env.characteristic('main').value,
        true
    );
});

test('Restore cached accessory without duplication', async t => {
    const env = setup(t);

    const cached = new MockAccessory(
        'Mock Heater',
        'homebridge-shelly-composite:mock-heater'
    );

    env.platform.configureAccessory(cached);
    env.api.emit('didFinishLaunching');

    await env.settle();

    assert.equal(env.registered.length, 0);
    assert.equal(env.updated.length, 1);
    assert.equal(env.accessory(), cached);
    assert.equal(env.platform.monitors.size, 2);
});

test('Remove obsolete switch and stop its monitor', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:heat`;
    const oldMonitor = env.platform.monitors.get(key);

    env.config.groups[0].devices.pop();
    env.platform.discoverAccessories();

    await env.settle();

    assert.equal(env.platform.monitors.size, 1);
    assert.equal(oldMonitor.running, false);

    assert.equal(
        env.accessory().getServiceById(
            Service.Switch,
            'heat'
        ),
        undefined
    );
});

test('Remove obsolete accessory and all monitors', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const monitors = [
        ...env.platform.monitors.values()
    ];

    env.config.groups = [];
    env.platform.discoverAccessories();

    assert.equal(env.removed.length, 1);
    assert.equal(env.platform.accessories.size, 0);
    assert.equal(env.platform.monitors.size, 0);

    for (const monitor of monitors) {
        assert.equal(monitor.running, false);
    }
});

test('Preserve cached accessory on invalid configuration', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    env.config.groups = [{ id: 'invalid' }];
    env.platform.discoverAccessories();

    assert.equal(env.removed.length, 0);
    assert.equal(env.platform.accessories.size, 1);
    assert.ok(env.errors.length > 0);
});

test('Reject duplicate device identifiers', t => {
    const env = setup(t);

    env.config.groups[0].devices[1].id = 'main';

    env.api.emit('didFinishLaunching');

    assert.equal(env.registered.length, 0);
    assert.equal(env.platform.monitors.size, 0);
    assert.ok(env.errors.length > 0);
});

test('Stop all monitors on Homebridge shutdown', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const monitors = [
        ...env.platform.monitors.values()
    ];

    env.api.emit('shutdown');

    assert.equal(env.platform.monitors.size, 0);

    for (const monitor of monitors) {
        assert.equal(monitor.running, false);
    }
});

test('Create independent coordinator for each relay', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const coordinators = [
        ...env.platform.coordinators.values()
    ];

    assert.equal(coordinators.length, 2);
    assert.notEqual(coordinators[0], coordinators[1]);

    for (const coordinator of coordinators) {
        assert.equal(coordinator.closed, false);
        assert.equal(coordinator.available, true);
    }
});

test('Retire coordinator when device is reconfigured', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:main`;
    const previous = env.platform.coordinators.get(key);

    env.platform.discoverAccessories();
    await env.settle();

    const replacement = env.platform.coordinators.get(key);

    assert.notEqual(previous, replacement);
    assert.equal(previous.closed, true);
    assert.equal(replacement.closed, false);
    assert.equal(env.platform.coordinators.size, 2);

    await assert.rejects(
        previous.getSwitchStatus(),
        /coordinator is closed/
    );
});

test('Close coordinator when switch is removed', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:heat`;
    const previous = env.platform.coordinators.get(key);

    env.config.groups[0].devices.pop();
    env.platform.discoverAccessories();

    await env.settle();

    assert.equal(previous.closed, true);
    assert.equal(env.platform.coordinators.has(key), false);
    assert.equal(env.platform.coordinators.size, 1);
});

test('Close all coordinators when group is removed', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const coordinators = [
        ...env.platform.coordinators.values()
    ];

    env.config.groups = [];
    env.platform.discoverAccessories();

    assert.equal(env.platform.coordinators.size, 0);

    for (const coordinator of coordinators) {
        assert.equal(coordinator.closed, true);
    }
});

test('Close all coordinators during shutdown', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const coordinators = [
        ...env.platform.coordinators.values()
    ];

    env.api.emit('shutdown');

    assert.equal(env.platform.coordinators.size, 0);
    assert.equal(env.platform.monitors.size, 0);

    for (const coordinator of coordinators) {
        assert.equal(coordinator.closed, true);

        await assert.rejects(
            coordinator.getSwitchStatus(),
            /coordinator is closed/
        );
    }

    assert.equal(env.writes.mock.callCount(), 0);
});

test('Reject duplicate endpoint without modifying existing accessories', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const accessory = env.accessory();

    const coordinators = [
        ...env.platform.coordinators.values()
    ];

    env.config.groups.push({
        id: 'duplicate-group',
        name: 'Duplicate Group',
        devices: [
            {
                id: 'duplicate',
                name: 'Duplicate Relay',
                host: '127.0.0.2'
            }
        ]
    });

    env.platform.discoverAccessories();

    assert.equal(env.accessory(), accessory);
    assert.equal(env.registered.length, 1);
    assert.equal(env.updated.length, 0);
    assert.equal(env.removed.length, 0);
    assert.equal(env.platform.coordinators.size, 2);

    assert.deepEqual(
        [...env.platform.coordinators.values()],
        coordinators
    );

    for (const coordinator of coordinators) {
        assert.equal(coordinator.closed, false);
    }

    assert.ok(env.errors.length > 0);
    assert.equal(env.writes.mock.callCount(), 0);
});

function setupIdentity(t) {
    const env = setup(t);

    const identities = new Map([
        ['127.0.0.2', 'expected-main'],
        ['127.0.0.3', 'expected-heat']
    ]);

    const requests = [];

    env.config.groups[0].devices[0].expectedDeviceId =
        'expected-main';

    env.config.groups[0].devices[1].expectedDeviceId =
        'expected-heat';

    t.mock.method(
        ShellyRPC.prototype,
        'getDeviceInfo',
        async function () {
            requests.push(this.host);

            const id = identities.get(this.host);

            if (id === undefined) {
                throw new Error('Identity unavailable');
            }

            return { id, gen: 4 };
        }
    );

    return {
        ...env,
        identities,
        identityRequests: requests
    };
}

test('Configure hardware identity guards for both relays', async t => {
    const env = setupIdentity(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const coordinators = [
        ...env.platform.coordinators.values()
    ];

    assert.equal(coordinators.length, 2);

    for (const coordinator of coordinators) {
        assert.ok(coordinator.identityGuard);
        assert.equal(coordinator.identityGuard.verified, true);
        assert.equal(coordinator.available, true);
    }

    assert.ok(
        env.identityRequests.includes('127.0.0.2')
    );

    assert.ok(
        env.identityRequests.includes('127.0.0.3')
    );

    assert.equal(env.writes.mock.callCount(), 0);
});

test('Reject unexpected hardware at platform level', async t => {
    const env = setupIdentity(t);

    env.identities.set(
        '127.0.0.2',
        'unexpected-main'
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:main`;
    const coordinator = env.platform.coordinators.get(key);

    assert.equal(coordinator.available, false);
    assert.equal(coordinator.lastStatus, null);

    assert.equal(
        env.platform.monitors.get(key).available,
        false
    );

    await assert.rejects(
        env.characteristic('main').getter()
    );

    assert.equal(env.writes.mock.callCount(), 0);
});

test('Identity mismatch does not affect independent relay', async t => {
    const env = setupIdentity(t);

    env.identities.set(
        '127.0.0.2',
        'unexpected-main'
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const uuid = env.accessory().UUID;

    assert.equal(
        env.platform.coordinators.get(`${uuid}:main`).available,
        false
    );

    assert.equal(
        env.platform.coordinators.get(`${uuid}:heat`).available,
        true
    );

    assert.equal(
        await env.characteristic('heat').getter(),
        true
    );
});

test('Detect hardware replacement after successful monitoring', async t => {
    const env = setupIdentity(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:main`;
    const coordinator = env.platform.coordinators.get(key);

    assert.equal(coordinator.available, true);

    env.identities.set(
        '127.0.0.2',
        'replacement-main'
    );

    await env.settle();

    assert.equal(coordinator.available, false);
    assert.equal(coordinator.identityGuard.verified, false);

    await assert.rejects(
        env.characteristic('main').getter()
    );

    assert.equal(env.writes.mock.callCount(), 0);
});

test('Recover platform monitoring when expected hardware returns', async t => {
    const env = setupIdentity(t);

    env.identities.delete('127.0.0.2');

    env.api.emit('didFinishLaunching');
    await env.settle();

    const key = `${env.accessory().UUID}:main`;
    const coordinator = env.platform.coordinators.get(key);

    assert.equal(coordinator.available, false);

    env.identities.set(
        '127.0.0.2',
        'expected-main'
    );

    await env.settle();

    assert.equal(coordinator.available, true);
    assert.equal(coordinator.identityGuard.verified, true);

    assert.equal(
        await env.characteristic('main').getter(),
        false
    );
});

test('Verified hardware remains read-only in development mode', async t => {
    const env = setupIdentity(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    await assert.rejects(
        env.characteristic('main').setter(true)
    );

    await assert.rejects(
        env.characteristic('heat').setter(false)
    );

    assert.equal(env.writes.mock.callCount(), 0);
});

function setupWritable(t) {
    const env = setupIdentity(t);

    const outputs = new Map([
        ['127.0.0.2', false],
        ['127.0.0.3', true]
    ]);

    const commands = [];

    for (const device of env.config.groups[0].devices) {
        device.allowWrites = true;
    }

    ShellyRPC.prototype.getSwitchStatus.mock.mockImplementation(
        async function (id) {
            return {
                id,
                output: outputs.get(this.host)
            };
        }
    );

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            if (!this.allowWrites) {
                throw new Error('Relay control disabled');
            }

            commands.push({
                host: this.host,
                on,
                id
            });

            outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    return {
        ...env,
        outputs,
        commands
    };
}

test('Switch main power independently through HomeKit', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    await env.characteristic('main').setter(true);

    assert.equal(env.outputs.get('127.0.0.2'), true);
    assert.equal(env.outputs.get('127.0.0.3'), true);

    assert.deepEqual(env.commands, [
        { host: '127.0.0.2', on: true, id: 0 }
    ]);

    assert.equal(
        await env.characteristic('main').getter(),
        true
    );
});

test('Switch heat independently through HomeKit', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    await env.characteristic('heat').setter(false);

    assert.equal(env.outputs.get('127.0.0.2'), false);
    assert.equal(env.outputs.get('127.0.0.3'), false);

    assert.deepEqual(env.commands, [
        { host: '127.0.0.3', on: false, id: 0 }
    ]);
});

test('Allow mixed read-only and writable relays', async t => {
    const env = setupWritable(t);

    env.config.groups[0].devices[1].allowWrites = false;

    env.api.emit('didFinishLaunching');
    await env.settle();

    await env.characteristic('main').setter(true);

    await assert.rejects(
        env.characteristic('heat').setter(false)
    );

    assert.equal(env.commands.length, 1);
    assert.equal(env.outputs.get('127.0.0.3'), true);
});

test('Block HomeKit switching against replacement hardware', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    env.identities.set(
        '127.0.0.2',
        'replacement-main'
    );

    await assert.rejects(
        env.characteristic('main').setter(true)
    );

    assert.equal(env.commands.length, 0);
    assert.equal(env.outputs.get('127.0.0.2'), false);
});

test('Reject invalid HomeKit switching value', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    await assert.rejects(
        env.characteristic('main').setter('true')
    );

    assert.equal(env.commands.length, 0);
});

test('Prevent runtime replacement of writable coordinators', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const previous = [
        ...env.platform.coordinators.values()
    ];

    env.platform.discoverAccessories();

    assert.deepEqual(
        [...env.platform.coordinators.values()],
        previous
    );

    assert.equal(env.commands.length, 0);

    for (const coordinator of previous) {
        assert.equal(coordinator.closed, false);
    }
});

test('Prevent HomeKit switching after shutdown', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const characteristic = env.characteristic('main');

    env.api.emit('shutdown');

    await assert.rejects(
        characteristic.setter(true)
    );

    assert.equal(env.commands.length, 0);
});

test('Reject unconfirmed switching without retry', async t => {
    const env = setupWritable(t);

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            return {
                id,
                output: env.outputs.get(this.host)
            };
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    await assert.rejects(
        env.characteristic('main').setter(true)
    );

    assert.equal(env.commands.length, 1);
    assert.equal(env.outputs.get('127.0.0.2'), false);

    assert.equal(
        await env.characteristic('main').getter(),
        false
    );
});

test('Recover actual state after uncertain switching outcome', async t => {
    const env = setupWritable(t);

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            env.outputs.set(this.host, on);

            throw new Error('Switch response lost');
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    await assert.rejects(
        env.characteristic('main').setter(true)
    );

    assert.equal(env.commands.length, 1);

    assert.equal(
        await env.characteristic('main').getter(),
        true
    );
});

function deferredOperation() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

test('Drain outstanding poll before switching relay', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const started = deferredOperation();
    const release = deferredOperation();

    let delayed = false;

    ShellyRPC.prototype.getSwitchStatus.mock.mockImplementation(
        async function (id) {
            const output = env.outputs.get(this.host);

            if (this.host === '127.0.0.2' && !delayed) {
                delayed = true;
                started.resolve();
                await release.promise;
            }

            return { id, output };
        }
    );

    const characteristic = env.characteristic('main');

    const key = `${env.accessory().UUID}:main`;
    const monitor = env.platform.monitors.get(key);

    const poll = monitor.poll();

    await started.promise;

    const operation = characteristic.setter(true);

    try {
        assert.equal(env.commands.length, 0);
    } finally {
        release.resolve();
    }

    await poll;
    await operation;

    assert.equal(env.commands.length, 1);
    assert.equal(characteristic.value, true);
    assert.equal(monitor.lastStatus.output, true);
});

test('Reject overlapping HomeKit switching commands', async t => {
    const env = setupWritable(t);

    const started = deferredOperation();
    const release = deferredOperation();

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            started.resolve();
            await release.promise;

            env.outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const characteristic = env.characteristic('main');

    const operation = characteristic.setter(true);

    await started.promise;

    try {
        await assert.rejects(
            characteristic.setter(false)
        );

        assert.equal(env.commands.length, 1);
    } finally {
        release.resolve();
    }

    await operation;

    assert.equal(characteristic.value, true);
    assert.equal(env.commands.length, 1);
});

test('Reject HomeKit reads during active switching', async t => {
    const env = setupWritable(t);

    const started = deferredOperation();
    const release = deferredOperation();

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            started.resolve();
            await release.promise;

            env.outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const characteristic = env.characteristic('main');

    const operation = characteristic.setter(true);

    await started.promise;

    try {
        await assert.rejects(
            characteristic.getter()
        );
    } finally {
        release.resolve();
    }

    await operation;

    assert.equal(await characteristic.getter(), true);
});

test('Allow independent relay operation during pending switch', async t => {
    const env = setupWritable(t);

    const started = deferredOperation();
    const release = deferredOperation();

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            if (this.host === '127.0.0.2') {
                started.resolve();
                await release.promise;
            }

            env.outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const main = env.characteristic('main');
    const heat = env.characteristic('heat');

    const operation = main.setter(true);

    await started.promise;

    try {
        await heat.setter(false);

        assert.equal(heat.value, false);
        assert.equal(env.outputs.get('127.0.0.2'), false);
    } finally {
        release.resolve();
    }

    await operation;

    assert.equal(main.value, true);
    assert.equal(heat.value, false);
    assert.equal(env.commands.length, 2);
});

test('Publish recovered state immediately after uncertain write', async t => {
    const env = setupWritable(t);

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            env.outputs.set(this.host, on);

            throw new Error('Switch response lost');
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const characteristic = env.characteristic('main');

    await assert.rejects(
        characteristic.setter(true)
    );

    assert.equal(characteristic.value, true);
    assert.equal(env.commands.length, 1);
});

test('Release switching lock after failed operation', async t => {
    const env = setupWritable(t);

    let fail = true;

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function (on, id) {
            env.commands.push({
                host: this.host,
                on,
                id
            });

            if (fail) {
                fail = false;
                throw new Error('Simulated failure');
            }

            env.outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    env.api.emit('didFinishLaunching');
    await env.settle();

    const characteristic = env.characteristic('main');

    await assert.rejects(
        characteristic.setter(true)
    );

    assert.equal(characteristic.value, false);

    await characteristic.setter(true);

    assert.equal(characteristic.value, true);
    assert.equal(env.commands.length, 2);
});

test('Prevent pending switch after shutdown during poll', async t => {
    const env = setupWritable(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const started = deferredOperation();
    const release = deferredOperation();

    ShellyRPC.prototype.getSwitchStatus.mock.mockImplementation(
        async function (id) {
            started.resolve();
            await release.promise;

            return {
                id,
                output: env.outputs.get(this.host)
            };
        }
    );

    const key = `${env.accessory().UUID}:main`;
    const monitor = env.platform.monitors.get(key);

    const characteristic = env.characteristic('main');

    const poll = monitor.poll();

    await started.promise;

    const operation = characteristic.setter(true);
    const rejected = assert.rejects(operation);

    env.api.emit('shutdown');

    release.resolve();

    await poll;
    await rejected;

    assert.equal(env.commands.length, 0);
});

function setupEnergy(t) {
    const env = setup(t);

    env.config.groups[0].devices[0].powerMonitoring = true;

    const telemetry = {
        apower: 1250,
        voltage: 242,
        current: 5.17,
        aenergy: { total: 3577.041 }
    };

    env.devices['127.0.0.2'].telemetry = telemetry;

    const {
        createEnergyCharacteristics
    } = require('../src/energy-characteristics');

    const types = createEnergyCharacteristics(env.api.hap);

    function service(id = 'main') {
        return env.accessory().getServiceById(
            Service.Switch,
            id
        );
    }

    function energy(key, id = 'main') {
        return service(id).getCharacteristic(types[key]);
    }

    return { ...env, types, service, energy, telemetry };
}

test('Expose energy only on configured relay', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    for (const Type of Object.values(env.types)) {
        assert.equal(
            env.service('main').testCharacteristic(Type),
            true
        );

        assert.equal(
            env.service('heat').testCharacteristic(Type),
            false
        );
    }

    assert.equal(env.energy('powerW').getter(), 1250);
    assert.equal(env.energy('voltageV').getter(), 242);
    assert.equal(env.energy('currentA').getter(), 5.17);

    assert.ok(
        Math.abs(
            env.energy('energyKWh').getter() - 3.577041
        ) < 1e-12
    );

    assert.equal(env.writes.mock.callCount(), 0);
});

test('Energy monitoring preserves independent relay states', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    assert.equal(env.characteristic('main').value, false);
    assert.equal(env.characteristic('heat').value, true);

    assert.equal(env.energy('powerW').getter(), 1250);
});

test('Energy monitoring recovers after device outage', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    env.devices['127.0.0.2'].online = false;
    await env.settle();

    for (const key of Object.keys(env.types)) {
        assert.throws(
            () => env.energy(key).getter(),
            MockHapError
        );
    }

    assert.equal(env.characteristic('heat').value, true);

    env.devices['127.0.0.2'].online = true;
    await env.settle();

    assert.equal(env.energy('powerW').getter(), 1250);
});

test('Publish updated energy without additional RPC reads', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    env.telemetry.apower = 500;

    await env.settle();

    const before =
        ShellyRPC.prototype.getSwitchStatus.mock.callCount();

    assert.equal(env.energy('powerW').getter(), 500);
    assert.equal(env.energy('voltageV').getter(), 242);
    assert.equal(env.energy('currentA').getter(), 5.17);

    assert.equal(
        ShellyRPC.prototype.getSwitchStatus.mock.callCount(),
        before
    );
});

test('Remove energy characteristics when configuration disabled', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');

    env.config.groups[0].devices[0].powerMonitoring = false;

    env.platform.discoverAccessories();
    await env.settle();

    for (const Type of Object.values(env.types)) {
        assert.equal(
            env.service().testCharacteristic(Type),
            false
        );
    }

    assert.throws(() => original.getter(), MockHapError);

    assert.equal(env.characteristic('main').value, false);
});

test('Reuse cached energy characteristics without duplication', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');
    const count = env.service().characteristics.size;

    env.platform.discoverAccessories();
    await env.settle();

    assert.equal(env.energy('powerW'), original);

    assert.equal(
        env.service().characteristics.size,
        count
    );

    assert.equal(original.getter(), 1250);
});

test('Reject energy reads after platform shutdown', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');

    assert.equal(original.getter(), 1250);

    env.api.emit('shutdown');

    assert.throws(
        () => original.getter(),
        MockHapError
    );
});

test('Reject energy reads after switch removal', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');

    env.config.groups[0].devices.shift();

    env.platform.discoverAccessories();
    await env.settle();

    assert.throws(
        () => original.getter(),
        MockHapError
    );

    assert.equal(env.characteristic('heat').value, true);
});

function setupWritableEnergy(t) {
    const env = setupWritable(t);

    env.config.groups[0].devices[0].powerMonitoring = true;

    ShellyRPC.prototype.getSwitchStatus.mock.mockImplementation(
        async function(id) {
            const output = env.outputs.get(this.host);

            return {
                id,
                output,
                apower: output ? 1250 : 0,
                voltage: 242,
                current: output ? 5.17 : 0,
                aenergy: { total: 3577.041 }
            };
        }
    );

    const {
        createEnergyCharacteristics
    } = require('../src/energy-characteristics');

    const types = createEnergyCharacteristics(env.api.hap);

    function energy(key) {
        return env.accessory()
            .getServiceById(Service.Switch, 'main')
            .getCharacteristic(types[key]);
    }

    return { ...env, energy, types };
}

test('Publish fresh energy after confirmed switching', async t => {
    const env = setupWritableEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    assert.equal(env.energy('powerW').getter(), 0);

    await env.characteristic('main').setter(true);

    assert.equal(env.energy('powerW').getter(), 1250);
    assert.equal(env.energy('currentA').getter(), 5.17);

    await env.characteristic('main').setter(false);

    assert.equal(env.energy('powerW').getter(), 0);
    assert.equal(env.energy('currentA').getter(), 0);
    assert.equal(env.energy('voltageV').getter(), 242);
});

test('Reject stale energy readings during pending switching', async t => {
    const env = setupWritableEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const entered = deferredOperation();
    const release = deferredOperation();

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function(on, id) {
            entered.resolve();

            await release.promise;

            env.outputs.set(this.host, on);

            return { id, output: on };
        }
    );

    const operation =
        env.characteristic('main').setter(true);

    try {
        await entered.promise;

        for (const key of Object.keys(env.types)) {
            assert.throws(
                () => env.energy(key).getter(),
                MockHapError
            );
        }
    } finally {
        release.resolve();
        await operation;
    }

    assert.equal(env.energy('powerW').getter(), 1250);
});

test('Recover energy after uncertain switching outcome', async t => {
    const env = setupWritableEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    ShellyRPC.prototype.setSwitch.mock.mockImplementation(
        async function(on) {
            env.outputs.set(this.host, on);

            throw new Error('Simulated lost write response');
        }
    );

    await assert.rejects(
        () => env.characteristic('main').setter(true),
        MockHapError
    );

    assert.equal(env.characteristic('main').value, true);
    assert.equal(env.energy('powerW').getter(), 1250);
    assert.equal(env.energy('currentA').getter(), 5.17);
});

test('Independent heat switching preserves main energy readings', async t => {
    const env = setupWritableEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    await env.characteristic('main').setter(true);

    const before = env.energy('powerW').getter();

    await env.characteristic('heat').setter(false);

    assert.equal(env.energy('powerW').getter(), before);
    assert.equal(env.characteristic('main').value, true);
    assert.equal(env.characteristic('heat').value, false);
});

test('Proactively invalidate energy on platform shutdown', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const items = Object.keys(env.types).map(
        key => env.energy(key)
    );

    env.api.emit('shutdown');

    for (const item of items) {
        assert.ok(item.value instanceof MockHapError);

        assert.throws(
            () => item.getter(),
            MockHapError
        );
    }
});

test('Proactively invalidate energy when switch removed', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const items = Object.keys(env.types).map(
        key => env.energy(key)
    );

    env.config.groups[0].devices.shift();

    env.platform.discoverAccessories();
    await env.settle();

    for (const item of items) {
        assert.ok(item.value instanceof MockHapError);
    }

    assert.equal(
        env.characteristic('heat').value,
        true
    );
});

test('Proactively invalidate energy when group removed', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');

    env.config.groups = [];

    env.platform.discoverAccessories();

    assert.ok(original.value instanceof MockHapError);

    assert.equal(env.platform.monitors.size, 0);
});

test('Retired energy monitor cannot overwrite replacement readings', async t => {
    const env = setupEnergy(t);

    env.platform.discoverAccessories();
    await env.settle();

    const original = env.energy('powerW');

    const retired = [...env.platform.monitors.values()]
        .find(monitor =>
            monitor.rpc.rpc.host === '127.0.0.2'
        );

    assert.ok(retired);

    env.telemetry.apower = 500;

    env.platform.discoverAccessories();
    await env.settle();

    assert.equal(original.getter(), 500);

    await retired.poll();

    assert.equal(original.getter(), 500);
    assert.equal(original.value, 500);
});

test('Forward configured credentials to real RPC transport', async t => {
    const originalGetStatus =
        ShellyRPC.prototype.getSwitchStatus;

    const env = setup(t);

    ShellyRPC.prototype.getSwitchStatus =
        originalGetStatus;

    const password = 'fictional-platform-password';

    env.config.groups[0].devices[0].password =
        password;

    const requests = [];

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const host = new URL(url).hostname;
        const rpc = JSON.parse(options.body);
        const authorization = options.headers.Authorization;

        assert.ok(
            ['127.0.0.2', '127.0.0.3'].includes(host)
        );

        assert.equal(rpc.method, 'Switch.GetStatus');

        requests.push({
            host,
            authorization
        });

        if (host === '127.0.0.2') {
            if (!authorization) {
                return new Response('{}', {
                    status: 401,
                    headers: {
                        'WWW-Authenticate':
                            'Digest realm="mock-shelly", ' +
                            'nonce="platform-nonce", ' +
                            'algorithm=SHA-256, qop="auth"'
                    }
                });
            }

            const fields = Object.fromEntries(
                [...authorization.matchAll(
                    /(\w+)=(?:"([^"]*)"|([^,\s]+))/g
                )].map(match => [
                    match[1],
                    match[2] ?? match[3]
                ])
            );

            const hash = value =>
                require('node:crypto')
                    .createHash('sha256')
                    .update(value)
                    .digest('hex');

            const expected = hash([
                hash(`admin:mock-shelly:${password}`),
                'platform-nonce',
                fields.nc,
                fields.cnonce,
                'auth',
                hash('POST:/rpc')
            ].join(':'));

            assert.equal(fields.response, expected);
        } else {
            assert.equal(authorization, undefined);
        }

        return new Response(JSON.stringify({
            id: rpc.id,
            result: {
                id: rpc.params.id,
                output: host === '127.0.0.3'
            }
        }), {
            status: 200,
            headers: {
                'Content-Type': 'application/json'
            }
        });
    });

    env.api.emit('didFinishLaunching');
    await env.settle();

    assert.equal(
        env.characteristic('main').value,
        false
    );

    assert.equal(
        env.characteristic('heat').value,
        true
    );

    assert.ok(requests.some(
        r => r.host === '127.0.0.2' &&
             r.authorization?.startsWith('Digest ')
    ));

    assert.ok(requests.some(
        r => r.host === '127.0.0.3' &&
             !r.authorization
    ));

    assert.equal(env.writes.mock.callCount(), 0);

    assert.ok(
        !JSON.stringify(env.accessory().context)
            .includes(password)
    );

    assert.ok(
        !JSON.stringify(env.errors).includes(password)
    );

    assert.ok(
        !JSON.stringify(env.warnings).includes(password)
    );
});

test('Reject invalid credentials without replacing cached accessory', async t => {
    const env = setup(t);

    env.api.emit('didFinishLaunching');
    await env.settle();

    const original = env.accessory();

    env.config.groups[0].devices[0].password = null;

    env.platform.discoverAccessories();

    assert.equal(env.accessory(), original);
    assert.equal(env.platform.monitors.size, 2);
    assert.equal(env.writes.mock.callCount(), 0);

    assert.ok(env.errors.some(
        message => message.includes(
            'Invalid Shelly authentication credentials'
        )
    ));
});
