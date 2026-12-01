'use strict';

const {
    extractTelemetry
} = require('./energy-telemetry');

const {
    createEnergyCharacteristics,
    validateCharacteristicValue
} = require('./energy-characteristics');

function bindEnergyCharacteristics({
    hap,
    service,
    isActive = () => true
}) {
    const types = createEnergyCharacteristics(hap);
    const characteristics = new Map();
    const values = new Map();

    const communicationError = () =>
        new hap.HapStatusError(
            hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
        );

    for (const [key, Type] of Object.entries(types)) {
        const characteristic = service.getCharacteristic(Type);

        characteristics.set(key, characteristic);
        values.set(key, null);

        characteristic.onGet(() => {
            const value = values.get(key);

            if (!isActive() || value === null) {
                throw communicationError();
            }

            return value;
        });

        characteristic.updateValue(communicationError());
    }

    function update(status) {
        if (!isActive()) {
            unavailable();
            return;
        }

        const telemetry = extractTelemetry(status);

        for (const [key, characteristic] of characteristics) {
            const value = validateCharacteristicValue(
                key,
                telemetry[key]
            );

            values.set(key, value);

            characteristic.updateValue(
                value === null
                    ? communicationError()
                    : value
            );
        }
    }

    function unavailable() {
        for (const [key, characteristic] of characteristics) {
            values.set(key, null);
            characteristic.updateValue(communicationError());
        }
    }

    function getSnapshot() {
        return Object.fromEntries(values);
    }

    function remove() {
        unavailable();

        for (const characteristic of characteristics.values()) {
            service.removeCharacteristic(characteristic);
        }

        characteristics.clear();
        values.clear();
    }

    return {
        update,
        unavailable,
        getSnapshot,
        remove
    };
}

module.exports = {
    bindEnergyCharacteristics
};
