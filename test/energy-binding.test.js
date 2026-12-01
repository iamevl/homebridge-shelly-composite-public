'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    bindEnergyCharacteristics
} = require('../src/energy-binding');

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

    updateValue(value) {
        this.value = value;
        return this;
    }
}

class MockHapError extends Error {
    constructor(status) {
        super('Communication failure');
        this.hapStatus = status;
    }
}

const hap = {
    Characteristic: MockCharacteristic,
    Formats: { FLOAT: 'float' },
    Perms: {
        PAIRED_READ: 'pr',
        NOTIFY: 'ev'
    },
    HapStatusError: MockHapError,
    HAPStatus: {
        SERVICE_COMMUNICATION_FAILURE: -70402
    }
};

function setup() {
    const items = new Map();

    const service = {
        getCharacteristic(Type) {
            if (!items.has(Type.UUID)) {
                items.set(Type.UUID, new Type());
            }

            return items.get(Type.UUID);
        },

        removeCharacteristic(characteristic) {
            items.delete(characteristic.UUID);
        }
    };

    const binding = bindEnergyCharacteristics({
        hap,
        service
    });

    return { items, service, binding };
}

const sample = {
    output: true,
    apower: 1250,
    voltage: 242,
    current: 5.17,
    aenergy: { total: 3500 }
};

test('Create four energy characteristics', () => {
    const env = setup();

    assert.equal(env.items.size, 4);
});

test('Initial measurements are unavailable', () => {
    const env = setup();

    for (const item of env.items.values()) {
        assert.ok(item.value instanceof MockHapError);

        assert.throws(
            () => item.getter(),
            MockHapError
        );
    }

    assert.ok(
        Object.values(env.binding.getSnapshot())
            .every(value => value === null)
    );
});

test('Publish validated electrical measurements', () => {
    const env = setup();

    env.binding.update(sample);

    assert.deepEqual(env.binding.getSnapshot(), {
        powerW: 1250,
        energyKWh: 3.5,
        voltageV: 242,
        currentA: 5.17
    });

    for (const item of env.items.values()) {
        assert.equal(item.getter(), item.value);
    }
});

test('Publish genuine zero consumption', () => {
    const env = setup();

    env.binding.update({
        apower: 0,
        current: 0,
        aenergy: { total: 0 }
    });

    const snapshot = env.binding.getSnapshot();

    assert.equal(snapshot.powerW, 0);
    assert.equal(snapshot.currentA, 0);
    assert.equal(snapshot.energyKWh, 0);
    assert.equal(snapshot.voltageV, null);
});

test('Invalidate missing measurements independently', () => {
    const env = setup();

    env.binding.update(sample);

    env.binding.update({
        voltage: 240
    });

    assert.deepEqual(env.binding.getSnapshot(), {
        powerW: null,
        energyKWh: null,
        voltageV: 240,
        currentA: null
    });
});

test('Invalidate all measurements during outage', () => {
    const env = setup();

    env.binding.update(sample);
    env.binding.unavailable();

    for (const item of env.items.values()) {
        assert.ok(item.value instanceof MockHapError);

        assert.throws(
            () => item.getter(),
            MockHapError
        );
    }
});

test('Recover measurements following outage', () => {
    const env = setup();

    env.binding.update(sample);
    env.binding.unavailable();
    env.binding.update(sample);

    assert.equal(
        env.binding.getSnapshot().powerW,
        1250
    );

    for (const item of env.items.values()) {
        assert.equal(typeof item.getter(), 'number');
    }
});

test('Reject invalid measurement without affecting others', () => {
    const env = setup();

    env.binding.update({
        ...sample,
        apower: -150
    });

    const snapshot = env.binding.getSnapshot();

    assert.equal(snapshot.powerW, null);
    assert.equal(snapshot.voltageV, 242);
    assert.equal(snapshot.currentA, 5.17);
});

test('Reuse existing characteristics without duplication', () => {
    const env = setup();

    const original = [...env.items.values()];

    bindEnergyCharacteristics({
        hap,
        service: env.service
    });

    assert.equal(env.items.size, 4);

    assert.deepEqual(
        [...env.items.values()],
        original
    );
});

test('Remove energy characteristics when disabled', () => {
    const env = setup();

    env.binding.update(sample);
    env.binding.remove();

    assert.equal(env.items.size, 0);

    assert.deepEqual(
        env.binding.getSnapshot(),
        {}
    );
});

test('Keep separate energy bindings independent', () => {
    const first = setup();
    const second = setup();

    first.binding.update(sample);

    second.binding.update({
        ...sample,
        apower: 500
    });

    first.binding.unavailable();

    assert.equal(
        first.binding.getSnapshot().powerW,
        null
    );

    assert.equal(
        second.binding.getSnapshot().powerW,
        500
    );
});

test('Reject cached energy reads after monitor retirement', () => {
    const env = setup();

    let active = true;

    const binding = bindEnergyCharacteristics({
        hap,
        service: env.service,
        isActive: () => active
    });

    binding.update(sample);

    for (const item of env.items.values()) {
        assert.equal(typeof item.getter(), 'number');
    }

    active = false;

    for (const item of env.items.values()) {
        assert.throws(
            () => item.getter(),
            MockHapError
        );
    }
});

test('Prevent retired monitor publishing new telemetry', () => {
    const env = setup();

    let active = true;

    const binding = bindEnergyCharacteristics({
        hap,
        service: env.service,
        isActive: () => active
    });

    binding.update(sample);

    active = false;

    binding.update({
        ...sample,
        apower: 500
    });

    assert.ok(
        Object.values(binding.getSnapshot())
            .every(value => value === null)
    );

    for (const item of env.items.values()) {
        assert.ok(item.value instanceof MockHapError);
    }
});
