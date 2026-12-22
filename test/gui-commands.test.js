import test from "node:test";
import assert from "node:assert/strict";
import commands from "../gui/lib/commands.js";

const {
  programFor,
  buildSshExecArgs,
  buildSshTunnelArgs,
  buildMysqlArgs,
  buildPsqlArgs,
  buildMysqlEnv,
  buildPsqlEnv,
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

test("programFor picks platform-specific client names", () => {
  assert.equal(programFor("ssh", "windows"), "ssh.exe");
  assert.equal(programFor("mysql", "windows"), "mysql.exe");
  assert.equal(programFor("psql", "windows"), "psql.exe");
  assert.equal(programFor("ssh", "linux"), "ssh");
  assert.equal(programFor("psql", "darwin"), "psql");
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

test("buildMysqlArgs builds batch flags and env carries the password", () => {
  assert.deepEqual(buildMysqlArgs(mysqlConn, "SELECT 1"), [
    "--batch",
    "--default-character-set=utf8mb4",
    "--connect-timeout=10",
    "-h",
    "db.local",
    "-P",
    "3306",
    "-u",
    "app",
    "-D",
    "appdb",
    "-e",
    "SELECT 1",
  ]);
  assert.deepEqual(buildMysqlEnv("pw"), { MYSQL_PWD: "pw" });
});

test("buildPsqlArgs builds csv flags and env carries the password", () => {
  assert.deepEqual(buildPsqlArgs(pgConn, "SELECT 1"), [
    "-X",
    "-q",
    "--csv",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    "pg.local",
    "-p",
    "5432",
    "-U",
    "reader",
    "-d",
    "analytics",
    "-c",
    "SELECT 1",
  ]);
  assert.deepEqual(buildPsqlEnv("pw"), {
    PGPASSWORD: "pw",
    PGCONNECT_TIMEOUT: "10",
    PGCLIENTENCODING: "UTF8",
  });
});

test("buildMysqlArgs and buildPsqlArgs reject bad connection fields", () => {
  assert.throws(() => buildMysqlArgs({ ...mysqlConn, dbHost: "-evil" }, "SELECT 1"), /数据库主机/);
  assert.throws(() => buildMysqlArgs({ ...mysqlConn, dbName: "bad db" }, "SELECT 1"), /数据库名/);
  assert.throws(() => buildPsqlArgs({ ...pgConn, dbUser: "bad user" }, "SELECT 1"), /数据库用户/);
  assert.throws(() => buildPsqlArgs({ ...pgConn, dbPort: 99999 }, "SELECT 1"), /端口/);
});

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
    driver: "auto",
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

test("sanitizeConnection defaults unknown driver values to auto", () => {
  assert.equal(sanitizeConnection({ id: "c", kind: "mysql", driver: "builtin" }).driver, "builtin");
  assert.equal(sanitizeConnection({ id: "c", kind: "mysql", driver: "cli" }).driver, "cli");
  assert.equal(sanitizeConnection({ id: "c", kind: "mysql", driver: "weird" }).driver, "auto");
  assert.equal(sanitizeConnection({ id: "c", kind: "mysql" }).driver, "auto");
  assert.equal(sanitizeConnection({ id: "c", kind: "ssh", driver: "cli" }).driver, "cli");
});

test("validateConnectionInput accepts only known database driver modes", () => {
  const base = {
    name: "app",
    kind: "mysql",
    dbHost: "db.local",
    dbPort: "3306",
    dbName: "app",
    dbUser: "root",
    dbPassword: "pw",
    sshTunnel: "",
  };
  for (const driver of ["auto", "builtin", "cli", undefined]) {
    const result = validateConnectionInput(
      driver === undefined ? { ...base, driver: undefined } : { ...base, driver }
    );
    assert.equal(result.ok, true, String(driver) + ": " + result.errors.join("; "));
  }
  const bogus = validateConnectionInput({ ...base, driver: "bogus" });
  assert.equal(bogus.ok, false);
  assert.ok(bogus.errors.some((e) => /执行引擎/.test(e)));
  const ssh = validateConnectionInput({
    name: "prod",
    kind: "ssh",
    host: "10.0.0.5",
    port: "22",
    username: "deploy",
    auth: "key",
    sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    driver: "bogus",
  });
  assert.equal(ssh.ok, true, ssh.errors.join("; "));
});
