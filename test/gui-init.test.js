import test from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { createI18nMock } from "../test-support/i18n.js";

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
  progressBar(props) {
    return makeUiNode("progressBar", props, []);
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
    menuOpens: [],
    menuQueue: [],
    copied: [],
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
  const i18n = createI18nMock(createSignal, options.locale || "zh");
  host.i18n = i18n;
  host.setLocale = (locale) => {
    i18n.setLocale(locale);
  };
  const services = {
    I18n: i18n,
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
    Menu: {
      async OpenAsync(spec) {
        host.menuOpens.push(spec);
        const picked = host.menuQueue.shift();
        return picked === undefined ? null : picked;
      },
    },
    System: {
      CopyText(text) {
        host.copied.push(String(text));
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

const redisConnection = {
  id: "c3",
  name: "cache",
  kind: "redis",
  readOnly: false,
  host: "",
  port: 0,
  username: "",
  auth: "",
  sshKeyChunks: 0,
  sshTunnel: "",
  dbHost: "redis.local",
  dbPort: 6379,
  dbName: "2",
  dbUser: "acl",
  status: "disconnected",
  connected: false,
  error: "",
  target: "acl@redis.local:6379/2",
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
    assert.equal(findByText(dialogTree, "app-db"), null);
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

    // switch to MySQL: its row shows readonly, and a refused delete sends nothing
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "mysql" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "app-db"));
    assert.ok(findByText(dialogTree, "已连接"));
    assert.equal(findByText(dialogTree, "可供 AI 操作"), null);
    assert.ok(findByKey(dialogTree, "c2-readonly"));
    assert.ok(findByKey(dialogTree, "c2-edit"));
    assert.ok(findByKey(dialogTree, "c2-delete"));
    assert.equal(findByText(dialogTree, "prod-web"), null);
    const before = host.requests.filter((r) => r.kind === "deleteConnection").length;
    host.confirmQueue.push(false);
    findByKey(dialogTree, "c2-delete").props.onPress({ kind: "press" });
    await flush();
    assert.equal(host.requests.filter((r) => r.kind === "deleteConnection").length, before);

    // the close button of the dialog header closes it
    findByKey(dialogTree, "manager-close").props.onPress({ kind: "press" });
    assert.equal(host.dialogCloses, 1);

    // no connections: the dialog shows its own empty state with a create action, no filter
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "还没有连接"));
    assert.equal(findByKey(dialogTree, "manager-kind-select"), null);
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
    assert.equal(
      host.requests.some((r) => r.kind === "refreshClients" || r.kind === "installClient"),
      false
    );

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

test("connection form test button sends current payload and shows testing, success and error states", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});

    // Empty required fields are rejected locally without sending a test request.
    findByKey(dialogTree, "dialog-test").props.onPress({ kind: "press" });
    assert.equal(host.requests.filter((r) => r.kind === "testConnection").length, 0);
    dialogTree = dialog.render(view, {});
    assert.ok(findByKey(dialogTree, "form-error"));

    const fields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;
    editorFor("form-name").SetText("probe-ssh");
    editorFor("form-host").SetText("10.0.0.9");
    editorFor("form-username").SetText("root");
    editorFor("form-sshkey").SetText(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"
    );
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "dialog-test").props.text, "测试连接");
    assert.equal(findByKey(dialogTree, "dialog-test").props.disabled, false);
    findByKey(dialogTree, "dialog-test").props.onPress({ kind: "press" });
    const tests = host.requests.filter((r) => r.kind === "testConnection");
    assert.equal(tests.length, 1);
    const testId = tests[0].payload.testId;
    assert.ok(testId);
    assert.equal(tests[0].payload.payload.name, "probe-ssh");
    assert.equal(tests[0].payload.payload.host, "10.0.0.9");
    assert.equal(tests[0].payload.payload.username, "root");
    assert.match(tests[0].payload.payload.sshKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(host.requests.some((r) => r.kind === "saveConnection"), false);

    host.setSnapshot({
      ...makeSnapshot(host, { connections: [sshConnection] }),
      connectionTest: { id: testId, status: "testing", message: "" },
    });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "dialog-test").props.disabled, true);
    assert.ok(findByText(dialogTree, "正在测试连接"));

    host.setSnapshot({
      ...makeSnapshot(host, { connections: [sshConnection] }),
      connectionTest: { id: testId, status: "ok", message: "连接成功" },
    });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "dialog-test").props.disabled, false);
    assert.ok(findByText(dialogTree, "连接成功"));

    // Back to list clears the test state in the app half.
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(
      host.requests.some((r) => r.kind === "clearConnectionTest" && r.payload.testId === testId)
    );

    // Editing sends the saved id with blank secrets; the app half reuses stored credentials.
    findByKey(dialogTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-test").props.onPress({ kind: "press" });
    const editTests = host.requests.filter((r) => r.kind === "testConnection");
    assert.equal(editTests.length, 2);
    assert.equal(editTests[1].payload.payload.id, "c1");
    assert.equal(editTests[1].payload.payload.sshKey, "");
    const editTestId = editTests[1].payload.testId;

    host.setSnapshot({
      ...makeSnapshot(host, { connections: [sshConnection] }),
      connectionTest: { id: editTestId, status: "error", message: "认证失败" },
    });
    dialogTree = dialog.render(view, {});
    assert.ok(findByKey(dialogTree, "form-test-result"));
    assert.ok(findByText(dialogTree, "认证失败"));

    // Editing a field hides the stale test result.
    const editFields = allNodes(dialogTree).filter((node) => node.type === "field");
    editFields
      .find((f) => f.props.key === "form-host")
      .props.editor.SetText("10.0.0.10");
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-test-result"), null);
    assert.equal(findByText(dialogTree, "认证失败"), null);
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

test("database form has no driver or client controls", async () => {
  const host = startWindow({ connections: [dbConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c2-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(
      host.requests.some((r) => r.kind === "refreshClients" || r.kind === "installClient"),
      false
    );
    for (const key of ["form-driver", "form-driver-status", "form-builtin-status", "form-install-client"]) {
      assert.equal(findByKey(dialogTree, key), null, key);
    }
    for (const text of ["数据库驱动", "内置驱动", "执行引擎", "系统客户端", "mysql.exe", "Bun.SQL"]) {
      assert.equal(findByText(dialogTree, text), null, text);
    }

    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.id, "c2");
    assert.equal(Object.prototype.hasOwnProperty.call(saves[0].payload, "driver"), false);

    // PostgreSQL form exposes the same connection fields only.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c2-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-kind").props.onChange({ value: "postgres" });
    dialogTree = dialog.render(view, {});
    for (const key of ["form-driver", "form-driver-status", "form-builtin-status", "form-install-client"]) {
      assert.equal(findByKey(dialogTree, key), null, key);
    }
    for (const text of ["数据库驱动", "内置驱动", "执行引擎", "系统客户端", "psql", "Bun.SQL"]) {
      assert.equal(findByText(dialogTree, text), null, text);
    }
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

test("operation row shows upload and download progress while running", async () => {
  const host = startWindow({
    connections: [{ ...sshConnection, status: "connected", connected: true }],
    operations: [
      makeOperation({
        id: "job-up",
        tool: "ssh_upload",
        summary: "ssh upload /ws/a.bin -> /srv/a.bin",
        readOnly: false,
        write: true,
        needsConfirm: true,
        status: "running",
        exitCode: null,
        output: "",
        progress: { transferred: 512, total: 1024 },
      }),
      makeOperation({
        id: "job-down",
        tool: "ssh_download",
        summary: "ssh download /srv/b.bin -> /ws/b.bin",
        status: "running",
        exitCode: null,
        output: "",
        progress: { transferred: 0, total: 0 },
      }),
    ],
  });
  try {
    const tree = host.panel.render(view, panelProps);
    const upBar = findByKey(tree, "job-up-progress-bar");
    assert.ok(upBar);
    assert.equal(upBar.props.value, 50);
    assert.equal(upBar.props.max, 100);
    assert.equal(upBar.props.indeterminate, false);
    assert.ok(findByText(tree, "上传中 512 B / 1.0 KB (50%)"));
    const downBar = findByKey(tree, "job-down-progress-bar");
    assert.ok(downBar);
    assert.equal(downBar.props.indeterminate, true);
    assert.ok(findByText(tree, "下载中"));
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

test("confirmation pump opens write confirm dialog with copy command and sends answers", async () => {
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
        command: "rm -rf /tmp/x",
      },
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.openDialogId, "remote-ops-write-confirm");
    assert.equal(host.confirmCalls.length, 0);
    const dialog = host.dialogs["remote-ops-write-confirm"];
    assert.ok(dialog);
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认远程写操作"));
    assert.match(nodeText(dialogTree), /prod-web/);
    assert.match(nodeText(dialogTree), /rm -rf \/tmp\/x/);
    findByKey(dialogTree, "write-confirm-copy").props.onPress({ kind: "press" });
    assert.deepEqual(host.copied, ["rm -rf /tmp/x"]);
    findByKey(dialogTree, "write-confirm-run").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-1", allow: true } },
    ]);
    assert.equal(host.openDialogId, "");
    await new Promise((resolve) => setTimeout(resolve, 80));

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
            command: "rm -rf /tmp/x",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(
      host.dialogOpens.filter((o) => o.id === "remote-ops-write-confirm").length,
      1
    );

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
            command: "DELETE FROM users",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      host.dialogOpens.filter((o) => o.id === "remote-ops-write-confirm").length,
      2
    );
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "DELETE FROM users"));
    findByKey(dialogTree, "write-confirm-copy").props.onPress({ kind: "press" });
    assert.equal(host.copied[host.copied.length - 1], "DELETE FROM users");
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await flush();
    const confirms = host.requests.filter((r) => r.kind === "confirm");
    assert.deepEqual(confirms[confirms.length - 1], {
      kind: "confirm",
      payload: { jobId: "job-2", allow: false },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    cleanupWindow(host);
  }
});

test("SSH transfer confirmations use upload and download wording", async () => {
  const host = startWindow({
    connections: [sshConnection],
    pendingConfirms: [
      {
        jobId: "job-upload",
        connectionId: "c1",
        connectionName: "prod-web",
        kind: "ssh",
        action: "ssh_upload",
        summary: "ssh upload /ws/a.txt -> /srv/a.txt",
        command: "ssh upload /ws/a.txt -> /srv/a.txt",
      },
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const dialog = host.dialogs["remote-ops-write-confirm"];
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认上传文件"));
    assert.match(nodeText(dialogTree), /请求上传文件/);
    assert.match(nodeText(dialogTree), /ssh upload \/ws\/a\.txt/);
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await new Promise((resolve) => setTimeout(resolve, 80));

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingConfirms: [
          {
            jobId: "job-download",
            connectionId: "c1",
            connectionName: "prod-web",
            kind: "ssh",
            action: "ssh_download",
            summary: "ssh download /srv/b.txt -> /ws/b.txt",
            command: "ssh download /srv/b.txt -> /ws/b.txt",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认下载文件"));
    assert.match(nodeText(dialogTree), /下载文件到本地/);
    assert.match(nodeText(dialogTree), /ssh download \/srv\/b\.txt/);
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    cleanupWindow(host);
  }
});

test("operation list right-click menu copies command and output", async () => {
  const operations = [
    makeOperation({
      id: "job-menu-a",
      summary: "ssh: ls -la",
      command: "ls -la",
      output: "hello-output",
    }),
    makeOperation({
      id: "job-menu-b",
      summary: "ssh: whoami",
      command: "whoami",
      output: "",
      error: "boom-error",
    }),
    makeOperation({
      id: "job-menu-c",
      summary: "sql: SELECT 1",
      command: "SELECT 1",
      output: "",
      error: "",
      status: "running",
      exitCode: null,
    }),
  ];
  const host = startWindow({
    connections: [sshConnection],
    operations,
  });
  try {
    let tree = host.panel.render(view, panelProps);
    let row = findByKey(tree, "job-menu-a-row");
    assert.ok(row);
    host.menuQueue.push("copy-command");
    row.props.onContextMenu({ kind: "context-menu", x: 120, y: 80 });
    await flush();
    assert.equal(host.menuOpens.length, 1);
    assert.equal(host.menuOpens[0].x, 120);
    assert.equal(host.menuOpens[0].y, 80);
    assert.equal(host.menuOpens[0].label, "操作菜单");
    assert.deepEqual(
      host.menuOpens[0].items.map((item) => [item.id, item.title, item.enabled]),
      [
        ["copy-command", "复制命令", true],
        ["copy-output", "复制输出", true],
      ]
    );
    assert.deepEqual(host.copied, ["ls -la"]);

    host.menuQueue.push("copy-output");
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-menu-a-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.deepEqual(host.copied, ["ls -la", "hello-output"]);

    host.menuQueue.push("copy-output");
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-menu-b-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.equal(host.copied[2], "boom-error");

    host.menuQueue.push(null);
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-menu-c-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    const lastSpec = host.menuOpens[host.menuOpens.length - 1];
    assert.equal(lastSpec.items.find((item) => item.id === "copy-output").enabled, false);
    assert.equal(host.copied.length, 3);
  } finally {
    cleanupWindow(host);
  }
});

test("Redis connection form exposes optional auth and database index fields", async () => {
  const host = startWindow({ connections: [sshConnection, redisConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "redis" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "redis");
    assert.equal(findByKey(dialogTree, "c3-kind"), null);
    assert.ok(findByText(dialogTree, "cache"));
    assert.ok(findByText(dialogTree, "acl@redis.local:6379/2"));

    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    const kindSelect = findByKey(dialogTree, "form-kind");
    assert.equal(kindSelect.props.value, "redis");
    assert.deepEqual(
      kindSelect.props.options.map((o) => ({ value: o.value, label: o.label })),
      [
        { value: "ssh", label: "SSH" },
        { value: "mysql", label: "MySQL" },
        { value: "postgres", label: "PostgreSQL" },
        { value: "redis", label: "Redis" },
        { value: "s3", label: "S3" },
      ]
    );
    kindSelect.props.onChange({ value: "redis" });
    dialogTree = dialog.render(view, {});
    const fields = () => allNodes(dialog.render(view, {})).filter((node) => node.type === "field");
    const editorFor = (key) => fields().find((f) => f.props.key === key).props.editor;
    assert.equal(editorFor("form-dbport").Text(), "6379");
    assert.ok(findByText(dialogTree, "数据库编号"));
    assert.ok(findByText(dialogTree, "用户名（可选）"));
    assert.ok(findByText(dialogTree, "密码（可选）"));
    assert.ok(findByText(dialogTree, "SSH 隧道"));

    editorFor("form-name").SetText("cache2");
    editorFor("form-dbhost").SetText("redis.local");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.kind, "redis");
    assert.equal(saves[0].payload.dbHost, "redis.local");
    assert.equal(saves[0].payload.dbPort, "6379");
    assert.equal(saves[0].payload.dbName, "");
    assert.equal(saves[0].payload.dbUser, "");
    assert.equal(saves[0].payload.dbPassword, "");
    assert.equal(saves[0].payload.sshTunnel, "");
    assert.equal(Object.prototype.hasOwnProperty.call(saves[0].payload, "driver"), false);

    // Edit the saved Redis connection: metadata is prefilled and password stays blank.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c3-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    const editFields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editEditor = (key) => editFields.find((f) => f.props.key === key).props.editor;
    assert.equal(editEditor("form-name").Text(), "cache");
    assert.equal(editEditor("form-dbhost").Text(), "redis.local");
    assert.equal(editEditor("form-dbport").Text(), "6379");
    assert.equal(editEditor("form-dbname").Text(), "2");
    assert.equal(editEditor("form-dbuser").Text(), "acl");
    assert.equal(editEditor("form-dbpassword").Text(), "");
    const passwordField = editFields.find((f) => f.props.key === "form-dbpassword");
    assert.match(passwordField.props.placeholder, /已保存，留空保持不变/);

    // Empty state mentions Redis too.
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "添加 SSH、MySQL / PostgreSQL、Redis 或 S3 连接"));
  } finally {
    cleanupWindow(host);
  }
});

const s3Connection = {
  id: "c4",
  name: "assets",
  kind: "s3",
  readOnly: false,
  host: "",
  port: 0,
  username: "",
  auth: "",
  sshKeyChunks: 0,
  sshTunnel: "",
  dbHost: "",
  dbPort: 0,
  dbName: "",
  dbUser: "",
  s3Endpoint: "https://s3.example.com",
  s3Region: "us-east-1",
  s3Bucket: "my-bucket",
  s3AccessKeyId: "AKIA123",
  s3VirtualHostedStyle: false,
  status: "disconnected",
  connected: false,
  error: "",
  target: "my-bucket @ https://s3.example.com",
};

test("S3 connection form exposes S3 fields, validates and saves without legacy controls", async () => {
  const host = startWindow({ connections: [sshConnection, s3Connection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "s3" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "s3");
    assert.equal(findByKey(dialogTree, "c4-kind"), null);
    assert.ok(findByText(dialogTree, "assets"));
    assert.ok(findByText(dialogTree, "my-bucket @ https://s3.example.com"));

    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    const kindSelect = findByKey(dialogTree, "form-kind");
    assert.equal(kindSelect.props.value, "s3");
    assert.deepEqual(
      kindSelect.props.options.map((o) => ({ value: o.value, label: o.label })),
      [
        { value: "ssh", label: "SSH" },
        { value: "mysql", label: "MySQL" },
        { value: "postgres", label: "PostgreSQL" },
        { value: "redis", label: "Redis" },
        { value: "s3", label: "S3" },
      ]
    );
    kindSelect.props.onChange({ value: "s3" });
    dialogTree = dialog.render(view, {});
    for (const label of [
      "Endpoint",
      "Region",
      "Bucket",
      "Access Key ID",
      "Secret Access Key",
      "Session Token",
      "Virtual Hosted Style",
    ]) {
      assert.ok(findByText(dialogTree, label), label);
    }
    for (const text of ["SSH 隧道", "端口", "数据库驱动", "内置驱动", "执行引擎", "系统客户端"]) {
      assert.equal(findByText(dialogTree, text), null, text);
    }
    const fields = () => allNodes(dialog.render(view, {})).filter((node) => node.type === "field");
    const field = (key) => fields().find((f) => f.props.key === key);
    const editorFor = (key) => field(key).props.editor;
    assert.equal(editorFor("form-s3region").Text(), "us-east-1");
    assert.equal(field("form-s3endpoint").props.placeholder, "https://s3.example.com 或留空");
    assert.equal(field("form-s3secretaccesskey").props.secure, true);
    assert.equal(field("form-s3sessiontoken").props.secure, true);

    const vhostSwitch = findByKey(dialogTree, "form-s3virtualhostedstyle-switch");
    assert.ok(vhostSwitch);
    assert.equal(vhostSwitch.props.checked, false);
    vhostSwitch.props.onChange({ checked: true });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-s3virtualhostedstyle-switch").props.checked, true);

    editorFor("form-name").SetText("assets-new");
    editorFor("form-s3endpoint").SetText("https://minio.local:9000/");
    editorFor("form-s3region").SetText("us-west-2");
    editorFor("form-s3bucket").SetText("data-bucket");
    editorFor("form-s3accesskeyid").SetText("AKIA999");
    editorFor("form-s3secretaccesskey").SetText("SECRET999");
    editorFor("form-s3sessiontoken").SetText("TOKEN999");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    const payload = saves[0].payload;
    assert.equal(payload.name, "assets-new");
    assert.equal(payload.kind, "s3");
    assert.equal(payload.s3Endpoint, "https://minio.local:9000");
    assert.equal(payload.s3Region, "us-west-2");
    assert.equal(payload.s3Bucket, "data-bucket");
    assert.equal(payload.s3AccessKeyId, "AKIA999");
    assert.equal(payload.s3SecretAccessKey, "SECRET999");
    assert.equal(payload.s3SessionToken, "TOKEN999");
    assert.equal(payload.s3VirtualHostedStyle, true);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "driver"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, "dbPassword"), false);

    // Edit the saved S3 connection: metadata is prefilled, secrets stay blank and show a keep placeholder.
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "c4-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    const editFields = () => allNodes(dialog.render(view, {})).filter((node) => node.type === "field");
    const editField = (key) => editFields().find((f) => f.props.key === key);
    const editEditor = (key) => editField(key).props.editor;
    assert.equal(editEditor("form-name").Text(), "assets");
    assert.equal(editEditor("form-s3endpoint").Text(), "https://s3.example.com");
    assert.equal(editEditor("form-s3region").Text(), "us-east-1");
    assert.equal(editEditor("form-s3bucket").Text(), "my-bucket");
    assert.equal(editEditor("form-s3accesskeyid").Text(), "AKIA123");
    assert.equal(editEditor("form-s3secretaccesskey").Text(), "");
    assert.equal(editEditor("form-s3sessiontoken").Text(), "");
    assert.match(editField("form-s3secretaccesskey").props.placeholder, /已保存，留空保持不变/);
    assert.match(editField("form-s3sessiontoken").props.placeholder, /已保存，留空保持不变/);
    assert.equal(findByKey(dialogTree, "form-s3virtualhostedstyle-switch").props.checked, false);
    assert.equal(findByText(dialogTree, "SSH 隧道"), null);
    assert.equal(findByText(dialogTree, "端口"), null);

    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const editSaves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(editSaves.length, 2);
    assert.equal(editSaves[1].payload.id, "c4");
    assert.equal(editSaves[1].payload.kind, "s3");
    assert.equal(editSaves[1].payload.s3Endpoint, "https://s3.example.com");
    assert.equal(editSaves[1].payload.s3SecretAccessKey, "");
    assert.equal(editSaves[1].payload.s3SessionToken, "");
    assert.equal(editSaves[1].payload.s3VirtualHostedStyle, false);
    assert.equal(Object.prototype.hasOwnProperty.call(editSaves[1].payload, "dbPassword"), false);

    // Empty state mentions S3.
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "S3"));
    assert.ok(findByText(dialogTree, "添加 SSH、MySQL / PostgreSQL、Redis 或 S3 连接"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection manager filters connections with a protocol dropdown and counts", async () => {
  const host = startWindow({ connections: [sshConnection, dbConnection, s3Connection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});

    assert.ok(findByKey(dialogTree, "manager-kind-filter"));
    const select = findByKey(dialogTree, "manager-kind-select");
    assert.equal(select.props.value, "ssh");
    assert.deepEqual(select.props.options, [
      { value: "ssh", label: "SSH (1)" },
      { value: "mysql", label: "MySQL (1)" },
      { value: "postgres", label: "PostgreSQL (0)" },
      { value: "redis", label: "Redis (0)" },
      { value: "s3", label: "S3 (1)" },
    ]);
    assert.equal(findByKey(dialogTree, "manager-tab-ssh"), null);

    // Only the selected protocol's rows are rendered, without a redundant kind badge.
    assert.ok(findByText(dialogTree, "prod-web"));
    assert.equal(findByText(dialogTree, "app-db"), null);
    assert.equal(findByText(dialogTree, "assets"), null);
    assert.equal(findByKey(dialogTree, "c1-kind"), null);

    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "mysql" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "mysql");
    assert.ok(findByText(dialogTree, "app-db"));
    assert.equal(findByText(dialogTree, "prod-web"), null);
    assert.equal(findByKey(dialogTree, "c2-kind"), null);

    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "postgres" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "postgres");
    assert.ok(findByText(dialogTree, "暂无 PostgreSQL 连接"));
    assert.equal(findByText(dialogTree, "app-db"), null);
    assert.equal(findByText(dialogTree, "还没有连接"), null);

    // The selected protocol is remembered when the manager is closed and reopened.
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "s3" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "assets"));
    findByKey(dialogTree, "manager-close").props.onPress({ kind: "press" });
    const panelTree = host.panel.render(view, panelProps);
    findByKey(panelTree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "s3");
    assert.ok(findByText(dialogTree, "assets"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection manager defaults to the first protocol that has connections", async () => {
  const host = startWindow({ connections: [redisConnection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    const dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "redis");
    assert.ok(findByText(dialogTree, "cache"));
    assert.equal(findByText(dialogTree, "prod-web"), null);
  } finally {
    cleanupWindow(host);
  }
});

test("window UI follows the OpenCode interface language and updates live", async () => {
  const host = startWindow(
    { connections: [sshConnection], auditCount: 2 },
    { locale: "en" }
  );
  try {
    assert.equal(host.panel.title, "Remote Ops");
    assert.equal(host.dialogs["remote-ops-connections"].title, "Connections");
    assert.equal(host.dialogs["remote-ops-settings"].title, "Settings");
    assert.equal(host.commands.open.title, "Remote Ops: Toggle panel");
    assert.equal(host.commands.connections.title, "Remote Ops: Manage connections");

    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "Remote Ops"));
    assert.ok(findByText(tree, "No remote operations yet"));
    assert.ok(findByText(tree, "Operations 0 · Audit 2"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "Connections");
    assert.equal(findByKey(tree, "remote-ops-open-settings").props.text, "Settings");

    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = host.dialogs["remote-ops-connections"].render(view, {});
    assert.ok(findByText(dialogTree, "Connections"));
    assert.ok(findByText(dialogTree, "Protocol"));
    assert.equal(findByKey(dialogTree, "manager-count").content, "1 connection");
    assert.equal(findByKey(dialogTree, "manager-new").props.text, "New connection");

    // Switching the interface language redraws the panel and dialogs immediately.
    host.setLocale("ja");
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "リモート操作"));
    assert.ok(findByText(tree, "リモート操作はまだありません"));
    assert.ok(findByText(tree, "操作 0 件 · 監査 2 件"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "接続管理");
    dialogTree = host.dialogs["remote-ops-connections"].render(view, {});
    assert.ok(findByText(dialogTree, "接続管理"));
    assert.ok(findByText(dialogTree, "プロトコル"));
    assert.equal(findByKey(dialogTree, "manager-count").content, "1 件の接続");
    assert.equal(findByKey(dialogTree, "manager-new").props.text, "新規接続");

    // Additional bundled locales are picked up from the catalogs.
    host.setLocale("de");
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "Noch keine Remote-Vorgänge"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "Verbindungen");

    // Unsupported locales fall back to English.
    host.setLocale("xx");
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "Remote Ops"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "Connections");
  } finally {
    cleanupWindow(host);
  }
});

