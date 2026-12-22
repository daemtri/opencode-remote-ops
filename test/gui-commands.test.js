import test from "node:test";
import assert from "node:assert/strict";
import commands from "../gui/lib/commands.js";

const {
  programFor,
  buildSshExecArgs,
  buildSshTunnelArgs,
  sanitizeConnection,
  connectionTarget,
  validateConnectionInput,
  validateHost,
  validateUser,
  validatePort,
  sshConfigPath,
  findDuplicateConnectionName,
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
  };
  const safe = sanitizeConnection(dirty);
  assert.deepEqual(safe, {
    id: "c-ssh",
    name: "prod",
    kind: "ssh",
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
  });
  assert.ok(!JSON.stringify(safe).includes("secret"));
  assert.ok(!JSON.stringify(safe).includes("passphrase"));

  const dbSafe = sanitizeConnection({ ...pgConn, dbPassword: "secret" });
  assert.equal(dbSafe.dbPassword, undefined);
  assert.equal(dbSafe.sshTunnel, "c-ssh");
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
