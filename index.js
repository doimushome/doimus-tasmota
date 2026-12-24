"use strict";

// doimus-tasmota — Tasmota-flashed devices (Sonoff, Shelly-flashed, plugs,
// dimmers, sensors) found and controlled locally over their HTTP command API.
//
// Design notes (see README.md for the user-facing version):
//
// - Auto-discovery is the primary path: an empty config still finds devices on
//   the LAN with a bounded unicast sweep. Manual `hosts` rows and the on-disk
//   cache are merged on top of it.
// - One HTTP request per device per poll (`Status 0` returns the whole status
//   document), so an ESP8266/ESP32 is never hammered or left connecting.
// - Device ids are keyed on the MAC address when the device reports one, so a
//   DHCP address change does not orphan the device in the app.
// - Everything lives behind one `state` object with a `stopped` flag: the poll
//   loop, the discovery sweep and every command handler check it, so stop() and
//   setConfig() can never resurrect a timer or touch a torn-down api.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const parser = require("./TasmotaParser");
const discovery = require("./TasmotaDiscovery");
const { createTransport: defaultTransport, REQUEST_TIMEOUT_MS } = require("./TasmotaClient");

const LABEL = "Tasmota";
const CACHE_FILE = "doimus-tasmota-devices.json";

const POLL_DEFAULT_SECONDS = 10;
const POLL_MIN_SECONDS = 2;
const POLL_MAX_SECONDS = 300;
const DISCOVER_DEFAULT_MINUTES = 15;
const DISCOVER_MAX_MINUTES = 1440;

const PROBE_TIMEOUT_MS = 1500;
// A hub action has ~20 s before it times out; the sweep is budgeted inside it.
const ACTION_BUDGET_MS = 16000;
// The background sweep is not bound by the action timeout, but still bounded.
const DISCOVERY_BUDGET_MS = 12000;
const DISCOVERY_START_DELAY_MS = 1500;
const POLL_CONCURRENCY = 8;
const MAX_BACKOFF_MS = 60000;
// Re-sending an unchanged counter spams the hub's energy accumulator, so a
// meter reading must move by at least this much before it is published.
const ENERGY_TOLERANCE = 0.001;
const VALUE_TOLERANCE = 0.01;

let active = null;
let savedApi = null;
let transportFactory = defaultTransport;
let subnetProvider = () => discovery.detectSubnets();

// ── Test seams ───────────────────────────────────────────────────────────────
// Never called by the hub. They let the suite run with no hardware and no
// network: a fake transport answers `Status 0` / commands from fixtures, and a
// fake subnet provider keeps the sweep off the machine's real interfaces.

function __setTransport(factory) {
  transportFactory = typeof factory === "function" ? factory : defaultTransport;
}

function __setSubnetProvider(fn) {
  subnetProvider = typeof fn === "function" ? fn : () => discovery.detectSubnets();
}

// ── Small helpers ────────────────────────────────────────────────────────────

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function warnApi(state, code, message) {
  if (state && state.api && typeof state.api.reportWarning === "function") {
    state.api.reportWarning(code, message);
  }
}

function text(value) {
  if (value === undefined || value === null) return null;
  const out = String(value).trim();
  return out || null;
}

