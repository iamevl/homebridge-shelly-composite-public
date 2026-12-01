'use strict';

const { performance } = require('node:perf_hooks');

const {
    setTimeout: sleep
} = require('node:timers/promises');

const {
    ApplianceState
} = require('./appliance-state');

const {
    ApplianceStateTracker
} = require('./appliance-state-tracker');

class ApplianceController {
    #power;
    #trigger;
    #tracker;
    #options;
    #operation = null;
    #shutdownPending = null;
    #closed = false;
    #requestedOn = null;
    #phase = 'IDLE';
    #fault = null;
    #startupBlocked = false;

    constructor({
        power,
        trigger,
        startupDelayMs = 2000,
        triggerPulseMs = 500,
        startupTimeoutMs = 30000,
        shutdownTimeoutMs = 30000,
        confirmationIntervalMs = 1000,
        confirmationSamples = 2,
        idlePowerThresholdW = 10,
        activePowerThresholdW = 100,
        allowShutdown = false
    } = {}) {
        for (const device of [power, trigger]) {
            if (!device ||
                typeof device.getSwitchStatus !== 'function' ||
                typeof device.getSnapshot !== 'function' ||
                typeof device.setSwitch !== 'function') {
                throw new Error('Invalid relay coordinator');
            }
        }

        if (power === trigger) {
            throw new Error('Separate relay coordinators required');
        }

        if (typeof trigger.pulseSwitch !== 'function') {
            throw new Error('Timed trigger operation required');
        }

        const validateInteger = (name, value, min, max) => {
            if (!Number.isSafeInteger(value) ||
                value < min ||
                value > max) {
                throw new Error(`Invalid ${name}`);
            }
        };

        validateInteger(
            'startup delay', startupDelayMs, 0, 60000
        );

        validateInteger(
            'trigger pulse', triggerPulseMs, 100, 5000
        );

        validateInteger(
            'startup timeout', startupTimeoutMs, 1000, 300000
        );

        validateInteger(
            'shutdown timeout', shutdownTimeoutMs, 1000, 300000
        );

        validateInteger(
            'confirmation interval',
            confirmationIntervalMs, 1, 5000
        );

        if (startupTimeoutMs <= startupDelayMs + triggerPulseMs) {
            throw new Error('Startup timeout is insufficient');
        }

        if (typeof allowShutdown !== 'boolean') {
            throw new Error('Invalid shutdown permission');
        }

        this.#power = power;
        this.#trigger = trigger;

        this.#tracker = new ApplianceStateTracker({
            confirmationSamples,
            idlePowerThresholdW,
            activePowerThresholdW
        });

        this.#options = Object.freeze({
            startupDelayMs,
            triggerPulseMs,
            startupTimeoutMs,
            shutdownTimeoutMs,
            confirmationIntervalMs,
            confirmationSamples,
            idlePowerThresholdW,
            activePowerThresholdW,
            allowShutdown
        });
    }

    #check(operation) {
        if (this.#closed) {
            throw new Error('Appliance controller is closed');
        }

        if (operation.signal.aborted) {
            throw new Error('Appliance operation cancelled');
        }

        if (performance.now() >= operation.deadline) {
            throw new Error('Appliance operation timed out');
        }
    }

    async #wait(ms, operation) {
        this.#check(operation);

        const remaining =
            operation.deadline - performance.now();

        await sleep(
            Math.max(0, Math.min(ms, remaining)),
            undefined,
            { signal: operation.signal }
        );

        this.#check(operation);
    }

    #requireWritable(device) {
        if (device.closed ||
            device.rpc?.allowWrites !== true ||
            !device.identityGuard) {
            throw new Error('Relay write permission unavailable');
        }

        const snapshot = device.getSnapshot();

        if (snapshot.closed ||
            snapshot.writePending ||
            snapshot.pulseLockout !== false) {
            throw new Error('Relay operation is blocked');
        }
    }

    async #read(device) {
        try {
            const status = await device.getSwitchStatus();

            return {
                available: true,
                lastSuccess: Date.now(),
                status
            };
        } catch {
            return {
                available: false,
                lastSuccess: null,
                status: null
            };
        }
    }

    async #observe(operation) {
        this.#check(operation);

        const [power, trigger] = await Promise.all([
            this.#read(this.#power),
            this.#read(this.#trigger)
        ]);

        const result = this.#tracker.observe({
            power,
            trigger,
            pulseLockout:
                this.#trigger.getSnapshot().pulseLockout
        });

        this.#check(operation);

        return result;
    }

    #requireUsable(result) {
        if (result.state === ApplianceState.FAULT ||
            result.state === ApplianceState.UNAVAILABLE ||
            result.state === ApplianceState.UNCERTAIN) {
            throw new Error(
                `Unsafe appliance observation: ${result.state}`
            );
        }
    }

    async #confirm(allowed, operation) {
        while (true) {
            const result = await this.#observe(operation);

            this.#requireUsable(result);

            if (!allowed.includes(result.state)) {
                throw new Error(
                    `Unexpected appliance state: ${result.state}`
                );
            }

            if (result.confirmed &&
                allowed.includes(result.confirmedState)) {
                return result;
            }

            await this.#wait(
                this.#options.confirmationIntervalMs,
                operation
            );
        }
    }

    async #start(operation) {
        this.#phase = 'STARTING';

        if (this.#startupBlocked) {
            throw new Error(
                'Startup blocked following uncertain operation'
            );
        }

        this.#requireWritable(this.#power);
        this.#requireWritable(this.#trigger);

        this.#tracker.reset();

        const initial = await this.#confirm([
            ApplianceState.OFF,
            ApplianceState.IDLE,
            ApplianceState.ACTIVE
        ], operation);

        if (initial.confirmedState === ApplianceState.ACTIVE) {
            return initial;
        }

        if (initial.confirmedState !== ApplianceState.OFF) {
            throw new Error(
                'Already powered appliance has ambiguous state'
            );
        }

        this.#check(operation);

        operation.writeAttempted = true;

        const powered = await this.#power.setSwitch(true, undefined, operation.signal);

        if (powered?.output !== true) {
            throw new Error('Main Power ON not verified');
        }

        this.#check(operation);

        await this.#wait(
            this.#options.startupDelayMs,
            operation
        );

        // Do not carry pre-write confirmation into startup.
        this.#tracker.reset();

        const ready = await this.#confirm([
            ApplianceState.IDLE,
            ApplianceState.ACTIVE
        ], operation);

        if (ready.confirmedState === ApplianceState.ACTIVE) {
            return ready;
        }

        this.#requireWritable(this.#trigger);

        this.#check(operation);

        const pulse = await this.#trigger.pulseSwitch(
            this.#options.triggerPulseMs,
            { signal: operation.signal }
        );

        if (pulse?.acknowledged !== true ||
            pulse?.released !== true ||
            pulse?.status?.output !== false ||
            pulse?.durationMs !== this.#options.triggerPulseMs) {
            throw new Error('Trigger pulse not verified');
        }

        this.#check(operation);

        this.#tracker.reset();

        while (true) {
            const result = await this.#observe(operation);

            this.#requireUsable(result);

            if (result.supplyOn !== true ||
                result.triggerOn !== false) {
                throw new Error(
                    'Unexpected relay state after trigger'
                );
            }

            if (result.confirmedState === ApplianceState.ACTIVE &&
                result.confirmed) {
                return result;
            }

            await this.#wait(
                this.#options.confirmationIntervalMs,
                operation
            );
        }
    }

    async #stop(operation) {
        this.#phase = 'STOPPING';

        if (!this.#options.allowShutdown) {
            throw new Error(
                'Appliance shutdown has not been authorised'
            );
        }

        this.#check(operation);

        const initial = await this.#read(this.#power);

        this.#check(operation);

        if (!initial.available ||
            typeof initial.status?.output !== 'boolean') {
            throw new Error('Main Power state unavailable');
        }

        if (initial.status.output === true) {
            this.#requireWritable(this.#power);
            this.#check(operation);

            operation.writeAttempted = true;

            const powered = await this.#power.setSwitch(false, undefined, operation.signal);

            if (powered?.output !== false) {
                throw new Error('Main Power OFF not verified');
            }

            this.#check(operation);
        }

        // Verify supply isolation independently of trigger
        // availability. Never clear the trigger pulse lockout.
        let consecutive = 0;
        let previousTimestamp = null;

        while (true) {
            this.#check(operation);

            const observation = await this.#read(this.#power);

            this.#check(operation);

            const status = observation.status;

            if (!observation.available ||
                status?.output !== false ||
                !Number.isFinite(status.apower) ||
                status.apower < 0 ||
                status.apower >
                    this.#options.idlePowerThresholdW) {
                throw new Error(
                    'Main Power shutdown cannot be confirmed'
                );
            }

            if (previousTimestamp === null ||
                observation.lastSuccess > previousTimestamp) {
                consecutive++;
                previousTimestamp = observation.lastSuccess;
            } else if (
                observation.lastSuccess < previousTimestamp
            ) {
                throw new Error(
                    'Shutdown observation clock regression'
                );
            }

            if (consecutive >=
                this.#options.confirmationSamples) {
                break;
            }

            await this.#wait(
                this.#options.confirmationIntervalMs,
                operation
            );
        }

        this.#tracker.reset();

        const observation = await this.#observe(operation);

        const finalSupply = await this.#read(this.#power);

        this.#check(operation);

        if (!finalSupply.available ||
            finalSupply.status?.output !== false ||
            !Number.isFinite(finalSupply.status.apower) ||
            finalSupply.status.apower < 0 ||
            finalSupply.status.apower >
                this.#options.idlePowerThresholdW) {
            throw new Error('Final supply verification failed');
        }

        if (observation.supplyOn === true ||
            (Number.isFinite(observation.powerW) &&
             observation.powerW > this.#options.idlePowerThresholdW)) {
            throw new Error('Contradictory supply shutdown observations');
        }

        return {
            ...observation,
            supplyOffVerified: true
        };
    }

    #launch(on) {
        const cancellation = new AbortController();

        const timeout = on
            ? this.#options.startupTimeoutMs
            : this.#options.shutdownTimeoutMs;

        const operation = {
            on,
            cancellation,
            signal: cancellation.signal,
            deadline: performance.now() + timeout,
            writeAttempted: false,
            promise: null
        };

        this.#operation = operation;
        this.#requestedOn = on;

        const timer = setTimeout(
            () => cancellation.abort(),
            timeout
        );

        operation.promise = Promise.resolve()
            .then(async () => {
                this.#check(operation);

                const result = on
                    ? await this.#start(operation)
                    : await this.#stop(operation);

                this.#phase = 'IDLE';

                if (!this.#startupBlocked) {
                    this.#fault = null;
                }

                return result;
            })
            .catch(error => {
                if (operation.writeAttempted) {
                    this.#startupBlocked = true;
                }

                this.#phase = 'FAULT';

                this.#fault = operation.signal.aborted
                    ? 'OPERATION_CANCELLED_OR_TIMED_OUT'
                    : 'APPLIANCE_OPERATION_FAILED';

                throw error;
            })
            .finally(() => {
                clearTimeout(timer);

                if (this.#operation === operation) {
                    this.#operation = null;
                }
            });

        return operation.promise;
    }

    setState(on) {
        if (typeof on !== 'boolean') {
            return Promise.reject(
                new Error('Requested state must be boolean')
            );
        }

        if (this.#closed) {
            return Promise.reject(
                new Error('Appliance controller is closed')
            );
        }

        if (this.#shutdownPending) {
            return on
                ? Promise.reject(new Error('Shutdown takes priority'))
                : this.#shutdownPending;
        }

        const current = this.#operation;

        if (!current) {
            return this.#launch(on);
        }

        if (current.on === on) {
            return current.promise;
        }

        if (on) {
            return Promise.reject(
                new Error('Shutdown takes priority')
            );
        }

        // OFF takes priority. Wait for any dispatched write
        // and its verification to settle before shutdown.
        this.#requestedOn = false;
        current.cancellation.abort();

        this.#shutdownPending = current.promise
            .catch(() => {})
            .then(() => {
                if (this.#closed) {
                    throw new Error('Appliance controller is closed');
                }
                return this.#launch(false);
            })
            .finally(() => {
                this.#shutdownPending = null;
            });

        return this.#shutdownPending;
    }

    getSnapshot() {
        return {
            requestedOn: this.#requestedOn,
            phase: this.#phase,
            fault: this.#fault,
            startupBlocked: this.#startupBlocked,
            operationPending: this.#operation !== null || this.#shutdownPending !== null,
            closed: this.#closed,
            appliance: this.#tracker.snapshot(),
            power: this.#power.getSnapshot(),
            trigger: this.#trigger.getSnapshot()
        };
    }

    async close() {
        this.#closed = true;

        const operation = this.#operation;

        if (operation) {
            operation.cancellation.abort();

            await operation.promise.catch(() => {});
        }

        await this.#shutdownPending?.catch(() => {});
        this.#phase = 'CLOSED';
    }
}

module.exports = { ApplianceController };
