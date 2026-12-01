'use strict';

class DeviceMonitor {
    constructor({
        rpc,
        switchId = 0,
        interval = 5000,
        onStatus = () => {},
        onAvailability = () => {},
        onStop = () => {}
    }) {
        if (!Number.isInteger(interval) || interval < 1000) {
            throw new Error('Polling interval must be at least 1000 ms');
        }

        this.rpc = rpc;
        this.switchId = switchId;
        this.interval = interval;
        this.onStatus = onStatus;
        this.onAvailability = onAvailability;
        this.onStop = onStop;

        this.available = null;
        this.lastStatus = null;
        this.lastSuccess = null;
        this.lastError = null;

        this.running = false;
        this.generation = 0;
        this.inFlight = null;
        this.timer = null;
    }

    start() {
        if (this.running) {
            return;
        }

        this.running = true;
        const generation = ++this.generation;
        void this.#cycle(generation);
    }

    stop() {
        const wasRunning = this.running;

        if (wasRunning) {
            this.#notify(this.onStop);
        }

        this.running = false;
        this.generation++;

        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    async #cycle(generation) {
        try {
            await this.poll();
        } finally {
            if (this.running &&
                generation === this.generation) {
                this.timer = setTimeout(
                    () => void this.#cycle(generation),
                    this.interval
                );

                this.timer.unref();
            }
        }
    }

    poll() {
        if (this.inFlight) {
            return this.inFlight;
        }

        this.inFlight = this.#performPoll()
            .finally(() => {
                this.inFlight = null;
            });

        return this.inFlight;
    }

    async #performPoll() {
        let status;

        try {
            status = await this.rpc.getSwitchStatus(
                this.switchId
            );
        } catch (error) {
            this.lastError = error.message;

            const changed = this.available !== false;
            this.available = false;

            if (changed) {
                this.#notify(
                    this.onAvailability,
                    false,
                    error
                );
            }

            return null;
        }

        const changed = this.available !== true;

        this.available = true;
        this.lastStatus = status;
        this.lastSuccess = Date.now();
        this.lastError = null;

        if (changed) {
            this.#notify(this.onAvailability, true);
        }

        this.#notify(this.onStatus, status);

        return status;
    }

    #notify(callback, ...args) {
        try {
            callback(...args);
        } catch (error) {
            process.emitWarning(
                `Device monitor callback failed: ${error.message}`
            );
        }
    }

    getSnapshot() {
        return {
            available: this.available,
            status: this.lastStatus,
            lastSuccess: this.lastSuccess,
            lastError: this.lastError
        };
    }
}

module.exports = { DeviceMonitor };