test("connection form and validation follow the interface language", async () => {
  const host = startWindow({ connections: [] }, { locale: "en" });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "ops-empty-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "New connection"));
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    const error = nodeText(findByKey(dialogTree, "form-error"));
    assert.match(error, /Error: /);
    assert.match(error, /Name is required/);
    assert.match(error, /Host is required/);
    assert.match(error, /Private key is required/);
  } finally {
    cleanupWindow(host);
  }
});

test("connection manager new connection follows the selected protocol", async () => {
  const host = startWindow({ connections: [sshConnection, s3Connection] });
  try {
    const dialog = host.dialogs["remote-ops-connections"];
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = dialog.render(view, {});

    // Creating with S3 selected pre-fills the S3 kind and returns to S3 on cancel.
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "s3" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-kind").props.value, "s3");
    assert.ok(findByText(dialogTree, "Bucket"));
    findByKey(dialogTree, "form-back").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "s3");
    assert.ok(findByText(dialogTree, "assets"));

    // Creating with an empty protocol selected pre-fills it and stays there after saving.
    findByKey(dialogTree, "manager-kind-select").props.onChange({ value: "mysql" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "暂无 MySQL 连接"));
    findByKey(dialogTree, "manager-new").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-kind").props.value, "mysql");
    const fields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;
    editorFor("form-name").SetText("new-mysql");
    editorFor("form-dbhost").SetText("db.local");
    editorFor("form-dbname").SetText("app");
    editorFor("form-dbuser").SetText("root");
    editorFor("form-dbpassword").SetText("pw");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.kind, "mysql");
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "manager-kind-select").props.value, "mysql");
    assert.ok(findByText(dialogTree, "暂无 MySQL 连接"));
  } finally {
    cleanupWindow(host);
  }
});
