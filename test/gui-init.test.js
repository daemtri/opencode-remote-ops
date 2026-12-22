import test from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function createSignal() {
  const listeners = [];
  let version = 0;
  return {
    Version() {
      return version;
    },
    Connect(cb) {
      listeners.push(cb);
      return {
        Connected: true,
        Disconnect() {
          const index = listeners.indexOf(cb);
          if (index >= 0) listeners.splice(index, 1);
        },
      };
    },
    Once(cb) {
      const conn = this.Connect((...args) => {
        conn.Disconnect();
        cb(...args);
      });
      return conn;
    },
    Wait() {
      return new Promise((resolve) => this.Once((...args) => resolve(args)));
    },
    Fire(...args) {
      version += 1;
      for (const cb of listeners.slice()) cb(...args);
    },
  };
}

function makeUiNode(type, props, children) {
  return { type, props: props || {}, children: Array.isArray(children) ? children : [] };
}

const mockUi = {
  frame(props, children) {
    return makeUiNode("frame", props, children);
  },
  row(props, children) {
    return makeUiNode("row", props, children);
  },
  col(props, children) {
    return makeUiNode("col", props, children);
  },
  box(props, children) {
    return makeUiNode("box", props, children);
  },
  spacer(props) {
    return makeUiNode("spacer", props, []);
  },
  text(content, props) {
    return { type: "text", props: props || {}, children: [], content: String(content) };
  },
  icon(name, props) {
    return makeUiNode("icon", { ...(props || {}), name }, []);
  },
  button(props) {
    return makeUiNode("button", props, []);
  },
  iconButton(props) {
    return makeUiNode("iconButton", props, []);
  },
  switch(props) {
    return makeUiNode("switch", props, []);
  },
  field(props) {
    return makeUiNode("field", props, []);
  },
  select(props) {
    return makeUiNode("select", props, []);
  },
  loader(props) {
    return makeUiNode("loader", props, []);
  },
  badge(props) {
    return makeUiNode("badge", props, []);
  },
  each(items, key, version, build) {
    return items.map((item, index) => build(item, index));
  },
};

function loadInit() {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "@opencode/plugin") {
      return { defineWindow: (setup) => setup, defineApp: (setup) => setup };
    }
    if (request === "@opencode/ui") return mockUi;
    return original.apply(this, arguments);
  };
  try {
    return require("../gui/init.js");
  } finally {
    Module._load = original;
  }
}

const setupWindow = loadInit();

function createInitHost(options = {}) {
  const host = {
    setRoute(route) {
      currentRoute = route;
      routeChanged.Fire(route);
    },
    snapshot: null,
    generation: 0,
    requests: [],
    confirmCalls: [],
    confirmQueue: [],
    dialogOpens: [],
    dialogCloses: 0,
    toasts: [],
    panelToggles: [],
    timers: new Set(),
  };
  const liveChanged = createSignal();
  const live = {
    State() {
      return host.snapshot ? "active" : "pending";
    },
    Get() {
      return host.snapshot;
    },
    Generation() {
      return host.generation;
    },
    Changed: liveChanged,
  };
  host.setSnapshot = (snapshot) => {
    host.snapshot = snapshot;
    host.generation += 1;
    liveChanged.Fire("active");
  };
  const task = {
    spawn(cb, ...args) {
      Promise.resolve()
        .then(() => cb(...args))
        .catch(() => {});
      return { cancel() {} };
    },
    defer(cb, ...args) {
      return task.delay(0, cb, ...args);
    },
    delay(seconds, cb, ...args) {
      const timer = setTimeout(() => {
        host.timers.delete(timer);
        cb(...args);
      }, Math.max(0, Math.round((Number(seconds) || 0) * 1000)));
      host.timers.add(timer);
      return {
        cancel() {
          clearTimeout(timer);
          host.timers.delete(timer);
        },
      };
    },
    wait(seconds) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          host.timers.delete(timer);
          resolve(seconds || 0);
        }, Math.max(0, Math.round((Number(seconds) || 0) * 1000)));
        host.timers.add(timer);
      });
    },
    cancel() {},
  };
  host.task = task;

  function createEditor(initial) {
    let text = initial || "";
    let version = 0;
    const changed = createSignal();
    const submitted = createSignal();
    return {
      Text() {
        return text;
      },
      SetText(value) {
        text = value === undefined || value === null ? "" : String(value);
        version += 1;
        changed.Fire(text);
      },
      Version() {
        return version;
      },
      Focus() {
        version += 1;
      },
      Changed: changed,
      Submitted: submitted,
    };
  }

  const routeChanged = createSignal();
  let currentRoute = options.route || null;
  const services = {
    Contracts: {
      Use() {
        return live;
      },
    },
    App: {
      Route() {
        return currentRoute;
      },
      RouteChanged: routeChanged,
    },
    Dialog: {
      Open(id, data) {
        host.dialogOpens.push({ id, data });
      },
      Close() {
        host.dialogCloses += 1;
      },
      IsOpen(id) {
        return host.dialogOpens.length > 0 && host.dialogOpens[host.dialogOpens.length - 1].id === id;
      },
      ConfirmAsync(opts) {
        host.confirmCalls.push(opts);
        const answer = host.confirmQueue.shift();
        return Promise.resolve(answer === undefined ? true : answer);
      },
    },
    Toast: {
      Error(title, description) {
        host.toasts.push(["error", title, description]);
      },
      Info(title, description) {
        host.toasts.push(["info", title, description]);
      },
      Success(title, description) {
        host.toasts.push(["success", title, description]);
      },
    },
    Layout: {
      TogglePanel(id) {
        host.panelToggles.push(id);
      },
    },
  };

  host.ctx = {
    GetService(name) {
      return services[name];
    },
    CreateSignal: () => createSignal(),
    CreateEditor: (initial) => createEditor(initial),
    AddPanel(spec) {
      host.panel = spec;
    },
    AddDialog(spec) {
      host.dialog = spec;
    },
    AddCommand(spec) {
      host.command = spec;
    },
    Disposing: createSignal(),
    FocusChanged: createSignal(),
  };
  host.dispose = () => {
    for (const timer of host.timers) clearTimeout(timer);
    host.timers.clear();
  };
  return host;
}

