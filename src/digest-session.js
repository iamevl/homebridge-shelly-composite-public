'use strict';

const { randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const {
    parseChallenge,
    createAuthorization
} = require('./digest-auth');

class DigestSession {
    #password;
    #challenge = null;
    #cnonce = null;
    #nonceCount = 0;
    #expiresAt = 0;
    #blockedUntil = 0;
    #failures = 0;
    #clock;

    constructor({
        password,
        clock = () => performance.now()
    } = {}) {
        if (password !== undefined &&
            (typeof password !== 'string' ||
             password.length === 0)) {
            throw new Error('Invalid digest credentials');
        }

        this.#password = password;
        this.#clock = clock;
    }

    get configured() {
        return this.#password !== undefined;
    }

    assertAvailable() {
        if (this.#clock() < this.#blockedUntil) {
            throw new Error(
                'Authentication temporarily suspended'
            );
        }
    }

    acceptChallenge(header) {
        this.assertAvailable();

        if (!this.configured) {
            throw new Error(
                'Device authentication required'
            );
        }

        const challenge = parseChallenge(header);

        if (this.#challenge?.nonce === challenge.nonce &&
            this.#challenge?.realm === challenge.realm) {
            throw new Error(
                'Digest challenge reused unexpectedly'
            );
        }

        this.#challenge = challenge;
        this.#cnonce = randomBytes(16).toString('hex');
        this.#nonceCount = 0;

        // Conservative local session lifetime.
        this.#expiresAt = this.#clock() + 60000;
    }

    authorization() {
        this.assertAvailable();

        if (!this.#challenge) {
            return null;
        }

        if (this.#clock() >= this.#expiresAt ||
            this.#nonceCount >= 30000) {
            this.invalidate();
            return null;
        }

        this.#nonceCount++;

        return createAuthorization({
            challenge: this.#challenge,
            password: this.#password,
            nonceCount: this.#nonceCount,
            cnonce: this.#cnonce
        });
    }

    invalidate() {
        this.#challenge = null;
        this.#cnonce = null;
        this.#nonceCount = 0;
        this.#expiresAt = 0;
    }

    recordFailure() {
        this.invalidate();

        this.#failures = Math.min(
            this.#failures + 1,
            10
        );

        const delay = Math.min(
            300000,
            30000 * 2 ** (this.#failures - 1)
        );

        this.#blockedUntil = this.#clock() + delay;
    }

    recordThrottle(retryAfter) {
        this.invalidate();

        let delay = 30000;

        if (typeof retryAfter === 'string') {
            const value = retryAfter.trim();

            if (/^[0-9]+$/.test(value)) {
                delay = Number(value) * 1000;
            } else {
                const timestamp = Date.parse(value);

                if (Number.isFinite(timestamp)) {
                    delay = timestamp - Date.now();
                }
            }
        }

        delay = Math.max(
            30000,
            Math.min(86400000, delay)
        );

        this.#blockedUntil = Math.max(
            this.#blockedUntil,
            this.#clock() + delay
        );
    }

    recordSuccess() {
        this.#failures = 0;
        this.#blockedUntil = 0;
    }

    getSnapshot() {
        return {
            configured: this.configured,
            active:
                this.#challenge !== null &&
                this.#clock() < this.#expiresAt &&
                this.#nonceCount < 30000,
            failures: this.#failures,
            retryAfterMs: Math.max(
                0,
                this.#blockedUntil - this.#clock()
            )
        };
    }
}

module.exports = { DigestSession };
