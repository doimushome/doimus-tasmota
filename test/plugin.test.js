"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");
const fixtures = require("./fixtures.js");

// Never touch the plugin's real cache: every test run gets its own data
// directory, which is what the hub's DOIMUS_DATA would be.
function useDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tasmota-"));
  const previous = process.env.DOIMUS_DATA;
  process.env.DOIMUS_DATA = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.DOIMUS_DATA;
    else process.env.DOIMUS_DATA = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeApi(config) {
  const api = {
    registered: [],
    updates: [],
    logs: [],
    warnings: [],
    handlers: { command: null, action: null },
    config,
  };
  api.log = (level, message) => api.logs.push({ level, message });
  api.reportWarning = (code, message) => api.warnings.push({ code, message });
  api.registerDevice = (device) => api.registered.push(fixtures.clone(device));
  api.updateDeviceState = (id, state) => api.updates.push({ id, state: { ...state } });
  api.onCommand = (handler) => {
    api.handlers.command = handler;
    return () => {
      if (api.handlers.command === handler) api.handlers.command = null;
    };
  };
  api.onAction = (handler) => {
    api.handlers.action = handler;
    return () => {
      if (api.handlers.action === handler) api.handlers.action = null;
    };
  };
  api.getConfig = () => api.config;
  api.command = (id, key, value) => api.handlers.command(id, key, value);
  api.action = (name, params) => api.handlers.action(name, params);
  return api;
}

// A fake Tasmota device: `status` is a document, a function returning one, or
// an Error to throw. Commands get a plausible Tasmota RESULT reply unless
// `reply` overrides it.
function makeDevice({ status, reply } = {}) {
  return {
    status,
    command(command) {
      if (reply) return reply(command);
      const power = /^Power(\d*)\s+(ON|OFF)$/i.exec(command);
      if (power) return { [`POWER${power[1] || "1"}`]: power[2].toUpperCase() };
      const dimmer = /^Dimmer\s+(\d+)$/i.exec(command);
      if (dimmer) return { Dimmer: Number(dimmer[1]) };
      if (/^Status 5$/i.test(command)) return fixtures.STATUS_5;
      return {};
    },
  };
}

function makeTransport(devices) {
  const calls = { status: [], command: [] };
  return {
    calls,
    async fetchStatus(ip, timeoutMs) {
      calls.status.push({ ip, timeoutMs });
      const device = devices[ip];
      if (!device) throw new Error("connect ECONNREFUSED");
      const value = typeof device.status === "function" ? device.status() : device.status;
      if (value instanceof Error) throw value;
      return fixtures.clone(value);
    },
    async command(ip, command) {
      calls.command.push({ ip, command });
      const device = devices[ip];
      if (!device) throw new Error("connect ECONNREFUSED");
      const value = device.command(command);
      if (value instanceof Error) throw value;
      return fixtures.clone(value);
    },
  };
}

function boot(t, { config, api, transport, subnets }) {
  t.after(() => plugin.stop());
  plugin.stop();
  plugin.__setTransport(() => transport || makeTransport({}));
  plugin.__setSubnetProvider(() => subnets || ["10.0.0"]);
  plugin.start(config, api);
  plugin.__hold(); // drive the passes from the test instead of the scheduler
  return transport;
}

