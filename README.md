# doimus-tasmota

Doimus plugin for [Tasmota](https://tasmota.github.io/)-flashed devices — Sonoff
relays, multi-channel relay boards, dimmers, temperature/humidity sensors and
power-monitoring plugs — over the device's own local HTTP API. No cloud, no
MQTT broker, no Home Assistant: the plugin finds the devices on your LAN and
talks to them directly.

## Setup

1. **Install the plugin** from the Doimus app's **Add plugin** catalog (or paste
   this repo's git URL under **Manual**).
2. **Make sure the device answers HTTP on your LAN.** This is Tasmota's default:
   the web server runs in admin mode (`Webserver 2`, port 80) and needs no
   credentials. Nothing has to be enabled, no cloud account is involved and no
   MQTT broker is required — the plugin only uses `http://<device>/cm?cmnd=…`.
   - If you set a web password on the device (Tasmota console command
     `WebPassword <password>`, username defaults to `admin`), enter that
     password in the plugin settings' **Advanced → Web password** field. The
     plugin sends the documented `user=…&password=…` query pair over your LAN.
   - Check the device is reachable from the hub: `http://<device-ip>/cm?cmnd=Status%200`
     should return JSON starting with `{"Status":{…`.
3. **Leave the device list empty** (the default) — the plugin scans your LAN for
   Tasmota devices on start and every 15 minutes. Or open **Configure → Devices →
   Add Tasmota device**, tap **Scan** next to *IP address* to pick a device from
   the list, and optionally give it a name.
4. **Save.** The hub runs the connection test and reports e.g.
   `Connected — 2 Tasmota device(s) found.` The devices appear in the dashboard
   within a poll interval (10 s by default).

Devices are identified by their MAC address (falling back to the Tasmota topic
or the IP), so a new DHCP lease does not create a duplicate device in the app.
Discovered devices are cached in `DOIMUS_DATA/doimus-tasmota-devices.json`
(mode 0600) so a restart does not have to re-scan.

### What the LAN scan does

The plugin sweeps the private IPv4 /24s of the hub's own network interfaces
(skipping loopback, docker and bridge interfaces), asking each address for
`Status 0`. Probes are limited to 32 in flight with a 1.5 s timeout and a 12–16 s
budget, so a Tasmota ESP8266/ESP32 is never flooded and the scan can never block
the plugin's start or the app's **Scan** button. Set *Re-scan interval* to `0` to
turn automatic discovery off and use only the addresses you entered (in that
case nothing on the LAN is probed).

## Config

No field is required — an empty configuration still finds Tasmota devices on the
LAN.

| Field | Type | Default | Description |
|---|---|---|---|
| `hosts` | array of `{ name, ip }` | `[]` | Optional manual rows. `ip` accepts `192.168.1.50`, a hostname, or `http://…`; `name` overrides the device's own FriendlyName. Leave empty to rely on auto-discovery. `ip` carries a **Scan** button in the app. |
| `poll_seconds` | integer, 2–300 | `10` | How often each device is read. One poll is a single HTTP request (`Status 0`) per device. Advanced. |
| `discover_minutes` | integer, 0–1440 | `15` | How often to look for new devices on the network. `0` disables auto-discovery (including the scan at start). Advanced. |
| `username` | string | `admin` | Web username, only needed together with a web password. Advanced. |
| `password` | string (secret) | — | The device's Tasmota web password (`WebPassword` command), if you set one. Stored on your hub, redacted from API responses, sent to the device over your LAN only. Advanced. |

`test_action` is `testConfig` (runs after every save); the schema's `discover`
action is `discover`.

## Devices

One Tasmota device can produce several Doimus devices. Ids are
`tasmota-<mac>-<suffix>` (MAC without separators, lower case).

| Tasmota source | Doimus device | Type | Capabilities |
|---|---|---|---|
| Relay channel `Power` / `Power1..N` | `tasmota-<mac>-ch<N>` | `switch` | `on`, `online` |
| Light (`Dimmer` reported) | `tasmota-<mac>-ch1` | `light` | `on`, `brightness`, `online` |
| `StatusSNS` temperature / humidity | `tasmota-<mac>-sensor` | `sensor` | `temperature`, `humidity` (only those reported), `online` |
| `StatusSNS` `ENERGY` block | `tasmota-<mac>-meter` | `meter` | `energy`, `power`, `voltage`, `current`, `online` |

Command mapping:

| Doimus command | Tasmota command |
|---|---|
| switch / light `on` | `Power<N> ON` or `Power<N> OFF` |
| light `brightness` | `Dimmer <0..100>` (and `Power1 ON` first when the light is off — the Dimmer command alone does not switch a Tasmota light on) |
| state refresh | `Status 0` (one request per poll); `Status 5` once, only for a device whose MAC is missing from the basic status |

Notes:

- A device that reports more than one relay gets one switch per channel, named
  `<name> 1`, `<name> 2`, …; a single-relay device keeps the plain name. Channel
  ids always carry the index, so adding a second relay later does not rename the
  first one.
- Sensors are published in °C; a device configured for Fahrenheit (`SetOption8`)
  is converted. Only the readings a device actually reports become capabilities.
- The energy register is Tasmota's cumulative `ENERGY.Total` in kWh. It is
  published only when it moves by at least 0.001 kWh, and it is never reset.
- An unreachable device is marked `online: false` once and retried with a
  doubling back-off (up to 60 s) until it answers again.
- A device no longer reporting a channel/sensor is dropped from the plugin's
  maps.

## Tests

```bash
npm test
```

`node --test` against a fake hub API and an injected fake transport — no network
and no hardware. The suite covers status parsing (relays, multi-channel,
dimmers, sensors, energy), device mapping and stable ids, registration and
pruning, the `Power`/`Dimmer` command mapping, offline handling and back-off,
LAN discovery, the `testConfig`/`discover` actions, the on-disk cache and the
`setConfig`/`stop` teardown.

## Protocol notes

Everything the plugin sends and parses is the Tasmota HTTP command interface as
documented at <https://tasmota.github.io/docs/Commands/> and
<https://tasmota.github.io/docs/JSON-Status-Responses/>:

- `Status 0` returns the whole status document (`Status`, `StatusNET`,
  `StatusSNS`, `StatusSTS`, …), which is why one request per poll is enough.
- Relay state arrives as `Power` / `Power1..N` (numeric, in `Status`) and
  `POWER` / `POWER1..N` (`ON`/`OFF`, in the `Status 11` state message);
  `StatusSTS` wins when both are present.
- `Dimmer` (0–100) is read from `StatusSTS` or `Status`; its presence marks the
  first channel as a light.
- Sensors live in `StatusSNS` under a driver name (`AM2301`, `BME280`, `SHT3X`,
  …) or directly on `StatusSNS` (Sonoff SC); `TempUnit` is honoured.
- `ENERGY` (`Total`, `Today`, `Yesterday`, `Power`, `Voltage`, `Current`,
  `Factor`) is the power monitor; multi-phase builds exposing `ENERGY1` are read
  the same way.
- Web auth is the documented `?user=<username>&password=<password>&cmnd=…`
  query pair (username defaults to `admin`). HTTP Basic auth is not relied on.
- Parsing is tolerant: unknown keys are ignored, and a reply that is not a
  Tasmota status document is treated as "not a Tasmota device".

## Credits

- [NorthernMan54/homebridge-tasmota](https://github.com/NorthernMan54/homebridge-tasmota) — Apache-2.0. Upstream Homebridge integration, used as a reference for feature scope and protocol background. No code is included.
- [grzegorz914/homebridge-tasmota-control](https://github.com/grzegorz914/homebridge-tasmota-control) — MIT, Copyright (c) 2022 Grzegorz Kaczor. Upstream Homebridge integration, used as a reference for feature scope and protocol background. No code is included.

This plugin is an independent, clean-room implementation written against the
Tasmota HTTP API documentation and the Doimus native plugin API; see
[NOTICE](./NOTICE) for the full attribution and both upstream licence texts.

## License

Apache-2.0 — see [LICENSE.md](./LICENSE.md). Copyright 2024-2026 Matteo Crippa.
