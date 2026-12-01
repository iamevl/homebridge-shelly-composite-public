'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const {
    parseChallenge,
    createAuthorization
} = require('../src/digest-auth');

const header =
    'Digest realm="mock-shelly", ' +
    'nonce="abc123==", ' +
    'algorithm=SHA-256, qop="auth"';

const challenge = parseChallenge(header);

test('Parse modern Shelly digest challenge', () => {
    assert.equal(challenge.realm, 'mock-shelly');
    assert.equal(challenge.nonce, 'abc123==');
    assert.equal(challenge.algorithm, 'SHA-256');
    assert.equal(challenge.qop, 'auth');
    assert.equal(challenge.stale, false);
});

test('Parse legacy hexadecimal nonce', () => {
    const result = parseChallenge(
        header.replace('abc123==', '60dc59c6')
    );

    assert.equal(result.nonce, '60dc59c6');
});

test('Recognise stale nonce challenge', () => {
    assert.equal(
        parseChallenge(header + ', stale=true').stale,
        true
    );
});

test('Accept supported qop from quoted list', () => {
    const result = parseChallenge(
        header.replace('"auth"', '"auth,auth-int"')
    );

    assert.equal(result.qop, 'auth');
});

test('Reject unsupported authentication scheme', () => {
    assert.throws(
        () => parseChallenge('Basic realm="mock"'),
        /digest challenge/
    );
});

test('Reject unsupported digest algorithm', () => {
    assert.throws(
        () => parseChallenge(
            header.replace('SHA-256', 'MD5')
        ),
        /digest challenge/
    );
});

test('Reject unsupported quality of protection', () => {
    assert.throws(
        () => parseChallenge(
            header.replace('"auth"', '"auth-int"')
        ),
        /digest challenge/
    );
});

test('Reject duplicate challenge fields', () => {
    assert.throws(
        () => parseChallenge(header + ', nonce="other"'),
        /digest challenge/
    );
});

test('Reject missing nonce', () => {
    assert.throws(
        () => parseChallenge(
            header.replace('nonce="abc123==", ', '')
        ),
        /digest challenge/
    );
});

test('Reject malformed challenge data', () => {
    for (const value of [null, '', 'Digest malformed']) {
        assert.throws(
            () => parseChallenge(value),
            /digest challenge/
        );
    }
});

test('Calculate correct SHA256 HTTP digest', () => {
    const hash = value =>
        createHash('sha256')
            .update(value)
            .digest('hex');

    const expected = hash([
        hash('admin:mock-shelly:fictional-password'),
        'abc123==',
        '00000001',
        'abcdef123456',
        'auth',
        hash('POST:/rpc')
    ].join(':'));

    const result = createAuthorization({
        challenge,
        password: 'fictional-password',
        cnonce: 'abcdef123456'
    });

    assert.ok(
        result.includes(`response="${expected}"`)
    );

    assert.ok(result.includes('uri="/rpc"'));
    assert.ok(!result.includes('fictional-password'));
});

test('Encode nonce counter as eight hexadecimal digits', () => {
    const result = createAuthorization({
        challenge,
        password: 'fictional-password',
        nonceCount: 10
    });

    assert.ok(result.includes('nc=0000000a'));
});

test('Reject exhausted nonce counter', () => {
    assert.throws(
        () => createAuthorization({
            challenge,
            password: 'fictional-password',
            nonceCount: 30001
        }),
        /nonce count/
    );
});

test('Generate independent secure client nonces', () => {
    const options = {
        challenge,
        password: 'fictional-password'
    };

    assert.notEqual(
        createAuthorization(options),
        createAuthorization(options)
    );
});

test('Reject missing credentials without exposing secrets', () => {
    assert.throws(
        () => createAuthorization({
            challenge,
            password: ''
        }),
        /credentials required/
    );
});

test('Preserve optional opaque challenge field', () => {
    const result = createAuthorization({
        challenge: parseChallenge(
            header + ', opaque="mock-token"'
        ),
        password: 'fictional-password'
    });

    assert.ok(result.includes('opaque="mock-token"'));
});

test('Match independently calculated Python digest vector', () => {
    const result = createAuthorization({
        challenge,
        password: 'fictional-password',
        nonceCount: 1,
        cnonce: 'abcdef123456'
    });

    assert.ok(
        result.includes('response="ac0f2ecacb4a1aeda94a926140b1fd8f5f76ded1bfcf3decfd2e5ea5f6615c5c"')
    );
});

test('Reject incomplete trailing challenge field', () => {
    assert.throws(
        () => parseChallenge(header + ','),
        /digest challenge/
    );
});

test('Reject control characters within challenge nonce', () => {
    assert.throws(
        () => parseChallenge(
            header.replace('abc123==', 'abc\r\n123')
        ),
        /digest challenge/
    );
});

test('Reject oversized authentication challenge', () => {
    assert.throws(
        () => parseChallenge(
            header + ', opaque="' + 'a'.repeat(8192) + '"'
        ),
        /digest challenge/
    );
});

test('Reject malformed client nonce', () => {
    assert.throws(
        () => createAuthorization({
            challenge,
            password: 'fictional-password',
            cnonce: 'invalid"nonce'
        }),
        /Invalid client nonce/
    );
});
