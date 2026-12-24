"use strict";

// TasmotaParser — pure parsing of Tasmota's HTTP `Status` JSON and the mapping
// from a parsed status to Doimus device descriptors.
//
// No I/O happens here, so every rule below is covered by test/parser.test.js.
//
// Shapes follow the commands documented at
// https://tasmota.github.io/docs/Commands/#management (`Status 0` returns the
// 1..11 sub-responses) and the examples in
// https://tasmota.github.io/docs/JSON-Status-Responses/.
// Every field is read defensively: a firmware build that omits one must not
// break the rest of the parse.

// `Status` keys that identify a Tasmota response. `Status` itself is the
// basic response block; anything else answering `Status 0` is not a Tasmota
// device (a switch, printer or router will not carry these).
const IDENTITY_KEYS = [
  "Module",
  "DeviceName",
  "FriendlyName",
  "Topic",
  "Power",
  "Power1",
  "PowerLock",
  "PowerOnState",
  "LedState",
  "Hostname",
  "IPAddress",
  "WebServer",
  "Wifi",
];

// Keys inside StatusSNS that are metadata rather than a sensor reading.
const SNS_METADATA_KEYS = new Set(["Time", "TempUnit", "TempUnitDecimals", "TimeZone", "Period"]);

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  if (value === undefined || value === null) return null;
  const out = String(value).trim();
  return out || null;
}

