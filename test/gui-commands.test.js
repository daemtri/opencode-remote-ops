import test from "node:test";
import assert from "node:assert/strict";
import commands from "../gui/lib/commands.js";

const {
  programFor,
  buildSshExecArgs,
  buildSshTunnelArgs,
  buildScpUploadArgs,
  buildScpDownloadArgs,
  sanitizeConnection,
  connectionTarget,
  normalizeTags,
  normalizeApprovalApprover,
  normalizeApprovalScope,
  normalizeConnectionApprovalScope,
  normalizeApprovalModel,
  normalizeApprovalExtraPrompt,
  approvalScopeKey,
  normalizeRememberedApprovals,
  OPERATION_LIMIT_OPTIONS,
  AUDIT_LIMIT_OPTIONS,
  normalizeOperationLimitPerSession,
  normalizeAuditLimit,
  totalOperationLimit,
  modelDisplayLabel,
  filterApprovalModels,
  stricterApprovalScope,
  effectiveApprovalScope,
  approvalPolicy,
  legacyApprovalSettings,
  legacyConnectionScope,
  validateConnectionInput,
  validateHost,
  validateUser,
  validatePort,
  validateLocalPath,
  validateRemotePath,
  sshConfigPath,
  findDuplicateConnectionName,
  defaultSqlExportFileName,
} = commands;

const sshConn = {
  id: "c-ssh",
  name: "prod",
  kind: "ssh",
  readOnly: false,
  host: "10.0.0.5",
  port: 2222,
  username: "deploy",
  auth: "key",
  sshKeyChunks: 1,
};

const keyOpts = { keyPath: "/tmp/key", knownHostsPath: "/data/known_hosts", hasPassphrase: false };

test("programFor picks platform-specific OpenSSH executable names", () => {
  assert.equal(programFor("ssh", "windows"), "ssh.exe");
  assert.equal(programFor("ssh", "linux"), "ssh");
  assert.equal(programFor("ssh", "darwin"), "ssh");
});

test("buildSshExecArgs builds key auth arguments", () => {
  const args = buildSshExecArgs(sshConn, "ls -la /tmp", keyOpts);
  assert.deepEqual(args, [
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "UserKnownHostsFile=/data/known_hosts",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "IdentitiesOnly=yes",
    "-i",
    "/tmp/key",
    "-o",
    "BatchMode=yes",
    "-p",
    "2222",
    "-l",
    "deploy",
    "10.0.0.5",
    "ls -la /tmp",
  ]);
});

test("buildSshExecArgs omits BatchMode when the key has a passphrase", () => {
  const args = buildSshExecArgs(sshConn, "true", { ...keyOpts, hasPassphrase: true });
  assert.ok(!args.includes("BatchMode=yes"));
  assert.ok(args.includes("-i"));
  assert.equal(args[args.length - 2], "10.0.0.5");
  assert.equal(args[args.length - 1], "true");
});

test("buildSshExecArgs builds password auth arguments without a key", () => {
  const args = buildSshExecArgs({ ...sshConn, auth: "password" }, "uptime", keyOpts);
  assert.ok(args.includes("PubkeyAuthentication=no"));
  assert.ok(args.includes("PreferredAuthentications=password,keyboard-interactive"));
  assert.ok(!args.includes("-i"));
  assert.ok(!args.includes("BatchMode=yes"));
  assert.equal(args[args.length - 2], "10.0.0.5");
  assert.equal(args[args.length - 1], "uptime");
});

test("sshConfigPath normalizes windows paths and quotes spaces", () => {
  assert.equal(sshConfigPath("C:\\Users\\duanq\\data\\known_hosts"), "C:/Users/duanq/data/known_hosts");
  assert.equal(sshConfigPath("C:\\Users\\a b\\known_hosts"), '"C:/Users/a b/known_hosts"');
  assert.equal(sshConfigPath("/home/user/.ssh/known_hosts"), "/home/user/.ssh/known_hosts");
});

test("buildSshExecArgs rejects unsafe host and user values", () => {
  assert.throws(() => buildSshExecArgs({ ...sshConn, host: "-oProxyCommand=x" }, "ls", keyOpts), /主机/);
  assert.throws(() => buildSshExecArgs({ ...sshConn, host: "bad host" }, "ls", keyOpts), /主机/);
  assert.throws(() => buildSshExecArgs({ ...sshConn, username: "-root" }, "ls", keyOpts), /用户名/);
  assert.throws(() => buildSshExecArgs({ ...sshConn, port: 70000 }, "ls", keyOpts), /端口/);
});

test("buildSshTunnelArgs builds a local port forward", () => {
  const args = buildSshTunnelArgs(
    sshConn,
    { localPort: 3307, dbHost: "db.internal", dbPort: 3306 },
    keyOpts
  );
  assert.ok(args.includes("-N"));
  assert.ok(args.includes("127.0.0.1:3307:db.internal:3306"));
  assert.ok(args.includes("ExitOnForwardFailure=yes"));
  assert.ok(args.includes("ServerAliveInterval=15"));
  assert.ok(args.includes("ServerAliveCountMax=3"));
  assert.equal(args[args.length - 1], "10.0.0.5");
  assert.ok(!args.includes("ls"));
});

