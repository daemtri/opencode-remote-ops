import test from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { catalogs, createI18nMock } from "../test-support/i18n.js";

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
  listbox(props, children) {
    return makeUiNode("listbox", props, children);
  },
  option(props, children) {
    return makeUiNode("option", props, children);
  },
  loader(props) {
    return makeUiNode("loader", props, []);
  },
  settingsRow(props, control) {
    return makeUiNode("settingsRow", props, control ? [control] : []);
  },
  settingsList(props, rows) {
    return makeUiNode("settingsList", props, Array.isArray(rows) ? rows : []);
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
    promptCalls: [],
    promptQueue: [],
    promptError: null,
    alertCalls: [],
    alertQueue: [],
    menuOpens: [],
    menuQueue: [],
    copied: [],
    utcOffset: options.utcOffset === undefined ? null : options.utcOffset,
    utcOffsetCalls: [],
    dialogOpens: [],
    dialogCloses: 0,
    openDialogId: "",
    toasts: [],
    panelToggles: [],
    panelOpens: [],
    settingsOpens: [],
    layout: null,
    settingsOpenThrows: false,
    pickCalls: [],
    pickQueue: [],
    pickFileError: false,
    timers: new Set(),
    dialogs: {},
    commands: {},
    settingsPages: [],
    settingsPage: null,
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
  const modelsChanged = createSignal();
  const sessionsChanged = createSignal();
  host.sessions = Array.isArray(options.sessions) ? options.sessions.slice() : [];
  host.sessionLookup = {};
  host.setSessions = (list) => {
    host.sessions = Array.isArray(list) ? list.slice() : [];
    sessionsChanged.Fire();
  };
  host.models = options.models || [
    {
      providerId: "openai",
      modelId: "gpt-4o-mini",
      name: "GPT-4o mini",
      providerName: "OpenAI",
      free: false,
      paid: true,
    },
    {
      providerId: "anthropic",
      modelId: "claude-haiku",
      name: "Claude Haiku",
      providerName: "Anthropic",
      free: false,
      paid: true,
    },
  ];
  host.modelsChanged = modelsChanged;
  const services = {
    I18n: i18n,
    Models: {
      List() {
        return host.models;
      },
      Changed: modelsChanged,
    },
    Sessions: {
      Get(id) {
        if (Object.prototype.hasOwnProperty.call(host.sessionLookup, id)) {
          return host.sessionLookup[id];
        }
        return host.sessions.find((item) => item && item.id === id) || null;
      },
      List() {
        return host.sessions.slice();
      },
      Changed: sessionsChanged,
    },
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
      PromptAsync(opts) {
        host.promptCalls.push(opts);
        if (host.promptError) return Promise.reject(host.promptError);
        const answer = host.promptQueue.shift();
        return Promise.resolve(answer === undefined ? null : answer);
      },
      AlertAsync(opts) {
        host.alertCalls.push(opts);
        const answer = host.alertQueue.shift();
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
      OpenPanel(id) {
        host.panelOpens.push(id);
      },
      TogglePanel(id) {
        host.panelToggles.push(id);
      },
      OpenSettings(pageId) {
        if (host.settingsOpenThrows) throw new Error("no settings");
        host.settingsOpens.push(pageId);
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
      UtcOffset(ms) {
        host.utcOffsetCalls.push(ms);
        if (typeof host.utcOffset === "function") return host.utcOffset(ms);
        if (typeof host.utcOffset === "number") return host.utcOffset;
        return -new Date(ms).getTimezoneOffset() * 60;
      },
    },
    Workspace: {
      async PickFileAsync(opts) {
        host.pickCalls.push(opts);
        if (host.pickFileError) throw new Error("picker failed");
        const next = host.pickQueue.shift();
        return next === undefined ? null : next;
      },
    },
  };

  host.layout = services.Layout;
  host.workspace = services.Workspace;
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
    AddSettingsPage(spec) {
      host.settingsPages.push(spec);
      host.settingsPage = spec;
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
    pendingSecrets: [],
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

function connectionsDialog(host) {
  const dialog = host.dialogs["remote-ops-connections-dialog"];
  assert.ok(dialog, "connections dialog");
  return dialog;
}

function renderConnectionsDialog(host) {
  return connectionsDialog(host).render(view, {});
}

function renderConnections(host, props = panelProps) {
  const tree = host.panel.render(view, props);
  const open = findByKey(tree, "remote-ops-open-connections");
  assert.ok(open, "open connections button");
  open.props.onPress({ kind: "press" });
  return renderConnectionsDialog(host);
}

function formDialog(host) {
  return host.dialogs["remote-ops-connection-form-dialog"];
}

function openNewConnectionForm(host, props = panelProps) {
  const tree = renderConnections(host, props);
  const btn = findByKey(tree, "conn-new") || findByKey(tree, "conn-empty-new");
  assert.ok(btn, "new connection button");
  btn.props.onPress({ kind: "press" });
  const dialog = formDialog(host);
  return { dialog, tree: dialog.render(view, {}) };
}

function openEditConnectionForm(host, id, props = panelProps) {
  const tree = renderConnections(host, props);
  const btn = findByKey(tree, id + "-edit");
  assert.ok(btn, "edit button");
  btn.props.onPress({ kind: "press" });
  const dialog = formDialog(host);
  return { dialog, tree: dialog.render(view, {}) };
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
    sessionId: "s1",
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

test("panel keeps the operation stream and opens connection management as a dialog", async () => {
  const host = startWindow({
    connections: [sshConnection, dbConnection],
    auditCount: 2,
  });
  try {
    assert.equal(host.panel.id, "remote-ops");
    assert.equal(connectionsDialog(host).id, "remote-ops-connections-dialog");
    assert.equal(formDialog(host).id, "remote-ops-connection-form-dialog");
    assert.equal(host.dialogs["remote-ops-settings"], undefined);
    assert.equal(host.commands.open.id, "open");
    assert.equal(host.commands.connections.id, "connections");
    host.commands.open.run();
    assert.deepEqual(host.panelToggles, ["remote-ops"]);

    let tree = host.panel.render(view, { ...panelProps, directory: "/ws/a" });

    // header: title, status summary and a button that opens connection management
    assert.ok(findByText(tree, "远程操作"));
    const openConnections = findByKey(tree, "remote-ops-open-connections");
    assert.ok(openConnections);
    assert.equal(openConnections.props.text, "连接管理");
    assert.equal(openConnections.props.icon, "sliders");
    assert.equal(openConnections.props.variant, "outline");
    assert.equal(findByKey(tree, "remote-ops-view-toggle"), null);
    assert.ok(findByText(tree, "1 已连接"));
    assert.ok(findByText(tree, "1 未连接"));

    // connection configuration is not laid out in the operation stream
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

    // the header button opens connection management as its own dialog
    openConnections.props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connections-dialog");
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
    let dialogTree = renderConnectionsDialog(host);
    assert.ok(findByText(dialogTree, "连接管理"));
    assert.ok(findByText(dialogTree, "prod-web"));
    assert.ok(findByText(dialogTree, "app-db"));
    assert.ok(findByKey(dialogTree, "c1-edit"));
    assert.ok(findByKey(dialogTree, "c1-delete"));
    assert.ok(findByKey(dialogTree, "conn-search"));
    assert.ok(findByKey(dialogTree, "conn-kind-filter"));
    assert.equal(findByText(dialogTree, "暂无远程操作"), null);
    assert.equal(findByKey(dialogTree, "c1-connect"), null);
    assert.equal(findByKey(dialogTree, "remote-ops-view-toggle"), null);

    // closing the manager dialog leaves the operation stream open in the panel
    findByKey(dialogTree, "connections-dialog-close").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "");
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "暂无远程操作"));
    assert.equal(findByText(tree, "prod-web"), null);
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "连接管理");

    // the palette command opens the connection management dialog directly
    host.commands.connections.run();
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connections-dialog");
    assert.deepEqual(host.panelOpens, []);
    assert.deepEqual(host.panelToggles, ["remote-ops"]);
  } finally {
    cleanupWindow(host);
  }
});

test("settings buttons open the official settings page", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    let tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.deepEqual(host.settingsOpens, ["remote-ops"]);
    assert.equal(host.openDialogId, "");
    assert.equal(
      host.dialogOpens.some((open) => open.id === "remote-ops-settings"),
      false
    );

    // Opening settings from the connection manager closes the manager first.
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
    const managerTree = renderConnectionsDialog(host);
    findByKey(managerTree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "");
    assert.deepEqual(host.settingsOpens, ["remote-ops", "remote-ops"]);

    // A throwing Layout.OpenSettings is ignored by the click handler.
    host.settingsOpenThrows = true;
    tree = host.panel.render(view, panelProps);
    assert.doesNotThrow(() => {
      findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    });
    assert.deepEqual(host.settingsOpens, ["remote-ops", "remote-ops"]);

    // Missing Layout.OpenSettings is also ignored and opens no legacy settings dialog.
    const openSettings = host.layout.OpenSettings;
    host.layout.OpenSettings = undefined;
    host.settingsOpenThrows = false;
    try {
      assert.doesNotThrow(() => {
        findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
      });
      assert.deepEqual(host.settingsOpens, ["remote-ops", "remote-ops"]);
      assert.equal(host.openDialogId, "");
      assert.equal(
        host.dialogOpens.some((open) => open.id === "remote-ops-settings"),
        false
      );
    } finally {
      host.layout.OpenSettings = openSettings;
    }
  } finally {
    cleanupWindow(host);
  }
});

test("system settings page lays out plugin settings above the connection list", async () => {
  const host = startWindow({
    connections: [sshConnection, dbConnection],
    auditCount: 3,
    settings: { saveOutputSummary: false, approvalApprover: "human", approvalScope: "writes" },
  });
  try {
    assert.equal(host.settingsPages.length, 1);
    const page = host.settingsPage;
    assert.ok(page);
    assert.equal(page.id, "remote-ops");
    assert.equal(page.title, "远程操作");
    assert.equal(page.icon, "server");

    let tree = page.render(view, {});
    assert.ok(findByKey(tree, "remote-ops-settings-page"));
    assert.equal(findByKey(tree, "remote-ops-connections-view"), null);
    assert.equal(findByKey(tree, "remote-ops-open-settings"), null);

    // top: flat plugin settings (approval + audit), no settings dialog entry
    const approverRow = findByKey(tree, "settings-page-approver-row");
    assert.ok(approverRow);
    const approverSelect = findByKey(tree, "remote-ops-approval-approver");
    assert.equal(approverSelect.props.value, "human");
    assert.equal(findByKey(tree, "remote-ops-approval-model"), null);
    assert.equal(findByKey(tree, "remote-ops-approval-extra-prompt"), null);
    assert.equal(findByKey(tree, "remote-ops-summary-switch").props.checked, false);
    assert.equal(findByKey(tree, "remote-ops-permission-details-switch"), null);
    assert.equal(findByKey(tree, "remote-ops-export-audit").props.disabled, false);
    assert.equal(findByKey(tree, "remote-ops-clear-audit").props.disabled, false);
    approverSelect.props.onChange({ value: "auto" });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings"), [
      { kind: "updateSettings", payload: { approvalApprover: "auto" } },
    ]);
    findByKey(tree, "remote-ops-summary-switch").props.onChange({ checked: true });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings").slice(-1), [
      { kind: "updateSettings", payload: { saveOutputSummary: true } },
    ]);
    findByKey(tree, "remote-ops-export-audit").props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "exportAudit"));
    host.confirmQueue.push(true);
    findByKey(tree, "remote-ops-clear-audit").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /清空审计记录/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "clearAudit"));

    // retention presets default to 200 operations per session and 500 audit entries
    const operationLimitSelect = findByKey(tree, "remote-ops-operation-limit");
    assert.ok(operationLimitSelect);
    assert.equal(operationLimitSelect.props.value, "200");
    assert.deepEqual(
      operationLimitSelect.props.options.map((o) => [o.value, o.label]),
      [
        ["100", "100 条"],
        ["200", "200 条"],
        ["500", "500 条"],
        ["1000", "1000 条"],
      ]
    );
    const auditLimitSelect = findByKey(tree, "remote-ops-audit-limit");
    assert.ok(auditLimitSelect);
    assert.equal(auditLimitSelect.props.value, "500");
    assert.deepEqual(auditLimitSelect.props.options.map((o) => o.value), [
      "200",
      "500",
      "1000",
      "2000",
    ]);
    operationLimitSelect.props.onChange({ value: "500" });
    auditLimitSelect.props.onChange({ value: "1000" });
    assert.ok(
      host.requests.some(
        (r) => r.kind === "updateSettings" && r.payload.operationLimitPerSession === 500
      )
    );
    assert.ok(
      host.requests.some((r) => r.kind === "updateSettings" && r.payload.auditLimit === 1000)
    );

    // bottom: connection list with search, filters, and create/edit actions
    assert.ok(findByKey(tree, "remote-ops-settings-page-connections"));
    assert.ok(findByKey(tree, "settings-page-connections-title"));
    assert.ok(findByText(tree, "显示 2 / 2 个连接"));
    assert.ok(findByKey(tree, "conn-search"));
    assert.ok(findByKey(tree, "conn-new"));
    assert.equal(findByKey(tree, "conn-new").props.variant, "outline");
    assert.equal(findByKey(tree, "conn-new").props.size, "normal");
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "app-db"));

    // filters work inside the settings page
    findByKey(tree, "conn-kind-mysql").props.onPress({ kind: "press" });
    tree = page.render(view, {});
    assert.equal(findByKey(tree, "conn-kind-mysql").props.variant, "contrast");
    assert.ok(findByText(tree, "app-db"));
    assert.equal(findByText(tree, "prod-web"), null);

    // edit opens the shared connection form; cancelling returns to the settings page
    findByKey(tree, "c2-edit").props.onPress({ kind: "press" });
    const formTree = formDialog(host).render(view, {});
    assert.ok(findByText(formTree, "编辑连接"));
    assert.equal(host.openDialogId, "remote-ops-connection-form-dialog");
    findByKey(formTree, "form-cancel").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "");

    // auto approver adds the flat model row and sends partial updates
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection, dbConnection],
        auditCount: 3,
        settings: {
          saveOutputSummary: false,
          approvalApprover: "auto",
          approvalScope: "writes",
          approvalModel: null,
          approvalExtraPrompt: "Keep production writes manual.",
        },
      })
    );
    tree = page.render(view, {});
    const modelSelect = findByKey(tree, "remote-ops-approval-model");
    assert.ok(modelSelect);
    assert.ok(findByKey(tree, "settings-page-model-warning"));
    assert.equal(findByKey(tree, "remote-ops-approval-scope").props.value, "writes");
    const extraPromptField = findByKey(tree, "remote-ops-approval-extra-prompt");
    assert.ok(extraPromptField);
    assert.equal(extraPromptField.props.editor.Text(), "Keep production writes manual.");
    extraPromptField.props.editor.SetText("  Require confirmation for DELETE.  ");
    extraPromptField.props.onSubmit({});
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings").slice(-1), [
      {
        kind: "updateSettings",
        payload: { approvalExtraPrompt: "Require confirmation for DELETE." },
      },
    ]);
    findByKey(tree, "remote-ops-approval-scope").props.onChange({ value: "all" });
    findByKey(tree, "remote-ops-approval-model").props.onChange({
      value: JSON.stringify(["anthropic", "claude-haiku"]),
    });
    assert.ok(
      host.requests.some(
        (r) =>
          r.kind === "updateSettings" &&
          r.payload.approvalScope === "all"
      )
    );
    assert.ok(
      host.requests.some(
        (r) =>
          r.kind === "updateSettings" &&
          r.payload.approvalModel &&
          r.payload.approvalModel.modelId === "claude-haiku"
      )
    );

    // an empty audit store disables export and clear
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection, dbConnection],
        auditCount: 0,
      })
    );
    tree = page.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-export-audit").props.disabled, true);
    assert.equal(findByKey(tree, "remote-ops-clear-audit").props.disabled, true);
  } finally {
    cleanupWindow(host);
  }
});