describe("registration", () => {
  test("registers one switch per relay, keyed on the MAC", async (t) => {
    useDataDir(t);
    let doc = fixtures.singleRelay();
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.50": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.strictEqual(api.registered.length, 1);
    const device = api.registered[0];
    assert.strictEqual(device.id, "tasmota-a4cf124a1b2c-ch1");
    assert.strictEqual(device.type, "switch");
    assert.deepStrictEqual(device.capabilities, ["on", "online"]);
    assert.deepStrictEqual(device.state, { on: true, online: true });
    assert.strictEqual(device.name, "Kitchen relay");
    assert.strictEqual(device.metadata.source, "tasmota");
    assert.strictEqual(api.updates.length, 0, "the first poll registers; it does not also emit an update");

    // The id is derived from the device, not from the address: repoint the
    // config at the same device on another address and the id is unchanged.
    plugin.stop();
    const movedConfig = { hosts: [{ ip: "192.168.9.9" }], discover_minutes: 0 };
    const movedTransport = makeTransport({ "192.168.9.9": makeDevice({ status: () => doc }) });
    const movedApi = makeApi(movedConfig);
    boot(t, { config: movedConfig, api: movedApi, transport: movedTransport });
    await plugin.__pollOnce();
    assert.strictEqual(movedApi.registered[0].id, "tasmota-a4cf124a1b2c-ch1");
  });

  test("an unchanged poll emits nothing; a changed relay state emits only that key", async (t) => {
    useDataDir(t);
    let doc = fixtures.singleRelay();
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.50": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    await plugin.__pollOnce();
    await plugin.__pollOnce();
    assert.strictEqual(api.updates.length, 0, "identical readings are not re-sent");

    doc = fixtures.singleRelay({ power: "OFF" });
    await plugin.__pollOnce();
    assert.deepStrictEqual(api.updates, [{ id: "tasmota-a4cf124a1b2c-ch1", state: { on: false } }]);
    assert.strictEqual(api.registered.length, 1, "state changes update, they do not re-register");
  });

  test("a 4-channel relay registers four indexed switches", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.51" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.51": makeDevice({ status: () => fixtures.fourChannel() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.deepStrictEqual(
      api.registered.map((device) => device.id),
      [
        "tasmota-a4cf12112233-ch1",
        "tasmota-a4cf12112233-ch2",
        "tasmota-a4cf12112233-ch3",
        "tasmota-a4cf12112233-ch4",
      ],
    );
    assert.deepStrictEqual(api.registered.map((device) => device.state.on), [true, false, true, false]);
    assert.deepStrictEqual(
      api.registered.map((device) => device.name),
      ["Lights 1", "Lights 2", "Lights 3", "Lights 4"],
    );
    assert.ok(api.registered.every((device) => device.type === "switch"));
  });

  test("a dimmer registers a light with brightness on channel 1", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.52" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.52": makeDevice({ status: () => fixtures.dimmer({ level: 65 }) }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.strictEqual(api.registered.length, 1);
    const [device] = api.registered;
    assert.strictEqual(device.id, "tasmota-c45a60998877-ch1");
    assert.strictEqual(device.type, "light");
    assert.deepStrictEqual(device.capabilities, ["on", "brightness", "online"]);
    assert.deepStrictEqual(device.state, { on: true, brightness: 65, online: true });
  });

  test("a sensor-only device registers a sensor with just its readings", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.53" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.53": makeDevice({ status: () => fixtures.sensorOnly() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.strictEqual(api.registered.length, 1);
    const [device] = api.registered;
    assert.strictEqual(device.id, "tasmota-600194aabbcc-sensor");
    assert.strictEqual(device.type, "sensor");
    assert.deepStrictEqual(device.capabilities, ["temperature", "humidity", "online"]);
    assert.strictEqual(device.state.temperature, 21.3);
    assert.strictEqual(device.state.humidity, 54.6);
    assert.strictEqual(device.metadata.activity.temperature.label, "Temperature");
    assert.strictEqual(device.metadata.activity.humidity.threshold, 2);
  });

  test("a relay with an energy monitor registers a switch and a meter", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.54" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.54": makeDevice({ status: () => fixtures.powerMonitor() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.deepStrictEqual(api.registered.map((device) => device.type), ["switch", "meter"]);
    const meter = api.registered[1];
    assert.strictEqual(meter.id, "tasmota-840d8e112233-meter");
    assert.deepStrictEqual(meter.capabilities, ["energy", "power", "voltage", "current", "online"]);
    assert.strictEqual(meter.state.energy, 123.456);
    assert.strictEqual(meter.state.power, 42);
  });

  test("a device reporting both environment and energy registers both devices", async (t) => {
    useDataDir(t);
    const doc = fixtures.powerMonitor();
    doc.StatusSNS.AM2301 = { Temperature: 30.1, Humidity: 45 };
    const config = { hosts: [{ ip: "192.168.1.54" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.54": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.deepStrictEqual(api.registered.map((device) => device.type), ["switch", "sensor", "meter"]);
    assert.deepStrictEqual(
      api.registered.map((device) => device.id),
      ["tasmota-840d8e112233-ch1", "tasmota-840d8e112233-sensor", "tasmota-840d8e112233-meter"],
    );
  });

  test("a MAC that only arrives in Status 5 still gives MAC-based ids", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.withoutMac() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();

    assert.ok(
      transport.calls.command.some((call) => call.command === "Status 5"),
      "the plugin asked Status 5 for the MAC",
    );
    assert.strictEqual(api.registered[0].id, "tasmota-a4cf124a1b2c-ch1");
    assert.strictEqual(plugin.__state().hosts[0].mac, "a4cf124a1b2c");
  });

  test("devices the device stops reporting are pruned from the maps", async (t) => {
    useDataDir(t);
    let doc = fixtures.fourChannel();
    const config = { hosts: [{ ip: "192.168.1.51" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.51": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().devices.length, 4);

    const twoChannel = fixtures.fourChannel();
    delete twoChannel.Status.Power3;
    delete twoChannel.Status.Power4;
    delete twoChannel.StatusSTS.POWER3;
    delete twoChannel.StatusSTS.POWER4;
    doc = twoChannel;
    await plugin.__pollOnce();

    assert.deepStrictEqual(plugin.__state().devices, ["tasmota-a4cf12112233-ch1", "tasmota-a4cf12112233-ch2"]);
    assert.deepStrictEqual(plugin.__state().hosts[0].ids, ["tasmota-a4cf12112233-ch1", "tasmota-a4cf12112233-ch2"]);
  });
});

describe("energy guard", () => {
  test("a cumulative register is only published when it moves by 0.001 kWh", async (t) => {
    useDataDir(t);
    let total = 123.456;
    const doc = () => fixtures.powerMonitor({ total });
    const config = { hosts: [{ ip: "192.168.1.54" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.54": makeDevice({ status: doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    const meterId = "tasmota-840d8e112233-meter";
    total = 123.4564; // moved by less than the guard
    await plugin.__pollOnce();
    assert.strictEqual(api.updates.filter((update) => update.id === meterId).length, 0, "sub-guard moves are dropped");

    total = 123.4584; // now moved by 0.002
    await plugin.__pollOnce();
    const updates = api.updates.filter((update) => update.id === meterId);
    assert.strictEqual(updates.length, 1);
    assert.deepStrictEqual(updates[0].state, { energy: 123.458 });
  });
});

describe("commands", () => {
  test("a switch command maps to Power<N> ON/OFF and confirms the state", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.51" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.51": makeDevice({ status: () => fixtures.fourChannel() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });
    await plugin.__pollOnce();

    await api.command("tasmota-a4cf12112233-ch3", "on", false);
    assert.deepStrictEqual(transport.calls.command.at(-1), { ip: "192.168.1.51", command: "Power3 OFF" });
    assert.deepStrictEqual(api.updates.at(-1), { id: "tasmota-a4cf12112233-ch3", state: { on: false } });

    await api.command("tasmota-a4cf12112233-ch1", "on", true);
    assert.deepStrictEqual(transport.calls.command.at(-1), { ip: "192.168.1.51", command: "Power1 ON" });

    await api.command("tasmota-a4cf12112233-ch2", "on", true);
    assert.deepStrictEqual(transport.calls.command.at(-1), { ip: "192.168.1.51", command: "Power2 ON" });
  });

  test("a command the device answers differently is reported as the device answered", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.50": makeDevice({
        status: () => fixtures.singleRelay(),
        reply: () => ({ POWER1: "OFF" }),
      }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });
    await plugin.__pollOnce();

    await api.command("tasmota-a4cf124a1b2c-ch1", "on", true);
    assert.deepStrictEqual(api.updates.at(-1).state, { on: false });
  });

  test("a light takes Power for on/off and Dimmer for brightness", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.52" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.52": makeDevice({ status: () => fixtures.dimmer({ level: 65 }) }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });
    await plugin.__pollOnce();
    const id = "tasmota-c45a60998877-ch1";

    await api.command(id, "brightness", 42);
    assert.deepStrictEqual(transport.calls.command.at(-1), { ip: "192.168.1.52", command: "Dimmer 42" });
    assert.deepStrictEqual(api.updates.at(-1), { id, state: { brightness: 42 } });

    // Turning a light that is off brighter also switches it on: Tasmota's
    // Dimmer command alone does not.
    await api.command(id, "on", false);
    const before = transport.calls.command.length;
    await api.command(id, "brightness", 80);
    assert.deepStrictEqual(transport.calls.command.slice(before), [
      { ip: "192.168.1.52", command: "Power1 ON" },
      { ip: "192.168.1.52", command: "Dimmer 80" },
    ]);
    assert.deepStrictEqual(api.updates.at(-1), { id, state: { brightness: 80 } });
  });

  test("brightness is clamped to 0..100 and a failed command is logged, not thrown", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.52" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.52": makeDevice({
        status: () => fixtures.dimmer({ level: 65 }),
        reply: (command) => {
          if (/^Dimmer/.test(command)) return new Error("HTTP 500 from 192.168.1.52");
          return { POWER1: "ON" };
        },
      }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });
    await plugin.__pollOnce();
    const id = "tasmota-c45a60998877-ch1";

    await api.command(id, "brightness", 180);
    assert.strictEqual(transport.calls.command.at(-1).command, "Dimmer 100");
    assert.ok(api.logs.some((entry) => entry.level === "error" && /Command brightness/.test(entry.message)));

    // Unknown ids and unknown keys are ignored silently.
    const count = transport.calls.command.length;
    await api.command("nope", "on", true);
    await api.command(id, "volume", 3);
    assert.strictEqual(transport.calls.command.length, count);
  });
});

describe("offline handling", () => {
  test("an unreachable device is marked offline once and backs off", async (t) => {
    useDataDir(t);
    let doc = fixtures.singleRelay();
    const config = { hosts: [{ ip: "192.168.1.50" }], poll_seconds: 10, discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.50": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].online, true);

    doc = new Error("timed out");
    await plugin.__pollOnce();
    assert.deepStrictEqual(api.updates.at(-1), { id: "tasmota-a4cf124a1b2c-ch1", state: { online: false } });
    assert.strictEqual(plugin.__state().hosts[0].online, false);
    assert.strictEqual(plugin.__state().hosts[0].failures, 1);
    assert.strictEqual(plugin.__state().hosts[0].backoff, 20000, "10 s poll doubled");
    assert.strictEqual(
      api.logs.filter((entry) => entry.level === "warn").length,
      1,
      "the unreachable warning is logged once, not on every failed poll",
    );

    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].backoff, 40000);
    assert.strictEqual(
      api.updates.filter((update) => update.state.online === false).length,
      1,
      "offline is published once",
    );

    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].backoff, 60000);
    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].backoff, 60000, "the backoff is capped");

    doc = fixtures.singleRelay();
    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].online, true);
    assert.strictEqual(plugin.__state().hosts[0].backoff, 10000, "the backoff resets on success");
    assert.deepStrictEqual(api.updates.at(-1), { id: "tasmota-a4cf124a1b2c-ch1", state: { online: true } });
  });

  test("a web password refusal and an all-offline fleet raise warnings once", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.50": makeDevice({
        status: () => new Error("HTTP 401 — the device has a web password; set it in the plugin settings"),
      }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    assert.ok(api.warnings.some((warning) => warning.code === "tasmota_auth_failed"));
    assert.ok(!api.warnings.some((warning) => warning.code === "tasmota_devices_unreachable"));

    await plugin.__pollOnce();
    assert.strictEqual(api.warnings.filter((warning) => warning.code === "tasmota_auth_failed").length, 1);
    assert.ok(api.warnings.some((warning) => warning.code === "tasmota_devices_unreachable"));
  });

  test("a background sweep that finds nothing warns that no Tasmota devices answered", async (t) => {
    useDataDir(t);
    const api = makeApi({});
    boot(t, { config: {}, api, transport: makeTransport({}), subnets: ["10.0.0"] });

    await plugin.__discoverOnce(200);
    assert.ok(api.warnings.some((warning) => warning.code === "tasmota_no_devices"));
  });

  test("an unreachable device at start registers nothing and says so", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.99" }], discover_minutes: 0 };
    const transport = makeTransport({});
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    assert.strictEqual(api.registered.length, 0);
    assert.strictEqual(plugin.__state().hosts[0].online, false);
    assert.ok(api.logs.some((entry) => /unreachable/.test(entry.message)));
  });
});

