'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
    DigestSession
} = require('../src/digest-session');

const challenge =
    'Digest realm="mock-shelly", ' +
    'nonce="mock-nonce", ' +
    'algorithm=SHA-256, qop="auth"';

function setup() {
    let now = 0;

    const session = new DigestSession({
        password: 'fictional-password',
        clock: () => now
    });

    return {
        session,
        advance: ms => { now += ms; }
    };
}

test('Support unauthenticated device configuration', () => {
    const session = new DigestSession();

    assert.equal(session.configured, false);
    assert.equal(session.authorization(), null);
});

test('Reject invalid credential configuration', () => {
    for (const password of ['', null, 123]) {
        assert.throws(
            () => new DigestSession({ password }),
            /Invalid digest credentials/
        );
    }
});

test('Reject challenge without configured credentials', () => {
    const session = new DigestSession();

    assert.throws(
        () => session.acceptChallenge(challenge),
        /authentication required/
    );
});

test('Initial authentication session is inactive', () => {
    const { session } = setup();

    assert.equal(session.configured, true);
    assert.equal(session.authorization(), null);
    assert.equal(session.getSnapshot().active, false);
});

test('Accept challenge and generate authorization', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);

    assert.ok(
        session.authorization().startsWith('Digest ')
    );

    assert.equal(session.getSnapshot().active, true);
});

test('Increment nonce counter for every authorization', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);

    assert.ok(
        session.authorization().includes('nc=00000001')
    );

    assert.ok(
        session.authorization().includes('nc=00000002')
    );
});

test('Preserve client nonce within session', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);

    const first = session.authorization()
        .match(/cnonce="([^"]+)"/)[1];

    const second = session.authorization()
        .match(/cnonce="([^"]+)"/)[1];

    assert.equal(first, second);
});

test('Reset nonce counter for replacement challenge', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);
    session.authorization();
    session.authorization();

    session.acceptChallenge(
        challenge.replace('mock-nonce', 'replacement')
    );

    assert.ok(
        session.authorization().includes('nc=00000001')
    );
});

test('Reject unexpected reuse of active challenge', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);

    assert.throws(
        () => session.acceptChallenge(challenge),
        /reused unexpectedly/
    );
});

test('Expire cached authentication session', () => {
    const { session, advance } = setup();

    session.acceptChallenge(challenge);

    advance(60000);

    assert.equal(session.authorization(), null);
    assert.equal(session.getSnapshot().active, false);
});

test('Explicit invalidation clears cached authorization', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);
    session.invalidate();

    assert.equal(session.authorization(), null);
});

test('Suspend authentication following failure', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);
    session.recordFailure();

    assert.throws(
        () => session.authorization(),
        /temporarily suspended/
    );

    assert.equal(
        session.getSnapshot().retryAfterMs,
        30000
    );
});

test('Increase backoff following repeated failures', () => {
    const { session, advance } = setup();

    session.recordFailure();
    advance(30000);
    session.recordFailure();

    assert.equal(
        session.getSnapshot().retryAfterMs,
        60000
    );
});

test('Resume authentication after backoff expires', () => {
    const { session, advance } = setup();

    session.recordFailure();
    advance(30000);

    session.acceptChallenge(challenge);

    assert.ok(session.authorization());
});

test('Successful authentication resets failure backoff', () => {
    const { session, advance } = setup();

    session.recordFailure();
    advance(30000);
    session.recordSuccess();

    assert.equal(session.getSnapshot().failures, 0);
    assert.equal(session.getSnapshot().retryAfterMs, 0);

    session.recordFailure();

    assert.equal(
        session.getSnapshot().retryAfterMs,
        30000
    );
});

test('Cap authentication backoff at five minutes', () => {
    const { session, advance } = setup();

    for (let i = 0; i < 12; i++) {
        session.recordFailure();
        advance(300000);
    }

    session.recordFailure();

    assert.equal(
        session.getSnapshot().retryAfterMs,
        300000
    );
});

test('Keep authentication sessions independent', () => {
    const first = setup().session;
    const second = setup().session;

    first.recordFailure();

    second.acceptChallenge(challenge);

    assert.ok(second.authorization());
    assert.equal(second.getSnapshot().failures, 0);
});

test('Exclude credentials from diagnostic snapshots', () => {
    const { session } = setup();

    session.acceptChallenge(challenge);

    const snapshot = JSON.stringify(
        session.getSnapshot()
    );

    assert.ok(!snapshot.includes('fictional-password'));
    assert.ok(!snapshot.includes('mock-nonce'));

    assert.ok(
        !JSON.stringify(session)
            .includes('fictional-password')
    );
});

test('Respect server-provided retry delay', () => {
    const { session, advance } = setup();

    session.recordThrottle('120');

    assert.equal(
        session.getSnapshot().retryAfterMs,
        120000
    );

    advance(119999);

    assert.throws(
        () => session.authorization(),
        /temporarily suspended/
    );

    advance(1);

    assert.equal(session.authorization(), null);
});

test('Apply default throttle without Retry-After', () => {
    const { session } = setup();

    session.recordThrottle(null);

    assert.equal(
        session.getSnapshot().retryAfterMs,
        30000
    );
});

test('Handle malformed Retry-After safely', () => {
    const { session } = setup();

    session.recordThrottle('invalid');

    assert.equal(
        session.getSnapshot().retryAfterMs,
        30000
    );
});

test('Apply minimum throttle duration', () => {
    const { session } = setup();

    session.recordThrottle('1');

    assert.equal(
        session.getSnapshot().retryAfterMs,
        30000
    );
});

test('Bound excessive server throttle duration', () => {
    const { session } = setup();

    session.recordThrottle('999999999999');

    assert.equal(
        session.getSnapshot().retryAfterMs,
        86400000
    );
});

test('Never shorten an existing throttle', () => {
    const { session } = setup();

    session.recordThrottle('120');
    session.recordThrottle('30');

    assert.equal(
        session.getSnapshot().retryAfterMs,
        120000
    );
});

test('Invalidate cached authorization during throttle', () => {
    const { session, advance } = setup();

    session.acceptChallenge(challenge);
    session.recordThrottle('30');

    assert.equal(session.getSnapshot().active, false);

    advance(30000);

    assert.equal(session.authorization(), null);
});