test("settings page lists remembered approvals with revoke and clear actions", async () => {
  const host = startWindow({
    connections: [sshConnection],
    rememberedApprovals: [
      {
        key: "c1|ssh_exec|write",
        connectionId: "c1",
        connectionName: "prod-web",
        tool: "ssh_exec",
        write: true,
        createdAt: 1,
      },
      {
        key: "gone|db_query|read",
        connectionId: "gone",
        connectionName: "",
        tool: "db_query",
        write: false,
        createdAt: 2,
      },
    ],
  });
  try {
    const pageTree = host.settingsPage.render(view, {});
    const panelTree = host.panel.render(view, panelProps);
    findByKey(panelTree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.deepEqual(host.settingsOpens, ["remote-ops"]);
    assert.ok(findByKey(pageTree, "settings-remembered-section"));
    assert.ok(findByKey(pageTree, "settings-remembered-title"));
    assert.ok(findByKey(pageTree, "settings-remembered-hint"));
    assert.ok(findByKey(pageTree, "remembered-row-0"));
    assert.ok(findByKey(pageTree, "remembered-row-1"));
    assert.ok(findByText(pageTree, "prod-web · ssh_exec · 写操作"));
    assert.ok(findByText(pageTree, "gone · db_query · 读操作"));
    assert.equal(findByKey(pageTree, "remembered-revoke-0").props.text, "撤销");
    assert.equal(
      findByKey(pageTree, "remote-ops-clear-remembered").props.text,
      "清空已记住的授权"
    );

    findByKey(pageTree, "remembered-revoke-0").props.onPress({ kind: "press" });
    assert.deepEqual(host.requests.filter((r) => r.kind === "revokeRememberedApproval"), [
      { kind: "revokeRememberedApproval", payload: { key: "c1|ssh_exec|write" } },
    ]);
    findByKey(pageTree, "remembered-revoke-1").props.onPress({ kind: "press" });
    assert.deepEqual(host.requests.filter((r) => r.kind === "revokeRememberedApproval").slice(-1), [
      { kind: "revokeRememberedApproval", payload: { key: "gone|db_query|read" } },
    ]);

    host.confirmQueue.push(false);
    findByKey(pageTree, "remote-ops-clear-remembered").props.onPress({ kind: "press" });
    await flush();
    assert.ok(!host.requests.some((r) => r.kind === "clearRememberedApprovals"));

    host.confirmQueue.push(true);
    findByKey(pageTree, "remote-ops-clear-remembered").props.onPress({ kind: "press" });
    await flush();
    const clearCall = host.confirmCalls.find((c) => c.title === "清空已记住的授权？");
    assert.ok(clearCall);
    assert.equal(clearCall.body, "之后这些连接、工具与读写类型对应的操作会重新弹出授权确认。");
    assert.equal(clearCall.confirmLabel, "清空");
    assert.equal(clearCall.destructive, true);
    assert.deepEqual(host.requests.filter((r) => r.kind === "clearRememberedApprovals"), [
      { kind: "clearRememberedApprovals", payload: {} },
    ]);

    // empty list shows the empty copy and omits the clear button
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        rememberedApprovals: [],
      })
    );
    const emptyPageTree = host.settingsPage.render(view, {});
    assert.ok(findByKey(emptyPageTree, "settings-remembered-section"));
    assert.equal(
      findByKey(emptyPageTree, "settings-remembered-empty").content,
      "还没有已记住的授权。"
    );
    assert.equal(findByKey(emptyPageTree, "remote-ops-clear-remembered"), null);

    // missing entry names fall back to the current connection name, then the id,
    // and malformed snapshot entries are ignored defensively
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        rememberedApprovals: [
          null,
          "x",
          { connectionId: 5, tool: "ssh_exec", write: true },
          {
            key: "c1|ssh_exec|read",
            connectionId: "c1",
            connectionName: "",
            tool: "ssh_exec",
            write: false,
            createdAt: 3,
          },
        ],
      })
    );
    const fallbackTree = host.settingsPage.render(view, {});
    assert.ok(findByText(fallbackTree, "prod-web · ssh_exec · 读操作"));
    assert.ok(findByKey(fallbackTree, "remembered-row-0"));
    assert.equal(findByKey(fallbackTree, "remembered-row-1"), null);
  } finally {
    cleanupWindow(host);
  }
});

test("connections dialog lists cards, filters by protocol, and keeps edit/delete inside the dialog", async () => {
  const host = startWindow({
    connections: [sshConnection, dbConnection],
    auditCount: 0,
  });
  try {
    let tree = renderConnections(host);
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connections-dialog");
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
    assert.ok(findByText(tree, "连接管理"));
    assert.ok(findByKey(tree, "connections-dialog-close"));
    assert.equal(findByText(tree, "AI 调用工具时自动连接"), null);
    assert.equal(findByText(tree, "写操作每次都要人工确认"), null);
    assert.ok(findByText(tree, "显示 2 / 2 个连接"));
    assert.ok(findByKey(tree, "conn-search"));
    assert.ok(findByKey(tree, "conn-new"));
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "deploy@10.0.0.5:22"));
    assert.ok(findByText(tree, "app-db"));
    assert.equal(findByText(tree, "可供 AI 操作"), null);
    // connection cards do not render connection status
    for (const id of ["c1", "c2"]) {
      assert.equal(findByKey(tree, id + "-status"), null, id + " status text");
      assert.equal(findByKey(tree, id + "-status-row"), null, id + " status row");
      assert.equal(findByKey(tree, id + "-dot"), null, id + " status dot");
      assert.equal(findByKey(tree, id + "-loader"), null, id + " status loader");
    }
    assert.ok(findByKey(tree, "c1-kind"));
    assert.ok(findByKey(tree, "c2-kind"));
    assert.ok(findByKey(tree, "c2-readonly"));
    assert.equal(findByKey(tree, "manager-count").content, "2 个连接");

    // protocol filter chips with counts
    assert.equal(findByKey(tree, "conn-kind-all").props.text, "全部 2");
    assert.equal(findByKey(tree, "conn-kind-all").props.variant, "contrast");
    assert.equal(findByKey(tree, "conn-kind-ssh").props.text, "SSH 1");
    assert.equal(findByKey(tree, "conn-kind-mysql").props.text, "MySQL 1");
    assert.equal(findByKey(tree, "conn-kind-postgres").props.text, "PostgreSQL 0");
    assert.equal(findByKey(tree, "conn-kind-redis").props.text, "Redis 0");
    assert.equal(findByKey(tree, "conn-kind-s3").props.text, "S3 0");

    // edit / delete live in the cards, and there is still no connect button
    assert.ok(findByKey(tree, "c1-edit"));
    assert.ok(findByKey(tree, "c1-delete"));
    assert.equal(findByKey(tree, "c1-connect"), null);
    assert.equal(findByKey(tree, "c1-disconnect"), null);

    // deleting asks for confirmation and then asks the app half
    host.confirmQueue.push(true);
    findByKey(tree, "c1-delete").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /删除连接/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "deleteConnection" && r.payload.id === "c1"));

    // selecting MySQL renders only its cards, still showing the readonly badge
    findByKey(tree, "conn-kind-mysql").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-mysql").props.variant, "contrast");
    assert.equal(findByKey(tree, "conn-kind-all").props.variant, "ghost");
    assert.ok(findByText(tree, "app-db"));
    assert.ok(findByKey(tree, "c2-readonly"));
    assert.ok(findByKey(tree, "c2-edit"));
    assert.ok(findByKey(tree, "c2-delete"));
    assert.equal(findByText(tree, "prod-web"), null);
    assert.ok(findByText(tree, "显示 1 / 2 个连接"));

    // a refused delete sends nothing
    const before = host.requests.filter((r) => r.kind === "deleteConnection").length;
    host.confirmQueue.push(false);
    findByKey(tree, "c2-delete").props.onPress({ kind: "press" });
    await flush();
    assert.equal(host.requests.filter((r) => r.kind === "deleteConnection").length, before);

    // a protocol without connections shows the filtered empty state and can reset filters
    findByKey(tree, "conn-kind-postgres").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "没有匹配的连接"));
    assert.equal(findByText(tree, "还没有连接"), null);
    assert.ok(findByKey(tree, "conn-reset-filters"));
    findByKey(tree, "conn-reset-filters").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-all").props.variant, "contrast");
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "app-db"));

    // no connections: the dialog shows its own empty state with a create action, no filter
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "还没有连接"));
    assert.equal(findByKey(tree, "conn-kind-filter"), null);
    assert.equal(findByKey(tree, "conn-toolbar"), null);
    assert.ok(findByKey(tree, "conn-empty-new"));
    assert.ok(findByKey(tree, "connections-dialog-close"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection form dialog creates, validates, edits and cancels connections", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    // connections view -> new connection form dialog
    const opened = openNewConnectionForm(host);
    const dialog = opened.dialog;
    let dialogTree = opened.tree;
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connection-form-dialog");
    assert.ok(findByText(dialogTree, "新建连接"));
    assert.ok(findByKey(dialogTree, "form-name"));
    assert.equal(findByKey(dialogTree, "form-cancel").props.text, "取消");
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
    const beforeFocus = memoLog.find((m) => m.key === "remote-ops-connection-form-dialog").version;
    editorFor("form-name").Focus();
    memoLog.length = 0;
    dialog.render(view, {});
    const afterFocus = memoLog.find((m) => m.key === "remote-ops-connection-form-dialog").version;
    assert.notEqual(afterFocus, beforeFocus);

    editorFor("form-name").SetText("new-ssh");
    editorFor("form-host").SetText("10.0.0.9");
    editorFor("form-username").SetText("root");
    editorFor("form-sshkey").SetText("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----");
    editorFor("form-tag-input").SetText("prod");
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-tag-add").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-tag-text-0").content, "prod");
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.name, "new-ssh");
    assert.equal(saves[0].payload.host, "10.0.0.9");
    assert.equal(saves[0].payload.username, "root");
    assert.equal(saves[0].payload.kind, "ssh");
    assert.deepEqual(saves[0].payload.tags, ["prod"]);
    assert.match(saves[0].payload.sshKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(
      host.dialogOpens[host.dialogOpens.length - 1].id,
      "remote-ops-connections-dialog",
      "saving returns from the form to the connection management dialog"
    );
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // back in the connection management dialog
    let panelTree = renderConnectionsDialog(host);
    assert.equal(findByKey(panelTree, "form-name"), null);
    assert.ok(findByKey(panelTree, "conn-new"));
    assert.ok(findByText(panelTree, "prod-web"));
    assert.equal(findByKey(host.panel.render(view, panelProps), "c1-edit"), null);

    // edit opens the same form dialog with existing fields prefilled and tags loaded
    const edits = openEditConnectionForm(host, "c1");
    dialogTree = edits.tree;
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connection-form-dialog");
    assert.ok(findByText(dialogTree, "编辑连接"));
    const editFields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editEditor = (key) => editFields.find((f) => f.props.key === key).props.editor;
    assert.equal(editEditor("form-name").Text(), "prod-web");
    assert.equal(editEditor("form-host").Text(), "10.0.0.5");
    assert.equal(editEditor("form-port").Text(), "22");
    assert.equal(editEditor("form-sshkey").Text(), "");
    assert.equal(editEditor("form-tag-input").Text(), "");
    assert.equal(findByKey(dialogTree, "form-tags-list"), null, "fixture connection has no tags");
    const keyField = editFields.find((f) => f.props.key === "form-sshkey");
    assert.match(keyField.props.placeholder, /已保存，留空保持不变/);
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const editSaves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(editSaves.length, 2);
    assert.equal(editSaves[1].payload.id, "c1");
    assert.equal(editSaves[1].payload.sshKey, "");
    assert.equal(editSaves[1].payload.sshPassphrase, "");
    assert.deepEqual(editSaves[1].payload.tags, []);
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // "取消" returns to the connection management dialog without saving
    panelTree = renderConnectionsDialog(host);
    findByKey(panelTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "编辑连接"));
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 2);
    panelTree = renderConnectionsDialog(host);
    assert.ok(findByKey(panelTree, "c1-edit"));

    // the dialog header close button also returns to the manager dialog
    findByKey(panelTree, "c1-edit").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-close").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
  } finally {
    cleanupWindow(host);
  }
});

