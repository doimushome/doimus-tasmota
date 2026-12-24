"use strict";

// Fixtures shaped from the documented Tasmota status responses at
// https://tasmota.github.io/docs/JSON-Status-Responses/ and
// https://tasmota.github.io/docs/Commands/#management. Every field below is
// taken from those examples; nothing here was captured from a live device.

const MAC_A = "A4:CF:12:4A:1B:2C";
const MAC_B = "A4:CF:12:11:22:33";
const MAC_C = "C4:5A:60:99:88:77";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// A Sonoff Basic: one relay, no power monitoring.
function singleRelay({ power = "ON" } = {}) {
  return {
    Status: {
      Module: 1,
      DeviceName: "Sonoff Basic",
      FriendlyName: ["Kitchen relay"],
      Topic: "tasmota_4A1B2C",
      ButtonTopic: "0",
      Power: power === "ON" ? 1 : 0,
      PowerLock: "0",
      PowerOnState: 3,
      LedState: 1,
      LedMask: "FFFF",
      SaveData: 1,
      SavePower: 1,
      SwitchTopic: "0",
      SwitchRetain: 0,
      SensorRetain: 0,
      PowerRetain: 0,
      MqttCount: 0,
      Hostname: "tasmota-4A1B2C-1234",
      IPAddress: "192.168.1.50",
      WebServer: 2,
    },
    StatusPRM: {
      Baudrate: 115200,
      GroupTopic: "tasmotas",
      OtaUrl: "http://ota.tasmota.com/tasmota/release/tasmota.bin.gz",
      Uptime: "0T01:02:03",
      BootCount: 7,
    },
    StatusNET: {
      Hostname: "tasmota-4A1B2C-1234",
      IPAddress: "192.168.1.50",
      Gateway: "192.168.1.1",
      Subnetmask: "255.255.255.0",
      DNSServer: "192.168.1.1",
      Mac: MAC_A,
      Webserver: 2,
      WifiConfig: 4,
    },
    StatusSTS: {
      Time: "2024-05-01T10:00:00",
      Uptime: "0T01:02:03",
      UptimeSec: 3723,
      Heap: 21,
      SleepMode: "Dynamic",
      Sleep: 50,
      LoadAvg: 19,
      MqttCount: 0,
      POWER: power,
      Wifi: { AP: 1, SSId: "home", BSSId: "AA:BB:CC:DD:EE:FF", RSSI: 72, Signal: -61, LinkCount: 1, Downtime: "0T00:00:03" },
    },
  };
}

// A 4-channel relay (Sonoff 4CH): indexed POWER keys, FriendlyName array.
function fourChannel({ states = ["ON", "OFF", "ON", "OFF"] } = {}) {
  return {
    Status: {
      Module: 29,
      DeviceName: "Tasmota",
      FriendlyName: ["Lights", "Fan", "Deck", "Spare"],
      Topic: "sonoff4ch",
      Power1: states[0] === "ON" ? 1 : 0,
      Power2: states[1] === "ON" ? 1 : 0,
      Power3: states[2] === "ON" ? 1 : 0,
      Power4: states[3] === "ON" ? 1 : 0,
      PowerLock: "0",
      PowerOnState: 3,
      Hostname: "sonoff4ch-1",
      IPAddress: "192.168.1.51",
      WebServer: 2,
    },
    StatusNET: { Hostname: "sonoff4ch-1", IPAddress: "192.168.1.51", Mac: MAC_B },
    StatusSTS: {
      Time: "2024-05-01T10:00:00",
      Uptime: "0T01:02:03",
      POWER1: states[0],
      POWER2: states[1],
      POWER3: states[2],
      POWER4: states[3],
    },
  };
}

// A dimmable light (Module 38): Dimmer in the state message.
function dimmer({ power = "ON", level = 65 } = {}) {
  return {
    Status: {
      Module: 38,
      DeviceName: "Tasmota",
      FriendlyName: ["Hall dimmer"],
      Topic: "tasmota_dimmer",
      Power: power === "ON" ? 1 : 0,
      PowerLock: "0",
      PowerOnState: 3,
      Hostname: "tasmota-dimmer",
      IPAddress: "192.168.1.52",
      WebServer: 2,
    },
    StatusNET: { Hostname: "tasmota-dimmer", IPAddress: "192.168.1.52", Mac: MAC_C },
    StatusSTS: {
      Time: "2024-05-01T10:00:00",
      Uptime: "0T01:02:03",
      POWER: power,
      Dimmer: level,
      CT: 208,
      Wifi: { AP: 1, SSId: "home", RSSI: 80, Signal: -58 },
    },
  };
}

