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
  divider(props) {
    return makeUiNode("divider", props, []);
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
  checkbox(props) {
    return makeUiNode("checkbox", props, []);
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
    openDialogId: "",
    toasts: [],
    panelToggles: [],
    timers: new Set(),
    dialogs: {},
    commands: {},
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
        host.openDialogId = id;
      },
      Close() {
        host.dialogCloses += 1;
        host.openDialogId = "";
      },
      IsOpen(id) {
        return host.openDialogId === id;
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
      host.dialogs[spec.id] = spec;
      host.dialog = spec;
    },
    AddCommand(spec) {
      host.commands[spec.id] = spec;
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

function findAllByType(root, type) {
  return allNodes(root).filter((node) => node.type === type);
}

function findByText(root, text) {
  return allNodes(root).find((node) => node.type === "text" && node.content.includes(text)) || null;
}

function findPressableWithText(root, text) {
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

const panelProps = {
  sessionId: "s1",
  directory: "/ws",
  width: 540,
  height: 800,
  active: true,
};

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

const dbConnection = {
  id: "c2",
  name: "app-db",
  kind: "mysql",
  readOnly: true,
  host: "",
  port: 0,
  username: "",
  auth: "",
  sshKeyChunks: 0,
  sshTunnel: "",
  dbHost: "127.0.0.1",
  dbPort: 3306,
  dbName: "app",
  dbUser: "app",
  status: "connected",
  connected: true,
  error: "",
  target: "app@127.0.0.1:3306/app",
};

function makeOperation(overrides = {}) {
  return {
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
    ...overrides,
  };
}

test("panel is an operations console: compact header, no connection config, no connect buttons", async () => {
  const host = startWindow({
    connections: [sshConnection, dbConnection],
    auditCount: 2,
  });
  try {
    assert.equal(host.panel.id, "remote-ops");
    assert.equal(host.dialogs["remote-ops-connections"].id, "remote-ops-connections");
    assert.equal(host.dialogs["remote-ops-settings"].id, "remote-ops-settings");
    assert.equal(host.commands.open.id, "open");
    assert.equal(host.commands.connections.id, "connections");
    host.commands.open.run();
    assert.deepEqual(host.panelToggles, ["remote-ops"]);

    const tree = host.panel.render(view, { ...panelProps, directory: "/ws/a" });

    // header: title, glanceable status summary and the single entry point
    assert.ok(findByText(tree, "远程操作"));
    assert.ok(findByKey(tree, "remote-ops-open-connections"));
    assert.ok(findByText(tree, "1 已连接"));
    assert.ok(findByText(tree, "1 未连接"));

    // connection configuration is not laid out on the main panel
    assert.equal(findByText(tree, "prod-web"), null);
    assert.equal(findByText(tree, "deploy@10.0.0.5:22"), null);
    assert.equal(findAllByType(tree, "field").length, 0);
    assert.equal(findByKey(tree, "c1-edit"), null);
    assert.equal(findByKey(tree, "c1-delete"), null);

    // no manual connect/disconnect anywhere
    assert.equal(findByKey(tree, "c1-connect"), null);
    assert.equal(findByKey(tree, "c1-disconnect"), null);
    assert.equal(findByKey(tree, "remote-ops-new"), null);

    // empty stream state and the slim footer
    assert.ok(findByText(tree, "暂无远程操作"));
    assert.ok(findByKey(tree, "remote-ops-open-settings"));
    assert.ok(findByText(tree, "审计 2 条"));

    await flush();
    assert.ok(host.requests.some((r) => r.kind === "watchDirectory" && r.payload.directory === "/ws/a"));
    assert.equal(
      host.requests.some((r) => r.kind === "connect" || r.kind === "disconnect"),
      false
    );

    // the palette command opens the manager without touching the panel
    host.commands.connections.run();
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connections");
    assert.deepEqual(host.panelToggles, ["remote-ops"]);
  } finally {
    cleanupWindow(host);
  }
});

test("connection manager dialog lists connections and keeps edit/delete out of the panel", async () => {
  const host = startWindow({
    connections: [sshConnection, dbConnection],
    auditCount: 0,
  });
  try {
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens.length, 1);
    assert.equal(host.dialogOpens[0].id, "remote-ops-connections");

    const dialog = host.dialogs["remote-ops-connections"];
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "连接管理"));
    assert.equal(findByText(dialogTree, "AI 调用工具时自动连接"), null);
    assert.equal(findByText(dialogTree, "写操作每次都要人工确认"), null);
    assert.ok(findByText(dialogTree, "prod-web"));
    assert.ok(findByText(dialogTree, "deploy@10.0.0.5:22"));
    assert.ok(findByText(dialogTree, "未连接"));
    assert.equal(findByText(dialogTree, "AI 操作时自动连接"), null);
    assert.ok(findByText(dialogTree, "app-db"));
    assert.ok(findByText(dialogTree, "已连接"));
    assert.equal(findByText(dialogTree, "可供 AI 操作"), null);
    assert.ok(findByKey(dialogTree, "c2-readonly"));
    assert.ok(findByText(dialogTree, "2 个连接"));

    // edit / delete live in the dialog, and there is still no connect button
    assert.ok(findByKey(dialogTree, "c1-edit"));
    assert.ok(findByKey(dialogTree, "c1-delete"));
    assert.equal(findByKey(dialogTree, "c1-connect"), null);
    assert.equal(findByKey(dialogTree, "c1-disconnect"), null);

    // deleting asks for confirmation and then asks the app half
    host.confirmQueue.push(true);
    findByKey(dialogTree, "c1-delete").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /删除连接/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "deleteConnection" && r.payload.id === "c1"));

    // a refused delete sends nothing
    const before = host.requests.filter((r) => r.kind === "deleteConnection").length;
    host.confirmQueue.push(false);
    findByKey(dialogTree, "c2-delete").props.onPress({ kind: "press" });
    await flush();
    assert.equal(host.requests.filter((r) => r.kind === "deleteConnection").length, before);

    // the close button of the dialog header closes it
    findByKey(dialogTree, "manager-close").props.onPress({ kind: "press" });
    assert.equal(host.dialogCloses, 1);

    // no connections: the dialog shows its own empty state with a create action
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "还没有连接"));
    assert.ok(findByKey(dialogTree, "conn-empty-new"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection form inside the manager creates, validates and edits connections", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });

    // list -> new connection form
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "新建连接"));
    assert.ok(findByKey(dialogTree, "form-name"));
    assert.equal(host.dialogOpens.length, 1, "switching views must not reopen the dialog");
    assert.ok(host.requests.some((r) => r.kind === "refreshClients"));

    // validation failure keeps the form and shows an error
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 0);
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "错误："));
    assert.ok(findByKey(dialogTree, "form-error"));

    const fields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;

    // The dialog memo version must include Editor.Version(), which changes on
    // focus/selection too; otherwise clicking a field in Desktop cannot focus it.
    memoLog.length = 0;
    dialog.render(view, {});
    const beforeFocus = memoLog.find((m) => m.key === "remote-ops-connections-dialog").version;
    editorFor("form-name").Focus();
    memoLog.length = 0;
    dialog.render(view, {});
    const afterFocus = memoLog.find((m) => m.key === "remote-ops-connections-dialog").version;
    assert.notEqual(afterFocus, beforeFocus);

    editorFor("form-name").SetText("new-ssh");
    editorFor("form-host").SetText("10.0.0.9");
    editorFor("form-username").SetText("root");
    editorFor("form-sshkey").SetText("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.name, "new-ssh");
    assert.equal(saves[0].payload.host, "10.0.0.9");
    assert.equal(saves[0].payload.username, "root");
    assert.equal(saves[0].payload.kind, "ssh");
    assert.match(saves[0].payload.sshKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(host.dialogCloses, 0, "saving returns to the list instead of closing");

    // back on the list view
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "连接管理"));
    assert.equal(findByKey(dialogTree, "form-name"), null);

    // edit: existing fields are filled, secrets stay blank and show a placeholder
    findByKey(dialogTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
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

    // "返回列表" leaves the form without saving
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "连接管理"));
    findByKey(dialogTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "编辑连接"));
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "连接管理"));
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 2);
  } finally {
    cleanupWindow(host);
  }
});