test("connection form test button sends current payload and shows testing, success and error states", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    const opened = openNewConnectionForm(host);
    const dialog = opened.dialog;
    let dialogTree = opened.tree;

    const inScrollableFormBody = (tree, key) =>
      allNodes(findByKey(tree, "form-body")).some((node) => node.props && node.props.key === key);

    // Empty required fields are rejected locally without sending a test request.
    findByKey(dialogTree, "dialog-test").props.onPress({ kind: "press" });
    assert.equal(host.requests.filter((r) => r.kind === "testConnection").length, 0);
    dialogTree = dialog.render(view, {});
    assert.ok(findByKey(dialogTree, "form-error"));
    assert.equal(
      inScrollableFormBody(dialogTree, "form-error"),
      false,
      "validation feedback must stay visible outside the scrollable form body"
    );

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
    assert.equal(
      inScrollableFormBody(dialogTree, "form-test-result"),
      false,
      "testing feedback must stay visible outside the scrollable form body"
    );

    host.setSnapshot({
      ...makeSnapshot(host, { connections: [sshConnection] }),
      connectionTest: { id: testId, status: "ok", message: "连接成功" },
    });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "dialog-test").props.disabled, false);
    assert.ok(findByText(dialogTree, "连接成功"));
    assert.equal(
      inScrollableFormBody(dialogTree, "form-test-result"),
      false,
      "test result must stay visible outside the scrollable form body"
    );

    // Cancelling the dialog clears the test state in the app half.
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    assert.ok(
      host.requests.some((r) => r.kind === "clearConnectionTest" && r.payload.testId === testId)
    );
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Editing sends the saved id with blank secrets; the app half reuses stored credentials.
    const edits = openEditConnectionForm(host, "c1");
    dialogTree = edits.tree;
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
    dialogTree = edits.dialog.render(view, {});
    assert.ok(findByKey(dialogTree, "form-test-result"));
    assert.ok(findByText(dialogTree, "认证失败"));

    // Editing a field hides the stale test result.
    const editFields = allNodes(dialogTree).filter((node) => node.type === "field");
    editFields
      .find((f) => f.props.key === "form-host")
      .props.editor.SetText("10.0.0.10");
    dialogTree = edits.dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-test-result"), null);
    assert.equal(findByText(dialogTree, "认证失败"), null);
  } finally {
    cleanupWindow(host);
  }
});

test("connection form rejects same-kind duplicate names and allows other kinds", async () => {
  const host = startWindow({ connections: [sshConnection, dbConnection] });
  try {
    const fill = (dialogTree, values) => {
      const fields = allNodes(dialogTree).filter((node) => node.type === "field");
      for (const [key, value] of Object.entries(values)) {
        fields.find((f) => f.props.key === key).props.editor.SetText(value);
      }
    };

    // Duplicate SSH name is rejected in the form.
    let opened = openNewConnectionForm(host);
    let dialogTree = opened.tree;
    fill(dialogTree, {
      "form-name": "prod-web",
      "form-host": "10.0.0.9",
      "form-username": "root",
      "form-sshkey": "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    });
    dialogTree = opened.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    dialogTree = opened.dialog.render(view, {});
    assert.match(nodeText(findByKey(dialogTree, "form-error")), /同名/);
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 0);

    // Unique name saves and closes the dialog.
    const fieldsNow = () => allNodes(opened.dialog.render(view, {})).filter((n) => n.type === "field");
    fieldsNow().find((f) => f.props.key === "form-name").props.editor.SetText("new-ssh");
    dialogTree = opened.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 1);
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Same name under another kind (mysql) is allowed.
    opened = openNewConnectionForm(host);
    dialogTree = opened.tree;
    findByKey(dialogTree, "form-kind").props.onChange({ value: "mysql" });
    dialogTree = opened.dialog.render(view, {});
    fill(dialogTree, {
      "form-name": "prod-web",
      "form-dbhost": "db.local",
      "form-dbname": "app",
      "form-dbuser": "root",
      "form-dbpassword": "pw",
    });
    dialogTree = opened.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 2);
    assert.equal(saves[1].payload.kind, "mysql");
    assert.equal(saves[1].payload.name, "prod-web");
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Duplicate existing mysql name is rejected.
    opened = openNewConnectionForm(host);
    dialogTree = opened.tree;
    findByKey(dialogTree, "form-kind").props.onChange({ value: "mysql" });
    dialogTree = opened.dialog.render(view, {});
    fill(dialogTree, {
      "form-name": "app-db",
      "form-dbhost": "db2.local",
      "form-dbname": "app2",
      "form-dbuser": "root",
      "form-dbpassword": "pw",
    });
    dialogTree = opened.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    dialogTree = opened.dialog.render(view, {});
    assert.match(nodeText(findByKey(dialogTree, "form-error")), /同名/);
    assert.equal(host.requests.filter((r) => r.kind === "saveConnection").length, 2);
  } finally {
    cleanupWindow(host);
  }
});

test("database form has no driver or client controls", async () => {
  const host = startWindow({ connections: [dbConnection] });
  try {
    let opened = openEditConnectionForm(host, "c2");
    let dialogTree = opened.tree;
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
    opened = openNewConnectionForm(host);
    dialogTree = opened.tree;
    findByKey(dialogTree, "form-kind").props.onChange({ value: "postgres" });
    dialogTree = opened.dialog.render(view, {});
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

test("connections view shows app-half notices and secrets warnings in place", async () => {
  const host = startWindow({
    connections: [sshConnection],
    secretsAvailable: false,
    notice: { id: 3, level: "error", text: "保存连接失败：系统凭据库写入失败" },
  });
  try {
    const tree = renderConnections(host);
    assert.ok(findByText(tree, "系统凭据库不可用"));
    assert.ok(findByText(tree, "保存连接失败"));
    findByKey(tree, "manager-notice-close").props.onPress({ kind: "press" });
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

test("operation stream shows operation times in the computer's local time via System.UtcOffset", async () => {
  const ts = Date.UTC(2026, 11, 30, 20, 5, 6);
  const machineOffset = -new Date(ts).getTimezoneOffset() * 60;
  const offset = machineOffset + 3600;
  const host = startWindow(
    {
      connections: [sshConnection],
      operations: [makeOperation({ id: "job-local-time", ts })],
    },
    { utcOffset: offset }
  );
  try {
    const tree = host.panel.render(view, panelProps);
    const shifted = new Date(ts + offset * 1000);
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    const expected =
      pad(shifted.getUTCHours()) + ":" + pad(shifted.getUTCMinutes()) + ":" + pad(shifted.getUTCSeconds());
    const localDate = new Date(ts);
    const oldLocal =
      pad(localDate.getHours()) + ":" + pad(localDate.getMinutes()) + ":" + pad(localDate.getSeconds());
    assert.notEqual(expected, oldLocal);
    assert.equal(findByKey(tree, "job-local-time-time").content, expected);
    assert.deepEqual(host.utcOffsetCalls, [ts]);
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
    assert.ok(findByText(tree, "退出码 1"));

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

test("operation flow is scoped to the routed session and keeps panel state per session", async () => {
  const operations = [
    makeOperation({
      id: "job-s1-read",
      sessionId: "s1",
      summary: "ssh: s1-read",
      output: "s1-read-output",
    }),
    makeOperation({
      id: "job-s1-write",
      sessionId: "s1",
      summary: "ssh: s1-write",
      readOnly: false,
      write: true,
      needsConfirm: true,
      output: "s1-write-output",
    }),
    makeOperation({
      id: "job-s2-read",
      sessionId: "s2",
      summary: "ssh: s2-read",
      output: "s2-read-output",
    }),
    makeOperation({
      id: "job-unscoped",
      sessionId: "",
      summary: "ssh: unscoped",
    }),
  ];
  const host = startWindow(
    {
      connections: [sshConnection],
      operations,
      auditCount: 4,
    },
    { sessions: [{ id: "s1" }, { id: "s2" }] }
  );
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "ssh: s1-read"));
    assert.ok(findByText(tree, "ssh: s1-write"));
    assert.equal(findByText(tree, "ssh: s2-read"), null);
    assert.equal(findByText(tree, "ssh: unscoped"), null);
    assert.ok(findByText(tree, "操作 2 条 · 审计 4 条"));

    // Filter and expanded row are stored for s1 only.
    findByKey(tree, "ops-only-write").props.onChange({ checked: true });
    tree = host.panel.render(view, panelProps);
    assert.equal(findByText(tree, "ssh: s1-read"), null);
    assert.ok(findByText(tree, "ssh: s1-write"));
    findPressableWithText(tree, "ssh: s1-write").props.onPress({ kind: "press" });
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "s1-write-output"));

    // Switching to s2 shows only s2's operations and its own clean filter state.
    const s2Props = { ...panelProps, sessionId: "s2" };
    tree = host.panel.render(view, s2Props);
    assert.ok(findByText(tree, "ssh: s2-read"));
    assert.equal(findByText(tree, "ssh: s1-read"), null);
    assert.equal(findByText(tree, "ssh: s1-write"), null);
    assert.equal(findByText(tree, "ssh: unscoped"), null);
    assert.equal(findByKey(tree, "ops-only-write").props.checked, false);
    assert.equal(findByKey(tree, "ops-filter-conn").props.value, "");
    assert.ok(findByText(tree, "操作 1 条 · 审计 4 条"));

    // Switching back restores s1's filter and expanded row.
    tree = host.panel.render(view, panelProps);
    assert.equal(findByKey(tree, "ops-only-write").props.checked, true);
    assert.ok(findByText(tree, "s1-write-output"));

    // Clear is scoped to the visible session and resets only its filters.
    findByKey(tree, "ops-clear").props.onPress({ kind: "press" });
    const clear = host.requests.filter((r) => r.kind === "clearDisplay").pop();
    assert.ok(clear);
    assert.deepEqual(clear.payload, { sessionIds: ["s1"] });
    tree = host.panel.render(view, panelProps);
    assert.equal(findByKey(tree, "ops-only-write").props.checked, false);
    assert.equal(findByKey(tree, "ops-filter-conn").props.value, "");

    // Without a routed session the panel falls back to the whole stream.
    tree = host.panel.render(view, { ...panelProps, sessionId: "" });
    assert.ok(findByText(tree, "ssh: s1-read"));
    assert.ok(findByText(tree, "ssh: s2-read"));
    assert.ok(findByText(tree, "ssh: unscoped"));
  } finally {
    cleanupWindow(host);
  }
});

test("operation flow includes subagent sessions under the routed parent session", async () => {
  const operations = [
    makeOperation({ id: "job-parent", sessionId: "s1", summary: "ssh: parent-op" }),
    makeOperation({ id: "job-child", sessionId: "s1-child", summary: "ssh: child-op" }),
    makeOperation({ id: "job-grand", sessionId: "s1-grand", summary: "ssh: grand-op" }),
    makeOperation({ id: "job-other", sessionId: "s2-child", summary: "ssh: other-op" }),
    makeOperation({ id: "job-outside", sessionId: "s9", summary: "ssh: outside-op" }),
  ];
  const host = startWindow(
    {
      connections: [sshConnection],
      operations,
    },
    {
      sessions: [
        { id: "s1" },
        { id: "s1-child", parentId: "s1" },
        { id: "s1-grand", parentId: "s1-child" },
        { id: "s2" },
        { id: "s2-child", parentId: "s2" },
      ],
    }
  );
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "ssh: parent-op"));
    assert.ok(findByText(tree, "ssh: child-op"));
    assert.ok(findByText(tree, "ssh: grand-op"));
    assert.equal(findByText(tree, "ssh: other-op"), null);
    assert.equal(findByText(tree, "ssh: outside-op"), null);

    // Clear carries the whole descendant scope.
    findByKey(tree, "ops-clear").props.onPress({ kind: "press" });
    const clear = host.requests.filter((r) => r.kind === "clearDisplay").pop();
    assert.ok(clear);
    assert.deepEqual(clear.payload.sessionIds.slice().sort(), ["s1", "s1-child", "s1-grand"]);

    const s2Tree = host.panel.render(view, { ...panelProps, sessionId: "s2" });
    assert.ok(findByText(s2Tree, "ssh: other-op"));
    assert.equal(findByText(s2Tree, "ssh: parent-op"), null);

    // A child only Sessions.Get can resolve still rolls up to its parent.
    host.setSessions([{ id: "s1" }]);
    host.sessionLookup["ses-unlisted-child"] = { id: "ses-unlisted-child", parentId: "s1" };
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        operations: [
          makeOperation({
            id: "job-unlisted",
            sessionId: "ses-unlisted-child",
            summary: "ssh: unlisted-child-op",
          }),
        ],
      })
    );
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "ssh: unlisted-child-op"));
  } finally {
    cleanupWindow(host);
  }
});