function numOr(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

// A host may be typed as "192.168.1.50", "http://192.168.1.50/" or a hostname.
function normalizeHost(raw) {
  let value = String(raw === undefined || raw === null ? "" : raw).trim();
  if (!value) return "";
  value = value.replace(/^https?:\/\//i, "");
  value = value.replace(/[/?#].*$/, "");
  value = value.replace(/\s+/g, "");
  return value;
}

async function mapLimit(items, limit, worker) {
  const queue = [...items];
  const runners = [];
  for (let i = 0; i < Math.min(limit, queue.length); i++) {
    runners.push(
      (async () => {
        while (queue.length) {
          const item = queue.shift();
          await worker(item);
        }
      })(),
    );
  }
  await Promise.all(runners);
}

// ── Config ───────────────────────────────────────────────────────────────────

function normalizeHostEntry(entry) {
  if (typeof entry === "string") {
    const ip = normalizeHost(entry);
    return ip ? { ip, name: null } : null;
  }
  if (!isObject(entry)) return null;
  const ip = normalizeHost(entry.ip !== undefined ? entry.ip : entry.ipAddress !== undefined ? entry.ipAddress : entry.address);
  if (!ip) return null;
  const name = text(entry.name);
  return { ip, name };
}

function readConfig(raw) {
  const cfg = isObject(raw) ? raw : {};
  const byIp = new Map();
  for (const entry of Array.isArray(cfg.hosts) ? cfg.hosts : []) {
    const normalized = normalizeHostEntry(entry);
    if (!normalized) continue;
    const previous = byIp.get(normalized.ip);
    byIp.set(normalized.ip, {
      ip: normalized.ip,
      name: normalized.name || (previous && previous.name) || null,
    });
  }
  const pollSeconds = clamp(numOr(cfg.poll_seconds, POLL_DEFAULT_SECONDS), POLL_MIN_SECONDS, POLL_MAX_SECONDS);
  const discoverMinutes = clamp(numOr(cfg.discover_minutes, DISCOVER_DEFAULT_MINUTES), 0, DISCOVER_MAX_MINUTES);
  return {
    hosts: [...byIp.values()],
    pollMs: Math.round(pollSeconds * 1000),
    discoverMs: Math.round(discoverMinutes * 60000),
    username: text(cfg.username) || "admin",
    password: typeof cfg.password === "string" ? cfg.password : "",
  };
}

// ── Device cache ─────────────────────────────────────────────────────────────
// Discovered devices are remembered on disk so a restart (or an offline device
// at start) does not have to wait for a LAN sweep. Best effort: a lost or
// corrupt cache must never fail the plugin.

function dataDir() {
  return process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
}

function cachePath() {
  return path.join(dataDir(), CACHE_FILE);
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), "utf8"));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw && raw.devices) ? raw.devices : [];
    return list.filter((entry) => isObject(entry) && text(entry.ip));
  } catch (_) {
    return [];
  }
}

function writeCache(state) {
  if (!state || state.stopped) return;
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = cachePath();
    const tmp = `${file}.tmp`;
    const payload = {
      updated_at: new Date().toISOString(),
      // Only devices that answered at least once (or that came from the cache
      // and may be offline right now) are remembered: a manual row that has
      // never answered is the config's business, not the cache's.
      devices: [...state.hosts.values()]
        .filter((host) => host.seen || host.fromCache)
        .map((host) => ({
          ip: host.ip,
          mac: host.mac || null,
          topic: host.topic || null,
          name: host.name || null,
        })),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    state.log("debug", `Could not persist the device cache: ${err.message}`);
  }
}

// ── Hosts and device state ───────────────────────────────────────────────────

function addHost(state, { ip, mac = null, topic = null, name = null, source = "discovered" }) {
  if (!ip) return null;
  const existing = state.hosts.get(ip);
  if (existing) {
    if (name) existing.name = name;
    if (source === "config") existing.manual = true;
    if (mac && !existing.mac) existing.mac = mac;
    if (topic && !existing.topic) existing.topic = topic;
    return existing;
  }
  const host = {
    ip,
    mac: mac || null,
    topic: topic || null,
    name: name || null,
    manual: source === "config",
    fromCache: source === "cache",
    seen: source === "discovered",
    key: mac || null,
    online: null,
    failures: 0,
    backoff: state.config.pollMs,
    nextPollAt: 0,
    ids: new Set(),
    macTried: false,
  };
  state.hosts.set(ip, host);
  return host;
}

function seedHosts(state) {
  for (const cached of readCache()) {
    const ip = normalizeHost(cached.ip);
    if (!ip) continue;
    addHost(state, {
      ip,
      mac: parser.normalizeMac(cached.mac),
      topic: text(cached.topic),
      name: text(cached.name),
      source: "cache",
    });
  }
  // Manual rows win over a cached name for the same address.
  for (const entry of state.config.hosts) {
    addHost(state, { ip: entry.ip, name: entry.name, source: "config" });
  }
  state.log("debug", `Seeded ${state.hosts.size} host(s) from cache and config`);
}