test("connection form rejects same-kind duplicate names and allows other kinds", async () => {
  const host = startWindow({ connections: [sshConnection, dbConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    const fill = (dialogTree, values) => {
      const fields = allNodes(dialogTree).filter((node) => node.type === "field");
      for (const [key, value] of Object.entries(values)) {
        fields.find((f) => f.props.key === key).props.editor.SetText(value);
      }
    };

    // Duplicate SSH name is rejected in the form.
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    fill(dialogTree, {
      "form-name": "prod-web",
      "form-host": "10.0.0.9",
      "form-username": "root",
      "form-sshkey": "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.match(nodeText(findByKey(dialogTree, "form-error")), /同名/);
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 0);

    // Unique name saves.
    const fieldsNow = () => allNodes(dialog.render(view, {})).filter((n) => n.type === "field");
    fieldsNow().find((f) => f.props.key === "form-name").props.editor.SetText("new-ssh");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 1);

    // Same name under another kind (mysql) is allowed.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-kind").props.onChange({ value: "mysql" });
    dialogTree = dialog.render(view, {});
    fill(dialogTree, {
      "form-name": "prod-web",
      "form-dbhost": "db.local",
      "form-dbname": "app",
      "form-dbuser": "root",
      "form-dbpassword": "pw",
    });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 2);
    assert.equal(saves[1].payload.kind, "mysql");
    assert.equal(saves[1].payload.name, "prod-web");

    // Duplicate existing mysql name is rejected.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-kind").props.onChange({ value: "mysql" });
    dialogTree = dialog.render(view, {});
    fill(dialogTree, {
      "form-name": "app-db",
      "form-dbhost": "db2.local",
      "form-dbname": "app2",
      "form-dbuser": "root",
      "form-dbpassword": "pw",
    });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.match(nodeText(findByKey(dialogTree, "form-error")), /同名/);
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 2);
  } finally {
    cleanupWindow(host);
  }
});