test("panel empty states guide first-run users and the settings page keeps audit controls", async () => {
  const host = startWindow({ connections: [], auditCount: 0 });
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "尚未配置连接"));
    assert.ok(findByText(tree, "暂无远程操作"));
    assert.equal(findByKey(tree, "ops-toolbar"), null, "no filters to show without operations");

    // first run: the empty state opens the new-connection form dialog directly
    findByKey(tree, "ops-empty-open-connections").props.onPress({ kind: "press" });
    assert.equal(host.dialogOpens[host.dialogOpens.length - 1].id, "remote-ops-connection-form-dialog");
    const dialog = formDialog(host);
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "新建连接"));
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    assert.equal(host.dialogCloses, 1);
    assert.equal(host.openDialogId, "");
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "尚未配置连接"));
    // connection management dialog still has its own empty state
    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    dialogTree = renderConnectionsDialog(host);
    assert.ok(findByText(dialogTree, "还没有连接"));
    assert.ok(findByKey(dialogTree, "conn-empty-new"));

    // settings page: output summary switch and audit clear
    host.setSnapshot(makeSnapshot(host, { connections: [], auditCount: 5 }));
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.deepEqual(host.settingsOpens, ["remote-ops"]);
    assert.equal(
      host.dialogOpens.some((open) => open.id === "remote-ops-settings"),
      false
    );
    const settingsTree = host.settingsPage.render(view, {});
    const summaryRow = findByKey(settingsTree, "settings-page-summary-row");
    assert.ok(summaryRow);
    assert.match(summaryRow.props.title, /审计保存脱敏输出摘要/);
    findByKey(settingsTree, "remote-ops-summary-switch").props.onChange({ checked: true });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings"), [
      { kind: "updateSettings", payload: { saveOutputSummary: true } },
    ]);
    assert.equal(findByKey(settingsTree, "remote-ops-permission-details-switch"), null);

    // retention selects default to 200 operations per session and 500 audit entries
    const opLimitSelect = findByKey(settingsTree, "remote-ops-operation-limit");
    assert.ok(opLimitSelect);
    assert.equal(opLimitSelect.props.value, "200");
    const auditLimitSelect = findByKey(settingsTree, "remote-ops-audit-limit");
    assert.ok(auditLimitSelect);
    assert.equal(auditLimitSelect.props.value, "500");
    opLimitSelect.props.onChange({ value: "1000" });
    auditLimitSelect.props.onChange({ value: "2000" });
    assert.ok(
      host.requests.some(
        (r) => r.kind === "updateSettings" && r.payload.operationLimitPerSession === 1000
      )
    );
    assert.ok(
      host.requests.some((r) => r.kind === "updateSettings" && r.payload.auditLimit === 2000)
    );

    // audit export asks the app half for a JSON export; feedback is shown as a toast.
    const exportBtn = findByKey(settingsTree, "remote-ops-export-audit");
    assert.ok(exportBtn);
    assert.equal(exportBtn.props.text, "导出");
    assert.equal(exportBtn.props.disabled, false);
    exportBtn.props.onPress({ kind: "press" });
    assert.ok(host.requests.some((r) => r.kind === "exportAudit"));

    host.confirmQueue.push(true);
    findByKey(settingsTree, "remote-ops-clear-audit").props.onPress({ kind: "press" });
    await flush();
    assert.ok(host.confirmCalls.some((c) => /清空审计记录/.test(c.title)));
    assert.ok(host.requests.some((r) => r.kind === "clearAudit"));

    // with nothing stored the export and clear actions are disabled
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [],
        auditCount: 0,
        settings: {
          saveOutputSummary: false,
          operationLimitPerSession: "1000",
          auditLimit: "2000",
        },
      })
    );
    const emptySettings = host.settingsPage.render(view, {});
    assert.equal(findByKey(emptySettings, "remote-ops-export-audit").props.disabled, true);
    assert.equal(findByKey(emptySettings, "remote-ops-clear-audit").props.disabled, true);
    assert.equal(findByKey(emptySettings, "remote-ops-operation-limit").props.value, "1000");
    assert.equal(findByKey(emptySettings, "remote-ops-audit-limit").props.value, "2000");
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
    assert.equal(findByKey(dialogTree, "write-confirm-icon").props.fill, "status-danger-bg");
    assert.equal(findByKey(dialogTree, "write-confirm-icon-glyph").props.name, "circle-exclamation");
    assert.equal(findByKey(dialogTree, "write-confirm-kind").props.text, "SSH");
    assert.equal(findByKey(dialogTree, "write-confirm-connection").content, "prod-web");
    assert.ok(findByKey(dialogTree, "write-confirm-write"));
    const commandCard = findByKey(dialogTree, "write-confirm-command-card");
    assert.equal(commandCard.props.fill, "bg-weak");
    assert.equal(commandCard.props.border, "border-weak");
    assert.equal(commandCard.props.radius, 8);
    const commandText = findByKey(dialogTree, "write-confirm-command");
    assert.equal(commandText.props.mono, true);
    assert.equal(commandText.props.selectable, true);
    assert.equal(commandText.content, "rm -rf /tmp/x");
    assert.equal(findByKey(dialogTree, "write-confirm-copy").props.variant, "outline");
    assert.equal(findByKey(dialogTree, "write-confirm-deny").props.variant, "ghost");
    assert.equal(findByKey(dialogTree, "write-confirm-run").props.variant, "danger");
    const alwaysButton = findByKey(dialogTree, "write-confirm-always");
    assert.ok(alwaysButton);
    assert.equal(alwaysButton.props.text, "始终允许");
    assert.equal(alwaysButton.props.variant, "outline");
    assert.equal(alwaysButton.props.size, "small");
    const alwaysHint = findByKey(dialogTree, "write-confirm-always-hint");
    assert.ok(alwaysHint);
    assert.equal(
      alwaysHint.content,
      "「始终允许」会记住此连接、工具与读/写类型的全部后续操作。"
    );
    assert.equal(findByKey(dialogTree, "write-confirm-reason"), null);
    findByKey(dialogTree, "write-confirm-copy").props.onPress({ kind: "press" });
    assert.deepEqual(host.copied, ["rm -rf /tmp/x"]);
    alwaysButton.props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-1", decision: "always" } },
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
      payload: { jobId: "job-2", decision: "reject" },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingConfirms: [
          {
            jobId: "job-3",
            connectionId: "c1",
            connectionName: "prod-web",
            kind: "ssh",
            action: "ssh_exec",
            summary: "ssh: echo ok",
            command: "echo ok",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      host.dialogOpens.filter((o) => o.id === "remote-ops-write-confirm").length,
      3
    );
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "echo ok"));
    findByKey(dialogTree, "write-confirm-run").props.onPress({ kind: "press" });
    await flush();
    const allConfirms = host.requests.filter((r) => r.kind === "confirm");
    assert.deepEqual(allConfirms[allConfirms.length - 1], {
      kind: "confirm",
      payload: { jobId: "job-3", decision: "once" },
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
    assert.equal(findByKey(dialogTree, "write-confirm-icon-glyph").props.name, "cloud-upload");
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
    assert.equal(findByKey(dialogTree, "write-confirm-icon-glyph").props.name, "arrow-down-to-line");
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    cleanupWindow(host);
  }
});

test("force-manual import confirmation hides always-allow and uses import copy", async () => {
  const importItem = (jobId) => ({
    jobId,
    connectionId: "c1",
    connectionName: "prod-db",
    kind: "mysql",
    action: "db_import",
    summary: "sql 导入 /ws/dump.sql 3 条语句…",
    command: "sql 导入 /ws/dump.sql\n3 条语句…",
    write: true,
    reason: "SQL 文件导入必须由人工审核确认",
    forceManual: true,
  });
  const host = startWindow({
    connections: [dbConnection],
    pendingConfirms: [importItem("job-imp")],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.openDialogId, "remote-ops-write-confirm");
    const dialog = host.dialogs["remote-ops-write-confirm"];
    assert.ok(dialog);
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认导入 SQL 文件"));
    assert.match(nodeText(dialogTree), /必须人工审核确认/);
    assert.match(nodeText(dialogTree), /SQL 文件导入必须由人工审核确认/);
    assert.equal(findByKey(dialogTree, "write-confirm-icon").props.fill, "status-danger-bg");
    assert.equal(findByKey(dialogTree, "write-confirm-icon-glyph").props.name, "circle-exclamation");
    const commandText = findByKey(dialogTree, "write-confirm-command");
    assert.match(commandText.content, /sql 导入 \/ws\/dump\.sql/);
    assert.equal(findByKey(dialogTree, "write-confirm-always"), null);
    assert.equal(findByKey(dialogTree, "write-confirm-always-hint"), null);
    for (const node of allNodes(dialogTree)) {
      if (!Array.isArray(node.children)) continue;
      assert.ok(
        node.children.every((child) => child !== null && child !== undefined),
        `null child in ${node.props && node.props.key}`
      );
    }
    assert.equal(findByKey(dialogTree, "write-confirm-run").props.variant, "danger");
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-imp", decision: "reject" } },
    ]);
    assert.equal(host.openDialogId, "");
    await new Promise((resolve) => setTimeout(resolve, 80));

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [dbConnection],
        pendingConfirms: [importItem("job-imp-run")],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认导入 SQL 文件"));
    assert.equal(findByKey(dialogTree, "write-confirm-always"), null);
    assert.equal(findByKey(dialogTree, "write-confirm-always-hint"), null);
    findByKey(dialogTree, "write-confirm-run").props.onPress({ kind: "press" });
    await flush();
    const confirms = host.requests.filter((r) => r.kind === "confirm");
    assert.deepEqual(confirms[confirms.length - 1], {
      kind: "confirm",
      payload: { jobId: "job-imp-run", decision: "once" },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [dbConnection],
        pendingConfirms: [
          {
            jobId: "job-normal",
            connectionId: "c1",
            connectionName: "prod-db",
            kind: "mysql",
            action: "db_query",
            summary: "sql: DELETE FROM users",
            command: "DELETE FROM users",
            write: true,
            forceManual: false,
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认远程写操作"));
    const alwaysButton = findByKey(dialogTree, "write-confirm-always");
    assert.ok(alwaysButton);
    assert.equal(alwaysButton.props.text, "始终允许");
    const alwaysHint = findByKey(dialogTree, "write-confirm-always-hint");
    assert.ok(alwaysHint);
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await flush();
    const allConfirms = host.requests.filter((r) => r.kind === "confirm");
    assert.deepEqual(allConfirms[allConfirms.length - 1], {
      kind: "confirm",
      payload: { jobId: "job-normal", decision: "reject" },
    });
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
    assert.deepEqual(
      lastSpec.items.find((item) => item.id === "cancel-operation"),
      { id: "cancel-operation", title: "终止操作", icon: "stop" }
    );
    assert.equal(lastSpec.items.find((item) => item.id === "copy-output").enabled, false);
    assert.equal(host.copied.length, 3);
  } finally {
    cleanupWindow(host);
  }
});

test("operation stream cancels running operations with a button and menu, confirming writes", async () => {
  const baseOps = [
    makeOperation({ id: "job-cancel-read", status: "running", exitCode: null, readOnly: true, write: false }),
    makeOperation({ id: "job-cancel-write", status: "running", exitCode: null, readOnly: false, write: true }),
    makeOperation({ id: "job-cancel-done", status: "ok" }),
    makeOperation({ id: "job-cancel-wait", status: "waiting_confirm", exitCode: null }),
  ];
  const host = startWindow({ connections: [sshConnection], operations: baseOps });
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByKey(tree, "job-cancel-read-cancel"));
    assert.ok(findByKey(tree, "job-cancel-write-cancel"));
    assert.equal(findByKey(tree, "job-cancel-done-cancel"), null);
    assert.equal(findByKey(tree, "job-cancel-wait-cancel"), null);

    // The cancel button is a sibling of the clickable header, not nested inside it.
    const readRow = findByKey(tree, "job-cancel-read-row");
    const readToggle = findByKey(tree, "job-cancel-read-toggle");
    const readCancel = findByKey(tree, "job-cancel-read-cancel");
    assert.ok(allNodes(readRow).includes(readCancel));
    assert.equal(allNodes(readToggle).includes(readCancel), false);

    // Read operation cancels directly without a confirmation dialog.
    readCancel.props.onPress({ kind: "press" });
    assert.equal(host.confirmCalls.length, 0);
    assert.deepEqual(
      host.requests.filter((r) => r.kind === "cancelOperation").map((r) => r.payload),
      [{ id: "job-cancel-read" }]
    );

    // Write operation asks first; declining sends nothing.
    host.confirmQueue.push(false);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    await flush();
    assert.equal(host.confirmCalls.length, 1);
    assert.equal(host.confirmCalls[0].title, "终止操作？");
    assert.equal(host.confirmCalls[0].confirmLabel, "终止");
    assert.equal(host.confirmCalls[0].destructive, true);
    assert.match(host.confirmCalls[0].body, /不会回滚/);
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 1);

    // Confirming sends the request; a stale confirmation after finish sends nothing.
    host.confirmQueue.push(true);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(
      host.requests.filter((r) => r.kind === "cancelOperation").map((r) => r.payload),
      [{ id: "job-cancel-read" }, { id: "job-cancel-write" }]
    );
    host.confirmQueue.push(true);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        operations: [makeOperation({ id: "job-cancel-write", status: "ok" })],
      })
    );
    await flush();
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 2);
    host.setSnapshot(makeSnapshot(host, { connections: [sshConnection], operations: baseOps }));

    // Context menu: running op has the item and picking it cancels; finished op has no item.
    host.menuQueue.push(null);
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-cancel-done-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.equal(host.menuOpens[host.menuOpens.length - 1].items.some((i) => i.id === "cancel-operation"), false);

    host.menuQueue.push("cancel-operation");
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-cancel-read-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.ok(host.menuOpens[host.menuOpens.length - 1].items.some((i) => i.id === "cancel-operation"));
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 3);
  } finally {
    cleanupWindow(host);
  }
});

test("Redis connection form exposes optional auth and database index fields", async () => {
  const host = startWindow({ connections: [sshConnection, redisConnection] });
  try {
    let tree = renderConnections(host);
    assert.ok(findByText(tree, "cache"));
    assert.ok(findByText(tree, "acl@redis.local:6379/2"));
    assert.equal(findByKey(tree, "c3-kind").props.text, "Redis");

    // Creating with the Redis protocol filter selected pre-fills the Redis kind.
    findByKey(tree, "conn-kind-redis").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-redis").props.variant, "contrast");
    assert.ok(findByText(tree, "cache"));
    assert.equal(findByText(tree, "prod-web"), null);
    findByKey(tree, "conn-new").props.onPress({ kind: "press" });
    const dialog = formDialog(host);
    let dialogTree = dialog.render(view, {});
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
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Edit the saved Redis connection: metadata is prefilled and password stays blank.
    const edits = openEditConnectionForm(host, "c3");
    dialogTree = edits.tree;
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
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "添加 SSH、MySQL / PostgreSQL、Redis 或 S3 连接"));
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
    let tree = renderConnections(host);
    assert.ok(findByText(tree, "assets"));
    assert.ok(findByText(tree, "my-bucket @ https://s3.example.com"));
    assert.equal(findByKey(tree, "c4-kind").props.text, "S3");

    // Creating with the S3 protocol filter selected pre-fills the S3 kind.
    findByKey(tree, "conn-kind-s3").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-s3").props.variant, "contrast");
    assert.ok(findByText(tree, "assets"));
    assert.equal(findByText(tree, "prod-web"), null);
    findByKey(tree, "conn-new").props.onPress({ kind: "press" });
    const dialog = formDialog(host);
    let dialogTree = dialog.render(view, {});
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
    for (const key of [
      "form.s3Endpoint",
      "form.s3Region",
      "form.s3Bucket",
      "form.s3AccessKeyId",
      "form.s3SecretAccessKey",
      "form.s3SessionToken",
      "form.s3VirtualHostedStyle",
    ]) {
      assert.ok(findByText(dialogTree, catalogs.zh[key]), key);
    }
    assert.equal(findByText(dialogTree, "Region"), null);
    assert.equal(findByText(dialogTree, "Bucket"), null);
    host.setLocale("ja");
    dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, catalogs.ja["form.s3Region"]));
    assert.ok(findByText(dialogTree, catalogs.ja["form.s3Bucket"]));
    host.setLocale("zh");
    dialogTree = dialog.render(view, {});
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
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Edit the saved S3 connection: metadata is prefilled, secrets stay blank and show a keep placeholder.
    const edits = openEditConnectionForm(host, "c4");
    dialogTree = edits.tree;
    const editFields = () => allNodes(edits.dialog.render(view, {})).filter((node) => node.type === "field");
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
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Empty state mentions S3.
    host.setSnapshot(makeSnapshot(host, { connections: [] }));
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "添加 SSH、MySQL / PostgreSQL、Redis 或 S3 连接"));
  } finally {
    cleanupWindow(host);
  }
});