test("buildSshTunnelArgs validates local and target ports", () => {
  assert.throws(
    () => buildSshTunnelArgs(sshConn, { localPort: 0, dbHost: "db", dbPort: 3306 }, keyOpts),
    /端口/
  );
  assert.throws(
    () => buildSshTunnelArgs(sshConn, { localPort: 3307, dbHost: "db host", dbPort: 3306 }, keyOpts),
    /数据库主机/
  );
  assert.throws(
    () => buildSshTunnelArgs(sshConn, { localPort: 3307, dbHost: "db", dbPort: -1 }, keyOpts),
    /端口/
  );
});

const mysqlConn = {
  id: "c-mysql",
  name: "app-db",
  kind: "mysql",
  readOnly: false,
  dbHost: "db.local",
  dbPort: 3306,
  dbName: "appdb",
  dbUser: "app",
  sshTunnel: "",
};

const pgConn = {
  id: "c-pg",
  name: "pg",
  kind: "postgres",
  readOnly: true,
  dbHost: "pg.local",
  dbPort: 5432,
  dbName: "analytics",
  dbUser: "reader",
  sshTunnel: "c-ssh",
};

test("sanitizeConnection keeps only non-sensitive metadata", () => {
  const dirty = {
    ...sshConn,
    sshKey: "-----BEGIN PRIVATE KEY-----secret",
    sshPassphrase: "passphrase",
    sshPassword: "pw",
    password: "pw",
    secret: "x",
    unknownInternal: "drop me",
    sshKeyChunks: 2,
    tags: [" prod ", "Prod", "web", "web", "", 3],
  };
  const safe = sanitizeConnection(dirty);
  assert.deepEqual(safe, {
    id: "c-ssh",
    name: "prod",
    kind: "ssh",
    tags: ["prod", "web"],
    approvalScope: "inherit",
    readOnly: false,
    host: "10.0.0.5",
    port: 2222,
    username: "deploy",
    auth: "key",
    sshKeyChunks: 2,
    sshTunnel: "",
    dbHost: "",
    dbPort: 0,
    dbName: "",
    dbUser: "",
    s3Endpoint: "",
    s3Region: "",
    s3Bucket: "",
    s3AccessKeyId: "",
    s3VirtualHostedStyle: false,
  });
  assert.ok(!JSON.stringify(safe).includes("secret"));
  assert.ok(!JSON.stringify(safe).includes("passphrase"));

  const dbSafe = sanitizeConnection({ ...pgConn, dbPassword: "secret" });
  assert.equal(dbSafe.dbPassword, undefined);
  assert.equal(dbSafe.sshTunnel, "c-ssh");
});

test("approval approver and scope helpers normalize values and pick the stricter scope", () => {
  assert.equal(normalizeApprovalApprover("auto", "human"), "auto");
  assert.equal(normalizeApprovalApprover("human", "auto"), "human");
  assert.equal(normalizeApprovalApprover("bad", "human"), "human");

  assert.equal(normalizeApprovalScope("all", "writes"), "all");
  assert.equal(normalizeApprovalScope("writes", "all"), "writes");
  assert.equal(normalizeApprovalScope("bad", "writes"), "writes");
  assert.equal(normalizeApprovalScope("inherit", "writes"), "writes");

  assert.equal(normalizeConnectionApprovalScope("inherit", "writes"), "inherit");
  assert.equal(normalizeConnectionApprovalScope("writes", "inherit"), "writes");
  assert.equal(normalizeConnectionApprovalScope("all", "inherit"), "all");
  assert.equal(normalizeConnectionApprovalScope("bad", "inherit"), "inherit");

  assert.deepEqual(normalizeApprovalModel({ providerId: " openai ", modelId: " gpt-4o " }), {
    providerId: "openai",
    modelId: "gpt-4o",
  });
  assert.equal(normalizeApprovalModel({ providerId: "", modelId: "x" }), null);
  assert.equal(normalizeApprovalModel(null), null);
  assert.equal(normalizeApprovalExtraPrompt("  keep writes manual  "), "keep writes manual");
  assert.equal(normalizeApprovalExtraPrompt("x".repeat(5000)).length, 4000);
  assert.equal(normalizeApprovalExtraPrompt(null), "");

  // All operations is stricter than writes only; inherit follows the global scope.
  assert.equal(stricterApprovalScope("writes", "all"), "all");
  assert.equal(stricterApprovalScope("all", "writes"), "all");
  assert.equal(stricterApprovalScope("writes", "writes"), "writes");
  assert.equal(effectiveApprovalScope("writes", "all"), "all");
  assert.equal(effectiveApprovalScope("all", "writes"), "all");
  assert.equal(effectiveApprovalScope("writes", "writes"), "writes");
  assert.equal(effectiveApprovalScope("writes", "inherit"), "writes");
  assert.equal(effectiveApprovalScope("all", "inherit"), "all");
});

