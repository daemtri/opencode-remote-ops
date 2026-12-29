// Queue of remote operations requested by server tools and executed by the
// desktop window half. The window half claims jobs by polling.

const ACTIONS = new Set([
  "ssh_exec",
  "ssh_upload",
  "ssh_download",
  "db_query",
  "db_schema",
  "db_export",
  "db_import",
  "redis_command",
  "list_connections",
  "add_connection",
  "update_connection",
  "s3_list",
  "s3_stat",
  "s3_read",
  "s3_write",
  "s3_delete",
  "s3_presign",
]);

// Actions that do not target a connection and can be claimed even when nothing
// is connected (remote_list_connections only reports saved connection metadata).
const GLOBAL_ACTIONS = new Set(["list_connections", "add_connection", "update_connection"]);

// How long a job waits for a window that has its connection open before it is
// failed with a clear "not connected" error. Keeps the AI from hanging when the
// panel is not connected while still allowing a window that just opened (or
// reconnected its RPC loop) to claim it. The GUI half polls every ~300ms.
export const UNCONNECTED_GRACE_MS = 2500;

export function createJobStore() {
  const storeToken = Math.random().toString(36).slice(2, 8);
  let counter = 0;
  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Set<string>} */
  const cancelledIds = new Set();

  function add(input) {
    const action = input && input.action;
    if (!ACTIONS.has(action)) throw new Error(`Unsupported job action: ${String(action)}`);
    const id = `job-${Date.now().toString(36)}-${storeToken}-${++counter}`;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Avoid unhandled rejection warnings when callers attach later.
    promise.catch(() => {});
    const job = {
      id,
      action,
      connectionId: String(input.connectionId ?? ""),
      payload: input.payload && typeof input.payload === "object" ? input.payload : {},
      needsConfirm: input.needsConfirm === true,
      meta: input.meta && typeof input.meta === "object" ? input.meta : {},
      createdAt: Date.now(),
      claimedBy: null,
      settled: false,
      promise,
      resolve,
      reject,
    };
    pending.set(id, job);
    return job;
  }

  function poll(clientId, runningIds, connectedIds) {
    const cid = String(clientId || "window");
    const connected = Array.isArray(connectedIds) ? new Set(connectedIds.map(String)) : null;
    const requests = [];
    const now = Date.now();
    for (const job of pending.values()) {
      if (job.claimedBy !== null) continue;
      if (connected && !GLOBAL_ACTIONS.has(job.action)) {
        if (!connected.has(job.connectionId)) {
          if (now - job.createdAt > UNCONNECTED_GRACE_MS) {
            pending.delete(job.id);
            job.settled = true;
            job.reject(
              new Error(
                `连接 "${job.connectionId}" 不存在或未就绪：请在右侧面板中确认已保存该连接（执行时会自动连接）。`
              )
            );
          }
          continue;
        }
      }
      job.claimedBy = cid;
      requests.push({
        id: job.id,
        action: job.action,
        connectionId: job.connectionId,
        payload: job.payload,
        needsConfirm: job.needsConfirm,
        meta: job.meta,
      });
    }
    const cancelled = [];
    if (Array.isArray(runningIds)) {
      for (const raw of runningIds) {
        const id = String(raw);
        if (cancelledIds.has(id)) {
          cancelled.push(id);
          cancelledIds.delete(id);
        }
      }
    }
    return { requests, cancelled };
  }

  function complete(id, result) {
    const job = pending.get(id);
    if (!job || job.settled) return false;
    job.settled = true;
    pending.delete(id);
    cancelledIds.delete(id);
    job.resolve(result);
    return true;
  }

  function cancel(id, reason = "cancelled") {
    const job = pending.get(id);
    if (!job || job.settled) return false;
    job.settled = true;
    pending.delete(id);
    // Only a job already claimed by a runner needs a cancellation signal;
    // pending unclaimed jobs die with the rejected promise.
    if (job.claimedBy !== null) cancelledIds.add(id);
    job.reject(new Error(reason));
    return true;
  }

  function has(id) {
    return pending.has(id);
  }

  function clear() {
    for (const job of pending.values()) {
      job.settled = true;
      job.reject(new Error("plugin unloaded"));
    }
    pending.clear();
    cancelledIds.clear();
  }

  return { add, poll, complete, cancel, has, clear };
}