test("connections dialog filters by protocol, tags, and search, and remembers filters", async () => {
  const host = startWindow({
    connections: [
      { ...sshConnection, tags: ["prod", "web"] },
      { ...dbConnection, tags: ["prod"] },
      { ...s3Connection, tags: ["storage"] },
    ],
  });
  try {
    let tree = renderConnections(host);

    // protocol filter chips show total counts
    assert.ok(findByKey(tree, "conn-kind-filter"));
    assert.equal(findByKey(tree, "conn-kind-all").props.text, "全部 3");
    assert.equal(findByKey(tree, "conn-kind-ssh").props.text, "SSH 1");
    assert.equal(findByKey(tree, "conn-kind-mysql").props.text, "MySQL 1");
    assert.equal(findByKey(tree, "conn-kind-postgres").props.text, "PostgreSQL 0");
    assert.equal(findByKey(tree, "conn-kind-redis").props.text, "Redis 0");
    assert.equal(findByKey(tree, "conn-kind-s3").props.text, "S3 1");

    // tags are rendered as badges on cards and as filter chips
    assert.equal(findByKey(tree, "c1-tag-0").props.text, "prod");
    assert.equal(findByKey(tree, "c1-tag-1").props.text, "web");
    assert.equal(findByKey(tree, "c2-tag-0").props.text, "prod");
    assert.equal(findByKey(tree, "c4-tag-0").props.text, "storage");
    const tagChip = (label) =>
      allNodes(tree).find(
        (node) =>
          node.props &&
          typeof node.props.key === "string" &&
          node.props.key.startsWith("conn-tag-filter-") &&
          node.props.text === label
      );
    assert.ok(findByKey(tree, "conn-tag-filter"));
    assert.deepEqual(
      allNodes(tree)
        .filter(
          (node) =>
            node.props &&
            typeof node.props.key === "string" &&
            node.props.key.startsWith("conn-tag-filter-")
        )
        .map((node) => node.props.text),
      ["prod", "storage", "web"]
    );

    // selecting a protocol renders only that protocol's cards
    findByKey(tree, "conn-kind-mysql").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-mysql").props.variant, "contrast");
    assert.ok(findByText(tree, "app-db"));
    assert.equal(findByText(tree, "prod-web"), null);
    assert.equal(findByText(tree, "assets"), null);
    assert.ok(findByText(tree, "显示 1 / 3 个连接"));

    // tag filter combines with the protocol filter (AND)
    findByKey(tree, "conn-kind-all").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    tagChip("prod").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "app-db"));
    assert.equal(findByText(tree, "assets"), null);
    assert.ok(findByText(tree, "显示 2 / 3 个连接"));
    assert.equal(tagChip("prod").props.variant, "contrast");
    assert.equal(tagChip("web").props.variant, "ghost");

    // search matches name, host, target or tags and combines with active filters
    const searchEditor = findByKey(tree, "conn-search").props.editor;
    searchEditor.SetText("10.0.0.5");
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "prod-web"));
    assert.equal(findByText(tree, "app-db"), null);
    assert.ok(findByText(tree, "显示 1 / 3 个连接"));
    assert.ok(findByKey(tree, "conn-clear-filters"));

    // no matches: filtered empty state with a reset action
    searchEditor.SetText("zzz");
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "没有匹配的连接"));
    assert.ok(findByKey(tree, "conn-reset-filters"));
    assert.equal(findByText(tree, "还没有连接"), null);
    findByKey(tree, "conn-reset-filters").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-all").props.variant, "contrast");
    assert.equal(searchEditor.Text(), "");
    assert.equal(findByKey(tree, "conn-clear-filters"), null);
    assert.ok(findByText(tree, "prod-web"));
    assert.ok(findByText(tree, "app-db"));
    assert.ok(findByText(tree, "assets"));

    // filters are remembered when closing and reopening the manager dialog
    findByKey(tree, "conn-kind-s3").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    findByKey(tree, "connections-dialog-close").props.onPress({ kind: "press" });
    let panelTree = host.panel.render(view, panelProps);
    assert.ok(findByText(panelTree, "暂无远程操作"));
    findByKey(panelTree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-s3").props.variant, "contrast");
    assert.ok(findByText(tree, "assets"));
    assert.equal(findByText(tree, "prod-web"), null);
    assert.ok(findByText(tree, "显示 1 / 3 个连接"));
  } finally {
    cleanupWindow(host);
  }
});

test("connection form edits tags with suggestions and validates tag input", async () => {
  const host = startWindow({
    connections: [
      { ...sshConnection, tags: ["prod", "web"] },
      { ...dbConnection, tags: ["db"] },
    ],
  });
  try {
    const opened = openNewConnectionForm(host);
    const dialog = opened.dialog;
    let dialogTree = opened.tree;
    const suggestionButtons = (tree) =>
      allNodes(tree).filter(
        (node) =>
          node.props &&
          typeof node.props.key === "string" &&
          node.props.key.startsWith("form-tag-suggest-")
      );

    // Existing tags are offered as suggestions.
    assert.deepEqual(
      suggestionButtons(dialogTree).map((node) => node.props.text),
      ["prod", "web", "db"]
    );

    // Pressing a suggestion adds the chip and removes it from suggestions.
    findByKey(dialogTree, "form-tag-suggest-1").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-tag-text-0").content, "web");
    assert.deepEqual(
      suggestionButtons(dialogTree).map((node) => node.props.text),
      ["prod", "db"]
    );

    // Pressing Enter (editor Submitted) adds a tag; duplicates are ignored.
    const tagEditor = () =>
      allNodes(dialog.render(view, {})).find(
        (node) => node.type === "field" && node.props.key === "form-tag-input"
      ).props.editor;
    tagEditor().SetText("ops");
    tagEditor().Submitted.Fire();
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-tag-text-1").content, "ops");
    assert.equal(tagEditor().Text(), "");
    tagEditor().SetText("OPS");
    tagEditor().Submitted.Fire();
    dialogTree = dialog.render(view, {});
    assert.equal(
      allNodes(dialogTree).filter(
        (node) =>
          node.props &&
          typeof node.props.key === "string" &&
          node.props.key.startsWith("form-tag-text-")
      ).length,
      2
    );

    // Overlong tags are rejected with a validation message.
    tagEditor().SetText("x".repeat(33));
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "form-tag-add").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.match(nodeText(findByKey(dialogTree, "form-error")), /32/);

    // Removing a chip works.
    findByKey(dialogTree, "form-tag-remove-0").props.onPress({ kind: "press" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-tag-text-0").content, "ops");
    assert.equal(findByKey(dialogTree, "form-error"), null);

    // Editing a connection loads its saved tags as chips.
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    const edits = openEditConnectionForm(host, "c1");
    const chips = allNodes(edits.tree).filter(
      (node) =>
        node.props &&
        typeof node.props.key === "string" &&
        node.props.key.startsWith("form-tag-text-")
    );
    assert.deepEqual(
      chips.map((node) => node.content),
      ["prod", "web"]
    );
  } finally {
    cleanupWindow(host);
  }
});

test("connection form edits approval scope and saves it", async () => {
  const host = startWindow({
    connections: [{ ...sshConnection, approvalScope: "all" }],
  });
  try {
    const opened = openNewConnectionForm(host);
    const dialog = opened.dialog;
    let dialogTree = opened.tree;
    assert.equal(findByKey(dialogTree, "form-approval-approver"), null);
    const scopeSelect = findByKey(dialogTree, "form-approval-scope");
    assert.ok(scopeSelect);
    assert.equal(scopeSelect.props.value, "inherit");
    assert.deepEqual(scopeSelect.props.options, [
      { value: "inherit", label: "跟随全局设置" },
      { value: "writes", label: "仅写操作" },
      { value: "all", label: "所有操作" },
    ]);
    const safetyRow = findByKey(dialogTree, "form-safety-row");
    assert.ok(safetyRow);
    assert.ok(findByKey(safetyRow, "form-approval-scope"));
    assert.ok(findByKey(safetyRow, "form-readonly-switch"));
    assert.equal(findByKey(safetyRow, "form-approval-approver"), null);

    findByKey(dialogTree, "form-approval-scope").props.onChange({ value: "all" });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-approval-scope").props.value, "all");
    assert.equal(findByKey(dialogTree, "form-readonly-approval-hint"), null);

    // Read-only is a hard guard; the form explains that approval settings only apply to reads.
    findByKey(dialogTree, "form-readonly-switch").props.onChange({ checked: true });
    dialogTree = dialog.render(view, {});
    assert.ok(findByKey(dialogTree, "form-readonly-approval-hint"));
    assert.ok(findByText(dialogTree, "只读连接会直接拒绝写操作"));
    findByKey(dialogTree, "form-readonly-switch").props.onChange({ checked: false });
    dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-readonly-approval-hint"), null);

    const fields = allNodes(dialogTree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;
    editorFor("form-name").SetText("approval-ssh");
    editorFor("form-host").SetText("10.0.0.9");
    editorFor("form-username").SetText("root");
    editorFor("form-sshkey").SetText(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"
    );
    dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.approvalScope, "all");
    assert.equal(
      Object.prototype.hasOwnProperty.call(saves[0].payload, "approvalApprover"),
      false
    );

    // Editing loads the saved approval scope and saves changes.
    const edits = openEditConnectionForm(host, "c1");
    dialogTree = edits.tree;
    assert.equal(findByKey(dialogTree, "form-approval-scope").props.value, "all");
    findByKey(dialogTree, "form-approval-scope").props.onChange({ value: "writes" });
    dialogTree = edits.dialog.render(view, {});
    findByKey(dialogTree, "dialog-save").props.onPress({ kind: "press" });
    const editSaves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(editSaves.length, 2);
    assert.equal(editSaves[1].payload.id, "c1");
    assert.equal(editSaves[1].payload.approvalScope, "writes");
    assert.equal(
      Object.prototype.hasOwnProperty.call(editSaves[1].payload, "approvalApprover"),
      false
    );
  } finally {
    cleanupWindow(host);
  }
});

test("settings page configures global approver, scope and model", async () => {
  const host = startWindow({
    connections: [sshConnection],
    settings: {
      saveOutputSummary: false,
      approvalApprover: "human",
      approvalScope: "writes",
      approvalModel: null,
    },
  });
  try {
    const tree = host.panel.render(view, panelProps);
    // Status bar only shows status; approval controls are not in the footer.
    assert.equal(findByKey(tree, "footer-approval"), null);
    assert.equal(findByKey(tree, "remote-ops-approval-approver"), null);

    findByKey(tree, "remote-ops-open-settings").props.onPress({ kind: "press" });
    assert.deepEqual(host.settingsOpens, ["remote-ops"]);
    let settingsTree = host.settingsPage.render(view, {});
    assert.ok(findByText(settingsTree, "审批"));
    assert.match(
      findByKey(settingsTree, "settings-page-scope-row").props.description,
      /审批方式由全局设置决定/
    );
    const approverSelect = findByKey(settingsTree, "remote-ops-approval-approver");
    assert.ok(approverSelect);
    assert.equal(approverSelect.props.value, "human");
    assert.deepEqual(approverSelect.props.options, [
      { value: "human", label: "人工审批" },
      { value: "auto", label: "自动审批" },
    ]);
    const scopeSelect = findByKey(settingsTree, "remote-ops-approval-scope");
    assert.ok(scopeSelect);
    assert.equal(scopeSelect.props.value, "writes");
    assert.deepEqual(scopeSelect.props.options, [
      { value: "writes", label: "仅写操作" },
      { value: "all", label: "所有操作" },
    ]);
    assert.equal(findByKey(settingsTree, "remote-ops-approval-model-search"), null);
    assert.equal(findByKey(settingsTree, "remote-ops-approval-model"), null);
    assert.equal(findByKey(settingsTree, "remote-ops-approval-extra-prompt"), null);

    // Switching approver/scope sends partial updates.
    approverSelect.props.onChange({ value: "auto" });
    scopeSelect.props.onChange({ value: "all" });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings").slice(-2), [
      { kind: "updateSettings", payload: { approvalApprover: "auto" } },
      { kind: "updateSettings", payload: { approvalScope: "all" } },
    ]);

    // Automatic approval without a model shows the dropdown, warning and privacy hint (no search field).
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        settings: {
          saveOutputSummary: false,
          approvalApprover: "auto",
          approvalScope: "writes",
          approvalModel: null,
          approvalExtraPrompt: "Dialog prompt rule.",
        },
      })
    );
    settingsTree = host.settingsPage.render(view, {});
    assert.ok(findByKey(settingsTree, "settings-page-approval-section"));
    assert.ok(findByKey(settingsTree, "remote-ops-approval-approver"));
    assert.equal(findByKey(settingsTree, "remote-ops-approval-model-search"), null);
    assert.ok(findByKey(settingsTree, "remote-ops-approval-model"));
    assert.ok(findByKey(settingsTree, "remote-ops-approval-scope"));

    const modelSelect = findByKey(settingsTree, "remote-ops-approval-model");
    assert.ok(modelSelect);
    assert.equal(modelSelect.props.value, "");
    assert.deepEqual(
      modelSelect.props.options.map((o) => o.label),
      ["选择审批模型", "OpenAI/GPT-4o mini", "Anthropic/Claude Haiku"]
    );
    assert.ok(findByText(settingsTree, "启用自动审批需要选择审批模型"));
    assert.match(
      findByKey(settingsTree, "settings-page-model-row").props.description,
      /自动审批会将操作内容发送给所选模型提供商/
    );
    assert.equal(findByKey(settingsTree, "remote-ops-approval-scope").props.value, "writes");
    const dialogExtraPrompt = findByKey(settingsTree, "remote-ops-approval-extra-prompt");
    assert.ok(dialogExtraPrompt);
    assert.equal(dialogExtraPrompt.props.editor.Text(), "Dialog prompt rule.");
    dialogExtraPrompt.props.editor.SetText("Dialog updated rule.");
    dialogExtraPrompt.props.onSubmit({});
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings").slice(-1), [
      {
        kind: "updateSettings",
        payload: { approvalExtraPrompt: "Dialog updated rule." },
      },
    ]);

    // The dropdown lists all available models without a search filter.
    assert.deepEqual(
      findByKey(settingsTree, "remote-ops-approval-model").props.options.map((o) => o.label),
      ["选择审批模型", "OpenAI/GPT-4o mini", "Anthropic/Claude Haiku"]
    );

    // Choosing a model from the dropdown sends a normalized update.
    findByKey(settingsTree, "remote-ops-approval-model").props.onChange({
      value: JSON.stringify(["anthropic", "claude-haiku"]),
    });
    assert.deepEqual(host.requests.filter((r) => r.kind === "updateSettings").slice(-1), [
      {
        kind: "updateSettings",
        payload: { approvalModel: { providerId: "anthropic", modelId: "claude-haiku" } },
      },
    ]);

    // Saved model renders selected and clears the warning; missing catalog models stay visible.
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        settings: {
          saveOutputSummary: false,
          approvalApprover: "auto",
          approvalScope: "all",
          approvalModel: { providerId: "gone", modelId: "old-model" },
        },
      })
    );
    settingsTree = host.settingsPage.render(view, {});
    const selectedModelSelect = findByKey(settingsTree, "remote-ops-approval-model");
    assert.equal(selectedModelSelect.props.value, JSON.stringify(["gone", "old-model"]));
    assert.deepEqual(
      selectedModelSelect.props.options.map((o) => o.label),
      ["选择审批模型", "gone/old-model（不可用）", "OpenAI/GPT-4o mini", "Anthropic/Claude Haiku"]
    );
    assert.equal(findByText(settingsTree, "启用自动审批需要选择审批模型"), null);
    assert.equal(findByKey(settingsTree, "remote-ops-approval-scope").props.value, "all");

    // A selected catalog model stays selectable with the full model list shown.
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        settings: {
          saveOutputSummary: false,
          approvalApprover: "auto",
          approvalScope: "writes",
          approvalModel: { providerId: "openai", modelId: "gpt-4o-mini" },
        },
      })
    );
    settingsTree = host.settingsPage.render(view, {});
    const selectedCatalogModel = findByKey(settingsTree, "remote-ops-approval-model");
    assert.equal(selectedCatalogModel.props.value, JSON.stringify(["openai", "gpt-4o-mini"]));
    assert.deepEqual(
      selectedCatalogModel.props.options.map((o) => o.label),
      ["选择审批模型", "OpenAI/GPT-4o mini", "Anthropic/Claude Haiku"]
    );
  } finally {
    cleanupWindow(host);
  }
});

