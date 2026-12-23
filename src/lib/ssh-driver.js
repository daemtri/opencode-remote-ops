// Built-in SSH driver backed by ssh2: connection probe, exec, SFTP transfers and
// local port forwarding. Runs in the OpenCode server runtime (Bun) so the plugin
// does not depend on a system ssh/scp binary.

import crypto from "node:crypto";
import net from "node:net";
import ssh2 from "ssh2";

const MAX_CAPTURE_CHARS = 512 * 1024;

function errorMessage(error) {
  if (error && typeof error.message === "string" && error.message) return error.message;
  return String(error === undefined || error === null ? "SSH error" : error);
}

export function redactSshError(message, secrets = {}) {
  let text = String(message || "");
  for (const value of [secrets.password, secrets.privateKey, secrets.passphrase]) {
    if (typeof value === "string" && value.length >= 4) {
      text = text.split(value).join("[REDACTED]");
    }
  }
  return text;
}

function appendCapped(previous, chunk) {
  const next = String(previous || "") + String(chunk === undefined || chunk === null ? "" : chunk);
  if (next.length <= MAX_CAPTURE_CHARS) return next;
  return next.slice(0, MAX_CAPTURE_CHARS);
}

function parseHostKeyType(key) {
  if (!Buffer.isBuffer(key) || key.length < 4) return "";
  const length = key.readUInt32BE(0);
  if (length <= 0 || length > key.length - 4) return "";
  return key.subarray(4, 4 + length).toString("ascii");
}

export function knownHostsToken(host, port) {
  const value = String(host || "").trim().toLowerCase();
  const bracketed = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
  const portNumber = Number(port) || 22;
  return portNumber === 22 ? bracketed : `[${value}]:${portNumber}`;
}

function hostFieldMatches(field, token) {
  const raw = String(field || "");
  if (raw.startsWith("|1|")) {
    const parts = raw.split("|");
    if (parts.length !== 4) return false;
    try {
      const salt = Buffer.from(parts[2], "base64");
      const expected = Buffer.from(parts[3], "base64");
      const actual = crypto.createHmac("sha1", salt).update(token).digest();
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    } catch (e) {
      return false;
    }
  }
  return raw
    .split(",")
    .some((entry) => entry.trim().toLowerCase() === token.toLowerCase());
}

