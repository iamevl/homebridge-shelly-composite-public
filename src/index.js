'use strict';

const {
    bindEnergyCharacteristics
} = require('./energy-binding');

const {
    createEnergyCharacteristics
} = require('./energy-characteristics');

const { ShellyRPC } = require('./shelly-rpc');
const { DeviceMonitor } = require('./device-monitor');
const { RelayCoordinator } = require('./relay-coordinator');
const { IdentityGuard } = require('./identity-guard');
const { RelayController } = require('./relay-controller');
const { validateGroups } = require('./config-validator');

const {
    configureSequencedAccessory
} = require('./sequenced-accessory');

const PLUGIN_NAME = 'homebridge-shelly-composite';
const PLATFORM_NAME = 'ShellyComposite';

class ShellyCompositePlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config || {};
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.accessories = new Map();
        this.monitors = new Map();
        this.coordinators = new Map();
        this.sequenceRuntimes = new Map();
        this.shuttingDown = false;

        this.api.on('shutdown', () => {
            this.shuttingDown = true;

            for (const runtime of this.sequenceRuntimes.values()) {
                runtime.stop();
            }

            this.sequenceRuntimes.clear();

            for (const coordinator of this.coordinators.values()) {
                coordinator.close();
            }

            this.coordinators.clear();
            for (const monitor of this.monitors.values()) {
                monitor.stop();
            }
            this.monitors.clear();
        });

        this.api.on('didFinishLaunching', () => {
            this.discoverAccessories();
        });
    }

    configureAccessory(accessory) {
        this.accessories.set(accessory.UUID, accessory);
    }

    discoverAccessories() {
        if (this.shuttingDown) {
            return;
        }

        if ([...this.coordinators.values()].some(
            coordinator => coordinator.rpc.allowWrites === true
        )) {
            this.log.warn(
                'Write-enabled configuration requires a restart to reload'
            );
            return;
        }

        if (this.sequenceRuntimes.size > 0) {
            this.log.warn(
                'Sequenced configuration requires restart to reload'
            );
            return;
        }

        const groups = this.config.groups;

        try {
            validateGroups(groups);
        } catch (error) {
            this.log.error(
                `Configuration rejected: ${error.message}`
            );
            return;
        }

        const seen = new Set();
        let configurationFailed = false;

        for (const group of groups) {
            try {
                if (typeof group.id !== 'string' ||
                    !group.id.trim() ||
                    typeof group.name !== 'string' ||
                    !group.name.trim() ||
                    !Array.isArray(group.devices) ||
                    !group.devices.length) {
                    throw new Error('Invalid group configuration');
                }

                const ids = new Set();

                const devices = group.devices.map(device => {
                    if (typeof device.id !== 'string' ||
                        !device.id.trim() ||
                        ids.has(device.id) ||
                        typeof device.name !== 'string' ||
                        !device.name.trim()) {
                        throw new Error('Invalid or duplicate device ID');
                    }

                    ids.add(device.id);

                    const switchId = device.switchId ?? 0;

                    if (!Number.isInteger(switchId) ||
                        switchId < 0) {
                        throw new Error('Invalid switch ID');
                    }

                    const { password, ...settings } = device;

                    return {
                        ...settings,
                        switchId,
                        rpc: new ShellyRPC({
                            host: device.host,
                            timeout: 5000,
                            allowWrites: device.allowWrites === true,
                            password
                        })
                    };
                });

                const uuid = this.api.hap.uuid.generate(
                    `${PLUGIN_NAME}:${group.id}`
                );

                if (seen.has(uuid)) {
                    throw new Error('Duplicate group ID');
                }

                seen.add(uuid);

                let accessory = this.accessories.get(uuid);
                const isNew = !accessory;

                if (isNew) {
                    accessory = new this.api.platformAccessory(
                        group.name,
                        uuid
                    );
                }

                accessory.context.groupId = group.id;

                accessory.getService(
                    this.Service.AccessoryInformation
                )
                    .setCharacteristic(
                        this.Characteristic.Manufacturer,
                        'Shelly Composite'
                    )
                    .setCharacteristic(
                        this.Characteristic.Model,
                        'Composite Accessory'
                    )
                    .setCharacteristic(
                        this.Characteristic.SerialNumber,
                        group.id
                    );

                if (group.mode === 'sequenced') {
                    const subtype = configureSequencedAccessory(
                        this, accessory, group, devices
                    );

                    ids.clear();
                    ids.add(subtype);
                } else {
                    for (const device of devices) {
                        this.configureSwitch(accessory, device);
                    }
                }

                for (const service of [...accessory.services]) {
                    if (service.UUID === this.Service.Switch.UUID &&
                        !ids.has(service.subtype)) {
                        const key = `${accessory.UUID}:${service.subtype}`;
                        const monitor = this.monitors.get(key);

                        if (monitor) {
                            monitor.stop();
                            this.monitors.delete(key);

                            const coordinator = this.coordinators.get(key);

                            if (coordinator) {
                                coordinator.close();
                                this.coordinators.delete(key);
                            }
                        }

                        accessory.removeService(service);
                    }
                }

                if (isNew) {
                    this.api.registerPlatformAccessories(
                        PLUGIN_NAME,
                        PLATFORM_NAME,
                        [accessory]
                    );

                    this.accessories.set(uuid, accessory);
                } else {
                    this.api.updatePlatformAccessories([accessory]);
                }

                this.log.info(
                    `Configured ${group.name} (${group.mode === 'sequenced' ? 1 : devices.length} switches)`
                );

            } catch (error) {
                configurationFailed = true;
                this.log.error(
                    `Group configuration failed: ${error.message}`
                );
            }
        }

        if (configurationFailed) {
            this.log.warn(
                'Configuration errors detected; cached accessory cleanup skipped'
            );
            return;
        }

        for (const [uuid, accessory] of this.accessories) {
            if (seen.has(uuid)) {
                continue;
            }

            for (const [key, monitor] of this.monitors) {
                if (key.startsWith(`${uuid}:`)) {
                    monitor.stop();
                    this.monitors.delete(key);

                    const coordinator = this.coordinators.get(key);

                    if (coordinator) {
                        coordinator.close();
                        this.coordinators.delete(key);
                    }
                }
            }

            this.api.unregisterPlatformAccessories(
                PLUGIN_NAME,
                PLATFORM_NAME,
                [accessory]
            );

            this.accessories.delete(uuid);
            this.log.info(
                `Removed obsolete accessory: ${accessory.displayName}`
            );
        }
    }

    configureSwitch(accessory, device) {
        const service = accessory.getServiceById(
            this.Service.Switch,
            device.id
        ) || accessory.addService(
            this.Service.Switch,
            device.name,
            device.id
        );

        service.setCharacteristic(
            this.Characteristic.Name,
            device.name
        );

        const characteristic = service.getCharacteristic(
            this.Characteristic.On
        );

        const key = `${accessory.UUID}:${device.id}`;

        const previous = this.monitors.get(key);

        if (previous) {
            previous.stop();
        }

        const previousCoordinator = this.coordinators.get(key);

        if (previousCoordinator) {
            previousCoordinator.close();
        }

        const identityGuard = device.expectedDeviceId
            ? new IdentityGuard({
                rpc: device.rpc,
                expectedDeviceId: device.expectedDeviceId
            })
            : null;

        const coordinator = new RelayCoordinator({
            rpc: device.rpc,
            switchId: device.switchId,
            identityGuard
        });

        this.coordinators.set(key, coordinator);

        const controller = new RelayController({
            rpc: coordinator,
            switchId: device.switchId,
            allowWrites: device.allowWrites === true
        });

        const communicationError = () =>
            new this.api.hap.HapStatusError(
                this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
            );

        let switching = false;

        let energyBinding = null;

        if (device.powerMonitoring === true) {
            energyBinding = bindEnergyCharacteristics({
                hap: this.api.hap,
                service,
                isActive: () =>
                    !this.shuttingDown &&
                    this.monitors.get(key) === monitor
            });
        } else if (
            typeof service.testCharacteristic === 'function'
        ) {
            const types = createEnergyCharacteristics(
                this.api.hap
            );

            for (const Type of Object.values(types)) {
                if (service.testCharacteristic(Type)) {
                    service.removeCharacteristic(
                        service.getCharacteristic(Type)
                    );
                }
            }
        }

        const monitor = new DeviceMonitor({
            rpc: coordinator,
            switchId: device.switchId,
            interval: 5000,

            onStop: () => {
                energyBinding?.unavailable();
            },

            onStatus: status => {
                if (this.shuttingDown ||
                    this.monitors.get(key) !== monitor) {
                    return;
                }

                if (!switching) {
                    characteristic.updateValue(status.output);
                    energyBinding?.update(status);
                }
            },

            onAvailability: (available, error) => {
                if (this.shuttingDown ||
                    this.monitors.get(key) !== monitor) {
                    return;
                }

                if (available) {
                    this.log.info(
                        `${device.name}: Device available`
                    );
                } else {
                    this.log.warn(
                        `${device.name}: ${error.message}`
                    );

                    energyBinding?.unavailable();

                    if (!switching) {
                        characteristic.updateValue(
                            communicationError()
                        );
                    }
                }
            }
        });

        this.monitors.set(key, monitor);

        characteristic
            .onGet(async () => {
                if (switching ||
                    this.shuttingDown ||
                    this.monitors.get(key) !== monitor) {
                    throw communicationError();
                }

                const status = await monitor.poll();

                if (!status ||
                    switching ||
                    this.shuttingDown ||
                    this.monitors.get(key) !== monitor) {
                    throw communicationError();
                }

                return status.output;
            })
            .onSet(async value => {
                if (device.allowWrites !== true) {
                    this.log.warn(
                        `${device.name}: Relay control disabled`
                    );

                    throw new this.api.hap.HapStatusError(
                        this.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC
                    );
                }

                if (this.shuttingDown ||
                    this.monitors.get(key) !== monitor ||
                    !identityGuard) {
                    throw communicationError();
                }

                if (switching) {
                    throw communicationError();
                }

                switching = true;

                try {
                    energyBinding?.unavailable();

                    if (monitor.inFlight) {
                        await monitor.inFlight;
                    }

                    if (this.shuttingDown ||
                        this.monitors.get(key) !== monitor) {
                        throw communicationError();
                    }

                    if (value === true && device.powerRecovery !== undefined) {
                        await identityGuard.verify();
                        const config = await device.rpc.getSwitchConfig(device.switchId);
                        const expected = device.powerRecovery === 'restore'
                            ? 'restore_last' : device.powerRecovery;
                        if (config.initial_state !== expected) {
                            throw new Error('Hardware power recovery mismatch');
                        }
                        if (this.shuttingDown ||
                            this.monitors.get(key) !== monitor) {
                            throw communicationError();
                        }
                    }

                    await controller.setState(value);

                    if (monitor.inFlight) {
                        await monitor.inFlight;
                    }

                    const status = await monitor.poll();

                    if (!status || status.output !== value) {
                        throw new Error(
                            'Unable to confirm requested relay state'
                        );
                    }

                    if (this.shuttingDown ||
                        this.monitors.get(key) !== monitor) {
                        throw communicationError();
                    }

                    characteristic.updateValue(status.output);
                    energyBinding?.update(status);

                } catch (error) {
                    this.log.warn(
                        `${device.name}: Relay operation failed: ${error.message}`
                    );

                    if (!this.shuttingDown &&
                        this.monitors.get(key) === monitor) {

                        if (monitor.inFlight) {
                            await monitor.inFlight;
                        }

                        const recovered = await monitor.poll();

                        if (!this.shuttingDown &&
                            this.monitors.get(key) === monitor) {
                            characteristic.updateValue(
                                recovered
                                    ? recovered.output
                                    : communicationError()
                            );

                            if (recovered) {
                                energyBinding?.update(recovered);
                            } else {
                                energyBinding?.unavailable();
                            }
                        }
                    }

                    throw communicationError();

                } finally {
                    switching = false;
                }
            });

        monitor.start();
    }
}

module.exports = api => {
    api.registerPlatform(
        PLUGIN_NAME,
        PLATFORM_NAME,
        ShellyCompositePlatform
    );
};