function makeSnapshot(host, overrides = {}) {
  const snapshot = {
    revision: 1,
    connections: [],
    operations: [],
    pendingConfirms: [],
    settings: { saveOutputSummary: false },
    secretsAvailable: true,
    notice: null,
    auditCount: 0,
    request(kind, payload) {
      host.requests.push({ kind, payload });
    },
    ...overrides,
  };
  return snapshot;
}

const memoLog = [];

const view = {
  dark: false,
  reducedMotion: false,
  Memo(key, version, build) {
    memoLog.push({ key, version });
    return build();
  },
  Handler(fn) {
    return fn;
  },
};

function allNodes(node, out = []) {
  if (!node || typeof node !== "object") return out;
  out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) allNodes(child, out);
  }
  return out;
}

function nodeText(node) {
  const parts = [];
  if (node && typeof node.content === "string") parts.push(node.content);
  if (node && Array.isArray(node.children)) {
    for (const child of node.children) {
      if (typeof child === "string" || typeof child === "number") parts.push(String(child));
      else parts.push(nodeText(child));
    }
  }
  return parts.join(" ");
}

function findByKey(root, key) {
  return allNodes(root).find((node) => node.props && node.props.key === key) || null;
}

function findByType(root, type) {
  return allNodes(root).find((node) => node.type === type) || null;
}

function findByText(root, text) {
  return allNodes(root).find((node) => node.type === "text" && node.content.includes(text)) || null;
}

function findCardWithText(root, text) {
  return (
    allNodes(root).find(
      (node) => node.props && typeof node.props.onPress === "function" && nodeText(node).includes(text)
    ) || null
  );
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

function startWindow(snapshot, options) {
  const host = createInitHost(options);
  const previousTask = globalThis.task;
  globalThis.task = host.task;
  setupWindow(host.ctx);
  const snap = typeof snapshot === "function" ? snapshot(host) : makeSnapshot(host, snapshot || {});
  host.setSnapshot(snap);
  host.restoreTask = () => {
    globalThis.task = previousTask;
  };
  return host;
}

function cleanupWindow(host) {
  host.dispose();
  if (host.restoreTask) host.restoreTask();
}

const sshConnection = {
  id: "c1",
  name: "prod-web",
  kind: "ssh",
  readOnly: false,
  host: "10.0.0.5",
  port: 22,
  username: "deploy",
  auth: "key",
  sshKeyChunks: 1,
  sshTunnel: "",
  dbHost: "",
  dbPort: 0,
  dbName: "",
  dbUser: "",
  status: "disconnected",
  connected: false,
  error: "",
  target: "deploy@10.0.0.5:22",
};

test("window registers panel, dialog and command and renders connection cards", async () => {
  const host = startWindow({ connections: [sshConnection], auditCount: 2 });
  try {
    assert.equal(host.panel.id, "remote-ops");
    assert.equal(host.dialog.id, "remote-ops-connection");
    assert.equal(host.command.id, "open");
    host.command.run();
    assert.deepEqual(host.panelToggles, ["remote-ops"]);

    const tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws/a",
      width: 540,
      height: 800,
      active: true,
    });
    assert.ok(findByText(tree, "远程操作"));
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "deploy@10.0.0.5:22"));
    assert.equal(findByKey(tree, "c1-connect"), null);
    assert.equal(findByKey(tree, "c1-disconnect"), null);
    assert.ok(findByKey(tree, "c1-edit"));
    assert.ok(findByKey(tree, "c1-delete"));
    assert.ok(findByText(tree, "未连接（AI 操作时自动连接）"));
    assert.ok(findByText(tree, "审计 2 条"));
    await flush();
    assert.ok(host.requests.some((r) => r.kind === "watchDirectory" && r.payload.directory === "/ws/a"));
  } finally {
    cleanupWindow(host);
  }
});

