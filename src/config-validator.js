'use strict';

const { isIPv4 } = require('node:net');

function validateGroups(groups) {
    if (!Array.isArray(groups)) {
        throw new Error('Groups must be an array');
    }

    const groupIds = new Set();
    const endpoints = new Set();

    for (const group of groups) {
        if (!group ||
            typeof group.id !== 'string' ||
            !group.id.trim() ||
            typeof group.name !== 'string' ||
            !group.name.trim()) {
            throw new Error('Invalid group configuration');
        }

        if (groupIds.has(group.id)) {
            throw new Error(
                `Duplicate group ID: ${group.id}`
            );
        }

        groupIds.add(group.id);

        if (!Array.isArray(group.devices) ||
            !group.devices.length) {
            throw new Error(
                `${group.name}: No devices configured`
            );
        }

        const deviceIds = new Set();

        for (const device of group.devices) {
            if (!device ||
                typeof device.id !== 'string' ||
                !device.id.trim() ||
                typeof device.name !== 'string' ||
                !device.name.trim()) {
                throw new Error(
                    `${group.name}: Invalid device configuration`
                );
            }

            if (deviceIds.has(device.id)) {
                throw new Error(
                    `${group.name}: Duplicate device ID`
                );
            }

            deviceIds.add(device.id);

            if (typeof device.host !== 'string' ||
                !isIPv4(device.host)) {
                throw new Error(
                    `${device.name}: Invalid IPv4 address`
                );
            }

            if (device.expectedDeviceId !== undefined &&
                (typeof device.expectedDeviceId !== 'string' ||
                 !device.expectedDeviceId.trim())) {
                throw new Error(
                    `${device.name}: Invalid expected hardware identity`
                );
            }

            if (device.password !== undefined &&
                (typeof device.password !== 'string' ||
                 device.password.length === 0)) {
                throw new Error(
                    'Invalid Shelly authentication credentials'
                );
            }

            if (device.allowWrites !== undefined &&
                typeof device.allowWrites !== 'boolean') {
                throw new Error(
                    `${device.name}: allowWrites must be boolean`
                );
            }

            if (device.allowWrites === true &&
                !device.expectedDeviceId) {
                throw new Error(
                    `${device.name}: Hardware identity required for relay control`
                );
            }

            if (device.powerMonitoring !== undefined &&
                typeof device.powerMonitoring !== 'boolean') {
                throw new Error(
                    `${device.name}: powerMonitoring must be boolean`
                );
            }

            if (device.powerRecovery !== undefined &&
                !['off', 'on', 'restore'].includes(device.powerRecovery)) {
                throw new Error('Invalid power recovery preference');
            }

            const switchId = device.switchId ?? 0;

            if (!Number.isInteger(switchId) ||
                switchId < 0) {
                throw new Error(
                    `${device.name}: Invalid switch ID`
                );
            }

            const endpoint = `${device.host}:${switchId}`;

            if (endpoints.has(endpoint)) {
                throw new Error(
                    `Duplicate physical relay: ${endpoint}`
                );
            }

            endpoints.add(endpoint);
        }

        const mode = group.mode ?? 'independent';

        if (!['independent', 'sequenced'].includes(mode)) {
            throw new Error('Invalid accessory mode');
        }

        if (mode === 'sequenced') {
            validateSequence(group);
        }
    }

    return true;
}


function validateSequence(group) {
    const sequence = group.sequence;

    if (!sequence ||
        typeof sequence !== 'object' ||
        Array.isArray(sequence)) {
        throw new Error('Sequence configuration required');
    }

    if (group.devices.length !== 2) {
        throw new Error('Sequenced mode requires exactly two devices');
    }

    const power = group.devices.find(
        device => device.id === sequence.powerDeviceId
    );

    const trigger = group.devices.find(
        device => device.id === sequence.triggerDeviceId
    );

    if (!power || !trigger || power === trigger) {
        throw new Error('Invalid sequence device assignments');
    }

    if ((trigger.powerRecovery ?? 'off') !== 'off') {
        throw new Error('Sequence trigger must recover to OFF');
    }

    if (power.powerMonitoring !== true) {
        throw new Error('Sequence supply requires power monitoring');
    }

    if (!power.expectedDeviceId || !trigger.expectedDeviceId) {
        throw new Error('Sequence requires both hardware identities');
    }

    if (power.expectedDeviceId.toLowerCase() ===
        trigger.expectedDeviceId.toLowerCase()) {
        throw new Error('Sequence requires separate hardware devices');
    }

    const integer = (name, fallback, min, max) => {
        const value = sequence[name] ?? fallback;

        if (!Number.isSafeInteger(value) ||
            value < min || value > max) {
            throw new Error(`Invalid sequence ${name}`);
        }

        return value;
    };

    const delay = integer(
        'startupDelayMs', 2000, 0, 60000
    );

    const pulse = integer(
        'triggerPulseMs', 500, 100, 5000
    );

    const timeout = integer(
        'startupTimeoutMs', 30000, 1000, 300000
    );

    integer('shutdownTimeoutMs', 30000, 1000, 300000);
    integer('confirmationSamples', 2, 2, 10);

    if (timeout <= delay + pulse) {
        throw new Error('Insufficient sequence startup timeout');
    }

    const idle = sequence.idlePowerThresholdW ?? 10;
    const active = sequence.activePowerThresholdW ?? 100;

    if (!Number.isFinite(idle) || idle < 0 ||
        !Number.isFinite(active) || active <= idle) {
        throw new Error('Invalid sequence power thresholds');
    }

    if (sequence.allowShutdown !== undefined &&
        typeof sequence.allowShutdown !== 'boolean') {
        throw new Error('Invalid sequence shutdown permission');
    }

    if ((power.allowWrites === true) !==
        (trigger.allowWrites === true)) {
        throw new Error(
            'Both sequence devices require matching write permissions'
        );
    }
}

module.exports = { validateGroups };
