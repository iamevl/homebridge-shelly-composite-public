'use strict';

const { extractTelemetry } = require('./energy-telemetry');

const ApplianceState = Object.freeze({
    OFF: 'OFF',
    IDLE: 'IDLE',
    ACTIVE: 'ACTIVE',
    UNCERTAIN: 'UNCERTAIN',
    FAULT: 'FAULT',
    UNAVAILABLE: 'UNAVAILABLE'
});

function validateThresholds({
    idlePowerThresholdW = 10,
    activePowerThresholdW = 100
} = {}) {
    if (!Number.isFinite(idlePowerThresholdW) ||
        idlePowerThresholdW < 0) {
        throw new Error('Invalid idle power threshold');
    }

    if (!Number.isFinite(activePowerThresholdW) ||
        activePowerThresholdW <= idlePowerThresholdW) {
        throw new Error('Invalid active power threshold');
    }

    return {
        idlePowerThresholdW,
        activePowerThresholdW
    };
}

function observedOutput(observation) {
    if (observation?.available !== true ||
        typeof observation.status?.output !== 'boolean') {
        return null;
    }

    return observation.status.output;
}

function classifyApplianceState(
    observation = {},
    options = {}
) {
    const {
        idlePowerThresholdW,
        activePowerThresholdW
    } = validateThresholds(options);

    const {
        power,
        trigger,
        pulseLockout
    } = observation ?? {};

    const supplyOn = observedOutput(power);
    const triggerOn = observedOutput(trigger);

    const telemetry = extractTelemetry(
        supplyOn === null ? null : power.status
    );

    const powerW =
        telemetry.powerW !== null &&
        telemetry.powerW >= 0
            ? telemetry.powerW
            : null;

    const available =
        supplyOn !== null &&
        triggerOn !== null &&
        powerW !== null &&
        typeof pulseLockout === 'boolean';

    let activity = null;

    if (powerW !== null) {
        if (powerW <= idlePowerThresholdW) {
            activity = 'LOW';
        } else if (powerW >= activePowerThresholdW) {
            activity = 'HIGH';
        } else {
            activity = 'INTERMEDIATE';
        }
    }

    const result = (state, reason) => ({
        state,
        reason,
        available,
        supplyOn,
        triggerOn,
        powerW,
        activity,
        pulseLockout:
            typeof pulseLockout === 'boolean'
                ? pulseLockout
                : null
    });

    if (pulseLockout === true) {
        return result(
            ApplianceState.FAULT,
            'PULSE_LOCKOUT'
        );
    }

    if (triggerOn === true) {
        return result(
            ApplianceState.FAULT,
            'TRIGGER_NOT_RELEASED'
        );
    }

    if (supplyOn === null) {
        return result(
            ApplianceState.UNAVAILABLE,
            'SUPPLY_STATUS_UNAVAILABLE'
        );
    }

    if (triggerOn === null) {
        return result(
            ApplianceState.UNAVAILABLE,
            'TRIGGER_STATUS_UNAVAILABLE'
        );
    }

    if (typeof pulseLockout !== 'boolean') {
        return result(
            ApplianceState.UNAVAILABLE,
            'LOCKOUT_STATUS_UNAVAILABLE'
        );
    }

    if (powerW === null) {
        return result(
            ApplianceState.UNAVAILABLE,
            'POWER_TELEMETRY_UNAVAILABLE'
        );
    }

    if (supplyOn === false) {
        if (activity === 'LOW') {
            return result(
                ApplianceState.OFF,
                'SUPPLY_OFF_LOW_CONSUMPTION'
            );
        }

        return result(
            ApplianceState.UNCERTAIN,
            'SUPPLY_OFF_UNEXPECTED_CONSUMPTION'
        );
    }

    if (activity === 'HIGH') {
        return result(
            ApplianceState.ACTIVE,
            'OPERATING_CONSUMPTION'
        );
    }

    if (activity === 'LOW') {
        return result(
            ApplianceState.IDLE,
            'POWERED_LOW_CONSUMPTION'
        );
    }

    return result(
        ApplianceState.UNCERTAIN,
        'INTERMEDIATE_CONSUMPTION'
    );
}

module.exports = {
    ApplianceState,
    validateThresholds,
    classifyApplianceState
};
