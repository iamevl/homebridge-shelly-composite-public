'use strict';

const { isIPv4 } = require('node:net');
const { DigestSession } = require('./digest-session');

class ShellyRPC {
    #auth;
    #queue = Promise.resolve();
    #closed = false;
    #lifecycle = new AbortController();

    constructor({
        host,
        port = 80,
        timeout = 5000,
        allowWrites = false,
        password
    }) {
        if (!isIPv4(host)) {
            throw new Error('A valid IPv4 address is required');
        }

        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error('Invalid port');
        }

        if (!Number.isInteger(timeout) || timeout < 100) {
            throw new Error('Invalid request timeout');
        }

        this.host = host;
        this.port = port;
        this.timeout = timeout;
        this.allowWrites = allowWrites === true;
        this.#auth = new DigestSession({ password });
        this.baseUrl = `http://${host}:${port}/rpc`;
    }

    close() {
        if (this.#closed) {
            return;
        }

        this.#closed = true;
        this.#auth.invalidate();
        this.#lifecycle.abort(
            new Error('RPC client is closed')
        );
    }

    #assertOpen() {
        if (this.#closed) {
            throw new Error('RPC client is closed');
        }
    }

    #request(method, params = {}, callerSignal) {
        const operation = this.#queue.then(
            () => {
                callerSignal?.throwIfAborted();

                return this.#performRequest(
                    method,
                    params,
                    undefined,
                    callerSignal
                );
            }
        );

        this.#queue = operation.catch(() => {});

        return operation;
    }

    async #send(
        method,
        params,
        authorization,
        signal,
        callerSignal
    ) {
        this.#assertOpen();
        signal.throwIfAborted();
        callerSignal?.throwIfAborted();

        const headers = {
            'Content-Type': 'application/json'
        };

        if (authorization) {
            headers.Authorization = authorization;
        }

        return fetch(this.baseUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                id: 1,
                method,
                params
            }),
            signal,
            redirect: 'error'
        });
    }

    async #performRequest(
        method,
        params,
        signal = AbortSignal.any([
            AbortSignal.timeout(this.timeout),
            this.#lifecycle.signal
        ]),
        callerSignal
    ) {
        try {
            this.#assertOpen();
            this.#auth.assertAvailable();

            signal.throwIfAborted();
            callerSignal?.throwIfAborted();

            const isRead = [
                'Shelly.GetDeviceInfo',
                'WiFi.GetStatus',
                'Switch.GetStatus',
                'Switch.GetConfig'
            ].includes(method);

            let authorization = this.#auth.authorization();

            // Establish authentication using a read before
            // transmitting a write with configured credentials.
            if (!isRead &&
                this.#auth.configured &&
                !authorization) {
                await this.#performRequest(
                    'Switch.GetStatus',
                    { id: params.id },
                    signal,
                    callerSignal
                );

                callerSignal?.throwIfAborted();

                authorization = this.#auth.authorization();
            }

            if (!isRead &&
                this.#auth.configured &&
                !authorization) {
                throw new Error(
                    'Authentication not established; write blocked'
                );
            }

            signal.throwIfAborted();

            let response = await this.#send(
                method,
                params,
                authorization,
                signal,
                callerSignal
            );

            if (response.status === 401) {
                const challenge = response.headers.get(
                    'www-authenticate'
                );

                await response.body?.cancel();

                this.#assertOpen();
                signal.throwIfAborted();

                if (!isRead) {
                    this.#auth.invalidate();

                    throw new Error(
                        'Relay authentication rejected; write not retried'
                    );
                }

                if (!this.#auth.configured) {
                    throw new Error(
                        'Device authentication required'
                    );
                }

                try {
                    this.#auth.acceptChallenge(challenge);

                    authorization = this.#auth.authorization();
                } catch {
                    this.#auth.recordFailure();

                    throw new Error(
                        'Device authentication challenge rejected'
                    );
                }

                response = await this.#send(
                    method,
                    params,
                    authorization,
                    signal,
                    callerSignal
                );

                if (response.status === 401) {
                    await response.body?.cancel();

                    this.#assertOpen();
                    signal.throwIfAborted();

                    this.#auth.recordFailure();

                    throw new Error(
                        'Device authentication failed'
                    );
                }
            }

            this.#assertOpen();
            signal.throwIfAborted();

            if (response.status === 429) {
                this.#auth.recordThrottle(
                    response.headers.get('retry-after')
                );

                await response.body?.cancel();

                throw new Error(
                    'Device request throttled (HTTP 429)'
                );
            }

            if (!response.ok) {
                await response.body?.cancel();

                throw new Error(`HTTP ${response.status}`);
            }

            let data;

            try {
                data = await response.json();
            } catch {
                signal.throwIfAborted();

                throw new Error('Invalid JSON RPC response');
            }

            this.#assertOpen();
            signal.throwIfAborted();

            if (!data || typeof data !== 'object') {
                throw new Error('Invalid RPC response');
            }

            if (data.error) {
                throw new Error(
                    this.#auth.configured
                        ? 'RPC error'
                        : data.error.message || 'RPC error'
                );
            }

            if (data.id !== 1 ||
                !Object.hasOwn(data, 'result')) {
                throw new Error('Missing or invalid RPC result');
            }

            if (!this.#auth.configured || authorization) {
                this.#auth.recordSuccess();
            }

            return data.result;

        } catch (error) {
            throw new Error(
                `${this.host} ${method}: ${error.message}`
            );
        }
    }

    async getDeviceInfo() {
        return this.#request('Shelly.GetDeviceInfo');
    }

    async getWiFiStatus() {
        return this.#request('WiFi.GetStatus');
    }

    async getSwitchStatus(id = 0) {
        this.#validateSwitchId(id);

        const status = await this.#request(
            'Switch.GetStatus', { id }
        );

        if (!status ||
            status.id !== id ||
            typeof status.output !== 'boolean') {
            throw new Error('Invalid switch status response');
        }

        return status;
    }

    async getSwitchConfig(id = 0) {
        this.#validateSwitchId(id);
        const config = await this.#request('Switch.GetConfig', { id });
        if (!config || config.id !== id ||
            !['off', 'on', 'restore_last', 'match_input'].includes(config.initial_state)) {
            throw new Error('Invalid switch recovery configuration');
        }
        return config;
    }

    async setSwitch(on, id = 0, callerSignal) {
        if (!this.allowWrites) {
            throw new Error('Relay control is disabled');
        }

        this.#validateSwitchId(id);

        if (typeof on !== 'boolean') {
            throw new Error('Switch state must be boolean');
        }

        if (callerSignal !== undefined && !(callerSignal instanceof AbortSignal)) {
            throw new Error('Invalid cancellation signal');
        }
        callerSignal?.throwIfAborted();
        await this.#request('Switch.Set', { id, on }, callerSignal);

        return this.getSwitchStatus(id);
    }

    async pulseSwitch(durationMs, id = 0, callerSignal) {
        if (!this.allowWrites) {
            throw new Error('Relay control is disabled');
        }

        this.#validateSwitchId(id);

        if (!Number.isInteger(durationMs) ||
            durationMs < 100 ||
            durationMs > 5000) {
            throw new Error('Invalid pulse duration');
        }

        if (callerSignal !== undefined &&
            !(callerSignal instanceof AbortSignal)) {
            throw new Error('Invalid cancellation signal');
        }

        callerSignal?.throwIfAborted();

        const result = await this.#request(
            'Switch.Set',
            {
                id,
                on: true,
                toggle_after: durationMs / 1000
            },
            callerSignal
        );

        if (!result ||
            typeof result.was_on !== 'boolean') {
            throw new Error(
                'Invalid pulse acknowledgement'
            );
        }

        if (result.was_on) {
            throw new Error(
                'Trigger was already ON before pulse'
            );
        }

        // Acknowledgement is not proof of contact release.
        // The coordinator must verify the final relay state.
        return {
            acknowledged: true,
            wasOn: result.was_on,
            durationMs
        };
    }

    #validateSwitchId(id) {
        if (!Number.isInteger(id) || id < 0) {
            throw new Error('Invalid switch ID');
        }
    }
}

module.exports = { ShellyRPC };
