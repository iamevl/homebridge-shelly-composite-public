'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    ApplianceState,
    validateThresholds,
    classifyApplianceState
} = require('../src/appliance-state');

function observation({
    supplyOn = true,
    triggerOn = false,
    powerW = 0,
    powerAvailable = true,
    triggerAvailable = true,
    pulseLockout = false
} = {}) {
    return {
        power: {
            available: powerAvailable,
            status: {
                output: supplyOn,
                apower: powerW
            }
        },
        trigger: {
            available: triggerAvailable,
            status: {
                output: triggerOn
            }
        },
        pulseLockout
    };
}

const scenarios = [
    [
        'Supply OFF with zero consumption',
        { supplyOn: false },
        'OFF',
        'SUPPLY_OFF_LOW_CONSUMPTION'
    ],
    [
        'Supply OFF at idle threshold',
        { supplyOn: false, powerW: 10 },
        'OFF',
        'SUPPLY_OFF_LOW_CONSUMPTION'
    ],
    [
        'Powered standby',
        {},
        'IDLE',
        'POWERED_LOW_CONSUMPTION'
    ],
    [
        'Measured heater operating consumption',
        { powerW: 1754.9 },
        'ACTIVE',
        'OPERATING_CONSUMPTION'
    ],
    [
        'Exact idle threshold',
        { powerW: 10 },
        'IDLE',
        'POWERED_LOW_CONSUMPTION'
    ],
    [
        'Immediately above idle threshold',
        { powerW: 10.001 },
        'UNCERTAIN',
        'INTERMEDIATE_CONSUMPTION'
    ],
    [
        'Intermediate consumption',
        { powerW: 50 },
        'UNCERTAIN',
        'INTERMEDIATE_CONSUMPTION'
    ],
    [
        'Immediately below active threshold',
        { powerW: 99.999 },
        'UNCERTAIN',
        'INTERMEDIATE_CONSUMPTION'
    ],
    [
        'Exact active threshold',
        { powerW: 100 },
        'ACTIVE',
        'OPERATING_CONSUMPTION'
    ],
    [
        'Supply OFF with intermediate consumption',
        { supplyOn: false, powerW: 50 },
        'UNCERTAIN',
        'SUPPLY_OFF_UNEXPECTED_CONSUMPTION'
    ],
    [
        'Supply OFF with high consumption',
        { supplyOn: false, powerW: 1754.9 },
        'UNCERTAIN',
        'SUPPLY_OFF_UNEXPECTED_CONSUMPTION'
    ],
    [
        'Trigger closed while powered',
        { triggerOn: true, powerW: 1746.4 },
        'FAULT',
        'TRIGGER_NOT_RELEASED'
    ],
    [
        'Trigger closed while supply OFF',
        { supplyOn: false, triggerOn: true },
        'FAULT',
        'TRIGGER_NOT_RELEASED'
    ],
    [
        'Pulse lockout while idle',
        { pulseLockout: true },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Pulse lockout while active',
        { pulseLockout: true, powerW: 1754.9 },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Pulse lockout while supply OFF',
        { supplyOn: false, pulseLockout: true },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Pulse lockout takes precedence over closed trigger',
        { pulseLockout: true, triggerOn: true },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Pulse lockout takes precedence over unavailable supply',
        { pulseLockout: true, powerAvailable: false },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Pulse lockout takes precedence over unavailable trigger',
        { pulseLockout: true, triggerAvailable: false },
        'FAULT',
        'PULSE_LOCKOUT'
    ],
    [
        'Known closed trigger takes precedence over unavailable supply',
        { triggerOn: true, powerAvailable: false },
        'FAULT',
        'TRIGGER_NOT_RELEASED'
    ],
    [
        'Known closed trigger takes precedence over invalid telemetry',
        { triggerOn: true, powerW: null },
        'FAULT',
        'TRIGGER_NOT_RELEASED'
    ],
    [
        'Unavailable supply retains historical high consumption',
        { powerAvailable: false, powerW: 1754.9 },
        'UNAVAILABLE',
        'SUPPLY_STATUS_UNAVAILABLE'
    ],
    [
        'Unavailable trigger retains historical OFF state',
        { triggerAvailable: false },
        'UNAVAILABLE',
        'TRIGGER_STATUS_UNAVAILABLE'
    ],
    [
        'Unavailable trigger retains historical ON state',
        { triggerAvailable: false, triggerOn: true },
        'UNAVAILABLE',
        'TRIGGER_STATUS_UNAVAILABLE'
    ],
    [
        'Both devices unavailable',
        {
            powerAvailable: false,
            triggerAvailable: false
        },
        'UNAVAILABLE',
        'SUPPLY_STATUS_UNAVAILABLE'
    ],
    [
        'Malformed supply output',
        { supplyOn: 'true' },
        'UNAVAILABLE',
        'SUPPLY_STATUS_UNAVAILABLE'
    ],
    [
        'Malformed trigger output',
        { triggerOn: 0 },
        'UNAVAILABLE',
        'TRIGGER_STATUS_UNAVAILABLE'
    ],
    [
        'Unknown pulse lockout',
        { pulseLockout: null },
        'UNAVAILABLE',
        'LOCKOUT_STATUS_UNAVAILABLE'
    ],
    [
        'Malformed pulse lockout',
        { pulseLockout: 'false' },
        'UNAVAILABLE',
        'LOCKOUT_STATUS_UNAVAILABLE'
    ],
    [
        'Supply OFF with invalid consumption',
        { supplyOn: false, powerW: null },
        'UNAVAILABLE',
        'POWER_TELEMETRY_UNAVAILABLE'
    ]
];