test("retention limit helpers normalize presets and scale the global operation cap", () => {
  assert.deepEqual(OPERATION_LIMIT_OPTIONS, [100, 200, 500, 1000]);
  assert.deepEqual(AUDIT_LIMIT_OPTIONS, [200, 500, 1000, 2000]);

  assert.equal(normalizeOperationLimitPerSession(200, 100), 200);
  assert.equal(normalizeOperationLimitPerSession("500", 200), 500);
  assert.equal(normalizeOperationLimitPerSession(300, 200), 200);
  assert.equal(normalizeOperationLimitPerSession("bad", 500), 500);
  assert.equal(normalizeOperationLimitPerSession(undefined, "bad"), 200);
  assert.equal(normalizeOperationLimitPerSession(null), 200);

  assert.equal(normalizeAuditLimit(1000, 500), 1000);
  assert.equal(normalizeAuditLimit("2000", 500), 2000);
  assert.equal(normalizeAuditLimit(350, 500), 500);
  assert.equal(normalizeAuditLimit("bad", 1000), 1000);
  assert.equal(normalizeAuditLimit(undefined, "bad"), 500);

  // One session's history is never squeezed out by the global cap.
  assert.equal(totalOperationLimit(100), 1000);
  assert.equal(totalOperationLimit(200), 1000);
  assert.equal(totalOperationLimit(500), 2500);
  assert.equal(totalOperationLimit(1000), 5000);
  assert.equal(totalOperationLimit("bad"), 1000);
});

test("legacy approval settings migrate while connections only carry approval scope", () => {
  assert.deepEqual(legacyApprovalSettings("auto", "all"), {
    approvalApprover: "auto",
    approvalScope: "all",
  });
  assert.deepEqual(legacyApprovalSettings("auto", "required"), {
    approvalApprover: "auto",
    approvalScope: "writes",
  });
  assert.deepEqual(legacyApprovalSettings("writes", "all"), {
    approvalApprover: "human",
    approvalScope: "writes",
  });
  assert.deepEqual(legacyApprovalSettings("all", ""), {
    approvalApprover: "human",
    approvalScope: "all",
  });
  assert.equal(legacyConnectionScope("auto"), "inherit");
  assert.equal(legacyConnectionScope("writes"), "writes");
  assert.equal(legacyConnectionScope("all"), "all");

  // Connections only store approval scope; old approver fields are dropped.
  assert.equal(sanitizeConnection({ ...sshConn, approvalMode: "all" }).approvalScope, "all");
  assert.equal(sanitizeConnection({ ...sshConn, approvalMode: "auto" }).approvalScope, "inherit");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      sanitizeConnection({ ...sshConn, approvalApprover: "human" }),
      "approvalApprover"
    ),
    false
  );
  assert.equal(
    sanitizeConnection({ ...sshConn, approvalMode: "all", approvalScope: "inherit" }).approvalScope,
    "inherit"
  );
});

test("modelDisplayLabel joins provider and model with a slash and filters searchably", () => {
  const models = [
    {
      providerId: "opencode-go",
      modelId: "subq-savant",
      name: "SubQ Savant 1.5",
      providerName: "OpenCode Go",
    },
    {
      providerId: "anthropic",
      modelId: "claude-haiku",
      name: "Claude Haiku",
      providerName: "Anthropic",
    },
    { providerId: "local", modelId: "llama", name: "Llama" },
    { providerId: "", modelId: "bad", name: "Bad" },
  ];
  assert.equal(modelDisplayLabel(models[0]), "OpenCode Go/SubQ Savant 1.5");
  assert.equal(modelDisplayLabel(models[1]), "Anthropic/Claude Haiku");
  assert.equal(modelDisplayLabel(models[2]), "local/Llama");
  assert.equal(filterApprovalModels(models, "").length, 3);
  assert.deepEqual(
    filterApprovalModels(models, "claude").map((m) => m.modelId),
    ["claude-haiku"]
  );
  assert.deepEqual(
    filterApprovalModels(models, "OPENCODE").map((m) => m.modelId),
    ["subq-savant"]
  );
  assert.deepEqual(
    filterApprovalModels(models, "llama").map((m) => m.modelId),
    ["llama"]
  );
  assert.deepEqual(filterApprovalModels(models, "missing"), []);
});

test("approvalPolicy uses the global approver and the stricter approval scope", () => {
  // Human approver + writes-only scope: only operations needing approval go to a human.
  assert.equal(approvalPolicy("human", "writes", "inherit", false), "none");
  assert.equal(approvalPolicy("human", "writes", "inherit", true), "human");
  assert.equal(approvalPolicy("human", "writes", "writes", true), "human");

  // Any all-operations scope requires approval for every operation; inherit follows global.
  assert.equal(approvalPolicy("human", "writes", "all", false), "human");
  assert.equal(approvalPolicy("human", "all", "writes", false), "human");
  assert.equal(approvalPolicy("human", "all", "inherit", false), "human");

  // Automatic approver only changes who approves, not which operations need approval.
  assert.equal(approvalPolicy("auto", "writes", "inherit", false), "none");
  assert.equal(approvalPolicy("auto", "writes", "inherit", true), "ai");
  assert.equal(approvalPolicy("auto", "writes", "all", false), "ai");
  assert.equal(approvalPolicy("auto", "all", "inherit", false), "ai");
  assert.equal(approvalPolicy("auto", "all", "writes", false), "ai");
  assert.equal(approvalPolicy("auto", "all", "all", false), "ai");
});

