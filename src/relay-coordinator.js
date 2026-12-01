'use strict';

class RelayCoordinator {
    constructor({ rpc, switchId = 0, identityGuard = null }) {
        if (!rpc ||
            typeof rpc.getSwitchStatus !== 'function' ||
            typeof rpc.setSwitch !== 'function') {
            throw new Error('Invalid RPC client');
        }

        if (!Number.isInteger(switchId) || switchId < 0) {
            throw new Error('Invalid switch ID');
        }

        if (identityGuard !== null &&
            typeof identityGuard.verify !== 'function') {
            throw new Error('Invalid identity guard');
        }

        this.identityGuard = identityGuard;
        this.rpc = rpc;
        this.switchId = switchId;
        this.queue = Promise.resolve();
        this.closed = false;
        this.writePending = false;
        this.lastStatus = null;
        this.lastError = null;
        this.available = null;
        this.lastPulseOutcome = null;
        this.lastPulseError = null;
        this.lastPulseReleaseVerified = null;
        this.lastPulseCompletedAt = null;
        this.pulseLockout = false;
        this.pulseLockoutReason = null;
        this.pulseLockoutAt = null;
    }

    #enqueue(operation) {
        const result = this.queue.then(() => {
            if (this.closed) {
                throw new Error('Relay coordinator is closed');
            }

            return operation();
        });

        this.queue = result.catch(() => {});