test("dismissing confirmation outside the dialog does not deny and reopens it", async () => {
  const host = startWindow({
    connections: [sshConnection],
    pendingConfirms: [
      {
        jobId: "job-dismiss",
        connectionId: "c1",
        connectionName: "prod-web",
        kind: "ssh",
        action: "ssh_exec",
        summary: "ssh: touch /tmp/x",
        command: "touch /tmp/x",
        write: true,
      },
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.openDialogId, "remote-ops-write-confirm");
    const dialog = host.dialogs["remote-ops-write-confirm"];
    const opensBefore = host.dialogOpens.filter(
      (o) => o.id === "remote-ops-write-confirm"
    ).length;

    // Simulate the host closing the dialog because the user clicked outside or pressed Esc.
    host.openDialogId = "";
    dialog.onDismiss();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(host.requests.filter((r) => r.kind === "confirm").length, 0);
    assert.equal(host.openDialogId, "remote-ops-write-confirm");
    assert.equal(
      host.dialogOpens.filter((o) => o.id === "remote-ops-write-confirm").length,
      opensBefore + 1
    );

    // Explicit close still denies.
    const dialogTree = dialog.render(view, {});
    findByKey(dialogTree, "write-confirm-close").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-dismiss", decision: "reject" } },
    ]);
    assert.equal(host.openDialogId, "");
  } finally {
    cleanupWindow(host);
  }
});

test("window reports interface language to the app half on start and change", async () => {
  const host = startWindow({ connections: [] });
  try {
    await flush();
    let reports = host.requests.filter((r) => r.kind === "reportLocale");
    assert.deepEqual(reports[reports.length - 1], {
      kind: "reportLocale",
      payload: { locale: "zh" },
    });
    host.setLocale("ja");
    await flush();
    reports = host.requests.filter((r) => r.kind === "reportLocale");
    assert.deepEqual(reports[reports.length - 1], {
      kind: "reportLocale",
      payload: { locale: "ja" },
    });
  } finally {
    cleanupWindow(host);
  }
});

test("confirmation dialog explains why manual confirmation is required", async () => {
  const host = startWindow({
    connections: [sshConnection],
    pendingConfirms: [
      {
        jobId: "job-reason",
        connectionId: "c1",
        connectionName: "prod-web",
        kind: "ssh",
        action: "ssh_exec",
        summary: "ssh: rm -rf /tmp/x",
        command: "rm -rf /tmp/x",
        write: true,
        reason: "destructive command",
      },
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const dialog = host.dialogs["remote-ops-write-confirm"];
    const dialogTree = dialog.render(view, {});
    const reasonBox = findByKey(dialogTree, "write-confirm-reason");
    assert.ok(reasonBox);
    assert.equal(reasonBox.props.fill, "status-warning-bg");
    assert.equal(findByKey(dialogTree, "write-confirm-reason-icon").props.name, "warning");
    assert.equal(findByKey(dialogTree, "write-confirm-reason-title").content, "人工确认原因");
    assert.equal(findByKey(dialogTree, "write-confirm-reason-text").content, "destructive command");
    assert.equal(findByKey(dialogTree, "write-confirm-reason-text").props.selectable, true);
    findByKey(dialogTree, "write-confirm-deny").props.onPress({ kind: "press" });
    await new Promise((resolve) => setTimeout(resolve, 80));
  } finally {
    cleanupWindow(host);
  }
});

test("all-operations approval uses generic remote operation wording and accepts approving status", async () => {
  const host = startWindow({
    connections: [sshConnection],
    pendingConfirms: [
      {
        jobId: "job-read",
        connectionId: "c1",
        connectionName: "prod-web",
        kind: "ssh",
        action: "ssh_exec",
        summary: "ssh: ls -la",
        command: "ls -la",
        write: false,
      },
    ],
    operations: [
      makeOperation({
        id: "job-approving",
        summary: "sql: DELETE FROM users",
        status: "approving",
      }),
    ],
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.openDialogId, "remote-ops-write-confirm");
    const dialog = host.dialogs["remote-ops-write-confirm"];
    const dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "确认远程操作"));
    assert.match(nodeText(dialogTree), /请求执行操作/);
    assert.match(nodeText(dialogTree), /ls -la/);
    assert.equal(findByKey(dialogTree, "write-confirm-icon").props.fill, "status-info-bg");
    assert.equal(findByKey(dialogTree, "write-confirm-icon-glyph").props.name, "info");
    assert.equal(findByKey(dialogTree, "write-confirm-write"), null);
    assert.equal(findByKey(dialogTree, "write-confirm-run").props.variant, "outline");
    findByKey(dialogTree, "write-confirm-run").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "confirm"), [
      { kind: "confirm", payload: { jobId: "job-read", decision: "once" } },
    ]);

    const tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "审批中"));
    assert.ok(findByText(tree, "1 进行中"));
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
    assert.equal(connectionsDialog(host).title, "Connections");
    assert.equal(formDialog(host).title, "Connection");
    assert.equal(host.settingsPage.title, "Remote Ops");
    assert.equal(host.commands.open.title, "Remote Ops: Toggle panel");
    assert.equal(host.commands.connections.title, "Remote Ops: Manage connections");

    let tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "Remote Ops"));
    assert.ok(findByText(tree, "No remote operations yet"));
    assert.ok(findByText(tree, "Operations 0 · Audit 2"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "Connections");
    assert.equal(findByKey(tree, "remote-ops-open-settings").props.text, "Settings");

    findByKey(tree, "remote-ops-open-connections").props.onPress({ kind: "press" });
    let dialogTree = renderConnectionsDialog(host);
    assert.ok(findByText(dialogTree, "Connections"));
    assert.ok(findByText(dialogTree, "Protocol"));
    assert.ok(findByText(dialogTree, "Showing 1 of 1 connections"));
    assert.equal(findByKey(dialogTree, "manager-count").content, "1 connection");
    assert.equal(findByKey(dialogTree, "conn-new").props.text, "New connection");
    findByKey(dialogTree, "conn-new").props.onPress({ kind: "press" });
    const formTree = formDialog(host).render(view, {});
    assert.ok(findByText(formTree, "New connection"));
    assert.equal(findByKey(formTree, "form-cancel").props.text, "Cancel");
    findByKey(formTree, "form-cancel").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");

    // Switching the interface language redraws the panel and dialogs immediately.
    host.setLocale("ja");
    tree = host.panel.render(view, panelProps);
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "接続管理");
    dialogTree = renderConnectionsDialog(host);
    assert.ok(findByText(dialogTree, "接続管理"));
    assert.ok(findByText(dialogTree, "プロトコル"));
    assert.ok(findByText(dialogTree, "1 / 1 件の接続を表示"));
    assert.equal(findByKey(dialogTree, "manager-count").content, "1 件の接続");
    assert.equal(findByKey(dialogTree, "conn-new").props.text, "新規接続");
    findByKey(dialogTree, "connections-dialog-close").props.onPress({ kind: "press" });
    tree = host.panel.render(view, panelProps);
    assert.ok(findByText(tree, "リモート操作"));
    assert.ok(findByText(tree, "リモート操作はまだありません"));
    assert.ok(findByText(tree, "操作 0 件 · 監査 2 件"));
    assert.equal(findByKey(tree, "remote-ops-open-connections").props.text, "接続管理");
    const jaSettingsTree = host.settingsPage.render(view, {});
    assert.ok(findByText(jaSettingsTree, "保持ポリシー"));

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
    const tree = host.panel.render(view, panelProps);
    findByKey(tree, "ops-empty-open-connections").props.onPress({ kind: "press" });
    const dialog = formDialog(host);
    let dialogTree = dialog.render(view, {});
    assert.ok(findByText(dialogTree, "New connection"));
    assert.equal(findByKey(dialogTree, "form-cancel").props.text, "Cancel");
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

test("new connection form follows the selected protocol filter", async () => {
  const host = startWindow({ connections: [sshConnection, s3Connection] });
  try {
    let tree = renderConnections(host);
    findByKey(tree, "conn-kind-s3").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "assets"));
    assert.equal(findByText(tree, "prod-web"), null);
    findByKey(tree, "conn-new").props.onPress({ kind: "press" });
    const dialog = formDialog(host);
    let dialogTree = dialog.render(view, {});
    assert.equal(findByKey(dialogTree, "form-kind").props.value, "s3");
    assert.ok(findByText(dialogTree, catalogs.zh["form.s3Bucket"]));
    findByKey(dialogTree, "form-cancel").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-s3").props.variant, "contrast");
    assert.ok(findByText(tree, "assets"));

    // Creating with an empty protocol filter selected pre-fills it and stays there after saving.
    findByKey(tree, "conn-kind-mysql").props.onPress({ kind: "press" });
    tree = renderConnectionsDialog(host);
    assert.ok(findByText(tree, "没有匹配的连接"));
    findByKey(tree, "conn-new").props.onPress({ kind: "press" });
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
    assert.equal(host.openDialogId, "remote-ops-connections-dialog");
    tree = renderConnectionsDialog(host);
    assert.equal(findByKey(tree, "conn-kind-mysql").props.variant, "contrast");
    assert.ok(findByText(tree, "没有匹配的连接"));
  } finally {
    cleanupWindow(host);
  }
});

test("secret prompt pump asks for missing credentials with a masked PromptAsync and sends the answer", async () => {
  const promptItem = {
    id: "secret-job-secret-1",
    mode: "prompt",
    jobId: "job-secret-1",
    secretKind: "sshPassword",
    allowEmpty: false,
    connectionName: "prod-web",
    kind: "ssh",
    target: "deploy@10.0.0.5:22",
  };
  const host = startWindow({ pendingSecrets: [promptItem] });
  try {
    host.promptQueue.push("typed-secret");
    await flush();
    await flush();
    assert.equal(host.promptCalls.length, 1);
    assert.equal(host.promptCalls[0].secret, true);
    assert.match(host.promptCalls[0].body, /prod-web/);
    assert.match(host.promptCalls[0].body, /SSH 密码/);
    assert.match(host.promptCalls[0].body, /deploy@10\.0\.0\.5:22/);
    assert.deepEqual(
      host.requests.filter((r) => r.kind === "provideSecret"),
      [{ kind: "provideSecret", payload: { id: "secret-job-secret-1", value: "typed-secret" } }]
    );
    host.setSnapshot(makeSnapshot(host, { pendingSecrets: [promptItem] }));
    await flush();
    assert.equal(host.promptCalls.length, 1);
  } finally {
    cleanupWindow(host);
  }
});

test("secret prompt re-prompts after an empty required answer and allows empty for Redis", async () => {
  const promptItem = {
    id: "secret-job-2",
    mode: "prompt",
    jobId: "job-2",
    secretKind: "dbPassword",
    allowEmpty: false,
    connectionName: "app-db",
    kind: "mysql",
    target: "app@db.local:3306/app",
  };
  const host = startWindow({ pendingSecrets: [promptItem] });
  try {
    host.promptQueue.push("", "dbpw");
    await flush();
    await flush();
    assert.equal(host.promptCalls.length, 2);
    assert.equal(host.alertCalls.length, 1);
    assert.match(host.alertCalls[0].body, /凭据不能为空/);
    assert.match(host.promptCalls[0].body, /数据库密码/);
    assert.deepEqual(host.requests.filter((r) => r.kind === "provideSecret"), [
      { kind: "provideSecret", payload: { id: "secret-job-2", value: "dbpw" } },
    ]);

    host.setSnapshot(
      makeSnapshot(host, {
        pendingSecrets: [
          {
            id: "secret-job-3",
            mode: "prompt",
            jobId: "job-3",
            secretKind: "dbPassword",
            allowEmpty: true,
            connectionName: "cache",
            kind: "redis",
            target: "redis.local:6379/0",
          },
        ],
      })
    );
    host.promptQueue.push("");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.alertCalls.length, 1);
    const secrets = host.requests.filter((r) => r.kind === "provideSecret");
    assert.deepEqual(secrets[secrets.length - 1], {
      kind: "provideSecret",
      payload: { id: "secret-job-3", value: "" },
    });
    assert.match(host.promptCalls[host.promptCalls.length - 1].body, /Redis 密码/);
    assert.match(host.promptCalls[host.promptCalls.length - 1].body, /留空表示无密码/);
  } finally {
    cleanupWindow(host);
  }
});