test("normalizeTags trims, dedupes case-insensitively, and caps at 12", () => {
  assert.deepEqual(normalizeTags([" prod ", "Prod", "", 7, "web"]), ["prod", "web"]);
  assert.deepEqual(normalizeTags("nope"), []);
  assert.deepEqual(normalizeTags(undefined), []);
  const many = Array.from({ length: 15 }, (_, i) => "tag" + i);
  assert.equal(normalizeTags(many).length, 12);
});

test("validateConnectionInput validates approval approver and scope", () => {
  const base = {
    name: "prod",
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
  };
  assert.equal(validateConnectionInput({ ...base, approvalScope: "inherit" }).ok, true);
  assert.equal(validateConnectionInput({ ...base, approvalScope: "writes" }).ok, true);
  assert.equal(validateConnectionInput({ ...base, approvalScope: "all" }).ok, true);
  const badScope = validateConnectionInput({ ...base, approvalScope: "required" });
  assert.equal(badScope.ok, false);
  assert.ok(badScope.errors.some((e) => /审批范围/.test(e)));
});

test("validateConnectionInput validates connection tags", () => {
  const base = {
    name: "prod",
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
  };
  const ok = validateConnectionInput({ ...base, tags: ["prod", "web"] });
  assert.equal(ok.ok, true, ok.errors.join("; "));

  const bad = validateConnectionInput({
    ...base,
    tags: [
      "ok",
      "ok",
      "x".repeat(33),
      "bad\u0007tag",
      "",
      5,
      ...Array.from({ length: 12 }, (_, i) => "t" + i),
    ],
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /重复/.test(e)));
  assert.ok(bad.errors.some((e) => /32/.test(e)));
  assert.ok(bad.errors.some((e) => /控制字符/.test(e)));
  assert.ok(bad.errors.some((e) => /格式无效/.test(e)));
  assert.ok(bad.errors.some((e) => /不能超过 12/.test(e)));

  const notArray = validateConnectionInput({ ...base, tags: "prod" });
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some((e) => /格式无效/.test(e)));
});

test("findDuplicateConnectionName detects same-kind duplicates ignoring case, whitespace and self", () => {
  const list = [
    { id: "c1", name: "信汇", kind: "ssh" },
    { id: "c2", name: " prod ", kind: "mysql" },
    { id: "c3", name: "Prod", kind: "postgres" },
  ];
  assert.equal(findDuplicateConnectionName(list, { name: " 信汇 ", kind: "ssh" }).id, "c1");
  assert.equal(findDuplicateConnectionName(list, { name: "PROD", kind: "mysql" }).id, "c2");
  assert.equal(findDuplicateConnectionName(list, { name: "信汇", kind: "mysql" }), null);
  assert.equal(findDuplicateConnectionName(list, { name: "信汇", kind: "ssh" }, "c1"), null);
  assert.equal(findDuplicateConnectionName([], { name: "x", kind: "ssh" }), null);
  assert.equal(findDuplicateConnectionName(list, { name: "  ", kind: "ssh" }), null);
});

test("connectionTarget builds a short printable address", () => {
  assert.equal(connectionTarget(sshConn), "deploy@10.0.0.5:2222");
  assert.equal(connectionTarget(mysqlConn), "app@db.local:3306/appdb");
  assert.equal(connectionTarget(pgConn), "reader@pg.local:5432/analytics");
});

test("validateHost, validateUser and validatePort reject unsafe input", () => {
  assert.equal(validateHost("db.example.com"), "");
  assert.match(validateHost(""), /必填/);
  assert.match(validateHost("-bad"), /不能以 - 开头/);
  assert.match(validateHost("bad host"), /空白或控制字符/);
  assert.equal(validateUser("deploy_1"), "");
  assert.match(validateUser("-root"), /不能以 - 开头/);
  assert.match(validateUser("a\tb"), /空白或控制字符/);
  assert.equal(validatePort("3306"), "");
  assert.match(validatePort("0"), /端口/);
  assert.match(validatePort("65536"), /端口/);
  assert.match(validatePort("abc"), /端口/);
});