test("window reports its routed directory to the app half without the panel being open", async () => {
  const host = startWindow(null, { route: { kind: "draft", directory: "/ws/route-a" } });
  try {
    await flush();
    const countRouteA = () =>
      host.requests.filter((r) => r.kind === "watchDirectory" && r.payload.directory === "/ws/route-a").length;
    assert.ok(countRouteA() > 0, JSON.stringify(host.requests));
    const firstCount = countRouteA();
    host.setSnapshot(makeSnapshot(host, {}));
    await flush();
    assert.equal(countRouteA(), firstCount);
    host.setRoute({ kind: "session", directory: "/ws/route-b" });
    await flush();
    assert.ok(host.requests.some((r) => r.kind === "watchDirectory" && r.payload.directory === "/ws/route-b"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection dialog creates, validates and edits connections with blank secrets", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    const tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    const newButton = findByKey(tree, "remote-ops-new");
    newButton.props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens.length, 1);
    assert.equal(host.dialogOpens[0].id, "remote-ops-connection");

    let dialogTree = host.dialog.render(view, {});
    assert.ok(findByText(dialogTree, "新建连接"));
    assert.ok(findByKey(dialogTree, "form-name"));

    // validation failure keeps dialog open and shows an error
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.length, 0);
    dialogTree = host.dialog.render(view, {});
    assert.ok(findByText(dialogTree, "错误："));
    assert.ok(findByKey(dialogTree, "form-error"));

    const fields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;

    // The dialog memo version must include Editor.Version(), which changes on
    // focus/selection too; otherwise clicking a field in Desktop cannot focus it.
    memoLog.length = 0;
    host.dialog.render(view, {});
    const beforeFocus = memoLog.find((m) => m.key === "remote-ops-connection-dialog").version;
    editorFor("form-name").Focus();
    memoLog.length = 0;
    host.dialog.render(view, {});
    const afterFocus = memoLog.find((m) => m.key === "remote-ops-connection-dialog").version;
    assert.notEqual(afterFocus, beforeFocus);

    editorFor("form-name").SetText("new-ssh");
    editorFor("form-host").SetText("10.0.0.9");
    editorFor("form-username").SetText("root");
    editorFor("form-sshkey").SetText("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    dialogTree = host.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.name, "new-ssh");
    assert.equal(saves[0].payload.host, "10.0.0.9");
    assert.equal(saves[0].payload.username, "root");
    assert.equal(saves[0].payload.kind, "ssh");
    assert.match(saves[0].payload.sshKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(host.dialogCloses, 1);

    // edit: existing fields are filled, secrets stay blank and show a placeholder
    const panelTree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    findByKey(panelTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = host.dialog.render(view, {});
    assert.ok(findByText(dialogTree, "编辑连接"));
    const editFields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editEditor = (key) => editFields.find((f) => f.props.key === key).props.editor;
    assert.equal(editEditor("form-name").Text(), "prod-web");
    assert.equal(editEditor("form-host").Text(), "10.0.0.5");
    assert.equal(editEditor("form-port").Text(), "22");
    assert.equal(editEditor("form-sshkey").Text(), "");
    const keyField = editFields.find((f) => f.props.key === "form-sshkey");
    assert.match(keyField.props.placeholder, /已保存，留空保持不变/);
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const editSaves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(editSaves.length, 2);
    assert.equal(editSaves[1].payload.id, "c1");
    assert.equal(editSaves[1].payload.sshKey, "");
    assert.equal(editSaves[1].payload.sshPassphrase, "");
  } finally {
    cleanupWindow(host);
  }
});

test("confirmation pump prompts once per pending write job and sends the answer", async () => {
  const host = startWindow({
    connections: [sshConnection],
    pendingConfirms: [
      {
        jobId: "job-1",
        connectionId: "c1",
        connectionName: "prod-web",
        kind: "ssh",
        action: "ssh_exec",
        summary: "ssh: rm -rf /tmp/x",
      },
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.confirmCalls.length, 1);
    assert.equal(host.confirmCalls[0].title, "确认远程写操作");
    assert.match(host.confirmCalls[0].body, /prod-web/);
    assert.match(host.confirmCalls[0].body, /rm -rf \/tmp\/x/);
    assert.equal(host.confirmCalls[0].destructive, true);
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-1", allow: true } },
    ]);

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingConfirms: [
          {
            jobId: "job-1",
            connectionId: "c1",
            connectionName: "prod-web",
            kind: "ssh",
            action: "ssh_exec",
            summary: "ssh: rm -rf /tmp/x",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.confirmCalls.length, 1);

    host.confirmQueue.push(false);
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingConfirms: [
          {
            jobId: "job-2",
            connectionId: "c1",
            connectionName: "prod-web",
            kind: "mysql",
            action: "db_query",
            summary: "sql: DELETE FROM users",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(host.confirmCalls.length, 2);
    const confirms = host.requests.filter((r) => r.kind === "confirm");
    assert.deepEqual(confirms[confirms.length - 1], {
      kind: "confirm",
      payload: { jobId: "job-2", allow: false },
    });
  } finally {
    cleanupWindow(host);
  }
});

test("panel filters operations, expands output and sends card/footer actions", async () => {
  const operations = [
    {
      id: "job-a",
      ts: Date.now(),
      connectionId: "c1",
      connectionName: "prod-web",
      kind: "ssh",
      tool: "ssh_exec",
      summary: "ssh: ls -la",
      readOnly: true,
      write: false,
      needsConfirm: false,
      status: "ok",
      exitCode: 0,
      durationMs: 12,
      error: "",
      output: "hello-output",
    },
    {
      id: "job-b",
      ts: Date.now(),
      connectionId: "c1",
      connectionName: "prod-web",
      kind: "ssh",
      tool: "ssh_exec",
      summary: "ssh: rm -rf /tmp/y",
      readOnly: false,
      write: true,
      needsConfirm: true,
      status: "error",
      exitCode: 1,
      durationMs: 1200,
      error: "boom-error",
      output: "bad-output",
    },
  ];
  const host = startWindow({
    connections: [{ ...sshConnection, status: "connected", connected: true }],
    operations,
    auditCount: 2,
    settings: { saveOutputSummary: false },
  });
  try {
    let tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    assert.ok(findByText(tree, "ssh: ls -la"));
    assert.ok(findByText(tree, "ssh: rm -rf /tmp/y"));
    assert.ok(findByText(tree, "hello-output") === null);

    const card = findCardWithText(tree, "ssh: ls -la");
    assert.ok(card);
    card.props.onPress({ kind: "press" });
    tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    assert.ok(findByText(tree, "hello-output"));

    const onlyWrite = findByKey(tree, "ops-only-write");
    onlyWrite.props.onChange({ checked: true });
    tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    assert.equal(findByText(tree, "ssh: ls -la"), null);
    assert.ok(findByText(tree, "ssh: rm -rf /tmp/y"));

    findByKey(tree, "remote-ops-summary-switch").props.onChange({ checked: true });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings"), [
      { kind: "updateSettings", payload: { saveOutputSummary: true } },
    ]);
    findByKey(tree, "ops-clear").props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "clearDisplay"));

    assert.equal(findByKey(tree, "c1-connect"), null);
    assert.equal(host.requests.some((r) => r.kind === "connect" || r.kind === "disconnect"), false);

    host.confirmQueue.push(true);
    findByKey(tree, "c1-delete").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /删除连接/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "deleteConnection" && r.payload.id === "c1"));
  } finally {
    cleanupWindow(host);
  }
});

test("panel shows secrets warning and dismissible notice", async () => {
  const host = startWindow({
    secretsAvailable: false,
    notice: { id: 7, level: "error", text: "保存连接失败：系统凭据库写入失败" },
  });
  try {
    const tree = host.panel.render(view, {
      sessionId: "s1",
      directory: "/ws",
      width: 540,
      height: 800,
      active: true,
    });
    assert.ok(findByText(tree, "系统凭据库不可用"));
    assert.ok(findByText(tree, "保存连接失败"));
    const close = findByKey(tree, "notice-close");
    assert.ok(close);
    close.props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "clearNotice"));
    const clearAudit = findByKey(tree, "remote-ops-clear-audit");
    assert.equal(clearAudit.props.disabled, true);
  } finally {
    cleanupWindow(host);
  }
});