function resolveHostKey(host, parsed) {
  // A MAC-based key survives a DHCP lease change; the topic/IP fallback is only
  // for a device that never reports a MAC. Once a host has registered devices
  // its key is frozen, so ids never change under the app.
  if (!host.key || host.ids.size === 0) {
    const mac = parsed.mac || host.mac || null;
    const fallback =
      parser.slug(parsed.topic || parsed.name || host.name || host.ip) || String(host.ip).replace(/\./g, "-");
    host.key = mac || fallback;
  }
  return host.key;
}

function shouldEmit(key, next, previous) {
  if (previous === undefined || previous === null) return next !== undefined && next !== null;
  if (typeof next === "number" && typeof previous === "number") {
    const tolerance = key === "energy" ? ENERGY_TOLERANCE : VALUE_TOLERANCE;
    return Math.abs(next - previous) >= tolerance;
  }
  if (typeof next === "boolean" && typeof previous === "boolean") return next !== previous;
  return next !== previous;
}

function applyStateUpdate(state, entry, patch) {
  if (!isObject(patch) || !Object.keys(patch).length) return;
  state.api.updateDeviceState(entry.id, patch);
  Object.assign(entry.lastState, patch);
}

// Map one parsed status onto devices: upsert what the device reports, push only
// the values that changed, and drop the map + meta entries of anything the
// device stopped reporting.
function applyStatus(state, host, parsed) {
  const specs = parser.buildDeviceSpecs({ hostKey: host.key, parsed, name: host.name });
  const seen = new Set();

  for (const spec of specs) {
    seen.add(spec.id);
    const existing = state.devices.get(spec.id);
    const capsKey = spec.capabilities.join(",");
    if (!existing || existing.hostKey !== host.key || existing.hostIp !== host.ip || existing.capsKey !== capsKey) {
      state.api.registerDevice({
        id: spec.id,
        name: spec.name,
        type: spec.type,
        capabilities: spec.capabilities,
        state: spec.state,
        metadata: spec.metadata,
      });
      state.devices.set(spec.id, {
        id: spec.id,
        kind: spec.kind,
        channel: spec.channel,
        hostKey: host.key,
        hostIp: host.ip,
        capsKey,
        lastState: { ...spec.state },
      });
      if (existing) state.log("debug", `Updated ${spec.type} "${spec.name}" (${host.ip})`);
      else state.log("info", `Registered ${spec.type} "${spec.name}" (${host.ip})`);
    } else {
      const patch = {};
      for (const [key, value] of Object.entries(spec.state)) {
        if (shouldEmit(key, value, existing.lastState[key])) patch[key] = value;
      }
      applyStateUpdate(state, existing, patch);
    }
    host.ids.add(spec.id);
  }

  // Prune together: the device map and every companion field live on one entry,
  // so dropping the entry drops them all.
  for (const [id, entry] of state.devices) {
    if (entry.hostKey !== host.key || seen.has(id)) continue;
    state.devices.delete(id);
    host.ids.delete(id);
    state.log("debug", `Device ${id} is no longer reported by ${host.ip}; dropping it`);
  }
}

function markHostOffline(state, host) {
  for (const [id, entry] of state.devices) {
    if (entry.hostKey !== host.key) continue;
    if (entry.lastState.online === false) continue;
    entry.lastState.online = false;
    state.api.updateDeviceState(id, { online: false });
  }
}

// ── Polling ──────────────────────────────────────────────────────────────────

