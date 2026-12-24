"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert");

const discovery = require("../TasmotaDiscovery.js");

describe("subnet detection", () => {
  test("keeps RFC 1918 interfaces and skips loopback and container bridges", () => {
    const prefixes = discovery.detectSubnets({
      lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }],
      docker0: [{ family: "IPv4", address: "172.17.0.1", internal: false }],
      "br-1a2b3c": [{ family: "IPv4", address: "172.18.0.1", internal: false }],
      veth9f2: [{ family: "IPv4", address: "172.19.0.1", internal: false }],
      virbr0: [{ family: "IPv4", address: "192.168.122.1", internal: false }],
      eth0: [
        { family: "IPv6", address: "fe80::1", internal: false },
        { family: "IPv4", address: "192.168.1.42", internal: false },
      ],
      wlan0: [{ family: "IPv4", address: "10.0.0.7", internal: false }],
    });
    assert.deepStrictEqual(prefixes, ["192.168.1", "10.0.0"]);
  });

  test("ignores public addresses and duplicate subnets", () => {
    const prefixes = discovery.detectSubnets({
      eth0: [{ family: "IPv4", address: "203.0.113.9", internal: false }],
      eth1: [
        { family: "IPv4", address: "192.168.2.10", internal: false },
        { family: "IPv4", address: "192.168.2.11", internal: false },
      ],
    });
    assert.deepStrictEqual(prefixes, ["192.168.2"]);
  });

  test("falls back to the common home ranges when no interface is usable", () => {
    const prefixes = discovery.detectSubnets({ lo: [{ family: "IPv4", address: "127.0.0.1", internal: true }] });
    assert.deepStrictEqual(prefixes, discovery.FALLBACK_PREFIXES);
    assert.ok(prefixes.includes("192.168.1"));
  });
});

describe("prefix expansion", () => {
  test("expands a /24 to its 254 usable hosts", () => {
    const ips = discovery.expandPrefix("192.168.1");
    assert.strictEqual(ips.length, 254);
    assert.strictEqual(ips[0], "192.168.1.1");
    assert.strictEqual(ips[253], "192.168.1.254");
  });

  test("rejects anything that is not a three-octet prefix", () => {
    assert.deepStrictEqual(discovery.expandPrefix("192.168.1.0/24"), []);
    assert.deepStrictEqual(discovery.expandPrefix("192.168"), []);
    assert.deepStrictEqual(discovery.expandPrefix("300.1.2"), []);
    assert.deepStrictEqual(discovery.expandPrefix(null), []);
  });
});

describe("sweep", () => {
  test("finds the candidates that answer and ignores the rest", async () => {
    const probed = [];
    const found = await discovery.sweep({
      prefixes: ["10.0.0", "192.168.5"],
      probe: async (ip) => {
        probed.push(ip);
        if (ip === "10.0.0.7") return { ip, name: "Kitchen relay" };
        if (ip === "192.168.5.9") return { ip, name: "Hall dimmer" };
        throw new Error("connect ECONNREFUSED");
      },
      budgetMs: 5000,
    });
    assert.deepStrictEqual(
      found.map((candidate) => candidate.ip),
      ["10.0.0.7", "192.168.5.9"],
    );
    assert.strictEqual(probed.length, 508, "both prefixes are swept");
  });

  test("never has more than the concurrency ceiling of probes in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    await discovery.sweep({
      prefixes: ["10.0.0"],
      probe: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return null;
      },
      concurrency: 16,
      budgetMs: 5000,
    });
    assert.ok(peak <= 16, `peak concurrency was ${peak}`);
    assert.strictEqual(peak, 16, "the sweep actually uses the ceiling: 254 probes at 16 at a time");
  });

  test("stops when told to (a stop() during a sweep leaves no sweep running)", async () => {
    let probes = 0;
    const found = await discovery.sweep({
      prefixes: ["10.0.0"],
      probe: async (ip) => {
        probes += 1;
        return null;
      },
      concurrency: 32,
      budgetMs: 5000,
      isStopped: () => probes >= 32,
    });
    assert.deepStrictEqual(found, []);
    assert.strictEqual(probes, 32, "one batch ran before the stop check ended the sweep");
  });

  test("honours the deadline", async () => {
    let probes = 0;
    const found = await discovery.sweep({
      prefixes: ["10.0.0"],
      probe: async () => {
        probes += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return null;
      },
      concurrency: 1,
      budgetMs: 20,
    });
    assert.deepStrictEqual(found, []);
    assert.ok(probes < 254, `the deadline cut the sweep short after ${probes} probes`);
  });

  test("skips addresses that are already known", async () => {
    const probed = [];
    await discovery.sweep({
      prefixes: ["10.0.0"],
      probe: async (ip) => {
        probed.push(ip);
        return null;
      },
      skipIps: ["10.0.0.1", "10.0.0.254"],
      budgetMs: 5000,
    });
    assert.ok(!probed.includes("10.0.0.1"));
    assert.ok(!probed.includes("10.0.0.254"));
    assert.strictEqual(probed.length, 252);
  });

  test("a probe that rejects never breaks the sweep", async () => {
    const found = await discovery.sweep({
      prefixes: ["10.0.0"],
      probe: async (ip) => {
        if (ip === "10.0.0.5") throw new Error("boom");
        if (ip === "10.0.0.5") return null;
        return null;
      },
      budgetMs: 5000,
    });
    assert.deepStrictEqual(found, []);
  });
});
