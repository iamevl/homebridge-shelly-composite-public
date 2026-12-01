'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    createEnergyCharacteristics,
    validateCharacteristicValue
} = require('../src/energy-characteristics');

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
}

const hap = {
    Characteristic: MockCharacteristic,

    Formats: {
        FLOAT: 'float'
    },

    Perms: {
        PAIRED_READ: 'pr',
        PAIRED_WRITE: 'pw',
        NOTIFY: 'ev'
    }
};

test('Create four electrical characteristics', () => {
    const types = createEnergyCharacteristics(hap);

    assert.deepEqual(Object.keys(types), [
        'powerW',
        'energyKWh',
        'voltageV',
        'currentA'
    ]);
});

test('Assign unique characteristic identifiers', () => {
    const types = createEnergyCharacteristics(hap);

    const uuids = Object.values(types).map(
        Type => Type.UUID
    );

    assert.equal(new Set(uuids).size, 4);
});

test('Expose electrical characteristics as read-only', () => {
    const types = createEnergyCharacteristics(hap);

    for (const Type of Object.values(types)) {
        const characteristic = new Type();

        assert.deepEqual(
            characteristic.props.perms,
            ['pr', 'ev']
        );

        assert.equal(
            characteristic.props.format,
            'float'
        );
    }
});

test('Assign appropriate electrical measurement units', () => {
    const types = createEnergyCharacteristics(hap);

    assert.equal(new types.powerW().props.unit, 'W');
    assert.equal(new types.energyKWh().props.unit, 'kWh');
    assert.equal(new types.voltageV().props.unit, 'V');
    assert.equal(new types.currentA().props.unit, 'A');
});

test('Preserve genuine zero measurements', () => {
    for (const key of [
        'powerW',
        'energyKWh',
        'voltageV',
        'currentA'
    ]) {
        assert.equal(
            validateCharacteristicValue(key, 0),
            0
        );
    }
});

test('Preserve valid electrical measurements', () => {
    assert.equal(
        validateCharacteristicValue('powerW', 1250),
        1250
    );

    assert.equal(
        validateCharacteristicValue('energyKWh', 3.577041),
        3.577041
    );

    assert.equal(
        validateCharacteristicValue('voltageV', 242),
        242
    );

    assert.equal(
        validateCharacteristicValue('currentA', 5.17),
        5.17
    );
});

test('Reject missing and invalid electrical measurements', () => {
    for (const value of [
        null,
        undefined,
        NaN,
        Infinity,
        '1250'
    ]) {
        assert.equal(
            validateCharacteristicValue('powerW', value),
            null
        );
    }
});

test('Reject values outside characteristic range', () => {
    assert.equal(
        validateCharacteristicValue('powerW', -150),
        null
    );

    assert.equal(
        validateCharacteristicValue('voltageV', 2000),
        null
    );
});

test('Reject unknown characteristic type', () => {
    assert.equal(
        validateCharacteristicValue('unknown', 100),
        null
    );
});

test('Match established Eve electrical characteristic UUIDs', () => {
    const { createEnergyCharacteristics } =
        require('../src/energy-characteristics');

    class UUIDTestCharacteristic {}

    const types = createEnergyCharacteristics({
        Characteristic: UUIDTestCharacteristic
    });

    const suffix = '-079E-48FF-8F27-9C2605A29F52';

    const expected = {
        powerW: 'E863F10D',
        energyKWh: 'E863F10C',
        voltageV: 'E863F10A',
        currentA: 'E863F126'
    };

    for (const [key, prefix] of Object.entries(expected)) {
        assert.equal(types[key].UUID, prefix + suffix);
    }
});
