'use strict';

class IdentityGuard {
    constructor({ rpc, expectedDeviceId }) {
        if (!rpc ||
            typeof rpc.getDeviceInfo !== 'function') {
            throw new Error('Invalid RPC client');
        }

        if (typeof expectedDeviceId !== 'string' ||
            !expectedDeviceId.trim()) {
            throw new Error('Expected device ID is required');
        }

        this.rpc = rpc;
        this.expectedDeviceId =
            expectedDeviceId.trim().toLowerCase();

        this.verified = false;
        this.actualDeviceId = null;
        this.lastVerified = null;
        this.lastError = null;
    }

    async verify() {
        this.verified = false;
        this.actualDeviceId = null;
        this.lastVerified = null;
        this.lastError = null;

        try {
            const info = await this.rpc.getDeviceInfo();

            if (!info ||
                typeof info.id !== 'string' ||
                !info.id.trim()) {
                throw new Error(
                    'Invalid hardware identity response'
                );
            }

            this.actualDeviceId =
                info.id.trim().toLowerCase();

            if (this.actualDeviceId !==
                this.expectedDeviceId) {
                throw new Error(
                    'Hardware identity mismatch: ' +
                    `expected ${this.expectedDeviceId}, ` +
                    `received ${this.actualDeviceId}`
                );
            }

            this.verified = true;
            this.lastVerified = Date.now();

            return info;

        } catch (error) {
            this.lastError = error.message;
            throw error;
        }
    }

    getSnapshot() {
        return {
            expectedDeviceId: this.expectedDeviceId,
            actualDeviceId: this.actualDeviceId,
            verified: this.verified,
            lastVerified: this.lastVerified,
            lastError: this.lastError
        };
    }
}

module.exports = { IdentityGuard };
