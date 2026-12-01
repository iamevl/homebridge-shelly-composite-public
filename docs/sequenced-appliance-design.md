# Sequenced appliance operation

Sequenced mode combines a power-monitoring supply relay and a separate timed trigger relay into one logical Apple Home switch. Independent mode remains the default.

## Compatibility

Use only compatible Shelly RPC devices and equipment whose manufacturer permits the intended remote startup and supply interruption. The trigger must support device-managed timed release using Switch.Set with toggle_after. Verify physical timing, electrical ratings and recovery settings before enabling control.

## Configuration

See the [read-only example](../examples/kitchen-plinth-heater-sequenced.json).

| Sequence setting | Example value | Purpose |
| --- | --- | --- |
| powerDeviceId | main-power | Supply relay identifier |
| triggerDeviceId | heat | Trigger relay identifier |
| startupDelayMs | 2000 | Appliance initialisation delay |
| triggerPulseMs | 500 | Timed trigger duration |
| startupTimeoutMs | 30000 | Startup operation deadline |
| confirmationSamples | 2 | Required confirmation samples |
| idlePowerThresholdW | 10 | Low consumption threshold |
| activePowerThresholdW | 100 | Active consumption threshold |
| allowShutdown | false | Explicit supply shutdown permission |

These values are illustrative, not universal appliance recommendations. Both devices require explicit allowWrites permission before sequenced control is enabled. The trigger must have powerRecovery set to off. See [power recovery](power-recovery.md).

## Startup and shutdown

Startup verifies hardware identity, recovery configuration, relay state and power telemetry. An already confirmed active appliance does not require another trigger. From a confirmed OFF state, the controller enables supply, waits for initialisation and checks activity before issuing a timed trigger if required. Trigger release and active consumption must be confirmed. Ambiguous initial states are rejected.

When shutdown is explicitly enabled, OFF cancels pending startup work and requests supply shutdown. Supply state and low consumption are checked before reporting successful shutdown. Cancellation cannot recall a command already sent to hardware.

## Monitoring and faults

Supply state and measured activity are distinct. Low consumption alone does not establish that supply is OFF. Thermostat cycling does not initiate another trigger. The plugin does not automatically energise equipment after restart or network recovery.

Failed or uncertain operations can leave a persistent operation lockout. Investigate physical state, connectivity and possible delayed commands before controlled recovery. Do not remove a pending journal merely to resume operation. A read-only status check cannot guarantee that a previously transmitted command will not execute later.

## Commissioning

1. Confirm the intended electrical switching and remote operation are supported by the equipment manufacturer.
2. Configure hardware recovery settings and verify relay identities.
3. Start with the read-only example and confirm telemetry.
4. Validate device-managed trigger timing and appliance-specific thresholds under supervision.
5. Enable writes only after the installation has been independently validated.
6. Enable shutdown only where supply interruption is supported.
7. Check normal operation, failure behaviour and restart behaviour under supervision.

This plugin is not an electrical interlock, emergency isolation mechanism or safety controller. Do not use it as a substitute for independent appliance protection.

Shelly RPC reference: https://shelly-api-docs.shelly.cloud/gen2/ComponentsAndServices/Switch/