test("database form exposes driver choice, builtin/client status and optional MySQL install", async () => {
  const drivers = {
    checked: true,
    builtin: true,
    mysql: true,
    postgres: true,
    runtime: "bun",
    version: "1.4.4",
  };
  const baseClients = {
    mysql: {
      available: false,
      source: "none",
      version: "",
      path: "",
      installable: true,
      installing: false,
      phase: "",
      error: "",
    },
    postgres: {
      available: false,
      source: "none",
      version: "",
      path: "",
      installable: false,
      installing: false,
      phase: "",
      error: "",
    },
  };
  const host = startWindow({ connections: [dbConnection], drivers, clients: baseClients });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c2-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(host.requests.some((r) => r.kind === "refreshClients"));

    const driverSelect = findByKey(dialogTree, "form-driver");
    assert.ok(driverSelect);
    assert.equal(driverSelect.props.value, "auto");
    assert.deepEqual(
      driverSelect.props.options.map((o) => o.value),
      ["auto", "builtin", "cli"]
    );
    assert.ok(findByText(dialogTree, "内置驱动：可用"));
    assert.equal(findByText(dialogTree, "Bun.SQL"), null);
    assert.ok(findByText(dialogTree, "未检测到 mysql.exe"));
    const installButton = findByKey(dialogTree, "form-install-client");
    assert.ok(installButton);
    assert.match(installButton.props.text, /安装 MySQL 客户端/);
    installButton.props.onPress({ kind: "press" });
    assert.ok(
      host.requests.some((r) => r.kind === "installClient" && r.payload && r.payload.tool === "mysql")
    );

    driverSelect.props.onChange({ value: "builtin" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.id, "c2");
    assert.equal(saves[0].payload.driver, "builtin");

    // Back on the list; reopen the edit form for live snapshot status updates.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c2-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [dbConnection],
        drivers,
        clients: {
          ...baseClients,
          mysql: { ...baseClients.mysql, installing: true, phase: "downloading" },
        },
      })
    );
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "正在下载 MySQL 客户端…"));
    assert.equal(findByKey(dialogTree, "form-install-client"), null);

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [dbConnection],
        drivers,
        clients: {
          ...baseClients,
          mysql: { ...baseClients.mysql, installing: false, error: "SHA-256 不匹配" },
        },
      })
    );
    dialogTree = dialog.render(view, {});
    const clientError = findByKey(dialogTree, "form-client-error");
    assert.ok(clientError);
    assert.match(nodeText(clientError), /SHA-256/);

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [dbConnection],
        drivers,
        clients: {
          ...baseClients,
          mysql: {
            ...baseClients.mysql,
            available: true,
            source: "managed",
            version: "8.0.26",
            path: "/data/plugin/clients/mysql/8.0.26/mysql.exe",
          },
        },
      })
    );
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "（已安装）"));
    assert.equal(findByKey(dialogTree, "form-install-client"), null);

    // PostgreSQL form has no one-click install button and shows psql status.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findPressableWithText(dialogTree, "SSH");
    const kindSelect = findByKey(dialogTree, "form-kind");
    kindSelect.props.onChange({ value: "postgres" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-install-client"), null);
    assert.ok(findByText(dialogTree, "未检测到 psql"));
    assert.ok(findByKey(dialogTree, "form-driver"));
  } finally {
    cleanupWindow(host);
  }
});