// Number from either a JSON number or a numeric string; null when unusable
// (Tasmota reports `"Power": "OFF"` and arrays for some sensors).
function num(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

// MAC without separators, lower case — the stable half of a device id.
// Returns null for anything that is not twelve hex digits.
function normalizeMac(raw) {
  const hex = String(raw === undefined || raw === null ? "" : raw).replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  return hex.length === 12 ? hex : null;
}

function slug(value) {
  return String(value === undefined || value === null ? "" : value)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function parseOn(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value === undefined || value === null ? "" : value).trim().toUpperCase();
  if (s === "ON" || s === "1" || s === "TRUE") return true;
  if (s === "OFF" || s === "0" || s === "FALSE") return false;
  return null;
}

// A Tasmota status response always carries a `Status` object with at least one
// of the identity keys. Anything else (another vendor's JSON, a login page, a
// `{"Command":"Unknown"}` error) is rejected.
function isTasmotaStatus(json) {
  if (!isObject(json)) return false;
  const status = json.Status;
  if (!isObject(status)) return false;
  return IDENTITY_KEYS.some((key) => Object.prototype.hasOwnProperty.call(status, key));
}

// Is this JSON the reply to `Status 5` (StatusNET)?
function isTasmotaNet(json) {
  return isObject(json) && isObject(json.StatusNET);
}

// RELAYS
// `Status` reports `Power` / `Power1..N` numerically (or "ON"/"OFF" on some
// builds), `StatusSTS` (the TelePeriod state message, `Status 11`) reports
// `POWER` / `POWER1..N` as "ON"/"OFF". StatusSTS is the state message, so it
// wins when both are present. SetOption26 makes Tasmota print indexes even for
// a single relay — both spellings land on the same channel map.
function collectRelays(status, sts) {
  const channels = new Map();
  for (const source of [status, sts]) {
    if (!isObject(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      const match = /^POWER(\d*)$/i.exec(key);
      if (!match) continue;
      const channel = match[1] ? Number(match[1]) : 1;
      if (!Number.isInteger(channel) || channel < 1) continue;
      const on = parseOn(value);
      if (on === null) continue;
      channels.set(channel, on);
    }
  }
  return [...channels.entries()].sort((a, b) => a[0] - b[0]).map(([channel, on]) => ({ channel, on }));
}

// DIMMER
// Light builds report a 0..100 `Dimmer` in the state message (`Status 11`);
// some builds put it in the basic `Status` block instead. Its mere presence
// means "this device is a light" — a plain relay build has no Dimmer key.
function collectDimmer(status, sts) {
  for (const source of [sts, status]) {
    if (!isObject(source)) continue;
    if (source.Dimmer === undefined) continue;
    const value = num(source.Dimmer);
    if (value !== null) return clamp(Math.round(value), 0, 100);
  }
  return null;
}

function friendlyNames(status) {
  if (!isObject(status)) return [];
  const raw = status.FriendlyName;
  if (Array.isArray(raw)) {
    return raw.map((item) => text(item)).filter(Boolean);
  }
  const single = text(raw);
  if (single) return [single];
  // Newer builds also carry DeviceName.
  const deviceName = text(status.DeviceName);
  return deviceName ? [deviceName] : [];
}

// ENVIRONMENTAL SENSORS
// StatusSNS holds one object per sensor driver (`AM2301`, `BME280`, `SHT3X`,
// `BS18B20`, …). A few modules (Sonoff SC) put Temperature/Humidity directly on
// StatusSNS. The first reading of each kind wins.
function collectSensor(sns) {
  if (!isObject(sns)) return null;
  let temperature = num(sns.Temperature);
  let humidity = num(sns.Humidity);
  for (const [key, value] of Object.entries(sns)) {
    if (SNS_METADATA_KEYS.has(key)) continue;
    if (!isObject(value)) continue;
    if (temperature === null) {
      const reading = num(value.Temperature);
      if (reading !== null) temperature = reading;
    }
    if (humidity === null) {
      const reading = num(value.Humidity);
      if (reading !== null) humidity = reading;
    }
  }
  if (temperature === null && humidity === null) return null;
  const out = {};
  if (temperature !== null) out.temperature = temperature;
  if (humidity !== null) out.humidity = humidity;
  return out;
}

// ENERGY
// `ENERGY` (or `ENERGY1..N` on multi-phase builds) carries Power (W), Voltage
// (V), Current (A), Factor, Today/Yesterday/Total (kWh). `Total` is the
// cumulative register the hub accumulates on.
const ENERGY_KEYS = {
  Total: "total",
  Power: "power",
  Voltage: "voltage",
  Current: "current",
  Factor: "factor",
  Today: "today",
  Yesterday: "yesterday",
};

function collectEnergy(sns) {
  if (!isObject(sns)) return null;
  let source = null;
  if (isObject(sns.ENERGY)) source = sns.ENERGY;
  if (!source) {
    for (const [key, value] of Object.entries(sns)) {
      if (/^ENERGY\d*$/i.test(key) && isObject(value)) {
        source = value;
        break;
      }
    }
  }
  if (!source) return null;
  const out = {};
  for (const [sourceKey, targetKey] of Object.entries(ENERGY_KEYS)) {
    if (source[sourceKey] === undefined) continue;
    const value = num(source[sourceKey]);
    if (value !== null) out[targetKey] = value;
  }
  return Object.keys(out).length ? out : null;
}

// °C is what the hub expects; Tasmota reports °F when SetOption8 was changed.
function convertFahrenheitToCelsius(value) {
  return round(((value - 32) * 5) / 9, 2);
}

function parseStatus(json) {
  if (!isTasmotaStatus(json)) return null;
  const status = json.Status;
  const sts = isObject(json.StatusSTS) ? json.StatusSTS : null;
  const sns = isObject(json.StatusSNS) ? json.StatusSNS : null;
  const net = isObject(json.StatusNET) ? json.StatusNET : null;
  const names = friendlyNames(status);

  const sensor = collectSensor(sns);
  const tempUnit = sns ? text(sns.TempUnit) : null;
  if (sensor && sensor.temperature !== undefined && tempUnit && tempUnit.toUpperCase() === "F") {
    sensor.temperature = convertFahrenheitToCelsius(sensor.temperature);
  }

  return {
    module: num(status.Module),
    topic: text(status.Topic),
    name: names[0] || text(status.Hostname) || text(net && net.Hostname) || null,
    friendlyNames: names,
    hostname: text(status.Hostname) || text(net && net.Hostname) || null,
    ip: text(status.IPAddress) || text(net && net.IPAddress) || null,
    mac: normalizeMac(net && net.Mac) || normalizeMac(status.Mac),
    relays: collectRelays(status, sts),
    dimmer: collectDimmer(status, sts),
    sensor,
    tempUnit,
    energy: collectEnergy(sns),
    uptime: text(sts && sts.Uptime),
  };
}

// `Status 5` (StatusNET) reply → MAC, for devices whose basic response lacked
// one. Returns null when the response is not a StatusNET message.
function parseNetworkMac(json) {
  if (!isTasmotaNet(json)) return null;
  return normalizeMac(json.StatusNET.Mac);
}

// Command replies. Tasmota answers `Power1 ON` with its RESULT payload —
// `{"POWER1":"ON"}`, or `{"POWER":"ON"}` for relay 1 when indexes are off —
// and `Dimmer 42` with `{"Dimmer":42}`.
function powerFromResponse(json, channel) {
  if (!isObject(json)) return null;
  const indexed = `POWER${channel}`;
  for (const key of Object.keys(json)) {
    const upper = key.toUpperCase();
    if (upper !== indexed && !(channel === 1 && upper === "POWER")) continue;
    const on = parseOn(json[key]);
    if (on !== null) return on;
  }
  return null;
}

function dimmerFromResponse(json) {
  if (!isObject(json)) return null;
  const value = num(json.Dimmer);
  if (value === null) return null;
  return clamp(Math.round(value), 0, 100);
}

// Doimus device ids: per channel always, so adding a second relay later does
// not rename the first one.
function deviceId(hostKey, suffix) {
  return `tasmota-${hostKey}-${suffix}`;
}

function buildDeviceSpecs({ hostKey, parsed, name }) {
  const specs = [];
  if (!parsed) return specs;
  const baseName = text(name) || text(parsed.name) || text(parsed.topic) || hostKey;

  // Relays / light. A device that reports Dimmer is a light: channel 1 becomes
  // a light with brightness, any further relay channels stay switches.
  const channels = parsed.relays.map((relay) => relay.channel);
  if (parsed.dimmer !== null && !channels.includes(1)) channels.unshift(1);
  if (parsed.dimmer !== null) channels.sort((a, b) => a - b);
  const isLightChannel = parsed.dimmer !== null;
  const many = channels.length > 1;

  for (const channel of channels) {
    const relay = parsed.relays.find((entry) => entry.channel === channel);
    const on = relay ? relay.on : false;
    const label = many ? `${baseName} ${channel}` : baseName;
    if (channel === 1 && isLightChannel) {
      specs.push({
        id: deviceId(hostKey, `ch${channel}`),
        name: label,
        type: "light",
        capabilities: ["on", "brightness", "online"],
        state: { on, brightness: parsed.dimmer, online: true },
        metadata: { icon: "light", source: "tasmota", host_key: hostKey, channel },
        kind: "light",
        channel,
      });
    } else {
      specs.push({
        id: deviceId(hostKey, `ch${channel}`),
        name: label,
        type: "switch",
        capabilities: ["on", "online"],
        state: { on, online: true },
        metadata: { icon: "switch", source: "tasmota", host_key: hostKey, channel },
        kind: "switch",
        channel,
      });
    }
  }

  // Environmental sensor — only the keys the device actually reported.
  if (parsed.sensor) {
    const sensorCaps = ["temperature", "humidity"].filter((key) => parsed.sensor[key] !== undefined);
    if (sensorCaps.length) {
      const state = { online: true };
      for (const key of sensorCaps) state[key] = parsed.sensor[key];
      const activity = {};
      if (sensorCaps.includes("temperature")) activity.temperature = { label: "Temperature", threshold: 0.5 };
      if (sensorCaps.includes("humidity")) activity.humidity = { label: "Humidity", threshold: 2 };
      specs.push({
        id: deviceId(hostKey, "sensor"),
        name: `${baseName} sensor`,
        type: "sensor",
        capabilities: [...sensorCaps, "online"],
        state,
        metadata: { icon: "temperature", source: "tasmota", host_key: hostKey, activity },
        kind: "sensor",
      });
    }
  }

  // Energy meter — cumulative kWh, published as a `meter` so the hub derives
  // daily/monthly totals from the register deltas.
  if (parsed.energy) {
    const energy = parsed.energy;
    const state = { online: true };
    const caps = [];
    if (energy.total !== undefined) {
      state.energy = round(energy.total, 3);
      caps.push("energy");
    }
    if (energy.power !== undefined) {
      state.power = round(energy.power, 1);
      caps.push("power");
    }
    if (energy.voltage !== undefined) {
      state.voltage = round(energy.voltage, 1);
      caps.push("voltage");
    }
    if (energy.current !== undefined) {
      state.current = round(energy.current, 3);
      caps.push("current");
    }
    if (caps.length) {
      caps.push("online");
      const activity = {};
      if (energy.power !== undefined) activity.power = { label: "Power", threshold: 5 };
      specs.push({
        id: deviceId(hostKey, "meter"),
        name: `${baseName} energy`,
        type: "meter",
        capabilities: caps,
        state,
        metadata: { icon: "energy", source: "tasmota", host_key: hostKey, activity },
        kind: "meter",
      });
    }
  }

  return specs;
}

module.exports = {
  isTasmotaStatus,
  isTasmotaNet,
  normalizeMac,
  slug,
  parseStatus,
  parseNetworkMac,
  powerFromResponse,
  dimmerFromResponse,
  buildDeviceSpecs,
  deviceId,
  __parse: { collectRelays, collectDimmer, collectSensor, collectEnergy, friendlyNames, parseOn },
};