test("validateConnectionInput validates new connections and blank secrets on edit", () => {
  const newSsh = validateConnectionInput({
    name: "prod",
    kind: "ssh",
    host: "10.0.0.5",
    port: "22",
    username: "deploy",
    auth: "key",
    sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    sshPassphrase: "",
    readOnly: false,
  });
  assert.equal(newSsh.ok, true, newSsh.errors.join("; "));

  const missing = validateConnectionInput({ name: "", kind: "ssh", host: "-x", port: "0", username: "", auth: "key" });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => /名称/.test(e)));
  assert.ok(missing.errors.some((e) => /私钥/.test(e)));

  const editSsh = validateConnectionInput(
    { name: "prod", kind: "ssh", host: "10.0.0.5", port: 22, username: "deploy", auth: "key", sshKey: "" },
    { id: "c-ssh", kind: "ssh", auth: "key", sshKeyChunks: 1 }
  );
  assert.equal(editSsh.ok, true, editSsh.errors.join("; "));

  const editSwitched = validateConnectionInput(
    { name: "prod", kind: "ssh", host: "10.0.0.5", port: 22, username: "deploy", auth: "password", sshPassword: "" },
    { id: "c-ssh", kind: "ssh", auth: "key", sshKeyChunks: 1 }
  );
  assert.equal(editSwitched.ok, false);
  assert.ok(editSwitched.errors.some((e) => /密码/.test(e)));

  const newDb = validateConnectionInput({
    name: "app",
    kind: "mysql",
    dbHost: "db.local",
    dbPort: "3306",
    dbName: "app",
    dbUser: "root",
    dbPassword: "pw",
    sshTunnel: "",
  });
  assert.equal(newDb.ok, true, newDb.errors.join("; "));

  const noDbPassword = validateConnectionInput({
    name: "app",
    kind: "postgres",
    dbHost: "db.local",
    dbPort: "5432",
    dbName: "app",
    dbUser: "root",
    dbPassword: "",
  });
  assert.equal(noDbPassword.ok, false);
  assert.ok(noDbPassword.errors.some((e) => /密码/.test(e)));
});

test("validateConnectionInput can skip secret requirements for add-connection prechecks", () => {
  const precheck = { requireSecrets: false };
  const sshKey = validateConnectionInput(
    { name: "prod", kind: "ssh", host: "10.0.0.5", port: 22, username: "deploy", auth: "key", sshKey: "" },
    null,
    precheck
  );
  assert.equal(sshKey.ok, true, sshKey.errors.join("; "));

  const sshPassword = validateConnectionInput(
    {
      name: "prod",
      kind: "ssh",
      host: "10.0.0.5",
      port: 22,
      username: "deploy",
      auth: "password",
      sshPassword: "",
    },
    null,
    precheck
  );
  assert.equal(sshPassword.ok, true, sshPassword.errors.join("; "));

  const db = validateConnectionInput(
    {
      name: "app",
      kind: "postgres",
      dbHost: "db.local",
      dbPort: "5432",
      dbName: "app",
      dbUser: "root",
      dbPassword: "",
    },
    null,
    precheck
  );
  assert.equal(db.ok, true, db.errors.join("; "));

  const s3 = validateConnectionInput(
    {
      name: "assets",
      kind: "s3",
      s3Bucket: "bucket",
      s3AccessKeyId: "AKIA",
      s3SecretAccessKey: "",
      s3Region: "us-east-1",
    },
    null,
    precheck
  );
  assert.equal(s3.ok, true, s3.errors.join("; "));

  const invalidKey = validateConnectionInput(
    {
      name: "prod",
      kind: "ssh",
      host: "10.0.0.5",
      port: 22,
      username: "deploy",
      auth: "key",
      sshKey: "not a pem key",
    },
    null,
    precheck
  );
  assert.equal(invalidKey.ok, false);
  assert.ok(invalidKey.errors.some((e) => /私钥/.test(e)));

  const badHost = validateConnectionInput(
    {
      name: "app",
      kind: "mysql",
      dbHost: "",
      dbPort: "3306",
      dbName: "app",
      dbUser: "root",
      dbPassword: "",
    },
    null,
    precheck
  );
  assert.equal(badHost.ok, false);

  const defaultRequired = validateConnectionInput({
    name: "prod",
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    sshKey: "",
  });
  assert.equal(defaultRequired.ok, false);
  assert.ok(defaultRequired.errors.some((e) => /私钥/.test(e)));
});

test("sanitizeConnection ignores legacy driver fields", () => {
  for (const driver of ["auto", "builtin", "cli", "weird", undefined]) {
    const safe = sanitizeConnection({ id: "c", kind: "mysql", driver });
    assert.equal(Object.prototype.hasOwnProperty.call(safe, "driver"), false, String(driver));
  }
  const legacy = sanitizeConnection({ id: "c", kind: "mysql", driver: "cli" });
  assert.equal(legacy.kind, "mysql");
  assert.equal(legacy.dbPort, 3306);
});

const redisConn = {
  id: "c-redis",
  name: "cache",
  kind: "redis",
  readOnly: false,
  dbHost: "redis.local",
  dbPort: 6379,
  dbName: "0",
  dbUser: "",
  sshTunnel: "",
};