describe("discovery", () => {
  test("the discover action returns the devices found on the LAN", async (t) => {
    useDataDir(t);
    const config = {};
    const transport = makeTransport({
      "10.0.0.7": makeDevice({ status: () => fixtures.singleRelay() }),
      "10.0.0.9": makeDevice({ status: () => fixtures.dimmer() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["10.0.0"] });

    const result = await api.action("discover", {});
    assert.deepStrictEqual(result.candidates, [
      { name: "Kitchen relay", ip: "10.0.0.7" },
      { name: "Hall dimmer", ip: "10.0.0.9" },
    ]);
  });

  test("discovery is not fooled by a host that answers something else", async (t) => {
    useDataDir(t);
    const config = {};
    const transport = makeTransport({
      "10.0.0.7": makeDevice({ status: () => ({ hello: "not tasmota" }) }),
      "10.0.0.9": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["10.0.0"] });

    const result = await api.action("discover", {});
    assert.deepStrictEqual(result.candidates, [{ name: "Kitchen relay", ip: "10.0.0.9" }]);
  });

  test("an empty config still finds devices in the background and caches them", async (t) => {
    const dir = useDataDir(t);
    const config = {};
    const transport = makeTransport({
      "10.0.0.5": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["10.0.0"] });
    assert.strictEqual(plugin.__state().hosts.length, 0, "start() did not block waiting for the sweep");

    await plugin.__discoverOnce(4000);

    assert.strictEqual(plugin.__state().hosts.length, 1);
    assert.strictEqual(plugin.__state().hosts[0].ip, "10.0.0.5");
    assert.ok(api.registered.some((device) => device.id === "tasmota-a4cf124a1b2c-ch1"));

    const cacheFile = plugin.__cachePath();
    assert.strictEqual(cacheFile, path.join(dir, "doimus-tasmota-devices.json"));
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.deepStrictEqual(cached.devices, [
      { ip: "10.0.0.5", mac: "a4cf124a1b2c", topic: "tasmota_4A1B2C", name: "Kitchen relay" },
    ]);
    assert.strictEqual(fs.statSync(cacheFile).mode & 0o777, 0o600, "the cache is private to the hub user");
  });

  test("a cached device is polled at start with no LAN sweep", async (t) => {
    useDataDir(t);
    const emptyConfig = {};
    const discoverTransport = makeTransport({ "10.0.0.5": makeDevice({ status: () => fixtures.singleRelay() }) });
    const discoverApi = makeApi(emptyConfig);
    boot(t, { config: emptyConfig, api: discoverApi, transport: discoverTransport, subnets: ["10.0.0"] });
    await plugin.__discoverOnce(4000);
    assert.strictEqual(discoverTransport.calls.status.length, 255, "a fresh sweep probed the /24 and then polled");
    plugin.stop();

    const config = { discover_minutes: 0 };
    const transport = makeTransport({ "10.0.0.5": makeDevice({ status: () => fixtures.singleRelay() }) });
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["10.0.0"] });
    assert.strictEqual(plugin.__state().hosts.length, 1, "the cache seeded the host");

    await plugin.__pollOnce();
    assert.deepStrictEqual(
      transport.calls.status.map((call) => call.ip),
      ["10.0.0.5"],
      "only the known device was polled: no sweep happened",
    );
    assert.ok(api.registered.some((device) => device.id === "tasmota-a4cf124a1b2c-ch1"));
  });

  test("a device that changed address is re-pointed instead of duplicated", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const devices = {
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    };
    const transport = makeTransport(devices);
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["192.168.1"] });
    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts.length, 1);
    assert.strictEqual(plugin.__state().hosts[0].mac, "a4cf124a1b2c");

    // The device took a new DHCP lease: the old address stops answering and the
    // same MAC turns up at another one.
    delete devices["192.168.1.50"];
    devices["192.168.1.77"] = makeDevice({ status: () => fixtures.singleRelay() });
    await plugin.__pollOnce();
    assert.strictEqual(plugin.__state().hosts[0].online, false);

    await plugin.__discoverOnce(4000);

    assert.strictEqual(plugin.__state().hosts.length, 1, "the same device, not a second one");
    assert.strictEqual(plugin.__state().hosts[0].ip, "192.168.1.77");
    assert.strictEqual(plugin.__state().hosts[0].online, true);
    assert.deepStrictEqual(plugin.__state().devices, ["tasmota-a4cf124a1b2c-ch1"]);
  });

  test("rediscovery keeps one host per address", async (t) => {
    useDataDir(t);
    const config = { discover_minutes: 0 };
    const transport = makeTransport({ "10.0.0.5": makeDevice({ status: () => fixtures.singleRelay() }) });
    const api = makeApi(config);
    boot(t, { config, api, transport, subnets: ["10.0.0"] });

    await plugin.__discoverOnce(4000);
    await plugin.__discoverOnce(4000);
    assert.strictEqual(plugin.__state().hosts.length, 1);
    assert.strictEqual(api.registered.filter((device) => device.id === "tasmota-a4cf124a1b2c-ch1").length, 1);
  });
});