for (const [
    name,
    input,
    expectedState,
    expectedReason
] of scenarios) {
    test(name, () => {
        const result = classifyApplianceState(
            observation(input)
        );

        assert.equal(result.state, expectedState);
        assert.equal(result.reason, expectedReason);
    });
}

for (const [name, value] of [
    ['null', null],
    ['NaN', NaN],
    ['positive infinity', Infinity],
    ['negative infinity', -Infinity],
    ['negative power', -0.001],
    ['negative operating power', -1754.9],
    ['numeric string', '1754.9'],
    ['boolean', false],
    ['object', {}],
    ['array', [0]]
]) {
    test(`Reject invalid power measurement: ${name}`, () => {
        const result = classifyApplianceState(
            observation({ powerW: value })
        );

        assert.equal(result.state, 'UNAVAILABLE');
        assert.equal(result.powerW, null);
        assert.equal(result.activity, null);
        assert.equal(result.available, false);
    });
}

test('Missing power measurement is not zero', () => {
    const input = observation();

    delete input.power.status.apower;

    const result = classifyApplianceState(input);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.powerW, null);
    assert.equal(result.supplyOn, true);
});

test('Missing lockout information is not false', () => {
    const input = observation();

    delete input.pulseLockout;

    const result = classifyApplianceState(input);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.pulseLockout, null);
});

test('Missing supply observation', () => {
    const input = observation();

    delete input.power;

    const result = classifyApplianceState(input);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.supplyOn, null);
    assert.equal(result.powerW, null);
});

test('Missing trigger observation', () => {
    const input = observation();

    delete input.trigger;

    const result = classifyApplianceState(input);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.triggerOn, null);
});

test('Missing entire observation', () => {
    const result = classifyApplianceState();

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.available, false);
});

test('Null entire observation', () => {
    const result = classifyApplianceState(null);

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.available, false);
});

test('Missing supply status object', () => {
    const input = observation();

    delete input.power.status;

    assert.equal(
        classifyApplianceState(input).state,
        'UNAVAILABLE'
    );
});

test('Missing trigger status object', () => {
    const input = observation();

    delete input.trigger.status;

    assert.equal(
        classifyApplianceState(input).state,
        'UNAVAILABLE'
    );
});

test('Availability must be explicitly true', () => {
    const input = observation();

    input.power.available = 1;

    assert.equal(
        classifyApplianceState(input).state,
        'UNAVAILABLE'
    );
});

test('Unavailable supply does not expose stale wattage', () => {
    const result = classifyApplianceState(
        observation({
            powerAvailable: false,
            powerW: 1754.9
        })
    );

    assert.equal(result.supplyOn, null);
    assert.equal(result.powerW, null);
    assert.equal(result.activity, null);
});

test('Unavailable trigger preserves valid supply observation', () => {
    const result = classifyApplianceState(
        observation({
            triggerAvailable: false,
            powerW: 1754.9
        })
    );

    assert.equal(result.state, 'UNAVAILABLE');
    assert.equal(result.available, false);
    assert.equal(result.supplyOn, true);
    assert.equal(result.triggerOn, null);
    assert.equal(result.powerW, 1754.9);
    assert.equal(result.activity, 'HIGH');
});

test('Available appliance can still be in fault', () => {
    const result = classifyApplianceState(
        observation({
            pulseLockout: true,
            powerW: 1754.9
        })
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.available, true);
    assert.equal(result.activity, 'HIGH');
    assert.equal(result.pulseLockout, true);
});

test('Fault remains visible when observations are unavailable', () => {
    const result = classifyApplianceState(
        observation({
            pulseLockout: true,
            powerAvailable: false,
            triggerAvailable: false
        })
    );

    assert.equal(result.state, 'FAULT');
    assert.equal(result.available, false);
    assert.equal(result.pulseLockout, true);
});

test('Active observation contains complete structured state', () => {
    const result = classifyApplianceState(
        observation({ powerW: 1754.9 })
    );

    assert.deepEqual(result, {
        state: 'ACTIVE',
        reason: 'OPERATING_CONSUMPTION',
        available: true,
        supplyOn: true,
        triggerOn: false,
        powerW: 1754.9,
        activity: 'HIGH',
        pulseLockout: false
    });
});