// A sensor-only build: AM2301 (DHT22) temperature and humidity.
function sensorOnly({ temperature = 21.3, humidity = 54.6 } = {}) {
  return {
    Status: {
      Module: 1,
      DeviceName: "Tasmota",
      FriendlyName: ["Greenhouse"],
      Topic: "tasmota_sensor",
      Hostname: "tasmota-sensor",
      IPAddress: "192.168.1.53",
      WebServer: 2,
    },
    StatusNET: { Hostname: "tasmota-sensor", IPAddress: "192.168.1.53", Mac: "60:01:94:AA:BB:CC" },
    StatusSNS: {
      Time: "2024-05-01T10:00:00",
      AM2301: { Temperature: temperature, Humidity: humidity, DewPoint: 11.9 },
      TempUnit: "C",
    },
  };
}

// A Sonoff POW R2: relay plus a power monitor (ENERGY).
function powerMonitor({ power = 42, total = 123.456, today = 0.345 } = {}) {
  return {
    Status: {
      Module: 6,
      DeviceName: "Tasmota",
      FriendlyName: ["Washing machine plug"],
      Topic: "tasmota_pow",
      Power: 1,
      PowerLock: "0",
      PowerOnState: 3,
      Hostname: "tasmota-pow",
      IPAddress: "192.168.1.54",
      WebServer: 2,
    },
    StatusNET: { Hostname: "tasmota-pow", IPAddress: "192.168.1.54", Mac: "84:0D:8E:11:22:33" },
    StatusSTS: {
      Time: "2024-05-01T10:00:00",
      Uptime: "0T01:02:03",
      POWER: "ON",
    },
    StatusSNS: {
      Time: "2024-05-01T10:00:00",
      ENERGY: {
        TotalStartTime: "2023-01-01T00:00:00",
        Total: total,
        Yesterday: 1.2,
        Today: today,
        Period: 24,
        Power: power,
        ApparentPower: 55,
        ReactivePower: 20,
        Factor: 0.76,
        Voltage: 230,
        Current: 0.185,
      },
    },
  };
}

// A device whose basic status carries no StatusNET block, so the MAC only
// arrives in the `Status 5` reply.
function withoutMac() {
  const base = singleRelay();
  delete base.StatusNET;
  delete base.Status.Hostname;
  return base;
}

const STATUS_5 = { StatusNET: { Module: 1, Hostname: "tasmota-4A1B2C-1234", IPAddress: "192.168.1.50", Mac: MAC_A } };

// Sonoff SC style: readings directly on StatusSNS, no per-sensor object.
function topLevelSensor() {
  return {
    Status: {
      Module: 1,
      DeviceName: "Sonoff SC",
      FriendlyName: ["Air monitor"],
      Topic: "sonoff_sc",
      IPAddress: "192.168.1.55",
    },
    StatusNET: { IPAddress: "192.168.1.55", Mac: "A0:20:A6:00:11:22" },
    StatusSNS: {
      Time: "2024-05-01T10:00:00",
      Temperature: 24.5,
      Humidity: 48.2,
      Light: 10,
      Noise: 20,
      AirQuality: 100,
      TempUnit: "C",
    },
  };
}

// A multi-sensor build in Fahrenheit (SetOption8).
function fahrenheitSensor() {
  return {
    Status: {
      Module: 1,
      FriendlyName: "Porch",
      Topic: "tasmota_porch",
      IPAddress: "192.168.1.56",
    },
    StatusNET: { IPAddress: "192.168.1.56", Mac: "3C:71:BF:AA:BB:CC" },
    StatusSNS: {
      Time: "2024-05-01T10:00:00",
      SHT3X: { Temperature: 77.0, Humidity: 40.0 },
      BME280: { Temperature: 75.2, Humidity: 41.0, Pressure: 1012.5 },
      TempUnit: "F",
    },
  };
}

module.exports = {
  MAC_A,
  MAC_B,
  MAC_C,
  clone,
  singleRelay,
  fourChannel,
  dimmer,
  sensorOnly,
  powerMonitor,
  withoutMac,
  STATUS_5,
  topLevelSensor,
  fahrenheitSensor,
};
