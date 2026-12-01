'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    extractTelemetry,
    hasPowerTelemetry
} = require('../src/energy-telemetry');

test('Extract complete Shelly power telemetry', () => {
    const result = extractTelemetry({
        output: true,
        apower: 1250,
        voltage: 242,
        current: 5.17,
        freq: 50,
        aenergy: { total: 3577.041 },
        ret_aenergy: { total: 0 },
        temperature: { tC: 32.9 }
    });

    assert.ok(
        Math.abs(result.energyKWh - 3.577041) < 1e-12,
        'Energy conversion must be numerically accurate'
    );

    assert.deepEqual(
        { ...result, energyKWh: 3.577041 },
        {
            powerW: 1250,
            voltageV: 242,
            currentA: 5.17,
            frequencyHz: 50,
            energyKWh: 3.577041,
            returnedEnergyKWh: 0,
            temperatureC: 32.9
        }
    );

    assert.equal(hasPowerTelemetry(result), true);
});

test('Preserve genuine zero power consumption', () => {
    const result = extractTelemetry({
        output: false,
        apower: 0,
        current: 0,
        aenergy: { total: 0 }
    });

    assert.equal(result.powerW, 0);
    assert.equal(result.currentA, 0);
    assert.equal(result.energyKWh, 0);
    assert.equal(hasPowerTelemetry(result), true);
});

test('Do not fabricate unsupported power measurements', () => {
    const result = extractTelemetry({
        output: false,
        temperature: { tC: 35.6 }
    });

    assert.equal(result.powerW, null);
    assert.equal(result.voltageV, null);
    assert.equal(result.currentA, null);
    assert.equal(result.energyKWh, null);
    assert.equal(result.temperatureC, 35.6);
    assert.equal(hasPowerTelemetry(result), false);
});

test('Convert watt-hours to kilowatt-hours', () => {
    const result = extractTelemetry({
        aenergy: { total: 2500 }
    });

    assert.equal(result.energyKWh, 2.5);
});

test('Convert returned energy independently', () => {
    const result = extractTelemetry({
        aenergy: { total: 5000 },
        ret_aenergy: { total: 1500 }
    });

    assert.equal(result.energyKWh, 5);
    assert.equal(result.returnedEnergyKWh, 1.5);
});

test('Reject invalid numeric measurements', () => {
    const result = extractTelemetry({
        apower: NaN,
        voltage: Infinity,
        current: '5.2',
        freq: -50,
        aenergy: { total: -100 },
        temperature: { tC: '32.9' }
    });

    assert.equal(result.powerW, null);
    assert.equal(result.voltageV, null);
    assert.equal(result.currentA, null);
    assert.equal(result.frequencyHz, null);
    assert.equal(result.energyKWh, null);
    assert.equal(result.temperatureC, null);
});

test('Preserve signed active power measurements', () => {
    const result = extractTelemetry({
        apower: -150
    });

    assert.equal(result.powerW, -150);
});

test('Preserve valid negative temperature', () => {
    const result = extractTelemetry({
        temperature: { tC: -5 }
    });

    assert.equal(result.temperatureC, -5);
});

test('Reject impossible temperature', () => {
    const result = extractTelemetry({
        temperature: { tC: -300 }
    });

    assert.equal(result.temperatureC, null);
});

test('Handle missing status safely', () => {
    const result = extractTelemetry(null);

    assert.ok(
        Object.values(result).every(value => value === null)
    );

    assert.equal(hasPowerTelemetry(result), false);
});

test('Handle partial telemetry independently', () => {
    const result = extractTelemetry({
        voltage: 240,
        apower: null
    });

    assert.equal(result.voltageV, 240);
    assert.equal(result.powerW, null);
    assert.equal(hasPowerTelemetry(result), true);
});

test('Do not modify original Shelly response', () => {
    const status = Object.freeze({
        output: false,
        apower: 0,
        aenergy: Object.freeze({ total: 2500 })
    });

    const result = extractTelemetry(status);

    assert.equal(result.energyKWh, 2.5);
    assert.equal(status.aenergy.total, 2500);
});

test('Report actual device counter after energy reset', () => {
    const before = extractTelemetry({
        aenergy: { total: 5000 }
    });

    const after = extractTelemetry({
        aenergy: { total: 100 }
    });

    assert.equal(before.energyKWh, 5);
    assert.equal(after.energyKWh, 0.1);
});