test("sanitizeConnection supports Redis and defaults database index", () => {
  const safe = sanitizeConnection({ ...redisConn, dbPassword: "secret" });
  assert.equal(safe.kind, "redis");
  assert.equal(safe.dbHost, "redis.local");
  assert.equal(safe.dbPort, 6379);
  assert.equal(safe.dbName, "0");
  assert.equal(safe.dbUser, "");
  assert.equal(safe.sshTunnel, "");
  assert.equal(safe.dbPassword, undefined);

  const emptyDb = sanitizeConnection({ ...redisConn, dbName: "" });
  assert.equal(emptyDb.dbName, "0");
  const defaultPort = sanitizeConnection({ ...redisConn, dbPort: 0 });
  assert.equal(defaultPort.dbPort, 6379);
});

test("connectionTarget formats Redis with optional username", () => {
  assert.equal(connectionTarget(redisConn), "redis.local:6379/0");
  assert.equal(connectionTarget({ ...redisConn, dbUser: "acl" }), "acl@redis.local:6379/0");
  assert.equal(connectionTarget({ ...redisConn, dbName: "" }), "redis.local:6379/0");
  assert.equal(connectionTarget({ ...redisConn, dbName: "2", dbUser: "acl" }), "acl@redis.local:6379/2");
});

test("validateConnectionInput accepts optional Redis auth and validates database index", () => {
  const base = {
    name: "cache",
    kind: "redis",
    dbHost: "redis.local",
    dbPort: "6379",
    dbName: "",
    dbUser: "",
    dbPassword: "",
    sshTunnel: "",
  };
  const ok = validateConnectionInput(base);
  assert.equal(ok.ok, true, ok.errors.join("; "));

  const withAuth = validateConnectionInput({ ...base, dbName: "3", dbUser: "acl", dbPassword: "pw" });
  assert.equal(withAuth.ok, true, withAuth.errors.join("; "));

  const editBlank = validateConnectionInput({ ...base }, { id: "c-redis", kind: "redis" });
  assert.equal(editBlank.ok, true, editBlank.errors.join("; "));

  const badDb = validateConnectionInput({ ...base, dbName: "70000" });
  assert.equal(badDb.ok, false);
  assert.ok(badDb.errors.some((e) => /数据库编号/.test(e)));
  const badDbText = validateConnectionInput({ ...base, dbName: "abc" });
  assert.equal(badDbText.ok, false);
  const badUser = validateConnectionInput({ ...base, dbUser: "bad user" });
  assert.equal(badUser.ok, false);
  assert.ok(badUser.errors.some((e) => /用户名/.test(e)));
  const missingHost = validateConnectionInput({ ...base, dbHost: "" });
  assert.equal(missingHost.ok, false);
  const badPort = validateConnectionInput({ ...base, dbPort: "0" });
  assert.equal(badPort.ok, false);
});

const s3Conn = {
  id: "c-s3",
  name: "assets",
  kind: "s3",
  readOnly: false,
  s3Endpoint: "https://s3.example.com",
  s3Region: "us-east-1",
  s3Bucket: "my-bucket",
  s3AccessKeyId: "AKIA123",
  s3VirtualHostedStyle: true,
};

test("sanitizeConnection supports S3 metadata and never keeps secrets", () => {
  const safe = sanitizeConnection({
    ...s3Conn,
    secretAccessKey: "secret",
    sessionToken: "tok",
    s3SecretAccessKey: "secret2",
    s3SessionToken: "tok2",
  });
  assert.equal(safe.kind, "s3");
  assert.equal(safe.s3Endpoint, "https://s3.example.com");
  assert.equal(safe.s3Region, "us-east-1");
  assert.equal(safe.s3Bucket, "my-bucket");
  assert.equal(safe.s3AccessKeyId, "AKIA123");
  assert.equal(safe.s3VirtualHostedStyle, true);
  assert.equal(safe.host, "");
  assert.equal(safe.port, 0);
  assert.equal(safe.dbHost, "");
  assert.equal(safe.dbPort, 0);
  assert.equal(safe.dbName, "");
  assert.equal(safe.dbUser, "");
  assert.equal(safe.secretAccessKey, undefined);
  assert.equal(safe.sessionToken, undefined);
  assert.equal(safe.s3SecretAccessKey, undefined);
  assert.equal(safe.s3SessionToken, undefined);
  assert.equal(JSON.stringify(safe).includes("secret"), false);

  const defaults = sanitizeConnection({ id: "c", kind: "s3" });
  assert.equal(defaults.s3Endpoint, "");
  assert.equal(defaults.s3Region, "us-east-1");
  assert.equal(defaults.s3Bucket, "");
  assert.equal(defaults.s3AccessKeyId, "");
  assert.equal(defaults.s3VirtualHostedStyle, false);

  const stripped = sanitizeConnection({ ...s3Conn, s3Endpoint: "https://s3.example.com/" });
  assert.equal(stripped.s3Endpoint, "https://s3.example.com");

  const nonS3 = sanitizeConnection(mysqlConn);
  assert.equal(nonS3.s3Endpoint, "");
  assert.equal(nonS3.s3Region, "");
  assert.equal(nonS3.s3Bucket, "");
  assert.equal(nonS3.s3AccessKeyId, "");
  assert.equal(nonS3.s3VirtualHostedStyle, false);
});

