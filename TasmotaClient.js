"use strict";

// TasmotaClient — the local HTTP transport for one Tasmota device.
//
// Tasmota exposes its command console over HTTP on port 80:
//   GET http://<ip>/cm?cmnd=Status%200        (all status sub-responses)
//   GET http://<ip>/cm?cmnd=Power1%20ON       (a command)
//   GET http://<ip>/cm?user=admin&password=x&cmnd=Power1%20ON   (web password set)
//
// Spaces and `;` in a command must be percent-encoded
// (https://tasmota.github.io/docs/Commands/#with-web-requests). With a web
// password configured (the `WebPassword` command) Tasmota accepts the
// documented `user=`/`password=` query pair; the default username is `admin`.
//
// HTTP goes through ./http (node:http), not the global fetch: undici costs
// ~13 MiB RSS per plugin process — see the create-plugin skill.

const { httpFetch } = require("./http");

const DEFAULT_TIMEOUT_MS = 4000;
const REQUEST_TIMEOUT_MS = 4000;

// "192.168.1.50", "http://192.168.1.50/", "tasmota-1a2b.local" → a URL base.
function normalizeBase(host) {
  let value = String(host === undefined || host === null ? "" : host).trim();
  if (!value) return "";
  value = value.replace(/^https?:\/\//i, "");
  value = value.replace(/[/?#].*$/, "");
  value = value.replace(/\s+/g, "");
  if (!value) return "";
  return `http://${value}`;
}

function normalizeAuth(config) {
  const source = config && typeof config === "object" ? config : {};
  const username = String(source.username === undefined || source.username === null ? "" : source.username).trim() || "admin";
  const password = source.password === undefined || source.password === null ? "" : String(source.password);
  return { username, password };
}

// The documented Tasmota command URL. `encodeURIComponent` turns the space in
// "Power1 ON" into %20 and the `;` of a Backlog into %3B.
function commandUrl(host, command, auth) {
  const base = normalizeBase(host);
  const params = [];
  if (auth && auth.password) {
    params.push(`user=${encodeURIComponent(auth.username || "admin")}`);
    params.push(`password=${encodeURIComponent(auth.password)}`);
  }
  params.push(`cmnd=${encodeURIComponent(String(command))}`);
  return `${base}/cm?${params.join("&")}`;
}

function httpError(status, what) {
  if (status === 401) {
    return new Error("HTTP 401 — the device has a web password; set it in the plugin settings");
  }
  if (status === 403) return new Error(`HTTP 403 from ${what}`);
  return new Error(`HTTP ${status} from ${what}`);
}

function createTransport(config) {
  const auth = normalizeAuth(config);

  async function request(host, command, timeoutMs) {
    const url = commandUrl(host, command, auth);
    const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
    let res;
    try {
      res = await httpFetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      throw new Error(message === "The operation was aborted" ? "timed out" : message);
    }
    if (!res.ok) {
      // Drain the body so the socket is released, then report the status.
      try {
        await res.json();
      } catch (_) {
        // The error page is not JSON; nothing to read.
      }
      throw httpError(res.status, host);
    }
    return res.json();
  }

  return {
    // `Status 0` is the whole status document (sub-responses 1..11).
    async fetchStatus(host, timeoutMs) {
      return request(host, "Status 0", timeoutMs);
    },
    // Any Tasmota console command ("Power1 ON", "Dimmer 40", "Status 5").
    // A reply that is not JSON is tolerated — the command itself succeeded.
    async command(host, command, timeoutMs) {
      try {
        return await request(host, command, timeoutMs);
      } catch (err) {
        if (/^(HTTP \d+|timed out)/.test(err.message)) throw err;
        return {};
      }
    },
  };
}

module.exports = {
  createTransport,
  normalizeBase,
  normalizeAuth,
  commandUrl,
  REQUEST_TIMEOUT_MS,
};
