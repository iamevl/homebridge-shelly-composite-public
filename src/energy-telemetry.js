'use strict';

function measurement(value, minimum = 0) {
    return typeof value === 'number' &&
        Number.isFinite(value) &&
        value >= minimum
        ? value
        : null;
}

function extractTelemetry(status) {
    if (!status || typeof status !== 'object') {
        status = {};
    }

    const energyWh = measurement(status.aenergy?.total);
    const returnedEnergyWh = measurement(status.ret_aenergy?.total);

    return {
        powerW: measurement(status.apower, -Infinity),
        voltageV: measurement(status.voltage),
        currentA: measurement(status.current),
        frequencyHz: measurement(status.freq),

        energyKWh: energyWh === null
            ? null
            : energyWh / 1000,

        returnedEnergyKWh: returnedEnergyWh === null
            ? null
            : returnedEnergyWh / 1000,

        temperatureC: measurement(
            status.temperature?.tC,
            -273.15
        )
    };
}

function hasPowerTelemetry(telemetry) {
    return [
        telemetry.powerW,
        telemetry.voltageV,
        telemetry.currentA,
        telemetry.energyKWh
    ].some(value =>
        typeof value === 'number' &&
        Number.isFinite(value)
    );
}

module.exports = {
    extractTelemetry,
    hasPowerTelemetry
};