test("manager shows app-half notices and secrets warnings in place", async () => {
  const host = startWindow({
    connections: [sshConnection],
    secretsAvailable: false,
    notice: { id: 3, level: "error", text: "保存连接失败：系统凭据库写入失败" },
  });
  try {
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    const dialogTree = host.dialogs["remote-ops-connections"].render(view, {});
    assert.ok(findByText(dialogTree, "系统凭据库不可用"));
    assert.ok(findByText(dialogTree, "保存连接失败"));
    findByKey(dialogTree, "manager-notice-close").props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "clearNotice"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection filter labels include the connection type for duplicate names", async () => {
  const host = startWindow({
    connections: [
      { ...sshConnection, id: "c-ssh", name: "信汇" },
      { ...dbConnection, id: "c-db", name: "信汇" },
    ],
    operations: [makeOperation({ connectionId: "c-ssh", connectionName: "信汇" })],
  });
  try {
    const tree = host.panel.render(view, panelProps);
    const filter = findByKey(tree, "ops-filter-conn");
    assert.ok(filter);
    assert.deepEqual(
      filter.props.options.map((o) => ({ value: o.value, label: o.label })),
      [
        { value: "", label: "全部连接" },
        { value: "c-ssh", label: "信汇 · SSH" },
        { value: "c-db", label: "信汇 · MySQL" },
      ]
    );
  } finally {
    cleanupWindow(host);
  }
});

test("panel streams operations: expand, filter, only-write, clear and reset", async () => {
  const operations = [
    makeOperation(),
    makeOperation({
      id: "job-b",
      summary: "ssh: rm -rf /tmp/y",
      readOnly: false,
      write: true,
      needsConfirm: true,
      status: "error",
      exitCode: 1,
      durationMs: 1200,
      error: "boom-error",
      output: "bad-output",
    }),
    makeOperation({
      id: "job-c",
      connectionId: "c2",
      connectionName: "app-db",
      kind: "mysql",
      tool: "db_query",
      summary: "sql: SELECT 1",
      status: "running",
      exitCode: null,
      durationMs: 300,
      output: "",
    }),
  ];
  const host = startWindow({
    connections: [{ ...sshConnection, status: "connected", connected: true }, dbConnection],
    operations,
    auditCount: 2,
    settings: { saveOutputSummary: false },
  });
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "ssh: ls -la"));
    assert.ok(findByText(tree, "ssh: rm -rf /tmp/y"));
    assert.ok(findByText(tree, "sql: SELECT 1"));
    assert.equal(findByText(tree, "hello-output"), null);
    assert.ok(findByText(tree, "操作 3 条 · 审计 2 条"));
    assert.ok(findByText(tree, "1 进行中"));

    // expanding shows the output; pressing again collapses it
    const row = findPressableWithText(tree, "ssh: ls -la");
    assert.ok(row);
    row.props.onPress({ kind: "press" });
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "hello-output"));
    assert.ok(findByText(tree, "输出"));

    // expanded error row shows its error message
    findPressableWithText(tree, "ssh: rm -rf /tmp/y").props.onPress({ kind: "press" });
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "错误：boom-error"));
    assert.ok(findByText(tree, "bad-output"));

    // only-write filter
    findByKey(tree, "ops-only-write").props.onChange({ checked: true });
    tree = host.panel.render(view, panelProps);
    assert.equal(findByText(tree, "ssh: ls -la"), null);
    assert.ok(findByText(tree, "ssh: rm -rf /tmp/y"));

    // connection filter
    findByKey(tree, "ops-filter-conn").props.onChange({ value: "c2" });
    tree = host.panel.render(view, panelProps);
    assert.equal(findByText(tree, "ssh: rm -rf /tmp/y"), null);
    assert.equal(findByText(tree, "sql: SELECT 1"), null);
    assert.ok(findByText(tree, "当前筛选条件下没有操作"));

    // filtered empty state offers to reset the filters
    findByKey(tree, "ops-reset-filters").props.onPress({ kind: "press" });
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "ssh: ls -la"));
    assert.ok(findByText(tree, "sql: SELECT 1"));

    // clearing the display clears the filters and asks the app half
    findByKey(tree, "ops-filter-conn").props.onChange({ value: "c1" });
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "ops-clear").props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "clearDisplay"));
    tree = host.panel.render(view, panelProps);
    assert.equal(findByKey(tree, "ops-filter-conn").props.value, "");
    assert.equal(findByKey(tree, "ops-only-write").props.checked, false);

    assert.equal(findByKey(tree, "c1-connect"), null);
    assert.equal(findByKey(tree, "c1-disconnect"), null);
    assert.equal(
      host.requests.some((r) => r.kind === "connect" || r.kind === "disconnect"),
      false
    );
  } finally {
    cleanupWindow(host);
  }
});

