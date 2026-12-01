'use strict';

const {
    ApplianceState,
    validateThresholds,
    classifyApplianceState
} = require('./appliance-state');

const CONFIRMABLE_STATES = new Set([
    ApplianceState.OFF,
    ApplianceState.IDLE,
    ApplianceState.ACTIVE
]);

function supplySampleValid(observation) {
    return typeof observation?.status?.output === 'boolean' &&
        Number.isFinite(observation.status.apower) &&
        observation.status.apower >= 0;
}

function triggerSampleValid(observation) {
    return typeof observation?.status?.output === 'boolean';
}

class ApplianceStateTracker {
    constructor({
        confirmationSamples = 2,
        maxSampleAgeMs = 15000,
        maxSampleSkewMs = 5000,
        idlePowerThresholdW = 10,
        activePowerThresholdW = 100
    } = {}) {
        if (!Number.isSafeInteger(confirmationSamples) ||
            confirmationSamples < 1) {
            throw new Error('Invalid confirmation sample count');
        }

        if (!Number.isSafeInteger(maxSampleAgeMs) ||
            maxSampleAgeMs < 1) {
            throw new Error('Invalid maximum sample age');
        }

        if (!Number.isSafeInteger(maxSampleSkewMs) ||
            maxSampleSkewMs < 0 ||
            maxSampleSkewMs > maxSampleAgeMs) {
            throw new Error('Invalid maximum sample skew');
        }

        this.options = Object.freeze({
            ...validateThresholds({
                idlePowerThresholdW,
                activePowerThresholdW
            }),
            confirmationSamples,
            maxSampleAgeMs,
            maxSampleSkewMs
        });

        this.reset();
    }

    reset() {
        this.candidateState = null;
        this.consecutiveSamples = 0;
        this.confirmedState = null;

        this.lastPowerTimestamp = null;
        this.lastTriggerTimestamp = null;
        this.lastObservationTime = null;

        this.highestPowerTimestamp = null;
        this.highestTriggerTimestamp = null;

        this.highestPowerSample = null;
        this.highestTriggerSample = null;

        this.recoveryAfter = null;

        this.lastResult = null;
        this.lastObservation = null;
    }

