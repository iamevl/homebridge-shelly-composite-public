'use strict';

const {
    createHash,
    randomBytes
} = require('node:crypto');

function sha256(value) {
    return createHash('sha256')
        .update(value, 'utf8')
        .digest('hex');
}

function parseChallenge(header) {
    const invalid = () =>
        new Error('Invalid or unsupported digest challenge');

    if (typeof header !== 'string' ||
        header.length > 8192 ||
        !/^Digest\s+/i.test(header)) {
        throw invalid();
    }

    const fields = Object.create(null);
    const source = header.replace(/^Digest\s+/i, '');

    if (source.trimEnd().endsWith(',')) {
        throw invalid();
    }

    const pattern =
        /\s*([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"\\]*)"|([^,\s"]+))\s*(,|$)/iy;

    let position = 0;

    while (position < source.length) {
        pattern.lastIndex = position;

        const match = pattern.exec(source);

        if (!match) {
            throw invalid();
        }

        const key = match[1].toLowerCase();

        if (Object.hasOwn(fields, key)) {
            throw invalid();
        }

        fields[key] = match[2] ?? match[3];
        position = pattern.lastIndex;
    }

    const safe = value =>
        typeof value === 'string' &&
        /^[\x21-\x7e]+$/.test(value) &&
        !/["\\]/.test(value);

    if (!safe(fields.realm) ||
        !safe(fields.nonce) ||
        fields.algorithm?.toUpperCase() !== 'SHA-256' ||
        !fields.qop?.split(',')
            .some(value => value.trim() === 'auth')) {
        throw invalid();
    }

    if (fields.opaque !== undefined &&
        !safe(fields.opaque)) {
        throw invalid();
    }

    return {
        realm: fields.realm,
        nonce: fields.nonce,
        algorithm: 'SHA-256',
        qop: 'auth',
        stale: fields.stale?.toLowerCase() === 'true',
        opaque: fields.opaque
    };
}

function createAuthorization({
    challenge,
    password,
    nonceCount = 1,
    cnonce = randomBytes(16).toString('hex')
}) {
    if (typeof password !== 'string' ||
        password.length === 0) {
        throw new Error('Digest credentials required');
    }

    if (!Number.isInteger(nonceCount) ||
        nonceCount < 1 ||
        nonceCount > 30000) {
        throw new Error('Invalid digest nonce count');
    }

    if (typeof cnonce !== 'string' ||
        !/^[a-f0-9]+$/i.test(cnonce)) {
        throw new Error('Invalid client nonce');
    }

    const username = 'admin';
    const uri = '/rpc';

    const nc = nonceCount
        .toString(16)
        .padStart(8, '0');

    const ha1 = sha256(
        `${username}:${challenge.realm}:${password}`
    );

    const ha2 = sha256(`POST:${uri}`);

    const response = sha256(
        `${ha1}:${challenge.nonce}:${nc}:${cnonce}:auth:${ha2}`
    );

    const fields = [
        `username="${username}"`,
        `realm="${challenge.realm}"`,
        `nonce="${challenge.nonce}"`,
        `uri="${uri}"`,
        'algorithm=SHA-256',
        'qop=auth',
        `nc=${nc}`,
        `cnonce="${cnonce}"`,
        `response="${response}"`
    ];

    if (challenge.opaque !== undefined) {
        fields.push(`opaque="${challenge.opaque}"`);
    }

    return `Digest ${fields.join(', ')}`;
}

module.exports = {
    parseChallenge,
    createAuthorization
};
