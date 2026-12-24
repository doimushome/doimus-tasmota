"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert");

const parser = require("../TasmotaParser.js");
const fixtures = require("./fixtures.js");

describe("status parsing", () => {
  test("parses a single-relay Status 0 document", () => {
    const parsed = parser.parseStatus(fixtures.singleRelay());
    assert.ok(parsed, "the document is recognised as Tasmota");
    assert.strictEqual(parsed.topic, "tasmota_4A1B2C");
    assert.strictEqual(parsed.name, "Kitchen relay");
    assert.deepStrictEqual(parsed.friendlyNames, ["Kitchen relay"]);
    assert.strictEqual(parsed.module, 1);
    assert.strictEqual(parsed.mac, "a4cf124a1b2c", "MAC is normalised to lower-case hex");
    assert.strictEqual(parsed.hostname, "tasmota-4A1B2C-1234");
    assert.strictEqual(parsed.ip, "192.168.1.50");
    assert.deepStrictEqual(parsed.relays, [{ channel: 1, on: true }]);
    assert.strictEqual(parsed.dimmer, null);
    assert.strictEqual(parsed.sensor, null);
    assert.strictEqual(parsed.energy, null);
  });

  test("reads indexed POWER channels from StatusSTS in channel order", () => {
    const parsed = parser.parseStatus(fixtures.fourChannel());
    assert.deepStrictEqual(parsed.relays, [
      { channel: 1, on: true },
      { channel: 2, on: false },
      { channel: 3, on: true },
      { channel: 4, on: false },
    ]);
    assert.deepStrictEqual(parsed.friendlyNames, ["Lights", "Fan", "Deck", "Spare"]);
    assert.strictEqual(parsed.name, "Lights");
  });

  test("StatusSTS wins over Status when the two disagree about a relay", () => {
    const doc = fixtures.singleRelay({ power: "ON" });
    doc.StatusSTS.POWER = "OFF";
    const parsed = parser.parseStatus(doc);
    assert.deepStrictEqual(parsed.relays, [{ channel: 1, on: false }]);
  });

  test("a Dimmer key makes the device a light and keeps its level", () => {
    const parsed = parser.parseStatus(fixtures.dimmer({ level: 65 }));
    assert.strictEqual(parsed.dimmer, 65);
    assert.deepStrictEqual(parsed.relays, [{ channel: 1, on: true }]);
  });

  test("a Dimmer outside 0..100 is clamped", () => {
    const doc = fixtures.dimmer({ level: 250 });
    assert.strictEqual(parser.parseStatus(doc).dimmer, 100);
  });

  test("accepts a Dimmer reported in the basic Status block", () => {
    const doc = fixtures.dimmer();
    delete doc.StatusSTS.Dimmer;
    doc.Status.Dimmer = 30;
    assert.strictEqual(parser.parseStatus(doc).dimmer, 30);
  });

  test("reads a sensor nested under its driver name", () => {
    const parsed = parser.parseStatus(fixtures.sensorOnly());
    assert.deepStrictEqual(parsed.sensor, { temperature: 21.3, humidity: 54.6 });
    assert.strictEqual(parsed.tempUnit, "C");
  });

  test("reads top-level Temperature and Humidity (Sonoff SC style)", () => {
    const parsed = parser.parseStatus(fixtures.topLevelSensor());
    assert.deepStrictEqual(parsed.sensor, { temperature: 24.5, humidity: 48.2 });
  });

  test("converts a Fahrenheit reading to Celsius", () => {
    const parsed = parser.parseStatus(fixtures.fahrenheitSensor());
    assert.strictEqual(parsed.tempUnit, "F");
    assert.strictEqual(parsed.sensor.temperature, 25, "77 °F is 25 °C");
    assert.strictEqual(parsed.sensor.humidity, 40);
  });

  test("reads the ENERGY block into the meter fields", () => {
    const parsed = parser.parseStatus(fixtures.powerMonitor());
    assert.deepStrictEqual(parsed.energy, {
      total: 123.456,
      power: 42,
      voltage: 230,
      current: 0.185,
      factor: 0.76,
      today: 0.345,
      yesterday: 1.2,
    });
  });

  test("falls back to an ENERGY1 block on multi-phase builds", () => {
    const doc = fixtures.powerMonitor();
    doc.StatusSNS = { Time: "2024-05-01T10:00:00", ENERGY1: { Total: 5.5, Power: 100, Voltage: 231 } };
    assert.deepStrictEqual(parser.parseStatus(doc).energy, { total: 5.5, power: 100, voltage: 231 });
  });

  test("an ENERGY block of non-numeric keys is ignored rather than trusted", () => {
    const doc = fixtures.powerMonitor();
    doc.StatusSNS = { Time: "2024-05-01T10:00:00", ENERGY: { Total: null, Power: [1, 2] } };
    assert.strictEqual(parser.parseStatus(doc).energy, null);
  });

  test("rejects JSON that is not a Tasmota status document", () => {
    assert.strictEqual(parser.parseStatus(null), null);
    assert.strictEqual(parser.parseStatus({ hello: "world" }), null);
    assert.strictEqual(parser.parseStatus({ Status: [] }), null);
    assert.strictEqual(parser.parseStatus({ Status: { Command: "Unknown" } }), null);
    assert.ok(parser.parseStatus({ Status: { Module: 1 } }), "a Status block with a known key is accepted");
  });

  test("reads the MAC from a Status 5 (StatusNET) reply", () => {
    assert.strictEqual(parser.parseNetworkMac(fixtures.STATUS_5), "a4cf124a1b2c");
    assert.strictEqual(parser.parseNetworkMac({ Status: {} }), null);
    assert.strictEqual(parser.parseNetworkMac(fixtures.STATUS_5.StatusNET), null);
  });
});