test('Idle preserves energised supply state', () => {
    const result = classifyApplianceState(
        observation()
    );

    assert.equal(result.state, 'IDLE');
    assert.equal(result.supplyOn, true);
    assert.equal(result.activity, 'LOW');
});

test('Contradictory supply and activity remain independently visible', () => {
    const result = classifyApplianceState(
        observation({
            supplyOn: false,
            powerW: 1754.9
        })
    );

    assert.equal(result.state, 'UNCERTAIN');
    assert.equal(result.supplyOn, false);
    assert.equal(result.activity, 'HIGH');
    assert.equal(result.available, true);
});

test('Default threshold configuration', () => {
    assert.deepEqual(validateThresholds(), {
        idlePowerThresholdW: 10,
        activePowerThresholdW: 100
    });
});

test('Custom threshold configuration', () => {
    const options = {
        idlePowerThresholdW: 5,
        activePowerThresholdW: 200
    };

    assert.equal(
        classifyApplianceState(
            observation({ powerW: 5 }),
            options
        ).state,
        'IDLE'
    );

    assert.equal(
        classifyApplianceState(
            observation({ powerW: 100 }),
            options
        ).state,
        'UNCERTAIN'
    );

    assert.equal(
        classifyApplianceState(
            observation({ powerW: 200 }),
            options
        ).state,
        'ACTIVE'
    );
});

test('Zero idle threshold is permitted', () => {
    assert.equal(
        classifyApplianceState(
            observation(),
            {
                idlePowerThresholdW: 0,
                activePowerThresholdW: 1
            }
        ).state,
        'IDLE'
    );
});

for (const [name, options] of [
    ['negative idle', { idlePowerThresholdW: -1 }],
    ['NaN idle', { idlePowerThresholdW: NaN }],
    ['infinite idle', { idlePowerThresholdW: Infinity }],
    ['string idle', { idlePowerThresholdW: '10' }],
    ['null idle', { idlePowerThresholdW: null }],
    ['boolean idle', { idlePowerThresholdW: false }],
    ['equal thresholds', { activePowerThresholdW: 10 }],
    ['reversed thresholds', { activePowerThresholdW: 5 }],
    ['negative active', { activePowerThresholdW: -1 }],
    ['NaN active', { activePowerThresholdW: NaN }],
    ['infinite active', { activePowerThresholdW: Infinity }],
    ['string active', { activePowerThresholdW: '100' }],
    ['null active', { activePowerThresholdW: null }],
    ['boolean active', { activePowerThresholdW: true }]
]) {
    test(`Reject invalid threshold: ${name}`, () => {
        assert.throws(
            () => validateThresholds(options),
            /Invalid .* power threshold/
        );

        assert.throws(
            () => classifyApplianceState(
                observation(),
                options
            ),
            /Invalid .* power threshold/
        );
    });
}

test('Thermostat-like consumption changes preserve supply state', () => {
    const samples = [
        [1754.9, 'ACTIVE'],
        [0, 'IDLE'],
        [0, 'IDLE'],
        [1746.4, 'ACTIVE'],
        [50, 'UNCERTAIN'],
        [0, 'IDLE']
    ];

    for (const [powerW, expected] of samples) {
        const result = classifyApplianceState(
            observation({ powerW })
        );

        assert.equal(result.state, expected);
        assert.equal(result.supplyOn, true);
        assert.equal(result.triggerOn, false);
    }
});

test('Classification does not modify observations', () => {
    const input = observation({ powerW: 1754.9 });

    const original = structuredClone(input);

    Object.freeze(input.power.status);
    Object.freeze(input.trigger.status);
    Object.freeze(input.power);
    Object.freeze(input.trigger);
    Object.freeze(input);

    classifyApplianceState(input);

    assert.deepEqual(input, original);
});

test('Classification does not modify threshold configuration', () => {
    const options = Object.freeze({
        idlePowerThresholdW: 5,
        activePowerThresholdW: 200
    });

    classifyApplianceState(
        observation(),
        options
    );

    assert.deepEqual(options, {
        idlePowerThresholdW: 5,
        activePowerThresholdW: 200
    });
});

test('State constants are immutable', () => {
    assert.equal(Object.isFrozen(ApplianceState), true);

    assert.deepEqual(
        Object.keys(ApplianceState).sort(),
        [
            'ACTIVE',
            'FAULT',
            'IDLE',
            'OFF',
            'UNAVAILABLE',
            'UNCERTAIN'
        ]
    );
});

test('Repeated classification produces independent results', () => {
    const input = observation();

    const first = classifyApplianceState(input);
    const second = classifyApplianceState(input);

    assert.notEqual(first, second);
    assert.deepEqual(first, second);

    first.state = 'ACTIVE';

    assert.equal(second.state, 'IDLE');
});
