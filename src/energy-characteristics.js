'use strict';

const definitions = Object.freeze({
    powerW: {
        name: 'Current Consumption',
        uuid: 'E863F10D-079E-48FF-8F27-9C2605A29F52',
        unit: 'W',
        minValue: 0,
        maxValue: 100000,
        minStep: 0.1
    },

    energyKWh: {
        name: 'Total Consumption',
        uuid: 'E863F10C-079E-48FF-8F27-9C2605A29F52',
        unit: 'kWh',
        minValue: 0,
        maxValue: 100000000,
        minStep: 0.001
    },

    voltageV: {
        name: 'Voltage',
        uuid: 'E863F10A-079E-48FF-8F27-9C2605A29F52',
        unit: 'V',
        minValue: 0,
        maxValue: 1000,
        minStep: 0.1
    },

    currentA: {
        name: 'Electric Current',
        uuid: 'E863F126-079E-48FF-8F27-9C2605A29F52',
        unit: 'A',
        minValue: 0,
        maxValue: 1000,
        minStep: 0.01
    }
});

function createEnergyCharacteristics(hap) {
    const { Characteristic, Formats, Perms } = hap;

    const result = {};

    for (const [key, definition] of Object.entries(definitions)) {
        result[key] = class extends Characteristic {
            constructor() {
                super(definition.name, definition.uuid);

                this.setProps({
                    format: Formats.FLOAT,
                    unit: definition.unit,
                    minValue: definition.minValue,
                    maxValue: definition.maxValue,
                    minStep: definition.minStep,
                    perms: [
                        Perms.PAIRED_READ,
                        Perms.NOTIFY
                    ]
                });

                this.value = this.getDefaultValue();
            }

            static get UUID() {
                return definition.uuid;
            }
        };
    }

    return result;
}

function validateCharacteristicValue(key, value) {
    const definition = definitions[key];

    if (!definition ||
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < definition.minValue ||
        value > definition.maxValue) {
        return null;
    }

    return value;
}

module.exports = {
    createEnergyCharacteristics,
    validateCharacteristicValue
};