async function pollHost(state, host) {
  if (!state || state.stopped) return;
  const now = Date.now();
  try {
    const json = await state.transport.fetchStatus(host.ip, REQUEST_TIMEOUT_MS);
    if (state.stopped) return;
    const parsed = parser.parseStatus(json);
    if (!parsed) throw new Error("the reply is not a Tasmota status response");

    // Some builds omit the MAC from the basic status; ask once for it (Status 5,
    // StatusNET) before anything is registered, so the ids are MAC-based.
    if (!parsed.mac && !host.mac && !host.macTried) {
      host.macTried = true;
      try {
        const net = await state.transport.command(host.ip, "Status 5", REQUEST_TIMEOUT_MS);
        if (state.stopped) return;
        const mac = parser.parseNetworkMac(net);
        if (mac) host.mac = mac;
      } catch (err) {
        state.log("debug", `${host.ip}: Status 5 failed (${err.message})`);
      }
    }
    if (parsed.mac) host.mac = parsed.mac;
    if (parsed.topic) host.topic = parsed.topic;

    host.online = true;
    host.seen = true;
    host.failures = 0;
    host.backoff = state.config.pollMs;
    host.nextPollAt = now + state.config.pollMs;
    state.warnedAuth = false;

    resolveHostKey(host, parsed);
    applyStatus(state, host, parsed);
  } catch (err) {
    if (state.stopped) return;
    host.failures += 1;
    host.backoff = Math.min(Math.max(host.backoff, state.config.pollMs) * 2, MAX_BACKOFF_MS);
    host.nextPollAt = now + host.backoff;
    if (/HTTP 401|web password/i.test(String(err.message || err)) && !state.warnedAuth) {
      state.warnedAuth = true;
      warnApi(
        state,
        "tasmota_auth_failed",
        `A Tasmota device at ${host.ip} asked for a web password (HTTP 401). Enter the device's web password in the plugin settings.`,
      );
    }
    if (host.online !== false) {
      host.online = false;
      state.log("warn", `${host.ip} unreachable: ${err.message}`);
    } else {
      state.log("debug", `${host.ip} still unreachable: ${err.message}`);
    }
    markHostOffline(state, host);
  }
}

function clearPollTimer(state) {
  if (state.pollTimer) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function schedulePoll(state, delayMs) {
  if (!state || state.stopped) return;
  clearPollTimer(state);
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    pollCycle(state).catch((err) => {
      if (state && !state.stopped) state.log("error", `Poll cycle failed: ${err.message}`);
    });
  }, Math.max(0, delayMs));
  state.pollTimer.unref();
}

async function pollCycle(state) {
  if (!state || state.stopped || state.polling) return;
  clearPollTimer(state);
  state.polling = true;
  try {
    const now = Date.now();
    const due = [...state.hosts.values()].filter((host) => (host.nextPollAt || 0) <= now);
    await mapLimit(due, POLL_CONCURRENCY, (host) => pollHost(state, host));
    noteFleetReachability(state);
  } finally {
    state.polling = false;
    if (!state.stopped) schedulePoll(state, state.config.pollMs);
  }
}

// Warn once when every known host has been tried and none answered, and reset
// the latch as soon as one comes back.
function noteFleetReachability(state) {
  const hosts = [...state.hosts.values()];
  if (hosts.length && hosts.every((host) => host.online === false)) {
    state.offlineCycles = (state.offlineCycles || 0) + 1;
    if (state.offlineCycles >= 2 && !state.warnedOffline) {
      state.warnedOffline = true;
      warnApi(
        state,
        "tasmota_devices_unreachable",
        "None of the known Tasmota devices answered. Check that they are powered on and reachable at their addresses.",
      );
    }
  } else {
    state.offlineCycles = 0;
    state.warnedOffline = false;
  }
}

// Poll every known host now, ignoring the backoff schedule.
function pollNow(state) {
  if (!state || state.stopped) return Promise.resolve();
  // Clear the armed timer so this pass owns the next tick instead of racing it.
  clearPollTimer(state);
  return pollCycle(state).catch((err) => {
    if (state && !state.stopped) state.log("error", `Poll cycle failed: ${err.message}`);
  });
}

// ── Discovery ────────────────────────────────────────────────────────────────

async function probeHost(transport, ip, timeoutMs) {
  try {
    const json = await transport.fetchStatus(ip, timeoutMs);
    const parsed = parser.parseStatus(json);
    if (!parsed) return null;
    return {
      ip,
      name: parsed.name,
      mac: parsed.mac,
      topic: parsed.topic,
    };
  } catch (_) {
    return null;
  }
}

function scanLan(transport, state, budgetMs, skipKnown) {
  const prefixes = subnetProvider();
  return discovery.sweep({
    prefixes,
    timeoutMs: PROBE_TIMEOUT_MS,
    concurrency: discovery.PROBE_CONCURRENCY,
    budgetMs,
    skipIps: skipKnown && state ? [...state.hosts.keys()] : [],
    isStopped: () => Boolean(state && state.stopped),
    probe: (ip, timeoutMs) => probeHost(transport, ip, timeoutMs),
  });
}

