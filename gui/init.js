// Window half of the remote-ops plugin.
//
// Layout: the side panel has two tab-like views switched from a compact header
// (title + glanceable connection status + "操作流 / 连接管理" switch):
//   - Operations: filter toolbar, live operation stream and a slim footer.
//   - Connections: search, protocol/tag filters and the connection card list.
// New/edit connection opens as its own dialog above the panel, and settings
// live in the plugin's official settings page, so the operation flow never
// shows connection configuration. There are no manual connect/disconnect controls:
// the app half connects automatically and only reports status.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const commands = require("./lib/commands.js");
const messages = require("./lib/messages.js");
const vaultLib = require("./lib/vault.js");

const PANEL_ID = "remote-ops";
const SETTINGS_PAGE_ID = "remote-ops";
const CONNECTIONS_DIALOG_ID = "remote-ops-connections-dialog";
const CONNECTION_FORM_DIALOG_ID = "remote-ops-connection-form-dialog";
const CONFIRM_DIALOG_ID = "remote-ops-write-confirm";
const VAULT_EXPORT_DIALOG_ID = "remote-ops-vault-export-dialog";
const VAULT_IMPORT_DIALOG_ID = "remote-ops-vault-import-dialog";

const KIND_LABEL = { ssh: "SSH", mysql: "MySQL", postgres: "PostgreSQL", redis: "Redis", s3: "S3" };
const CONNECTION_KINDS = ["ssh", "mysql", "postgres", "redis", "s3"];
const OP_STATUS_KEY = {
  queued: "opStatus.queued",
  waiting_confirm: "opStatus.waiting_confirm",
  approving: "opStatus.approving",
  running: "opStatus.running",
  ok: "opStatus.ok",
  error: "opStatus.error",
  denied: "opStatus.denied",
  cancelled: "opStatus.cancelled",
  timeout: "opStatus.timeout",
};
const OP_ACTIVE = { queued: true, waiting_confirm: true, approving: true, running: true };

