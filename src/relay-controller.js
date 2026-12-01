'use strict';

class RelayController {
    constructor({
        rpc,
        switchId = 0,
        allowWrites = false
    }) {
        if (!rpc ||
            typeof rpc.setSwitch !== 'function') {
            throw new Error('Invalid RPC client');
        }

        if (!Number.isInteger(switchId) ||
            switchId < 0) {
            throw new Error('Invalid switch ID');
        }

        this.rpc = rpc;
        this.switchId = switchId;
        this.allowWrites = allowWrites === true;
        this.busy = false;
        this.lastConfirmedStatus = null;
        this.lastError = null;
    }

    async setState(on) {
        if (!this.allowWrites) {
            throw new Error('Relay control is disabled');
        }

        if (typeof on !== 'boolean') {
            throw new Error('Relay state must be boolean');
        }

        if (this.busy) {
            throw new Error('Relay operation already in progress');
        }

        this.busy = true;
        this.lastConfirmedStatus = null;
        this.lastError = null;

        try {
            const status = await this.rpc.setSwitch(
                on,
                this.switchId
            );

            if (!status ||
                status.id !== this.switchId ||
                typeof status.output !== 'boolean') {
                throw new Error(
                    'Invalid relay verification response'
                );
            }

            this.lastConfirmedStatus = status;

            if (status.output !== on) {
                throw new Error(
                    'Actual relay state does not match requested state'
                );
            }

            return status;

        } catch (error) {
            this.lastError = error.message;
            throw error;

        } finally {
            this.busy = false;
        }
    }

    getSnapshot() {
        return {
            allowWrites: this.allowWrites,
            busy: this.busy,
            lastConfirmedStatus: this.lastConfirmedStatus,
            lastError: this.lastError
        };
    }
}

module.exports = { RelayController };