describe("setup actions", () => {
  test("testConfig probes the configured hosts and reports them", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ name: "Kitchen", ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    const result = await api.action("testConfig");
    assert.deepStrictEqual(result, { ok: true, message: "Connected — 1 Tasmota device(s) found." });
  });

  test("testConfig names the address when nothing answers", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.99" }], discover_minutes: 0 };
    const api = makeApi(config);
    boot(t, { config, api, transport: makeTransport({}) });

    const result = await api.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /192\.168\.1\.99/);
  });

  test("testConfig reports partial reachability without failing the save", async (t) => {
    useDataDir(t);
    const config = { hosts: [{ ip: "192.168.1.50" }, { ip: "192.168.1.99" }], discover_minutes: 0 };
    const transport = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    const result = await api.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Connected — 1 Tasmota device\(s\) found\./);
    assert.match(result.message, /Unreachable: 192\.168\.1\.99/);
  });

  test("with no hosts configured testConfig sweeps the LAN and counts the devices", async (t) => {
    useDataDir(t);
    const transport = makeTransport({
      "10.0.0.7": makeDevice({ status: () => fixtures.singleRelay() }),
      "10.0.0.9": makeDevice({ status: () => fixtures.dimmer() }),
    });
    const api = makeApi({});
    boot(t, { config: {}, api, transport, subnets: ["10.0.0"] });

    const result = await api.action("testConfig");
    assert.deepStrictEqual(result, { ok: true, message: "Connected — 2 Tasmota device(s) found." });
  });

  test("testConfig resolves ok:false when the network has no Tasmota device", async (t) => {
    useDataDir(t);
    const api = makeApi({});
    boot(t, { config: {}, api, transport: makeTransport({}), subnets: ["10.0.0"] });

    const result = await api.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /No Tasmota devices found/);
  });

  test("the actions are wired even before any config is saved", async (t) => {
    useDataDir(t);
    const api = makeApi({});
    boot(t, { config: {}, api, transport: makeTransport({}), subnets: ["10.0.0"] });

    assert.strictEqual(typeof api.handlers.action, "function");
    assert.strictEqual(typeof api.handlers.command, "function");
    const result = await api.action("testConfig");
    assert.strictEqual(typeof result.ok, "boolean");
    await assert.rejects(() => api.action("somethingElse"), /unknown action/);
  });

  test("the device-scoped refresh action reads its host now", async (t) => {
    useDataDir(t);
    let doc = fixtures.singleRelay();
    const config = { hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 };
    const transport = makeTransport({ "192.168.1.50": makeDevice({ status: () => doc }) });
    const api = makeApi(config);
    boot(t, { config, api, transport });

    await plugin.__pollOnce();
    doc = fixtures.singleRelay({ power: "OFF" });
    const refreshed = await api.action("tasmota.refresh", { deviceId: "tasmota-a4cf124a1b2c-ch1" });
    assert.strictEqual(refreshed.ok, true);
    assert.match(refreshed.message, /Refreshed 192\.168\.1\.50/);
    assert.deepStrictEqual(api.updates.at(-1), { id: "tasmota-a4cf124a1b2c-ch1", state: { on: false } });

    const missing = await api.action("tasmota.refresh", { deviceId: "tasmota-nope" });
    assert.strictEqual(missing.ok, false);
  });

  test("testConfig builds its transport from the config being tested", async (t) => {
    useDataDir(t);
    const transport = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    let seenConfig = null;
    const api = makeApi({ hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0, password: "secret" });
    plugin.stop();
    t.after(() => plugin.stop());
    plugin.__setSubnetProvider(() => ["10.0.0"]);
    plugin.__setTransport((cfg) => {
      seenConfig = cfg;
      return transport;
    });
    plugin.start(api.config, api);
    plugin.__hold();

    const result = await api.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.ok(seenConfig, "the transport factory was given a normalised config");
    assert.strictEqual(seenConfig.password, "secret");
    assert.strictEqual(seenConfig.username, "admin");
  });
});