// Fold one probe result into the host map. Returns true when the host set (or a
// host's address) changed and therefore needs a poll and a cache write.
function adoptCandidate(state, candidate) {
  const ip = normalizeHost(candidate.ip);
  if (!ip) return false;
  const mac = parser.normalizeMac(candidate.mac);
  const existing = state.hosts.get(ip);
  if (existing) {
    let changed = false;
    if (mac && existing.mac !== mac) {
      existing.mac = mac;
      changed = true;
    }
    if (candidate.topic && existing.topic !== candidate.topic) {
      existing.topic = candidate.topic;
      changed = true;
    }
    if (candidate.name && !existing.name) {
      existing.name = candidate.name;
      changed = true;
    }
    if (existing.online !== true) {
      existing.nextPollAt = 0;
      changed = true;
    }
    return changed;
  }

  // Same device, new address (a DHCP lease change): re-point the host rather
  // than registering a second copy. Its ids are MAC-keyed, so they survive.
  if (mac) {
    for (const host of state.hosts.values()) {
      if (host.mac !== mac || host.ip === ip) continue;
      state.hosts.delete(host.ip);
      const previousIp = host.ip;
      host.ip = ip;
      host.online = null;
      host.failures = 0;
      host.nextPollAt = 0;
      host.backoff = state.config.pollMs;
      state.hosts.set(ip, host);
      state.log("info", `Tasmota device moved from ${previousIp} to ${ip}`);
      return true;
    }
  }

  addHost(state, { ip, mac, topic: candidate.topic || null, name: candidate.name || null, source: "discovered" });
  state.log("info", `Found Tasmota device at ${ip}${candidate.name ? ` (${candidate.name})` : ""}`);
  return true;
}

async function runDiscovery(state, budgetMs) {
  if (!state || state.stopped || state.discovering) return [];
  state.discovering = true;
  try {
    const found = await scanLan(state.transport, state, budgetMs, true);
    if (state.stopped) return [];
    if (!found.length && state.hosts.size === 0 && !state.warnedEmpty) {
      state.warnedEmpty = true;
      warnApi(
        state,
        "tasmota_no_devices",
        "No Tasmota devices answered on this network. Check that they are powered on and reachable over HTTP, or add an address under Devices.",
      );
    }
    if (found.length) state.warnedEmpty = false;
    let changed = false;
    for (const candidate of found) {
      if (adoptCandidate(state, candidate)) changed = true;
    }
    if (found.length) state.log("info", `Discovery found ${found.length} Tasmota device(s)`);
    if (changed) {
      writeCache(state);
      if (!state.stopped) await pollNow(state);
    }
    return found;
  } catch (err) {
    if (!state.stopped) state.log("warn", `Discovery failed: ${err.message}`);
    return [];
  } finally {
    state.discovering = false;
  }
}