test("connectionTarget formats S3 with bucket and endpoint or region only", () => {
  assert.equal(connectionTarget(s3Conn), "my-bucket @ https://s3.example.com");
  assert.equal(connectionTarget({ ...s3Conn, s3Endpoint: "" }), "my-bucket @ us-east-1");
  assert.equal(connectionTarget({ ...s3Conn, s3Endpoint: "", s3Region: "" }), "my-bucket @ us-east-1");
  assert.equal(connectionTarget({ ...s3Conn, s3Endpoint: "https://s3.example.com/" }), "my-bucket @ https://s3.example.com");
  assert.equal(connectionTarget(s3Conn).includes("AKIA123"), false);
  assert.equal(connectionTarget({ ...s3Conn, s3SecretAccessKey: "topsecret" }).includes("topsecret"), false);
});

test("validateConnectionInput validates S3 endpoints, tokens, secrets and boolean style", () => {
  const base = {
    name: "assets",
    kind: "s3",
    s3Endpoint: "",
    s3Region: "us-east-1",
    s3Bucket: "assets",
    s3AccessKeyId: "AK",
    s3SecretAccessKey: "SK",
    s3SessionToken: "",
    s3VirtualHostedStyle: false,
  };
  const ok = validateConnectionInput({
    ...base,
    s3Endpoint: "https://minio.local:9000/",
    s3Region: "",
  });
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(validateConnectionInput({ ...base, s3Endpoint: "ftp://x" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3Endpoint: "https://u:p@x" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3Endpoint: "https://x/path?q=1" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3Endpoint: "https://x/path#frag" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3Endpoint: "http://" }).ok, false);
  const bucketBad = validateConnectionInput({ ...base, s3Bucket: "bad bucket" });
  assert.equal(bucketBad.ok, false);
  assert.ok(bucketBad.errors.some((e) => /存储桶/.test(e)));
  const accessKeyBad = validateConnectionInput({ ...base, s3AccessKeyId: "-bad" });
  assert.equal(accessKeyBad.ok, false);
  assert.ok(accessKeyBad.errors.some((e) => /访问密钥 ID/.test(e)));
  assert.equal(validateConnectionInput({ ...base, s3Bucket: "" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3AccessKeyId: "" }).ok, false);
  const regionBad = validateConnectionInput({ ...base, s3Region: "bad region" });
  assert.equal(regionBad.ok, false);
  assert.ok(regionBad.errors.some((e) => /区域/.test(e)));
  assert.equal(validateConnectionInput({ ...base, s3SecretAccessKey: "" }).ok, false);
  assert.equal(validateConnectionInput({ ...base, s3VirtualHostedStyle: "yes" }).ok, false);
  const editBlank = validateConnectionInput({ ...base, s3SecretAccessKey: "", s3SessionToken: "" }, { id: "c-s3", kind: "s3" });
  assert.equal(editBlank.ok, true, editBlank.errors.join("; "));
  const editOtherKind = validateConnectionInput(
    { ...base, s3SecretAccessKey: "" },
    { id: "c-mysql", kind: "mysql" }
  );
  assert.equal(editOtherKind.ok, false);

  const full = validateConnectionInput({
    ...base,
    s3Endpoint: "http://localhost:9000/api/v1",
    s3Region: "ap-southeast-1",
    s3SessionToken: "token",
    s3VirtualHostedStyle: true,
  });
  assert.equal(full.ok, true, full.errors.join("; "));
});

test("scp upload/download args reuse SSH auth options and validate transfer paths", () => {
  const upload = buildScpUploadArgs(sshConn, "/tmp/a b.txt", "/srv/remote a.txt", keyOpts);
  assert.equal(upload[upload.indexOf("-P") + 1], "2222");
  assert.ok(upload.includes("StrictHostKeyChecking=accept-new"));
  assert.ok(upload.includes("UserKnownHostsFile=/data/known_hosts"));
  assert.ok(upload.includes("IdentitiesOnly=yes"));
  assert.ok(upload.includes("-i"));
  assert.ok(upload.includes("BatchMode=yes"));
  assert.ok(upload.includes("-q"));
  assert.equal(upload[upload.length - 2], "/tmp/a b.txt");
  assert.equal(upload[upload.length - 1], "deploy@10.0.0.5:/srv/remote a.txt");
  assert.equal(upload.includes("-p"), false);

  const download = buildScpDownloadArgs(sshConn, "/srv/a.txt", "/tmp/local.txt", {
    ...keyOpts,
    hasPassphrase: true,
  });
  assert.ok(!download.includes("BatchMode=yes"));
  assert.equal(download[download.length - 2], "deploy@10.0.0.5:/srv/a.txt");
  assert.equal(download[download.length - 1], "/tmp/local.txt");

  const passwordUpload = buildScpUploadArgs(
    { ...sshConn, auth: "password" },
    "a.txt",
    "-rf",
    keyOpts
  );
  assert.ok(passwordUpload.includes("PubkeyAuthentication=no"));
  assert.ok(passwordUpload.includes("PreferredAuthentications=password,keyboard-interactive"));
  assert.ok(!passwordUpload.includes("-i"));
  assert.equal(passwordUpload[passwordUpload.length - 1], "deploy@10.0.0.5:./-rf");

  const ipv6Download = buildScpDownloadArgs(
    { ...sshConn, host: "2001:db8::1" },
    "/srv/a.txt",
    "/tmp/a.txt",
    keyOpts
  );
  assert.equal(ipv6Download[ipv6Download.length - 2], "deploy@[2001:db8::1]:/srv/a.txt");

  assert.equal(validateLocalPath("ok/path.txt"), "");
  assert.match(validateLocalPath(""), /必填/);
  assert.match(validateLocalPath("bad\npath"), /控制字符/);
  assert.equal(validateRemotePath("/srv/a b.txt"), "");
  assert.match(validateRemotePath("   "), /必填/);
  assert.throws(() => buildScpUploadArgs(sshConn, "", "/x", keyOpts), /必填/);
  assert.throws(() => buildScpDownloadArgs(sshConn, "/x", "bad\nlocal", keyOpts), /控制字符/);
});