module.exports = plugin.defineWindow((ctx) => {
  const Contracts = ctx.GetService("Contracts");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const Layout = ctx.GetService("Layout");
  let App = null;
  try {
    App = ctx.GetService("App");
  } catch (e) {
    App = null;
  }
  let Menu = null;
  try {
    Menu = ctx.GetService("Menu");
  } catch (e) {
    Menu = null;
  }
  let System = null;
  try {
    System = ctx.GetService("System");
  } catch (e) {
    System = null;
  }
  let Models = null;
  try {
    Models = ctx.GetService("Models");
  } catch (e) {
    Models = null;
  }
  let Sessions = null;
  try {
    Sessions = ctx.GetService("Sessions");
  } catch (e) {
    Sessions = null;
  }
  let Workspace = null;
  try {
    Workspace = ctx.GetService("Workspace");
  } catch (e) {
    Workspace = null;
  }
  const live = Contracts.Use("remote-ops");
  const rev = ctx.CreateSignal();
  const I18n = ctx.GetService("I18n");
  const windowId =
    "remote-ops-win-" +
    (System && typeof System.RandomId === "function"
      ? String(System.RandomId()).replace(/[^A-Za-z0-9]/g, "")
      : String(Math.random()).replace(/[^0-9]/g, "") + Date.now());

  function t(key, args) {
    try {
      if (I18n && typeof I18n.T === "function") return I18n.T(key, args);
    } catch (e) {
      // ignore
    }
    return key;
  }

  function localeId() {
    try {
      const info = I18n && typeof I18n.Locale === "function" ? I18n.Locale() : null;
      return info && info.id ? String(info.id) : "";
    } catch (e) {
      return "";
    }
  }

  function localeTag() {
    try {
      const info = I18n && typeof I18n.Locale === "function" ? I18n.Locale() : null;
      if (typeof info === "string") return info.trim();
      return info ? String(info.tag || info.id || "").trim() : "";
    } catch (e) {
      return "";
    }
  }

  messages.setTranslator(t);
  if (I18n && I18n.Changed && typeof I18n.Changed.Connect === "function") {
    I18n.Changed.Connect(() => {
      reportLocale();
      rev.Fire();
    });
  }
  if (Models && Models.Changed && typeof Models.Changed.Connect === "function") {
    Models.Changed.Connect(() => rev.Fire());
  }
  let lastSessionShape = sessionHierarchySignature();
  if (Sessions && Sessions.Changed && typeof Sessions.Changed.Connect === "function") {
    Sessions.Changed.Connect(() => {
      const nextShape = sessionHierarchySignature();
      if (nextShape === lastSessionShape) return;
      lastSessionShape = nextShape;
      rev.Fire();
    });
  }

  const ed = {
    name: ctx.CreateEditor(""),
    host: ctx.CreateEditor(""),
    port: ctx.CreateEditor("22"),
    username: ctx.CreateEditor(""),
    sshKey: ctx.CreateEditor(""),
    sshPassphrase: ctx.CreateEditor(""),
    sshPassword: ctx.CreateEditor(""),
    dbHost: ctx.CreateEditor(""),
    dbPort: ctx.CreateEditor("3306"),
    dbName: ctx.CreateEditor(""),
    dbUser: ctx.CreateEditor(""),
    dbPassword: ctx.CreateEditor(""),
    s3Endpoint: ctx.CreateEditor(""),
    s3Region: ctx.CreateEditor("us-east-1"),
    s3Bucket: ctx.CreateEditor(""),
    s3AccessKeyId: ctx.CreateEditor(""),
    s3SecretAccessKey: ctx.CreateEditor(""),
    s3SessionToken: ctx.CreateEditor(""),
    tag: ctx.CreateEditor(""),
    connSearch: ctx.CreateEditor(""),
    approvalExtraPrompt: ctx.CreateEditor(""),
  };
  const editorList = [
    ed.name,
    ed.host,
    ed.port,
    ed.username,
    ed.sshKey,
    ed.sshPassphrase,
    ed.sshPassword,
    ed.dbHost,
    ed.dbPort,
    ed.dbName,
    ed.dbUser,
    ed.dbPassword,
    ed.s3Endpoint,
    ed.s3Region,
    ed.s3Bucket,
    ed.s3AccessKeyId,
    ed.s3SecretAccessKey,
    ed.s3SessionToken,
    ed.tag,
    ed.connSearch,
    ed.approvalExtraPrompt,
  ];
  let syncingApprovalPrompt = false;
  let lastSyncedApprovalPrompt = null;
  for (const editor of editorList) {
    editor.Changed.Connect(() => {
      if (editor === ed.approvalExtraPrompt && syncingApprovalPrompt) return;
      if (form.testId) form.testId = "";
      rev.Fire();
    });
  }
  if (ed.tag && ed.tag.Submitted && typeof ed.tag.Submitted.Connect === "function") {
    ed.tag.Submitted.Connect(() => addFormTag(ed.tag.Text()));
  }
  if (
    ed.approvalExtraPrompt &&
    ed.approvalExtraPrompt.FocusChanged &&
    typeof ed.approvalExtraPrompt.FocusChanged.Connect === "function"
  ) {
    ed.approvalExtraPrompt.FocusChanged.Connect((focused) => {
      if (!focused) saveApprovalExtraPromptFromEditor();
    });
  }

  // Local UI state. The side panel only shows the operation stream; connection
  // management and the connection form are separate modal dialogs.
  const connFilter = { kind: "all", tags: new Set() };
  const form = {
    editingId: "",
    addJobId: "",
    kind: "ssh",
    auth: "key",
    readOnly: false,
    approvalScope: "inherit",
    sshTunnel: "",
    s3VirtualHostedStyle: false,
    tags: [],
    error: "",
    testId: "",
  };
  let formTestSeq = 0;
  let formOpenedFromManager = false;
  let lastReportedDir = "";
  let lastReportedLocale = "";
  let latestDirectory = "";
  let lastLiveState = "pending";
  // Per-session panel UI state (connection filter, only-write, expanded row).
  const panelStates = new Map();
  const PANEL_STATE_LIMIT = 64;
  let confirming = false;
  let writeConfirm = null;
  const promptedConfirms = {};
  let promptingSecrets = false;
  const promptedSecrets = {};
  const vaultExport = { selected: [] };
  const vaultImportState = { openedId: "", policy: "skip", cancelSentId: "" };

  // ----------------------------------------------------------------- helpers

  function apiNow() {
    try {
      if (live.State() === "active") return live.Get();
    } catch (e) {
      // ignore
    }
    return null;
  }

  function send(kind, payload) {
    const snap = apiNow();
    if (!snap || typeof snap.request !== "function") {
      try {
        Toast.Error(t("toast.title"), t("toast.engineNotReady"));
      } catch (e) {
        // ignore
      }
      return false;
    }
    try {
      snap.request(kind, payload);
      return true;
    } catch (e) {
      try {
        Toast.Error(t("toast.title"), String((e && e.message) || e));
      } catch (e2) {
        // ignore
      }
      return false;
    }
  }

  function panelStateFor(sessionId) {
    const key = sessionId ? String(sessionId) : "";
    let state = panelStates.get(key);
    if (!state) {
      state = { filterConnection: "", onlyWrite: false, expandedOpId: "" };
      panelStates.set(key, state);
      if (panelStates.size > PANEL_STATE_LIMIT) {
        const oldest = panelStates.keys().next().value;
        if (oldest !== undefined && oldest !== key) panelStates.delete(oldest);
      }
    }
    return state;
  }

  function listSessionsSafe() {
    if (!Sessions || typeof Sessions.List !== "function") return [];
    try {
      const list = Sessions.List({ server: "*" });
      if (Array.isArray(list)) return list;
    } catch (e) {
      // fall through to the unfiltered list
    }
    try {
      const list = Sessions.List();
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  // Cheap signature of session membership/parent links; ignores unrelated
  // session updates so streaming titles/busy flags do not redraw the panel.
  function sessionHierarchySignature() {
    const list = listSessionsSafe();
    if (!list.length) return "";
    return list
      .filter((item) => item && typeof item.id === "string" && item.id)
      .map((item) => item.id + ":" + (typeof item.parentId === "string" ? item.parentId : ""))
      .sort()
      .join("|");
  }

  // The panel shows the routed session and every subagent session below it.
  function sessionScopeIds(rootId) {
    const scope = new Set();
    const root = typeof rootId === "string" ? rootId.trim() : "";
    if (!root) return scope;
    scope.add(root);
    const list = listSessionsSafe();
    if (!list.length) return scope;
    let added = true;
    while (added) {
      added = false;
      for (const item of list) {
        if (!item || typeof item.id !== "string" || !item.id || scope.has(item.id)) continue;
        const parentId = typeof item.parentId === "string" ? item.parentId : "";
        if (parentId && scope.has(parentId)) {
          scope.add(item.id);
          added = true;
        }
      }
    }
    return scope;
  }

  // Resolves a session's parent chain through the host when it was not in the
  // list; returns whether the session belongs to the scope, growing it by the
  // matched chain.
  function expandSessionScope(scope, sessionId) {
    let current = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!current) return false;
    if (scope.has(current)) return true;
    if (!Sessions || typeof Sessions.Get !== "function") return false;
    const trail = [];
    while (current && trail.length < 64) {
      if (scope.has(current)) {
        for (const id of trail) scope.add(id);
        return true;
      }
      trail.push(current);
      let node = null;
      try {
        node = Sessions.Get(current);
      } catch (e) {
        node = null;
      }
      if (!node || typeof node !== "object") return false;
      current = typeof node.parentId === "string" ? node.parentId.trim() : "";
    }
    return false;
  }

  function operationInScope(op, scope) {
    const sessionId = op && typeof op.sessionId === "string" ? op.sessionId.trim() : "";
    if (!sessionId) return false;
    return expandSessionScope(scope, sessionId);
  }

  function reportDirectory(directory) {
    const dir = directory ? String(directory) : "";
    if (!dir) return;
    latestDirectory = dir;
    if (dir === lastReportedDir) return;
    if (!apiNow()) return;
    lastReportedDir = dir;
    task.defer(() => {
      const latest = apiNow();
      if (latest && typeof latest.request === "function") {
        latest.request("watchDirectory", { directory: dir });
      } else if (lastReportedDir === dir) {
        lastReportedDir = "";
      }
    });
  }

  function reportRouteDirectory() {
    try {
      if (!App || typeof App.Route !== "function") return;
      const route = App.Route();
      if (route && route.directory) reportDirectory(route.directory);
    } catch (e) {
      // ignore
    }
  }

  function reportLocale() {
    const tag = localeTag();
    if (!tag || tag === lastReportedLocale) return;
    if (!apiNow()) return;
    lastReportedLocale = tag;
    task.defer(() => {
      const latest = apiNow();
      if (latest && typeof latest.request === "function") {
        latest.request("reportLocale", { locale: tag });
      } else if (lastReportedLocale === tag) {
        lastReportedLocale = "";
      }
    });
  }

  function defaultPortForKind(kind) {
    if (kind === "postgres") return 5432;
    if (kind === "redis") return 6379;
    if (kind === "mysql") return 3306;
    if (kind === "s3") return 0;
    return 22;
  }

  function pad2(value) {
    return value < 10 ? "0" + value : String(value);
  }

  function formatTime(ts) {
    try {
      const ms = Number(ts) || 0;
      // The GUI plugin runtime's Date does not apply the computer's time zone;
      // the host reports the local offset for that moment via System.UtcOffset.
      if (System && typeof System.UtcOffset === "function") {
        const offsetSec = Number(System.UtcOffset(ms));
        if (Number.isFinite(offsetSec)) {
          const date = new Date(ms + offsetSec * 1000);
          return pad2(date.getUTCHours()) + ":" + pad2(date.getUTCMinutes()) + ":" + pad2(date.getUTCSeconds());
        }
      }
      const date = new Date(ms);
      return pad2(date.getHours()) + ":" + pad2(date.getMinutes()) + ":" + pad2(date.getSeconds());
    } catch (e) {
      return "";
    }
  }

  function formatDuration(ms) {
    const value = Math.max(0, Number(ms) || 0);
    if (value < 1000) return value + "ms";
    if (value < 60000) return (value / 1000).toFixed(1) + "s";
    const minutes = Math.floor(value / 60000);
    const seconds = Math.round((value % 60000) / 1000);
    return minutes + "m" + seconds + "s";
  }

  function opStatusColor(status) {
    if (status === "ok") return "status-success";
    if (status === "error" || status === "denied") return "status-danger";
    if (status === "timeout" || status === "waiting_confirm") return "status-warning";
    if (status === "running" || status === "approving") return "status-info";
    return "text-weaker";
  }

  // Drops the empty slots of a conditionally built children list.
  function kids(list) {
    const out = [];
    for (const item of list) {
      if (item !== null && item !== undefined && item !== false) out.push(item);
    }
    return out;
  }

  function statusDot(color, size, key) {
    const d = size || 7;
    const props = { w: d, h: d, radius: 999, fill: color };
    if (key) props.key = key;
    return ui.box(props);
  }

  function engineNotReady() {
    try {
      Toast.Error(t("toast.title"), t("toast.engineNotReady"));
    } catch (e) {
      // ignore
    }
  }

  function opStatusLabel(status) {
    const key = OP_STATUS_KEY[status];
    return key ? t(key) : status || "";
  }

  // ------------------------------------------------------- connection dialog

  function isConnectionKind(kind) {
    return CONNECTION_KINDS.indexOf(kind) >= 0;
  }

  function connectionKindOf(conn) {
    return conn && isConnectionKind(conn.kind) ? conn.kind : "ssh";
  }

  function allConnectionTags(conns) {
    const list = Array.isArray(conns) ? conns : [];
    const seen = new Set();
    const names = [];
    for (const conn of list) {
      for (const tag of Array.isArray(conn && conn.tags) ? conn.tags : []) {
        const text = String(tag || "").trim();
        if (!text) continue;
        const key = text.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(text);
      }
    }
    return names.sort((a, b) => a.localeCompare(b));
  }

  function isTagSelected(tag) {
    const key = String(tag || "").trim().toLowerCase();
    if (!key) return false;
    for (const item of connFilter.tags) {
      if (String(item).toLowerCase() === key) return true;
    }
    return false;
  }

  function filteredConnections(snap) {
    const conns = snap && Array.isArray(snap.connections) ? snap.connections : [];
    const query = String(ed.connSearch.Text() || "").trim().toLowerCase();
    return conns.filter((conn) => {
      if (connFilter.kind !== "all" && connectionKindOf(conn) !== connFilter.kind) return false;
      if (connFilter.tags.size) {
        const tags = new Set((Array.isArray(conn.tags) ? conn.tags : []).map((tag) => String(tag).toLowerCase()));
        for (const tag of connFilter.tags) if (!tags.has(String(tag).toLowerCase())) return false;
      }
      if (query) {
        const haystack = [
          conn.name,
          conn.id,
          conn.kind,
          KIND_LABEL[conn.kind] || conn.kind,
          conn.target,
          ...(Array.isArray(conn.tags) ? conn.tags : []),
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(query)) return false;
      }
      return true;
    });
  }

  function setConnectionKind(kind) {
    connFilter.kind = kind === "all" || !isConnectionKind(kind) ? "all" : kind;
    rev.Fire();
  }

  function toggleConnectionTag(tag) {
    const value = String(tag || "").trim();
    if (!value) return;
    const key = value.toLowerCase();
    for (const item of Array.from(connFilter.tags)) {
      if (String(item).toLowerCase() === key) {
        connFilter.tags.delete(item);
        rev.Fire();
        return;
      }
    }
    connFilter.tags.add(value);
    rev.Fire();
  }

  function resetConnectionFilters() {
    connFilter.kind = "all";
    connFilter.tags.clear();
    if (ed.connSearch.Text()) ed.connSearch.SetText("");
    rev.Fire();
  }

  function resetFormFor(conn, defaultKind) {
    form.editingId = conn ? conn.id : "";
    form.addJobId = "";
    form.kind = conn
      ? connectionKindOf(conn)
      : isConnectionKind(defaultKind)
        ? defaultKind
        : "ssh";
    form.auth = conn && conn.kind === "ssh" ? (conn.auth === "password" ? "password" : "key") : "key";
    form.readOnly = conn ? conn.readOnly === true : false;
    form.approvalScope =
      conn && conn.approvalScope !== undefined
        ? commands.normalizeConnectionApprovalScope(conn.approvalScope, "inherit")
        : commands.legacyConnectionScope(conn && conn.approvalMode);
    form.sshTunnel = conn && conn.kind !== "ssh" ? conn.sshTunnel || "" : "";
    form.s3VirtualHostedStyle = conn && conn.kind === "s3" ? conn.s3VirtualHostedStyle === true : false;
    form.tags = Array.isArray(conn && conn.tags) ? conn.tags.slice() : [];
    form.error = "";
    form.testId = "";

    ed.name.SetText(conn ? conn.name || "" : "");
    ed.host.SetText(conn && conn.kind === "ssh" ? conn.host || "" : "");
    ed.port.SetText(conn && conn.kind === "ssh" ? String(conn.port || 22) : "22");
    ed.username.SetText(conn && conn.kind === "ssh" ? conn.username || "" : "");
    ed.sshKey.SetText("");
    ed.sshPassphrase.SetText("");
    ed.sshPassword.SetText("");
    const isDbConn = conn && conn.kind !== "ssh" && conn.kind !== "s3";
    ed.dbHost.SetText(isDbConn ? conn.dbHost || "" : "");
    ed.dbPort.SetText(isDbConn ? String(conn.dbPort || defaultPortForKind(conn.kind)) : "3306");
    ed.dbName.SetText(isDbConn ? conn.dbName || "" : "");
    ed.dbUser.SetText(isDbConn ? conn.dbUser || "" : "");
    ed.dbPassword.SetText("");
    const isS3Conn = conn && conn.kind === "s3";
    ed.s3Endpoint.SetText(isS3Conn ? conn.s3Endpoint || "" : "");
    ed.s3Region.SetText(isS3Conn ? conn.s3Region || "us-east-1" : "us-east-1");
    ed.s3Bucket.SetText(isS3Conn ? conn.s3Bucket || "" : "");
    ed.s3AccessKeyId.SetText(isS3Conn ? conn.s3AccessKeyId || "" : "");
    ed.s3SecretAccessKey.SetText("");
    ed.s3SessionToken.SetText("");
    ed.tag.SetText("");
  }

  function clearFormTest(notifyApp) {
    const testId = form.testId || "";
    form.testId = "";
    if (notifyApp && testId) send("clearConnectionTest", { testId });
  }

  function resetManager() {
    form.editingId = "";
    form.addJobId = "";
    form.error = "";
    form.testId = "";
    form.tags = [];
  }

  function isDialogOpen(id) {
    try {
      return typeof Dialog.IsOpen === "function" && Dialog.IsOpen(id) === true;
    } catch (e) {
      return false;
    }
  }

  function openConnectionsDialog() {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    rev.Fire();
    try {
      Dialog.Open(CONNECTIONS_DIALOG_ID);
    } catch (e) {
      // ignore
    }
  }

  function closeConnectionsDialog() {
    try {
      Dialog.Close();
    } catch (e) {
      // ignore
    }
  }

  function openConnectionForm(conn) {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    formOpenedFromManager = isDialogOpen(CONNECTIONS_DIALOG_ID);
    clearFormTest(true);
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    let defaultKind = "ssh";
    if (connFilter.kind !== "all") defaultKind = connFilter.kind;
    else if (conns.length) defaultKind = connectionKindOf(conns[0]);
    const kind = conn ? connectionKindOf(conn) : defaultKind;
    resetFormFor(conn, kind);
    rev.Fire();
    try {
      Dialog.Open(CONNECTION_FORM_DIALOG_ID);
    } catch (e) {
      // ignore
    }
  }

  function closeConnectionForm() {
    const addJobId = form.addJobId || "";
    form.addJobId = "";
    if (addJobId) send("cancelAddConnection", { jobId: addJobId });
    const backToManager = formOpenedFromManager;
    formOpenedFromManager = false;
    clearFormTest(true);
    resetManager();
    rev.Fire();
    try {
      if (backToManager) Dialog.Open(CONNECTIONS_DIALOG_ID);
      else Dialog.Close();
    } catch (e) {
      // ignore
    }
  }

  function addFormTag(raw) {
    const normalized = commands.normalizeTags([raw]);
    if (!normalized.length) return;
    const tag = normalized[0];
    if (tag.length > commands.MAX_CONNECTION_TAG_CHARS) {
      form.error = t("validation.tags.tooLong", { max: commands.MAX_CONNECTION_TAG_CHARS });
      rev.Fire();
      return;
    }
    if (/[\x00-\x1f\x7f]/.test(tag)) {
      form.error = t("validation.tags.control");
      rev.Fire();
      return;
    }
    if (form.tags.length >= commands.MAX_CONNECTION_TAGS) {
      form.error = t("validation.tags.tooMany", { max: commands.MAX_CONNECTION_TAGS });
      rev.Fire();
      return;
    }
    if (!form.tags.some((item) => String(item).toLowerCase() === tag.toLowerCase())) {
      form.tags = form.tags.concat([tag]);
    }
    ed.tag.SetText("");
    clearFormTest(true);
    form.error = "";
    rev.Fire();
  }

  function removeFormTag(tag) {
    const key = String(tag || "").toLowerCase();
    form.tags = form.tags.filter((item) => String(item).toLowerCase() !== key);
    clearFormTest(true);
    form.error = "";
    rev.Fire();
  }

  function setFormKind(kind) {
    if (form.editingId) return;
    clearFormTest(true);
    form.kind =
      kind === "mysql" || kind === "postgres" || kind === "redis" || kind === "s3" ? kind : "ssh";
    if (form.kind === "ssh") {
      const port = ed.port.Text().trim();
      if (!port || port === "3306" || port === "5432" || port === "6379") ed.port.SetText("22");
    } else if (form.kind === "s3") {
      if (!ed.s3Region.Text().trim()) ed.s3Region.SetText("us-east-1");
    } else {
      ed.dbPort.SetText(String(defaultPortForKind(form.kind)));
    }
    form.error = "";
    rev.Fire();
  }

  function buildConnectionFormPayload() {
    const payload =
      form.kind === "s3"
        ? {
            name: ed.name.Text(),
            kind: "s3",
            tags: form.tags.slice(),
            approvalScope: commands.normalizeConnectionApprovalScope(form.approvalScope, "inherit"),
            readOnly: form.readOnly === true,
            s3Endpoint: commands.normalizeS3Endpoint(ed.s3Endpoint.Text()),
            s3Region: String(ed.s3Region.Text()).trim() || "us-east-1",
            s3Bucket: String(ed.s3Bucket.Text()).trim(),
            s3AccessKeyId: String(ed.s3AccessKeyId.Text()).trim(),
            s3SecretAccessKey: ed.s3SecretAccessKey.Text(),
            s3SessionToken: ed.s3SessionToken.Text(),
            s3VirtualHostedStyle: form.s3VirtualHostedStyle === true,
          }
        : {
            name: ed.name.Text(),
            kind: form.kind,
            tags: form.tags.slice(),
            approvalScope: commands.normalizeConnectionApprovalScope(form.approvalScope, "inherit"),
            readOnly: form.readOnly === true,
            host: ed.host.Text(),
            port: ed.port.Text(),
            username: ed.username.Text(),
            auth: form.auth,
            sshKey: ed.sshKey.Text(),
            sshPassphrase: ed.sshPassphrase.Text(),
            sshPassword: ed.sshPassword.Text(),
            dbHost: ed.dbHost.Text(),
            dbPort: ed.dbPort.Text(),
            dbName: ed.dbName.Text(),
            dbUser: ed.dbUser.Text(),
            dbPassword: ed.dbPassword.Text(),
            sshTunnel: form.sshTunnel || "",
          };
    if (form.editingId) payload.id = form.editingId;
    return payload;
  }

  function validateConnectionForm(options) {
    const opts = options || {};
    const snap = apiNow();
    if (!snap) {
      form.error = t("errors.engineNotReady");
      rev.Fire();
      return null;
    }
    if (form.editingId && !snap.connections.some((c) => c.id === form.editingId)) {
      form.error = t("errors.editMissing");
      rev.Fire();
      return null;
    }
    const editing = form.editingId
      ? snap.connections.find((c) => c.id === form.editingId) || null
      : null;
    const payload = buildConnectionFormPayload();
    const validation = commands.validateConnectionInput(payload, editing);
    if (!validation.ok) {
      form.error = validation.errors.join(t("common.listSeparator"));
      rev.Fire();
      return null;
    }
    if (opts.checkDuplicate !== false) {
      const duplicate = commands.findDuplicateConnectionName(
        snap.connections || [],
        payload,
        form.editingId || ""
      );
      if (duplicate) {
        form.error = t("errors.duplicateName", {
          name: duplicate.name || duplicate.id,
          kind: duplicate.kind,
        });
        rev.Fire();
        return null;
      }
    }
    if (!snap.secretsAvailable) {
      form.error = t("errors.secretsUnavailable");
      rev.Fire();
      return null;
    }
    if (payload.kind !== "ssh" && payload.sshTunnel) {
      const exists = snap.connections.some((c) => c.kind === "ssh" && c.id === payload.sshTunnel);
      if (!exists) {
        form.error = t("errors.tunnelMissing");
        rev.Fire();
        return null;
      }
    }
    form.error = "";
    return { snap, payload, editing };
  }

  function submitConnectionForm() {
    const checked = validateConnectionForm();
    if (!checked) return;
    const addJobId = form.addJobId || "";
    if (addJobId) {
      const snap = checked.snap;
      const testState =
        form.testId && snap.connectionTest && snap.connectionTest.id === form.testId
          ? snap.connectionTest
          : null;
      if (!testState || testState.status !== "ok") {
        form.error = t("form.testRequired");
        rev.Fire();
        return;
      }
    }
    const payload = addJobId ? { ...checked.payload, addJobId } : checked.payload;
    if (!send("saveConnection", payload)) {
      form.error = t("errors.saveSubmitFailed");
      rev.Fire();
      return;
    }
    // The tool-driven form save is accounted for by the app half; clearing the
    // job id first keeps the dialog close from cancelling the add job.
    form.addJobId = "";
    // Close the form back to the connection list: the saved connection shows up
    // there once the app half publishes, and a failed save surfaces as a notice.
    const savedKind = isConnectionKind(form.kind) ? form.kind : "all";
    const backToManager = formOpenedFromManager;
    formOpenedFromManager = false;
    clearFormTest(false);
    if (connFilter.kind !== "all" && savedKind !== "all" && connFilter.kind !== savedKind) {
      connFilter.kind = savedKind;
    }
    connFilter.tags.clear();
    if (ed.connSearch.Text()) ed.connSearch.SetText("");
    resetManager();
    try {
      if (backToManager) Dialog.Open(CONNECTIONS_DIALOG_ID);
      else Dialog.Close();
    } catch (e) {
      // ignore
    }
    rev.Fire();
  }

  function testConnectionForm() {
    const checked = validateConnectionForm({ checkDuplicate: false });
    if (!checked) return;
    const testId = "form-test-" + Date.now().toString(36) + "-" + ++formTestSeq;
    form.testId = testId;
    const request = { testId, payload: checked.payload };
    if (form.addJobId) request.addJobId = form.addJobId;
    if (!send("testConnection", request)) {
      form.testId = "";
      form.error = t("errors.testSubmitFailed");
      rev.Fire();
      return;
    }
    rev.Fire();
  }

  function formLabel(text) {
    return ui.text(text, { size: 12, weight: "medium", color: "text-weak" });
  }

  function approvalApproverOptions() {
    return [
      { value: "human", label: t("approvalApprover.human") },
      { value: "auto", label: t("approvalApprover.auto") },
    ];
  }

  function connectionApprovalScopeOptions() {
    return [
      { value: "inherit", label: t("approvalScope.inherit") },
      { value: "writes", label: t("approvalScope.writes") },
      { value: "all", label: t("approvalScope.all") },
    ];
  }

  function globalApprovalScopeOptions() {
    return [
      { value: "writes", label: t("approvalScope.writes") },
      { value: "all", label: t("approvalScope.all") },
    ];
  }

  function retentionOptionOptions(options) {
    return options.map((value) => ({
      value: String(value),
      label: t("settings.retentionOptionLabel", { count: value }),
    }));
  }

  function operationLimitOptions() {
    return retentionOptionOptions(commands.OPERATION_LIMIT_OPTIONS);
  }

  function auditLimitOptions() {
    return retentionOptionOptions(commands.AUDIT_LIMIT_OPTIONS);
  }

  function buildDialogHeader(view, keyPrefix, title, description, onClose) {
    return ui.col({ key: keyPrefix + "-head", w: "full", gap: 0 }, [
      ui.row({ key: keyPrefix + "-title-row", w: "full", px: 16, pt: 14, pb: 10, gap: 8, align: "center" }, [
        ui.col({ key: keyPrefix + "-titles", grow: 1, minW: 0, gap: 2 }, kids([
          ui.text(title, { size: 13, weight: "medium", color: "text-chrome" }),
          description
            ? ui.text(description, { size: 11, color: "text-weaker", wrap: true })
            : null,
        ])),
        ui.iconButton({
          key: keyPrefix + "-close",
          icon: "close",
          label: t("common.close"),
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            if (onClose) onClose();
            else closeConnectionForm();
          }),
        }),
      ]),
      ui.box({ key: keyPrefix + "-divider", w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
    ]);
  }

  function buildBanner(view, opts) {
    const tone = opts.tone === "danger" ? "danger" : opts.tone === "warning" ? "warning" : "info";
    const ink = tone === "danger" ? "status-danger" : tone === "warning" ? "status-warning" : "status-info";
    return ui.row(
      {
        key: opts.key,
        w: "full",
        gap: 6,
        pad: 8,
        radius: 6,
        fill: "status-" + tone + "-bg",
        border: "border-weak",
        align: "center",
      },
      kids([
        ui.icon(tone === "danger" ? "circle-exclamation" : tone === "warning" ? "warning" : "info", {
          size: 14,
          color: ink,
        }),
        ui.text(opts.text, {
          size: 11,
          color: tone === "info" ? "text-base" : ink,
          wrap: true,
          grow: 1,
          minW: 0,
        }),
        opts.onClose
          ? ui.iconButton({
              key: opts.key + "-close",
              icon: "close",
              label: t("common.dismiss"),
              size: "small",
              variant: "ghost",
              onPress: view.Handler(() => {
                opts.onClose();
              }),
            })
          : null,
      ])
    );
  }

  function buildNoticeBanner(view, notice, key) {
    return buildBanner(view, {
      key: key || "notice-" + notice.id,
      tone: notice.level === "error" ? "danger" : "info",
      text: notice.text,
      onClose: () => {
        send("clearNotice", {});
      },
    });
  }

  function buildSecretsBanner(view, key) {
    return buildBanner(view, {
      key: key || "secrets-warning",
      tone: "warning",
      text: t("banner.secrets"),
    });
  }

  function buildFormFields(view, snap, editing) {
    const isEdit = !!form.editingId;
    const body = [];

    body.push(
      ui.row({ key: "form-name-kind", w: "full", gap: 8, align: "end" }, [
        ui.col({ key: "form-name-col", grow: 1, minW: 0, gap: 4 }, [
          formLabel(t("form.name")),
          ui.field({
            key: "form-name",
            editor: ed.name,
            placeholder: t("form.namePlaceholder"),
            w: "full",
            dir: "auto",
          }),
        ]),
        ui.col({ key: "form-kind-col", w: 150, gap: 4 }, [
          formLabel(t("form.type")),
          ui.select({
            key: "form-kind",
            value: form.kind,
            disabled: isEdit,
            options: [
              { value: "ssh", label: "SSH" },
              { value: "mysql", label: "MySQL" },
              { value: "postgres", label: "PostgreSQL" },
              { value: "redis", label: "Redis" },
              { value: "s3", label: "S3" },
            ],
            onChange: view.Handler((ev) => {
              if (ev && ev.value) setFormKind(ev.value);
            }),
          }),
        ]),
      ])
    );

    body.push(
      ui.col({ key: "form-safety-section", w: "full", gap: 6 }, kids([
        ui.row({ key: "form-safety-row", w: "full", gap: 12, align: "end" }, [
          ui.col({ key: "form-approval-scope-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(t("form.approvalScope")),
            ui.select({
              key: "form-approval-scope",
              w: "full",
              value: form.approvalScope,
              options: connectionApprovalScopeOptions(),
              onChange: view.Handler((ev) => {
                form.approvalScope = commands.normalizeConnectionApprovalScope(
                  ev && ev.value,
                  "inherit"
                );
                clearFormTest(true);
                form.error = "";
                rev.Fire();
              }),
            }),
          ]),
          ui.col({ key: "form-readonly-col", w: 180, gap: 4 }, [
            formLabel(t("form.readOnly")),
            ui.row({ key: "form-readonly", w: "full", gap: 8, align: "center" }, [
              ui.switch({
                key: "form-readonly-switch",
                checked: form.readOnly === true,
                onChange: view.Handler((ev) => {
                  form.readOnly = !!(ev && ev.checked);
                  clearFormTest(true);
                  form.error = "";
                  rev.Fire();
                }),
              }),
              ui.text(t("form.readOnlyHint"), {
                key: "form-readonly-text",
                size: 11,
                color: "text-weaker",
                wrap: true,
                grow: 1,
                minW: 0,
              }),
            ]),
          ]),
        ]),
        form.readOnly === true
          ? ui.text(t("form.readOnlyApprovalHint"), {
              key: "form-readonly-approval-hint",
              size: 10,
              color: "text-weaker",
              wrap: true,
            })
          : null,
      ]))
    );

    const selectedTagKeys = new Set(form.tags.map((tag) => String(tag).toLowerCase()));
    const suggestionKeys = new Set();
    const suggestions = [];
    for (const conn of snap.connections || []) {
      for (const tag of Array.isArray(conn.tags) ? conn.tags : []) {
        const text = String(tag || "").trim();
        if (!text) continue;
        const key = text.toLowerCase();
        if (selectedTagKeys.has(key) || suggestionKeys.has(key)) continue;
        suggestionKeys.add(key);
        suggestions.push(text);
        if (suggestions.length >= 8) break;
      }
      if (suggestions.length >= 8) break;
    }
    const tagChips = form.tags.map((tag, index) =>
      ui.row(
        {
          key: "form-tag-chip-" + index,
          gap: 2,
          align: "center",
          px: 6,
          radius: 6,
          fill: "surface-1",
          border: "border-weak",
        },
        [
          ui.text(tag, { key: "form-tag-text-" + index, size: 11, color: "text-base" }),
          ui.iconButton({
            key: "form-tag-remove-" + index,
            icon: "close",
            label: t("form.removeTag"),
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              removeFormTag(tag);
            }),
          }),
        ]
      )
    );
    body.push(
      ui.col({ key: "form-tags-col", w: "full", gap: 6 }, kids([
        formLabel(t("form.tags")),
        form.tags.length
          ? ui.row({ key: "form-tags-list", w: "full", gap: 6, align: "center", wrap: true }, tagChips)
          : null,
        ui.row({ key: "form-tag-input-row", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-tag-input-col", grow: 1, minW: 0, gap: 4 }, [
            ui.field({
              key: "form-tag-input",
              editor: ed.tag,
              placeholder: t("form.tagsPlaceholder"),
              w: "full",
              dir: "auto",
            }),
          ]),
          ui.button({
            key: "form-tag-add",
            text: t("form.addTag"),
            icon: "plus",
            variant: "outline",
            size: "small",
            onPress: view.Handler(() => {
              addFormTag(ed.tag.Text());
            }),
          }),
        ]),
        suggestions.length
          ? ui.row(
              { key: "form-tag-suggestions", w: "full", gap: 6, align: "center", wrap: true },
              [
                ui.text(t("form.tagSuggestions"), {
                  key: "form-tag-suggestions-label",
                  size: 11,
                  color: "text-weaker",
                }),
                ...suggestions.map((tag, index) =>
                  ui.button({
                    key: "form-tag-suggest-" + index,
                    text: tag,
                    variant: "ghost",
                    size: "small",
                    onPress: view.Handler(() => {
                      addFormTag(tag);
                    }),
                  })
                ),
              ]
            )
          : null,
      ]))
    );

    if (!snap.secretsAvailable) {
      body.push(buildSecretsBanner(view, "form-secrets-warning"));
    }

    if (form.kind === "ssh") {
      body.push(
        ui.row({ key: "form-ssh-address", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-host-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(t("form.host")),
            ui.field({
              key: "form-host",
              editor: ed.host,
              placeholder: t("form.hostPlaceholder"),
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-port-col", w: 90, gap: 4 }, [
            formLabel(t("form.port")),
            ui.field({
              key: "form-port",
              editor: ed.port,
              placeholder: "22",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
        ])
      );
      body.push(
        ui.col({ key: "form-user-col", w: "full", gap: 4 }, [
          formLabel(t("form.username")),
          ui.field({
            key: "form-username",
            editor: ed.username,
            placeholder: "deploy",
            w: "full",
            dir: "ltr",
          }),
        ])
      );
      body.push(
        ui.col({ key: "form-auth-col", w: "full", gap: 4 }, [
          formLabel(t("form.auth")),
          ui.select({
            key: "form-auth",
            value: form.auth,
            options: [
              { value: "key", label: t("form.authKey") },
              { value: "password", label: t("form.authPassword") },
            ],
            onChange: view.Handler((ev) => {
              if (!ev || !ev.value) return;
              form.auth = ev.value === "password" ? "password" : "key";
              clearFormTest(true);
              form.error = "";
              rev.Fire();
            }),
          }),
        ])
      );
      if (form.auth === "key") {
        const savedKey =
          editing && editing.kind === "ssh" && editing.auth === "key" && editing.sshKeyChunks > 0;
        body.push(
          ui.col({ key: "form-key-col", w: "full", gap: 4 }, [
            formLabel(t("form.privateKey")),
            ui.field({
              key: "form-sshkey",
              editor: ed.sshKey,
              placeholder: savedKey
                ? t("form.savedKeep")
                : "-----BEGIN OPENSSH PRIVATE KEY-----\n...",
              multiline: true,
              mono: true,
              maxH: 120,
              w: "full",
              dir: "ltr",
            }),
          ])
        );
        const savedPassphrase = editing && editing.kind === "ssh" && editing.auth === "key";
        body.push(
          ui.col({ key: "form-passphrase-col", w: "full", gap: 4 }, [
            formLabel(t("form.passphrase")),
            ui.field({
              key: "form-passphrase",
              editor: ed.sshPassphrase,
              placeholder: savedPassphrase
                ? t("form.savedKeep")
                : t("form.passphrasePlaceholder"),
              secure: true,
              w: "full",
              dir: "ltr",
            }),
          ])
        );
      } else {
        const savedPassword = editing && editing.kind === "ssh" && editing.auth === "password";
        body.push(
          ui.col({ key: "form-sshpassword-col", w: "full", gap: 4 }, [
            formLabel(t("form.sshPassword")),
            ui.field({
              key: "form-sshpassword",
              editor: ed.sshPassword,
              placeholder: savedPassword
                ? t("form.savedKeep")
                : t("form.sshPasswordPlaceholder"),
              secure: true,
              w: "full",
              dir: "ltr",
            }),
          ])
        );
      }
    } else if (form.kind === "s3") {
      const savedS3 = editing && editing.kind === "s3";
      body.push(
        ui.col({ key: "form-s3endpoint-col", w: "full", gap: 4 }, [
          formLabel(t("form.s3Endpoint")),
          ui.field({
            key: "form-s3endpoint",
            editor: ed.s3Endpoint,
            placeholder: t("form.s3EndpointPlaceholder"),
            w: "full",
            mono: true,
            dir: "ltr",
          }),
        ])
      );
      body.push(
        ui.row({ key: "form-s3-location", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-s3region-col", w: 160, gap: 4 }, [
            formLabel(t("form.s3Region")),
            ui.field({
              key: "form-s3region",
              editor: ed.s3Region,
              placeholder: "us-east-1",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-s3bucket-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(t("form.s3Bucket")),
            ui.field({
              key: "form-s3bucket",
              editor: ed.s3Bucket,
              placeholder: "my-bucket",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
        ])
      );
      body.push(
        ui.col({ key: "form-s3accesskeyid-col", w: "full", gap: 4 }, [
          formLabel(t("form.s3AccessKeyId")),
          ui.field({
            key: "form-s3accesskeyid",
            editor: ed.s3AccessKeyId,
            placeholder: "AKIAIOSFODNN7EXAMPLE",
            w: "full",
            mono: true,
            dir: "ltr",
          }),
        ])
      );
      body.push(
        ui.col({ key: "form-s3secretaccesskey-col", w: "full", gap: 4 }, [
          formLabel(t("form.s3SecretAccessKey")),
          ui.field({
            key: "form-s3secretaccesskey",
            editor: ed.s3SecretAccessKey,
            placeholder: savedS3
              ? t("form.savedKeep")
              : t("form.s3SecretPlaceholder"),
            secure: true,
            w: "full",
            dir: "ltr",
          }),
        ])
      );
      body.push(
        ui.col({ key: "form-s3sessiontoken-col", w: "full", gap: 4 }, [
          formLabel(t("form.s3SessionToken")),
          ui.field({
            key: "form-s3sessiontoken",
            editor: ed.s3SessionToken,
            placeholder: savedS3
              ? t("form.savedKeep")
              : t("form.s3SessionPlaceholder"),
            secure: true,
            w: "full",
            dir: "ltr",
          }),
        ])
      );
      body.push(
        ui.row({ key: "form-s3virtualhostedstyle", w: "full", gap: 8, align: "center" }, [
          ui.switch({
            key: "form-s3virtualhostedstyle-switch",
            checked: form.s3VirtualHostedStyle === true,
            onChange: view.Handler((ev) => {
              form.s3VirtualHostedStyle = !!(ev && ev.checked);
              clearFormTest(true);
              form.error = "";
              rev.Fire();
            }),
          }),
          ui.col({ key: "form-s3virtualhostedstyle-text", gap: 1, grow: 1, minW: 0 }, [
            ui.text(t("form.s3VirtualHostedStyle"), {
              size: 12,
              weight: "medium",
              color: "text-base",
            }),
            ui.text(t("form.vhsHint"), { size: 11, color: "text-weaker", wrap: true }),
          ]),
        ])
      );
    } else {
      body.push(
        ui.row({ key: "form-db-address", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-dbhost-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(t("form.host")),
            ui.field({
              key: "form-dbhost",
              editor: ed.dbHost,
              placeholder:
                form.kind === "redis"
                  ? t("form.dbHostPlaceholderRedis")
                  : t("form.dbHostPlaceholder"),
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-dbport-col", w: 90, gap: 4 }, [
            formLabel(t("form.port")),
            ui.field({
              key: "form-dbport",
              editor: ed.dbPort,
              placeholder: form.kind === "postgres" ? "5432" : form.kind === "redis" ? "6379" : "3306",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
        ])
      );
      body.push(
        ui.row({ key: "form-db-ident", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-dbname-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(form.kind === "redis" ? t("form.dbIndex") : t("form.dbName")),
            ui.field({
              key: "form-dbname",
              editor: ed.dbName,
              placeholder: form.kind === "redis" ? "0" : "app",
              w: "full",
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-dbuser-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel(form.kind === "redis" ? t("form.usernameOptional") : t("form.username")),
            ui.field({
              key: "form-dbuser",
              editor: ed.dbUser,
              placeholder:
                form.kind === "redis" ? t("form.dbUserPlaceholderRedis") : "app",
              w: "full",
              dir: "ltr",
            }),
          ]),
        ])
      );
      const savedDbPassword = editing && editing.kind !== "ssh";
      body.push(
        ui.col({ key: "form-dbpassword-col", w: "full", gap: 4 }, [
          formLabel(form.kind === "redis" ? t("form.passwordOptional") : t("form.dbPassword")),
          ui.field({
            key: "form-dbpassword",
            editor: ed.dbPassword,
            placeholder: savedDbPassword
              ? t("form.savedKeep")
              : form.kind === "redis"
                ? t("form.passwordBlank")
                : t("form.dbPasswordPlaceholder"),
            secure: true,
            w: "full",
            dir: "ltr",
          }),
        ])
      );
      const tunnelOptions = [{ value: "", label: t("form.tunnelNone") }];
      for (const c of snap.connections || []) {
        if (c.kind === "ssh") {
          tunnelOptions.push({ value: c.id, label: (c.name || c.id) + " · " + (c.target || "") });
        }
      }
      if (form.sshTunnel && !tunnelOptions.some((o) => o.value === form.sshTunnel)) {
        tunnelOptions.push({ value: form.sshTunnel, label: t("form.tunnelDeleted") });
      }
      body.push(
        ui.col({ key: "form-tunnel-col", w: "full", gap: 4 }, [
          formLabel(t("form.tunnel")),
          ui.select({
            key: "form-tunnel",
            value: form.sshTunnel || "",
            options: tunnelOptions,
            onChange: view.Handler((ev) => {
              form.sshTunnel = ev && ev.value ? ev.value : "";
              clearFormTest(true);
              form.error = "";
              rev.Fire();
            }),
          }),
        ])
      );
    }

    return body;
  }

  function buildConnectionFormView(view, snap) {
    const editing = form.editingId
      ? snap.connections.find((c) => c.id === form.editingId) || null
      : null;
    const isEdit = !!form.editingId;
    const testState =
      form.testId && snap.connectionTest && snap.connectionTest.id === form.testId
        ? snap.connectionTest
        : null;
    const testing = !!(testState && testState.status === "testing");
    // Keep validation and test feedback in a fixed status area outside the
    // scrollable body so it is visible without scrolling, right above the actions.
    const statusItems = [];
    if (form.error) {
      statusItems.push(
        ui.text(t("common.errorPrefix", { message: form.error }), {
          key: "form-error",
          size: 11,
          color: "status-danger",
          wrap: true,
          role: "status",
        })
      );
    }
    if (testState) {
      const ok = testState.status === "ok";
      statusItems.push(
        ui.text(
          testing
            ? t("form.testing")
            : ok
              ? t("form.testSuccess")
              : t("common.errorPrefix", {
                  message: testState.message || t("errors.connectFailed"),
                }),
          {
            key: "form-test-result",
            size: 11,
            color: testing ? "text-weak" : ok ? "status-success" : "status-danger",
            wrap: true,
            role: "status",
          }
        )
      );
    }
    const formChildren = [
      buildDialogHeader(
        view,
        "form",
        isEdit ? t("form.editTitle") : t("form.newTitle"),
        "",
        () => {
          closeConnectionForm();
        }
      ),
      ui.col(
        { key: "form-body", w: "full", px: 16, pt: 12, pb: 8, gap: 12, maxH: 460, scrollY: true },
        buildFormFields(view, snap, editing)
      ),
    ];
    if (statusItems.length) {
      formChildren.push(
        ui.col({ key: "form-status", w: "full", px: 16, pt: 4, gap: 4 }, statusItems)
      );
    }
    formChildren.push(
      ui.row({ key: "form-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" }, [
        ui.button({
          key: "form-cancel",
          text: t("common.cancel"),
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            closeConnectionForm();
          }),
        }),
        ui.spacer(),
        ui.button({
          key: "dialog-test",
          text: t("common.testConnection"),
          variant: "outline",
          size: "small",
          disabled: testing,
          onPress: view.Handler(() => {
            testConnectionForm();
          }),
        }),
        ui.button({
          key: "dialog-save",
          text: t("common.save"),
          variant: "outline",
          size: "small",
          onPress: view.Handler(() => {
            submitConnectionForm();
          }),
        }),
      ])
    );
    return ui.col(
      { key: "remote-ops-connection-form", w: "full", gap: 0 },
      formChildren
    );
  }

  function buildConnectionRow(view, c) {
    const tags = Array.isArray(c.tags) ? c.tags : [];
    const top = [
      ui.text(c.name || t("common.unnamed"), {
        key: c.id + "-name",
        size: 12,
        weight: "medium",
        color: "text-strong",
        maxW: 220,
        minW: 0,
        truncate: true,
      }),
      ui.badge({
        key: c.id + "-kind",
        text: KIND_LABEL[c.kind] || c.kind || "?",
        variant: "subtle",
      }),
    ];
    if (c.readOnly) {
      top.push(
        ui.badge({
          key: c.id + "-readonly",
          text: t("common.readOnly"),
          variant: "warning",
          icon: "lock",
        })
      );
    }
    top.push(
      ui.text(c.target || "", {
        key: c.id + "-target",
        size: 11,
        color: "text-weak",
        mono: true,
        grow: 1,
        minW: 0,
        truncate: true,
        dir: "ltr",
      })
    );
    top.push(
      ui.iconButton({
        key: c.id + "-edit",
        icon: "pencil-line",
        label: t("conn.edit"),
        size: "small",
        variant: "ghost",
        onPress: view.Handler(() => {
          openConnectionForm(c);
        }),
      })
    );
    top.push(
      ui.iconButton({
        key: c.id + "-delete",
        icon: "trash",
        label: t("conn.delete"),
        size: "small",
        variant: "ghost",
        color: "status-danger",
        onPress: view.Handler(() => {
          confirmDeleteConnection(c);
        }),
      })
    );

    return ui.col(
      { key: c.id + "-body", w: "full", gap: 3, px: 10, py: 6 },
      kids([
        ui.row({ key: c.id + "-top", w: "full", gap: 6, align: "center", minW: 0 }, top),
        tags.length
          ? ui.row(
              { key: c.id + "-tags", w: "full", gap: 4, align: "center", wrap: true },
              tags.map((tag, index) =>
                ui.badge({
                  key: c.id + "-tag-" + index,
                  text: String(tag),
                  variant: "subtle",
                })
              )
            )
          : null,
      ])
    );
  }

  function buildConnectionsToolbar(view) {
    return ui.row(
      { key: "conn-toolbar", w: "full", gap: 8, align: "end" },
      [
        ui.col({ key: "conn-search-col", grow: 1, minW: 0, gap: 4 }, [
          ui.field({
            key: "conn-search",
            editor: ed.connSearch,
            placeholder: t("conn.searchPlaceholder"),
            icon: "magnifying-glass",
            clearable: Boolean(ed.connSearch.Text()),
            w: "full",
            dir: "auto",
          }),
        ]),
        ui.button({
          key: "conn-new",
          text: t("common.newConnection"),
          icon: "plus",
          variant: "outline",
          size: "normal",
          onPress: view.Handler(() => {
            openConnectionForm(null);
          }),
        }),
      ]
    );
  }

  function buildConnectionsFilters(view, conns) {
    const counts = { all: conns.length };
    for (const kind of CONNECTION_KINDS) counts[kind] = 0;
    for (const conn of conns) {
      const kind = connectionKindOf(conn);
      counts[kind] = (counts[kind] || 0) + 1;
    }
    const kindButtons = [
      ui.button({
        key: "conn-kind-all",
        text: t("conn.allKinds", { count: counts.all }),
        variant: connFilter.kind === "all" ? "contrast" : "ghost",
        size: "small",
        onPress: view.Handler(() => {
          setConnectionKind("all");
        }),
      }),
      ...CONNECTION_KINDS.map((kind) =>
        ui.button({
          key: "conn-kind-" + kind,
          text: KIND_LABEL[kind] + " " + String(counts[kind] || 0),
          variant: connFilter.kind === kind ? "contrast" : "ghost",
          size: "small",
          onPress: view.Handler(() => {
            setConnectionKind(kind);
          }),
        })
      ),
    ];
    const rows = [
      ui.row(
        { key: "conn-kind-filter", w: "full", gap: 6, align: "center", wrap: true },
        [
          ui.text(t("common.protocol"), {
            key: "conn-kind-label",
            size: 11,
            color: "text-weaker",
          }),
          ...kindButtons,
        ]
      ),
    ];
    const tags = allConnectionTags(conns);
    if (tags.length) {
      rows.push(
        ui.row(
          { key: "conn-tag-filter", w: "full", gap: 6, align: "center", wrap: true },
          [
            ui.text(t("form.tags"), {
              key: "conn-tag-label",
              size: 11,
              color: "text-weaker",
            }),
            ...tags.map((tag, index) =>
              ui.button({
                key: "conn-tag-filter-" + index,
                text: tag,
                variant: isTagSelected(tag) ? "contrast" : "ghost",
                size: "small",
                onPress: view.Handler(() => {
                  toggleConnectionTag(tag);
                }),
              })
            ),
          ]
        )
      );
    }
    return rows;
  }

  function buildConnectionListNodes(view, snap, options) {
    const scroll = !!(options && options.scroll);
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const visible = filteredConnections(snap);
    const nodes = [];
    if (!conns.length) {
      nodes.push(
        ui.col(
          {
            key: "conn-empty",
            w: "full",
            ...(scroll ? { grow: 1 } : {}),
            center: true,
            gap: 8,
            py: scroll ? 24 : 20,
            px: 12,
          },
          [
            ui.icon("server", { size: 22, color: "icon-weaker" }),
            ui.text(t("manager.emptyTitle"), {
              size: 13,
              weight: "semibold",
              color: "text-strong",
            }),
            ui.text(t("manager.emptyHint"), {
              size: 11,
              color: "text-weak",
              textAlign: "center",
              wrap: true,
              maxW: 340,
            }),
            ui.button({
              key: "conn-empty-new",
              text: t("common.newConnection"),
              icon: "plus",
              variant: "outline",
              size: "small",
              onPress: view.Handler(() => {
                openConnectionForm(null);
              }),
            }),
          ]
        )
      );
      return nodes;
    }
    nodes.push(buildConnectionsToolbar(view));
    nodes.push(...buildConnectionsFilters(view, conns));
    const hasFilters =
      connFilter.kind !== "all" ||
      connFilter.tags.size > 0 ||
      String(ed.connSearch.Text() || "").trim().length > 0;
    nodes.push(
      ui.row(
        { key: "conn-result-line", w: "full", gap: 8, align: "center" },
        kids([
          ui.text(
            t("conn.filteredCount", { visible: visible.length, total: conns.length }),
            {
              key: "conn-result-count",
              size: 11,
              color: "text-weaker",
              grow: 1,
              minW: 0,
              truncate: true,
            }
          ),
          hasFilters
            ? ui.button({
                key: "conn-clear-filters",
                text: t("common.clearFilters"),
                variant: "ghost",
                size: "small",
                onPress: view.Handler(() => {
                  resetConnectionFilters();
                }),
              })
            : null,
        ])
      )
    );
    if (!visible.length) {
      nodes.push(
        ui.col(
          {
            key: "conn-empty-filter",
            w: "full",
            ...(scroll ? { grow: 1 } : {}),
            center: true,
            gap: 6,
            py: scroll ? 22 : 18,
            px: 12,
          },
          [
            ui.icon("server", { size: 20, color: "icon-weaker" }),
            ui.text(t("conn.noMatchesTitle"), {
              size: 12,
              weight: "semibold",
              color: "text-strong",
            }),
            ui.text(t("conn.noMatchesHint"), {
              size: 11,
              color: "text-weak",
              textAlign: "center",
              wrap: true,
              maxW: 300,
            }),
            ui.button({
              key: "conn-reset-filters",
              text: t("common.clearFilters"),
              variant: "outline",
              size: "small",
              onPress: view.Handler(() => {
                resetConnectionFilters();
              }),
            }),
          ]
        )
      );
      return nodes;
    }
    const rows = ui.each(
      visible,
      "id",
      (c) =>
        [
          live.Generation(),
          c.id,
          c.name,
          c.readOnly ? "1" : "0",
          c.target,
          ...(Array.isArray(c.tags) ? c.tags : []),
        ].join("|"),
      (c) =>
        ui.col(
          {
            key: c.id + "-card",
            w: "full",
            radius: 8,
            border: "border-weak",
            fill: "surface-1",
            clip: true,
          },
          [buildConnectionRow(view, c)]
        )
    );
    nodes.push(
      ui.col(
        {
          key: "conn-list",
          w: "full",
          ...(scroll ? { grow: 1, minH: 0, scrollY: true, pb: 4 } : {}),
          gap: 6,
        },
        rows
      )
    );
    return nodes;
  }

  function buildConnectionsView(view, snap) {
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const body = [];
    if (!snap.secretsAvailable) body.push(buildSecretsBanner(view, "manager-secrets-warning"));
    if (snap.notice) body.push(buildNoticeBanner(view, snap.notice, "manager-notice"));
    body.push(...buildConnectionListNodes(view, snap, { scroll: true }));

    const footer = ui.frame(
      {
        key: "remote-ops-connections-footer",
        direction: "row",
        w: "full",
        px: 12,
        py: 6,
        gap: 8,
        align: "center",
        borderSides: [1, 0, 0, 0],
        border: "border-weak",
        fill: "bg-weak",
      },
      [
        ui.text(t("manager.count", { count: conns.length }), {
          key: "manager-count",
          size: 11,
          color: "text-weaker",
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        ui.button({
          key: "remote-ops-open-settings",
          text: t("footer.settings"),
          icon: "settings-gear",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            openSettingsPage(true);
          }),
        }),
      ]
    );

    return ui.col({ key: "remote-ops-connections-view", w: "full", grow: 1, minH: 0, gap: 0 }, [
      ui.col(
        {
          key: "remote-ops-connections-body",
          w: "full",
          grow: 1,
          minH: 0,
          gap: 8,
          px: 12,
          pt: 8,
          pb: 6,
        },
        body
      ),
      footer,
    ]);
  }

  function buildConnectionsDialog(view) {
    const snap = apiNow() || { connections: [], secretsAvailable: true, notice: null };
    return ui.col(
      {
        key: "remote-ops-connections-dialog-view",
        w: "full",
        h: "full",
        minH: 0,
        gap: 0,
      },
      [
        buildDialogHeader(
          view,
          "connections-dialog",
          t("panel.connections"),
          "",
          () => {
            closeConnectionsDialog();
          }
        ),
        buildConnectionsView(view, snap),
      ]
    );
  }

  function buildSettingsPageApprovalSection(view, settings) {
    syncApprovalPromptEditor(settings);
    const approval = approvalSettingsState(settings);
    const rows = [
      ui.settingsRow(
        {
          key: "settings-page-approver-row",
          id: "remote-ops-approval-approver",
          title: t("settings.approvalApproverTitle"),
        },
        ui.select({
          key: "remote-ops-approval-approver",
          value: approval.globalApprover,
          options: approvalApproverOptions(),
          onChange: view.Handler((ev) => {
            updateApprovalApprover(ev, approval.globalApprover);
          }),
        })
      ),
    ];
    let missingModel = false;
    if (approval.isAuto) {
      const model = approval.modelState;
      missingModel = model.missingModel;
      rows.push(
        ui.settingsRow(
          {
            key: "settings-page-model-row",
            id: "remote-ops-approval-model",
            title: t("settings.approvalModelTitle"),
            description: model.noModels
              ? t("settings.approvalModelEmpty")
              : t("settings.approvalPrivacyHint"),
          },
          ui.select({
            key: "remote-ops-approval-model",
            value: model.selectedValue,
            options: model.modelOptions,
            onChange: view.Handler((ev) => {
              updateApprovalModelSelection(ev && ev.value);
            }),
          })
        )
      );
    }
    rows.push(
      ui.settingsRow(
        {
          key: "settings-page-scope-row",
          id: "remote-ops-approval-scope",
          title: t("settings.approvalScopeTitle"),
          description: t("settings.approvalModeHint"),
        },
        ui.select({
          key: "remote-ops-approval-scope",
          value: approval.globalScope,
          options: globalApprovalScopeOptions(),
          onChange: view.Handler((ev) => {
            updateApprovalScope(ev, approval.globalScope);
          }),
        })
      )
    );
    const children = [
      ui.text(t("settings.approvalTitle"), {
        key: "settings-page-approval-title",
        size: 12,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.settingsList({ key: "settings-page-approval-list", w: "full" }, rows),
    ];
    if (approval.isAuto) {
      children.push(
        ui.col({ key: "settings-page-approval-extra", w: "full", gap: 4, pt: 4 }, [
          ui.text(t("settings.approvalExtraPromptTitle"), {
            key: "settings-page-approval-extra-title",
            size: 11,
            color: "text-weak",
          }),
          ui.field({
            key: "remote-ops-approval-extra-prompt",
            editor: ed.approvalExtraPrompt,
            placeholder: t("settings.approvalExtraPromptPlaceholder"),
            multiline: true,
            maxH: 140,
            w: "full",
            dir: "auto",
            onSubmit: view.Handler(() => {
              saveApprovalExtraPromptFromEditor();
            }),
          }),
          ui.text(t("settings.approvalExtraPromptHint"), {
            key: "settings-page-approval-extra-hint",
            size: 10,
            color: "text-weaker",
            wrap: true,
          }),
        ])
      );
    }
    if (missingModel) {
      children.push(
        ui.text(t("settings.approvalModelRequired"), {
          key: "settings-page-model-warning",
          size: 10,
          color: "status-warning",
          wrap: true,
          role: "status",
        })
      );
    }
    return ui.col({ key: "settings-page-approval-section", w: "full", gap: 6 }, children);
  }

  function rememberedApprovalConnectionName(snap, entry) {
    if (entry.connectionName) return String(entry.connectionName);
    const conns = snap && Array.isArray(snap.connections) ? snap.connections : [];
    const conn = conns.find((c) => c && c.id === entry.connectionId);
    if (conn && conn.name) return String(conn.name);
    return String(entry.connectionId || "");
  }

  function buildRememberedApprovalsSection(view, snap) {
    const raw = snap && Array.isArray(snap.rememberedApprovals) ? snap.rememberedApprovals : [];
    const entries = raw.filter(
      (entry) =>
        entry &&
        typeof entry === "object" &&
        typeof entry.key === "string" &&
        entry.key &&
        typeof entry.connectionId === "string" &&
        entry.connectionId &&
        typeof entry.tool === "string" &&
        entry.tool &&
        typeof entry.write === "boolean"
    );
    const children = [
      ui.text(t("settings.rememberedTitle"), {
        key: "settings-remembered-title",
        size: 12,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.text(t("settings.rememberedHint"), {
        key: "settings-remembered-hint",
        size: 10,
        color: "text-weaker",
        wrap: true,
      }),
    ];
    if (!entries.length) {
      children.push(
        ui.text(t("settings.rememberedEmpty"), {
          key: "settings-remembered-empty",
          size: 11,
          color: "text-weaker",
          wrap: true,
        })
      );
    } else {
      const rows = entries.map((entry, index) => {
        const connection = rememberedApprovalConnectionName(snap, entry);
        const mode =
          entry.write === true
            ? t("settings.rememberedWrite")
            : t("settings.rememberedRead");
        const label = t("settings.rememberedItem", {
          connection,
          tool: entry.tool || "",
          mode,
        });
        return ui.row(
          { key: `remembered-row-${index}`, w: "full", gap: 12, align: "center" },
          [
            ui.text(label, {
              key: `remembered-label-${index}`,
              size: 11,
              color: "text-base",
              wrap: true,
              grow: 1,
              minW: 0,
            }),
            ui.button({
              key: `remembered-revoke-${index}`,
              text: t("settings.rememberedRevoke"),
              variant: "outline",
              size: "small",
              onPress: view.Handler(() => {
                send("revokeRememberedApproval", { key: entry.key });
              }),
            }),
          ]
        );
      });
      children.push(ui.col({ key: "settings-remembered-list", w: "full", gap: 6 }, rows));
      children.push(
        ui.button({
          key: "remote-ops-clear-remembered",
          text: t("settings.rememberedClear"),
          variant: "danger",
          size: "small",
          onPress: view.Handler(() => {
            confirmClearRememberedApprovals();
          }),
        })
      );
    }
    return ui.col({ key: "settings-remembered-section", w: "full", gap: 6 }, children);
  }

  function buildSettingsPageRetentionSection(view, settings) {
    const retention = retentionSettingsState(settings);
    const rows = [
      ui.settingsRow(
        {
          key: "settings-page-operation-limit-row",
          id: "remote-ops-operation-limit",
          title: t("settings.operationLimitTitle"),
          description: t("settings.operationLimitHint"),
        },
        ui.select({
          key: "remote-ops-operation-limit",
          value: String(retention.operationLimitPerSession),
          options: operationLimitOptions(),
          onChange: view.Handler((ev) => {
            updateOperationLimitPerSession(ev, retention.operationLimitPerSession);
          }),
        })
      ),
      ui.settingsRow(
        {
          key: "settings-page-audit-limit-row",
          id: "remote-ops-audit-limit",
          title: t("settings.auditLimitTitle"),
          description: t("settings.auditLimitHint"),
        },
        ui.select({
          key: "remote-ops-audit-limit",
          value: String(retention.auditLimit),
          options: auditLimitOptions(),
          onChange: view.Handler((ev) => {
            updateAuditLimit(ev, retention.auditLimit);
          }),
        })
      ),
    ];
    return ui.col({ key: "settings-page-retention-section", w: "full", gap: 6 }, [
      ui.text(t("settings.retentionTitle"), {
        key: "settings-page-retention-title",
        size: 12,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.settingsList({ key: "settings-page-retention-list", w: "full" }, rows),
    ]);
  }

  function openVaultExportDialog() {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    if (snap.vaultBusy === true) {
      Toast.Error(t("toast.title"), t("errors.vaultBusy"));
      return;
    }
    const conns = (Array.isArray(snap.connections) ? snap.connections : []).filter(
      (conn) => conn && typeof conn === "object"
    );
    vaultExport.selected = vaultLib
      .resolveExportSelection(conns, conns.map((conn) => String(conn.id)))
      .selectedIds.slice();
    rev.Fire();
    try {
      Dialog.Open(VAULT_EXPORT_DIALOG_ID);
    } catch (e) {
      // ignore
    }
  }

  function buildSettingsPageVaultSection(view, snap) {
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const rows = [
      ui.settingsRow(
        {
          key: "settings-page-vault-export-row",
          id: "remote-ops-vault-export",
          title: t("settings.vaultExportTitle"),
          description: t("settings.vaultExportHint", { count: conns.length }),
        },
        ui.button({
          key: "remote-ops-vault-export",
          text: t("common.export"),
          icon: "download",
          variant: "outline",
          size: "small",
          disabled: conns.length === 0 || snap.vaultBusy === true,
          onPress: view.Handler(() => {
            openVaultExportDialog();
          }),
        })
      ),
      ui.settingsRow(
        {
          key: "settings-page-vault-import-row",
          id: "remote-ops-vault-import",
          title: t("settings.vaultImportTitle"),
          description: t("settings.vaultImportHint"),
        },
        ui.button({
          key: "remote-ops-vault-import",
          text: t("common.import"),
          icon: "upload",
          variant: "outline",
          size: "small",
          disabled: snap.vaultBusy === true,
          onPress: view.Handler(() => {
            task.spawn(() => startVaultImportFlow());
          }),
        })
      ),
    ];
    return ui.col({ key: "settings-page-vault-section", w: "full", gap: 6 }, [
      ui.text(t("settings.vaultTitle"), {
        key: "settings-page-vault-title",
        size: 12,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.settingsList({ key: "settings-page-vault-list", w: "full" }, rows),
    ]);
  }

  function buildVaultExportDialog(view) {
    const snap = apiNow() || { connections: [] };
    const conns = (Array.isArray(snap.connections) ? snap.connections : []).filter(
      (conn) => conn && typeof conn === "object"
    );
    const resolved = vaultLib.resolveExportSelection(conns, vaultExport.selected);
    const selected = new Set(resolved.selectedIds);
    const locked = new Set(resolved.lockedIds);
    const blocked = new Set(resolved.blockedIds);
    const rows = conns.map((conn) => {
      const id = String(conn.id);
      const isBlocked = blocked.has(id);
      const isLocked = locked.has(id);
      const checked = selected.has(id);
      return ui.col(
        {
          key: "remote-ops-vault-export-row-" + id,
          w: "full",
          gap: 4,
          pad: 8,
          radius: 8,
          border: "border-weak",
          fill: "surface-1",
        },
        kids([
          ui.row(
            { key: "remote-ops-vault-export-row-main-" + id, w: "full", gap: 8, align: "center", wrap: true },
            kids([
              ui.checkbox({
                key: "remote-ops-vault-export-conn-" + id,
                text: conn.name || id,
                checked,
                disabled: isBlocked || isLocked,
                onChange: view.Handler((ev) => {
                  if (isBlocked || isLocked) return;
                  const next =
                    ev && ev.checked
                      ? resolved.selectedIds.concat([id])
                      : resolved.selectedIds.filter((item) => item !== id);
                  vaultExport.selected = vaultLib.resolveExportSelection(conns, next).selectedIds;
                  rev.Fire();
                }),
              }),
              ui.badge({
                key: "remote-ops-vault-export-kind-" + id,
                text: KIND_LABEL[conn.kind] || conn.kind || "?",
                variant: "subtle",
              }),
              isLocked
                ? ui.badge({
                    key: "remote-ops-vault-export-locked-" + id,
                    text: t("vault.exportTunnelDependency"),
                    variant: "warning",
                  })
                : null,
            ])
          ),
          ui.text(conn.target || commands.connectionTarget(conn), {
            key: "remote-ops-vault-export-target-" + id,
            size: 11,
            color: "text-weaker",
            wrap: true,
            selectable: true,
          }),
          isBlocked
            ? ui.text(t("errors.tunnelMissing"), {
                key: "remote-ops-vault-export-blocked-" + id,
                size: 11,
                color: "status-danger",
                wrap: true,
              })
            : null,
        ])
      );
    });
    return ui.col({ key: "remote-ops-vault-export-dialog-view", w: "full", gap: 0 }, [
      buildDialogHeader(view, "vault-export-dialog", t("vault.exportTitle"), "", () => {
        try {
          Dialog.Close();
        } catch (e) {
          // ignore
        }
      }),
      ui.col(
        { key: "remote-ops-vault-export-body", w: "full", gap: 10, px: 16, pt: 12, pb: 12 },
        [
          ui.text(t("vault.exportHint"), {
            key: "remote-ops-vault-export-hint",
            size: 11,
            color: "text-weak",
            wrap: true,
          }),
          ui.row({ key: "remote-ops-vault-export-top-actions", w: "full", gap: 6, align: "center" }, [
            ui.button({
              key: "remote-ops-vault-export-all",
              text: t("vault.exportAll"),
              variant: "ghost",
              size: "small",
              onPress: view.Handler(() => {
                vaultExport.selected = vaultLib
                  .resolveExportSelection(conns, conns.map((conn) => String(conn.id)))
                  .selectedIds.slice();
                rev.Fire();
              }),
            }),
            ui.button({
              key: "remote-ops-vault-export-none",
              text: t("vault.exportNone"),
              variant: "ghost",
              size: "small",
              onPress: view.Handler(() => {
                vaultExport.selected = [];
                rev.Fire();
              }),
            }),
          ]),
          ui.col(
            { key: "remote-ops-vault-export-list", w: "full", gap: 6, maxH: 360, scrollY: true },
            rows
          ),
          ui.row({ key: "remote-ops-vault-export-footer", w: "full", gap: 8, align: "center" }, [
            ui.button({
              key: "remote-ops-vault-export-cancel",
              text: t("common.cancel"),
              variant: "outline",
              size: "small",
              onPress: view.Handler(() => {
                try {
                  Dialog.Close();
                } catch (e) {
                  // ignore
                }
              }),
            }),
            ui.spacer(),
            ui.button({
              key: "remote-ops-vault-export-confirm",
              text: t("vault.exportConfirm"),
              icon: "download",
              variant: "primary",
              size: "small",
              disabled: resolved.selectedIds.length === 0,
              onPress: view.Handler(() => {
                const ids = resolved.selectedIds.slice();
                try {
                  Dialog.Close();
                } catch (e) {
                  // ignore
                }
                task.spawn(() => startVaultExport(ids));
              }),
            }),
          ]),
        ]
      ),
    ]);
  }

  async function startVaultExport(ids) {
    let first = null;
    try {
      first = await Dialog.PromptAsync({
        title: t("vault.exportPassphraseTitle"),
        body: t("vault.exportPassphraseBody"),
        secret: true,
        confirmLabel: t("vault.exportPassphraseConfirmLabel"),
        cancelLabel: t("common.cancel"),
      });
    } catch (e) {
      Toast.Error(t("toast.title"), t("errors.vaultFailed"));
      return;
    }
    if (first === null || first === undefined) return;
    if (!vaultLib.isValidVaultPassphrase(first)) {
      if (typeof first !== "string" || first.length < vaultLib.MIN_VAULT_PASSPHRASE_CHARS) {
        Toast.Error(
          t("toast.title"),
          t("errors.vaultPassphraseTooShort", { min: vaultLib.MIN_VAULT_PASSPHRASE_CHARS })
        );
      } else {
        Toast.Error(
          t("toast.title"),
          t("errors.vaultPassphraseTooLong", { max: vaultLib.MAX_VAULT_PASSPHRASE_CHARS })
        );
      }
      return;
    }
    let second = null;
    try {
      second = await Dialog.PromptAsync({
        title: t("vault.exportConfirmPassphraseTitle"),
        body: t("vault.exportConfirmPassphraseBody"),
        secret: true,
        confirmLabel: t("vault.exportConfirmPassphraseLabel"),
        cancelLabel: t("common.cancel"),
      });
    } catch (e) {
      Toast.Error(t("toast.title"), t("errors.vaultFailed"));
      return;
    }
    if (second === null || second === undefined) return;
    if (first !== second) {
      Toast.Error(t("toast.title"), t("errors.vaultPassphraseMismatch"));
      return;
    }
    send("vaultExport", { selectedIds: ids, passphrase: first });
  }

  async function startVaultImportFlow() {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    if (snap.vaultBusy === true) {
      Toast.Error(t("toast.title"), t("errors.vaultBusy"));
      return;
    }
    if (!Workspace || typeof Workspace.PickFileAsync !== "function") {
      Toast.Error(t("toast.title"), t("errors.vaultFilePickerUnavailable"));
      return;
    }
    let paths = null;
    try {
      paths = await Workspace.PickFileAsync({
        title: t("vault.importPickTitle"),
        extensions: ["json"],
      });
    } catch (e) {
      Toast.Error(t("toast.title"), t("errors.vaultFilePickerUnavailable"));
      return;
    }
    const path = Array.isArray(paths) && typeof paths[0] === "string" ? paths[0] : "";
    if (!path) return;
    let passphrase = null;
    try {
      passphrase = await Dialog.PromptAsync({
        title: t("vault.importPassphraseTitle"),
        body: t("vault.importPassphraseBody"),
        secret: true,
        confirmLabel: t("vault.importDecrypt"),
        cancelLabel: t("common.cancel"),
      });
    } catch (e) {
      passphrase = null;
    }
    if (passphrase === null || passphrase === undefined) return;
    send("vaultImportDecrypt", { path, passphrase, windowId });
  }

  function syncVaultImportDialog() {
    const snap = apiNow();
    const pending = snap && snap.vaultImport ? snap.vaultImport : null;
    const mine = pending && pending.windowId === windowId ? pending : null;
    if (mine) {
      if (vaultImportState.openedId !== mine.id) {
        vaultImportState.openedId = mine.id;
        vaultImportState.policy = "skip";
        vaultImportState.cancelSentId = "";
        rev.Fire();
        try {
          Dialog.Open(VAULT_IMPORT_DIALOG_ID);
        } catch (e) {
          // ignore
        }
      }
      return;
    }
    if (vaultImportState.openedId) {
      const wasOpen = isDialogOpen(VAULT_IMPORT_DIALOG_ID);
      vaultImportState.openedId = "";
      vaultImportState.policy = "skip";
      vaultImportState.cancelSentId = "";
      rev.Fire();
      if (wasOpen) {
        try {
          Dialog.Close();
        } catch (e) {
          // ignore
        }
      }
    }
  }

  function confirmVaultImport() {
    const snap = apiNow();
    const pending = snap && snap.vaultImport ? snap.vaultImport : null;
    if (!pending || pending.windowId !== windowId) return;
    if (snap.vaultBusy === true) return;
    const policy = vaultImportState.policy === "overwrite" ? "overwrite" : "skip";
    send("vaultImportApply", { id: pending.id, policy, windowId });
  }

  function cancelVaultImport() {
    const snap = apiNow();
    const pending = snap && snap.vaultImport;
    if (!pending || pending.windowId !== windowId || pending.id !== vaultImportState.openedId) {
      return;
    }
    if (snap.vaultBusy === true) return;
    if (vaultImportState.cancelSentId === pending.id) return;
    vaultImportState.cancelSentId = pending.id;
    send("vaultImportCancel", { id: pending.id, windowId });
    // Keep openedId until the snapshot clears/changes so the same preview cannot reopen.
  }

  function buildVaultImportDialog(view) {
    const snap = apiNow() || {};
    const pending =
      snap.vaultImport && snap.vaultImport.windowId === windowId ? snap.vaultImport : null;
    if (!pending) {
      return ui.col({ key: "remote-ops-vault-import-dialog", w: "full", gap: 0 }, []);
    }
    const counts = pending.counts && typeof pending.counts === "object" ? pending.counts : {};
    const entries = Array.isArray(pending.entries) ? pending.entries : [];
    const policy = vaultImportState.policy === "overwrite" ? "overwrite" : "skip";
    const busy = snap.vaultBusy === true;
    const importable =
      Number(counts.addable || 0) +
      (policy === "overwrite" ? Number(counts.conflict || 0) : 0);
    const rows = entries.map((entry) => {
      const index = entry.index;
      const invalid = Boolean(entry.invalidReason);
      const conflict = entry.conflict === true;
      const statusText = invalid
        ? t("vault.importStatusInvalid")
        : conflict
          ? t("vault.importStatusConflict")
          : t("vault.importStatusNew");
      return ui.col(
        {
          key: "vault-import-row-" + index,
          w: "full",
          gap: 4,
          pad: 8,
          radius: 8,
          border: "border-weak",
          fill: "surface-1",
        },
        kids([
          ui.row(
            { key: "vault-import-row-head-" + index, w: "full", gap: 8, align: "center", wrap: true },
            kids([
              ui.text(entry.name || t("common.unnamed"), {
                key: "vault-import-name-" + index,
                size: 12,
                weight: "medium",
                color: "text-strong",
                wrap: true,
                grow: 1,
                minW: 0,
              }),
              ui.badge({
                key: "vault-import-kind-" + index,
                text: KIND_LABEL[entry.kind] || entry.kind || "?",
                variant: "subtle",
              }),
              entry.hasSecrets
                ? ui.badge({
                    key: "vault-import-secrets-" + index,
                    text: t("vault.importContainsCredentials"),
                    variant: "subtle",
                  })
                : null,
              ui.badge({
                key: "vault-import-status-" + index,
                text: statusText,
                variant: invalid ? "danger" : conflict ? "warning" : "success",
              }),
            ])
          ),
          ui.text(entry.target || "", {
            key: "vault-import-target-" + index,
            size: 11,
            color: "text-weaker",
            wrap: true,
            selectable: true,
          }),
          invalid
            ? ui.text(entry.invalidReason, {
                key: "vault-import-reason-" + index,
                size: 11,
                color: "status-danger",
                wrap: true,
              })
            : null,
          !invalid && conflict
            ? ui.text(
                policy === "overwrite"
                  ? t("vault.importWillOverwrite")
                  : t("vault.importWillSkip"),
                {
                  key: "vault-import-action-" + index,
                  size: 11,
                  color: "text-base",
                  wrap: true,
                }
              )
            : null,
        ])
      );
    });
    const body = [
      ui.text(
        t("vault.importSummary", {
          total: Number(counts.total || 0),
          addable: Number(counts.addable || 0),
          conflict: Number(counts.conflict || 0),
          invalid: Number(counts.invalid || 0),
        }),
        {
          key: "vault-import-summary",
          size: 11,
          color: "text-weak",
          wrap: true,
        }
      ),
      Number(counts.conflict || 0) > 0
        ? ui.row(
            { key: "vault-import-policy-row", w: "full", gap: 8, align: "center", wrap: true },
            [
              ui.text(t("vault.importPolicyLabel"), {
                key: "vault-import-policy-label",
                size: 11,
                color: "text-base",
                grow: 1,
                minW: 120,
              }),
              ui.select({
                key: "remote-ops-vault-import-policy",
                value: policy,
                options: [
                  { value: "skip", label: t("vault.importPolicySkip") },
                  { value: "overwrite", label: t("vault.importPolicyOverwrite") },
                ],
                onChange: view.Handler((ev) => {
                  vaultImportState.policy =
                    ev && ev.value === "overwrite" ? "overwrite" : "skip";
                  rev.Fire();
                }),
              }),
            ]
          )
        : null,
      ui.col(
        { key: "vault-import-list", w: "full", gap: 6, maxH: 360, scrollY: true },
        rows
      ),
      ui.row({ key: "vault-import-footer", w: "full", gap: 8, align: "center" }, [
        ui.button({
          key: "remote-ops-vault-import-cancel",
          text: t("common.cancel"),
          variant: "outline",
          size: "small",
          onPress: view.Handler(() => {
            cancelVaultImport();
            try {
              Dialog.Close();
            } catch (e) {
              // ignore
            }
          }),
        }),
        ui.spacer(),
        ui.button({
          key: "remote-ops-vault-import-confirm",
          text: t("vault.importConfirm"),
          icon: "upload",
          variant: "primary",
          size: "small",
          disabled: busy || importable === 0,
          onPress: view.Handler(() => {
            confirmVaultImport();
          }),
        }),
      ]),
    ];
    return ui.col({ key: "remote-ops-vault-import-dialog-view", w: "full", gap: 0 }, [
      buildDialogHeader(view, "vault-import-dialog", t("vault.importDialogTitle"), "", () => {
        cancelVaultImport();
        try {
          Dialog.Close();
        } catch (e) {
          // ignore
        }
      }),
      ui.col(
        { key: "remote-ops-vault-import-body", w: "full", gap: 10, px: 16, pt: 12, pb: 12 },
        kids(body)
      ),
    ]);
  }

  function buildSettingsPage(view, snap) {
    const settings = snap.settings && typeof snap.settings === "object" ? snap.settings : {};
    const audit = auditSettingsState(snap);
    const noticeBanners = [];
    if (!snap.secretsAvailable) noticeBanners.push(buildSecretsBanner(view, "settings-page-secrets-warning"));
    if (snap.notice) noticeBanners.push(buildNoticeBanner(view, snap.notice, "settings-page-notice"));

    const auditRows = [
      ui.settingsRow(
        {
          key: "settings-page-summary-row",
          id: "remote-ops-summary",
          title: t("settings.summaryTitle"),
          description: t("settings.summaryHint"),
        },
        ui.switch({
          key: "remote-ops-summary-switch",
          checked: audit.saveSummary,
          onChange: view.Handler((ev) => {
            updateSaveOutputSummary(ev);
          }),
        })
      ),
      ui.settingsRow(
        {
          key: "settings-page-export-row",
          id: "remote-ops-export-audit",
          title: t("settings.exportTitle"),
          description: t("settings.exportHint", { count: audit.auditCount }),
        },
        ui.button({
          key: "remote-ops-export-audit",
          text: t("common.export"),
          icon: "download",
          variant: "outline",
          size: "small",
          disabled: !audit.hasAudit,
          onPress: view.Handler(() => {
            requestExportAudit();
          }),
        })
      ),
      ui.settingsRow(
        {
          key: "settings-page-clear-row",
          id: "remote-ops-clear-audit",
          title: t("settings.clearTitle"),
          description: t("settings.clearHint", { count: audit.auditCount }),
        },
        ui.button({
          key: "remote-ops-clear-audit",
          text: t("common.clear"),
          variant: "danger",
          size: "small",
          disabled: !audit.hasAudit,
          onPress: view.Handler(() => {
            requestClearAudit();
          }),
        })
      ),
    ];

    const connBody = buildConnectionListNodes(view, snap, { scroll: false });

    return ui.col(
      { key: "remote-ops-settings-page", w: "full", gap: 16, pb: 24 },
      kids([
        ...(noticeBanners.length
          ? [ui.col({ key: "settings-page-banners", w: "full", gap: 6 }, noticeBanners)]
          : []),
        buildSettingsPageApprovalSection(view, settings),
        buildRememberedApprovalsSection(view, snap),
        buildSettingsPageRetentionSection(view, settings),
        ui.col({ key: "settings-page-audit-section", w: "full", gap: 6 }, [
          ui.settingsList({ key: "settings-page-audit-list", w: "full" }, auditRows),
        ]),
        buildSettingsPageVaultSection(view, snap),
        ui.col({ key: "remote-ops-settings-page-connections", w: "full", gap: 8 }, [
          ui.text(t("panel.connections"), {
            key: "settings-page-connections-title",
            size: 12,
            weight: "semibold",
            color: "text-strong",
          }),
          ...connBody,
        ]),
      ])
    );
  }

  function availableApprovalModels() {
    try {
      if (Models && typeof Models.List === "function") {
        const list = Models.List();
        return Array.isArray(list) ? list : [];
      }
    } catch (e) {
      // ignore
    }
    return [];
  }

  function approvalModelOptionValue(providerId, modelId) {
    return JSON.stringify([String(providerId || ""), String(modelId || "")]);
  }

  function parseApprovalModelOption(value) {
    try {
      const parsed = JSON.parse(String(value || ""));
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        parsed[0] &&
        parsed[1]
      ) {
        return { providerId: parsed[0], modelId: parsed[1] };
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  function approvalSettingsState(settings) {
    const globalApprover = commands.normalizeApprovalApprover(
      settings && settings.approvalApprover,
      "human"
    );
    const globalScope = commands.normalizeApprovalScope(
      settings && settings.approvalScope,
      "writes"
    );
    const approvalModel = commands.normalizeApprovalModel(settings && settings.approvalModel);
    const isAuto = globalApprover === "auto";
    let modelState = null;
    if (isAuto) {
      const allModels = availableApprovalModels().filter(
        (m) => m && typeof m === "object" && m.providerId && m.modelId
      );
      const selectedValue = approvalModel
        ? approvalModelOptionValue(approvalModel.providerId, approvalModel.modelId)
        : "";
      const modelOptions = [
        { value: "", label: t("settings.approvalModelPlaceholder") },
      ];
      const seenValues = new Set([""]);
      const addModelOption = (value, label) => {
        if (!value || seenValues.has(value)) return;
        seenValues.add(value);
        modelOptions.push({ value, label });
      };
      if (approvalModel) {
        const selectedEntry = allModels.find(
          (m) =>
            m.providerId === approvalModel.providerId &&
            m.modelId === approvalModel.modelId
        );
        addModelOption(
          selectedValue,
          selectedEntry
            ? commands.modelDisplayLabel(selectedEntry)
            : t("settings.approvalModelUnavailable", {
                model: approvalModel.providerId + "/" + approvalModel.modelId,
              })
        );
      }
      for (const m of allModels) {
        addModelOption(
          approvalModelOptionValue(m.providerId, m.modelId),
          commands.modelDisplayLabel(m)
        );
      }
      modelState = {
        allModels,
        selectedValue,
        modelOptions,
        noModels: allModels.length === 0 && !approvalModel,
        missingModel: !approvalModel,
      };
    }
    return { globalApprover, globalScope, approvalModel, isAuto, modelState };
  }

  function updateApprovalApprover(ev, fallback) {
    send("updateSettings", {
      approvalApprover: commands.normalizeApprovalApprover(ev && ev.value, fallback),
    });
  }

  function updateApprovalScope(ev, fallback) {
    send("updateSettings", {
      approvalScope: commands.normalizeApprovalScope(ev && ev.value, fallback),
    });
  }

  function updateApprovalModelSelection(value) {
    const text = value ? String(value) : "";
    if (!text) {
      send("updateSettings", { approvalModel: null });
      return;
    }
    const parsed = parseApprovalModelOption(text);
    if (parsed) send("updateSettings", { approvalModel: parsed });
  }

  function approvalPromptEditorFocused() {
    try {
      return (
        typeof ed.approvalExtraPrompt.Focused === "function" &&
        ed.approvalExtraPrompt.Focused() === true
      );
    } catch (e) {
      return false;
    }
  }

  function syncApprovalPromptEditor(settings) {
    const value = commands.normalizeApprovalExtraPrompt(
      settings && settings.approvalExtraPrompt
    );
    if (value === lastSyncedApprovalPrompt) return;
    lastSyncedApprovalPrompt = value;
    if (approvalPromptEditorFocused()) return;
    if (ed.approvalExtraPrompt.Text() === value) return;
    syncingApprovalPrompt = true;
    try {
      ed.approvalExtraPrompt.SetText(value);
    } finally {
      syncingApprovalPrompt = false;
    }
  }

  function saveApprovalExtraPromptFromEditor() {
    const value = commands.normalizeApprovalExtraPrompt(ed.approvalExtraPrompt.Text());
    const snap = apiNow();
    const current = commands.normalizeApprovalExtraPrompt(
      snap && snap.settings ? snap.settings.approvalExtraPrompt : ""
    );
    if (value === current) {
      lastSyncedApprovalPrompt = current;
      return;
    }
    lastSyncedApprovalPrompt = value;
    send("updateSettings", { approvalExtraPrompt: value });
    if (ed.approvalExtraPrompt.Text() !== value) {
      syncingApprovalPrompt = true;
      try {
        ed.approvalExtraPrompt.SetText(value);
      } finally {
        syncingApprovalPrompt = false;
      }
    }
  }

  function auditSettingsState(snap) {
    const settings = snap && snap.settings && typeof snap.settings === "object" ? snap.settings : {};
    const auditCount = Number(snap && snap.auditCount) || 0;
    return {
      saveSummary: settings.saveOutputSummary === true,
      auditCount,
      hasAudit: auditCount > 0,
    };
  }

  function retentionSettingsState(settings) {
    const s = settings && typeof settings === "object" ? settings : {};
    return {
      operationLimitPerSession: commands.normalizeOperationLimitPerSession(
        s.operationLimitPerSession
      ),
      auditLimit: commands.normalizeAuditLimit(s.auditLimit),
    };
  }

  function updateOperationLimitPerSession(ev, fallback) {
    send("updateSettings", {
      operationLimitPerSession: commands.normalizeOperationLimitPerSession(
        ev && ev.value,
        fallback
      ),
    });
  }

  function updateAuditLimit(ev, fallback) {
    send("updateSettings", {
      auditLimit: commands.normalizeAuditLimit(ev && ev.value, fallback),
    });
  }

  function updateSaveOutputSummary(ev) {
    send("updateSettings", { saveOutputSummary: !!(ev && ev.checked) });
  }

  function requestExportAudit() {
    send("exportAudit", {});
  }

  function requestClearAudit() {
    confirmClearAudit();
  }

  function openSettingsPage(fromManager) {
    if (fromManager === true) closeConnectionsDialog();
    try {
      if (Layout && typeof Layout.OpenSettings === "function") {
        Layout.OpenSettings(SETTINGS_PAGE_ID);
      }
    } catch (e) {
      // ignore
    }
  }

  // ------------------------------------------------------- secret prompt pump

  function prunePromptedSecrets(pending) {
    const alive = {};
    for (const item of pending) {
      if (item && item.id) alive[item.id] = true;
    }
    for (const id of Object.keys(promptedSecrets)) {
      if (!alive[id]) delete promptedSecrets[id];
    }
  }

  function secretPromptLabelKey(item) {
    if (item.secretKind === "sshPassword") return "secretPrompt.labelSshPassword";
    if (item.secretKind === "s3SecretAccessKey") return "secretPrompt.labelS3Secret";
    if (item.kind === "redis") return "secretPrompt.labelRedisPassword";
    return "secretPrompt.labelDbPassword";
  }

  async function promptForSecret(item) {
    const title = t("secretPrompt.title");
    const label = t(secretPromptLabelKey(item));
    const body = t(item.allowEmpty ? "secretPrompt.bodyAllowEmpty" : "secretPrompt.body", {
      name: item.connectionName || "",
      kind: KIND_LABEL[item.kind] || item.kind || "",
      target: item.target || "",
      label,
    });
    while (true) {
      let value = null;
      let failed = "";
      try {
        value = await Dialog.PromptAsync({
          title,
          body,
          secret: true,
          placeholder: t("secretPrompt.placeholder"),
          confirmLabel: t("secretPrompt.confirm"),
          cancelLabel: t("common.cancel"),
        });
      } catch (e) {
        failed = "1";
        value = null;
      }
      if (failed) {
        send("provideSecret", {
          id: item.id,
          value: null,
          error: t("errors.addConnectionPromptUnavailable"),
        });
        return;
      }
      if (value === null || value === undefined) {
        send("provideSecret", { id: item.id, value: null });
        return;
      }
      const text = String(value);
      if (!item.allowEmpty && text.length === 0) {
        try {
          await Dialog.AlertAsync({
            title,
            body: t("secretPrompt.emptyError"),
            okLabel: t("common.ok"),
          });
        } catch (e) {
          // ignore
        }
        continue;
      }
      send("provideSecret", { id: item.id, value: text });
      return;
    }
  }

  function openAddConnectionForm(item) {
    const prefill = item.prefill && typeof item.prefill === "object" ? item.prefill : {};
    clearFormTest(true);
    formOpenedFromManager = false;
    resetFormFor({ ...prefill, id: prefill.id || "" }, prefill.kind);
    form.addJobId = item.jobId;
    rev.Fire();
    try {
      Dialog.Open(CONNECTION_FORM_DIALOG_ID);
    } catch (e) {
      form.addJobId = "";
      send("cancelAddConnection", { jobId: item.jobId });
    }
  }

  function closeStaleAddConnectionForm(pending) {
    const addJobId = form.addJobId || "";
    if (!addJobId) return;
    const alive = pending.some(
      (item) => item && item.mode === "connectionForm" && item.jobId === addJobId
    );
    if (alive) return;
    form.addJobId = "";
    rev.Fire();
    if (isDialogOpen(CONNECTION_FORM_DIALOG_ID)) {
      try {
        Dialog.Close();
      } catch (e) {
        // ignore
      }
    }
  }

  async function pumpSecretPrompts() {
    if (promptingSecrets) return;
    promptingSecrets = true;
    try {
      while (true) {
        const snap = apiNow();
        if (!snap) break;
        const pending = Array.isArray(snap.pendingSecrets) ? snap.pendingSecrets : [];
        prunePromptedSecrets(pending);
        closeStaleAddConnectionForm(pending);
        let next = null;
        for (const item of pending) {
          if (!item || !item.id) continue;
          if (!promptedSecrets[item.id]) {
            next = item;
            break;
          }
        }
        if (!next) break;
        promptedSecrets[next.id] = true;
        if (next.mode === "connectionForm") {
          openAddConnectionForm(next);
          await task.wait(0.05);
          continue;
        }
        await promptForSecret(next);
        await task.wait(0.05);
      }
    } finally {
      promptingSecrets = false;
    }
  }

  // ------------------------------------------------------------ confirm pump

  function prunePrompted(pending) {
    const alive = {};
    for (const item of pending) {
      if (item && item.jobId) alive[item.jobId] = true;
    }
    for (const id of Object.keys(promptedConfirms)) {
      if (!alive[id]) delete promptedConfirms[id];
    }
  }

  function normalizeConfirmDecision(decision) {
    if (decision === "always" || decision === "once" || decision === "reject") return decision;
    return "reject";
  }

  function settleWriteConfirm(decision) {
    const current = writeConfirm;
    if (!current) return;
    writeConfirm = null;
    rev.Fire();
    try {
      Dialog.Close();
    } catch (e) {
      // ignore
    }
    current.resolve(normalizeConfirmDecision(decision));
  }

  function requestWriteConfirm(item) {
    return new Promise((resolve) => {
      const kindLabel =
        KIND_LABEL[item.kind] || item.kind || t("confirm.remoteKind");
      const forceManual = item.forceManual === true;
      const isUpload = item.action === "ssh_upload";
      const isDownload = item.action === "ssh_download";
      const isReadOperation = item.write === false;
      const confirmTitleKey = forceManual
        ? "confirm.importTitle"
        : isUpload
          ? "confirm.uploadTitle"
          : isDownload
            ? "confirm.downloadTitle"
            : isReadOperation
              ? "confirm.operationTitle"
              : "confirm.writeTitle";
      const confirmBodyKey = forceManual
        ? "confirm.importBody"
        : isUpload
          ? "confirm.uploadBody"
          : isDownload
            ? "confirm.downloadBody"
            : isReadOperation
              ? "confirm.operationBody"
              : "confirm.writeBody";
      const body = t(confirmBodyKey, {
        name: item.connectionName || item.connectionId,
        kind: kindLabel,
        summary: item.summary || "",
      });
      const split = body.indexOf("\n\n");
      const lead = split >= 0 ? body.slice(0, split) : body;
      const command = String(item.command || item.summary || "");
      const danger = forceManual || !isReadOperation;
      const icon = forceManual
        ? "circle-exclamation"
        : isUpload
          ? "cloud-upload"
          : isDownload
            ? "arrow-down-to-line"
            : isReadOperation
              ? "info"
              : "circle-exclamation";
      writeConfirm = {
        jobId: item.jobId,
        title: t(confirmTitleKey),
        lead,
        kindLabel,
        connectionName: item.connectionName || item.connectionId || "-",
        write: danger,
        tone: danger ? "danger" : "info",
        icon,
        reason: String(item.reason || "").trim(),
        command,
        summary: String(item.summary || ""),
        allowRemember: !forceManual,
        resolve,
      };
      rev.Fire();
      try {
        Dialog.Open(CONFIRM_DIALOG_ID);
      } catch (e) {
        writeConfirm = null;
        rev.Fire();
        resolve("reject");
      }
    });
  }

  function buildWriteConfirmDialog(view) {
    const current = writeConfirm;
    if (!current) {
      return ui.col({ key: "remote-ops-write-confirm-dialog", w: "full", gap: 0 }, []);
    }
    const danger = current.tone === "danger";
    const iconTone = danger ? "status-danger" : "status-info";
    return ui.col({ key: "remote-ops-write-confirm-dialog", w: "full", gap: 0 }, [
      ui.row(
        { key: "write-confirm-head", w: "full", px: 18, pt: 16, pb: 14, gap: 12, align: "center" },
        [
          ui.col(
            {
              key: "write-confirm-icon",
              w: 36,
              h: 36,
              radius: 10,
              center: true,
              fill: danger ? "status-danger-bg" : "status-info-bg",
            },
            [
              ui.icon(current.icon, {
                key: "write-confirm-icon-glyph",
                size: 18,
                color: iconTone,
              }),
            ]
          ),
          ui.col({ key: "write-confirm-titles", grow: 1, minW: 0, gap: 3 }, [
            ui.text(current.title, {
              key: "write-confirm-title",
              size: 14,
              weight: "semibold",
              color: "text-strong",
            }),
            ui.text(current.lead, {
              key: "write-confirm-lead",
              size: 11,
              color: "text-weak",
              wrap: true,
            }),
          ]),
          ui.iconButton({
            key: "write-confirm-close",
            icon: "close",
            label: t("common.close"),
            size: "small",
            variant: "ghost",
            onPress: view.Handler(() => {
              settleWriteConfirm("reject");
            }),
          }),
        ]
      ),
      ui.box({ key: "write-confirm-head-divider", w: "full", h: 1, opacity: 0.6, fill: "border-weak" }),
      ui.col(
        { key: "write-confirm-body", w: "full", px: 18, pt: 14, pb: 14, gap: 10 },
        [
          current.reason
            ? ui.row(
                {
                  key: "write-confirm-reason",
                  w: "full",
                  gap: 8,
                  pad: 10,
                  radius: 8,
                  fill: "status-warning-bg",
                  border: "border-weak",
                  align: "start",
                },
                [
                  ui.icon("warning", {
                    key: "write-confirm-reason-icon",
                    size: 14,
                    color: "status-warning",
                  }),
                  ui.col({ key: "write-confirm-reason-col", grow: 1, minW: 0, gap: 3 }, [
                    ui.text(t("confirm.reasonTitle"), {
                      key: "write-confirm-reason-title",
                      size: 11,
                      weight: "medium",
                      color: "status-warning",
                    }),
                    ui.text(current.reason, {
                      key: "write-confirm-reason-text",
                      size: 11,
                      color: "text-base",
                      wrap: true,
                      selectable: true,
                      dir: "auto",
                    }),
                  ]),
                ]
              )
            : null,
          ui.row(
            { key: "write-confirm-meta", w: "full", gap: 6, align: "center", wrap: true },
            kids([
              ui.badge({
                key: "write-confirm-kind",
                text: current.kindLabel,
                variant: "subtle",
              }),
              ui.text(current.connectionName, {
                key: "write-confirm-connection",
                size: 11,
                weight: "medium",
                color: "text-base",
                maxW: 260,
                truncate: true,
              }),
              current.write
                ? ui.badge({
                    key: "write-confirm-write",
                    text: t("op.writeBadge"),
                    variant: "warning",
                  })
                : null,
            ])
          ),
          ui.col(
            {
              key: "write-confirm-command-card",
              w: "full",
              maxH: 180,
              scrollY: true,
              pad: 12,
              radius: 8,
              fill: "bg-weak",
              border: "border-weak",
            },
            [
              ui.text(current.command || current.summary, {
                key: "write-confirm-command",
                size: 12,
                color: "text-base",
                mono: true,
                wrap: true,
                selectable: true,
                dir: "auto",
              }),
            ]
          ),
        ]
      ),
      ui.box({ key: "write-confirm-footer-divider", w: "full", h: 1, opacity: 0.6, fill: "border-weak" }),
      ui.col(
        { key: "write-confirm-footer", w: "full", px: 18, py: 12, gap: 8 },
        kids([
          current.allowRemember === false
            ? null
            : ui.text(t("confirm.alwaysHint"), {
                key: "write-confirm-always-hint",
                size: 10,
                color: "text-weaker",
                wrap: true,
              }),
          ui.row(
            { key: "write-confirm-actions", w: "full", gap: 8, align: "center" },
            kids([
              ui.button({
                key: "write-confirm-copy",
                text: t("common.copyCommand"),
                icon: "copy",
                variant: "outline",
                size: "small",
                onPress: view.Handler(() => {
                  const cur = writeConfirm;
                  if (cur) copyText(cur.command || cur.summary || "");
                }),
              }),
              ui.spacer({ key: "write-confirm-spacer" }),
              ui.button({
                key: "write-confirm-deny",
                text: t("confirm.deny"),
                variant: "ghost",
                size: "small",
                onPress: view.Handler(() => {
                  settleWriteConfirm("reject");
                }),
              }),
              current.allowRemember === false
                ? null
                : ui.button({
                    key: "write-confirm-always",
                    text: t("confirm.always"),
                    variant: "outline",
                    size: "small",
                    onPress: view.Handler(() => {
                      settleWriteConfirm("always");
                    }),
                  }),
              ui.button({
                key: "write-confirm-run",
                text: t("confirm.run"),
                variant: danger ? "danger" : "outline",
                size: "small",
                onPress: view.Handler(() => {
                  settleWriteConfirm("once");
                }),
              }),
            ])
          ),
        ])
      ),
    ]);
  }

  async function pumpConfirms() {
    if (confirming) return;
    confirming = true;
    try {
      while (true) {
        const snap = apiNow();
        if (!snap) break;
        const pending = Array.isArray(snap.pendingConfirms) ? snap.pendingConfirms : [];
        prunePrompted(pending);
        let next = null;
        for (const item of pending) {
          if (!item || !item.jobId) continue;
          if (!promptedConfirms[item.jobId]) {
            next = item;
            break;
          }
        }
        if (!next) break;
        promptedConfirms[next.jobId] = true;
        let decision = "reject";
        try {
          decision = normalizeConfirmDecision(await requestWriteConfirm(next));
        } catch (e) {
          decision = "reject";
        }
        const cur = apiNow();
        if (cur && typeof cur.request === "function") {
          cur.request("confirm", { jobId: next.jobId, decision });
        }
        await task.wait(0.05);
      }
    } finally {
      confirming = false;
    }
  }

  // --------------------------------------------------------------- actions

  function confirmDeleteConnection(conn) {
    task.spawn(async () => {
      let ok = false;
      try {
        ok = await Dialog.ConfirmAsync({
          title: t("confirm.deleteTitle", { name: conn.name || conn.id }),
          body: t("confirm.deleteBody"),
          confirmLabel: t("confirm.delete"),
          destructive: true,
        });
      } catch (e) {
        ok = false;
      }
      if (!ok) return;
      for (const state of panelStates.values()) {
        if (state.filterConnection === conn.id) state.filterConnection = "";
      }
      send("deleteConnection", { id: conn.id });
      rev.Fire();
    });
  }

  function confirmClearAudit() {
    task.spawn(async () => {
      let ok = false;
      try {
        ok = await Dialog.ConfirmAsync({
          title: t("confirm.clearAuditTitle"),
          body: t("confirm.clearAuditBody"),
          confirmLabel: t("confirm.clear"),
          destructive: true,
        });
      } catch (e) {
        ok = false;
      }
      if (ok) send("clearAudit", {});
    });
  }

  function confirmClearRememberedApprovals() {
    task.spawn(async () => {
      let ok = false;
      try {
        ok = await Dialog.ConfirmAsync({
          title: t("confirm.clearRememberedTitle"),
          body: t("confirm.clearRememberedBody"),
          confirmLabel: t("common.clear"),
          destructive: true,
        });
      } catch (e) {
        ok = false;
      }
      if (ok) send("clearRememberedApprovals", {});
    });
  }

  // ------------------------------------------------------------------ panel

  function buildConnectionSummary(conns) {
    if (!conns.length) {
      return ui.text(t("panel.summaryEmpty"), {
        key: "remote-ops-summary-empty",
        size: 11,
        color: "text-weaker",
        truncate: true,
      });
    }
    const counts = { connected: 0, connecting: 0, error: 0, disconnected: 0 };
    for (const c of conns) {
      const status =
        c.status === "connected" || c.status === "connecting" || c.status === "error"
          ? c.status
          : "disconnected";
      counts[status] += 1;
    }
    const order = [
      ["connected", "summary.connected", "status-success", "text-weak"],
      ["connecting", "summary.connecting", "status-warning", "text-weak"],
      ["error", "summary.error", "status-danger", "status-danger"],
      ["disconnected", "summary.disconnected", "text-weaker", "text-weaker"],
    ];
    const items = [];
    for (const entry of order) {
      const count = counts[entry[0]];
      if (!count) continue;
      items.push(
        ui.row({ key: "summary-" + entry[0], gap: 4, align: "center", minW: 0 }, [
          statusDot(entry[2], 6, "summary-" + entry[0] + "-dot"),
          ui.text(t(entry[1], { count }), {
            key: "summary-" + entry[0] + "-text",
            size: 11,
            color: entry[3],
            truncate: true,
          }),
        ])
      );
    }
    return ui.row({ key: "remote-ops-summary", gap: 10, align: "center", minW: 0, shrink: true }, items);
  }

  function buildHeader(view, snap) {
    const conns = snap && Array.isArray(snap.connections) ? snap.connections : [];
    return ui.frame(
      {
        key: "remote-ops-header",
        direction: "row",
        w: "full",
        px: 12,
        py: 10,
        gap: 8,
        align: "center",
        borderSides: [0, 0, 1, 0],
        border: "border-weak",
      },
      [
        ui.col({ key: "remote-ops-title", grow: 1, minW: 0, gap: 3 }, [
          ui.row({ key: "remote-ops-title-row", gap: 6, align: "center", minW: 0 }, [
            ui.icon("server", { size: 14, color: "icon-weak" }),
            ui.text(t("panel.title"), {
              size: 13,
              weight: "semibold",
              color: "text-strong",
              truncate: true,
            }),
          ]),
          buildConnectionSummary(conns),
        ]),
        ui.button({
          key: "remote-ops-open-connections",
          text: t("panel.connections"),
          icon: "sliders",
          variant: "outline",
          size: "small",
          disabled: !snap,
          help: t("panel.connectionsHelp"),
          onPress: view.Handler(() => {
            openConnectionsDialog();
          }),
        }),
      ]
    );
  }

  function buildToolbar(view, snap, allOps, state, scope) {
    const connOptions = [{ value: "", label: t("toolbar.allConnections") }];
    for (const c of snap.connections || []) {
      const base = c.name || c.id;
      const kind = KIND_LABEL[c.kind] || c.kind || "";
      connOptions.push({ value: c.id, label: kind ? base + " · " + kind : base });
    }
    if (state.filterConnection && !connOptions.some((o) => o.value === state.filterConnection)) {
      connOptions.push({ value: state.filterConnection, label: t("toolbar.deletedConnection") });
    }
    return ui.row({ key: "ops-toolbar", w: "full", px: 12, py: 8, gap: 8, align: "center", wrap: true }, [
      ui.select({
        key: "ops-filter-conn",
        value: state.filterConnection,
        options: connOptions,
        placeholder: t("toolbar.allConnections"),
        grow: 1,
        minW: 150,
        onChange: view.Handler((ev) => {
          state.filterConnection = ev && ev.value ? ev.value : "";
          rev.Fire();
        }),
      }),
      ui.checkbox({
        key: "ops-only-write",
        text: t("toolbar.onlyWrite"),
        checked: state.onlyWrite,
        onChange: view.Handler((ev) => {
          state.onlyWrite = !!(ev && ev.checked);
          rev.Fire();
        }),
      }),
      ui.button({
        key: "ops-clear",
        text: t("toolbar.clear"),
        icon: "trash",
        variant: "ghost",
        size: "small",
        disabled: allOps.length === 0,
        help: t("toolbar.clearHelp"),
        onPress: view.Handler(() => {
          const payload = scope && scope.size ? { sessionIds: Array.from(scope) } : {};
          send("clearDisplay", payload);
          state.expandedOpId = "";
          state.filterConnection = "";
          state.onlyWrite = false;
          rev.Fire();
        }),
      }),
    ]);
  }

  function copyText(text) {
    const value = String(text || "");
    if (!value) return false;
    try {
      if (System && typeof System.CopyText === "function") {
        System.CopyText(value);
        return true;
      }
    } catch (e) {
      // ignore
    }
    return false;
  }

  function operationCommandText(op) {
    return String((op && (op.command || op.summary)) || "");
  }

  function operationResultText(op) {
    if (!op) return "";
    if (op.output) return String(op.output);
    if (op.error) return String(op.error);
    return "";
  }

  function latestOperation(op) {
    const snap = apiNow();
    const list = snap && Array.isArray(snap.operations) ? snap.operations : null;
    if (!list) return op;
    return list.find((item) => item && item.id === op.id) || null;
  }

  function confirmCancelOperation(op) {
    if (!op || op.status !== "running") return;
    const sendCancel = () => {
      const latest = latestOperation(op);
      if (!latest || latest.status !== "running") return;
      send("cancelOperation", { id: latest.id });
    };
    if (op.write !== true) {
      sendCancel();
      return;
    }
    task.spawn(async () => {
      let ok = false;
      try {
        ok = await Dialog.ConfirmAsync({
          title: t("confirm.cancelOperationTitle"),
          body: t("confirm.cancelOperationBody"),
          confirmLabel: t("confirm.cancelOperationConfirm"),
          destructive: true,
        });
      } catch (e) {
        ok = false;
      }
      if (ok) sendCancel();
    });
  }

  function openOperationMenu(op, ev) {
    if (!Menu || typeof Menu.OpenAsync !== "function") return;
    const x = ev && typeof ev.x === "number" ? ev.x : undefined;
    const y = ev && typeof ev.y === "number" ? ev.y : undefined;
    const command = operationCommandText(op);
    const result = operationResultText(op);
    const items = [];
    if (op.status === "running") {
      items.push({ id: "cancel-operation", title: t("op.cancel"), icon: "stop" });
    }
    items.push(
      {
        id: "copy-command",
        title: t("common.copyCommand"),
        icon: "copy",
        enabled: !!command,
      },
      {
        id: "copy-output",
        title: t("common.copyOutput"),
        icon: "copy",
        enabled: !!result,
      }
    );
    task.spawn(async () => {
      try {
        const picked = await Menu.OpenAsync({
          x,
          y,
          label: t("op.menuLabel"),
          items,
        });
        if (!picked) return;
        const snap = apiNow();
        const latest =
          snap && Array.isArray(snap.operations)
            ? snap.operations.find((item) => item && item.id === op.id) || op
            : op;
        if (picked === "cancel-operation") {
          confirmCancelOperation(latest);
          return;
        }
        if (picked === "copy-command") copyText(operationCommandText(latest));
        else if (picked === "copy-output") copyText(operationResultText(latest));
      } catch (e) {
        // ignore
      }
    });
  }

  function buildOperationRow(view, op, state) {
    const expanded = state.expandedOpId === op.id;
    const head = [
      op.status === "running" || op.status === "approving"
        ? ui.loader({ key: op.id + "-loader", size: 10 })
        : statusDot(opStatusColor(op.status), 7, op.id + "-dot"),
      ui.text(op.summary || t("op.noSummary"), {
        key: op.id + "-summary",
        size: 12,
        color: "text-base",
        mono: true,
        grow: 1,
        minW: 0,
        truncate: true,
        dir: "ltr",
      }),
      ui.icon(expanded ? "chevron-down" : "chevron-right", {
        key: op.id + "-chevron",
        size: 12,
        color: "icon-weaker",
      }),
    ];
    const meta = [
      ui.text(opStatusLabel(op.status), {
        key: op.id + "-status",
        size: 11,
        weight: "medium",
        color: opStatusColor(op.status),
      }),
      ui.badge({ key: op.id + "-kind", text: KIND_LABEL[op.kind] || op.kind || "?", variant: "subtle" }),
    ];
    if (op.write) {
      meta.push(ui.badge({ key: op.id + "-write", text: t("op.writeBadge"), variant: "warning" }));
    }
    meta.push(
      ui.text(op.connectionName || op.connectionId || "-", {
        key: op.id + "-conn",
        size: 11,
        color: "text-weak",
        maxW: 160,
        truncate: true,
      })
    );
    meta.push(ui.spacer({ key: op.id + "-spacer" }));
    if (op.exitCode !== undefined && op.exitCode !== null) {
      meta.push(
        ui.text(t("op.exitCode", { code: op.exitCode }), {
          key: op.id + "-exit",
          size: 10,
          color: "text-weaker",
          mono: true,
          tabular: true,
        })
      );
    }
    meta.push(
      ui.text(formatDuration(op.durationMs), {
        key: op.id + "-duration",
        size: 10,
        color: "text-weaker",
        mono: true,
        tabular: true,
      })
    );
    meta.push(
      ui.text(formatTime(op.ts), {
        key: op.id + "-time",
        size: 10,
        color: "text-weaker",
        mono: true,
        tabular: true,
      })
    );

    // Only the header toggles the row, so selecting text in the output below
    // never collapses it. The cancel button is a sibling of that clickable
    // header so pressing it never toggles the row.
    const headCol = ui.col(
      {
        key: op.id + "-toggle",
        grow: 1,
        minW: 0,
        gap: 4,
        px: 10,
        py: 8,
        cursor: "pointer",
        hover: "surface-hover",
        onPress: view.Handler(() => {
          state.expandedOpId = expanded ? "" : op.id;
          rev.Fire();
        }),
      },
      [
        ui.row({ key: op.id + "-head", w: "full", gap: 6, align: "center", minW: 0 }, head),
        ui.row({ key: op.id + "-meta", w: "full", gap: 6, align: "center", wrap: true }, meta),
      ]
    );
    const headRow = ui.row(
      { key: op.id + "-head-row", w: "full", gap: 4, align: "center", minW: 0 },
      kids([
        headCol,
        op.status === "running"
          ? ui.iconButton({
              key: op.id + "-cancel",
              icon: "stop",
              label: t("op.cancel"),
              help: t("op.cancel"),
              size: "small",
              variant: "ghost",
              color: "status-danger",
              mr: 6,
              onPress: view.Handler(() => {
                confirmCancelOperation(op);
              }),
            })
          : null,
      ])
    );

    const parts = [headRow];
    if (expanded) {
      parts.push(
        ui.col({ key: op.id + "-detail", w: "full", gap: 6, px: 10, pb: 10 }, kids([
          op.status === "waiting_confirm"
            ? ui.text(t("op.waitingConfirm"), {
                key: op.id + "-confirm-hint",
                size: 11,
                color: "status-warning",
                wrap: true,
              })
            : null,
          op.error
            ? ui.text(t("common.errorPrefix", { message: op.error }), {
                key: op.id + "-error",
                size: 11,
                color: "status-danger",
                wrap: true,
                selectable: true,
              })
            : null,
          ui.text(t("op.output"), { key: op.id + "-output-label", size: 10, color: "text-weaker" }),
          ui.col(
            {
              key: op.id + "-output",
              w: "full",
              maxH: 240,
              scrollY: true,
              pad: 8,
              radius: 6,
              fill: "bg-weak",
              border: "border-weak",
            },
            [
              ui.text(op.output ? op.output : t("op.noOutput"), {
                size: 11,
                color: "text-weak",
                mono: true,
                wrap: true,
                selectable: true,
                dir: "auto",
              }),
            ]
          ),
        ]))
      );
    }
    parts.push(ui.divider({ key: op.id + "-divider", color: "border-weak" }));

    const rootProps = { w: "full", gap: 0 };
    if (expanded) {
      rootProps.fill = "surface-1";
      rootProps.radius = 6;
    }
    return ui.frame(
      {
        key: op.id + "-row",
        direction: "col",
        w: "full",
        gap: 0,
        onContextMenu: view.Handler((ev) => {
          openOperationMenu(op, ev);
        }),
      },
      [ui.col(rootProps, parts)]
    );
  }

  function buildOperationsEmpty(view, snap, allOps, state) {
    const filtered = !!state.filterConnection || state.onlyWrite;
    if (allOps.length && filtered) {
      return ui.col({ key: "ops-empty-filtered", w: "full", grow: 1, center: true, gap: 8, pad: 24 }, [
        ui.icon("magnifying-glass", { size: 20, color: "icon-weaker" }),
        ui.text(t("ops.filteredEmpty"), {
          size: 12,
          color: "text-weak",
          textAlign: "center",
          wrap: true,
        }),
        ui.button({
          key: "ops-reset-filters",
          text: t("ops.clearFilters"),
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            state.filterConnection = "";
            state.onlyWrite = false;
            rev.Fire();
          }),
        }),
      ]);
    }
    const noConnections = !(snap.connections || []).length;
    return ui.col({ key: "ops-empty", w: "full", grow: 1, center: true, gap: 8, pad: 24 }, kids([
      ui.icon("terminal", { size: 22, color: "icon-weaker" }),
      ui.text(t("ops.emptyTitle"), { size: 13, weight: "semibold", color: "text-strong" }),
      ui.text(
        noConnections ? t("ops.emptyHintNoConnections") : t("ops.emptyHint"),
        { size: 11, color: "text-weaker", textAlign: "center", wrap: true, maxW: 320 }
      ),
      noConnections
        ? ui.button({
            key: "ops-empty-open-connections",
            text: t("ops.addConnection"),
            icon: "plus",
            variant: "outline",
            size: "small",
            onPress: view.Handler(() => {
              openConnectionForm(null);
            }),
          })
        : null,
    ]));
  }

  function buildFooter(view, snap, visibleCount, runningCount) {
    return ui.frame(
      {
        key: "remote-ops-footer",
        direction: "row",
        w: "full",
        px: 12,
        py: 6,
        gap: 8,
        align: "center",
        borderSides: [1, 0, 0, 0],
        border: "border-weak",
        fill: "bg-weak",
      },
      kids([
        runningCount > 0 ? ui.loader({ key: "footer-loader", size: 10 }) : null,
        runningCount > 0
          ? ui.text(t("footer.running", { count: runningCount }), {
              key: "footer-running",
              size: 11,
              color: "status-info",
            })
          : null,
        ui.text(
          t("footer.counts", {
            ops: visibleCount,
            audit: Number(snap.auditCount) || 0,
          }),
          {
            key: "footer-counts",
            size: 11,
            color: "text-weaker",
            grow: 1,
            minW: 0,
            truncate: true,
          }
        ),
        ui.button({
          key: "remote-ops-open-settings",
          text: t("footer.settings"),
          icon: "settings-gear",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            openSettingsPage(false);
          }),
        }),
      ])
    );
  }

  function buildPanel(view, props, state, scope) {
    const snap = apiNow();
    const root = [buildHeader(view, snap)];

    if (!snap) {
      root.push(
        ui.col({ key: "remote-ops-waiting", w: "full", grow: 1, center: true, gap: 8, pad: 24 }, [
          ui.loader({ size: 16 }),
          ui.text(t("panel.waiting"), { size: 12, color: "text-weak" }),
        ])
      );
      return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 }, root);
    }

    const currentSessionId = props && props.sessionId ? String(props.sessionId) : "";
    const snapshotOps = Array.isArray(snap.operations) ? snap.operations : [];
    const allOps = currentSessionId
      ? snapshotOps.filter((op) => operationInScope(op, scope))
      : snapshotOps.slice();
    let ops = allOps;
    if (state.filterConnection) ops = ops.filter((op) => op.connectionId === state.filterConnection);
    if (state.onlyWrite) ops = ops.filter((op) => op.write === true);
    let runningCount = 0;
    for (const op of ops) {
      if (OP_ACTIVE[op.status]) runningCount += 1;
    }

    const body = [];
    const banners = [];
    if (!snap.secretsAvailable) banners.push(buildSecretsBanner(view, "secrets-warning"));
    if (snap.notice) banners.push(buildNoticeBanner(view, snap.notice, "notice"));
    if (banners.length) {
      body.push(ui.col({ key: "remote-ops-banners", w: "full", px: 12, pt: 8, gap: 6 }, banners));
    }
    // The toolbar only shows while there is something to filter; the clear
    // action resets the filters so a hidden filter never applies to new rows.
    if (allOps.length) body.push(buildToolbar(view, snap, allOps, state, scope));
    if (!ops.length) {
      body.push(buildOperationsEmpty(view, snap, allOps, state));
    } else {
      const rows = ui.each(
        ops,
        "id",
        (op) =>
          [
            live.Generation(),
            op.id,
            op.status,
            op.summary,
            op.connectionName,
            op.kind,
            op.write ? "1" : "0",
            op.exitCode,
            op.durationMs,
            op.output ? op.output.length : 0,
            op.error,
            op.ts,
            state.expandedOpId === op.id ? "1" : "0",
          ].join("|"),
        (op) => buildOperationRow(view, op, state)
      );
      body.push(
        ui.col({ key: "ops-list", w: "full", grow: 1, minH: 0, scrollY: true, px: 6, pb: 8 }, rows)
      );
    }

    root.push(ui.col({ key: "remote-ops-body", w: "full", grow: 1, minH: 0, gap: 0 }, body));
    root.push(buildFooter(view, snap, ops.length, runningCount));

    return ui.frame({ direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 }, root);
  }

  // ------------------------------------------------------------- panel setup

  ctx.AddPanel({
    id: PANEL_ID,
    title: t("panel.title"),
    description: t("panel.description"),
    icon: "server",
    order: 32,
    width: 540,
    render: (view, props) => {
      const directory = props && props.directory ? String(props.directory) : "";
      if (directory) reportDirectory(directory);
      const sessionId = props && props.sessionId ? String(props.sessionId) : "";
      const state = panelStateFor(sessionId);
      const scope = sessionScopeIds(sessionId);
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        ed.connSearch.Version(),
        connFilter.kind,
        Array.from(connFilter.tags).sort().join(","),
        props.width,
        props.height,
        sessionId,
        Array.from(scope).sort().join(","),
        directory,
        props.active ? "1" : "0",
        state.filterConnection,
        state.onlyWrite ? "1" : "0",
        state.expandedOpId,
      ].join("|");
      return view.Memo("remote-ops-panel", version, () =>
        buildPanel(view, props, state, scope)
      );
    },
    onFocus: () => {
      rev.Fire();
    },
  });

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: t("panel.title"),
    description: t("panel.description"),
    icon: "server",
    render: (view) => {
      const editorVersion = editorList.map((editor) => editor.Version()).join(",");
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        editorVersion,
        connFilter.kind,
        Array.from(connFilter.tags).sort().join(","),
      ].join("|");
      return view.Memo("remote-ops-settings-page", version, () => {
        const snap = apiNow();
        if (!snap) {
          return ui.col(
            {
              key: "remote-ops-settings-page-waiting",
              w: "full",
              center: true,
              gap: 8,
              pad: 24,
            },
            [
              ui.loader({ size: 16 }),
              ui.text(t("panel.waiting"), { size: 12, color: "text-weak" }),
            ]
          );
        }
        return buildSettingsPage(view, snap);
      });
    },
  });

  ctx.AddDialog({
    id: CONNECTIONS_DIALOG_ID,
    title: t("panel.connections"),
    size: "large",
    render: (view) => {
      const editorVersion = editorList.map((editor) => editor.Version()).join(",");
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        editorVersion,
        connFilter.kind,
        Array.from(connFilter.tags).sort().join(","),
      ].join("|");
      return view.Memo("remote-ops-connections-dialog", version, () =>
        buildConnectionsDialog(view)
      );
    },
    onDismiss: () => {
      rev.Fire();
    },
  });

  ctx.AddDialog({
    id: CONNECTION_FORM_DIALOG_ID,
    title: t("form.dialogTitle"),
    size: "tall",
    render: (view) => {
      // Every editor's Version() must be in this memo: the form view draws
      // ui.field editors, and a memo that misses one makes its field
      // unfocusable by mouse in Desktop.
      const editorVersion = editorList.map((editor) => editor.Version()).join(",");
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        editorVersion,
        form.editingId,
        form.kind,
        form.auth,
        form.readOnly ? "1" : "0",
        form.approvalScope,
        form.sshTunnel,
        form.s3VirtualHostedStyle ? "1" : "0",
        form.tags.join("|"),
        form.error,
        form.testId,
      ].join("|");
      return view.Memo("remote-ops-connection-form-dialog", version, () => {
        const snap = apiNow() || {
          connections: [],
          secretsAvailable: true,
          notice: null,
          connectionTest: null,
        };
        return buildConnectionFormView(view, snap);
      });
    },
    onDismiss: () => {
      const addJobId = form.addJobId || "";
      form.addJobId = "";
      if (addJobId) send("cancelAddConnection", { jobId: addJobId });
      const backToManager = formOpenedFromManager;
      formOpenedFromManager = false;
      clearFormTest(true);
      resetManager();
      rev.Fire();
      if (backToManager) {
        task.defer(() => {
          try {
            Dialog.Open(CONNECTIONS_DIALOG_ID);
          } catch (e) {
            // ignore
          }
        });
      }
    },
  });

  ctx.AddDialog({
    id: VAULT_EXPORT_DIALOG_ID,
    title: t("vault.exportTitle"),
    size: "tall",
    render: (view) => {
      const version = [localeId(), live.State(), live.Generation(), rev.Version()].join("|");
      return view.Memo("remote-ops-vault-export-dialog", version, () =>
        buildVaultExportDialog(view)
      );
    },
    onDismiss: () => {
      vaultExport.selected = [];
      rev.Fire();
    },
  });

  ctx.AddDialog({
    id: VAULT_IMPORT_DIALOG_ID,
    title: t("vault.importDialogTitle"),
    size: "tall",
    render: (view) => {
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        vaultImportState.openedId,
        vaultImportState.policy,
      ].join("|");
      return view.Memo("remote-ops-vault-import-dialog", version, () =>
        buildVaultImportDialog(view)
      );
    },
    onDismiss: () => {
      cancelVaultImport();
    },
  });

  ctx.AddDialog({
    id: CONFIRM_DIALOG_ID,
    title: t("confirm.writeTitle"),
    size: "normal",
    render: (view) => {
      const version = [
        localeId(),
        writeConfirm
          ? [
              writeConfirm.jobId,
              writeConfirm.title,
              writeConfirm.lead,
              writeConfirm.kindLabel,
              writeConfirm.connectionName,
              writeConfirm.tone,
              writeConfirm.icon,
              writeConfirm.write ? "1" : "0",
              writeConfirm.reason,
              writeConfirm.command,
            ].join("|")
          : "none",
      ].join("|");
      return view.Memo("remote-ops-write-confirm-dialog", version, () =>
        buildWriteConfirmDialog(view)
      );
    },
    onDismiss: () => {
      // Clicking outside or pressing Esc must not deny the operation. Reopen the
      // same confirmation and keep waiting; only explicit Deny/Close settles reject.
      if (!writeConfirm) return;
      task.defer(() => {
        const current = writeConfirm;
        if (!current) return;
        try {
          Dialog.Open(CONFIRM_DIALOG_ID);
        } catch (e) {
          if (writeConfirm === current) {
            writeConfirm = null;
            rev.Fire();
            current.resolve("reject");
          }
        }
      });
    },
  });

  ctx.AddCommand({
    id: "open",
    title: t("command.open.title"),
    description: t("panel.description"),
    keywords: "remote ssh mysql postgres redis s3 database panel",
    slash: { name: "remote-ops" },
    requiresSession: true,
    run: () => {
      Layout.TogglePanel(PANEL_ID);
    },
  });

  ctx.AddCommand({
    id: "connections",
    title: t("command.connections.title"),
    description: t("command.connections.description"),
    keywords: "remote ssh mysql postgres redis s3 database connection manage",
    requiresSession: true,
    run: () => {
      openConnectionsDialog();
    },
  });

  reportRouteDirectory();
  reportLocale();
  try {
    if (App && App.RouteChanged && typeof App.RouteChanged.Connect === "function") {
      App.RouteChanged.Connect((route) => {
        if (route && route.directory) reportDirectory(route.directory);
      });
    }
  } catch (e) {
    // ignore
  }

  live.Changed.Connect((state) => {
    if (state === "active" && lastLiveState !== "active") {
      lastReportedDir = "";
      lastReportedLocale = "";
      if (latestDirectory) reportDirectory(latestDirectory);
      reportLocale();
    }
    lastLiveState = state;
    rev.Fire();
    syncVaultImportDialog();
    task.defer(() => {
      pumpConfirms();
      pumpSecretPrompts();
    });
  });

  task.defer(() => {
    pumpConfirms();
    pumpSecretPrompts();
    syncVaultImportDialog();
  });

  ctx.Disposing.Connect(() => {
    confirming = false;
    promptingSecrets = false;
    if (writeConfirm) {
      const current = writeConfirm;
      writeConfirm = null;
      current.resolve("reject");
    }
  });
});