test("secret prompt sends null on cancel and reports when PromptAsync is unavailable", async () => {
  const item = {
    id: "secret-job-4",
    mode: "prompt",
    jobId: "job-4",
    secretKind: "s3SecretAccessKey",
    allowEmpty: false,
    connectionName: "assets",
    kind: "s3",
    target: "bucket @ us-east-1",
  };
  const host = startWindow({ pendingSecrets: [item] });
  try {
    host.promptQueue.push(null);
    await flush();
    assert.deepEqual(host.requests.filter((r) => r.kind === "provideSecret"), [
      { kind: "provideSecret", payload: { id: "secret-job-4", value: null } },
    ]);
    assert.match(host.promptCalls[0].body, /S3 Secret Access Key/);
    host.promptError = new Error("dialog unavailable");
    host.setSnapshot(
      makeSnapshot(host, {
        pendingSecrets: [{ ...item, id: "secret-job-5", jobId: "job-5" }],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    const calls = host.requests.filter((r) => r.kind === "provideSecret");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].payload.id, "secret-job-5");
    assert.equal(calls[1].payload.value, null);
    assert.match(calls[1].payload.error, /无法打开凭据输入弹窗/);
  } finally {
    cleanupWindow(host);
  }
});

function makeFormPrompt(jobId, overrides = {}) {
  return {
    id: "secret-" + jobId,
    mode: "connectionForm",
    jobId,
    connectionName: "key-conn",
    kind: "ssh",
    target: "deploy@10.0.0.8:22",
    prefill: {
      name: "key-conn",
      kind: "ssh",
      readOnly: false,
      approvalScope: "inherit",
      tags: ["prod"],
      host: "10.0.0.8",
      port: 22,
      username: "deploy",
      auth: "key",
    },
    ...overrides,
  };
}

test("SSH private key prompt opens a prefilled form that requires a passing test and sends addJobId on save", async () => {
  const formPrompt = makeFormPrompt("job-form");
  const host = startWindow({ connections: [], pendingSecrets: [formPrompt] });
  try {
    await flush();
    await flush();
    assert.equal(
      host.dialogOpens[host.dialogOpens.length - 1].id,
      "remote-ops-connection-form-dialog"
    );
    const dialog = formDialog(host);
    let tree = dialog.render(view, {});
    const fields = allNodes(tree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;
    assert.equal(editorFor("form-name").Text(), "key-conn");
    assert.equal(editorFor("form-host").Text(), "10.0.0.8");
    assert.equal(editorFor("form-username").Text(), "deploy");
    assert.equal(editorFor("form-sshkey").Text(), "");
    assert.ok(findByKey(tree, "form-tag-text-0"));

    const fields2 = allNodes(tree).filter((node) => node.type === "field");
    const editorFor2 = (key) => fields2.find((f) => f.props.key === key).props.editor;
    editorFor2("form-sshkey").SetText(
      "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"
    );
    tree = dialog.render(view, {});
    findByKey(tree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.some((r) => r.kind === "saveConnection"), false);
    tree = dialog.render(view, {});
    assert.ok(findByKey(tree, "form-error"));
    assert.match(nodeText(tree), /请先测试连接并通过后再保存/);

    findByKey(tree, "dialog-test").props.onPress({ kind: "press" });
    const tests = host.requests.filter((r) => r.kind === "testConnection");
    assert.equal(tests.length, 1);
    const testId = tests[0].payload.testId;
    assert.equal(tests[0].payload.payload.name, "key-conn");
    assert.equal(tests[0].payload.addJobId, "job-form");

    host.setSnapshot(
      makeSnapshot(host, {
        pendingSecrets: [formPrompt],
        connectionTest: { id: testId, status: "ok", message: "连接成功" },
      })
    );
    tree = dialog.render(view, {});
    findByKey(tree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.addJobId, "job-form");
    assert.equal(saves[0].payload.name, "key-conn");
    assert.match(saves[0].payload.sshKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(host.requests.some((r) => r.kind === "cancelAddConnection"), false);
  } finally {
    cleanupWindow(host);
  }
});

test("SSH key form cancel and dismiss notify the app", async () => {
  const host = startWindow({
    connections: [],
    pendingSecrets: [makeFormPrompt("job-cancel")],
  });
  try {
    await flush();
    await flush();
    let tree = formDialog(host).render(view, {});
    findByKey(tree, "form-cancel").props.onPress({ kind: "press" });
    assert.deepEqual(host.requests.filter((r) => r.kind === "cancelAddConnection"), [
      { kind: "cancelAddConnection", payload: { jobId: "job-cancel" } },
    ]);

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [],
        pendingSecrets: [makeFormPrompt("job-dismiss")],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    host.dialogs["remote-ops-connection-form-dialog"].onDismiss();
    const cancels = host.requests.filter((r) => r.kind === "cancelAddConnection");
    assert.deepEqual(cancels[cancels.length - 1], {
      kind: "cancelAddConnection",
      payload: { jobId: "job-dismiss" },
    });
  } finally {
    cleanupWindow(host);
  }
});

test("SSH key form closes when its pending secret prompt disappears", async () => {
  const host = startWindow({
    connections: [],
    pendingSecrets: [makeFormPrompt("job-stale")],
  });
  try {
    await flush();
    await flush();
    assert.equal(host.openDialogId, "remote-ops-connection-form-dialog");
    host.setSnapshot(makeSnapshot(host, { connections: [], pendingSecrets: [] }));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(host.openDialogId, "");
    assert.equal(host.requests.some((r) => r.kind === "cancelAddConnection"), false);
  } finally {
    cleanupWindow(host);
  }
});

test("update_connection form assist opens the prefilled edit form and saves with id and addJobId", async () => {
  const updatePrompt = {
    id: "secret-job-upd-form",
    mode: "connectionForm",
    jobId: "job-upd-form",
    connectionName: "prod-web",
    kind: "ssh",
    target: "deploy@10.0.0.9:22",
    prefill: {
      id: "c1",
      name: "prod-web",
      kind: "ssh",
      readOnly: false,
      approvalScope: "inherit",
      tags: [],
      host: "10.0.0.9",
      port: 22,
      username: "deploy",
      auth: "key",
    },
  };
  const host = startWindow({
    connections: [sshConnection],
    pendingSecrets: [updatePrompt],
  });
  try {
    await flush();
    await flush();
    assert.equal(
      host.dialogOpens[host.dialogOpens.length - 1].id,
      "remote-ops-connection-form-dialog"
    );
    const dialog = formDialog(host);
    let tree = dialog.render(view, {});
    const fields = allNodes(tree).filter((node) => node.type === "field");
    const editorFor = (key) => fields.find((f) => f.props.key === key).props.editor;
    assert.equal(editorFor("form-name").Text(), "prod-web");
    assert.equal(editorFor("form-host").Text(), "10.0.0.9");
    assert.equal(editorFor("form-username").Text(), "deploy");
    assert.equal(editorFor("form-sshkey").Text(), "");

    findByKey(tree, "dialog-save").props.onPress({ kind: "press" });
    assert.equal(host.requests.some((r) => r.kind === "saveConnection"), false);
    tree = dialog.render(view, {});
    assert.match(nodeText(tree), /请先测试连接并通过后再保存/);

    findByKey(tree, "dialog-test").props.onPress({ kind: "press" });
    const tests = host.requests.filter((r) => r.kind === "testConnection");
    assert.equal(tests.length, 1);
    assert.equal(tests[0].payload.addJobId, "job-upd-form");
    assert.equal(tests[0].payload.payload.id, "c1");
    assert.equal(tests[0].payload.payload.host, "10.0.0.9");
    const testId = tests[0].payload.testId;

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingSecrets: [updatePrompt],
        connectionTest: { id: testId, status: "ok", message: "连接成功" },
      })
    );
    tree = dialog.render(view, {});
    findByKey(tree, "dialog-save").props.onPress({ kind: "press" });
    const saves = host.requests.filter((r) => r.kind === "saveConnection");
    assert.equal(saves.length, 1);
    assert.equal(saves[0].payload.id, "c1");
    assert.equal(saves[0].payload.addJobId, "job-upd-form");
    assert.equal(saves[0].payload.host, "10.0.0.9");
    assert.equal(host.requests.some((r) => r.kind === "cancelAddConnection"), false);

    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        pendingSecrets: [
          {
            ...updatePrompt,
            id: "secret-job-upd-cancel",
            jobId: "job-upd-cancel",
          },
        ],
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    tree = dialog.render(view, {});
    findByKey(tree, "form-cancel").props.onPress({ kind: "press" });
    const cancels = host.requests.filter((r) => r.kind === "cancelAddConnection");
    assert.deepEqual(cancels[cancels.length - 1], {
      kind: "cancelAddConnection",
      payload: { jobId: "job-upd-cancel" },
    });
  } finally {
    cleanupWindow(host);
  }
});

test("settings page shows account import/export section and export action state", () => {
  const host = startWindow({ connections: [sshConnection, dbConnection] });
  try {
    const tree = host.settingsPage.render(view, {});
    assert.ok(findByKey(tree, "settings-page-vault-section"));
    assert.ok(findByText(tree, "账号导入导出"));
    const exportBtn = findByKey(tree, "remote-ops-vault-export");
    assert.ok(exportBtn);
    assert.equal(exportBtn.props.disabled, false);
    exportBtn.props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-vault-export-dialog");
    assert.ok(host.dialogs["remote-ops-vault-export-dialog"]);
  } finally {
    cleanupWindow(host);
  }

  const emptyHost = startWindow({ connections: [] });
  try {
    const tree = emptyHost.settingsPage.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-export").props.disabled, true);
  } finally {
    cleanupWindow(emptyHost);
  }

  const busyHost = startWindow({ connections: [sshConnection], vaultBusy: true });
  try {
    const tree = busyHost.settingsPage.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-export").props.disabled, true);
  } finally {
    cleanupWindow(busyHost);
  }
});

test("vault export dialog locks SSH tunnel dependencies and blocks unresolvable tunnels", async () => {
  const host = startWindow({});
  try {
    const c1 = { ...sshConnection, id: "c1", name: "prod-web" };
    const c2 = {
      ...dbConnection,
      id: "c2",
      name: "tunnel-db",
      sshTunnel: "c1",
      status: "disconnected",
      connected: false,
    };
    const c3 = {
      ...dbConnection,
      id: "c3",
      name: "direct-db",
      sshTunnel: "",
      status: "disconnected",
      connected: false,
    };
    const c4 = {
      ...dbConnection,
      id: "c4",
      name: "blocked-db",
      sshTunnel: "missing",
      status: "disconnected",
      connected: false,
    };
    host.setSnapshot(makeSnapshot(host, { connections: [c1, c2, c3, c4], vaultBusy: false }));
    const settingsTree = host.settingsPage.render(view, {});
    findByKey(settingsTree, "remote-ops-vault-export").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "remote-ops-vault-export-dialog");
    const dialog = host.dialogs["remote-ops-vault-export-dialog"];
    let tree = dialog.render(view, {});
    assert.ok(findByKey(tree, "vault-export-dialog-close"));
    const exportList = findByKey(tree, "remote-ops-vault-export-list");
    assert.equal(exportList.props.maxH, 360);
    assert.equal(exportList.props.scrollY, true);
    assert.equal(exportList.children.length, 4);

    let c1Box = findByKey(tree, "remote-ops-vault-export-conn-c1");
    let c2Box = findByKey(tree, "remote-ops-vault-export-conn-c2");
    let c3Box = findByKey(tree, "remote-ops-vault-export-conn-c3");
    let c4Box = findByKey(tree, "remote-ops-vault-export-conn-c4");
    assert.equal(c1Box.props.checked, true);
    assert.equal(c1Box.props.disabled, true);
    assert.equal(c2Box.props.checked, true);
    assert.equal(c2Box.props.disabled, false);
    assert.equal(c3Box.props.checked, true);
    assert.equal(c4Box.props.checked, false);
    assert.equal(c4Box.props.disabled, true);
    const lockedBadge = findByKey(tree, "remote-ops-vault-export-locked-c1");
    assert.ok(lockedBadge);
    assert.equal(lockedBadge.props.text, "隧道依赖");
    assert.ok(
      nodeText(findByKey(tree, "remote-ops-vault-export-row-c4")).includes(
        catalogs.zh["errors.tunnelMissing"]
      )
    );

    c2Box.props.onChange({ checked: false });
    tree = dialog.render(view, {});
    c1Box = findByKey(tree, "remote-ops-vault-export-conn-c1");
    c2Box = findByKey(tree, "remote-ops-vault-export-conn-c2");
    assert.equal(c1Box.props.checked, true);
    assert.equal(c1Box.props.disabled, false);
    assert.equal(c2Box.props.checked, false);

    c1Box.props.onChange({ checked: false });
    tree = dialog.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c1").props.checked, false);

    findByKey(tree, "remote-ops-vault-export-conn-c2").props.onChange({ checked: true });
    tree = dialog.render(view, {});
    c1Box = findByKey(tree, "remote-ops-vault-export-conn-c1");
    assert.equal(c1Box.props.checked, true);
    assert.equal(c1Box.props.disabled, true);

    findByKey(tree, "remote-ops-vault-export-none").props.onPress({ kind: "press" });
    tree = dialog.render(view, {});
    for (const id of ["c1", "c2", "c3", "c4"]) {
      assert.equal(findByKey(tree, "remote-ops-vault-export-conn-" + id).props.checked, false);
    }
    assert.equal(findByKey(tree, "remote-ops-vault-export-confirm").props.disabled, true);

    findByKey(tree, "remote-ops-vault-export-all").props.onPress({ kind: "press" });
    tree = dialog.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c1").props.checked, true);
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c1").props.disabled, true);
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c2").props.checked, true);
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c3").props.checked, true);
    assert.equal(findByKey(tree, "remote-ops-vault-export-conn-c4").props.checked, false);
    assert.equal(findByKey(tree, "remote-ops-vault-export-confirm").props.disabled, false);

    host.promptQueue.push("secret-pass", "secret-pass");
    findByKey(tree, "remote-ops-vault-export-confirm").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "");
    await flush();
    const sent = host.requests.filter((r) => r.kind === "vaultExport");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].payload, {
      selectedIds: ["c1", "c2", "c3"],
      passphrase: "secret-pass",
    });
  } finally {
    cleanupWindow(host);
  }
});