function scheduleDiscovery(state, delayMs) {
  if (!state || state.stopped || state.config.discoverMs <= 0) return;
  if (state.discoverTimer) {
    clearTimeout(state.discoverTimer);
    state.discoverTimer = null;
  }
  state.discoverTimer = setTimeout(() => {
    state.discoverTimer = null;
    runDiscovery(state, DISCOVERY_BUDGET_MS)
      .catch((err) => {
        if (state && !state.stopped) state.log("warn", `Discovery failed: ${err.message}`);
      })
      .finally(() => scheduleDiscovery(state, state.config.discoverMs));
  }, Math.max(0, delayMs));
  state.discoverTimer.unref();
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function handleCommand(state, deviceId, key, value) {
  if (!state || state.stopped) return;
  const entry = state.devices.get(deviceId);
  if (!entry) return;
  const host = state.hosts.get(entry.hostIp);
  if (!host) return;

  try {
    // Relays and lights both switch with Power<N>; only the light adds Dimmer.
    if ((entry.kind === "switch" || entry.kind === "light") && key === "on") {
      const on = Boolean(value);
      const json = await state.transport.command(host.ip, `Power${entry.channel} ${on ? "ON" : "OFF"}`);
      if (state.stopped) return;
      const confirmed = parser.powerFromResponse(json, entry.channel);
      applyStateUpdate(state, entry, { on: confirmed === null ? on : confirmed });
      return;
    }

    if (entry.kind === "light" && key === "brightness") {
      const level = clamp(Math.round(numOr(value, 0)), 0, 100);
      const wasOff = entry.lastState.on === false;
      if (wasOff) {
        // Tasmota's Dimmer command does not switch the light on, so a brightness
        // change on a light the user sees as off turns it on first.
        const jsonOn = await state.transport.command(host.ip, `Power${entry.channel} ON`);
        if (state.stopped) return;
        const confirmedOn = parser.powerFromResponse(jsonOn, entry.channel);
        applyStateUpdate(state, entry, { on: confirmedOn === null ? true : confirmedOn });
      }
      const json = await state.transport.command(host.ip, `Dimmer ${level}`);
      if (state.stopped) return;
      const confirmed = parser.dimmerFromResponse(json);
      applyStateUpdate(state, entry, { brightness: confirmed === null ? level : confirmed });
      return;
    }

    state.log("debug", `Ignoring command ${key} for ${deviceId}`);
  } catch (err) {
    if (state.stopped) return;
    state.log("error", `Command ${key} for ${deviceId} failed: ${err.message}`);
  }
}

// ── Setup actions ────────────────────────────────────────────────────────────
// Wired before any config check: an unconfigured plugin must still answer the
// app's "Test connection" and "Scan" buttons instead of timing out.

async function testConfig(state, rawConfig) {
  const cfg = readConfig(rawConfig);
  const transport = transportFactory(cfg);

  if (cfg.hosts.length) {
    const reachable = [];
    const unreachable = [];
    await mapLimit(cfg.hosts, POLL_CONCURRENCY, async (entry) => {
      const found = await probeHost(transport, entry.ip, REQUEST_TIMEOUT_MS);
      if (found) reachable.push(entry.name || found.name || entry.ip);
      else unreachable.push(entry.ip);
    });
    if (!reachable.length) {
      return {
        ok: false,
        message: `No Tasmota device answered at ${cfg.hosts.map((entry) => entry.ip).join(", ")}.`,
      };
    }
    const extra = unreachable.length ? ` Unreachable: ${unreachable.join(", ")}.` : "";
    return { ok: true, message: `Connected — ${reachable.length} Tasmota device(s) found.${extra}` };
  }

  const found = await scanLan(transport, state, ACTION_BUDGET_MS, false);
  if (!found.length) {
    return {
      ok: false,
      message: "No Tasmota devices found on this network. Check the device is powered on and reachable over HTTP.",
    };
  }
  return { ok: true, message: `Connected — ${found.length} Tasmota device(s) found.` };
}

async function discoverAction(state, rawConfig) {
  const cfg = readConfig(rawConfig);
  const transport = transportFactory(cfg);
  const found = await scanLan(transport, state, ACTION_BUDGET_MS, false);
  return {
    candidates: found.map((candidate) => ({
      name: candidate.name || `Tasmota ${candidate.ip}`,
      ip: candidate.ip,
    })),
  };
}

// Device-scoped Refresh: read the host behind one device now, so a stale card
// can be brought up to date without waiting for the next poll.
async function refreshDevice(state, params) {
  const deviceId = params && params.deviceId ? String(params.deviceId) : "";
  const entry = state && state.devices.get(deviceId);
  if (!entry) return { ok: false, message: "That device is not managed by this plugin." };
  const host = state.hosts.get(entry.hostIp);
  if (!host) return { ok: false, message: "That device's address is no longer known." };
  await pollHost(state, host);
  if (state.stopped) return { ok: false, message: "The plugin restarted while refreshing." };
  return host.online
    ? { ok: true, message: `Refreshed ${entry.hostIp}.` }
    : { ok: false, message: `${entry.hostIp} did not answer.` };
}

async function handleAction(state, action, params) {
  const api = state.api;
  const supplied = isObject(params) ? params.config : undefined;
  const config = supplied || (typeof api.getConfig === "function" && api.getConfig()) || state.config;
  if (action === "testConfig") return testConfig(state, config);
  if (action === "discover") return discoverAction(state, config);
  if (action === "tasmota.refresh") return refreshDevice(state, params);
  throw new Error(`unknown action: ${action}`);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  savedApi = api || null;

  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const state = {
    api,
    config: cfg,
    transport: transportFactory(cfg),
    hosts: new Map(),
    devices: new Map(),
    pollTimer: null,
    discoverTimer: null,
    polling: false,
    discovering: false,
    offlineCycles: 0,
    warnedOffline: false,
    warnedAuth: false,
    warnedEmpty: false,
    stopped: false,
    disposers: [],
    log: null,
  };
  active = state;
  state.log = (level, message) => {
    if (active === state && typeof api.log === "function") api.log(level, `[${LABEL}] ${message}`);
  };

  state.disposers.push(api.onAction((action, params) => handleAction(state, action, params)));
  state.disposers.push(api.onCommand((deviceId, key, value) => handleCommand(state, deviceId, key, value)));

  seedHosts(state);
  if (state.hosts.size === 0) state.log("info", "No Tasmota devices known yet; scanning the network");
  state.log(
    "info",
    `Started — ${state.hosts.size} known device(s), poll every ${Math.round(cfg.pollMs / 1000)}s${cfg.discoverMs ? `, re-scan every ${Math.round(cfg.discoverMs / 60000)} min` : ", auto-discovery off"}`,
  );

  // Never block start(): the first poll and the LAN sweep both run in the
  // background and neither is awaited here.
  schedulePoll(state, 0);
  if (cfg.discoverMs > 0) scheduleDiscovery(state, DISCOVERY_START_DELAY_MS);
}

function setConfig(config) {
  const api = active ? active.api : savedApi;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  const state = active;
  active = null;
  savedApi = null;
  if (state) {
    state.stopped = true;
    clearPollTimer(state);
    if (state.discoverTimer) {
      clearTimeout(state.discoverTimer);
      state.discoverTimer = null;
    }
    while (state.disposers.length) {
      const dispose = state.disposers.pop();
      try {
        if (typeof dispose === "function") dispose();
      } catch (_) {
        // A disposer must never break teardown.
      }
    }
  }
}

// ── Test seams ───────────────────────────────────────────────────────────────

async function __pollOnce() {
  const state = active;
  if (!state) return;
  await mapLimit([...state.hosts.values()], POLL_CONCURRENCY, (host) => pollHost(state, host));
  noteFleetReachability(state);
}

function __discoverOnce(budgetMs) {
  return runDiscovery(active, numOr(budgetMs, 5000));
}

function __action(name, params) {
  const state = active;
  if (!state) return Promise.resolve(null);
  return handleAction(state, name, params);
}

function __state() {
  const state = active;
  if (!state) return null;
  return {
    config: state.config,
    hosts: [...state.hosts.values()].map((host) => ({
      ip: host.ip,
      key: host.key,
      mac: host.mac,
      topic: host.topic,
      name: host.name,
      manual: host.manual,
      online: host.online,
      failures: host.failures,
      backoff: host.backoff,
      ids: [...host.ids],
    })),
    devices: [...state.devices.keys()],
    pollTimerActive: Boolean(state.pollTimer),
    discoverTimerActive: Boolean(state.discoverTimer),
    polling: state.polling,
    discovering: state.discovering,
    stopped: state.stopped,
  };
}

function __cachePath() {
  return cachePath();
}

// Stop the timers without tearing the plugin down, so a test can drive the
// poll and discovery passes itself instead of racing the scheduler.
function __hold() {
  const state = active;
  if (!state) return;
  clearPollTimer(state);
  if (state.discoverTimer) {
    clearTimeout(state.discoverTimer);
    state.discoverTimer = null;
  }
}

module.exports = {
  start,
  setConfig,
  stop,
  __setTransport,
  __setSubnetProvider,
  __pollOnce,
  __discoverOnce,
  __action,
  __state,
  __cachePath,
  __hold,
  __parser: parser,
  __discovery: discovery,
};
