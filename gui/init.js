// Window half of the remote-ops plugin.
//
// Layout: the side panel is an operations console — a compact header (title +
// glanceable connection status + "连接管理" button), a filter toolbar, the live
// operation stream and a slim footer. Connection management (list / new / edit /
// delete) lives in its own dialog, and audit settings in a small settings
// dialog, so the main flow never shows connection configuration. There are no
// manual connect/disconnect controls: the app half connects automatically and
// only reports status.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const commands = require("./lib/commands.js");
const messages = require("./lib/messages.js");

const PANEL_ID = "remote-ops";
const MANAGER_DIALOG_ID = "remote-ops-connections";
const SETTINGS_DIALOG_ID = "remote-ops-settings";
const CONFIRM_DIALOG_ID = "remote-ops-write-confirm";

const KIND_LABEL = { ssh: "SSH", mysql: "MySQL", postgres: "PostgreSQL", redis: "Redis", s3: "S3" };
const CONNECTION_KINDS = ["ssh", "mysql", "postgres", "redis", "s3"];
const OP_STATUS_KEY = {
  queued: "opStatus.queued",
  waiting_confirm: "opStatus.waiting_confirm",
  running: "opStatus.running",
  ok: "opStatus.ok",
  error: "opStatus.error",
  denied: "opStatus.denied",
  cancelled: "opStatus.cancelled",
  timeout: "opStatus.timeout",
};
const OP_ACTIVE = { queued: true, waiting_confirm: true, running: true };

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
  const live = Contracts.Use("remote-ops");
  const rev = ctx.CreateSignal();
  const I18n = ctx.GetService("I18n");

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

  messages.setTranslator(t);
  if (I18n && I18n.Changed && typeof I18n.Changed.Connect === "function") {
    I18n.Changed.Connect(() => rev.Fire());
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
  ];
  for (const editor of editorList) {
    editor.Changed.Connect(() => {
      if (form.testId) form.testId = "";
      rev.Fire();
    });
  }

  // Local UI state. The panel only keeps filters and the expanded row; the
  // connection manager dialog keeps its own view mode and form state.
  const manager = { mode: "list", kind: "" };
  const form = {
    editingId: "",
    kind: "ssh",
    auth: "key",
    readOnly: false,
    sshTunnel: "",
    s3VirtualHostedStyle: false,
    error: "",
    testId: "",
  };
  let formTestSeq = 0;
  let lastReportedDir = "";
  let latestDirectory = "";
  let lastLiveState = "pending";
  let filterConnection = "";
  let onlyWrite = false;
  let expandedOpId = "";
  let confirming = false;
  let writeConfirm = null;
  const promptedConfirms = {};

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
      const date = new Date(Number(ts) || 0);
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

  function formatBytes(value) {
    const n = Math.max(0, Number(value) || 0);
    if (n < 1024) return Math.round(n) + " B";
    const units = ["KB", "MB", "GB", "TB"];
    let v = n;
    let i = -1;
    do {
      v /= 1024;
      i += 1;
    } while (v >= 1024 && i < units.length - 1);
    return (v >= 10 ? v.toFixed(0) : v.toFixed(1)) + " " + units[i];
  }

  function connectionStatusColor(status) {
    if (status === "connected") return "status-success";
    if (status === "connecting") return "status-warning";
    if (status === "error") return "status-danger";
    return "text-weaker";
  }

  function opStatusColor(status) {
    if (status === "ok") return "status-success";
    if (status === "error" || status === "denied") return "status-danger";
    if (status === "timeout" || status === "waiting_confirm") return "status-warning";
    if (status === "running") return "status-info";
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

  function activeManagerKind(conns) {
    if (isConnectionKind(manager.kind)) return manager.kind;
    const list = Array.isArray(conns) ? conns : [];
    for (const kind of CONNECTION_KINDS) {
      if (list.some((c) => connectionKindOf(c) === kind)) return kind;
    }
    return "ssh";
  }

  function setManagerKind(kind) {
    if (!isConnectionKind(kind) || manager.kind === kind) return;
    manager.kind = kind;
    rev.Fire();
  }

  function resetFormFor(conn, defaultKind) {
    form.editingId = conn ? conn.id : "";
    form.kind = conn
      ? connectionKindOf(conn)
      : isConnectionKind(defaultKind)
        ? defaultKind
        : "ssh";
    form.auth = conn && conn.kind === "ssh" ? (conn.auth === "password" ? "password" : "key") : "key";
    form.readOnly = conn ? conn.readOnly === true : false;
    form.sshTunnel = conn && conn.kind !== "ssh" ? conn.sshTunnel || "" : "";
    form.s3VirtualHostedStyle = conn && conn.kind === "s3" ? conn.s3VirtualHostedStyle === true : false;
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
  }

  function clearFormTest(notifyApp) {
    const testId = form.testId || "";
    form.testId = "";
    if (notifyApp && testId) send("clearConnectionTest", { testId });
  }

  function resetManager() {
    manager.mode = "list";
    form.editingId = "";
    form.error = "";
    form.testId = "";
  }

  function openManagerDialog() {
    try {
      if (typeof Dialog.IsOpen === "function" && Dialog.IsOpen(MANAGER_DIALOG_ID)) return;
    } catch (e) {
      // fall through and open it
    }
    Dialog.Open(MANAGER_DIALOG_ID);
  }

  // Opens the connection manager. `mode` "form" jumps straight to a blank form
  // (first-run flow from the panel's empty state).
  function openManager(mode) {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    clearFormTest(true);
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    manager.mode = mode === "form" ? "form" : "list";
    if (!isConnectionKind(manager.kind)) manager.kind = activeManagerKind(conns);
    if (manager.mode === "form") {
      resetFormFor(null, manager.kind);
    } else {
      resetManager();
    }
    rev.Fire();
    openManagerDialog();
  }

  function openConnectionForm(conn) {
    const snap = apiNow();
    if (!snap) {
      engineNotReady();
      return;
    }
    clearFormTest(true);
    const kind = conn
      ? connectionKindOf(conn)
      : activeManagerKind(Array.isArray(snap.connections) ? snap.connections : []);
    resetFormFor(conn, kind);
    manager.kind = kind;
    manager.mode = "form";
    rev.Fire();
    openManagerDialog();
  }

  function backToList() {
    clearFormTest(true);
    if (isConnectionKind(form.kind)) manager.kind = form.kind;
    resetManager();
    rev.Fire();
  }

  function closeManager() {
    clearFormTest(true);
    resetManager();
    rev.Fire();
    Dialog.Close();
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
    if (!send("saveConnection", checked.payload)) {
      form.error = t("errors.saveSubmitFailed");
      rev.Fire();
      return;
    }
    // Back to the list: the saved connection shows up there once the app half
    // publishes, and a failed save surfaces as a notice inside this dialog.
    clearFormTest(false);
    if (isConnectionKind(form.kind)) manager.kind = form.kind;
    resetManager();
    rev.Fire();
  }

  function testConnectionForm() {
    const checked = validateConnectionForm({ checkDuplicate: false });
    if (!checked) return;
    const testId = "form-test-" + Date.now().toString(36) + "-" + ++formTestSeq;
    form.testId = testId;
    if (!send("testConnection", { testId, payload: checked.payload })) {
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
            else closeManager();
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
        ui.col({ key: "form-readonly-text", gap: 1, grow: 1, minW: 0 }, [
          ui.text(t("form.readOnly"), { size: 12, weight: "medium", color: "text-base" }),
          ui.text(t("form.readOnlyHint"), { size: 11, color: "text-weaker", wrap: true }),
        ]),
      ])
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
          formLabel("Endpoint"),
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
            formLabel("Region"),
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
            formLabel("Bucket"),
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
          formLabel("Access Key ID"),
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
          formLabel("Secret Access Key"),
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
          formLabel("Session Token"),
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
            ui.text("Virtual Hosted Style", { size: 12, weight: "medium", color: "text-base" }),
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

    if (form.error) {
      body.push(
        ui.text(t("common.errorPrefix", { message: form.error }), {
          key: "form-error",
          size: 11,
          color: "status-danger",
          wrap: true,
          role: "status",
        })
      );
    }

    const testState =
      form.testId && snap.connectionTest && snap.connectionTest.id === form.testId
        ? snap.connectionTest
        : null;
    if (testState) {
      const testing = testState.status === "testing";
      const ok = testState.status === "ok";
      body.push(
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
    return ui.col({ key: "remote-ops-connection-form", w: "full", gap: 0 }, [
      buildDialogHeader(
        view,
        "form",
        isEdit ? t("form.editTitle") : t("form.newTitle"),
        ""
      ),
      ui.col(
        { key: "form-body", w: "full", px: 16, pt: 12, pb: 8, gap: 12, maxH: 460, scrollY: true },
        buildFormFields(view, snap, editing)
      ),
      ui.row({ key: "form-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" }, [
        ui.button({
          key: "form-back",
          text: t("common.backToList"),
          icon: "arrow-left",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            backToList();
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
          variant: "primary",
          size: "small",
          onPress: view.Handler(() => {
            submitConnectionForm();
          }),
        }),
      ]),
    ]);
  }

  function buildConnectionRow(view, c, withDivider) {
    const status = c.status || "disconnected";
    const busy = status === "connecting";
    const top = [
      statusDot(connectionStatusColor(status), 7, c.id + "-dot"),
      ui.text(c.name || t("common.unnamed"), {
        key: c.id + "-name",
        size: 13,
        weight: "medium",
        color: "text-strong",
        grow: 1,
        minW: 0,
        truncate: true,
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
      ui.iconButton({
        key: c.id + "-edit",
        icon: "pencil-line",
        label: t("conn.edit"),
        size: "small",
        variant: "ghost",
        disabled: busy,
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
        disabled: busy,
        onPress: view.Handler(() => {
          confirmDeleteConnection(c);
        }),
      })
    );

    const statusLine = [];
    if (status === "connecting") {
      statusLine.push(ui.loader({ key: c.id + "-loader", size: 10 }));
      statusLine.push(
        ui.text(t("conn.connecting"), {
          key: c.id + "-status",
          size: 11,
          color: "status-warning",
        })
      );
    } else if (status === "error") {
      statusLine.push(
        ui.text(
          c.error
            ? t("conn.failedDetail", { error: c.error })
            : t("conn.failed"),
          {
            key: c.id + "-status",
            size: 11,
            color: "status-danger",
            wrap: true,
            grow: 1,
            minW: 0,
          }
        )
      );
    } else if (status === "connected") {
      statusLine.push(
        ui.text(t("conn.connected"), {
          key: c.id + "-status",
          size: 11,
          color: "status-success",
        })
      );
    } else {
      statusLine.push(
        ui.text(t("conn.disconnected"), {
          key: c.id + "-status",
          size: 11,
          color: "text-weaker",
        })
      );
    }

    return ui.col({ w: "full", gap: 0 }, kids([
      ui.col({ key: c.id + "-body", w: "full", gap: 4, px: 12, py: 10 }, [
        ui.row({ key: c.id + "-top", w: "full", gap: 6, align: "center", minW: 0 }, top),
        ui.text(c.target || "", {
          key: c.id + "-target",
          size: 11,
          color: "text-weak",
          mono: true,
          truncate: true,
          dir: "ltr",
        }),
        ui.row({ key: c.id + "-status-row", w: "full", gap: 6, align: "center", minW: 0 }, statusLine),
      ]),
      withDivider ? ui.divider({ key: c.id + "-divider", color: "border-weak" }) : null,
    ]));
  }

  function buildManagerKindFilter(view, conns, activeKind) {
    const counts = {};
    for (const kind of CONNECTION_KINDS) counts[kind] = 0;
    for (const c of conns) counts[connectionKindOf(c)] += 1;
    const options = CONNECTION_KINDS.map((kind) => ({
      value: kind,
      label: KIND_LABEL[kind] + " (" + counts[kind] + ")",
    }));
    return ui.row(
      { key: "manager-kind-filter", w: "full", px: 16, pt: 10, pb: 0, gap: 8, align: "center" },
      [
        ui.text(t("common.protocol"), {
          key: "manager-kind-label",
          size: 11,
          color: "text-weak",
        }),
        ui.col({ key: "manager-kind-col", grow: 1, minW: 0 }, [
          ui.select({
            key: "manager-kind-select",
            value: activeKind,
            options,
            onChange: view.Handler((ev) => {
              if (ev && ev.value) setManagerKind(ev.value);
            }),
          }),
        ]),
      ]
    );
  }

  function buildManagerList(view, snap, activeKind) {
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const body = [];
    if (!snap.secretsAvailable) body.push(buildSecretsBanner(view, "manager-secrets-warning"));
    if (snap.notice) body.push(buildNoticeBanner(view, snap.notice, "manager-notice"));

    if (!conns.length) {
      body.push(
        ui.col({ key: "conn-empty", w: "full", center: true, gap: 8, py: 24, px: 12 }, [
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
            variant: "primary",
            size: "small",
            onPress: view.Handler(() => {
              openConnectionForm(null);
            }),
          }),
        ])
      );
      return body;
    }

    const visible = conns.filter((c) => connectionKindOf(c) === activeKind);
    if (!visible.length) {
      body.push(
        ui.col({ key: "conn-empty-tab", w: "full", center: true, gap: 6, py: 22, px: 12 }, [
          ui.icon("server", { size: 20, color: "icon-weaker" }),
          ui.text(t("manager.emptyKindTitle", { kind: KIND_LABEL[activeKind] }), {
            size: 12,
            weight: "semibold",
            color: "text-strong",
          }),
          ui.text(t("manager.emptyKindHint", { kind: KIND_LABEL[activeKind] }), {
            size: 11,
            color: "text-weak",
            textAlign: "center",
            wrap: true,
            maxW: 340,
          }),
        ])
      );
      return body;
    }

    const rows = ui.each(
      visible,
      "id",
      (c) =>
        [
          live.Generation(),
          c.id,
          c.status,
          c.name,
          c.error,
          c.readOnly ? "1" : "0",
          c.target,
        ].join("|"),
      (c, index) => buildConnectionRow(view, c, index < visible.length - 1)
    );
    body.push(
      ui.col(
        { key: "conn-list", w: "full", radius: 8, border: "border-weak", fill: "surface-1", clip: true },
        rows
      )
    );
    return body;
  }

  function buildManagerDialog(view) {
    const snap = apiNow() || { connections: [], secretsAvailable: true, notice: null };
    if (manager.mode === "form") return buildConnectionFormView(view, snap);
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const activeKind = activeManagerKind(conns);
    const showKindFilter = conns.length > 0;
    return ui.col({ key: "remote-ops-connections-dialog", w: "full", gap: 0 }, kids([
      buildDialogHeader(view, "manager", t("manager.title"), ""),
      showKindFilter ? buildManagerKindFilter(view, conns, activeKind) : null,
      ui.col(
        { key: "manager-body", w: "full", px: 16, pt: showKindFilter ? 8 : 12, pb: 8, gap: 10, maxH: 440, scrollY: true },
        buildManagerList(view, snap, activeKind)
      ),
      ui.row({ key: "manager-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" }, [
        ui.text(t("manager.count", { count: conns.length }), {
          key: "manager-count",
          size: 11,
          color: "text-weaker",
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        ui.button({
          key: "manager-new",
          text: t("common.newConnection"),
          icon: "plus",
          variant: "primary",
          size: "small",
          onPress: view.Handler(() => {
            openConnectionForm(null);
          }),
        }),
      ]),
    ]));
  }

  function buildSettingsDialog(view) {
    const snap = apiNow() || { settings: {}, auditCount: 0 };
    const saveSummary = !!(snap.settings && snap.settings.saveOutputSummary === true);
    const auditCount = Number(snap.auditCount) || 0;
    return ui.col({ key: "remote-ops-settings-dialog", w: "full", gap: 0 }, [
      buildDialogHeader(view, "settings", t("settings.title"), "", () => {
        Dialog.Close();
      }),
      ui.col({ key: "settings-body", w: "full", px: 16, pt: 12, pb: 16, gap: 12 }, [
        ui.row({ key: "settings-summary-row", w: "full", gap: 12, align: "center" }, [
          ui.col({ key: "settings-summary-text", grow: 1, minW: 0, gap: 2 }, [
            ui.text(t("settings.summaryTitle"), { size: 12, weight: "medium", color: "text-base" }),
            ui.text(t("settings.summaryHint"), {
              size: 11,
              color: "text-weaker",
              wrap: true,
            }),
          ]),
          ui.switch({
            key: "remote-ops-summary-switch",
            checked: saveSummary,
            onChange: view.Handler((ev) => {
              send("updateSettings", { saveOutputSummary: !!(ev && ev.checked) });
            }),
          }),
        ]),
        ui.box({ key: "settings-divider", w: "full", h: 1, opacity: 0.5, fill: "border-weak" }),
        ui.row({ key: "settings-clear-row", w: "full", gap: 12, align: "center" }, [
          ui.col({ key: "settings-clear-text", grow: 1, minW: 0, gap: 2 }, [
            ui.text(t("settings.clearTitle"), { size: 12, weight: "medium", color: "text-base" }),
            ui.text(t("settings.clearHint", { count: auditCount }), {
              size: 11,
              color: "text-weaker",
              wrap: true,
            }),
          ]),
          ui.button({
            key: "remote-ops-clear-audit",
            text: t("common.clear"),
            variant: "danger",
            size: "small",
            disabled: !(auditCount > 0),
            onPress: view.Handler(() => {
              confirmClearAudit();
            }),
          }),
        ]),
      ]),
    ]);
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

  function settleWriteConfirm(allow) {
    const current = writeConfirm;
    if (!current) return;
    writeConfirm = null;
    rev.Fire();
    try {
      Dialog.Close();
    } catch (e) {
      // ignore
    }
    current.resolve(allow === true);
  }

  function requestWriteConfirm(item) {
    return new Promise((resolve) => {
      const kindLabel =
        KIND_LABEL[item.kind] || item.kind || t("confirm.remoteKind");
      const confirmTitleKey =
        item.action === "ssh_upload"
          ? "confirm.uploadTitle"
          : item.action === "ssh_download"
            ? "confirm.downloadTitle"
            : "confirm.writeTitle";
      const confirmBodyKey =
        item.action === "ssh_upload"
          ? "confirm.uploadBody"
          : item.action === "ssh_download"
            ? "confirm.downloadBody"
            : "confirm.writeBody";
      writeConfirm = {
        jobId: item.jobId,
        title: t(confirmTitleKey),
        body: t(confirmBodyKey, {
          name: item.connectionName || item.connectionId,
          kind: kindLabel,
          summary: item.summary || "",
        }),
        command: String(item.command || item.summary || ""),
        summary: String(item.summary || ""),
        resolve,
      };
      rev.Fire();
      try {
        Dialog.Open(CONFIRM_DIALOG_ID);
      } catch (e) {
        writeConfirm = null;
        rev.Fire();
        resolve(false);
      }
    });
  }

  function buildWriteConfirmDialog(view) {
    const current = writeConfirm;
    if (!current) {
      return ui.col({ key: "remote-ops-write-confirm-dialog", w: "full", gap: 0 }, []);
    }
    return ui.col({ key: "remote-ops-write-confirm-dialog", w: "full", gap: 0 }, [
      buildDialogHeader(
        view,
        "write-confirm",
        current.title,
        "",
        () => {
          settleWriteConfirm(false);
        }
      ),
      ui.col(
        { key: "write-confirm-body", w: "full", px: 16, pt: 12, pb: 12, gap: 12 },
        [
          ui.text(current.body, {
            key: "write-confirm-text",
            size: 12,
            color: "text-base",
            wrap: true,
            selectable: true,
            dir: "auto",
          }),
        ]
      ),
      ui.row(
        { key: "write-confirm-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" },
        [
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
          ui.spacer(),
          ui.button({
            key: "write-confirm-deny",
            text: t("confirm.deny"),
            variant: "ghost",
            size: "small",
            onPress: view.Handler(() => {
              settleWriteConfirm(false);
            }),
          }),
          ui.button({
            key: "write-confirm-run",
            text: t("confirm.run"),
            variant: "danger",
            size: "small",
            onPress: view.Handler(() => {
              settleWriteConfirm(true);
            }),
          }),
        ]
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
        let allow = false;
        try {
          allow = await requestWriteConfirm(next);
        } catch (e) {
          allow = false;
        }
        const cur = apiNow();
        if (cur && typeof cur.request === "function") {
          cur.request("confirm", { jobId: next.jobId, allow: allow === true });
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
      if (filterConnection === conn.id) filterConnection = "";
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
            openManager("list");
          }),
        }),
      ]
    );
  }

  function buildToolbar(view, snap, allOps) {
    const connOptions = [{ value: "", label: t("toolbar.allConnections") }];
    for (const c of snap.connections || []) {
      const base = c.name || c.id;
      const kind = KIND_LABEL[c.kind] || c.kind || "";
      connOptions.push({ value: c.id, label: kind ? base + " · " + kind : base });
    }
    if (filterConnection && !connOptions.some((o) => o.value === filterConnection)) {
      connOptions.push({ value: filterConnection, label: t("toolbar.deletedConnection") });
    }
    return ui.row({ key: "ops-toolbar", w: "full", px: 12, py: 8, gap: 8, align: "center", wrap: true }, [
      ui.select({
        key: "ops-filter-conn",
        value: filterConnection,
        options: connOptions,
        placeholder: t("toolbar.allConnections"),
        grow: 1,
        minW: 150,
        onChange: view.Handler((ev) => {
          filterConnection = ev && ev.value ? ev.value : "";
          rev.Fire();
        }),
      }),
      ui.checkbox({
        key: "ops-only-write",
        text: t("toolbar.onlyWrite"),
        checked: onlyWrite,
        onChange: view.Handler((ev) => {
          onlyWrite = !!(ev && ev.checked);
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
          send("clearDisplay", {});
          expandedOpId = "";
          filterConnection = "";
          onlyWrite = false;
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

  function openOperationMenu(op, ev) {
    if (!Menu || typeof Menu.OpenAsync !== "function") return;
    const x = ev && typeof ev.x === "number" ? ev.x : undefined;
    const y = ev && typeof ev.y === "number" ? ev.y : undefined;
    const command = operationCommandText(op);
    const result = operationResultText(op);
    task.spawn(async () => {
      try {
        const picked = await Menu.OpenAsync({
          x,
          y,
          label: t("op.menuLabel"),
          items: [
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
            },
          ],
        });
        if (!picked) return;
        const snap = apiNow();
        const latest =
          snap && Array.isArray(snap.operations)
            ? snap.operations.find((item) => item && item.id === op.id) || op
            : op;
        if (picked === "copy-command") copyText(operationCommandText(latest));
        else if (picked === "copy-output") copyText(operationResultText(latest));
      } catch (e) {
        // ignore
      }
    });
  }

  function buildOperationRow(view, op) {
    const expanded = expandedOpId === op.id;
    const head = [
      op.status === "running"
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
        ui.text("exit " + op.exitCode, {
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
    // never collapses it.
    const headRows = [
      ui.row({ key: op.id + "-head", w: "full", gap: 6, align: "center", minW: 0 }, head),
      ui.row({ key: op.id + "-meta", w: "full", gap: 6, align: "center", wrap: true }, meta),
    ];
    const isTransfer = op.tool === "ssh_upload" || op.tool === "ssh_download";
    if (isTransfer && op.status === "running") {
      const progress = op.progress || { transferred: 0, total: 0 };
      const transferred = Math.max(0, Number(progress.transferred) || 0);
      const total = Math.max(0, Number(progress.total) || 0);
      const percent =
        total > 0 ? Math.max(0, Math.min(100, Math.floor((transferred / total) * 100))) : 0;
      const label = t(op.tool === "ssh_upload" ? "op.uploading" : "op.downloading");
      const detail =
        total > 0
          ? label +
            " " +
            formatBytes(transferred) +
            " / " +
            formatBytes(total) +
            " (" +
            percent +
            "%)"
          : label;
      headRows.push(
        ui.col({ key: op.id + "-progress", w: "full", gap: 4 }, [
          ui.text(detail, {
            key: op.id + "-progress-text",
            size: 10,
            color: "text-weak",
            mono: true,
            tabular: true,
          }),
          ui.progressBar({
            key: op.id + "-progress-bar",
            w: "full",
            h: 4,
            value: total > 0 ? percent : undefined,
            max: 100,
            indeterminate: total <= 0,
            tone: "accent",
            label: detail,
          }),
        ])
      );
    }
    const headCol = ui.col(
      {
        key: op.id + "-toggle",
        w: "full",
        gap: 4,
        px: 10,
        py: 8,
        cursor: "pointer",
        hover: "surface-hover",
        onPress: view.Handler(() => {
          expandedOpId = expanded ? "" : op.id;
          rev.Fire();
        }),
      },
      headRows
    );

    const parts = [headCol];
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

  function buildOperationsEmpty(view, snap, allOps) {
    const filtered = !!filterConnection || onlyWrite;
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
            filterConnection = "";
            onlyWrite = false;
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
            variant: "primary",
            size: "small",
            onPress: view.Handler(() => {
              openManager("form");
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
            Dialog.Open(SETTINGS_DIALOG_ID);
          }),
        }),
      ])
    );
  }

  function buildPanel(view, props) {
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

    const allOps = Array.isArray(snap.operations) ? snap.operations : [];
    let ops = allOps;
    if (filterConnection) ops = ops.filter((op) => op.connectionId === filterConnection);
    if (onlyWrite) ops = ops.filter((op) => op.write === true);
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
    if (allOps.length) body.push(buildToolbar(view, snap, allOps));
    if (!ops.length) {
      body.push(buildOperationsEmpty(view, snap, allOps));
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
            expandedOpId === op.id ? "1" : "0",
          ].join("|"),
        (op) => buildOperationRow(view, op)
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
      const version = [
        localeId(),
        live.State(),
        live.Generation(),
        rev.Version(),
        props.width,
        props.height,
        props.sessionId || "",
        directory,
        props.active ? "1" : "0",
        filterConnection,
        onlyWrite ? "1" : "0",
        expandedOpId,
      ].join("|");
      return view.Memo("remote-ops-panel", version, () => buildPanel(view, props));
    },
    onFocus: () => {
      rev.Fire();
    },
  });

  ctx.AddDialog({
    id: MANAGER_DIALOG_ID,
    title: t("manager.title"),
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
        manager.mode,
        manager.kind,
        form.editingId,
        form.kind,
        form.auth,
        form.readOnly ? "1" : "0",
        form.sshTunnel,
        form.s3VirtualHostedStyle ? "1" : "0",
        form.error,
        form.testId,
      ].join("|");
      return view.Memo("remote-ops-connections-dialog", version, () => buildManagerDialog(view));
    },
    onDismiss: () => {
      clearFormTest(true);
      resetManager();
      rev.Fire();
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
          ? [writeConfirm.jobId, writeConfirm.title, writeConfirm.body, writeConfirm.command].join("|")
          : "none",
      ].join("|");
      return view.Memo("remote-ops-write-confirm-dialog", version, () =>
        buildWriteConfirmDialog(view)
      );
    },
    onDismiss: () => {
      if (writeConfirm) {
        const current = writeConfirm;
        writeConfirm = null;
        rev.Fire();
        current.resolve(false);
      }
    },
  });

  ctx.AddDialog({
    id: SETTINGS_DIALOG_ID,
    title: t("settings.title"),
    size: "normal",
    render: (view) => {
      const version = [localeId(), live.State(), live.Generation(), rev.Version()].join("|");
      return view.Memo("remote-ops-settings-dialog", version, () => buildSettingsDialog(view));
    },
    onDismiss: () => {
      rev.Fire();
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
      openManager("list");
    },
  });

  reportRouteDirectory();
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
      if (latestDirectory) reportDirectory(latestDirectory);
    }
    lastLiveState = state;
    rev.Fire();
    task.defer(() => {
      pumpConfirms();
    });
  });

  task.defer(() => {
    pumpConfirms();
  });

  ctx.Disposing.Connect(() => {
    confirming = false;
    if (writeConfirm) {
      const current = writeConfirm;
      writeConfirm = null;
      current.resolve(false);
    }
  });
});