test("vault export confirmation validates passphrases and sends the selected ids", async () => {
  const host = startWindow({ connections: [sshConnection] });
  try {
    const openAndConfirm = async (answers) => {
      const settingsTree = host.settingsPage.render(view, {});
      findByKey(settingsTree, "remote-ops-vault-export").props.onPress({ kind: "press" });
      const dialog = host.dialogs["remote-ops-vault-export-dialog"];
      const tree = dialog.render(view, {});
      for (const answer of answers) host.promptQueue.push(answer);
      findByKey(tree, "remote-ops-vault-export-confirm").props.onPress({ kind: "press" });
      assert.equal(host.openDialogId, "");
      await flush();
    };
    const exportRequests = () => host.requests.filter((r) => r.kind === "vaultExport");

    await openAndConfirm(["secret-pass", "secret-pass"]);
    assert.equal(exportRequests().length, 1);
    assert.deepEqual(exportRequests()[0].payload, {
      selectedIds: ["c1"],
      passphrase: "secret-pass",
    });
    assert.equal(host.promptCalls.length, 2);
    for (const call of host.promptCalls) {
      assert.equal(call.secret, true);
      assert.equal(call.cancelLabel, "取消");
    }
    assert.equal(host.promptCalls[0].title, "设置加密口令");
    assert.equal(host.promptCalls[1].title, "确认加密口令");
    assert.equal(
      host.toasts.filter((toast) => toast[0] === "error").length,
      0
    );

    await openAndConfirm([null]);
    assert.equal(exportRequests().length, 1);
    await openAndConfirm(["secret-pass", null]);
    assert.equal(exportRequests().length, 1);

    await openAndConfirm(["secret-pass", "other-pass"]);
    assert.equal(exportRequests().length, 1);
    assert.ok(
      host.toasts.some(
        (toast) => toast[0] === "error" && toast[2].includes("两次输入的口令不一致")
      )
    );

    await openAndConfirm(["short", "short"]);
    assert.equal(exportRequests().length, 1);
    assert.ok(
      host.toasts.some((toast) => toast[0] === "error" && toast[2].includes("口令至少需要 8"))
    );
  } finally {
    cleanupWindow(host);
  }
});

function treeTextOf(root) {
  return allNodes(root)
    .map((node) => {
      const propText = node.props && typeof node.props.text === "string" ? node.props.text : "";
      const content = typeof node.content === "string" ? node.content : "";
      return propText + " " + content;
    })
    .join(" ");
}

async function captureVaultWindowId(host) {
  host.pickQueue.push(["/tmp/accounts.json"]);
  host.promptQueue.push("import-pass-1");
  const tree = host.settingsPage.render(view, {});
  const button = findByKey(tree, "remote-ops-vault-import");
  assert.ok(button);
  button.props.onPress({ kind: "press" });
  await flush();
  const request = host.requests.filter((r) => r.kind === "vaultImportDecrypt").pop();
  assert.ok(request);
  return request.payload.windowId;
}

test("settings import flow picks a JSON file, prompts for the passphrase and sends a decrypt request", async () => {
  const host = startWindow({ connections: [sshConnection], vaultBusy: false });
  try {
    let tree = host.settingsPage.render(view, {});
    const importButton = findByKey(tree, "remote-ops-vault-import");
    assert.ok(importButton);
    assert.equal(importButton.props.disabled, false);

    host.setSnapshot(makeSnapshot(host, { connections: [sshConnection], vaultBusy: true }));
    tree = host.settingsPage.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-import").props.disabled, true);
    host.setSnapshot(makeSnapshot(host, { connections: [sshConnection], vaultBusy: false }));

    host.pickQueue.push(["/tmp/accounts.json"]);
    host.promptQueue.push("import-pass-1");
    findByKey(host.settingsPage.render(view, {}), "remote-ops-vault-import").props.onPress({
      kind: "press",
    });
    await flush();
    assert.equal(host.pickCalls.length, 1);
    assert.deepEqual(host.pickCalls[0].extensions, ["json"]);
    assert.equal(host.pickCalls[0].title, "选择账号导出文件");
    assert.equal(host.promptCalls.length, 1);
    assert.equal(host.promptCalls[0].secret, true);
    assert.equal(host.promptCalls[0].title, "输入解密口令");
    assert.equal(host.promptCalls[0].confirmLabel, "解密");
    assert.equal(host.promptCalls[0].cancelLabel, "取消");
    const decrypts = host.requests.filter((r) => r.kind === "vaultImportDecrypt");
    assert.equal(decrypts.length, 1);
    assert.equal(decrypts[0].payload.path, "/tmp/accounts.json");
    assert.equal(decrypts[0].payload.passphrase, "import-pass-1");
    assert.equal(typeof decrypts[0].payload.windowId, "string");
    assert.ok(decrypts[0].payload.windowId.length > 0);
    assert.equal(JSON.stringify(host.snapshot).includes("import-pass-1"), false);

    const picksBefore = host.pickCalls.length;
    const promptsBefore = host.promptCalls.length;
    host.pickQueue.push(null);
    findByKey(host.settingsPage.render(view, {}), "remote-ops-vault-import").props.onPress({
      kind: "press",
    });
    await flush();
    assert.equal(host.pickCalls.length, picksBefore + 1);
    assert.equal(host.promptCalls.length, promptsBefore);
    assert.equal(host.requests.filter((r) => r.kind === "vaultImportDecrypt").length, 1);

    host.pickFileError = true;
    const toastMark = host.toasts.length;
    findByKey(host.settingsPage.render(view, {}), "remote-ops-vault-import").props.onPress({
      kind: "press",
    });
    await flush();
    assert.equal(host.promptCalls.length, promptsBefore);
    assert.equal(host.requests.filter((r) => r.kind === "vaultImportDecrypt").length, 1);
    assert.ok(
      host.toasts
        .slice(toastMark)
        .some((toast) => toast[0] === "error" && toast[2].includes("当前环境无法选择文件"))
    );
    host.pickFileError = false;

    host.pickQueue.push(["/tmp/a.json"]);
    host.promptQueue.push(null);
    findByKey(host.settingsPage.render(view, {}), "remote-ops-vault-import").props.onPress({
      kind: "press",
    });
    await flush();
    assert.equal(host.promptCalls.length, promptsBefore + 1);
    assert.equal(host.requests.filter((r) => r.kind === "vaultImportDecrypt").length, 1);

    const originalPick = host.workspace.PickFileAsync;
    host.workspace.PickFileAsync = undefined;
    const noWorkspaceToast = host.toasts.length;
    findByKey(host.settingsPage.render(view, {}), "remote-ops-vault-import").props.onPress({
      kind: "press",
    });
    await flush();
    assert.ok(
      host.toasts
        .slice(noWorkspaceToast)
        .some((toast) => toast[0] === "error" && toast[2].includes("当前环境无法选择文件"))
    );
    assert.equal(host.requests.filter((r) => r.kind === "vaultImportDecrypt").length, 1);
    host.workspace.PickFileAsync = originalPick;
  } finally {
    cleanupWindow(host);
  }
});

test("vault import preview dialog opens only in the initiating window and renders statuses and policy", async () => {
  const host = startWindow({ connections: [] });
  try {
    const wid = await captureVaultWindowId(host);
    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: false,
        vaultImport: {
          id: "vi-other",
          windowId: "other-window",
          entries: [],
          counts: { total: 0, addable: 0, conflict: 0, invalid: 0 },
        },
      })
    );
    assert.equal(host.openDialogId, "");

    const entries = [
      {
        index: 0,
        name: "edge",
        kind: "ssh",
        target: "deploy@10.0.0.5:22",
        hasSecrets: true,
        conflict: false,
      },
      {
        index: 1,
        name: "app-db",
        kind: "mysql",
        target: "app@db.local:3306/app",
        hasSecrets: true,
        conflict: true,
        existingName: "app-db",
      },
      {
        index: 2,
        name: "bad",
        kind: "s3",
        target: "bucket @ us-east-1",
        hasSecrets: false,
        conflict: false,
        invalidReason: "缺少密码",
      },
    ];
    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: false,
        vaultImport: {
          id: "vi-1",
          windowId: wid,
          entries,
          counts: { total: 3, addable: 1, conflict: 1, invalid: 1 },
        },
      })
    );
    assert.equal(host.openDialogId, "remote-ops-vault-import-dialog");
    const dialog = host.dialogs["remote-ops-vault-import-dialog"];
    assert.ok(dialog);
    let tree = dialog.render(view, {});
    assert.ok(findByKey(tree, "vault-import-dialog-close"));
    const importList = findByKey(tree, "vault-import-list");
    assert.equal(importList.props.maxH, 360);
    assert.equal(importList.props.scrollY, true);
    assert.equal(importList.children.length, 3);
    const text = treeTextOf(tree);
    for (const part of [
      "共 3 个连接",
      "新增",
      "含凭据",
      "同名冲突",
      "将跳过",
      "无效",
      "缺少密码",
      "同名连接",
    ]) {
      assert.ok(text.includes(part), part);
    }
    let select = findByKey(tree, "remote-ops-vault-import-policy");
    assert.ok(select);
    assert.equal(select.props.value, "skip");
    assert.deepEqual(
      select.props.options.map((option) => option.value),
      ["skip", "overwrite"]
    );
    assert.equal(findByKey(tree, "remote-ops-vault-import-confirm").props.disabled, false);

    const conflictEntry = {
      index: 0,
      name: "app-db",
      kind: "mysql",
      target: "app@db.local:3306/app",
      hasSecrets: true,
      conflict: true,
      existingName: "app-db",
    };
    const conflictCounts = { total: 1, addable: 0, conflict: 1, invalid: 0 };
    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: false,
        vaultImport: {
          id: "vi-2",
          windowId: wid,
          entries: [conflictEntry],
          counts: conflictCounts,
        },
      })
    );
    tree = dialog.render(view, {});
    assert.ok(treeTextOf(tree).includes("将跳过"));
    assert.equal(findByKey(tree, "remote-ops-vault-import-confirm").props.disabled, true);
    select = findByKey(tree, "remote-ops-vault-import-policy");
    select.props.onChange({ value: "overwrite" });
    tree = dialog.render(view, {});
    assert.ok(treeTextOf(tree).includes("将覆盖"));
    assert.equal(findByKey(tree, "remote-ops-vault-import-confirm").props.disabled, false);

    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: true,
        vaultImport: {
          id: "vi-2",
          windowId: wid,
          entries: [conflictEntry],
          counts: conflictCounts,
        },
      })
    );
    tree = dialog.render(view, {});
    assert.equal(findByKey(tree, "remote-ops-vault-import-confirm").props.disabled, true);
    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: false,
        vaultImport: {
          id: "vi-2",
          windowId: wid,
          entries: [conflictEntry],
          counts: conflictCounts,
        },
      })
    );
    tree = dialog.render(view, {});
    assert.ok(treeTextOf(tree).includes("将覆盖"));
    findByKey(tree, "remote-ops-vault-import-confirm").props.onPress({ kind: "press" });
    const applies = host.requests.filter((r) => r.kind === "vaultImportApply");
    assert.equal(applies.length, 1);
    assert.deepEqual(applies[0].payload, {
      id: "vi-2",
      policy: "overwrite",
      windowId: wid,
    });
  } finally {
    cleanupWindow(host);
  }
});

test("vault import dialog cancel, dismiss, snapshot close and new preview id reset", async () => {
  const host = startWindow({ connections: [] });
  try {
    const wid = await captureVaultWindowId(host);
    const conflictEntry = {
      index: 0,
      name: "app-db",
      kind: "mysql",
      target: "app@db.local:3306/app",
      hasSecrets: true,
      conflict: true,
      existingName: "app-db",
    };
    const conflictCounts = { total: 1, addable: 0, conflict: 1, invalid: 0 };
    const openPreview = (id) => {
      host.setSnapshot(
        makeSnapshot(host, {
          vaultBusy: false,
          vaultImport: {
            id,
            windowId: wid,
            entries: [conflictEntry],
            counts: conflictCounts,
          },
        })
      );
    };

    openPreview("vi-1");
    assert.equal(host.openDialogId, "remote-ops-vault-import-dialog");
    const dialog = host.dialogs["remote-ops-vault-import-dialog"];
    let tree = dialog.render(view, {});
    findByKey(tree, "remote-ops-vault-import-policy").props.onChange({ value: "overwrite" });
    tree = dialog.render(view, {});
    assert.ok(treeTextOf(tree).includes("将覆盖"));
    findByKey(tree, "remote-ops-vault-import-cancel").props.onPress({ kind: "press" });
    assert.equal(host.openDialogId, "");
    let cancels = host.requests.filter((r) => r.kind === "vaultImportCancel");
    assert.equal(cancels.length, 1);
    assert.deepEqual(cancels[0].payload, { id: "vi-1", windowId: wid });
    dialog.onDismiss();
    cancels = host.requests.filter((r) => r.kind === "vaultImportCancel");
    assert.equal(cancels.length, 1);

    host.setSnapshot(
      makeSnapshot(host, {
        vaultBusy: true,
        vaultImport: {
          id: "vi-1",
          windowId: wid,
          entries: [conflictEntry],
          counts: conflictCounts,
        },
      })
    );
    dialog.onDismiss();
    cancels = host.requests.filter((r) => r.kind === "vaultImportCancel");
    assert.equal(cancels.length, 1);

    host.setSnapshot(makeSnapshot(host, { vaultBusy: false, vaultImport: null }));
    const opensBefore = host.dialogOpens.length;
    openPreview("vi-1");
    assert.equal(host.openDialogId, "remote-ops-vault-import-dialog");
    assert.ok(host.dialogOpens.length > opensBefore);
    tree = dialog.render(view, {});
    assert.ok(treeTextOf(tree).includes("将跳过"));

    dialog.onDismiss();
    cancels = host.requests.filter((r) => r.kind === "vaultImportCancel");
    assert.equal(cancels.length, 2);
    assert.deepEqual(cancels[1].payload, { id: "vi-1", windowId: wid });

    const closesBefore = host.dialogCloses;
    host.setSnapshot(makeSnapshot(host, { vaultBusy: false, vaultImport: null }));
    assert.equal(host.openDialogId, "");
    assert.ok(host.dialogCloses > closesBefore);

    openPreview("vi-A");
    tree = dialog.render(view, {});
    findByKey(tree, "remote-ops-vault-import-policy").props.onChange({ value: "overwrite" });
    assert.ok(treeTextOf(dialog.render(view, {})).includes("将覆盖"));
    openPreview("vi-B");
    assert.equal(host.openDialogId, "remote-ops-vault-import-dialog");
    assert.ok(treeTextOf(dialog.render(view, {})).includes("将跳过"));
  } finally {
    cleanupWindow(host);
  }
});