test("approvalScopeKey builds connection-tool-mode keys and rejects invalid input", () => {
  assert.equal(approvalScopeKey("c1", "ssh_exec", true), "c1|ssh_exec|write");
  assert.equal(approvalScopeKey(" c1 ", " ssh_exec ", false), "c1|ssh_exec|read");
  assert.equal(approvalScopeKey("", "ssh_exec", true), "");
  assert.equal(approvalScopeKey("c1", "", true), "");
  assert.equal(approvalScopeKey("a|b", "ssh_exec", true), "");
  assert.equal(approvalScopeKey("c1", "ssh_exec", "yes"), "");
  assert.equal(approvalScopeKey("c\n1", "ssh_exec", true), "");
  assert.equal(approvalScopeKey("c".repeat(129), "ssh_exec", true), "");
  assert.equal(approvalScopeKey("c1", "t".repeat(65), true), "");
  assert.equal(approvalScopeKey(5, "ssh_exec", true), "");
  assert.equal(approvalScopeKey("c1", 5, true), "");
});

test("defaultSqlExportFileName builds a UTC timestamped lowercase hex file name", () => {
  assert.equal(
    defaultSqlExportFileName(Date.UTC(2026, 11, 29, 8, 15, 30), "A1b2"),
    "db-export-20261229-081530-a1b2.sql"
  );
  assert.equal(
    defaultSqlExportFileName(0, ""),
    "db-export-19700101-000000-0000.sql"
  );
  assert.equal(
    defaultSqlExportFileName(0, "xyz"),
    "db-export-19700101-000000-0000.sql"
  );
  assert.equal(
    defaultSqlExportFileName(0, "ABCDEF12"),
    "db-export-19700101-000000-abcd.sql"
  );
  assert.equal(
    defaultSqlExportFileName(0, "a"),
    "db-export-19700101-000000-a000.sql"
  );
  assert.match(defaultSqlExportFileName(Number.NaN), /^db-export-\d{8}-\d{6}-0000\.sql$/);
  assert.match(defaultSqlExportFileName("bad"), /^db-export-\d{8}-\d{6}-0000\.sql$/);
});

test("normalizeRememberedApprovals validates, dedupes, and caps entries", () => {
  assert.deepEqual(normalizeRememberedApprovals("bad"), []);
  const out = normalizeRememberedApprovals([
    { key: "stale", connectionId: " c1 ", tool: "ssh_exec", write: true, createdAt: 50 },
    { connectionId: "c1", tool: "ssh_exec", write: true, createdAt: 99 },
    { connectionId: "c1", tool: "ssh_exec", write: "yes", createdAt: 10 },
    { connectionId: "c1", tool: "db_query", write: false, createdAt: -1 },
    { connectionId: "c1", tool: "s3_delete" },
    { connectionId: "bad|id", tool: "ssh_exec", write: true },
    { connectionId: 5, tool: "ssh_exec", write: true },
    { connectionId: "c1", tool: 5, write: true },
    null,
  ]);
  assert.deepEqual(out, [
    { key: "c1|ssh_exec|write", connectionId: "c1", tool: "ssh_exec", write: true, createdAt: 50 },
    { key: "c1|db_query|read", connectionId: "c1", tool: "db_query", write: false, createdAt: 0 },
  ]);
  const many = Array.from({ length: 205 }, (_, i) => ({
    connectionId: "c" + i,
    tool: "ssh_exec",
    write: true,
    createdAt: i + 1,
  }));
  const capped = normalizeRememberedApprovals(many);
  assert.equal(capped.length, 200);
  assert.equal(capped[0].key, "c0|ssh_exec|write");
  assert.equal(capped[199].key, "c199|ssh_exec|write");
});