        return result;
    }

    #recordStatus(status) {
        if (!status ||
            status.id !== this.switchId ||
            typeof status.output !== 'boolean') {
            throw new Error('Invalid relay status');
        }

        this.lastStatus = status;
        this.available = true;
        this.lastError = null;

        return status;
    }

    #recordFailure(error) {
        this.available = false;
        this.lastError = error.message;
    }

    async #read() {
        try {
            if (this.identityGuard) {
                await this.identityGuard.verify();
            }

            if (this.closed) {
                throw new Error('Relay coordinator is closed');
            }

            const status = await this.rpc.getSwitchStatus(
                this.switchId
            );

            return this.#recordStatus(status);

        } catch (error) {
            this.#recordFailure(error);
            throw error;
        }
    }

    getSwitchStatus(id = this.switchId) {
        if (id !== this.switchId) {
            return Promise.reject(
                new Error('Incorrect relay channel')
            );
        }

        return this.#enqueue(() => this.#read());
    }

    async setSwitch(on, id = this.switchId, signal) {
        if (signal !== undefined && !(signal instanceof AbortSignal)) {
            throw new Error('Invalid cancellation signal');
        }
        signal?.throwIfAborted();
        if (this.pulseLockout) {
            throw new Error(
                'Relay writes blocked by uncertain pulse lockout'
            );
        }

        if (id !== this.switchId) {
            throw new Error('Incorrect relay channel');
        }

        if (typeof on !== 'boolean') {
            throw new Error('Relay state must be boolean');
        }

        if (this.writePending) {
            throw new Error('Relay operation already pending');
        }

        this.writePending = true;

        try {
            return await this.#enqueue(async () => {
                signal?.throwIfAborted();
                if (this.identityGuard) {
                    try {
                        await this.identityGuard.verify();
                    } catch (error) {
                        this.#recordFailure(error);
                        throw error;
                    }
                }

                if (this.closed) {
                    throw new Error('Relay coordinator is closed');
                }

                try {
                    signal?.throwIfAborted();
                    const status = await this.rpc.setSwitch(
                        on,
                        this.switchId,
                        signal
                    );

                    this.#recordStatus(status);

                    if (status.output !== on) {
                        throw new Error(
                            'Actual relay state does not match requested state'
                        );
                    }

                    return status;

                } catch (error) {
                    this.#recordFailure(error);

                    // Read-only reconciliation.
                    // Never resend the switching command.
                    try {
                        if (!this.closed) {
                            await this.#read();
                        }
                    } catch {
                        // Device remains unavailable.
                    }

                    throw error;
                }
            });

        } finally {
            this.writePending = false;
        }
    }

    async pulseSwitch(durationMs, {
        id = this.switchId,
        signal
    } = {}) {
        if (id !== this.switchId) {
            throw new Error('Incorrect relay channel');
        }

        if (!Number.isInteger(durationMs) ||
            durationMs < 100 ||
            durationMs > 5000) {
            throw new Error('Invalid pulse duration');
        }

        if (this.closed) {
            throw new Error('Relay coordinator is closed');
        }

        if (this.rpc.allowWrites !== true) {
            throw new Error('Relay control is disabled');
        }

        if (!this.identityGuard) {
            throw new Error(
                'Hardware identity guard required for pulse'
            );
        }

        if (typeof this.rpc.pulseSwitch !== 'function') {
            throw new Error('Timed pulse RPC unavailable');
        }

        if (signal !== undefined &&
            !(signal instanceof AbortSignal)) {
            throw new Error('Invalid cancellation signal');
        }

        const checkOpen = () => {
            if (this.closed) {
                throw new Error('Relay coordinator is closed');
            }
        };

        const checkCancellation = () => {
            checkOpen();
            signal?.throwIfAborted();
        };

        checkCancellation();

        if (this.pulseLockout) {
            throw new Error(
                'Relay writes blocked by uncertain pulse lockout'
            );
        }

        if (this.writePending) {
            throw new Error('Relay operation already pending');
        }

        this.writePending = true;

        try {
            return await this.#enqueue(async () => {
                checkCancellation();

                const initial = await this.#read();

                checkCancellation();

                if (initial.output !== false) {
                    throw new Error(
                        'Trigger relay must be OFF before pulse'
                    );
                }

                let commandError = null;

                this.lastPulseOutcome = 'pending';
                this.lastPulseError = null;
                this.lastPulseReleaseVerified = null;
                this.lastPulseCompletedAt = null;

                // Once dispatched, never retransmit the pulse.
                try {
                    const acknowledgement =
                        await this.rpc.pulseSwitch(
                            durationMs,
                            this.switchId,
                            signal
                        );

                    if (!acknowledgement ||
                        acknowledgement.acknowledged !== true ||
                        acknowledgement.wasOn !== false ||
                        acknowledgement.durationMs !== durationMs) {
                        throw new Error(
                            'Invalid pulse acknowledgement'
                        );
                    }
                } catch (error) {
                    commandError = error;
                    this.#recordFailure(error);
                }

                // Do not use the caller cancellation signal here.
                // An already dispatched pulse may have executed.
                checkOpen();

                await new Promise(resolve =>
                    setTimeout(resolve, durationMs + 100)
                );

                checkOpen();

                let released;

                try {
                    released = await this.#read();

                    checkOpen();

                    if (released.output !== false) {
                        throw new Error(
                            'Trigger relay release not confirmed'
                        );
                    }
                } catch (error) {
                    this.#recordFailure(error);
                    throw error;
                }

                this.lastPulseReleaseVerified = true;

                if (commandError) {
                    // A released contact does not prove that
                    // the requested pulse executed successfully.
                    throw commandError;
                }

                checkCancellation();

                this.lastPulseOutcome = 'confirmed';

                return {
                    acknowledged: true,
                    released: true,
                    durationMs,
                    status: released
                };
            });
        } catch (error) {
            if (this.lastPulseOutcome === 'pending') {
                this.lastPulseOutcome = 'unconfirmed';
                this.lastPulseError =
                    error instanceof Error
                        ? error.message
                        : 'Pulse operation failed';

                // A failed invocation may have transmitted
                // a command. An OFF observation alone cannot
                // eliminate delayed execution uncertainty.
                this.pulseLockout = true;
                this.pulseLockoutReason = this.lastPulseError;
                this.pulseLockoutAt = Date.now();
            }

            throw error;
        } finally {
            if (this.lastPulseOutcome === 'confirmed' ||
                this.lastPulseOutcome === 'unconfirmed') {
                if (this.lastPulseCompletedAt === null) {
                    this.lastPulseCompletedAt = Date.now();
                }
            }

            this.writePending = false;
        }
    }

    close() {
        if (this.closed) {
            return;
        }

        this.closed = true;

        if (typeof this.rpc.close === 'function') {
            this.rpc.close();
        }
    }

    getSnapshot() {
        return {
            closed: this.closed,
            available: this.available,
            writePending: this.writePending,
            lastStatus: this.lastStatus,
            lastError: this.lastError,
            lastPulseOutcome: this.lastPulseOutcome,
            lastPulseError: this.lastPulseError,
            lastPulseReleaseVerified:
                this.lastPulseReleaseVerified,
            lastPulseCompletedAt:
                this.lastPulseCompletedAt,
            pulseLockout: this.pulseLockout,
            pulseLockoutReason: this.pulseLockoutReason,
            pulseLockoutAt: this.pulseLockoutAt
        };
    }
}

module.exports = { RelayCoordinator };
