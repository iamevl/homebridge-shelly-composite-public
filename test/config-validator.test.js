'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateGroups } = require('../src/config-validator');

function config() {
    return [
        {
            id: 'heater',
            name: 'Heater',
            devices: [
                {
                    id: 'main',
                    name: 'Main',
                    host: '192.0.2.10'
                },
                {
                    id: 'heat',
                    name: 'Heat',
                    host: '192.0.2.11'
                }
            ]
        }
    ];
}

test('Accept valid composite configuration', () => {
    assert.equal(validateGroups(config()), true);
});

test('Accept explicitly empty configuration', () => {
    assert.equal(validateGroups([]), true);
});

test('Reject missing groups configuration', () => {
    assert.throws(
        () => validateGroups(undefined),
        /Groups must be an array/
    );
});

test('Reject invalid group', () => {
    assert.throws(
        () => validateGroups([null]),
        /Invalid group/
    );
});

test('Reject duplicate group IDs', () => {
    const groups = config();

    groups.push(structuredClone(groups[0]));

    assert.throws(
        () => validateGroups(groups),
        /Duplicate group ID/
    );
});

test('Reject empty device group', () => {
    const groups = config();

    groups[0].devices = [];

    assert.throws(
        () => validateGroups(groups),
        /No devices configured/
    );
});

test('Reject duplicate device IDs', () => {
    const groups = config();

    groups[0].devices[1].id = 'main';

    assert.throws(
        () => validateGroups(groups),
        /Duplicate device ID/
    );
});

test('Reject invalid IPv4 address', () => {
    const groups = config();

    groups[0].devices[0].host = 'invalid';

    assert.throws(
        () => validateGroups(groups),
        /Invalid IPv4 address/
    );
});

test('Reject invalid relay channel', () => {
    const groups = config();

    groups[0].devices[0].switchId = -1;

    assert.throws(
        () => validateGroups(groups),
        /Invalid switch ID/
    );
});

test('Reject duplicate physical relay within group', () => {
    const groups = config();

    groups[0].devices[1].host = '192.0.2.10';

    assert.throws(
        () => validateGroups(groups),
        /Duplicate physical relay/
    );
});

test('Reject duplicate physical relay across groups', () => {
    const groups = config();

    groups.push({
        id: 'second-group',
        name: 'Second Group',
        devices: [
            {
                id: 'duplicate',
                name: 'Duplicate Relay',
                host: '192.0.2.10',
                switchId: 0
            }
        ]
    });

    assert.throws(
        () => validateGroups(groups),
        /Duplicate physical relay/
    );
});

test('Allow distinct channels on same device', () => {
    const groups = config();

    groups[0].devices[1].host = '192.0.2.10';
    groups[0].devices[1].switchId = 1;

    assert.equal(validateGroups(groups), true);
});

test('Accept configured hardware identity', () => {
    const groups = config();

    groups[0].devices[0].expectedDeviceId =
        'shelly1pmg4-test-device';

    assert.equal(validateGroups(groups), true);
});

test('Reject empty hardware identity', () => {
    const groups = config();

    groups[0].devices[0].expectedDeviceId = '   ';

    assert.throws(
        () => validateGroups(groups),
        /Invalid expected hardware identity/
    );
});

test('Reject non-string hardware identity', () => {
    const groups = config();

    groups[0].devices[0].expectedDeviceId = 12345;

    assert.throws(
        () => validateGroups(groups),
        /Invalid expected hardware identity/
    );
});

test('Reject null hardware identity', () => {
    const groups = config();

    groups[0].devices[0].expectedDeviceId = null;

    assert.throws(
        () => validateGroups(groups),
        /Invalid expected hardware identity/
    );
});

test('Accept explicitly disabled relay control', () => {
    const groups = config();

    groups[0].devices[0].allowWrites = false;

    assert.equal(validateGroups(groups), true);
});

test('Reject write permission supplied as string', () => {
    const groups = config();

    groups[0].devices[0].allowWrites = 'true';

    assert.throws(
        () => validateGroups(groups),
        /allowWrites must be boolean/
    );
});

test('Reject write permission without hardware identity', () => {
    const groups = config();

    groups[0].devices[0].allowWrites = true;

    assert.throws(
        () => validateGroups(groups),
        /Hardware identity required/
    );
});

test('Accept explicit write permission with hardware identity', () => {
    const groups = config();

    groups[0].devices[0].allowWrites = true;
    groups[0].devices[0].expectedDeviceId = 'expected-shelly';

    assert.equal(validateGroups(groups), true);
});

test('Accept enabled power monitoring', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = true;

    assert.equal(validateGroups(groups), true);
});

test('Accept disabled power monitoring', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = false;

    assert.equal(validateGroups(groups), true);
});

test('Reject string power monitoring configuration', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = 'true';

    assert.throws(
        () => validateGroups(groups),
        /powerMonitoring must be boolean/
    );
});

test('Reject null power monitoring configuration', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = null;

    assert.throws(
        () => validateGroups(groups),
        /powerMonitoring must be boolean/
    );
});

test('Allow power monitoring without relay control', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = true;
    groups[0].devices[0].allowWrites = false;

    assert.equal(validateGroups(groups), true);
});

test('Allow mixed power monitoring within composite group', () => {
    const groups = config();

    groups[0].devices[0].powerMonitoring = true;
    groups[0].devices[1].powerMonitoring = false;

    assert.equal(validateGroups(groups), true);
});

test('Accept optional Shelly authentication password', () => {
    const groups = config();

    groups[0].devices[0].password = 'fictional-password';

    assert.equal(validateGroups(groups), true);
});

test('Reject empty authentication password', () => {
    const groups = config();

    groups[0].devices[0].password = '';

    assert.throws(
        () => validateGroups(groups),
        /Invalid Shelly authentication credentials/
    );
});

test('Reject non-string authentication password', () => {
    const groups = config();

    for (const password of [123, true, {}, []]) {
        groups[0].devices[0].password = password;

        assert.throws(
            () => validateGroups(groups),
            /Invalid Shelly authentication credentials/
        );
    }
});

test('Reject null authentication password', () => {
    const groups = config();

    groups[0].devices[0].password = null;

    assert.throws(
        () => validateGroups(groups),
        /Invalid Shelly authentication credentials/
    );
});

test('Allow mixed authenticated and unauthenticated devices', () => {
    const groups = config();

    groups[0].devices[0].password = 'fictional-password';

    assert.equal(
        groups[0].devices[1].password,
        undefined
    );

    assert.equal(validateGroups(groups), true);
});

test('Authentication does not bypass hardware identity requirement', () => {
    const groups = config();

    groups[0].devices[0].password = 'fictional-password';
    groups[0].devices[0].allowWrites = true;

    assert.throws(
        () => validateGroups(groups),
        /Hardware identity required/
    );
});

test('Allow authentication with read-only monitoring', () => {
    const groups = config();

    groups[0].devices[0].password = 'fictional-password';
    groups[0].devices[0].allowWrites = false;
    groups[0].devices[0].powerMonitoring = true;

    assert.equal(validateGroups(groups), true);
});

test('Preserve exact configured password without trimming', () => {
    const groups = config();

    const password = ' fictional-password ';

    groups[0].devices[0].password = password;

    assert.equal(validateGroups(groups), true);
    assert.equal(groups[0].devices[0].password, password);
});