test("panel empty states guide first-run users and the settings dialog keeps audit controls", async () => {
  const host = startWindow({ connections: [], auditCount: 0 });
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "尚未配置连接"));
    assert.ok(findByText(tree, "暂无远程操作"));
    assert.equal(findByKey(tree, "ops-toolbar"), null, "no filters to show without operations");

    // first run: the empty state opens the manager straight on the form
    findByKey(tree, "ops-empty-open-connections").props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connections");
    let dialogTree = host.dialogs["remote-ops-connections"].render(view, {});
    assert.ok(findByText(dialogTree, "新建连接"));
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = host.dialogs["remote-ops-connections"].render(view, {});
    assert.ok(findByText(dialogTree, "还没有连接"));

    // settings dialog: output summary switch and audit clear
    host.setSnapshot(makeSnapshot(host, { connections: [], auditCount: 5 }));
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-settings");
    const settingsTree = host.dialogs["remote-ops-settings"].render(view, {});
    assert.ok(findByText(settingsTree, "审计保存脱敏输出摘要"));
    findByKey(settingsTree, "remote-ops-summary-switch").props.onChange({ checked: true });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings"), [
      { kind: "updateSettings", payload: { saveOutputSummary: true } },
    ]);

    host.confirmQueue.push(true);
    findByKey(settingsTree, "remote-ops-clear-audit").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /清空审计记录/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "clearAudit"));

    // with nothing stored the clear action is disabled
    host.setSnapshot(makeSnapshot(host, { connections: [], auditCount: 0 }));
    const emptySettings = host.dialogs["remote-ops-settings"].render(view, {});
    assert.equal(findByKey(emptySettings, "remote-ops-clear-audit").props.disabled, true);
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
    const tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "系统凭据库不可用"));
    assert.ok(findByText(tree, "保存连接失败"));
    const close = findByKey(tree, "notice-close");
    assert.ok(close);
    close.props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "clearNotice"));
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
