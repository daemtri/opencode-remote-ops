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

const PANEL_ID = "remote-ops";
const MANAGER_DIALOG_ID = "remote-ops-connections";
const SETTINGS_DIALOG_ID = "remote-ops-settings";

const KIND_LABEL = { ssh: "SSH", mysql: "MySQL", postgres: "PostgreSQL" };
const OP_STATUS_LABEL = {
  queued: "排队中",
  waiting_confirm: "等待确认",
  running: "运行中",
  ok: "成功",
  error: "失败",
  denied: "已拒绝",
  cancelled: "已取消",
  timeout: "超时",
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
  const live = Contracts.Use("remote-ops");
  const rev = ctx.CreateSignal();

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
  ];
  for (const editor of editorList) {
    editor.Changed.Connect(() => rev.Fire());
  }

  // Local UI state. The panel only keeps filters and the expanded row; the
  // connection manager dialog keeps its own view mode and form state.
  const manager = { mode: "list" };
  const form = {
    editingId: "",
    kind: "ssh",
    auth: "key",
    readOnly: false,
    driver: "auto",
    sshTunnel: "",
    error: "",
  };
  let lastReportedDir = "";
  let latestDirectory = "";
  let lastLiveState = "pending";
  let filterConnection = "";
  let onlyWrite = false;
  let expandedOpId = "";
  let confirming = false;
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
        Toast.Error("远程操作", "插件引擎尚未就绪，请稍后重试");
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
        Toast.Error("远程操作", String((e && e.message) || e));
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
    if (kind === "mysql") return 3306;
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
      Toast.Error("远程操作", "插件引擎尚未就绪，请稍后重试");
    } catch (e) {
      // ignore
    }
  }

  // ------------------------------------------------------- connection dialog

  function resetFormFor(conn) {
    form.editingId = conn ? conn.id : "";
    form.kind = conn ? conn.kind : "ssh";
    form.auth = conn && conn.kind === "ssh" ? (conn.auth === "password" ? "password" : "key") : "key";
    form.readOnly = conn ? conn.readOnly === true : false;
    form.driver =
      conn && conn.kind !== "ssh" && (conn.driver === "builtin" || conn.driver === "cli")
        ? conn.driver
        : "auto";
    form.sshTunnel = conn && conn.kind !== "ssh" ? conn.sshTunnel || "" : "";
    form.error = "";

    ed.name.SetText(conn ? conn.name || "" : "");
    ed.host.SetText(conn && conn.kind === "ssh" ? conn.host || "" : "");
    ed.port.SetText(conn && conn.kind === "ssh" ? String(conn.port || 22) : "22");
    ed.username.SetText(conn && conn.kind === "ssh" ? conn.username || "" : "");
    ed.sshKey.SetText("");
    ed.sshPassphrase.SetText("");
    ed.sshPassword.SetText("");
    ed.dbHost.SetText(conn && conn.kind !== "ssh" ? conn.dbHost || "" : "");
    ed.dbPort.SetText(
      conn && conn.kind !== "ssh" ? String(conn.dbPort || defaultPortForKind(conn.kind)) : "3306"
    );
    ed.dbName.SetText(conn && conn.kind !== "ssh" ? conn.dbName || "" : "");
    ed.dbUser.SetText(conn && conn.kind !== "ssh" ? conn.dbUser || "" : "");
    ed.dbPassword.SetText("");
  }

  function resetManager() {
    manager.mode = "list";
    form.editingId = "";
    form.error = "";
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
    if (!apiNow()) {
      engineNotReady();
      return;
    }
    manager.mode = mode === "form" ? "form" : "list";
    if (manager.mode === "form") {
      resetFormFor(null);
      send("refreshClients", {});
    } else {
      resetManager();
    }
    rev.Fire();
    openManagerDialog();
  }

  function openConnectionForm(conn) {
    if (!apiNow()) {
      engineNotReady();
      return;
    }
    resetFormFor(conn);
    manager.mode = "form";
    send("refreshClients", {});
    rev.Fire();
    openManagerDialog();
  }

  function backToList() {
    resetManager();
    rev.Fire();
  }

  function closeManager() {
    resetManager();
    rev.Fire();
    Dialog.Close();
  }

  function setFormKind(kind) {
    if (form.editingId) return;
    form.kind = kind === "mysql" || kind === "postgres" ? kind : "ssh";
    if (form.kind === "ssh") {
      const port = ed.port.Text().trim();
      if (!port || port === "3306" || port === "5432") ed.port.SetText("22");
    } else {
      ed.dbPort.SetText(String(defaultPortForKind(form.kind)));
    }
    form.error = "";
    rev.Fire();
  }

  function submitConnectionForm() {
    const snap = apiNow();
    if (!snap) {
      form.error = "插件引擎尚未就绪";
      rev.Fire();
      return;
    }
    if (form.editingId && !snap.connections.some((c) => c.id === form.editingId)) {
      form.error = "要编辑的连接已不存在，请返回列表后重试";
      rev.Fire();
      return;
    }
    const editing = form.editingId
      ? snap.connections.find((c) => c.id === form.editingId) || null
      : null;
    const payload = {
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
      driver: form.kind === "ssh" ? "auto" : form.driver,
    };
    if (form.editingId) payload.id = form.editingId;

    const validation = commands.validateConnectionInput(payload, editing);
    if (!validation.ok) {
      form.error = validation.errors.join("；");
      rev.Fire();
      return;
    }
    const duplicate = commands.findDuplicateConnectionName(
      snap.connections || [],
      payload,
      form.editingId || ""
    );
    if (duplicate) {
      form.error =
        "同一类型下已存在同名连接：" +
        (duplicate.name || duplicate.id) +
        "（" +
        duplicate.kind +
        "），请修改名称";
      rev.Fire();
      return;
    }
    if (!snap.secretsAvailable) {
      form.error = "系统凭据库不可用，无法保存密码或私钥。";
      rev.Fire();
      return;
    }
    if (payload.kind !== "ssh" && payload.sshTunnel) {
      const exists = snap.connections.some((c) => c.kind === "ssh" && c.id === payload.sshTunnel);
      if (!exists) {
        form.error = "所选的 SSH 隧道连接不存在";
        rev.Fire();
        return;
      }
    }
    form.error = "";
    if (!send("saveConnection", payload)) {
      form.error = "无法提交保存请求";
      rev.Fire();
      return;
    }
    // Back to the list: the saved connection shows up there once the app half
    // publishes, and a failed save surfaces as a notice inside this dialog.
    resetManager();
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
          label: "关闭",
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
              label: "关闭提示",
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
      text: "系统凭据库不可用：无法保存或读取密码/私钥。",
    });
  }

  function buildFormFields(view, snap, editing) {
    const isEdit = !!form.editingId;
    const body = [];

    body.push(
      ui.row({ key: "form-name-kind", w: "full", gap: 8, align: "end" }, [
        ui.col({ key: "form-name-col", grow: 1, minW: 0, gap: 4 }, [
          formLabel("名称"),
          ui.field({
            key: "form-name",
            editor: ed.name,
            placeholder: "例如 prod-web",
            w: "full",
            dir: "auto",
          }),
        ]),
        ui.col({ key: "form-kind-col", w: 150, gap: 4 }, [
          formLabel("类型"),
          ui.select({
            key: "form-kind",
            value: form.kind,
            disabled: isEdit,
            options: [
              { value: "ssh", label: "SSH" },
              { value: "mysql", label: "MySQL" },
              { value: "postgres", label: "PostgreSQL" },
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
            form.error = "";
            rev.Fire();
          }),
        }),
        ui.col({ key: "form-readonly-text", gap: 1, grow: 1, minW: 0 }, [
          ui.text("只读连接", { size: 12, weight: "medium", color: "text-base" }),
          ui.text("只读连接会直接拒绝所有写操作（不弹确认）", {
            size: 11,
            color: "text-weaker",
            wrap: true,
          }),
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
            formLabel("主机"),
            ui.field({
              key: "form-host",
              editor: ed.host,
              placeholder: "10.0.0.5 或 host.example.com",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-port-col", w: 90, gap: 4 }, [
            formLabel("端口"),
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
          formLabel("用户名"),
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
          formLabel("认证方式"),
          ui.select({
            key: "form-auth",
            value: form.auth,
            options: [
              { value: "key", label: "私钥" },
              { value: "password", label: "密码" },
            ],
            onChange: view.Handler((ev) => {
              if (!ev || !ev.value) return;
              form.auth = ev.value === "password" ? "password" : "key";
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
            formLabel("私钥（PEM）"),
            ui.field({
              key: "form-sshkey",
              editor: ed.sshKey,
              placeholder: savedKey
                ? "已保存，留空保持不变"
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
            formLabel("私钥口令（可选）"),
            ui.field({
              key: "form-passphrase",
              editor: ed.sshPassphrase,
              placeholder: savedPassphrase ? "已保存，留空保持不变" : "如私钥没有口令可留空",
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
            formLabel("SSH 密码"),
            ui.field({
              key: "form-sshpassword",
              editor: ed.sshPassword,
              placeholder: savedPassword ? "已保存，留空保持不变" : "SSH 登录密码",
              secure: true,
              w: "full",
              dir: "ltr",
            }),
          ])
        );
      }
    } else {
      body.push(
        ui.row({ key: "form-db-address", w: "full", gap: 8, align: "end" }, [
          ui.col({ key: "form-dbhost-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel("主机"),
            ui.field({
              key: "form-dbhost",
              editor: ed.dbHost,
              placeholder: "db.internal 或 127.0.0.1",
              w: "full",
              mono: true,
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-dbport-col", w: 90, gap: 4 }, [
            formLabel("端口"),
            ui.field({
              key: "form-dbport",
              editor: ed.dbPort,
              placeholder: form.kind === "postgres" ? "5432" : "3306",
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
            formLabel("数据库名"),
            ui.field({
              key: "form-dbname",
              editor: ed.dbName,
              placeholder: "app",
              w: "full",
              dir: "ltr",
            }),
          ]),
          ui.col({ key: "form-dbuser-col", grow: 1, minW: 0, gap: 4 }, [
            formLabel("用户名"),
            ui.field({
              key: "form-dbuser",
              editor: ed.dbUser,
              placeholder: "app",
              w: "full",
              dir: "ltr",
            }),
          ]),
        ])
      );
      const savedDbPassword = editing && editing.kind !== "ssh";
      body.push(
        ui.col({ key: "form-dbpassword-col", w: "full", gap: 4 }, [
          formLabel("数据库密码"),
          ui.field({
            key: "form-dbpassword",
            editor: ed.dbPassword,
            placeholder: savedDbPassword ? "已保存，留空保持不变" : "数据库用户密码",
            secure: true,
            w: "full",
            dir: "ltr",
          }),
        ])
      );
      const tunnelOptions = [{ value: "", label: "不使用（直连）" }];
      for (const c of snap.connections || []) {
        if (c.kind === "ssh") {
          tunnelOptions.push({ value: c.id, label: (c.name || c.id) + " · " + (c.target || "") });
        }
      }
      if (form.sshTunnel && !tunnelOptions.some((o) => o.value === form.sshTunnel)) {
        tunnelOptions.push({ value: form.sshTunnel, label: "（当前选择的 SSH 连接已删除）" });
      }
      body.push(
        ui.col({ key: "form-tunnel-col", w: "full", gap: 4 }, [
          formLabel("SSH 隧道"),
          ui.select({
            key: "form-tunnel",
            value: form.sshTunnel || "",
            options: tunnelOptions,
            onChange: view.Handler((ev) => {
              form.sshTunnel = ev && ev.value ? ev.value : "";
              form.error = "";
              rev.Fire();
            }),
          }),
          ui.text("通过 SSH 连接转发到数据库主机；使用时若该 SSH 连接未连接会自动连接。", {
            size: 11,
            color: "text-weaker",
            wrap: true,
          }),
        ])
      );

      body.push(
        ui.col({ key: "form-driver-col", w: "full", gap: 4 }, [
          formLabel("执行引擎"),
          ui.select({
            key: "form-driver",
            value: form.driver === "builtin" || form.driver === "cli" ? form.driver : "auto",
            options: [
              { value: "auto", label: "自动（优先内置驱动）" },
              { value: "builtin", label: "内置驱动" },
              { value: "cli", label: "系统客户端" },
            ],
            onChange: view.Handler((ev) => {
              if (!ev || !ev.value) return;
              form.driver = ev.value === "builtin" || ev.value === "cli" ? ev.value : "auto";
              form.error = "";
              rev.Fire();
            }),
          }),
          ui.text(
            "自动：本地 OpenCode server 支持 Bun.SQL 时优先内置驱动，否则使用系统客户端；写入开始后不会自动换引擎重试。",
            { size: 11, color: "text-weaker", wrap: true }
          ),
        ])
      );

      const clientTool = form.kind === "postgres" ? "postgres" : "mysql";
      const toolName = clientTool === "postgres" ? "PostgreSQL" : "MySQL";
      const programName = clientTool === "postgres" ? "psql" : "mysql.exe";
      const driversSnap = snap.drivers && typeof snap.drivers === "object" ? snap.drivers : {};
      const clientsSnap = snap.clients && typeof snap.clients === "object" ? snap.clients : {};
      const client =
        clientsSnap[clientTool] && typeof clientsSnap[clientTool] === "object"
          ? clientsSnap[clientTool]
          : {};
      const builtinAvailable = driversSnap.builtin === true && driversSnap[clientTool] === true;
      const builtinText =
        driversSnap.checked === true
          ? builtinAvailable
            ? "内置驱动：可用（Bun.SQL）"
            : "内置驱动：不可用（自动时回退系统客户端）"
          : "内置驱动：检测中…";
      const phaseText = {
        downloading: "正在下载 " + toolName + " 客户端…",
        verifying: "正在校验安装包…",
        extracting: "正在解压客户端…",
        installing: "正在安装客户端…",
      };
      let clientText;
      if (client.installing === true) {
        clientText = phaseText[client.phase] || "正在安装 " + toolName + " 客户端…";
      } else if (client.available === true && client.source === "managed") {
        clientText = "系统客户端：已安装（插件托管） " + toolName + (client.version ? " " + client.version : "");
      } else if (client.available === true && client.source === "system") {
        clientText =
          "系统客户端：已检测到 " + programName + (client.version ? " " + client.version : "");
      } else {
        clientText = "系统客户端：未检测到 " + programName;
      }
      const clientStatusKids = [
        ui.text(builtinText, {
          key: "form-builtin-status",
          size: 11,
          color: builtinAvailable ? "status-success" : "text-weak",
          wrap: true,
        }),
        ui.text(clientText, {
          key: "form-system-client-status",
          size: 11,
          color: client.available ? "status-success" : "text-weak",
          wrap: true,
        }),
      ];
      if (
        clientTool === "mysql" &&
        client.installable === true &&
        client.available !== true &&
        client.installing !== true
      ) {
        clientStatusKids.push(
          ui.button({
            key: "form-install-client",
            text: "安装 MySQL 客户端",
            icon: "download",
            size: "small",
            variant: "secondary",
            onPress: view.Handler(() => {
              send("installClient", { tool: "mysql" });
            }),
          }),
          ui.text(
            "来源：Chocolatey mysql-cli 8.0.26（Oracle MySQL Community，GPLv2），约 3.3MB，仅写入插件数据目录。",
            { key: "form-client-source", size: 11, color: "text-weaker", wrap: true }
          )
        );
      }
      if (client.error) {
        clientStatusKids.push(
          ui.text("客户端安装失败：" + client.error, {
            key: "form-client-error",
            size: 11,
            color: "status-danger",
            wrap: true,
            role: "status",
          })
        );
      }
      body.push(ui.col({ key: "form-client-status", w: "full", gap: 4 }, clientStatusKids));
    }

    if (form.error) {
      body.push(
        ui.text("错误：" + form.error, {
          key: "form-error",
          size: 11,
          color: "status-danger",
          wrap: true,
          role: "status",
        })
      );
    }

    return body;
  }

  function buildConnectionFormView(view, snap) {
    const editing = form.editingId
      ? snap.connections.find((c) => c.id === form.editingId) || null
      : null;
    const isEdit = !!form.editingId;
    return ui.col({ key: "remote-ops-connection-form", w: "full", gap: 0 }, [
      buildDialogHeader(
        view,
        "form",
        isEdit ? "编辑连接" : "新建连接",
        isEdit ? "敏感字段留空表示保持原值。" : "凭据只保存在系统钥匙串，AI 拿不到明文。"
      ),
      ui.col(
        { key: "form-body", w: "full", px: 16, pt: 12, pb: 8, gap: 12, maxH: 460, scrollY: true },
        buildFormFields(view, snap, editing)
      ),
      ui.row({ key: "form-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" }, [
        ui.button({
          key: "form-back",
          text: "返回列表",
          icon: "arrow-left",
          variant: "ghost",
          size: "small",
          onPress: view.Handler(() => {
            backToList();
          }),
        }),
        ui.spacer(),
        ui.button({
          key: "dialog-save",
          text: "保存",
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
      ui.text(c.name || "(未命名)", {
        key: c.id + "-name",
        size: 13,
        weight: "medium",
        color: "text-strong",
        grow: 1,
        minW: 0,
        truncate: true,
      }),
      ui.badge({ key: c.id + "-kind", text: KIND_LABEL[c.kind] || c.kind, variant: "neutral" }),
    ];
    if (c.readOnly) {
      top.push(ui.badge({ key: c.id + "-readonly", text: "只读", variant: "warning", icon: "lock" }));
    }
    top.push(
      ui.iconButton({
        key: c.id + "-edit",
        icon: "pencil-line",
        label: "编辑连接",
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
        label: "删除连接",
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
      statusLine.push(ui.text("连接中…", { key: c.id + "-status", size: 11, color: "status-warning" }));
    } else if (status === "error") {
      statusLine.push(
        ui.text(
          "连接失败" + (c.error ? "：" + c.error : "") + "（下次 AI 操作时会自动重试）",
          { key: c.id + "-status", size: 11, color: "status-danger", wrap: true, grow: 1, minW: 0 }
        )
      );
    } else if (status === "connected") {
      statusLine.push(
        ui.text("已连接，可供 AI 操作", { key: c.id + "-status", size: 11, color: "status-success" })
      );
    } else {
      statusLine.push(
        ui.text("未连接（AI 操作时自动连接）", { key: c.id + "-status", size: 11, color: "text-weaker" })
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

  function buildManagerList(view, snap) {
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const body = [];
    if (!snap.secretsAvailable) body.push(buildSecretsBanner(view, "manager-secrets-warning"));
    if (snap.notice) body.push(buildNoticeBanner(view, snap.notice, "manager-notice"));

    if (!conns.length) {
      body.push(
        ui.col({ key: "conn-empty", w: "full", center: true, gap: 8, py: 24, px: 12 }, [
          ui.icon("server", { size: 22, color: "icon-weaker" }),
          ui.text("还没有连接", { size: 13, weight: "semibold", color: "text-strong" }),
          ui.text("添加 SSH 或 MySQL / PostgreSQL 连接。AI 调用工具时会自动连接，写操作仍会弹窗确认。", {
            size: 11,
            color: "text-weak",
            textAlign: "center",
            wrap: true,
            maxW: 340,
          }),
          ui.button({
            key: "conn-empty-new",
            text: "新建连接",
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

    const rows = ui.each(
      conns,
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
          c.kind,
        ].join("|"),
      (c, index) => buildConnectionRow(view, c, index < conns.length - 1)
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
    return ui.col({ key: "remote-ops-connections-dialog", w: "full", gap: 0 }, [
      buildDialogHeader(
        view,
        "manager",
        "连接管理",
        "AI 调用工具时自动连接；写操作每次都要人工确认。"
      ),
      ui.col(
        { key: "manager-body", w: "full", px: 16, pt: 12, pb: 8, gap: 10, maxH: 440, scrollY: true },
        buildManagerList(view, snap)
      ),
      ui.row({ key: "manager-actions", w: "full", px: 16, py: 12, gap: 8, align: "center" }, [
        ui.text(conns.length + " 个连接 · 凭据只保存在系统钥匙串", {
          key: "manager-count",
          size: 11,
          color: "text-weaker",
          grow: 1,
          minW: 0,
          truncate: true,
        }),
        ui.button({
          key: "manager-new",
          text: "新建连接",
          icon: "plus",
          variant: "primary",
          size: "small",
          onPress: view.Handler(() => {
            openConnectionForm(null);
          }),
        }),
      ]),
    ]);
  }

  function buildSettingsDialog(view) {
    const snap = apiNow() || { settings: {}, auditCount: 0 };
    const saveSummary = !!(snap.settings && snap.settings.saveOutputSummary === true);
    const auditCount = Number(snap.auditCount) || 0;
    return ui.col({ key: "remote-ops-settings-dialog", w: "full", gap: 0 }, [
      buildDialogHeader(view, "settings", "设置", "审计记录与显示", () => {
        Dialog.Close();
      }),
      ui.col({ key: "settings-body", w: "full", px: 16, pt: 12, pb: 16, gap: 12 }, [
        ui.row({ key: "settings-summary-row", w: "full", gap: 12, align: "center" }, [
          ui.col({ key: "settings-summary-text", grow: 1, minW: 0, gap: 2 }, [
            ui.text("审计保存脱敏输出摘要", { size: 12, weight: "medium", color: "text-base" }),
            ui.text("在审计记录里保存最多 2000 字符的脱敏输出，便于事后排查。", {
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
            ui.text("清空审计记录", { size: 12, weight: "medium", color: "text-base" }),
            ui.text(
              "删除 Store 中保存的全部审计条目（当前操作流不受影响）。已保存 " + auditCount + " 条。",
              { size: 11, color: "text-weaker", wrap: true }
            ),
          ]),
          ui.button({
            key: "remote-ops-clear-audit",
            text: "清空",
            variant: "danger",
            size: "small",
            disabled: !(auditCount > 0),
            onPress: view.Handler(() => {
              confirmClearAudit();
            }),
          }),
        ]),
        ui.text("连接凭据只保存在系统钥匙串；操作流只保存在内存中，重启应用后清空。", {
          key: "settings-note",
          size: 11,
          color: "text-weaker",
          wrap: true,
        }),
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
        const kindLabel = KIND_LABEL[next.kind] || next.kind || "远程";
        let allow = false;
        try {
          allow = await Dialog.ConfirmAsync({
            title: "确认远程写操作",
            body:
              "连接「" +
              (next.connectionName || next.connectionId) +
              "」（" +
              kindLabel +
              "）请求执行写操作：\n\n" +
              (next.summary || "") +
              "\n\n确认后才会执行；拒绝则不会运行。",
            confirmLabel: "执行",
            cancelLabel: "拒绝",
            destructive: true,
          });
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
          title: "删除连接「" + (conn.name || conn.id) + "」？",
          body: "将同时删除系统凭据库中保存的密码/私钥，且无法恢复。",
          confirmLabel: "删除",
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
          title: "清空审计记录？",
          body: "将删除 Store 中保存的全部审计条目（不影响当前操作流）。",
          confirmLabel: "清空",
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
      return ui.text("尚未配置连接", {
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
      ["connected", "已连接", "status-success", "text-weak"],
      ["connecting", "连接中", "status-warning", "text-weak"],
      ["error", "失败", "status-danger", "status-danger"],
      ["disconnected", "未连接", "text-weaker", "text-weaker"],
    ];
    const items = [];
    for (const entry of order) {
      const count = counts[entry[0]];
      if (!count) continue;
      items.push(
        ui.row({ key: "summary-" + entry[0], gap: 4, align: "center", minW: 0 }, [
          statusDot(entry[2], 6, "summary-" + entry[0] + "-dot"),
          ui.text(count + " " + entry[1], {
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
            ui.text("远程操作", { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
          ]),
          buildConnectionSummary(conns),
        ]),
        ui.button({
          key: "remote-ops-open-connections",
          text: "连接管理",
          icon: "sliders",
          variant: "outline",
          size: "small",
          disabled: !snap,
          help: "新建、编辑或删除 SSH / 数据库连接",
          onPress: view.Handler(() => {
            openManager("list");
          }),
        }),
      ]
    );
  }

  function buildToolbar(view, snap, allOps) {
    const connOptions = [{ value: "", label: "全部连接" }];
    for (const c of snap.connections || []) {
      const base = c.name || c.id;
      const kind = KIND_LABEL[c.kind] || c.kind || "";
      connOptions.push({ value: c.id, label: kind ? base + " · " + kind : base });
    }
    if (filterConnection && !connOptions.some((o) => o.value === filterConnection)) {
      connOptions.push({ value: filterConnection, label: "已删除的连接" });
    }
    return ui.row({ key: "ops-toolbar", w: "full", px: 12, py: 8, gap: 8, align: "center", wrap: true }, [
      ui.select({
        key: "ops-filter-conn",
        value: filterConnection,
        options: connOptions,
        placeholder: "全部连接",
        grow: 1,
        minW: 150,
        onChange: view.Handler((ev) => {
          filterConnection = ev && ev.value ? ev.value : "";
          rev.Fire();
        }),
      }),
      ui.checkbox({
        key: "ops-only-write",
        text: "只看写",
        checked: onlyWrite,
        onChange: view.Handler((ev) => {
          onlyWrite = !!(ev && ev.checked);
          rev.Fire();
        }),
      }),
      ui.button({
        key: "ops-clear",
        text: "清空",
        icon: "trash",
        variant: "ghost",
        size: "small",
        disabled: allOps.length === 0,
        help: "清空当前显示的操作（不删除审计记录）",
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

  function buildOperationRow(view, op) {
    const expanded = expandedOpId === op.id;
    const head = [
      op.status === "running"
        ? ui.loader({ key: op.id + "-loader", size: 10 })
        : statusDot(opStatusColor(op.status), 7, op.id + "-dot"),
      ui.text(op.summary || "(无摘要)", {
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
      ui.text(OP_STATUS_LABEL[op.status] || op.status || "", {
        key: op.id + "-status",
        size: 11,
        weight: "medium",
        color: opStatusColor(op.status),
      }),
      ui.badge({ key: op.id + "-kind", text: KIND_LABEL[op.kind] || op.kind || "?", variant: "subtle" }),
    ];
    if (op.write) meta.push(ui.badge({ key: op.id + "-write", text: "写", variant: "warning" }));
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
      [
        ui.row({ key: op.id + "-head", w: "full", gap: 6, align: "center", minW: 0 }, head),
        ui.row({ key: op.id + "-meta", w: "full", gap: 6, align: "center", wrap: true }, meta),
      ]
    );

    const parts = [headCol];
    if (expanded) {
      parts.push(
        ui.col({ key: op.id + "-detail", w: "full", gap: 6, px: 10, pb: 10 }, kids([
          op.status === "waiting_confirm"
            ? ui.text("等待确认：请在弹出的确认框里选择「执行」或「拒绝」。", {
                key: op.id + "-confirm-hint",
                size: 11,
                color: "status-warning",
                wrap: true,
              })
            : null,
          op.error
            ? ui.text("错误：" + op.error, {
                key: op.id + "-error",
                size: 11,
                color: "status-danger",
                wrap: true,
                selectable: true,
              })
            : null,
          ui.text("输出", { key: op.id + "-output-label", size: 10, color: "text-weaker" }),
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
              ui.text(op.output ? op.output : "(无输出)", {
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
    return ui.col(rootProps, parts);
  }

  function buildOperationsEmpty(view, snap, allOps) {
    const filtered = !!filterConnection || onlyWrite;
    if (allOps.length && filtered) {
      return ui.col({ key: "ops-empty-filtered", w: "full", grow: 1, center: true, gap: 8, pad: 24 }, [
        ui.icon("magnifying-glass", { size: 20, color: "icon-weaker" }),
        ui.text("当前筛选条件下没有操作", { size: 12, color: "text-weak", textAlign: "center", wrap: true }),
        ui.button({
          key: "ops-reset-filters",
          text: "清除筛选",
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
      ui.text("暂无远程操作", { size: 13, weight: "semibold", color: "text-strong" }),
      ui.text(
        noConnections
          ? "先添加一个 SSH 或数据库连接，AI 就可以通过工具执行命令与查询。"
          : "AI 调用 ssh_exec / db_query / db_schema 时会实时显示在这里。",
        { size: 11, color: "text-weaker", textAlign: "center", wrap: true, maxW: 320 }
      ),
      noConnections
        ? ui.button({
            key: "ops-empty-open-connections",
            text: "添加连接",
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
          ? ui.text(runningCount + " 进行中", { key: "footer-running", size: 11, color: "status-info" })
          : null,
        ui.text(
          "操作 " + visibleCount + " 条 · 审计 " + (Number(snap.auditCount) || 0) + " 条",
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
          text: "设置",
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
          ui.text("正在等待远程操作引擎…", { size: 12, color: "text-weak" }),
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
    title: "远程操作",
    description: "SSH / 数据库远程操作与审计",
    icon: "server",
    order: 32,
    width: 540,
    render: (view, props) => {
      const directory = props && props.directory ? String(props.directory) : "";
      if (directory) reportDirectory(directory);
      const version = [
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
    title: "连接管理",
    size: "tall",
    render: (view) => {
      // Every editor's Version() must be in this memo: the form view draws
      // ui.field editors, and a memo that misses one makes its field
      // unfocusable by mouse in Desktop.
      const editorVersion = editorList.map((editor) => editor.Version()).join(",");
      const version = [
        live.State(),
        live.Generation(),
        rev.Version(),
        editorVersion,
        manager.mode,
        form.editingId,
        form.kind,
        form.auth,
        form.readOnly ? "1" : "0",
        form.driver,
        form.sshTunnel,
        form.error,
      ].join("|");
      return view.Memo("remote-ops-connections-dialog", version, () => buildManagerDialog(view));
    },
    onDismiss: () => {
      resetManager();
      rev.Fire();
    },
  });

  ctx.AddDialog({
    id: SETTINGS_DIALOG_ID,
    title: "设置",
    size: "normal",
    render: (view) => {
      const version = [live.State(), live.Generation(), rev.Version()].join("|");
      return view.Memo("remote-ops-settings-dialog", version, () => buildSettingsDialog(view));
    },
    onDismiss: () => {
      rev.Fire();
    },
  });

  ctx.AddCommand({
    id: "open",
    title: "Remote Ops: 切换面板",
    description: "SSH / 数据库远程操作与审计",
    keywords: "remote ssh mysql postgres database panel",
    slash: { name: "remote-ops" },
    requiresSession: true,
    run: () => {
      Layout.TogglePanel(PANEL_ID);
    },
  });

  ctx.AddCommand({
    id: "connections",
    title: "Remote Ops: 管理连接",
    description: "新建、编辑或删除 SSH / 数据库连接",
    keywords: "remote ssh mysql postgres database connection manage",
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
  });
});