export function verifyHostKey(knownHosts, host, port, key) {
  if (!Buffer.isBuffer(key) || !key.length) {
    return { ok: false, error: "Empty host key" };
  }
  const token = knownHostsToken(host, port);
  const keyBase64 = key.toString("base64");
  const keyType = parseHostKeyType(key) || "ssh-rsa";
  let hostSeen = false;
  for (const line of String(knownHosts || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    if (!hostFieldMatches(parts[0], token)) continue;
    hostSeen = true;
    if (parts[1] === keyType && parts[2] === keyBase64) return { ok: true };
  }
  if (hostSeen) {
    return {
      ok: false,
      error: `Host key verification failed for ${token}: key mismatch`,
    };
  }
  return { ok: true, newLine: `${token} ${keyType} ${keyBase64}` };
}

export function createSshDriver(options = {}) {
  const Client = options.Client || (ssh2 && ssh2.Client);
  const createServer =
    options.createServer || ((listener) => net.createServer(listener));
  const active = new Map();
  const activeTransfers = new Map();
  const tunnels = new Map();
  let tunnelSeq = 0;

  function buildConnectConfig(input, timeoutMs, onHostKey) {
    const knownHosts = String(input.knownHosts || "");
    let hostError = "";
    const config = {
      host: String(input.host || "").trim(),
      port: Number(input.port) || 22,
      username: String(input.username || ""),
      readyTimeout: Math.max(1000, timeoutMs),
      keepaliveInterval: 15000,
      hostVerifier: (key) => {
        const verified = verifyHostKey(knownHosts, input.host, input.port, key);
        if (!verified.ok) {
          hostError = verified.error || "Host key verification failed";
          return false;
        }
        if (verified.newLine) onHostKey(verified.newLine);
        return true;
      },
    };
    if (input.password) {
      config.password = String(input.password);
    } else {
      config.privateKey = String(input.privateKey || "");
      if (input.passphrase) config.passphrase = String(input.passphrase);
    }
    return {
      config,
      getHostError: () => hostError,
    };
  }

  function withClient(input, run) {
    return new Promise((resolve) => {
      const requestId = String(input.requestId || "");
      const timeoutMs = Math.max(1, Number(input.timeoutSec) || 60) * 1000;
      let settled = false;
      let client = null;
      let timer = null;
      let hostKeyLine = "";
      let terminating = false;

      function finish(result) {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (requestId) active.delete(requestId);
        const output = { ...(result || {}), hostKeyLine };
        try {
          if (client) client.end();
        } catch (e) {
          // ignore
        }
        resolve(output);
      }

      function terminate(cancelled, timedOut) {
        if (settled) return;
        terminating = true;
        try {
          if (client) client.destroy();
        } catch (e) {
          // ignore
        }
        finish({ error: "", cancelled: cancelled === true, timedOut: timedOut === true });
      }

      timer = setTimeout(() => terminate(false, true), timeoutMs);
      if (requestId) {
        active.set(requestId, () => terminate(true, false));
      }
      try {
        client = new Client();
      } catch (e) {
        finish({ error: errorMessage(e) });
        return;
      }
      const built = buildConnectConfig(input, timeoutMs, (line) => {
        hostKeyLine = line;
      });
      const getHostError = built.getHostError;

      client.on("ready", () => {
        if (settled) return;
        try {
          run(client, finish, (error) => {
            if (getHostError()) finish({ error: getHostError() });
            else finish({ error: errorMessage(error) });
          });
        } catch (e) {
          finish({ error: errorMessage(e) });
        }
      });
      client.on("error", (error) => {
        if (settled || terminating) return;
        if (getHostError()) finish({ error: getHostError() });
        else finish({ error: errorMessage(error) });
      });
      client.on("close", () => {
        if (!settled && !terminating) {
          if (getHostError()) finish({ error: getHostError() });
          else finish({ error: "SSH connection closed" });
        }
      });
      try {
        client.connect(built.config);
      } catch (e) {
        finish({ error: errorMessage(e) });
      }
    });
  }

  async function probe(input) {
    const host = String(input.host || "").trim();
    if (!host || /[\s\x00-\x1f\x7f]/.test(host) || host.startsWith("-")) {
      return { ok: false, error: "Invalid SSH host" };
    }
    const result = await withClient(input, (client, finish) => finish({ error: "" }));
    if (result.cancelled) return { ok: false, error: "SSH probe cancelled", cancelled: true };
    if (result.timedOut) return { ok: false, error: "SSH probe timed out", timedOut: true };
    if (result.error) return { ok: false, error: result.error };
    return { ok: true, error: "", hostKeyLine: result.hostKeyLine || "" };
  }

  async function exec(input) {
    return withClient(input, (client, finish) => {
      let stdout = "";
      let stderr = "";
      let done = false;
      client.exec(String(input.command || ""), (error, stream) => {
        if (error) {
          finish({ error: errorMessage(error) });
          return;
        }
        if (done) return;
        stream.on("data", (chunk) => {
          stdout = appendCapped(stdout, chunk);
        });
        stream.on("stderr", (chunk) => {
          stderr = appendCapped(stderr, chunk);
        });
        stream.on("error", (streamError) => {
          if (done) return;
          done = true;
          finish({ error: errorMessage(streamError), stdout, stderr });
        });
        stream.on("close", (code) => {
          if (done) return;
          done = true;
          finish({
            stdout,
            stderr,
            exitCode: typeof code === "number" ? code : null,
            error: "",
          });
        });
      });
    });
  }

  async function transfer(input) {
    const direction = String(input.direction || "");
    const requestId = String(input.requestId || "");
    if (requestId) {
      activeTransfers.set(requestId, { transferred: 0, total: 0 });
    }
    try {
      return await withClient(input, (client, finish) => {
        client.sftp((error, sftp) => {
          if (error) {
            finish({ error: errorMessage(error) });
            return;
          }
          const done = (transferError) => {
            if (transferError) finish({ error: errorMessage(transferError) });
            else finish({ error: "" });
          };
          const options = {
            step: (transferred, _chunk, total) => {
              if (!requestId) return;
              const entry = activeTransfers.get(requestId);
              if (!entry) return;
              entry.transferred = Math.max(0, Number(transferred) || 0);
              entry.total = Math.max(0, Number(total) || 0);
            },
          };
          try {
            if (direction === "upload") {
              sftp.fastPut(
                String(input.localPath || ""),
                String(input.remotePath || ""),
                options,
                done
              );
            } else {
              sftp.fastGet(
                String(input.remotePath || ""),
                String(input.localPath || ""),
                options,
                done
              );
            }
          } catch (e) {
            finish({ error: errorMessage(e) });
          }
        });
      });
    } finally {
      if (requestId) activeTransfers.delete(requestId);
    }
  }

  function transferProgress(requestId) {
    const id = String(requestId || "");
    const entry = activeTransfers.get(id);
    if (!entry) return { ok: false, transferred: 0, total: 0 };
    return { ok: true, transferred: entry.transferred, total: entry.total };
  }

  function cancelAction(requestId) {
    const id = String(requestId || "");
    const cancel = active.get(id);
    if (!cancel) return false;
    try {
      cancel();
    } catch (e) {
      // ignore
    }
    return true;
  }

  function tunnelStart(input) {
    return new Promise((resolve) => {
      const requestId = String(input.requestId || "");
      const timeoutMs = Math.max(1, Number(input.timeoutSec) || 15) * 1000;
      let settled = false;
      let client = null;
      let server = null;
      let timer = null;
      let hostKeyLine = "";
      let tunnelId = "";

      function finish(result) {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (requestId) active.delete(requestId);
        resolve({ ...(result || {}), hostKeyLine });
      }

      function fail(message) {
        if (settled) return;
        try {
          if (server) server.close();
        } catch (e) {
          // ignore
        }
        try {
          if (client) client.destroy();
        } catch (e) {
          // ignore
        }
        finish({ ok: false, tunnelId: "", port: 0, error: message });
      }

      timer = setTimeout(() => fail("SSH tunnel timed out"), timeoutMs);
      if (requestId) active.set(requestId, () => fail("SSH tunnel cancelled"));
      try {
        client = new Client();
      } catch (e) {
        fail(errorMessage(e));
        return;
      }
      const built = buildConnectConfig(input, timeoutMs, (line) => {
        hostKeyLine = line;
      });
      const getHostError = built.getHostError;

      client.on("ready", () => {
        if (settled) return;
        try {
          server = createServer((socket) => {
            client.forwardOut(
              "127.0.0.1",
              socket.remotePort || 0,
              String(input.targetHost || ""),
              Number(input.targetPort) || 0,
              (error, stream) => {
                if (error) {
                  try {
                    socket.destroy();
                  } catch (e) {
                    // ignore
                  }
                  return;
                }
                socket.pipe(stream).pipe(socket);
                stream.on("error", () => socket.destroy());
                socket.on("error", () => socket.destroy());
              }
            );
          });
          server.on("error", () => {
            if (!settled) {
              fail("SSH tunnel server error");
              return;
            }
            const entry = tunnels.get(tunnelId);
            if (entry) {
              entry.status = "error";
              entry.error = "SSH tunnel server error";
            }
          });
          server.listen(0, "127.0.0.1", () => {
            if (settled) {
              try {
                server.close();
              } catch (e) {
                // ignore
              }
              return;
            }
            const address = server.address();
            const port = address && typeof address === "object" ? address.port : 0;
            tunnelId = `tunnel-${Date.now().toString(36)}-${++tunnelSeq}`;
            const entry = { client, server, status: "open", error: "" };
            tunnels.set(tunnelId, entry);
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (requestId) active.delete(requestId);
            client.on("error", (error) => {
              entry.status = "error";
              entry.error = errorMessage(error);
              try {
                server.close();
              } catch (e) {
                // ignore
              }
            });
            client.on("close", () => {
              entry.status = entry.status === "error" ? "error" : "closed";
              try {
                server.close();
              } catch (e) {
                // ignore
              }
            });
            finish({ ok: true, tunnelId, port, error: "", hostKeyLine });
          });
        } catch (e) {
          fail(errorMessage(e));
        }
      });
      client.on("error", (error) => {
        if (settled) return;
        fail(getHostError() || errorMessage(error));
      });
      client.on("close", () => {
        if (!settled) fail(getHostError() || "SSH connection closed");
      });
      try {
        client.connect(built.config);
      } catch (e) {
        fail(errorMessage(e));
      }
    });
  }

  function tunnelStop(tunnelId) {
    const id = String(tunnelId || "");
    const entry = tunnels.get(id);
    if (!entry) return false;
    tunnels.delete(id);
    try {
      entry.server.close();
    } catch (e) {
      // ignore
    }
    try {
      entry.client.end();
    } catch (e) {
      // ignore
    }
    try {
      entry.client.destroy();
    } catch (e) {
      // ignore
    }
    return true;
  }

  function tunnelStatus(tunnelId) {
    const id = String(tunnelId || "");
    const entry = tunnels.get(id);
    if (!entry) return { status: "closed", error: "" };
    return { status: entry.status || "closed", error: entry.error || "" };
  }

  function cancelAll() {
    for (const cancel of Array.from(active.values())) {
      try {
        cancel();
      } catch (e) {
        // ignore
      }
    }
    active.clear();
    for (const id of Array.from(tunnels.keys())) tunnelStop(id);
  }

  return {
    probe,
    exec,
    transfer,
    transferProgress,
    tunnelStart,
    tunnelStop,
    tunnelStatus,
    cancelAction,
    cancelAll,
  };
}