describe("lifecycle", () => {
  test("an empty config is valid and starts the plugin", async (t) => {
    useDataDir(t);
    const api = makeApi({});
    boot(t, { config: {}, api, transport: makeTransport({}), subnets: ["10.0.0"] });
    assert.strictEqual(plugin.__state().stopped, false);
    assert.ok(api.logs.some((entry) => /scanned|scanning|scan/.test(entry.message)));
  });

  test("config defaults and clamping", async (t) => {
    useDataDir(t);
    const api = makeApi({
      hosts: ["http://192.168.1.7/", { ip: "192.168.1.8", name: "Deck" }, { ip: "192.168.1.7", name: "Kitchen" }, { ip: "" }],
      discover_minutes: 0,
    });
    boot(t, { config: api.config, api, transport: makeTransport({}), subnets: ["10.0.0"] });
    const cfg = plugin.__state().config;
    assert.deepStrictEqual(cfg.hosts, [
      { ip: "192.168.1.7", name: "Kitchen" },
      { ip: "192.168.1.8", name: "Deck" },
    ]);
    assert.strictEqual(cfg.pollMs, 10000, "poll_seconds defaults to 10");
    assert.strictEqual(cfg.discoverMs, 0, "discover_minutes 0 disables discovery");
    assert.strictEqual(cfg.username, "admin");
    assert.strictEqual(cfg.password, "");

    plugin.stop();
    const clamped = makeApi({ poll_seconds: 1, discover_minutes: 99999 });
    boot(t, { config: clamped.config, api: clamped, transport: makeTransport({}), subnets: ["10.0.0"] });
    assert.strictEqual(plugin.__state().config.pollMs, 2000);
    assert.strictEqual(plugin.__state().config.discoverMs, 1440 * 60000);

    plugin.stop();
    const slow = makeApi({ poll_seconds: 999 });
    boot(t, { config: slow.config, api: slow, transport: makeTransport({}), subnets: ["10.0.0"] });
    assert.strictEqual(plugin.__state().config.pollMs, 300000);
  });

  test("start arms the poll timer, and the discovery timer only when enabled", async (t) => {
    useDataDir(t);
    plugin.stop();
    t.after(() => plugin.stop());
    plugin.__setTransport(() => makeTransport({}));
    plugin.__setSubnetProvider(() => ["10.0.0"]);

    const withDiscovery = makeApi({});
    plugin.start(withDiscovery.config, withDiscovery);
    assert.strictEqual(plugin.__state().pollTimerActive, true);
    assert.strictEqual(plugin.__state().discoverTimerActive, true);
    plugin.stop();

    const without = makeApi({ discover_minutes: 0 });
    plugin.start(without.config, without);
    assert.strictEqual(plugin.__state().discoverTimerActive, false);
    plugin.stop();
  });

  test("setConfig tears the old run down and starts again with the new config", async (t) => {
    useDataDir(t);
    const api = makeApi({ hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 });
    const transportA = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    boot(t, { config: api.config, api, transport: transportA });
    await plugin.__pollOnce();
    assert.strictEqual(api.registered.length, 1);

    const configB = { hosts: [{ ip: "192.168.1.51" }], discover_minutes: 0, poll_seconds: 30 };
    api.config = configB;
    const transportB = makeTransport({
      "192.168.1.51": makeDevice({ status: () => fixtures.dimmer() }),
    });
    const factories = [];
    plugin.__setTransport((cfg) => {
      factories.push(cfg);
      return transportB;
    });
    plugin.setConfig(configB);
    plugin.__hold();

    assert.strictEqual(plugin.__state().config.pollMs, 30000);
    assert.strictEqual(plugin.__state().hosts.length, 1);
    assert.strictEqual(plugin.__state().hosts[0].ip, "192.168.1.51");
    assert.strictEqual(typeof api.handlers.command, "function", "the command handler was re-wired exactly once");
    assert.strictEqual(typeof api.handlers.action, "function");

    await plugin.__pollOnce();
    const added = api.registered.filter((device) => device.id === "tasmota-c45a60998877-ch1");
    assert.strictEqual(added.length, 1);
    assert.strictEqual(transportA.calls.status.filter((call) => call.ip === "192.168.1.51").length, 0);
  });

  test("stop disposes the handlers and timers, and is idempotent", async (t) => {
    useDataDir(t);
    const api = makeApi({ hosts: [{ ip: "192.168.1.50" }], discover_minutes: 0 });
    const transport = makeTransport({
      "192.168.1.50": makeDevice({ status: () => fixtures.singleRelay() }),
    });
    boot(t, { config: api.config, api, transport });
    await plugin.__pollOnce();

    plugin.stop();
    assert.strictEqual(api.handlers.command, null);
    assert.strictEqual(api.handlers.action, null);
    assert.strictEqual(plugin.__state(), null);

    const updates = api.updates.length;
    await plugin.__pollOnce();
    assert.strictEqual(api.updates.length, updates, "nothing is published after stop");

    plugin.stop();
    plugin.stop();
    assert.strictEqual(plugin.__state(), null);
  });

  test("stop before start is safe", () => {
    plugin.stop();
    assert.strictEqual(plugin.__state(), null);
  });
});
