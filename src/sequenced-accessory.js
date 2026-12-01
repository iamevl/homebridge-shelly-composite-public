'use strict';

const path = require('node:path');
const { OperationJournal } = require('./operation-journal');
const { IdentityGuard } = require('./identity-guard');
const { RelayCoordinator } = require('./relay-coordinator');
const { DeviceMonitor } = require('./device-monitor');

const {
    ApplianceStateTracker
} = require('./appliance-state-tracker');

const {
    ApplianceController
} = require('./appliance-controller');

const {
    bindEnergyCharacteristics
} = require('./energy-binding');

function configureSequencedAccessory(platform, accessory, group, devices) {
    const sequence = group.sequence;

    const powerDevice = devices.find(
        device => device.id === sequence.powerDeviceId
    );

    const triggerDevice = devices.find(
        device => device.id === sequence.triggerDeviceId
    );

    if (!powerDevice || !triggerDevice) {
        throw new Error('Invalid sequence devices');
    }

    const writable =
        powerDevice.rpc.allowWrites === true &&
        triggerDevice.rpc.allowWrites === true;

    const journal = writable
        ? new OperationJournal({
            directory: path.join(
                platform.api.user.storagePath(),
                'shelly-composite-journal'
            ),
            identity: JSON.stringify([
                powerDevice.expectedDeviceId.toLowerCase(),
                powerDevice.switchId,
                triggerDevice.expectedDeviceId.toLowerCase(),
                triggerDevice.switchId
            ])
        })
        : null;

    function coordinator(device) {
        return new RelayCoordinator({
            rpc: device.rpc,
            switchId: device.switchId,
            identityGuard: new IdentityGuard({
                rpc: device.rpc,
                expectedDeviceId: device.expectedDeviceId
            })
        });
    }

    const power = coordinator(powerDevice);
    const trigger = coordinator(triggerDevice);

    const controller = new ApplianceController({
        ...sequence,
        power,
        trigger,
        allowShutdown:
            writable && sequence.allowShutdown === true
    });

    const tracker = new ApplianceStateTracker({
        confirmationSamples:
            sequence.confirmationSamples ?? 2,
        idlePowerThresholdW:
            sequence.idlePowerThresholdW ?? 10,
        activePowerThresholdW:
            sequence.activePowerThresholdW ?? 100
    });

    const subtype = 'sequenced-appliance';

    const service = accessory.getServiceById(
        platform.Service.Switch,
        subtype
    ) || accessory.addService(
        platform.Service.Switch,
        group.name,
        subtype
    );

    service.setCharacteristic(
        platform.Characteristic.Name,
        group.name
    );

    const characteristic = service.getCharacteristic(
        platform.Characteristic.On
    );

    let closed = false;
    let refreshing = null;
    let timer = null;
    let pending = null;
    let requested = null;
    let operationFailed = false;
    let startupVerification = null;
    let shutdownPending = null;

    const isActive = () =>
        !closed && !platform.shuttingDown;

    const communicationError = () =>
        new platform.api.hap.HapStatusError(
            platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
        );

    const energy = bindEnergyCharacteristics({
        hap: platform.api.hap,
        service,
        isActive
    });

    const powerMonitor = new DeviceMonitor({
        rpc: power,
        switchId: powerDevice.switchId
    });

    const triggerMonitor = new DeviceMonitor({
        rpc: trigger,
        switchId: triggerDevice.switchId
    });

    async function performRefresh() {
        if (!isActive()) {
            throw communicationError();
        }

        await Promise.all([
            powerMonitor.poll(),
            triggerMonitor.poll()
        ]);

        if (!isActive()) {
            throw communicationError();
        }

        const supply = powerMonitor.getSnapshot();
        const contact = triggerMonitor.getSnapshot();

        const result = tracker.observe({
            power: supply,
            trigger: contact,
            pulseLockout: trigger.getSnapshot().pulseLockout
        });

        if (supply.available === true) {
            energy.update(supply.status);
        } else {
            energy.unavailable();
        }

        if (pending || startupVerification || shutdownPending ||
            journal?.isBlocked() ||
            !result.confirmed ||
            result.triggerOn !== false ||
            typeof result.supplyOn !== 'boolean') {
            characteristic.updateValue(communicationError());
            throw communicationError();
        }

        characteristic.updateValue(result.supplyOn);

        return result.supplyOn;
    }

    function refresh() {
        if (!refreshing) {
            refreshing = performRefresh().finally(() => {
                refreshing = null;
            });
        }

        return refreshing;
    }

    async function cycle() {
        try {
            await refresh();
        } catch {
            // Unavailable or unconfirmed observations are
            // represented by a communication error.
        } finally {
            if (isActive()) {
                timer = setTimeout(() => {
                    void cycle();
                }, 5000);

                timer.unref();
            }
        }
    }

    characteristic
        .onGet(() => refresh())
        .onSet(async value => {
            if (!writable ||
                (value === false &&
                 sequence.allowShutdown !== true)) {
                throw new platform.api.hap.HapStatusError(
                    platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC
                );
            }

            if (!isActive() || typeof value !== 'boolean') {
                throw communicationError();
            }

            try {
                if (shutdownPending) {
                    if (value) throw new Error('Shutdown takes priority');
                    await shutdownPending;
                    return;
                }

                if (startupVerification) {
                    if (value) throw new Error('Startup verification pending');
                    startupVerification.cancelled = true;
                }

                if (pending) {
                    if (requested === value) {
                        await pending;
                        return;
                    }

                    if (value === true) {
                        throw new Error('Shutdown takes priority');
                    }

                    operationFailed = true;
                    shutdownPending = controller.setState(false)
                        .finally(() => { shutdownPending = null; });
                    const result = await shutdownPending;
                    if (result.supplyOffVerified !== true) {
                        throw new Error('Shutdown not confirmed');
                    }
                    return;
                }

                if (value === true) {
                    const verification = { cancelled: false };
                    startupVerification = verification;
                    try {
                        for (const device of [powerDevice, triggerDevice]) {
                            const guard = new IdentityGuard({
                                rpc: device.rpc,
                                expectedDeviceId: device.expectedDeviceId
                            });
                            await guard.verify();
                            if (verification.cancelled || !isActive()) {
                                throw new Error('Startup verification cancelled');
                            }
                            const config = await device.rpc.getSwitchConfig(device.switchId);
                            const preference = device.powerRecovery ?? 'off';
                            const expected = preference === 'restore' ? 'restore_last' : preference;
                            if (config.initial_state !== expected ||
                                (device === triggerDevice && expected !== 'off')) {
                                throw new Error('Hardware power recovery mismatch');
                            }
                            if (verification.cancelled || !isActive()) {
                                throw new Error('Startup verification cancelled');
                            }
                        }
                    } finally {
                        if (startupVerification === verification) startupVerification = null;
                    }
                    if (verification.cancelled || pending || shutdownPending || !isActive()) {
                        throw new Error('Operation state changed during verification');
                    }
                }

                const existingBlock = journal.isBlocked();

                if (existingBlock && value === true) {
                    throw new Error(
                        'Unresolved operation requires review'
                    );
                }

                // Authorised shutdown remains possible during
                // lockout, but must never erase an older fault.
                if (!existingBlock) {
                    journal.begin(value ? 'START' : 'STOP');
                }

                requested = value;
                operationFailed = false;

                const operation = controller.setState(value);
                pending = operation;

                try {
                    const result = await operation;

                    if (value === true &&
                        result.confirmedState !== 'ACTIVE') {
                        throw new Error('Startup not confirmed');
                    }

                    if (value === false &&
                        result.supplyOffVerified !== true) {
                        throw new Error('Shutdown not confirmed');
                    }

                    if (!existingBlock &&
                        !operationFailed &&
                        isActive()) {
                        journal.complete();
                    }
                } finally {
                    if (pending === operation) {
                        pending = null;
                        requested = null;
                    }
                }
            } catch {
                platform.log.warn(
                    'Sequenced appliance operation rejected or failed'
                );

                throw communicationError();
            }
        });

    const runtime = {
        stop() {
            if (closed) return;

            closed = true;
            clearTimeout(timer);

            energy.unavailable();

            powerMonitor.stop();
            triggerMonitor.stop();

            void controller.close();

            power.close();
            trigger.close();
        }
    };

    platform.sequenceRuntimes.set(accessory.UUID, runtime);

    void cycle();

    return subtype;
}

module.exports = { configureSequencedAccessory };