describe("device mapping", () => {
  const hostKey = "a4cf124a1b2c";

  test("a single relay becomes one switch with an always-indexed id", () => {
    const parsed = parser.parseStatus(fixtures.singleRelay());
    const specs = parser.buildDeviceSpecs({ hostKey, parsed });
    assert.strictEqual(specs.length, 1);
    const [spec] = specs;
    assert.strictEqual(spec.id, "tasmota-a4cf124a1b2c-ch1");
    assert.strictEqual(spec.type, "switch");
    assert.deepStrictEqual(spec.capabilities, ["on", "online"]);
    assert.deepStrictEqual(spec.state, { on: true, online: true });
    assert.strictEqual(spec.name, "Kitchen relay");
    assert.strictEqual(spec.metadata.source, "tasmota");
    assert.strictEqual(spec.metadata.channel, 1);
  });

  test("a manual name overrides the device's FriendlyName", () => {
    const parsed = parser.parseStatus(fixtures.singleRelay());
    const [spec] = parser.buildDeviceSpecs({ hostKey, parsed, name: "Front porch" });
    assert.strictEqual(spec.name, "Front porch");
  });

  test("each relay channel gets its own indexed switch and name", () => {
    const parsed = parser.parseStatus(fixtures.fourChannel());
    const specs = parser.buildDeviceSpecs({ hostKey, parsed });
    assert.deepStrictEqual(specs.map((spec) => spec.id), [
      "tasmota-a4cf124a1b2c-ch1",
      "tasmota-a4cf124a1b2c-ch2",
      "tasmota-a4cf124a1b2c-ch3",
      "tasmota-a4cf124a1b2c-ch4",
    ]);
    assert.deepStrictEqual(specs.map((spec) => spec.name), ["Lights 1", "Lights 2", "Lights 3", "Lights 4"]);
    assert.deepStrictEqual(specs.map((spec) => spec.state.on), [true, false, true, false]);
  });

  test("a dimmer is a light on channel 1 with brightness", () => {
    const parsed = parser.parseStatus(fixtures.dimmer({ level: 65 }));
    const specs = parser.buildDeviceSpecs({ hostKey, parsed });
    assert.strictEqual(specs.length, 1);
    assert.strictEqual(specs[0].id, "tasmota-a4cf124a1b2c-ch1");
    assert.strictEqual(specs[0].type, "light");
    assert.deepStrictEqual(specs[0].capabilities, ["on", "brightness", "online"]);
    assert.deepStrictEqual(specs[0].state, { on: true, brightness: 65, online: true });
  });

  test("a dimmer with a second relay keeps the other channel a switch", () => {
    const doc = fixtures.fourChannel();
    doc.StatusSTS.Dimmer = 40;
    const specs = parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(doc) });
    assert.strictEqual(specs[0].type, "light");
    assert.deepStrictEqual(specs[0].capabilities, ["on", "brightness", "online"]);
    assert.strictEqual(specs[1].type, "switch");
    assert.deepStrictEqual(specs[1].capabilities, ["on", "online"]);
  });

  test("a sensor registers only the readings it reported", () => {
    const both = parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(fixtures.sensorOnly()) });
    const sensor = both.find((spec) => spec.kind === "sensor");
    assert.ok(sensor);
    assert.strictEqual(sensor.id, "tasmota-a4cf124a1b2c-sensor");
    assert.strictEqual(sensor.type, "sensor");
    assert.deepStrictEqual(sensor.capabilities, ["temperature", "humidity", "online"]);
    assert.strictEqual(sensor.state.temperature, 21.3);
    assert.strictEqual(sensor.state.humidity, 54.6);
    assert.strictEqual(sensor.metadata.activity.temperature.label, "Temperature");

    const doc = fixtures.sensorOnly();
    delete doc.StatusSNS.AM2301.Humidity;
    const onlyTemp = parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(doc) }).find(
      (spec) => spec.kind === "sensor",
    );
    assert.deepStrictEqual(onlyTemp.capabilities, ["temperature", "online"]);
    assert.strictEqual(onlyTemp.state.humidity, undefined);
    assert.strictEqual(onlyTemp.metadata.activity.humidity, undefined);
  });

  test("energy becomes a meter with the cumulative register", () => {
    const specs = parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(fixtures.powerMonitor()) });
    const meter = specs.find((spec) => spec.kind === "meter");
    assert.ok(meter);
    assert.strictEqual(meter.id, "tasmota-a4cf124a1b2c-meter");
    assert.strictEqual(meter.type, "meter");
    assert.deepStrictEqual(meter.capabilities, ["energy", "power", "voltage", "current", "online"]);
    assert.strictEqual(meter.state.energy, 123.456);
    assert.strictEqual(meter.state.power, 42);
    assert.strictEqual(meter.state.voltage, 230);
    assert.strictEqual(meter.state.current, 0.185);
    assert.strictEqual(meter.state.online, true);
    assert.strictEqual(meter.metadata.icon, "energy");
    assert.strictEqual(meter.metadata.activity.power.threshold, 5);
  });

  test("a device with both a sensor and a meter gets two devices", () => {
    const doc = fixtures.powerMonitor();
    doc.StatusSNS.AM2301 = { Temperature: 30.1, Humidity: 45 };
    const specs = parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(doc) });
    assert.deepStrictEqual(specs.map((spec) => spec.kind), ["switch", "sensor", "meter"]);
    assert.deepStrictEqual(
      specs.map((spec) => spec.id),
      ["tasmota-a4cf124a1b2c-ch1", "tasmota-a4cf124a1b2c-sensor", "tasmota-a4cf124a1b2c-meter"],
    );
  });

  test("a device that reports neither relay, sensor nor energy registers nothing", () => {
    const doc = fixtures.singleRelay();
    delete doc.StatusSTS.POWER;
    delete doc.Status.Power;
    assert.deepStrictEqual(parser.buildDeviceSpecs({ hostKey, parsed: parser.parseStatus(doc) }), []);
  });
});