    #invalidate() {
        this.candidateState = null;
        this.consecutiveSamples = 0;
        this.confirmedState = null;
    }

    #requireRecovery(now) {
        this.#invalidate();

        this.recoveryAfter = Math.max(
            this.recoveryAfter ?? 0,
            now
        );
    }

    #validTimestamp(timestamp, now) {
        return Number.isSafeInteger(timestamp) &&
            timestamp >= 0 &&
            timestamp <= now;
    }

    #fresh(observation, now) {
        const timestamp = observation?.lastSuccess;

        return observation?.available === true &&
            Number.isSafeInteger(timestamp) &&
            timestamp >= 0 &&
            timestamp <= now &&
            now - timestamp <= this.options.maxSampleAgeMs;
    }

    #result(classification, reason, now) {
        this.lastResult = {
            ...classification,
            confirmationReason: reason,
            candidateState: this.candidateState,
            consecutiveSamples: this.consecutiveSamples,
            confirmedState: this.confirmedState,
            confirmed: this.confirmedState !== null,
            observedAt: now
        };

        return { ...this.lastResult };
    }

    snapshot(now = Date.now()) {
        if (!Number.isSafeInteger(now) || now < 0) {
            throw new Error('Invalid observation time');
        }

        if (this.lastResult === null) {
            return {
                ...classifyApplianceState({}, this.options),
                confirmationReason: 'STATE_NOT_CONFIRMABLE',
                candidateState: null,
                consecutiveSamples: 0,
                confirmedState: null,
                confirmed: false,
                observedAt: now
            };
        }

        const observation = this.lastObservation;
        if (now < this.lastObservationTime ||
            !this.#fresh(observation.power, now) ||
            !this.#fresh(observation.trigger, now)) {
            this.#requireRecovery(Math.max(now, this.lastObservationTime));
            return this.#result(
                classifyApplianceState({
                    power: this.#fresh(observation.power, now) ? observation.power : null,
                    trigger: this.#fresh(observation.trigger, now) ? observation.trigger : null,
                    pulseLockout: observation.pulseLockout
                }, this.options),
                now < this.lastObservationTime ? 'CLOCK_REGRESSION' : 'STATE_NOT_CONFIRMABLE',
                now
            );
        }

        if (this.confirmedState !== null &&
            (now - this.lastPowerTimestamp > this.options.maxSampleAgeMs ||
             now - this.lastTriggerTimestamp > this.options.maxSampleAgeMs)) {
            this.#invalidate();
            return this.#result(
                { ...this.lastResult, state: ApplianceState.UNCERTAIN,
                    reason: 'CONFIRMED_SAMPLE_EXPIRED' },
                'AWAITING_DISTINCT_SAMPLE',
                now
            );
        }

        return { ...this.lastResult };
    }

    observe(observation = {}, now = Date.now()) {
        if (!Number.isSafeInteger(now) || now < 0) {
            throw new Error('Invalid observation time');
        }

        this.lastObservation = {
            power: {
                available: observation?.power?.available === true,
                lastSuccess: observation?.power?.lastSuccess,
                status: {
                    output: observation?.power?.status?.output,
                    apower: observation?.power?.status?.apower
                }
            },
            trigger: {
                available: observation?.trigger?.available === true,
                lastSuccess: observation?.trigger?.lastSuccess,
                status: {
                    output: observation?.trigger?.status?.output
                }
            },
            pulseLockout: observation?.pulseLockout
        };

        if (this.lastObservationTime !== null &&
            now < this.lastObservationTime) {
            this.#requireRecovery(
                this.lastObservationTime
            );

            return this.#result(
                classifyApplianceState({
                    pulseLockout: observation?.pulseLockout
                }, this.options),
                'CLOCK_REGRESSION',
                now
            );
        }

        this.lastObservationTime = now;

        const power = observation?.power;
        const trigger = observation?.trigger;

        const powerFresh = this.#fresh(power, now);
        const triggerFresh = this.#fresh(trigger, now);

        const classification = classifyApplianceState({
            power: powerFresh ? power : null,
            trigger: triggerFresh ? trigger : null,
            pulseLockout: observation?.pulseLockout
        }, this.options);

        const observedPowerTimestamp =
            power?.lastSuccess;

        const observedTriggerTimestamp =
            trigger?.lastSuccess;

        const validPowerTimestamp =
            this.#validTimestamp(
                observedPowerTimestamp,
                now
            );

        const validTriggerTimestamp =
            this.#validTimestamp(
                observedTriggerTimestamp,
                now
            );

        const timestampRegression =
            (validPowerTimestamp &&
             this.highestPowerTimestamp !== null &&
             observedPowerTimestamp <
                this.highestPowerTimestamp) ||
            (validTriggerTimestamp &&
             this.highestTriggerTimestamp !== null &&
             observedTriggerTimestamp <
                this.highestTriggerTimestamp);

        const powerSample =
            powerFresh && supplySampleValid(power)
                ? {
                    output: power.status.output,
                    powerW: power.status.apower
                }
                : null;

        const triggerSample =
            triggerFresh && triggerSampleValid(trigger)
                ? {
                    output: trigger.status.output
                }
                : null;

        const powerConflict =
            powerSample !== null &&
            this.highestPowerSample !== null &&
            observedPowerTimestamp ===
                this.highestPowerTimestamp &&
            (
                powerSample.output !==
                    this.highestPowerSample.output ||
                powerSample.powerW !==
                    this.highestPowerSample.powerW
            );

        const triggerConflict =
            triggerSample !== null &&
            this.highestTriggerSample !== null &&
            observedTriggerTimestamp ===
                this.highestTriggerTimestamp &&
            triggerSample.output !==
                this.highestTriggerSample.output;

        if (validPowerTimestamp &&
            (this.highestPowerTimestamp === null ||
             observedPowerTimestamp >
                this.highestPowerTimestamp)) {
            this.highestPowerSample = powerSample;
        } else if (powerSample !== null &&
                   observedPowerTimestamp ===
                       this.highestPowerTimestamp &&
                   this.highestPowerSample === null) {
            this.highestPowerSample = powerSample;
        }

        if (validTriggerTimestamp &&
            (this.highestTriggerTimestamp === null ||
             observedTriggerTimestamp >
                this.highestTriggerTimestamp)) {
            this.highestTriggerSample = triggerSample;
        } else if (triggerSample !== null &&
                   observedTriggerTimestamp ===
                       this.highestTriggerTimestamp &&
                   this.highestTriggerSample === null) {
            this.highestTriggerSample = triggerSample;
        }

        if (validPowerTimestamp) {
            this.highestPowerTimestamp = Math.max(
                this.highestPowerTimestamp ?? 0,
                observedPowerTimestamp
            );
        }

        if (validTriggerTimestamp) {
            this.highestTriggerTimestamp = Math.max(
                this.highestTriggerTimestamp ?? 0,
                observedTriggerTimestamp
            );
        }

        if (!CONFIRMABLE_STATES.has(classification.state)) {
            this.#requireRecovery(now);

            return this.#result(
                classification,
                'STATE_NOT_CONFIRMABLE',
                now
            );
        }

        const powerTimestamp = power.lastSuccess;
        const triggerTimestamp = trigger.lastSuccess;

        if (powerConflict || triggerConflict) {
            this.#requireRecovery(now);

            return this.#result(
                {
                    ...classification,
                    state: ApplianceState.UNCERTAIN,
                    reason: 'CONFLICTING_SAMPLE'
                },
                'CONFLICTING_SAMPLE',
                now
            );
        }

        if (timestampRegression) {
            this.#requireRecovery(now);

            return this.#result(
                {
                    ...classification,
                    state: ApplianceState.UNCERTAIN,
                    reason: 'OUT_OF_ORDER_SAMPLE'
                },
                'OUT_OF_ORDER_SAMPLE',
                now
            );
        }

        if (Math.abs(powerTimestamp - triggerTimestamp) >
            this.options.maxSampleSkewMs) {
            this.#requireRecovery(now);

            return this.#result(
                {
                    ...classification,
                    state: ApplianceState.UNCERTAIN,
                    reason: 'SAMPLE_TIMESTAMP_SKEW'
                },
                'SAMPLES_NOT_COHERENT',
                now
            );
        }

        if (this.recoveryAfter !== null) {
            if (powerTimestamp <= this.recoveryAfter ||
                triggerTimestamp <= this.recoveryAfter) {
                this.#invalidate();

                return this.#result(
                    {
                        ...classification,
                        state: ApplianceState.UNCERTAIN,
                        reason: 'RECOVERY_SAMPLE_REQUIRED'
                    },
                    'AWAITING_FRESH_RECOVERY',
                    now
                );
            }

            this.recoveryAfter = null;
        }

        const previousPower = this.lastPowerTimestamp;
        const previousTrigger = this.lastTriggerTimestamp;

        if ((previousPower !== null &&
             powerTimestamp < previousPower) ||
            (previousTrigger !== null &&
             triggerTimestamp < previousTrigger)) {
            this.#requireRecovery(now);

            return this.#result(
                {
                    ...classification,
                    state: ApplianceState.UNCERTAIN,
                    reason: 'OUT_OF_ORDER_SAMPLE'
                },
                'OUT_OF_ORDER_SAMPLE',
                now
            );
        }

        const distinct =
            (previousPower === null ||
             powerTimestamp > previousPower) &&
            (previousTrigger === null ||
             triggerTimestamp > previousTrigger);

        if (this.candidateState !== classification.state) {
            this.#invalidate();
        }

        if (!distinct) {
            if ((previousPower !== null &&
                 now - previousPower > this.options.maxSampleAgeMs) ||
                (previousTrigger !== null &&
                 now - previousTrigger > this.options.maxSampleAgeMs)) {
                this.#invalidate();
            }
            return this.#result(
                classification,
                'AWAITING_DISTINCT_SAMPLE',
                now
            );
        }

        if ((previousPower !== null &&
             powerTimestamp - previousPower >
                this.options.maxSampleAgeMs) ||
            (previousTrigger !== null &&
             triggerTimestamp - previousTrigger >
                this.options.maxSampleAgeMs)) {
            this.#invalidate();
        }

        this.lastPowerTimestamp = powerTimestamp;
        this.lastTriggerTimestamp = triggerTimestamp;

        this.candidateState = classification.state;

        this.consecutiveSamples = Math.min(
            this.consecutiveSamples + 1,
            this.options.confirmationSamples
        );

        if (this.consecutiveSamples >=
            this.options.confirmationSamples) {
            this.confirmedState = classification.state;
        }

        return this.#result(
            classification,
            this.confirmedState !== null
                ? 'STATE_CONFIRMED'
                : 'AWAITING_CONFIRMATION',
            now
        );
    }
}

module.exports = { ApplianceStateTracker };
