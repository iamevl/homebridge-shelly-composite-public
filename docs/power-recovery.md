# Power recovery

`powerRecovery` accepts `off` (default), `on`, or `restore`. These correspond to Shelly `initial_state` values `off`, `on`, and `restore_last`. Configure these settings on the hardware itself. The plugin does not write device configuration. A sequenced trigger must use `off`. Both heater relays must use `off`; the example remains read-only with mains shutdown disabled.

Sequenced startup checks hardware identity and recovery configuration before switching. A mismatch or unavailable configuration rejects startup. Independent mode checks explicitly configured recovery preferences before ON. Legacy independent configurations without a preference retain their previous behaviour. OFF remains available without recovery verification. No automatic startup pulse is permitted after a restart. Hardware settings can change independently of the plugin; verification is not a hardware interlock.

Before enabling heater control, verify manufacturer-supported mains shutdown, hardware timer behaviour and safe power restoration with the heater supervised. Do not rely on Homebridge as a fire safety system. Do not clear a pending journal until the underlying fault and possible delayed commands have been investigated.
