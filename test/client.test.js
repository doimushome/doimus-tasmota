"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert");

const client = require("../TasmotaClient.js");

describe("command URL", () => {
  test("builds the documented /cm?cmnd= URL and encodes spaces", () => {
    assert.strictEqual(
      client.commandUrl("192.168.1.50", "Power1 ON", { username: "admin", password: "" }),
      "http://192.168.1.50/cm?cmnd=Power1%20ON",
    );
    assert.strictEqual(
      client.commandUrl("192.168.1.50", "Status 0", { username: "admin", password: "" }),
      "http://192.168.1.50/cm?cmnd=Status%200",
    );
  });

  test("encodes a semicolon so a Backlog stays one command", () => {
    assert.strictEqual(
      client.commandUrl("192.168.1.50", "Backlog Power1 ON; Dimmer 40", { username: "admin", password: "" }),
      "http://192.168.1.50/cm?cmnd=Backlog%20Power1%20ON%3B%20Dimmer%2040",
    );
  });

  test("adds user and password only when a password is configured", () => {
    assert.strictEqual(
      client.commandUrl("192.168.1.50", "Power1 ON", { username: "admin", password: "joker" }),
      "http://192.168.1.50/cm?user=admin&password=joker&cmnd=Power1%20ON",
    );
    assert.strictEqual(
      client.commandUrl("192.168.1.50", "Power1 ON", { username: "admin", password: "a b&c" }),
      "http://192.168.1.50/cm?user=admin&password=a%20b%26c&cmnd=Power1%20ON",
    );
  });

  test("normalises a host typed with a scheme, a path or a port", () => {
    assert.strictEqual(client.normalizeBase("192.168.1.50"), "http://192.168.1.50");
    assert.strictEqual(client.normalizeBase("http://192.168.1.50/"), "http://192.168.1.50");
    assert.strictEqual(client.normalizeBase(" https://192.168.1.50/cm?x=1 "), "http://192.168.1.50");
    assert.strictEqual(client.normalizeBase("192.168.1.50:8080"), "http://192.168.1.50:8080");
    assert.strictEqual(client.normalizeBase("tasmota-1a2b.local"), "http://tasmota-1a2b.local");
    assert.strictEqual(client.normalizeBase("   "), "");
    assert.strictEqual(client.normalizeBase(undefined), "");
  });

  test("defaults the web username to admin", () => {
    assert.deepStrictEqual(client.normalizeAuth({}), { username: "admin", password: "" });
    assert.deepStrictEqual(client.normalizeAuth({ username: " ", password: "x" }), { username: "admin", password: "x" });
    assert.deepStrictEqual(client.normalizeAuth(undefined), { username: "admin", password: "" });
  });
});

describe("transport", () => {
  test("exposes the status and command entry points", () => {
    const transport = client.createTransport({ username: "admin", password: "" });
    assert.strictEqual(typeof transport.fetchStatus, "function");
    assert.strictEqual(typeof transport.command, "function");
  });
});
