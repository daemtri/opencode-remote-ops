// Window half of the remote-ops plugin: connection cards, connection form
// dialog, operation stream and write-operation confirmation prompts.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const commands = require("./lib/commands.js");

const PANEL_ID = "remote-ops";
const DIALOG_ID = "remote-ops-connection";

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

  const form = {
    editingId: "",
    kind: "ssh",
    auth: "key",
    readOnly: false,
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

  function opStatusBadge(status) {
    if (status === "ok") return "success";
    if (status === "error" || status === "denied") return "danger";
    if (status === "timeout" || status === "waiting_confirm") return "warning";
    if (status === "running") return "accent";
    return "subtle";
  }

  // ------------------------------------------------------- connection dialog

  function resetFormFor(conn) {
    form.editingId = conn ? conn.id : "";
    form.kind = conn ? conn.kind : "ssh";
    form.auth = conn && conn.kind === "ssh" ? (conn.auth === "password" ? "password" : "key") : "key";
    form.readOnly = conn ? conn.readOnly === true : false;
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

  function openConnectionForm(conn) {
    if (!apiNow()) {
      try {
        Toast.Error("远程操作", "插件引擎尚未就绪，请稍后重试");
      } catch (e) {
        // ignore
      }
      return;
    }
    resetFormFor(conn);
    rev.Fire();
    Dialog.Open(DIALOG_ID);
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
    };
    if (form.editingId) payload.id = form.editingId;

    const validation = commands.validateConnectionInput(payload, editing);
    if (!validation.ok) {
      form.error = validation.errors.join("；");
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
    Dialog.Close();
    form.editingId = "";
    rev.Fire();
  }

  function formLabel(text) {
    return ui.text(text, { size: 12, weight: "medium", color: "text-weak" });
  }

  function buildConnectionDialog(view) {
    const snap = apiNow() || { connections: [], secretsAvailable: true };
    const editing = form.editingId
      ? snap.connections.find((c) => c.id === form.editingId) || null
      : null;
    const isEdit = !!form.editingId;
    const title = isEdit ? "编辑连接" : "新建连接";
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
        ui.col({ key: "form-readonly-text", gap: 1, grow: 1 }, [
          ui.text("只读连接", { size: 12, weight: "medium", color: "text-base" }),
          ui.text("只读连接会直接拒绝所有写操作（不弹确认）", {
            size: 11,
            color: "text-weaker",
          }),
        ]),
      ])
    );

    if (!snap.secretsAvailable) {
      body.push(
        ui.row(
          {
            key: "form-secrets-warning",
            w: "full",
            gap: 6,
            pad: 8,
            radius: 6,
            fill: "status-warning-bg",
            border: "border-weak",
            align: "center",
          },
          [
            ui.icon("warning", { size: 14, color: "status-warning" }),
            ui.text("系统凭据库当前不可用，保存连接前请先修复系统凭据库。", {
              size: 11,
              color: "status-warning",
              wrap: true,
              grow: 1,
            }),
          ]
        )
      );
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
        const savedKey = editing && editing.kind === "ssh" && editing.auth === "key" && editing.sshKeyChunks > 0;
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
          ui.text("通过 SSH 连接转发到数据库主机；需要该 SSH 连接先处于已连接状态。", {
            size: 11,
            color: "text-weaker",
            wrap: true,
          }),
        ])
      );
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

    return ui.col({ key: "remote-ops-connection-dialog", w: "full" }, [
      ui.row({ key: "dialog-title-row", w: "full", pad: 16, align: "center" }, [
        ui.text(title, { size: 13, weight: "medium", color: "text-chrome" }),
      ]),
      ui.box({ w: "full", h: 1, opacity: 0.5, fill: "border-strong" }),
      ui.col({ key: "dialog-body", w: "full", px: 16, pt: 16, pb: 8, gap: 12, maxH: 480, scrollY: true }, body),
      ui.row({ key: "dialog-actions", w: "full", pad: 16, gap: 8 }, [
        ui.spacer(),
        ui.button({
          key: "dialog-cancel",
          text: "取消",
          variant: "neutral",
          onPress: view.Handler(() => {
            Dialog.Close();
            form.editingId = "";
            form.error = "";
            rev.Fire();
          }),
        }),
        ui.button({
          key: "dialog-save",
          text: "保存",
          variant: "primary",
          onPress: view.Handler(() => {
            submitConnectionForm();
          }),
        }),
      ]),
    ]);
  }

  // ------------------------------------------------------------ confirm pump

  async function pumpConfirms() {
    if (confirming) return;
    confirming = true;
    try {
      while (true) {
        const snap = apiNow();
        if (!snap) break;
        const pending = Array.isArray(snap.pendingConfirms) ? snap.pendingConfirms : [];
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

  // ------------------------------------------------------------------ panel

  function buildConnectionCard(view, c) {
    const status = c.status || "disconnected";
    const kindLabel = KIND_LABEL[c.kind] || c.kind;
    const busy = status === "connecting";
    const top = [
      ui.box({ w: 8, h: 8, radius: 999, fill: connectionStatusColor(status) }),
      ui.text(c.name || "(未命名)", {
        size: 13,
        weight: "semibold",
        color: "text-strong",
        grow: 1,
        truncate: true,
      }),
      ui.badge({ text: kindLabel, variant: "neutral" }),
    ];
    if (c.readOnly) {
      top.push(ui.badge({ text: "只读", variant: "warning", icon: "lock" }));
    }
    const children = [
      ui.row({ key: c.id + "-top", w: "full", gap: 6, align: "center" }, top),
      ui.text(c.target || "", {
        key: c.id + "-target",
        size: 11,
        color: "text-weak",
        mono: true,
        truncate: true,
        dir: "ltr",
      }),
    ];
    if (status === "connecting") {
      children.push(
        ui.row({ key: c.id + "-status", w: "full", gap: 6, align: "center" }, [
          ui.loader({ size: 12 }),
          ui.text("连接中…", { size: 11, color: "status-warning" }),
        ])
      );
    } else if (status === "error" && c.error) {
      children.push(
        ui.text("连接失败：" + c.error, {
          key: c.id + "-error",
          size: 11,
          color: "status-danger",
          wrap: true,
        })
      );
    } else if (status === "connected") {
      children.push(
        ui.text("已连接，可供 AI 操作", {
          key: c.id + "-connected",
          size: 11,
          color: "status-success",
        })
      );
    }
    children.push(
      ui.row({ key: c.id + "-actions", w: "full", gap: 6, align: "center", wrap: true }, [
        ui.button({
          key: c.id + "-connect",
          text: status === "connected" ? "断开" : status === "error" ? "重试连接" : "连接",
          icon: status === "connected" ? "close" : "link",
          variant: status === "connected" ? "outline" : "primary",
          size: "small",
          loading: busy,
          disabled: busy,
          onPress: view.Handler(() => {
            if (busy) return;
            send(status === "connected" ? "disconnect" : "connect", { id: c.id });
          }),
        }),
        ui.button({
          key: c.id + "-edit",
          text: "编辑",
          icon: "pencil-line",
          variant: "ghost",
          size: "small",
          disabled: busy,
          onPress: view.Handler(() => {
            openConnectionForm(c);
          }),
        }),
        ui.button({
          key: c.id + "-delete",
          text: "删除",
          icon: "trash",
          variant: "danger",
          size: "small",
          disabled: busy,
          onPress: view.Handler(() => {
            confirmDeleteConnection(c);
          }),
        }),
      ])
    );
    return ui.col(
      {
        w: "full",
        gap: 6,
        pad: 10,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
      },
      children
    );
  }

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
      if (ok) send("deleteConnection", { id: conn.id });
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

  function buildConnectionsSection(view, snap) {
    const conns = Array.isArray(snap.connections) ? snap.connections : [];
    const children = [
      ui.row({ key: "conn-head", w: "full", gap: 6, align: "center" }, [
        ui.text("连接", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.text("(" + conns.length + ")", { size: 11, color: "text-weaker" }),
        ui.spacer(),
        ui.text("AI 只能操作已连接的连接", { size: 11, color: "text-weaker" }),
      ]),
    ];
    if (!conns.length) {
      children.push(
        ui.col(
          {
            key: "conn-empty",
            w: "full",
            gap: 8,
            pad: 14,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            center: true,
          },
          [
            ui.icon("server", { size: 22, color: "icon-weaker" }),
            ui.text("还没有连接", { size: 12, weight: "semibold", color: "text-strong" }),
            ui.text("添加 SSH 或 MySQL / PostgreSQL 连接。连接后 AI 才能通过工具操作远端。", {
              size: 11,
              color: "text-weak",
              textAlign: "center",
              wrap: true,
            }),
            ui.button({
              key: "conn-empty-new",
              text: "新建连接",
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
    } else {
      const cards = ui.each(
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
          ].join("|"),
        (c) => buildConnectionCard(view, c)
      );
      for (const card of cards) children.push(card);
    }
    return ui.col({ key: "connections-section", w: "full", gap: 8 }, children);
  }

  function buildOperationRow(view, op) {
    const expanded = expandedOpId === op.id;
    const top = [
      ui.box({ w: 8, h: 8, radius: 999, fill: opStatusColor(op.status) }),
      ui.text(formatTime(op.ts), {
        size: 10,
        color: "text-weaker",
        mono: true,
        tabular: true,
      }),
      ui.text(op.connectionName || op.connectionId || "-", {
        size: 11,
        color: "text-weak",
        maxW: 120,
        truncate: true,
      }),
      ui.badge({
        text: KIND_LABEL[op.kind] || op.kind || "?",
        variant: "subtle",
      }),
    ];
    if (op.write) {
      top.push(ui.badge({ text: "写", variant: "warning" }));
    }
    top.push(
      ui.text(op.summary || "", {
        size: 11,
        color: "text-base",
        mono: true,
        grow: 1,
        truncate: true,
      })
    );
    const meta = [
      ui.badge({
        text: OP_STATUS_LABEL[op.status] || op.status || "",
        variant: opStatusBadge(op.status),
      }),
    ];
    if (op.exitCode !== undefined && op.exitCode !== null) {
      meta.push(ui.text("exit " + op.exitCode, { size: 10, color: "text-weaker", mono: true }));
    }
    meta.push(ui.text(formatDuration(op.durationMs), { size: 10, color: "text-weaker", mono: true }));
    meta.push(ui.spacer());
    meta.push(ui.text(expanded ? "收起输出" : "查看输出", { size: 10, color: "text-weaker" }));
    const rows = [
      ui.row({ key: op.id + "-top", w: "full", gap: 6, align: "center" }, top),
      ui.row({ key: op.id + "-meta", w: "full", gap: 6, align: "center" }, meta),
    ];
    if (expanded && op.error) {
      rows.push(
        ui.text("错误：" + op.error, {
          key: op.id + "-error",
          size: 11,
          color: "status-danger",
          wrap: true,
        })
      );
    }
    if (expanded) {
      rows.push(
        ui.col(
          {
            key: op.id + "-output",
            w: "full",
            maxH: 220,
            scrollY: true,
            pad: 8,
            radius: 6,
            fill: "surface-2",
            border: "border-weak",
          },
          [
            ui.text(op.output ? op.output : "(无输出)", {
              size: 11,
              color: "text-weak",
              mono: true,
              wrap: true,
              selectable: true,
            }),
          ]
        )
      );
    }
    return ui.col(
      {
        w: "full",
        gap: 4,
        pad: 8,
        radius: 8,
        fill: "surface-1",
        border: "border-weak",
        onPress: view.Handler(() => {
          expandedOpId = expanded ? "" : op.id;
          rev.Fire();
        }),
      },
      rows
    );
  }

  function buildOperationsSection(view, snap) {
    const allOps = Array.isArray(snap.operations) ? snap.operations : [];
    let ops = allOps;
    if (filterConnection) ops = ops.filter((op) => op.connectionId === filterConnection);
    if (onlyWrite) ops = ops.filter((op) => op.write === true);

    const connOptions = [{ value: "", label: "全部连接" }];
    for (const c of snap.connections || []) {
      connOptions.push({ value: c.id, label: c.name || c.id });
    }
    if (filterConnection && !connOptions.some((o) => o.value === filterConnection)) {
      connOptions.push({ value: filterConnection, label: "已删除的连接" });
    }

    const children = [];
    children.push(
      ui.row({ key: "ops-head", w: "full", gap: 6, align: "center" }, [
        ui.text("操作流", { size: 12, weight: "semibold", color: "text-strong" }),
        ui.text("(" + ops.length + ")", { size: 11, color: "text-weaker" }),
        ui.spacer(),
        ui.button({
          key: "ops-clear",
          text: "清空显示",
          icon: "trash",
          variant: "ghost",
          size: "small",
          disabled: allOps.length === 0,
          onPress: view.Handler(() => {
            send("clearDisplay", {});
            expandedOpId = "";
            rev.Fire();
          }),
        }),
      ])
    );
    children.push(
      ui.row({ key: "ops-filters", w: "full", gap: 8, align: "center", wrap: true }, [
        ui.select({
          key: "ops-filter-conn",
          value: filterConnection,
          options: connOptions,
          placeholder: "全部连接",
          grow: 1,
          minW: 140,
          onChange: view.Handler((ev) => {
            filterConnection = ev && ev.value ? ev.value : "";
            rev.Fire();
          }),
        }),
        ui.row({ key: "ops-filter-write", gap: 4, align: "center" }, [
          ui.switch({
            key: "ops-only-write",
            checked: onlyWrite,
            onChange: view.Handler((ev) => {
              onlyWrite = !!(ev && ev.checked);
              rev.Fire();
            }),
          }),
          ui.text("只看写", { size: 11, color: "text-weak" }),
        ]),
      ])
    );
    if (!ops.length) {
      children.push(
        ui.col(
          {
            key: "ops-empty",
            w: "full",
            pad: 12,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            center: true,
          },
          [
            ui.text(
              allOps.length
                ? "当前筛选条件下没有操作。"
                : "暂无操作记录。AI 调用 ssh_exec / db_query / db_schema 时会显示在这里。",
              { size: 11, color: "text-weaker", textAlign: "center", wrap: true }
            ),
          ]
        )
      );
    } else {
      const rows = ui.each(
        ops,
        "id",
        (op) =>
          [
            live.Generation(),
            op.id,
            op.status,
            op.exitCode,
            op.durationMs,
            op.output ? op.output.length : 0,
            op.error,
            expandedOpId === op.id ? "1" : "0",
          ].join("|"),
        (op) => buildOperationRow(view, op)
      );
      for (const row of rows) children.push(row);
    }
    return ui.col({ key: "operations-section", w: "full", gap: 8 }, children);
  }

  function buildNoticeBanner(view, notice) {
    const danger = notice.level === "error";
    return ui.row(
      {
        key: "notice-" + notice.id,
        w: "full",
        gap: 6,
        pad: 8,
        radius: 6,
        fill: danger ? "status-danger-bg" : "status-info-bg",
        border: "border-weak",
        align: "center",
      },
      [
        ui.icon(danger ? "circle-exclamation" : "info", {
          size: 14,
          color: danger ? "status-danger" : "status-info",
        }),
        ui.text(notice.text, {
          size: 11,
          color: danger ? "status-danger" : "text-base",
          wrap: true,
          grow: 1,
        }),
        ui.iconButton({
          key: "notice-close",
          icon: "close",
          label: "关闭提示",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => {
            send("clearNotice", {});
          }),
        }),
      ]
    );
  }

  function buildPanel(view, props) {
    const snap = apiNow();
    const root = [];

    root.push(
      ui.frame(
        {
          key: "remote-ops-header",
          direction: "row",
          w: "full",
          px: 12,
          py: 8,
          gap: 8,
          align: "center",
          borderSides: [0, 0, 1, 0],
          border: "border-weak",
        },
        [
          ui.icon("server", { size: 16, color: "icon-weak" }),
          ui.col({ key: "remote-ops-title", grow: 1, minW: 0, gap: 1 }, [
            ui.text("远程操作", { size: 13, weight: "semibold", color: "text-strong" }),
            ui.text("SSH / 数据库 · 凭据保存在系统钥匙串", {
              size: 11,
              color: "text-weaker",
              truncate: true,
            }),
          ]),
          ui.button({
            key: "remote-ops-new",
            text: "新建连接",
            icon: "plus",
            variant: "primary",
            size: "small",
            disabled: !snap,
            onPress: view.Handler(() => {
              openConnectionForm(null);
            }),
          }),
        ]
      )
    );

    if (!snap) {
      root.push(
        ui.col(
          { key: "remote-ops-waiting", w: "full", grow: 1, center: true, gap: 8, pad: 24 },
          [
            ui.loader({ size: 16 }),
            ui.text("正在等待远程操作引擎…", { size: 12, color: "text-weak" }),
          ]
        )
      );
      return ui.frame(
        { direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 },
        root
      );
    }

    const body = [];
    if (!snap.secretsAvailable) {
      body.push(
        ui.row(
          {
            key: "secrets-warning",
            w: "full",
            gap: 6,
            pad: 8,
            radius: 6,
            fill: "status-warning-bg",
            border: "border-weak",
            align: "center",
          },
          [
            ui.icon("warning", { size: 14, color: "status-warning" }),
            ui.text("系统凭据库不可用：无法保存或读取密码/私钥。", {
              size: 11,
              color: "status-warning",
              wrap: true,
              grow: 1,
            }),
          ]
        )
      );
    }
    if (snap.notice) {
      body.push(buildNoticeBanner(view, snap.notice));
    }
    body.push(buildConnectionsSection(view, snap));
    body.push(buildOperationsSection(view, snap));

    root.push(
      ui.col(
        {
          key: "remote-ops-body",
          w: "full",
          grow: 1,
          minH: 0,
          gap: 12,
          px: 12,
          py: 10,
          scrollY: true,
        },
        body
      )
    );

    root.push(
      ui.frame(
        {
          key: "remote-ops-footer",
          direction: "row",
          w: "full",
          px: 12,
          py: 8,
          gap: 8,
          align: "center",
          borderSides: [1, 0, 0, 0],
          border: "border-weak",
          fill: "bg-weak",
        },
        [
          ui.switch({
            key: "remote-ops-summary-switch",
            checked: !!(snap.settings && snap.settings.saveOutputSummary === true),
            onChange: view.Handler((ev) => {
              send("updateSettings", { saveOutputSummary: !!(ev && ev.checked) });
            }),
          }),
          ui.text("审计保存脱敏输出摘要", {
            size: 11,
            color: "text-weak",
            grow: 1,
            truncate: true,
          }),
          ui.text("审计 " + (Number(snap.auditCount) || 0) + " 条", {
            size: 10,
            color: "text-weaker",
            mono: true,
          }),
          ui.button({
            key: "remote-ops-clear-audit",
            text: "清空审计",
            variant: "ghost",
            size: "small",
            disabled: !(Number(snap.auditCount) > 0),
            onPress: view.Handler(() => {
              confirmClearAudit();
            }),
          }),
        ]
      )
    );

    return ui.frame(
      { direction: "col", w: "full", h: "full", fill: "bg-base", gap: 0, minH: 0 },
      root
    );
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
    id: DIALOG_ID,
    title: "连接",
    size: "tall",
    render: (view, props) => {
      const editorVersion = editorList.map((editor) => editor.Version()).join(",");
      const version = [
        live.State(),
        live.Generation(),
        rev.Version(),
        editorVersion,
        form.editingId,
        form.kind,
        form.auth,
        form.readOnly ? "1" : "0",
        form.sshTunnel,
        form.error,
      ].join("|");
      return view.Memo("remote-ops-connection-dialog", version, () => buildConnectionDialog(view));
    },
    onDismiss: () => {
      form.editingId = "";
      form.error = "";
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