describe("command replies", () => {
  test("reads the relay state out of a Power command reply", () => {
    assert.strictEqual(parser.powerFromResponse({ POWER1: "ON" }, 1), true);
    assert.strictEqual(parser.powerFromResponse({ POWER: "OFF" }, 1), false);
    assert.strictEqual(parser.powerFromResponse({ POWER2: "ON" }, 2), true);
    assert.strictEqual(parser.powerFromResponse({ POWER1: "ON" }, 2), null);
    assert.strictEqual(parser.powerFromResponse({}, 1), null);
    assert.strictEqual(parser.powerFromResponse(null, 1), null);
  });

  test("reads the dimmer level out of a Dimmer command reply", () => {
    assert.strictEqual(parser.dimmerFromResponse({ Dimmer: 42 }), 42);
    assert.strictEqual(parser.dimmerFromResponse({ Dimmer: 140 }), 100);
    assert.strictEqual(parser.dimmerFromResponse({ POWER: "ON" }), null);
  });

  test("normalizeMac rejects anything that is not twelve hex digits", () => {
    assert.strictEqual(parser.normalizeMac("A4:CF:12:4A:1B:2C"), "a4cf124a1b2c");
    assert.strictEqual(parser.normalizeMac("a4-cf-12-4a-1b-2c"), "a4cf124a1b2c");
    assert.strictEqual(parser.normalizeMac("nope"), null);
    assert.strictEqual(parser.normalizeMac(undefined), null);
  });
});
