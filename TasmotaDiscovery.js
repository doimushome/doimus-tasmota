"use strict";

// TasmotaDiscovery — find Tasmota devices on the LAN without being told where
// they are.
//
// Tasmota has no multicast/SSDP advert of its own that is on by default, so the
// reliable way to find it is a bounded unicast HTTP sweep of the local /24s:
// every host is asked for `Status 0` and any host answering with a Tasmota
// status document is a candidate. The sweep is deliberately narrow:
//
// - RFC 1918 private IPv4 subnets only, from the host's own interfaces
//   (lo/docker/br-/veth/virbr are skipped — they are never the LAN).
// - At most 32 probes in flight at a time, each with a short timeout, so an
//   ESP8266/ESP32 on the network is never asked to serve hundreds of
//   connections at once.
// - A deadline, and a `isStopped()` hook the plugin uses to abort the sweep on
//   stop()/setConfig().

const os = require("node:os");

// Used when the host has no usable interface (a container that only sees a
// docker bridge): the ranges a home LAN almost always lives in.
const FALLBACK_PREFIXES = ["192.168.1", "192.168.0", "192.168.2", "10.0.0", "10.0.1"];
const PROBE_CONCURRENCY = 32;
const VIRTUAL_INTERFACE = /^(lo|docker\d*|br-|veth|virbr|utun|awdl|llw|tap|tun)/;

function isPrivateIPv4(address) {
  const octets = String(address === undefined || address === null ? "" : address).split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return false;
  }
  const in10 = octets[0] === 10;
  const in172 = octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
  const in192 = octets[0] === 192 && octets[1] === 168;
  return in10 || in172 || in192;
}

// The /24 prefixes to sweep, most likely first. `interfaces` is a parameter so
// a test can inject a table; the default reads os.networkInterfaces().
function detectSubnets(interfaces) {
  const table = interfaces || os.networkInterfaces();
  const prefixes = [];
  const seen = new Set();
  for (const [name, addresses] of Object.entries(table || {})) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const address of addresses || []) {
      if (!address) continue;
      if (address.family !== "IPv4" && address.family !== 4) continue;
      if (address.internal) continue;
      if (!isPrivateIPv4(address.address)) continue;
      const prefix = String(address.address).replace(/\.\d+$/, "");
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      prefixes.push(prefix);
    }
  }
  if (prefixes.length) return prefixes;
  return FALLBACK_PREFIXES.filter((prefix) => !seen.has(prefix));
}

// "192.168.1" → ["192.168.1.1", …, "192.168.1.254"] (network and broadcast
// addresses are never devices).
function expandPrefix(prefix) {
  const base = String(prefix === undefined || prefix === null ? "" : prefix).trim().replace(/\.$/, "");
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(base)) return [];
  const octets = base.split(".").map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return [];
  const ips = [];
  for (let i = 1; i < 255; i++) ips.push(`${base}.${i}`);
  return ips;
}

// Walk the prefixes, probing `concurrency` addresses at a time. `probe(ip,
// timeoutMs)` resolves to a candidate object or null; a rejection is treated
// as "not a device" (a sweep must never die on one host).
async function sweep({
  prefixes,
  probe,
  timeoutMs = 1500,
  concurrency = PROBE_CONCURRENCY,
  budgetMs = 14000,
  skipIps = [],
  isStopped,
} = {}) {
  const deadline = Date.now() + Math.max(1, Number(budgetMs) || 0);
  const skip = new Set(skipIps || []);
  const size = Math.max(1, Math.min(64, Number(concurrency) || PROBE_CONCURRENCY));
  const found = [];
  const seen = new Set();

  for (const prefix of prefixes || []) {
    const ips = expandPrefix(prefix).filter((ip) => !skip.has(ip));
    for (let index = 0; index < ips.length; index += size) {
      if (isStopped && isStopped()) return found;
      if (Date.now() >= deadline) return found;
      const batch = ips.slice(index, index + size);
      const results = await Promise.all(
        batch.map((ip) => Promise.resolve().then(() => probe(ip, timeoutMs)).catch(() => null)),
      );
      for (const candidate of results) {
        if (!candidate || !candidate.ip || seen.has(candidate.ip)) continue;
        seen.add(candidate.ip);
        found.push(candidate);
      }
    }
  }
  return found;
}

module.exports = {
  detectSubnets,
  expandPrefix,
  isPrivateIPv4,
  sweep,
  FALLBACK_PREFIXES,
  PROBE_CONCURRENCY,
};
