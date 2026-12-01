# Homebridge Shelly Composite

Combine multiple Shelly RPC relay devices into logical Apple Home accessories using Homebridge and local network communication.

## Features

- Independent mode: expose multiple relay switches within one accessory.
- Sequenced mode: coordinate a power relay and a momentary trigger as one logical switch.
- Configurable startup delay, trigger duration and power thresholds.
- Optional power, energy, voltage and current measurements on supported devices.
- Read-only operation by default, with explicit per-device write permissions.
- Hardware identity and power recovery configuration checks.
- SHA-256 HTTP Digest authentication, request throttling and authentication backoff.
- Cancellation of pending commands before dispatch and persistent operation lockouts.

## Requirements

- Node.js 24.
- Homebridge 2.5 or compatible 2.x release.
- Compatible Shelly RPC devices accessible over IPv4.
- A trusted local network.

## Installation

Once published, search for `homebridge-shelly-composite` in the Homebridge UI Plugins tab and install it. Alternatively, use your Homebridge installation's supported npm installation procedure with `homebridge-shelly-composite@latest`.

For local development, create an archive using `npm pack --ignore-scripts` and install it using your Homebridge installation's supported local plugin installation procedure.

## Configuration

Add the ShellyComposite platform using the Homebridge configuration UI or JSON configuration.

See the [independent example](examples/kitchen-plinth-heater.json) and [sequenced example](examples/kitchen-plinth-heater-sequenced.json). Both use fictional device identifiers and reserved documentation IP addresses. Replace them with your own device details.

### Device settings

| Setting | Purpose |
| --- | --- |
| id | Stable logical device identifier |
| name | Display name |
| host | Device IPv4 address |
| switchId | Physical relay channel, default 0 |
| expectedDeviceId | Expected Shelly device identifier; required for writes |
| allowWrites | Explicit permission for relay control; defaults to false |
| powerMonitoring | Enable supported electrical measurements |
| powerRecovery | Expected recovery behaviour: off, on or restore |
| password | Optional Shelly authentication password |

### Sequenced operation

Set the group mode to `sequenced` and specify the power and trigger device IDs in the sequence object. The controller checks relay state and measured power, enables the supply when required, waits for startup and pulses the trigger only if active operation has not already been confirmed.

Configure startupDelayMs, triggerPulseMs, startupTimeoutMs, confirmationSamples, idlePowerThresholdW and activePowerThresholdW for the supported equipment. Both devices require explicit write permission for writable operation. Shutdown requires explicit allowShutdown permission.

See [sequenced appliance operation](docs/sequenced-appliance-design.md) and [power recovery](docs/power-recovery.md).

## Energy monitoring

Supported measurements include active power, cumulative energy consumption, voltage and current. Unsupported or unavailable measurements are not fabricated. Electrical characteristics use established Eve identifiers. Historical energy graphs are not maintained by this plugin.

## Operational limitations

This plugin is not a safety controller, electrical interlock or substitute for appliance protection. Only use it with equipment whose manufacturer permits the intended switching and remote operation. Independently validate wiring, relay ratings, recovery behaviour and shutdown requirements before enabling writes. Do not rely on Homebridge for emergency isolation or unattended operation of equipment requiring supervision.

Failed or uncertain writes are not automatically retransmitted. Read-only reconciliation cannot prove that a delayed command will never execute. Cancellation cannot recall a command already transmitted. Persistent operation lockouts require investigation and controlled recovery; do not bypass them to restore operation.

## Security

HTTP Digest does not encrypt network traffic or protect RPC request bodies against modification. Hardware identity checks are not cryptographic authentication. Use a trusted, appropriately segmented network. Configuration passwords may be stored in plaintext; protect configuration files and backups.

## Development and validation

Run `npm test` for automated regression tests and `npm pack --dry-run --ignore-scripts` to inspect package contents.

The 0.2.0-rc.2 source passed 616 automated tests, with simulated Homebridge integration testing performed on its predecessor and successful attended live ON/OFF commissioning on one Shelly Gen4 installation. Broad hardware compatibility, authenticated physical operation and Eve presentation have not been independently established.

## Licence

MIT. Copyright (c) 2026 iamevl. See [LICENSE](LICENSE).
