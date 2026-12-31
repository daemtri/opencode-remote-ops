import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteOps, rpcDefinition } from "../src/server.js";
import {
  MAX_VAULT_FILE_BYTES,
  MAX_VAULT_PAYLOAD_BYTES,
  openVaultText,
  sealVaultPayload,
} from "../src/lib/vault-crypto.js";

function createMockCtx() {
  const tools = new Map();
  const skills = new Map();
  const rpc = {
    definition: null,
    handlers: null,
    events: [],
    disposed: 0,
  };
  let toolsDisposed = 0;
  let skillsDisposed = 0;
  const ctx = {
    tool: {
      async transform(callback) {
        const editor = {
          add(tool) {
            tools.set(tool.name, tool);
          },
        };
        callback(editor);
        return {
          async dispose() {
            toolsDisposed++;
          },
        };
      },
    },
    skill: {
      async transform(callback) {
        const editor = {
          add(skill) {
            skills.set(skill.id, skill);
          },
          get(id) {
            return skills.get(id);
          },
          list() {
            return [...skills.values()];
          },
          update() {},
          remove(id) {
            skills.delete(id);
          },
        };
        callback(editor);
        return {
          async dispose() {
            skillsDisposed++;
          },
        };
      },
    },
    rpc: {
      async register(definition, handlers) {
        rpc.definition = definition;
        rpc.handlers = handlers;
        return {
          events: {
            emit(name, data) {
              rpc.events.push({ name, data });
              return Promise.resolve();
            },
          },
          async dispose() {
            rpc.disposed++;
          },
        };
      },
    },
  };
  return {
    ctx,
    tools,
    skills,
    rpc,
    getToolsDisposed: () => toolsDisposed,
    getSkillsDisposed: () => skillsDisposed,
  };
}

function createEventMock() {
  const subscribers = [];
  function subscribe(options) {
    const queue = [];
    let waiter = null;
    let ended = false;
    const subscriber = {
      options,
      ended: false,
      push(event) {
        if (ended) return;
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve({ value: event, done: false });
        } else {
          queue.push(event);
        }
      },
      end() {
        if (ended) return;
        ended = true;
        subscriber.ended = true;
        if (waiter) {
          const resolve = waiter;
          waiter = null;
          resolve({ value: undefined, done: true });
        }
      },
    };
    subscribers.push(subscriber);
    if (options && options.signal) {
      if (options.signal.aborted) {
        subscriber.end();
      } else {
        options.signal.addEventListener("abort", () => subscriber.end(), { once: true });
      }
    }
    return {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (queue.length) return Promise.resolve({ value: queue.shift(), done: false });
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
          return() {
            subscriber.end();
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  }
  return {
    ctx: { event: { subscribe } },
    subscribers,
    emit(event) {
      for (const subscriber of subscribers) subscriber.push(event);
    },
    end() {
      for (const subscriber of subscribers) subscriber.end();
    },
  };
}

function makeToolContext() {
  const controller = new AbortController();
  const progressCalls = [];
  return {
    controller,
    progressCalls,
    context: {
      signal: controller.signal,
      async progress(update) {
        progressCalls.push(update);
      },
    },
  };
}

test("setup registers sixteen tools and the remoteops RPC", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  assert.deepEqual([...tools.keys()].sort(), [
    "db_export",
    "db_import",
    "db_query",
    "db_schema",
    "redis_command",
    "remote_list_connections",
    "remote_save_connection",
    "s3_delete",
    "s3_list",
    "s3_presign",
    "s3_read",
    "s3_stat",
    "s3_write",
    "ssh_download",
    "ssh_exec",
    "ssh_upload",
  ]);
  assert.equal(rpc.definition.id, "remoteops");
  assert.deepEqual(Object.keys(rpc.definition.methods).sort(), [
    "approveOperation",
    "dbCancel",
    "dbExportRun",
    "dbImportRun",
    "dbImportScan",
    "dbRun",
    "driverStatus",
    "finish",
    "operationPoll",
    "operationStart",
    "permissionAssert",
    "permissionSessionCheck",
    "permissionSessionRemember",
    "poll",
    "redisCancel",
    "redisRun",
    "s3Cancel",
    "s3Run",
    "sshCancel",
    "sshExec",
    "sshProbe",
    "sshTransfer",
    "sshTunnelStart",
    "sshTunnelStatus",
    "sshTunnelStop",
    "vaultOpen",
    "vaultSeal",
  ]);
  assert.ok(rpc.definition.events.changed);
  const sealSchema = rpc.definition.methods.vaultSeal;
  assert.deepEqual(sealSchema.input.required, ["payload", "passphrase"]);
  assert.equal(sealSchema.input.additionalProperties, false);
  assert.deepEqual(Object.keys(sealSchema.input.properties).sort(), ["passphrase", "payload"]);
  assert.deepEqual(sealSchema.output.required, ["ok"]);
  assert.equal(sealSchema.output.additionalProperties, false);
  assert.deepEqual(Object.keys(sealSchema.output.properties).sort(), [
    "code",
    "envelope",
    "error",
    "ok",
  ]);
  const openSchema = rpc.definition.methods.vaultOpen;
  assert.deepEqual(openSchema.input.required, ["path", "passphrase"]);
  assert.equal(openSchema.input.additionalProperties, false);
  assert.deepEqual(Object.keys(openSchema.input.properties).sort(), ["passphrase", "path"]);
  assert.deepEqual(openSchema.output.required, ["ok"]);
  assert.equal(openSchema.output.additionalProperties, false);
  assert.deepEqual(Object.keys(openSchema.output.properties).sort(), [
    "code",
    "error",
    "ok",
    "payload",
  ]);
  const approvalSchema = rpc.definition.methods.approveOperation.input;
  assert.deepEqual(approvalSchema.properties.locale, { type: "string" });
  assert.deepEqual(approvalSchema.properties.extraPrompt, { type: "string" });
  assert.equal(approvalSchema.required.includes("locale"), false);
  assert.equal(approvalSchema.required.includes("extraPrompt"), false);
  const permissionSchema = rpc.definition.methods.permissionAssert;
  assert.deepEqual(permissionSchema.output.properties.decision, {
    type: "string",
    enum: ["once", "always"],
  });
  assert.deepEqual(permissionSchema.output.required, ["ok", "denied", "error"]);
  assert.equal(rpc.definition, rpcDefinition);
  assert.equal(typeof cleanup, "function");
  await cleanup();
});

test("vaultSeal seals a payload and validates input without echoing secrets", async () => {
  const { ctx, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  try {
    const payload = '{"a":1,"secret":"not-echoed-value"}';
    const passphrase = "secret-pass-1";
    const sealed = await rpc.handlers.vaultSeal({ payload, passphrase }, {});
    assert.equal(sealed.ok, true);
    const envelope = JSON.parse(sealed.envelope);
    assert.equal(envelope.format, "remote-ops.accounts.encrypted");
    assert.equal(await openVaultText(sealed.envelope, passphrase), payload);

    const short = await rpc.handlers.vaultSeal({ payload, passphrase: "short" }, {});
    assert.equal(short.ok, false);
    assert.equal(short.code, "BAD_INPUT");
    assert.equal(short.envelope, undefined);

    const missing = await rpc.handlers.vaultSeal({ payload }, {});
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "BAD_INPUT");

    const nonString = await rpc.handlers.vaultSeal({ payload: 123, passphrase }, {});
    assert.equal(nonString.ok, false);
    assert.equal(nonString.code, "BAD_INPUT");

    const oversizedPayload = "a".repeat(MAX_VAULT_PAYLOAD_BYTES + 1);
    const oversized = await rpc.handlers.vaultSeal(
      { payload: oversizedPayload, passphrase },
      {}
    );
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, "TOO_LARGE");

    for (const result of [short, missing, nonString, oversized]) {
      const text = JSON.stringify(result);
      assert.equal(text.includes(passphrase), false);
      assert.equal(text.includes("not-echoed-value"), false);
      assert.equal(text.includes("a".repeat(64)), false);
    }
  } finally {
    await cleanup();
  }
});

test("vaultOpen reads and decrypts a file and maps file errors", async () => {
  const { ctx, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-vault-"));
  try {
    const payload = '{"connections":[{"name":"生产"}]}';
    const passphrase = "file-pass-123";
    const envelope = await sealVaultPayload(payload, passphrase);
    const goodPath = join(dir, "accounts.json");
    await writeFile(goodPath, envelope, "utf8");
    const garbagePath = join(dir, "garbage.json");
    await writeFile(garbagePath, "not an envelope", "utf8");
    const hugePath = join(dir, "huge.json");
    await writeFile(hugePath, Buffer.alloc(MAX_VAULT_FILE_BYTES + 1, 0x20));

    const opened = await rpc.handlers.vaultOpen({ path: goodPath, passphrase }, {});
    assert.deepEqual(opened, { ok: true, payload });

    const wrong = await rpc.handlers.vaultOpen({ path: goodPath, passphrase: "wrong-pass-1" }, {});
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, "BAD_PASSPHRASE");

    const garbage = await rpc.handlers.vaultOpen({ path: garbagePath, passphrase }, {});
    assert.equal(garbage.ok, false);
    assert.equal(garbage.code, "BAD_FORMAT");

    const missing = await rpc.handlers.vaultOpen(
      { path: join(dir, "missing.json"), passphrase },
      {}
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "READ_FAILED");

    const directory = await rpc.handlers.vaultOpen({ path: dir, passphrase }, {});
    assert.equal(directory.ok, false);
    assert.equal(directory.code, "READ_FAILED");

    const huge = await rpc.handlers.vaultOpen({ path: hugePath, passphrase }, {});
    assert.equal(huge.ok, false);
    assert.equal(huge.code, "FILE_TOO_LARGE");

    for (const badPath of ["", "bad\npath", "a".repeat(4097), 42]) {
      const invalid = await rpc.handlers.vaultOpen({ path: badPath, passphrase }, {});
      assert.equal(invalid.ok, false);
      assert.equal(invalid.code, "BAD_INPUT");
    }
    const invalidPassphrase = await rpc.handlers.vaultOpen({ path: goodPath, passphrase: "short" }, {});
    assert.equal(invalidPassphrase.ok, false);
    assert.equal(invalidPassphrase.code, "BAD_INPUT");

    for (const result of [wrong, garbage, missing, directory, huge, invalidPassphrase]) {
      const text = JSON.stringify(result);
      assert.equal(text.includes(passphrase), false);
      assert.equal(text.includes("wrong-pass-1"), false);
      assert.equal(text.includes(payload), false);
    }
  } finally {
    await cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

function approvalInput(overrides = {}) {
  return {
    model: { providerId: "openai", modelId: "gpt-4o-mini" },
    action: "ssh_exec",
    connectionKind: "ssh",
    connectionName: "prod-web",
    connectionReadOnly: false,
    readOnly: false,
    write: true,
    locale: "zh-CN",
    summary: "ssh: rm -rf /tmp/x",
    command: "rm -rf /tmp/x",
    ...overrides,
  };
}

test("approveOperation calls the stateless approval model and parses the verdict", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  ctx.experimental = {
    generate: {
      text: async (input) => {
        calls.push(input);
        return { text: '{"decision":"approve","reason":"low risk"}' };
      },
    },
  };
  const cleanup = await createRemoteOps(ctx);
  const result = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.deepEqual(result, { ok: true, decision: "approve", reason: "low risk" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].model, { providerID: "openai", id: "gpt-4o-mini" });
  assert.match(calls[0].prompt, /rm -rf \/tmp\/x/);
  assert.match(calls[0].prompt, /"locale": "zh-CN"/);
  assert.match(calls[0].prompt, /MUST be written in Simplified Chinese/);
  assert.equal(Object.prototype.hasOwnProperty.call(calls[0], "sessionID"), false);

  ctx.experimental.generate.text = async () => ({
    text: '```json\n{"decision":"confirm","reason":"destructive"}\n```',
  });
  const escalated = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.deepEqual(escalated, { ok: true, decision: "confirm", reason: "destructive" });

  ctx.experimental.generate.text = async (input) => {
    calls.push(input);
    return { text: '{"decision":"approve","reason":"matches rules"}' };
  };
  const custom = await rpc.handlers.approveOperation(
    approvalInput({ extraPrompt: "  只读查询自动批准；删除操作必须人工确认。  " }),
    {}
  );
  assert.deepEqual(custom, { ok: true, decision: "approve", reason: "matches rules" });
  assert.match(calls[calls.length - 1].prompt, /ADDITIONAL USER-DEFINED APPROVAL RULES:/);
  assert.match(calls[calls.length - 1].prompt, /只读查询自动批准；删除操作必须人工确认。/);

  ctx.experimental.generate.text = async () => ({
    text: '{"decision":"deny","reason":"legacy output"}',
  });
  const legacy = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.deepEqual(legacy, { ok: true, decision: "confirm", reason: "legacy output" });
  await cleanup();
});

test("approveOperation fails closed on invalid input, invalid output and model errors", async () => {
  const { ctx, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);

  const missingProvider = await rpc.handlers.approveOperation(
    approvalInput({ model: { providerId: "", modelId: "m" } }),
    {}
  );
  assert.equal(missingProvider.ok, false);
  assert.match(missingProvider.error, /providerId|model/i);

  const missingService = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.equal(missingService.ok, false);
  assert.match(missingService.error, /审批模型/);

  ctx.experimental = { generate: { text: async () => ({ text: "not json" }) } };
  const invalidOutput = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.equal(invalidOutput.ok, false);
  assert.match(invalidOutput.error, /无效/);

  ctx.experimental = {
    generate: {
      text: async () => {
        throw new Error("provider unavailable");
      },
    },
  };
  const failed = await rpc.handlers.approveOperation(approvalInput(), {});
  assert.equal(failed.ok, false);
  assert.match(failed.error, /provider unavailable/);
  await cleanup();
});

test("remote_list_connections queues a global job and formats connection metadata", async () => {
  const { ctx, tools, rpc, getToolsDisposed } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_list_connections");
  const { context, progressCalls } = makeToolContext();

  const pending = tool.execute({}, context);
  assert.equal(rpc.events.length, 1);
  assert.deepEqual(rpc.events[0], { name: "changed", data: { reason: "queued" } });
  assert.deepEqual(progressCalls[0], { status: "queued", action: "list_connections" });

  const polled = await rpc.handlers.poll({ clientId: "win-a", running: [], connected: [] }, {});
  assert.equal(polled.requests.length, 1);
  const req = polled.requests[0];
  assert.equal(req.action, "list_connections");
  assert.equal(req.connectionId, "");
  assert.equal(req.needsConfirm, false);
  assert.deepEqual(progressCalls[1], { status: "running", action: "list_connections" });

  const finished = await rpc.handlers.finish(
    {
      id: req.id,
      result: {
        connections: [
          {
            id: "c1",
            name: "prod",
            kind: "ssh",
            readOnly: false,
            connected: true,
            target: "deploy@10.0.0.5:22",
            tags: ["prod", "web"],
          },
          { id: "c2", name: "db", kind: "mysql", readOnly: true, connected: false, target: "app@db.local:3306/app" },
        ],
      },
    },
    {}
  );
  assert.deepEqual(finished, { ok: true });

  const result = await pending;
  assert.match(result.content, /prod/);
  assert.match(result.content, /c1/);
  assert.match(result.content, /已连接/);
  assert.match(result.content, /只读/);
  assert.match(result.content, /db\.local/);
  assert.match(result.content, /tags=prod,web/);

  await cleanup();
  assert.equal(rpc.disposed, 1);
  assert.equal(getToolsDisposed(), 1);
});

test("remote_list_connections reports when no connections exist", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_list_connections");
  const { context } = makeToolContext();

  const pending = tool.execute({}, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  await rpc.handlers.finish({ id: polled.requests[0].id, result: { connections: [] } }, {});
  const result = await pending;
  assert.match(result.content, /没有已保存的连接/);
  await cleanup();
});

test("setup registers the remote-ops skill and connection discovery guidance", async () => {
  const { ctx, tools, skills, getSkillsDisposed } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const listDesc = tools.get("remote_list_connections").description;
  assert.match(listDesc, /局域网/);
  assert.match(listDesc, /不要先用本机/);
  assert.match(listDesc, /connectionId/);
  const saveDesc = tools.get("remote_save_connection").description;
  assert.match(saveDesc, /新增/);
  assert.match(saveDesc, /修改/);
  assert.match(saveDesc, /connectionId/);
  assert.match(saveDesc, /remote_list_connections/);
  const skill = skills.get("remote-ops");
  assert.ok(skill);
  assert.equal(skill.name, "Remote Ops");
  assert.match(skill.description, /remote_list_connections/);
  assert.match(skill.description, /局域网/);
  assert.match(skill.content, /remote_list_connections/);
  assert.match(skill.content, /remote_save_connection/);
  assert.match(skill.content, /db_export/);
  assert.match(skill.content, /db_import/);
  assert.match(skill.content, /人工审核/);
  assert.doesNotMatch(skill.content, /remote_add_connection/);
  assert.match(skill.content, /密钥|密码/);
  assert.match(skill.path, /remote-ops/);
  await cleanup();
  assert.equal(getSkillsDisposed(), 1);
});

function addConnectionInput(overrides = {}) {
  return {
    kind: "ssh",
    name: "prod",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "password",
    ...overrides,
  };
}

test("remote_save_connection registers a schema that accepts optional secrets", async () => {
  const { ctx, tools } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  assert.ok(tool);
  assert.match(tool.description, /密码/);
  assert.match(tool.description, /弹窗|输入框/);
  assert.match(tool.description, /测试/);
  assert.deepEqual(tool.input.required, ["kind"]);
  assert.equal(tool.input.additionalProperties, false);
  assert.equal(Object.prototype.hasOwnProperty.call(tool.input.properties, "connectionId"), true);
  assert.deepEqual(tool.input.properties.kind.enum, ["ssh", "mysql", "postgres", "redis", "s3"]);
  assert.equal(Object.prototype.hasOwnProperty.call(tool.input.properties, "password"), true);
  assert.equal(tool.input.required.includes("password"), false);
  assert.equal(tool.input.required.includes("privateKey"), false);
  assert.equal(tool.input.required.includes("secretAccessKey"), false);
  assert.equal(tool.input.required.includes("connectionId"), false);
  assert.equal(tool.input.required.includes("name"), false);
  await cleanup();
});

test("remote_save_connection queues an add_connection job with mapped payload and no secrets unless supplied", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context, progressCalls } = makeToolContext();
  const pending = tool.execute(addConnectionInput(), context);
  assert.equal(rpc.events.length, 1);
  assert.deepEqual(progressCalls[0], { status: "queued", action: "add_connection" });
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polled.requests.length, 1);
  const req = polled.requests[0];
  assert.equal(req.action, "add_connection");
  assert.equal(req.connectionId, "");
  assert.equal(req.needsConfirm, false);
  assert.equal(req.payload.kind, "ssh");
  assert.equal(req.payload.name, "prod");
  assert.equal(req.payload.host, "10.0.0.5");
  assert.equal(req.payload.port, 22);
  assert.equal(req.payload.auth, "password");
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "sshPassword"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "password"), false);

  const finished = await rpc.handlers.finish(
    {
      id: req.id,
      result: {
        ok: true,
        connection: {
          id: "c-1",
          name: "prod",
          kind: "ssh",
          tags: ["web"],
          readOnly: false,
        },
        target: "deploy@10.0.0.5:22",
      },
    },
    {}
  );
  assert.deepEqual(finished, { ok: true });
  const result = await pending;
  assert.match(result.content, /prod/);
  assert.match(result.content, /c-1/);
  assert.match(result.content, /deploy@10\.0\.0\.5:22/);
  assert.match(result.content, /tags=web/);
  assert.match(result.content, /测试/);
  assert.equal(result.content.includes("password"), false);
  await cleanup();
});

test("remote_save_connection maps only supplied secrets into form fields", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();
  const finishStub = async (id) =>
    rpc.handlers.finish({ id, result: { ok: false, error: "stop" } }, {});

  const pendingSsh = tool.execute(addConnectionInput({ password: "pw-direct" }), context);
  const polledSsh = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polledSsh.requests[0].payload.sshPassword, "pw-direct");
  assert.equal(Object.prototype.hasOwnProperty.call(polledSsh.requests[0].payload, "password"), false);
  await finishStub(polledSsh.requests[0].id);
  await pendingSsh;

  const pendingKey = tool.execute(
    addConnectionInput({
      auth: "key",
      privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n",
      passphrase: "pp",
    }),
    context
  );
  const polledKey = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polledKey.requests[0].payload.sshKey, "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
  assert.equal(polledKey.requests[0].payload.sshPassphrase, "pp");
  assert.equal(Object.prototype.hasOwnProperty.call(polledKey.requests[0].payload, "sshPassword"), false);
  await finishStub(polledKey.requests[0].id);
  await pendingKey;

  const pendingDb = tool.execute(
    {
      kind: "postgres",
      name: "app-db",
      dbHost: "db.local",
      dbPort: 5432,
      dbName: "app",
      dbUser: "app",
      password: "dbpw",
      sshTunnel: "c-ssh",
    },
    context
  );
  const polledDb = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polledDb.requests[0].payload.dbPassword, "dbpw");
  assert.equal(polledDb.requests[0].payload.dbName, "app");
  assert.equal(polledDb.requests[0].payload.dbUser, "app");
  assert.equal(polledDb.requests[0].payload.sshTunnel, "c-ssh");
  await finishStub(polledDb.requests[0].id);
  await pendingDb;

  const pendingS3 = tool.execute(
    {
      kind: "s3",
      name: "bucket",
      s3Bucket: "my-bucket",
      s3AccessKeyId: "AKIA",
      secretAccessKey: "s3-secret",
      sessionToken: "tok",
      s3Region: "us-east-1",
      s3VirtualHostedStyle: true,
    },
    context
  );
  const polledS3 = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polledS3.requests[0].payload.s3SecretAccessKey, "s3-secret");
  assert.equal(polledS3.requests[0].payload.s3SessionToken, "tok");
  assert.equal(polledS3.requests[0].payload.s3VirtualHostedStyle, true);
  assert.equal(Object.prototype.hasOwnProperty.call(polledS3.requests[0].payload, "secretAccessKey"), false);
  await finishStub(polledS3.requests[0].id);
  await pendingS3;
  await cleanup();
});

test("remote_save_connection rejects invalid input without queueing", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();
  const bad = [
    { kind: "oracle", name: "x", host: "h", username: "u" },
    { kind: "ssh", name: "", host: "10.0.0.5", username: "deploy" },
    { kind: "ssh", name: "prod", host: "", username: "deploy" },
    { kind: "ssh", name: "prod", host: "10.0.0.5", port: 70000, username: "deploy" },
    { kind: "ssh", name: "prod", host: "10.0.0.5", username: "deploy", approvalScope: "bogus" },
    { kind: "mysql", name: "app", dbHost: "", dbName: "app", dbUser: "root" },
    { kind: "ssh", name: "prod", host: "10.0.0.5", username: "deploy", password: 123 },
    { kind: "ssh", name: "prod", host: "10.0.0.5", username: "deploy", password: "x".repeat(65537) },
    { kind: "redis", name: "cache", dbHost: "redis.local", dbName: "70000" },
    { kind: "s3", name: "assets", s3Bucket: "", s3AccessKeyId: "AKIA" },
  ];
  for (const input of bad) {
    const res = await tool.execute(input, context);
    assert.match(res.content, /^error:/, JSON.stringify(input).slice(0, 80));
  }
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.deepEqual(polled.requests, []);
  await cleanup();
});

test("remote_save_connection formats failure, cancellation and timeout results", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();

  const p1 = tool.execute(addConnectionInput(), context);
  const req1 = (await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {})).requests[0];
  await rpc.handlers.finish({ id: req1.id, result: { ok: false, error: "连接测试未通过：auth failed" } }, {});
  assert.match((await p1).content, /^error: 连接测试未通过/);

  const p2 = tool.execute(addConnectionInput(), context);
  const req2 = (await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {})).requests[0];
  await rpc.handlers.finish({ id: req2.id, result: { ok: false, cancelled: true } }, {});
  assert.match((await p2).content, /cancelled/);

  const p3 = tool.execute(addConnectionInput(), context);
  const req3 = (await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {})).requests[0];
  await rpc.handlers.finish({ id: req3.id, result: { ok: false, timedOut: true } }, {});
  assert.match((await p3).content, /timed out/);

  const p4 = tool.execute(addConnectionInput(), context);
  const req4 = (await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {})).requests[0];
  await rpc.handlers.finish({ id: req4.id, result: {} }, {});
  assert.match((await p4).content, /无效结果/);
  await cleanup();
});

test("remote_save_connection times out and cancels the queued job", async () => {
  const { ctx, tools } = createMockCtx();
  const cleanup = await createRemoteOps(ctx, { addConnectionTimeoutMs: 20, toolTimeoutMarginMs: 5 });
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();
  const result = await tool.execute(addConnectionInput(), context);
  assert.match(result.content, /timed out/);
  await cleanup();
});

test("remote_save_connection updates an existing connection with a partial raw patch", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context, progressCalls } = makeToolContext();
  const pending = tool.execute(
    {
      connectionId: "c-1",
      kind: "postgres",
      dbHost: "new.db.local",
      password: "newpw",
    },
    context
  );
  assert.deepEqual(progressCalls[0], { status: "queued", action: "update_connection" });
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.equal(polled.requests.length, 1);
  const req = polled.requests[0];
  assert.equal(req.action, "update_connection");
  assert.equal(req.connectionId, "c-1");
  assert.equal(req.needsConfirm, false);
  assert.deepEqual(req.payload, {
    connectionId: "c-1",
    kind: "postgres",
    dbHost: "new.db.local",
    password: "newpw",
  });
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "dbPort"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "dbName"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "dbUser"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "dbPassword"), false);

  await rpc.handlers.finish(
    {
      id: req.id,
      result: {
        ok: true,
        connection: { id: "c-1", name: "app-db", kind: "postgres", tags: [], readOnly: false },
        target: "app@new.db.local:5432/app",
      },
    },
    {}
  );
  const result = await pending;
  assert.match(result.content, /^已更新连接「app-db」（postgres）/);
  assert.match(result.content, /app@new\.db\.local:5432\/app/);
  assert.match(result.content, /测试/);
  assert.equal(result.content.includes("newpw"), false);
  await cleanup();
});

test("remote_save_connection validates update input without queueing", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();
  const bad = [
    { connectionId: "c-1" },
    { connectionId: "c-1", kind: "oracle" },
    { connectionId: 123, kind: "ssh", host: "h", username: "u" },
    { connectionId: "c-1", kind: "ssh", port: 70000, host: "h" },
    { connectionId: "c-1", kind: "s3", s3Endpoint: "ftp://bad" },
    { connectionId: "c-1", kind: "mysql", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n" },
    { connectionId: "c-1", kind: "s3", password: "pw" },
    { connectionId: "c-1", kind: "ssh", secretAccessKey: "s" },
    { connectionId: "c-1", kind: "ssh", password: "x".repeat(65537) },
    { connectionId: "c-1", kind: "postgres", tags: ["a", "a"] },
    { connectionId: "c-1", kind: "ssh", name: "" },
  ];
  for (const input of bad) {
    const res = await tool.execute(input, context);
    assert.match(res.content, /^error:/, JSON.stringify(input).slice(0, 80));
  }
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.deepEqual(polled.requests, []);
  await cleanup();
});

test("remote_save_connection accepts allowed update clearing values", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_save_connection");
  const { context } = makeToolContext();
  const pending = tool.execute(
    {
      connectionId: "c-2",
      kind: "redis",
      name: "cache-renamed",
      tags: [],
      sshTunnel: "",
      dbName: "",
      dbUser: "",
    },
    context
  );
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  const req = polled.requests[0];
  assert.equal(req.action, "update_connection");
  assert.equal(req.payload.sshTunnel, "");
  assert.equal(req.payload.dbName, "");
  assert.equal(req.payload.dbUser, "");
  assert.deepEqual(req.payload.tags, []);
  await rpc.handlers.finish({ id: req.id, result: { ok: false, error: "stop" } }, {});
  await pending;
  await cleanup();
});

test("ssh_exec read-only commands skip confirmation and format output", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const { context } = makeToolContext();

  const pending = tool.execute({ connectionId: "c1", command: "ls -la /tmp" }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  assert.equal(polled.requests.length, 1);
  const req = polled.requests[0];
  assert.equal(req.action, "ssh_exec");
  assert.equal(req.needsConfirm, false);
  assert.equal(req.payload.command, "ls -la /tmp");
  assert.equal(req.payload.timeoutSec, 60);
  assert.equal(req.meta.readOnly, true);

  const finished = await rpc.handlers.finish(
    {
      id: req.id,
      result: { exitCode: 0, stdout: "hello\n", stderr: "", durationMs: 12 },
    },
    {}
  );
  assert.deepEqual(finished, { ok: true });
  const result = await pending;
  assert.match(result.content, /exitCode: 0/);
  assert.match(result.content, /hello/);
  assert.match(result.content, /durationMs: 12/);
  await cleanup();
});

test("permissionAssert delegates to host permission dialog and supports async operations", async () => {
  const bare = createMockCtx();
  const bareCleanup = await createRemoteOps(bare.ctx);
  const missing = await bare.rpc.handlers.permissionAssert(
    { requestId: "r1", sessionID: "ses_1", action: "remote_ops", resources: ["c1"] },
    {}
  );
  assert.deepEqual(missing, { ok: false, denied: false, error: "宿主权限弹窗不可用" });
  assert.equal(
    (await bare.rpc.handlers.permissionAssert(
      { requestId: "r1", sessionID: "", action: "remote_ops", resources: [] },
      {}
    )).ok,
    false
  );
  await bareCleanup();

  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const hooks = [];
  ctx.permission = {
    async assert(input) {
      calls.push(input);
    },
    async hook(name, callback) {
      hooks.push({ name, callback });
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx);
  assert.equal(hooks.length, 1);
  assert.equal(hooks[0].name, "evaluate");
  const evaluateEvent = {
    action: "remote_ops",
    effect: "allow",
    metadata: { reason: "高风险操作", command: "rm -rf /tmp/x" },
  };
  await hooks[0].callback(evaluateEvent);
  assert.equal(evaluateEvent.effect, "allow");
  assert.equal(evaluateEvent.message, "高风险操作\nrm -rf /tmp/x");
  const summaryEvent = {
    action: "remote_ops",
    effect: "allow",
    metadata: { reason: "确认一下", summary: "sql: DROP TABLE t" },
  };
  await hooks[0].callback(summaryEvent);
  assert.equal(summaryEvent.effect, "allow");
  assert.equal(summaryEvent.message, "确认一下\nsql: DROP TABLE t");
  const noReasonEvent = { action: "remote_ops", effect: "allow", metadata: {} };
  await hooks[0].callback(noReasonEvent);
  assert.equal(noReasonEvent.effect, "allow");
  assert.equal(noReasonEvent.message, undefined);
  const otherEvent = { action: "read", effect: "allow" };
  await hooks[0].callback(otherEvent);
  assert.equal(otherEvent.effect, "allow");

  const request = {
    requestId: "r2",
    sessionID: "ses_1",
    agent: "build",
    action: "remote_ops",
    resources: ["c1"],
    save: ["c1"],
    metadata: { tool: "ssh_exec", connectionName: "prod-web" },
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
  };
  const allowed = await rpc.handlers.permissionAssert(request, {});
  assert.deepEqual(allowed, { ok: true, denied: false, error: "", decision: "once" });
  assert.deepEqual(calls[0], {
    sessionID: "ses_1",
    agent: "build",
    action: "remote_ops",
    resources: ["c1"],
    save: ["c1"],
    metadata: {
      tool: "ssh_exec",
      connectionName: "prod-web",
      remoteOpsRequestId: "r2",
    },
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
  });

  ctx.permission.assert = async () => {
    throw new Error("用户拒绝执行");
  };
  const denied = await rpc.handlers.permissionAssert(request, {});
  assert.deepEqual(denied, { ok: false, denied: true, error: "用户拒绝执行" });

  const invalid = await rpc.handlers.permissionAssert(
    { requestId: "r3", sessionID: "", action: "remote_ops", resources: [] },
    {}
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.denied, false);
  assert.match(invalid.error, /参数无效/);

  ctx.permission.assert = async (input) => {
    calls.push(input);
  };
  const started = await rpc.handlers.operationStart(
    {
      requestId: "perm-op",
      method: "permissionAssert",
      payload: {
        requestId: "perm-op",
        sessionID: "ses_1",
        action: "remote_ops",
        resources: ["c1"],
      },
    },
    {}
  );
  assert.deepEqual(started, { ok: true, error: "" });
  const polled = await rpc.handlers.operationPoll({ requestId: "perm-op", waitSec: 1 }, {});
  assert.equal(polled.done, true);
  assert.deepEqual(JSON.parse(polled.result), {
    ok: true,
    denied: false,
    error: "",
    decision: "once",
  });
  await cleanup();
});

test("permissionAssert reports always and once from correlated events", async () => {
  const { ctx, rpc } = createMockCtx();
  const eventMock = createEventMock();
  ctx.event = eventMock.ctx.event;
  const calls = [];
  let reply = "always";
  let hostCounter = 0;
  ctx.permission = {
    async assert(input) {
      calls.push(input);
      hostCounter += 1;
      const hostId = `per_host_${hostCounter}`;
      eventMock.emit({
        type: "permission.asked",
        data: {
          id: hostId,
          sessionID: "ses_1",
          action: "remote_ops",
          resources: ["c1"],
          metadata: input.metadata,
        },
      });
      eventMock.emit({
        type: "permission.replied",
        data: { sessionID: "ses_1", requestID: hostId, reply },
      });
    },
    async hook() {
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx);
  const base = {
    sessionID: "ses_1",
    action: "remote_ops",
    resources: ["c1"],
    metadata: {
      tool: "ssh_exec",
      connectionName: "prod-web",
      remoteOpsRequestId: "stale-id",
    },
  };
  const always = await rpc.handlers.permissionAssert(
    { ...base, requestId: "req-always" },
    {}
  );
  assert.deepEqual(always, { ok: true, denied: false, error: "", decision: "always" });
  assert.equal(calls[0].metadata.remoteOpsRequestId, "req-always");
  assert.equal(calls[0].metadata.tool, "ssh_exec");
  assert.equal(calls[0].metadata.connectionName, "prod-web");
  assert.equal(base.metadata.remoteOpsRequestId, "stale-id");

  reply = "once";
  const once = await rpc.handlers.permissionAssert({ ...base, requestId: "req-once" }, {});
  assert.deepEqual(once, { ok: true, denied: false, error: "", decision: "once" });
  assert.equal(calls[1].metadata.remoteOpsRequestId, "req-once");
  assert.equal(calls[1].metadata.tool, "ssh_exec");
  assert.equal(calls[1].metadata.connectionName, "prod-web");
  await cleanup();
});

test("permissionAssert waits briefly for delayed reply events", async () => {
  const { ctx, rpc } = createMockCtx();
  const eventMock = createEventMock();
  ctx.event = eventMock.ctx.event;
  let hostCounter = 0;
  ctx.permission = {
    async assert(input) {
      hostCounter += 1;
      const hostId = `per_delayed_${hostCounter}`;
      eventMock.emit({
        type: "permission.asked",
        data: {
          id: hostId,
          sessionID: "ses_1",
          action: "remote_ops",
          resources: ["c1"],
          metadata: input.metadata,
        },
      });
      if (input.metadata.remoteOpsRequestId === "req-delayed") {
        setTimeout(() => {
          eventMock.emit({
            type: "permission.replied",
            data: { sessionID: "ses_1", requestID: hostId, reply: "always" },
          });
        }, 5);
      }
    },
    async hook() {
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 30 });
  const delayed = await rpc.handlers.permissionAssert(
    {
      requestId: "req-delayed",
      sessionID: "ses_1",
      action: "remote_ops",
      resources: ["c1"],
    },
    {}
  );
  assert.deepEqual(delayed, { ok: true, denied: false, error: "", decision: "always" });

  const startedAt = Date.now();
  const silent = await rpc.handlers.permissionAssert(
    {
      requestId: "req-silent",
      sessionID: "ses_1",
      action: "remote_ops",
      resources: ["c1"],
    },
    {}
  );
  const elapsed = Date.now() - startedAt;
  assert.deepEqual(silent, { ok: true, denied: false, error: "", decision: "once" });
  assert.ok(elapsed >= 20, `expected to wait for reply window, elapsed=${elapsed}`);
  await cleanup();
});

test("permissionAssert isolates concurrent requests and ignores unrelated events", async () => {
  const { ctx, rpc } = createMockCtx();
  const eventMock = createEventMock();
  ctx.event = eventMock.ctx.event;
  const asked = [];
  ctx.permission = {
    async assert(input) {
      const hostId = input.metadata.remoteOpsRequestId === "r-a" ? "per_a" : "per_b";
      asked.push(hostId);
      eventMock.emit({
        type: "permission.asked",
        data: {
          id: hostId,
          sessionID: "ses_1",
          action: "remote_ops",
          resources: ["c1"],
          metadata: input.metadata,
        },
      });
    },
    async hook() {
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 100 });
  const request = (requestId) => ({
    requestId,
    sessionID: "ses_1",
    action: "remote_ops",
    resources: ["c1"],
  });
  const first = rpc.handlers.permissionAssert(request("r-a"), {});
  const second = rpc.handlers.permissionAssert(request("r-b"), {});
  assert.deepEqual(asked, ["per_a", "per_b"]);
  eventMock.emit({
    type: "permission.replied",
    data: { sessionID: "ses_1", requestID: "per_a", reply: "always" },
  });
  eventMock.emit({
    type: "permission.replied",
    data: { sessionID: "ses_1", requestID: "unrelated", reply: "reject" },
  });
  eventMock.emit({
    type: "permission.replied",
    data: { sessionID: "ses_1", requestID: "per_b", reply: "once" },
  });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { ok: true, denied: false, error: "", decision: "always" });
  assert.deepEqual(b, { ok: true, denied: false, error: "", decision: "once" });
  await cleanup();
});

test("permissionAssert degrades to once without usable event stream and cleanup aborts subscription", async () => {
  const throwing = createMockCtx();
  throwing.ctx.event = {
    subscribe() {
      throw new Error("event bus unavailable");
    },
  };
  throwing.ctx.permission = {
    async assert() {},
    async hook() {
      return { async dispose() {} };
    },
  };
  const throwingCleanup = await createRemoteOps(throwing.ctx);
  const degraded = await throwing.rpc.handlers.permissionAssert(
    {
      requestId: "r-degraded",
      sessionID: "ses_1",
      action: "remote_ops",
      resources: ["c1"],
    },
    {}
  );
  assert.deepEqual(degraded, { ok: true, denied: false, error: "", decision: "once" });
  await throwingCleanup();

  const { ctx, rpc } = createMockCtx();
  const eventMock = createEventMock();
  ctx.event = eventMock.ctx.event;
  ctx.permission = {
    async assert() {},
    async hook() {
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 10 });
  assert.equal(eventMock.subscribers.length, 1);
  assert.deepEqual(eventMock.subscribers[0].options.types, [
    "permission.asked",
    "permission.replied",
  ]);
  assert.equal(eventMock.subscribers[0].options.signal.aborted, false);
  const ok = await rpc.handlers.permissionAssert(
    {
      requestId: "r-clean",
      sessionID: "ses_1",
      action: "remote_ops",
      resources: ["c1"],
    },
    {}
  );
  assert.deepEqual(ok, { ok: true, denied: false, error: "", decision: "once" });
  await cleanup();
  assert.equal(eventMock.subscribers[0].options.signal.aborted, true);
});

test("confirmed tool jobs include the host permission context from the tool call", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const pending = tool.execute(
    { connectionId: "c1", command: "rm -rf /tmp/x", timeoutSec: 30 },
    {
      sessionID: "ses_1",
      agent: "build",
      messageID: "msg_1",
      id: "call_1",
      async progress() {},
    }
  );
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  const req = polled.requests[0];
  assert.equal(req.needsConfirm, true);
  assert.deepEqual(req.meta.permission, {
    sessionID: "ses_1",
    agent: "build",
    source: { type: "tool", messageID: "msg_1", id: "call_1" },
  });
  await rpc.handlers.finish({ id: req.id, result: { exitCode: 0, stdout: "", stderr: "" } }, {});
  await pending;
  await cleanup();
});

test("ssh_exec write commands require confirmation", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const { context, progressCalls } = makeToolContext();

  const pending = tool.execute({ connectionId: "c1", command: "rm -rf /tmp/x", timeoutSec: 30 }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  const req = polled.requests[0];
  assert.equal(req.needsConfirm, true);
  assert.equal(req.payload.timeoutSec, 30);
  assert.equal(req.meta.readOnly, false);
  assert.deepEqual(progressCalls[1], { status: "waiting_confirmation", action: "ssh_exec" });

  await rpc.handlers.finish({ id: req.id, result: { exitCode: 0, stdout: "done", stderr: "" } }, {});
  const result = await pending;
  assert.match(result.content, /done/);
  await cleanup();
});

test("ssh_upload and ssh_download queue confirmed transfers and format results", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const upload = tools.get("ssh_upload");
  const download = tools.get("ssh_download");
  assert.ok(upload);
  assert.ok(download);

  const upCtx = makeToolContext();
  const upPending = upload.execute(
    { connectionId: "c1", localPath: "/tmp/a.txt", remotePath: "/srv/a.txt", timeoutSec: 120 },
    upCtx.context
  );
  const upPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  const upReq = upPoll.requests[0];
  assert.equal(upReq.action, "ssh_upload");
  assert.equal(upReq.needsConfirm, true);
  assert.equal(upReq.meta.readOnly, false);
  assert.equal(upReq.payload.localPath, "/tmp/a.txt");
  assert.equal(upReq.payload.remotePath, "/srv/a.txt");
  assert.equal(upReq.payload.timeoutSec, 120);
  assert.deepEqual(upCtx.progressCalls[1], { status: "waiting_confirmation", action: "ssh_upload" });
  await rpc.handlers.finish(
    {
      id: upReq.id,
      result: {
        action: "ssh_upload",
        localPath: "/tmp/a.txt",
        remotePath: "/srv/a.txt",
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 34,
      },
    },
    {}
  );
  const upResult = await upPending;
  assert.match(upResult.content, /uploaded: \/tmp\/a\.txt -> \/srv\/a\.txt/);
  assert.match(upResult.content, /durationMs: 34/);

  const downCtx = makeToolContext();
  const downPending = download.execute(
    { connectionId: "c1", remotePath: "/srv/b.txt", localPath: "out/b.txt" },
    downCtx.context
  );
  const downPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  const downReq = downPoll.requests[0];
  assert.equal(downReq.action, "ssh_download");
  assert.equal(downReq.needsConfirm, true);
  assert.equal(downReq.meta.readOnly, true);
  assert.equal(downReq.payload.timeoutSec, 300);
  assert.deepEqual(downCtx.progressCalls[1], { status: "waiting_confirmation", action: "ssh_download" });
  await rpc.handlers.finish(
    {
      id: downReq.id,
      result: {
        action: "ssh_download",
        localPath: "/ws/out/b.txt",
        remotePath: "/srv/b.txt",
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 12,
      },
    },
    {}
  );
  const downResult = await downPending;
  assert.match(downResult.content, /downloaded: \/srv\/b\.txt -> \/ws\/out\/b\.txt/);

  const upCancelCtx = makeToolContext();
  const upCancelPending = upload.execute(
    { connectionId: "c1", localPath: "a.txt", remotePath: "/srv/a.txt" },
    upCancelCtx.context
  );
  const cancelPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  await rpc.handlers.finish(
    { id: cancelPoll.requests[0].id, result: { action: "ssh_upload", cancelled: true } },
    {}
  );
  assert.match((await upCancelPending).content, /status: cancelled/);

  const badLocal = await upload.execute(
    { connectionId: "c1", localPath: "", remotePath: "/srv/a.txt" },
    makeToolContext().context
  );
  assert.match(badLocal.content, /error: .*localPath/);
  const badRemote = await download.execute(
    { connectionId: "c1", remotePath: "", localPath: "a.txt" },
    makeToolContext().context
  );
  assert.match(badRemote.content, /error: .*remotePath/);
  const badTimeout = await upload.execute(
    { connectionId: "c1", localPath: "a.txt", remotePath: "/srv/a.txt", timeoutSec: 0 },
    makeToolContext().context
  );
  assert.match(badTimeout.content, /error: timeoutSec/);
  await cleanup();
});

test("db_query classifies SQL, clamps maxRows and renders rows", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("db_query");

  const readCtx = makeToolContext();
  const readPending = tool.execute({ connectionId: "db1", sql: "SELECT id, name FROM users", maxRows: 1 }, readCtx.context);
  const readPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["db1"] }, {});
  const readReq = readPoll.requests[0];
  assert.equal(readReq.action, "db_query");
  assert.equal(readReq.needsConfirm, false);
  assert.equal(readReq.payload.sql, "SELECT id, name FROM users");
  assert.equal(readReq.payload.maxRows, 1);
  assert.equal(readReq.payload.timeoutSec, 60);
  await rpc.handlers.finish(
    {
      id: readReq.id,
      result: {
        columns: ["id", "name"],
        rows: [
          ["1", "alice"],
          ["2", "bob"],
        ],
        exitCode: 0,
        stderr: "",
      },
    },
    {}
  );
  const readResult = await readPending;
  assert.match(readResult.content, /columns: id \| name/);
  assert.match(readResult.content, /1 \| alice/);
  assert.match(readResult.content, /truncated/);

  const writeCtx = makeToolContext();
  const writePending = tool.execute({ connectionId: "db1", sql: "DELETE FROM users" }, writeCtx.context);
  const writePoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["db1"] }, {});
  const writeReq = writePoll.requests[0];
  assert.equal(writeReq.needsConfirm, true);
  assert.equal(writeReq.payload.maxRows, 200);
  await rpc.handlers.finish({ id: writeReq.id, result: { columns: [], rows: [], exitCode: 0 } }, {});
  await writePending;
  await cleanup();
});

test("db_query surfaces database errors from the GUI", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("db_query");
  const { context } = makeToolContext();
  const pending = tool.execute({ connectionId: "db1", sql: "SELECT 1" }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["db1"] }, {});
  await rpc.handlers.finish(
    {
      id: polled.requests[0].id,
      result: { error: "未找到 mysql 客户端，请先安装 mysql 命令行工具", exitCode: undefined },
    },
    {}
  );
  const result = await pending;
  assert.match(result.content, /未找到 mysql 客户端/);
  await cleanup();
});

test("db_schema is always read-only and returns formatted schema rows", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("db_schema");
  const { context } = makeToolContext();
  const pending = tool.execute({ connectionId: "pg1", table: "users" }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["pg1"] }, {});
  const req = polled.requests[0];
  assert.equal(req.action, "db_schema");
  assert.equal(req.needsConfirm, false);
  assert.deepEqual(req.payload, { table: "users", timeoutSec: 60 });
  await rpc.handlers.finish(
    {
      id: req.id,
      result: {
        sql: "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'",
        columns: ["column_name"],
        rows: [["id"], ["name"]],
        exitCode: 0,
      },
    },
    {}
  );
  const result = await pending;
  assert.match(result.content, /information_schema\.columns/);
  assert.match(result.content, /id/);
  await cleanup();
});

test("a job for an unconnected connection fails with a panel hint", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const { context } = makeToolContext();
  const pending = tool.execute({ connectionId: "c1", command: "ls" }, context);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
    assert.equal(polled.requests.length, 0);
  } finally {
    Date.now = realNow;
  }
  const result = await pending;
  assert.match(result.content, /右侧面板/);
  await cleanup();
});

test(
  "a job that no window ever polls fails after the unclaimed timeout",
  { timeout: 1500 },
  async () => {
    const { ctx, tools } = createMockCtx();
    const cleanup = await createRemoteOps(ctx, { unclaimedTimeoutMs: 20 });
    const { context } = makeToolContext();
    const result = await tools.get("remote_list_connections").execute({}, context);
    assert.match(result.content, /右侧面板|面板未响应/);
    const ssh = await tools.get("ssh_exec").execute({ connectionId: "c1", command: "ls" }, context);
    assert.match(ssh.content, /右侧面板|面板未响应|未开启/);
    await cleanup();
  }
);

test("a tool timeout cancels the queued job and reports timed out", async () => {
  const { ctx, tools } = createMockCtx();
  const cleanup = await createRemoteOps(ctx, { defaultSshTimeoutSec: 0.02, toolTimeoutMarginMs: 5 });
  const tool = tools.get("ssh_exec");
  const { context } = makeToolContext();
  const result = await tool.execute({ connectionId: "c1", command: "sleep 99" }, context);
  assert.match(result.content, /timed out/);
  await cleanup();
});

test("aborting the tool signals cancellation and the next poll tells the runner to kill", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const { context, controller } = makeToolContext();
  const pending = tool.execute({ connectionId: "c1", command: "sleep 99" }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  const jobId = polled.requests[0].id;
  controller.abort();
  const result = await pending;
  assert.match(result.content, /cancelled/);
  const poll2 = await rpc.handlers.poll({ clientId: "w", running: [jobId], connected: ["c1"] }, {});
  assert.deepEqual(poll2.cancelled, [jobId]);
  const finished = await rpc.handlers.finish({ id: jobId, result: { exitCode: 0 } }, {});
  assert.deepEqual(finished, { ok: false });
  await cleanup();
});

test("an already aborted signal does not create a job", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("ssh_exec");
  const { context, controller } = makeToolContext();
  controller.abort();
  const result = await tool.execute({ connectionId: "c1", command: "ls" }, context);
  assert.match(result.content, /cancelled/);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
  assert.deepEqual(polled.requests, []);
  await cleanup();
});

test("invalid tool inputs fail fast without queueing", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const { context } = makeToolContext();

  const ssh = tools.get("ssh_exec");
  assert.match((await ssh.execute({ connectionId: "", command: "ls" }, context)).content, /connectionId/);
  assert.match((await ssh.execute({ connectionId: "c1", command: "  " }, context)).content, /命令/);
  assert.match(
    (await ssh.execute({ connectionId: "c1", command: "ls", timeoutSec: 0 }, context)).content,
    /timeoutSec/
  );

  const query = tools.get("db_query");
  assert.match((await query.execute({ connectionId: "db", sql: "" }, context)).content, /SQL/);
  assert.match(
    (await query.execute({ connectionId: "db", sql: "SELECT 1", maxRows: 999 }, context)).content,
    /maxRows/
  );

  const schema = tools.get("db_schema");
  assert.match((await schema.execute({ connectionId: "" }, context)).content, /connectionId/);

  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1", "db"] }, {});
  assert.deepEqual(polled.requests, []);
  await cleanup();
});

test("cleanup disposes registrations and rejects pending jobs", async () => {
  const { ctx, tools, rpc, getToolsDisposed } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("remote_list_connections");
  const { context } = makeToolContext();
  const pending = tool.execute({}, context);
  await cleanup();
  const result = await pending;
  assert.match(result.content, /plugin unloaded/);
  assert.equal(rpc.disposed, 1);
  assert.equal(getToolsDisposed(), 1);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: [] }, {});
  assert.deepEqual(polled.requests, []);
});

test("driverStatus returns the injected driver status", async () => {
  const { ctx, rpc } = createMockCtx();
  const statusObj = {
    builtin: true,
    mysql: true,
    postgres: true,
    redis: true,
    s3: true,
    runtime: "bun",
    version: "1.4.4",
  };
  const fake = {
    status: () => statusObj,
    runQuery: async () => ({}),
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  assert.deepEqual(await rpc.handlers.driverStatus({}, {}), { ...statusObj, ssh: true });
  const definition = rpc.definition.methods.driverStatus;
  assert.equal(definition.output.properties.s3.type, "boolean");
  assert.ok(definition.output.required.includes("s3"));
  assert.equal(definition.output.properties.ssh.type, "boolean");
  assert.ok(definition.output.required.includes("ssh"));
  await cleanup();
});

test("SSH RPC handlers validate inputs, redact secrets and delegate to the ssh driver", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fake = {
    probe: async (input) => {
      calls.push(["probe", input]);
      return { ok: true, error: "", hostKeyLine: "h ssh-ed25519 AAA" };
    },
    exec: async (input) => {
      calls.push(["exec", input]);
      return { stdout: "ok\n", stderr: "", exitCode: 0, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    },
    transfer: async (input) => {
      calls.push(["transfer", input]);
      return { error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    },
    tunnelStart: async (input) => {
      calls.push(["tunnelStart", input]);
      return { ok: true, tunnelId: "t1", port: 41000, error: "", hostKeyLine: "" };
    },
    tunnelStop: (id) => {
      calls.push(["tunnelStop", id]);
      return true;
    },
    tunnelStatus: (id) => {
      calls.push(["tunnelStatus", id]);
      return { status: "open", error: "" };
    },
    cancelAction: (id) => {
      calls.push(["cancel", id]);
      return true;
    },
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { sshDriver: fake });
  const base = {
    requestId: "r1",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    password: "pw-secret",
    privateKey: "",
    passphrase: "",
    knownHosts: "",
    timeoutSec: 30,
  };
  const probe = await rpc.handlers.sshProbe(base, {});
  assert.equal(probe.ok, true);
  assert.equal(probe.hostKeyLine, "h ssh-ed25519 AAA");
  assert.equal(calls[0][0], "probe");
  assert.equal(calls[0][1].password, "pw-secret");

  const exec = await rpc.handlers.sshExec({ ...base, command: "ls" }, {});
  assert.equal(exec.stdout, "ok\n");
  assert.equal(exec.exitCode, 0);
  assert.equal(calls[1][0], "exec");
  assert.equal(calls[1][1].command, "ls");

  const transfer = await rpc.handlers.sshTransfer(
    { ...base, direction: "upload", localPath: "/tmp/a", remotePath: "/srv/a" },
    {}
  );
  assert.equal(transfer.error, "");
  assert.equal(calls[2][0], "transfer");
  assert.equal(calls[2][1].direction, "upload");

  const tunnel = await rpc.handlers.sshTunnelStart(
    { ...base, targetHost: "db.internal", targetPort: 3306 },
    {}
  );
  assert.deepEqual(tunnel, { ok: true, tunnelId: "t1", port: 41000, error: "", hostKeyLine: "" });
  assert.equal(calls[3][0], "tunnelStart");
  assert.equal((await rpc.handlers.sshTunnelStop({ tunnelId: "t1" }, {})).ok, true);
  assert.equal((await rpc.handlers.sshTunnelStatus({ tunnelId: "t1" }, {})).status, "open");
  assert.equal((await rpc.handlers.sshCancel({ requestId: "r1" }, {})).ok, true);

  const started = await rpc.handlers.operationStart(
    {
      requestId: "op-1",
      method: "sshExec",
      payload: { ...base, requestId: "op-1", command: "ls" },
    },
    {}
  );
  assert.deepEqual(started, { ok: true, error: "" });
  const polled = await rpc.handlers.operationPoll({ requestId: "op-1", waitSec: 1 }, {});
  assert.equal(polled.done, true);
  const parsed = JSON.parse(polled.result);
  assert.equal(parsed.stdout, "ok\n");
  assert.equal(parsed.exitCode, 0);
  const unsupported = await rpc.handlers.operationStart(
    { requestId: "op-2", method: "rm", payload: {} },
    {}
  );
  assert.equal(unsupported.ok, false);
  const missing = await rpc.handlers.operationPoll({ requestId: "missing-op" }, {});
  assert.equal(missing.done, true);
  assert.match(JSON.parse(missing.result).error, /不存在|过期/);

  const invalid = await rpc.handlers.sshExec({ ...base, command: "" }, {});
  assert.match(invalid.error, /command/);
  const invalidTransfer = await rpc.handlers.sshTransfer(
    { ...base, direction: "move", localPath: "/a", remotePath: "/b" },
    {}
  );
  assert.match(invalidTransfer.error, /direction/);
  const noAuth = await rpc.handlers.sshProbe({ ...base, password: "", privateKey: "" }, {});
  assert.match(noAuth.error, /password 或 privateKey/);

  // Driver errors are redacted before leaving RPC.
  fake.exec = async () => ({ stdout: "", stderr: "", exitCode: null, error: "bad pw-secret", cancelled: false, timedOut: false, hostKeyLine: "" });
  const leaked = await rpc.handlers.sshExec({ ...base, command: "ls" }, {});
  assert.match(leaked.error, /\[REDACTED\]/);
  assert.equal(leaked.error.includes("pw-secret"), false);
  await cleanup();
});

test("dbRun validates input without calling the driver", async () => {
  const { ctx, rpc } = createMockCtx();
  let calls = 0;
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async () => {
      calls += 1;
      return {};
    },
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const invalids = [
    {},
    {
      requestId: "r1",
      kind: "oracle",
      host: "h",
      port: 3306,
      username: "u",
      password: "p",
      database: "d",
      sql: "SELECT 1",
      timeoutSec: 5,
    },
    {
      requestId: "r1",
      kind: "mysql",
      host: "h",
      port: 0,
      username: "u",
      password: "p",
      database: "d",
      sql: "SELECT 1",
      timeoutSec: 5,
    },
    {
      requestId: "r1",
      kind: "mysql",
      host: "h",
      port: 3306,
      username: "u",
      password: "p",
      database: "d",
      sql: "   ",
      timeoutSec: 5,
    },
    {
      requestId: "r1",
      kind: "mysql",
      host: "h",
      port: 3306,
      username: "u",
      password: "p",
      database: "d",
      sql: "SELECT 1",
      timeoutSec: 0,
    },
    {
      requestId: "x".repeat(129),
      kind: "mysql",
      host: "h",
      port: 3306,
      username: "u",
      password: "p",
      database: "d",
      sql: "SELECT 1",
      timeoutSec: 5,
    },
  ];
  for (const input of invalids) {
    const result = await rpc.handlers.dbRun(input, {});
    assert.match(result.error, /参数无效/);
    assert.deepEqual(result.rows, []);
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  }
  assert.equal(calls, 0);
  await cleanup();
});

test("dbRun delegates valid queries and returns driver results", async () => {
  const { ctx, rpc } = createMockCtx();
  let lastInput = null;
  const fakeResult = {
    columns: ["Database"],
    rows: [["xinhui"]],
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
  };
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async (input) => {
      lastInput = input;
      return fakeResult;
    },
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const input = {
    requestId: "r1",
    kind: "mysql",
    host: "db.local",
    port: 3306,
    username: "app",
    password: "secret-pw",
    database: "app",
    sql: "SHOW DATABASES",
    timeoutSec: 10,
  };
  const result = await rpc.handlers.dbRun(input, {});
  assert.deepEqual(result, fakeResult);
  assert.deepEqual(lastInput, input);
  const definition = rpc.definition.methods.dbRun;
  assert.equal(definition.input.additionalProperties, false);
  assert.equal(definition.output.additionalProperties, false);
  await cleanup();
});

test("dbCancel reports whether a query was cancelled and cleanup cancels all", async () => {
  const { ctx, rpc } = createMockCtx();
  const cancelledIds = [];
  let cancelAllCount = 0;
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async () => ({}),
    cancelQuery: (id) => {
      cancelledIds.push(id);
      return id === "r1";
    },
    cancelAll: () => {
      cancelAllCount += 1;
      return 0;
    },
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  assert.deepEqual(await rpc.handlers.dbCancel({ requestId: "r1" }, {}), { ok: true });
  assert.deepEqual(await rpc.handlers.dbCancel({ requestId: "missing" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.dbCancel({ requestId: "" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.dbCancel({}, {}), { ok: false });
  assert.deepEqual(cancelledIds, ["r1", "missing"]);
  await cleanup();
  assert.equal(cancelAllCount, 1);
});

test("dbRun validates optional maxRows and forwards it to the driver", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async (input) => {
      calls.push(input);
      return { columns: [], rows: [], affectedRows: 0, error: "", cancelled: false, timedOut: false };
    },
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const base = {
    requestId: "r1",
    kind: "mysql",
    host: "db.local",
    port: 3306,
    username: "app",
    password: "pw",
    database: "app",
    sql: "SELECT 1",
    timeoutSec: 5,
  };
  const bad = await rpc.handlers.dbRun({ ...base, maxRows: 201 }, {});
  assert.match(bad.error, /参数无效/);
  assert.equal(calls.length, 0);
  const ok = await rpc.handlers.dbRun({ ...base, maxRows: 7 }, {});
  assert.equal(ok.error, "");
  assert.equal(calls[0].maxRows, 7);
  const omitted = await rpc.handlers.dbRun(base, {});
  assert.equal(omitted.error, "");
  assert.equal(Object.prototype.hasOwnProperty.call(calls[1], "maxRows"), false);
  await cleanup();
});

test("dbRun forwards truncation metadata and tool output mentions it", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async () => ({
      columns: ["a"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      truncated: true,
    }),
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const tool = tools.get("db_query");
  const { context } = makeToolContext();
  const pending = tool.execute({ connectionId: "db1", sql: "SELECT a FROM big" }, context);
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["db1"] }, {});
  const req = polled.requests[0];
  const driverResult = await rpc.handlers.dbRun(
    {
      requestId: "r1",
      kind: "mysql",
      host: "h",
      port: 3306,
      username: "u",
      password: "p",
      database: "d",
      sql: "SELECT a FROM big",
      timeoutSec: 5,
    },
    {}
  );
  assert.equal(driverResult.truncated, true);
  await rpc.handlers.finish(
    {
      id: req.id,
      result: { columns: ["a"], rows: [["1"]], exitCode: 0, truncated: true },
    },
    {}
  );
  const result = await pending;
  assert.match(result.content, /truncated/);
  await cleanup();
});

test("dbRun catch path redacts the database password", async () => {
  const { ctx, rpc } = createMockCtx();
  const fake = {
    status: () => ({ builtin: true, mysql: true, postgres: true, redis: true, s3: true, runtime: "bun", version: "1.4.4" }),
    runQuery: async () => {
      throw new Error("boom mysql://u:secret-pw@db.local/app password=secret-pw");
    },
    cancelQuery: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const result = await rpc.handlers.dbRun(
    {
      requestId: "r1",
      kind: "mysql",
      host: "db.local",
      port: 3306,
      username: "app",
      password: "secret-pw",
      database: "app",
      sql: "SELECT 1",
      timeoutSec: 5,
    },
    {}
  );
  assert.match(result.error, /\[REDACTED\]/);
  assert.ok(!result.error.includes("secret-pw"));
  await cleanup();
});

test("redisRun validates input without calling the Redis driver", async () => {
  const { ctx, rpc } = createMockCtx();
  let calls = 0;
  const fakeRedis = {
    runCommand: async () => {
      calls += 1;
      return {};
    },
    cancelCommand: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { redisDriver: fakeRedis });
  const base = {
    requestId: "r1",
    host: "redis.local",
    port: 6379,
    username: "",
    password: "",
    database: "0",
    args: ["GET", "k"],
    timeoutSec: 5,
  };
  const invalids = [
    {},
    { ...base, requestId: "" },
    { ...base, requestId: "x".repeat(129) },
    { ...base, host: "" },
    { ...base, host: "x".repeat(256) },
    { ...base, port: 0 },
    { ...base, port: 70000 },
    { ...base, username: "x".repeat(129) },
    { ...base, password: 123 },
    { ...base, database: "x" },
    { ...base, database: "70000" },
    { ...base, args: [] },
    { ...base, args: "GET" },
    { ...base, args: ["GET", 1] },
    { ...base, args: ["   "] },
    { ...base, args: ["GE T"] },
    { ...base, args: ["GET", "x".repeat(70000)] },
    { ...base, timeoutSec: 0 },
    { ...base, timeoutSec: 3601 },
  ];
  for (const input of invalids) {
    const result = await rpc.handlers.redisRun(input, {});
    assert.match(result.error, /参数无效/, JSON.stringify(input));
    assert.equal(result.resultText, "");
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  }
  assert.equal(calls, 0);

  const definition = rpc.definition.methods.redisRun;
  assert.equal(definition.input.additionalProperties, false);
  assert.equal(definition.output.additionalProperties, false);
  const cancelDef = rpc.definition.methods.redisCancel;
  assert.equal(cancelDef.input.additionalProperties, false);
  assert.equal(cancelDef.output.additionalProperties, false);
  await cleanup();
});

test("redisRun delegates valid commands, defaults database and returns driver results", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fakeResult = {
    resultText: '"v"',
    error: "",
    cancelled: false,
    timedOut: false,
    truncated: true,
  };
  const fakeRedis = {
    runCommand: async (input) => {
      calls.push(input);
      return fakeResult;
    },
    cancelCommand: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { redisDriver: fakeRedis });
  const input = {
    requestId: "r1",
    host: "redis.local",
    port: 6379,
    username: "acl",
    password: "secret-pw",
    database: "2",
    args: ["GET", "k"],
    timeoutSec: 10,
  };
  const result = await rpc.handlers.redisRun(input, {});
  assert.deepEqual(result, fakeResult);
  assert.deepEqual(calls[0], input);

  const emptyDb = await rpc.handlers.redisRun({ ...input, requestId: "r2", database: "" }, {});
  assert.equal(emptyDb.error, "");
  assert.equal(calls[1].database, "0");
  await cleanup();
});

test("redisRun catch path redacts password-only encoded Redis URLs", async () => {
  const { ctx, rpc } = createMockCtx();
  const fakeRedis = {
    runCommand: async () => {
      throw new Error("boom redis://:p%40ss@redis.local:6379/0 password=p@ss");
    },
    cancelCommand: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { redisDriver: fakeRedis });
  const result = await rpc.handlers.redisRun(
    {
      requestId: "r1",
      host: "redis.local",
      port: 6379,
      username: "",
      password: "p@ss",
      database: "0",
      args: ["PING"],
      timeoutSec: 5,
    },
    {}
  );
  assert.match(result.error, /\[REDACTED\]/);
  assert.ok(!result.error.includes("p@ss"));
  assert.ok(!result.error.includes("p%40ss"));
  assert.equal(result.resultText, "");
  await cleanup();
});

test("redisRun redacts driver-returned errors too", async () => {
  const { ctx, rpc } = createMockCtx();
  const fakeRedis = {
    runCommand: async () => ({
      resultText: "",
      error: "failed redis://:p%40ss@redis.local:6379/0 password=p@ss",
      cancelled: false,
      timedOut: false,
    }),
    cancelCommand: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { redisDriver: fakeRedis });
  const result = await rpc.handlers.redisRun(
    {
      requestId: "r1",
      host: "redis.local",
      port: 6379,
      username: "",
      password: "p@ss",
      database: "0",
      args: ["PING"],
      timeoutSec: 5,
    },
    {}
  );
  assert.match(result.error, /\[REDACTED\]/);
  assert.ok(!result.error.includes("p@ss"));
  assert.ok(!result.error.includes("p%40ss"));
  await cleanup();
});

test("redisCancel reports whether a command was cancelled and cleanup cancels all", async () => {
  const { ctx, rpc } = createMockCtx();
  const cancelledIds = [];
  let cancelAllCount = 0;
  const fakeRedis = {
    runCommand: async () => ({}),
    cancelCommand: (id) => {
      cancelledIds.push(id);
      return id === "r1";
    },
    cancelAll: () => {
      cancelAllCount += 1;
      return 0;
    },
  };
  const cleanup = await createRemoteOps(ctx, { redisDriver: fakeRedis });
  assert.deepEqual(await rpc.handlers.redisCancel({ requestId: "r1" }, {}), { ok: true });
  assert.deepEqual(await rpc.handlers.redisCancel({ requestId: "missing" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.redisCancel({ requestId: "" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.redisCancel({}, {}), { ok: false });
  assert.deepEqual(cancelledIds, ["r1", "missing"]);
  await cleanup();
  assert.equal(cancelAllCount, 1);
});

test("redis_command validates inputs and rejects unsupported commands before queueing", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("redis_command");
  assert.ok(tool);
  const { context } = makeToolContext();
  const bads = [
    { connectionId: "", args: ["PING"] },
    { connectionId: "r1", args: [] },
    { connectionId: "r1", args: "GET" },
    { connectionId: "r1", args: ["GET", 1] },
    { connectionId: "r1", args: ["PING"], timeoutSec: 0 },
    { connectionId: "r1", args: ["PING"], timeoutSec: 3601 },
    { connectionId: "r1", args: ["SUBSCRIBE", "c"] },
    { connectionId: "r1", args: ["MONITOR"] },
    { connectionId: "r1", args: ["BLPOP", "list", "1"] },
    { connectionId: "r1", args: ["MULTI"] },
    { connectionId: "r1", args: ["XREAD", "BLOCK", "1000", "STREAMS", "s", "$"] },
  ];
  for (const input of bads) {
    const result = await tool.execute(input, context);
    assert.match(result.content, /^error:/, JSON.stringify(input));
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
    assert.equal(polled.requests.length, 0, JSON.stringify(input));
  }
  await cleanup();
});

test("redis_command classifies read-only commands, confirms writes and formats results", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const tool = tools.get("redis_command");
  const { context } = makeToolContext();

  const pendingRead = tool.execute(
    { connectionId: "r1", args: ["GET", "k"], timeoutSec: 5 },
    context
  );
  const readPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
  const readReq = readPoll.requests[0];
  assert.equal(readReq.action, "redis_command");
  assert.equal(readReq.needsConfirm, false);
  assert.equal(readReq.meta.readOnly, true);
  assert.deepEqual(readReq.payload.args, ["GET", "k"]);
  assert.equal(readReq.payload.timeoutSec, 5);
  await rpc.handlers.finish(
    {
      id: readReq.id,
      result: { command: ["GET", "k"], resultText: '"v"', exitCode: 0 },
    },
    {}
  );
  const readResult = await pendingRead;
  assert.match(readResult.content, /command: GET k/);
  assert.match(readResult.content, /result: "v"/);

  const pendingWrite = tool.execute({ connectionId: "r1", args: ["SET", "k", "v"] }, context);
  const writePoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
  const writeReq = writePoll.requests[0];
  assert.equal(writeReq.action, "redis_command");
  assert.equal(writeReq.needsConfirm, true);
  assert.equal(writeReq.meta.readOnly, false);
  await rpc.handlers.finish(
    { id: writeReq.id, result: { denied: true, error: "用户拒绝执行" } },
    {}
  );
  const writeResult = await pendingWrite;
  assert.match(writeResult.content, /用户拒绝执行/);

  const pendingTruncated = tool.execute({ connectionId: "r1", args: ["GET", "big"] }, context);
  const truncPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
  const truncReq = truncPoll.requests[0];
  await rpc.handlers.finish(
    {
      id: truncReq.id,
      result: { command: ["GET", "big"], resultText: '"x"', truncated: true, exitCode: 0 },
    },
    {}
  );
  const truncResult = await pendingTruncated;
  assert.match(truncResult.content, /truncated/i);

  const pendingCancel = tool.execute({ connectionId: "r1", args: ["PING"] }, context);
  const cancelPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
  const cancelReq = cancelPoll.requests[0];
  await rpc.handlers.finish({ id: cancelReq.id, result: { cancelled: true } }, {});
  const cancelResult = await pendingCancel;
  assert.match(cancelResult.content, /cancelled/i);

  const pendingTimeout = tool.execute({ connectionId: "r1", args: ["PING"] }, context);
  const timeoutPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["r1"] }, {});
  const timeoutReq = timeoutPoll.requests[0];
  await rpc.handlers.finish({ id: timeoutReq.id, result: { timedOut: true } }, {});
  const timeoutResult = await pendingTimeout;
  assert.match(timeoutResult.content, /timed out/i);
  await cleanup();
});

test("s3Run validates input without calling the S3 driver", async () => {
  const { ctx, rpc } = createMockCtx();
  let calls = 0;
  const fakeS3 = {
    runAction: async () => {
      calls += 1;
      return {};
    },
    cancelAction: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { s3Driver: fakeS3 });
  const base = {
    requestId: "r1",
    action: "list",
    endpoint: "https://s3.example.com/",
    region: "us-east-1",
    bucket: "my-bucket",
    accessKeyId: "AKIA123",
    secretAccessKey: "secret-key",
    sessionToken: "",
    virtualHostedStyle: false,
    timeoutSec: 10,
  };
  const invalids = [
    {},
    { ...base, requestId: "" },
    { ...base, requestId: "x".repeat(129) },
    { ...base, requestId: 123 },
    { ...base, action: "" },
    { ...base, action: "copy" },
    { ...base, action: 1 },
    { ...base, endpoint: 123 },
    { ...base, endpoint: "ftp://s3.example.com" },
    { ...base, endpoint: "https://user:pass@s3.example.com" },
    { ...base, endpoint: "https://user@s3.example.com" },
    { ...base, endpoint: "https://s3.example.com?x=1" },
    { ...base, endpoint: "https://s3.example.com#frag" },
    { ...base, endpoint: "not-a-url" },
    { ...base, endpoint: "https://s3.exa\x00mple.com" },
    { ...base, port: 9000 },
    { ...base, region: 123 },
    { ...base, region: "x".repeat(65) },
    { ...base, region: "us east 1" },
    { ...base, bucket: "" },
    { ...base, bucket: "bad bucket" },
    { ...base, bucket: "bad\x00bucket" },
    { ...base, bucket: 123 },
    { ...base, bucket: "x".repeat(256) },
    { ...base, accessKeyId: "" },
    { ...base, accessKeyId: "x".repeat(257) },
    { ...base, accessKeyId: "AK IA" },
    { ...base, accessKeyId: 123 },
    { ...base, secretAccessKey: "" },
    { ...base, secretAccessKey: "   " },
    { ...base, secretAccessKey: 123 },
    { ...base, sessionToken: 123 },
    { ...base, virtualHostedStyle: "false" },
    { ...base, timeoutSec: 0 },
    { ...base, timeoutSec: 3601 },
    { ...base, timeoutSec: 1.5 },
    { ...base, timeoutSec: "5" },
    { ...base, maxKeys: 0 },
    { ...base, maxKeys: 201 },
    { ...base, maxKeys: 1.5 },
    { ...base, maxKeys: "10" },
    { ...base, prefix: 123 },
    { ...base, prefix: "p".repeat(1025) },
    { ...base, prefix: "pre\x01fix" },
    { ...base, startAfter: 123 },
    { ...base, startAfter: "s".repeat(1025) },
    { ...base, startAfter: "start\x7fafter" },
    { ...base, action: "stat" },
    { ...base, action: "stat", key: "" },
    { ...base, action: "stat", key: "   " },
    { ...base, action: "stat", key: "k".repeat(1025) },
    { ...base, action: "stat", key: "bad\x00key" },
    { ...base, action: "read", key: "k", offset: -1 },
    { ...base, action: "read", key: "k", offset: 1.5 },
    { ...base, action: "read", key: "k", offset: "0" },
    { ...base, action: "read", key: "k", maxBytes: 0 },
    { ...base, action: "read", key: "k", maxBytes: 65537 },
    { ...base, action: "read", key: "k", maxBytes: 1.5 },
    { ...base, action: "write", key: "k", content: undefined },
    { ...base, action: "write", key: "k" },
    { ...base, action: "write", key: "k", content: 123 },
    { ...base, action: "write", key: "k", content: "x".repeat(256 * 1024 + 1) },
    { ...base, action: "write", key: "k", content: "ok", contentType: 123 },
    { ...base, action: "write", key: "k", content: "ok", contentType: "t".repeat(201) },
    { ...base, action: "write", key: "k", content: "x", contentType: "text/\x00plain" },
    { ...base, action: "presign", key: "k", method: "PUT" },
    { ...base, action: "presign", key: "k", method: "DELETE" },
    { ...base, action: "presign", key: "k", method: 123 },
    { ...base, action: "presign", key: "k", expiresIn: 59 },
    { ...base, action: "presign", key: "k", expiresIn: 604801 },
    { ...base, action: "presign", key: "k", expiresIn: 1.5 },
    { ...base, action: "delete" },
  ];
  for (const input of invalids) {
    const result = await rpc.handlers.s3Run(input, {});
    assert.match(result.error, /参数无效/, JSON.stringify(input));
    assert.equal(result.resultText, "");
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  }
  assert.equal(calls, 0);
  const definition = rpc.definition.methods.s3Run;
  assert.equal(definition.input.additionalProperties, false);
  assert.equal(definition.output.additionalProperties, false);
  assert.equal(Object.prototype.hasOwnProperty.call(definition.input.properties, "port"), false);
  const cancelDef = rpc.definition.methods.s3Cancel;
  assert.equal(cancelDef.input.additionalProperties, false);
  assert.equal(cancelDef.output.additionalProperties, false);
  await cleanup();
});

test("s3Run delegates valid actions, normalizes input and formats results", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fakeS3 = {
    runAction: async (input) => {
      calls.push(input);
      if (input.action === "list") {
        return {
          action: "list",
          result: {
            objects: [{ key: "a.txt", size: 3, lastModified: "2026-01-02T03:04:05.000Z", etag: '"e"' }],
            isTruncated: true,
            nextStartAfter: "a.txt",
          },
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.action === "read") {
        return {
          action: "read",
          result: { key: "k", offset: 0, bytesRead: 3, binary: false, text: "abc", truncated: true },
          error: "",
          cancelled: false,
          timedOut: false,
          truncated: true,
        };
      }
      if (input.action === "write") {
        return {
          action: "write",
          result: { key: "w.txt", bytesWritten: 5, contentType: "text/plain" },
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.action === "presign") {
        return {
          action: "presign",
          result: { key: "p.txt", method: input.method, url: "https://signed", expiresIn: input.expiresIn },
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      return { action: input.action, result: {}, error: "", cancelled: false, timedOut: false };
    },
    cancelAction: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { s3Driver: fakeS3 });
  const base = {
    requestId: "r1",
    action: "list",
    endpoint: "https://s3.example.com/storage/v1/s3///",
    region: "",
    bucket: "my-bucket",
    accessKeyId: "AKIA123",
    secretAccessKey: "secret-key",
    sessionToken: "",
    virtualHostedStyle: false,
    timeoutSec: 10,
  };

  const listResult = await rpc.handlers.s3Run({ ...base, maxKeys: 5, prefix: "img/", startAfter: "a" }, {});
  assert.equal(listResult.error, "");
  assert.equal(listResult.cancelled, false);
  assert.equal(listResult.timedOut, false);
  assert.equal(listResult.truncated, true);
  assert.match(listResult.resultText, /objects: 1/);
  assert.match(listResult.resultText, /nextStartAfter: a\.txt/);
  assert.equal(calls[0].endpoint, "https://s3.example.com/storage/v1/s3");
  assert.equal(calls[0].region, "us-east-1");
  assert.equal(calls[0].sessionToken, "");
  assert.equal(calls[0].virtualHostedStyle, false);
  assert.equal(calls[0].maxKeys, 5);
  assert.equal(calls[0].prefix, "img/");
  assert.equal(calls[0].startAfter, "a");

  await rpc.handlers.s3Run(base, {});
  assert.equal(calls[1].maxKeys, 200);
  assert.equal(calls[1].requestId, "r1");

  const readResult = await rpc.handlers.s3Run({ ...base, requestId: "r2", action: "read", key: "k" }, {});
  assert.equal(readResult.error, "");
  assert.equal(readResult.truncated, true);
  assert.match(readResult.resultText, /abc/);
  assert.equal(calls[2].offset, 0);
  assert.equal(calls[2].maxBytes, 65536);

  const writeResult = await rpc.handlers.s3Run(
    {
      ...base,
      requestId: "r3",
      action: "write",
      key: "w.txt",
      content: "hello",
      contentType: " text/plain ",
    },
    {}
  );
  assert.equal(writeResult.error, "");
  assert.match(writeResult.resultText, /bytesWritten: 5/);
  assert.match(writeResult.resultText, /contentType: text\/plain/);
  assert.equal(calls[3].content, "hello");
  assert.equal(calls[3].contentType, "text/plain");

  const presignResult = await rpc.handlers.s3Run(
    { ...base, requestId: "r4", action: "presign", key: "p.txt", method: "head", expiresIn: 120 },
    {}
  );
  assert.equal(presignResult.error, "");
  assert.match(presignResult.resultText, /url: https:\/\/signed/);
  assert.equal(calls[4].method, "HEAD");
  assert.equal(calls[4].expiresIn, 120);

  const defaultPresign = await rpc.handlers.s3Run(
    { ...base, requestId: "r5", action: "presign", key: "p.txt" },
    {}
  );
  assert.equal(defaultPresign.error, "");
  assert.equal(calls[5].method, "GET");
  assert.equal(calls[5].expiresIn, 3600);
  assert.equal(defaultPresign.truncated, undefined);
  await cleanup();
});

test("s3Run forwards cancelled and timedOut driver outcomes without formatting", async () => {
  const { ctx, rpc } = createMockCtx();
  let outcome = {};
  const fakeS3 = {
    runAction: async () => outcome,
    cancelAction: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { s3Driver: fakeS3 });
  const input = {
    requestId: "r1",
    action: "list",
    endpoint: "",
    region: "us-east-1",
    bucket: "b",
    accessKeyId: "AKIA",
    secretAccessKey: "secret-key",
    sessionToken: "",
    virtualHostedStyle: false,
    timeoutSec: 5,
  };
  outcome = { action: "list", result: null, error: "", cancelled: true, timedOut: false };
  assert.deepEqual(await rpc.handlers.s3Run(input, {}), {
    resultText: "",
    error: "",
    cancelled: true,
    timedOut: false,
  });
  outcome = { action: "list", result: null, error: "", cancelled: false, timedOut: true };
  assert.deepEqual(await rpc.handlers.s3Run(input, {}), {
    resultText: "",
    error: "",
    cancelled: false,
    timedOut: true,
  });
  await cleanup();
});

test("s3Run redacts secrets, session tokens and endpoint userinfo from driver errors", async () => {
  const { ctx, rpc } = createMockCtx();
  let mode = "result";
  const fakeS3 = {
    runAction: async () => {
      if (mode === "throw") {
        throw new Error("boom secret-key token-1 https://user:pass@s3.example.com/x");
      }
      return {
        action: "list",
        result: null,
        error:
          "failed secretAccessKey=secret-key sessionToken=token-1 https://user:pass@s3.example.com/x?X-Amz-Signature=abc",
        cancelled: false,
        timedOut: false,
      };
    },
    cancelAction: () => false,
    cancelAll: () => 0,
  };
  const cleanup = await createRemoteOps(ctx, { s3Driver: fakeS3 });
  const input = {
    requestId: "r1",
    action: "list",
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    bucket: "b",
    accessKeyId: "AKIA",
    secretAccessKey: "secret-key",
    sessionToken: "token-1",
    virtualHostedStyle: false,
    timeoutSec: 5,
  };
  const returned = await rpc.handlers.s3Run(input, {});
  assert.equal(returned.resultText, "");
  assert.match(returned.error, /\[REDACTED\]/);
  assert.ok(!returned.error.includes("secret-key"));
  assert.ok(!returned.error.includes("token-1"));
  assert.ok(!returned.error.includes("user:pass"));
  assert.ok(!returned.error.includes("abc"));

  mode = "throw";
  const thrown = await rpc.handlers.s3Run(input, {});
  assert.equal(thrown.resultText, "");
  assert.match(thrown.error, /S3 操作失败/);
  assert.match(thrown.error, /\[REDACTED\]/);
  assert.ok(!thrown.error.includes("secret-key"));
  assert.ok(!thrown.error.includes("token-1"));
  assert.ok(!thrown.error.includes("user:pass"));
  await cleanup();
});

test("S3 tools validate inputs and reject invalid requests before queueing", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const { context } = makeToolContext();
  const bads = [
    ["s3_list", { connectionId: "", maxKeys: 10 }],
    ["s3_list", { connectionId: "s1", maxKeys: 0 }],
    ["s3_list", { connectionId: "s1", maxKeys: 201 }],
    ["s3_list", { connectionId: "s1", prefix: "p".repeat(1025) }],
    ["s3_list", { connectionId: "s1", prefix: "pre\x01fix" }],
    ["s3_list", { connectionId: "s1", startAfter: "s".repeat(1025) }],
    ["s3_list", { connectionId: "s1", startAfter: "start\x7fafter" }],
    ["s3_stat", { connectionId: "s1" }],
    ["s3_stat", { connectionId: "s1", key: "   " }],
    ["s3_stat", { connectionId: "s1", key: "k".repeat(1025) }],
    ["s3_delete", { connectionId: "s1" }],
    ["s3_read", { connectionId: "s1" }],
    ["s3_read", { connectionId: "s1", key: "   " }],
    ["s3_read", { connectionId: "s1", key: "k", offset: -1 }],
    ["s3_read", { connectionId: "s1", key: "k", offset: 1.5 }],
    ["s3_read", { connectionId: "s1", key: "k", maxBytes: 0 }],
    ["s3_read", { connectionId: "s1", key: "k", maxBytes: 65537 }],
    ["s3_read", { connectionId: "s1", key: "k", timeoutSec: 0 }],
    ["s3_read", { connectionId: "s1", key: "k", timeoutSec: 3601 }],
    ["s3_write", { connectionId: "s1", key: "k" }],
    ["s3_write", { connectionId: "s1", key: "k", content: 123 }],
    ["s3_write", { connectionId: "s1", key: "k", content: "x".repeat(256 * 1024 + 1) }],
    ["s3_write", { connectionId: "s1", key: "k", content: "ok", contentType: "t".repeat(201) }],
    ["s3_write", { connectionId: "s1", key: "k", content: "ok", contentType: "text/\x00plain" }],
    ["s3_write", { connectionId: "s1", key: "k", content: "ok", timeoutSec: 0 }],
    ["s3_write", { connectionId: "s1", key: "k", content: "ok", timeoutSec: 3601 }],
    ["s3_presign", { connectionId: "s1", key: "k", method: "PUT" }],
    ["s3_presign", { connectionId: "s1", key: "k", method: "DELETE" }],
    ["s3_presign", { connectionId: "s1", key: "k", expiresIn: 59 }],
    ["s3_presign", { connectionId: "s1", key: "k", expiresIn: 604801 }],
    ["s3_presign", { connectionId: "s1" }],
  ];
  for (const [name, input] of bads) {
    const result = await tools.get(name).execute(input, context);
    assert.match(result.content, /^error:/, `${name} ${JSON.stringify(input)}`);
  }
  const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
  assert.deepEqual(polled.requests, []);
  await cleanup();
});

test("S3 read-only tools queue jobs with normalized payloads and stay read-only", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const { context } = makeToolContext();

  async function run(toolName, input, expected, resultText) {
    const pending = tools.get(toolName).execute(input, context);
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
    assert.equal(polled.requests.length, 1, toolName);
    const req = polled.requests[0];
    assert.equal(req.action, toolName);
    assert.equal(req.connectionId, "s1");
    assert.equal(req.needsConfirm, false);
    assert.equal(req.meta.readOnly, true);
    assert.equal(Object.prototype.hasOwnProperty.call(req.payload, "op"), false);
    assert.deepEqual(req.payload, expected);
    await rpc.handlers.finish(
      { id: req.id, result: { action: toolName.slice(3), resultText, exitCode: 0 } },
      {}
    );
    const result = await pending;
    assert.equal(result.content, resultText);
  }

  await run(
    "s3_list",
    { connectionId: "s1", prefix: "img/", maxKeys: 5, startAfter: "a" },
    { prefix: "img/", maxKeys: 5, startAfter: "a", timeoutSec: 60 },
    "objects: 1"
  );
  await run("s3_list", { connectionId: "s1" }, { maxKeys: 200, timeoutSec: 60 }, "objects: 0");
  await run(
    "s3_stat",
    { connectionId: "s1", key: "dir/file name.txt" },
    { key: "dir/file name.txt", timeoutSec: 60 },
    "key: dir/file name.txt"
  );
  await run(
    "s3_read",
    { connectionId: "s1", key: "a.txt" },
    { key: "a.txt", offset: 0, maxBytes: 65536, timeoutSec: 60 },
    "key: a.txt"
  );
  await run(
    "s3_read",
    { connectionId: "s1", key: "a.txt", offset: 10, maxBytes: 100, timeoutSec: 5 },
    { key: "a.txt", offset: 10, maxBytes: 100, timeoutSec: 5 },
    "key: a.txt"
  );
  await run(
    "s3_presign",
    { connectionId: "s1", key: "p.txt" },
    { key: "p.txt", method: "GET", expiresIn: 3600, timeoutSec: 60 },
    "method: GET"
  );
  await run(
    "s3_presign",
    { connectionId: "s1", key: "p.txt", method: "head", expiresIn: 120, timeoutSec: 5 },
    { key: "p.txt", method: "HEAD", expiresIn: 120, timeoutSec: 5 },
    "method: HEAD"
  );
  await cleanup();
});

test("S3 write and delete tools require confirmation and forward payloads", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const { context, progressCalls } = makeToolContext();

  const writePending = tools.get("s3_write").execute(
    { connectionId: "s1", key: "w.txt", content: "hello", contentType: " text/plain " },
    context
  );
  let polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
  let req = polled.requests[0];
  assert.equal(req.action, "s3_write");
  assert.equal(req.needsConfirm, true);
  assert.equal(req.meta.readOnly, false);
  assert.deepEqual(req.payload, {
    key: "w.txt",
    content: "hello",
    contentType: "text/plain",
    timeoutSec: 60,
  });
  assert.deepEqual(progressCalls[progressCalls.length - 1], {
    status: "waiting_confirmation",
    action: "s3_write",
  });
  await rpc.handlers.finish(
    { id: req.id, result: { action: "write", resultText: "bytesWritten: 5", exitCode: 0 } },
    {}
  );
  assert.equal((await writePending).content, "bytesWritten: 5");

  const emptyPending = tools.get("s3_write").execute(
    { connectionId: "s1", key: "empty.txt", content: "", timeoutSec: 15 },
    context
  );
  polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
  req = polled.requests[0];
  assert.equal(req.needsConfirm, true);
  assert.deepEqual(req.payload, { key: "empty.txt", content: "", timeoutSec: 15 });
  await rpc.handlers.finish(
    { id: req.id, result: { action: "write", resultText: "bytesWritten: 0", exitCode: 0 } },
    {}
  );
  await emptyPending;

  const deletePending = tools.get("s3_delete").execute(
    { connectionId: "s1", key: "gone.txt" },
    context
  );
  polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
  req = polled.requests[0];
  assert.equal(req.action, "s3_delete");
  assert.equal(req.needsConfirm, true);
  assert.equal(req.meta.readOnly, false);
  assert.deepEqual(req.payload, { key: "gone.txt", timeoutSec: 60 });
  await rpc.handlers.finish(
    { id: req.id, result: { action: "delete", resultText: "deleted: gone.txt", exitCode: 0 } },
    {}
  );
  assert.equal((await deletePending).content, "deleted: gone.txt");
  await cleanup();
});

test("S3 tool results surface errors, cancellation and timeouts", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const { context } = makeToolContext();

  async function finishJob(toolName, input, result) {
    const pending = tools.get(toolName).execute(input, context);
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["s1"] }, {});
    const req = polled.requests[0];
    await rpc.handlers.finish({ id: req.id, result }, {});
    return (await pending).content;
  }

  assert.equal(
    await finishJob("s3_list", { connectionId: "s1" }, { action: "list", resultText: "objects: 0", exitCode: 0 }),
    "objects: 0"
  );
  assert.equal(
    await finishJob("s3_stat", { connectionId: "s1", key: "k" }, { denied: true, error: "用户拒绝执行" }),
    "error: 用户拒绝执行"
  );
  assert.equal(
    await finishJob("s3_read", { connectionId: "s1", key: "k" }, { cancelled: true }),
    "status: cancelled"
  );
  assert.equal(
    await finishJob("s3_presign", { connectionId: "s1", key: "k" }, { timedOut: true }),
    "status: timed out"
  );
  await cleanup();
});

test("s3Cancel reports whether a request was cancelled and cleanup cancels all S3 requests", async () => {
  const { ctx, rpc } = createMockCtx();
  const cancelledIds = [];
  let cancelAllCount = 0;
  const fakeS3 = {
    runAction: async () => ({}),
    cancelAction: (id) => {
      cancelledIds.push(id);
      return id === "r1";
    },
    cancelAll: () => {
      cancelAllCount += 1;
      return 0;
    },
  };
  const cleanup = await createRemoteOps(ctx, { s3Driver: fakeS3 });
  assert.deepEqual(await rpc.handlers.s3Cancel({ requestId: "r1" }, {}), { ok: true });
  assert.deepEqual(await rpc.handlers.s3Cancel({ requestId: "missing" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.s3Cancel({ requestId: "" }, {}), { ok: false });
  assert.deepEqual(await rpc.handlers.s3Cancel({}, {}), { ok: false });
  assert.deepEqual(cancelledIds, ["r1", "missing"]);
  await cleanup();
  assert.equal(cancelAllCount, 1);
});

test("dbExportRun and dbImportRun validate inputs, normalize driver results and redact failures", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fake = {
    status: () => ({}),
    runQuery: async () => ({}),
    cancelQuery: () => false,
    cancelAll: () => 0,
    runExport: async (input) => {
      calls.push(["export", input]);
      if (input.localPath.includes("throw")) {
        if (input.localPath.includes("long")) {
          throw new Error("x".repeat(2000) + " pw-secret");
        }
        throw new Error("boom pw-secret");
      }
      return { ok: true, localPath: input.localPath, bytes: 12, tables: 1, rows: 2, statements: 3, error: "", cancelled: false, timedOut: false };
    },
    runImport: async (input) => {
      calls.push(["import", input]);
      if (input.localPath.includes("throw")) {
        if (input.localPath.includes("long")) {
          throw new Error("y".repeat(2000) + " pw-secret");
        }
        throw new Error("boom pw-secret");
      }
      return { ok: false, localPath: input.localPath, bytes: 5, statements: 2, executed: 1, failedStatement: 2, failedLine: 3, affectedRows: 1, error: "syntax err", cancelled: false, timedOut: false };
    },
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const base = { requestId: "r1", kind: "mysql", host: "h", port: 3306, username: "u", password: "pw-secret", database: "app", timeoutSec: 10 };
  const exp = await rpc.handlers.dbExportRun({ ...base, localPath: "/tmp/out.sql", tables: ["users"], includeSchema: true, includeData: false }, {});
  assert.equal(exp.ok, true);
  assert.equal(exp.localPath, "/tmp/out.sql");
  assert.equal(calls[0][1].tables[0], "users");
  assert.equal(calls[0][1].includeSchema, true);
  assert.equal(calls[0][1].includeData, false);
  assert.equal(calls[0][1].password, "pw-secret");
  const bad = await rpc.handlers.dbExportRun({ ...base, localPath: "out.sql" }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.error, /绝对路径/);
  const thrown = await rpc.handlers.dbExportRun({ ...base, localPath: "/tmp/throw.sql" }, {});
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /SQL 导出失败/);
  assert.ok(!thrown.error.includes("pw-secret"));
  const longExportThrow = await rpc.handlers.dbExportRun(
    { ...base, localPath: "/tmp/long-throw.sql" },
    {}
  );
  assert.equal(longExportThrow.ok, false);
  assert.equal(longExportThrow.error.length, 1000);
  assert.match(longExportThrow.error, /^SQL 导出失败：x/);
  assert.ok(!longExportThrow.error.includes("pw-secret"));
  const imp = await rpc.handlers.dbImportRun({ ...base, localPath: "/tmp/in.sql" }, {});
  assert.equal(imp.failedStatement, 2);
  assert.equal(imp.failedLine, 3);
  assert.deepEqual(Object.keys(imp).sort(), [
    "affectedRows",
    "bytes",
    "cancelled",
    "error",
    "executed",
    "failedLine",
    "failedStatement",
    "localPath",
    "ok",
    "statements",
    "timedOut",
  ]);

  // Normalization of tables and defaults.
  const trimmed = await rpc.handlers.dbExportRun(
    { ...base, localPath: "/tmp/tables.sql", tables: [" users ", "users", "orders"] },
    {}
  );
  assert.equal(trimmed.ok, true);
  assert.deepEqual(calls[calls.length - 1][1].tables, ["users", "orders"]);
  assert.equal(calls[calls.length - 1][1].includeSchema, true);
  assert.equal(calls[calls.length - 1][1].includeData, true);

  // Validation failures never call the driver and return fixed zero shapes.
  const callsBeforeInvalid = calls.length;
  const invalidExports = [
    { ...base, localPath: "out.sql" },
    { ...base, localPath: "" },
    { ...base, localPath: "/tmp/a\nb.sql" },
    { ...base, localPath: "/" + "x".repeat(4096) },
    { ...base, localPath: "/tmp/out.sql", tables: "users" },
    { ...base, localPath: "/tmp/out.sql", tables: Array.from({ length: 201 }, (_, i) => `t${i}`) },
    { ...base, localPath: "/tmp/out.sql", tables: [17] },
    { ...base, localPath: "/tmp/out.sql", tables: ["  "] },
    { ...base, localPath: "/tmp/out.sql", tables: ["x".repeat(129)] },
    { ...base, localPath: "/tmp/out.sql", tables: ["a\tb"] },
    { ...base, localPath: "/tmp/out.sql", includeSchema: false, includeData: false },
    { ...base, localPath: "/tmp/out.sql", includeSchema: "yes" },
    { ...base, localPath: "/tmp/out.sql", includeData: 1 },
    { ...base, localPath: "/tmp/out.sql", kind: "oracle" },
    { ...base, localPath: "/tmp/out.sql", port: 0 },
    { ...base, localPath: "/tmp/out.sql", timeoutSec: 0 },
    { ...base, localPath: "/tmp/out.sql", password: 123 },
    { ...base, requestId: "x".repeat(129), localPath: "/tmp/out.sql" },
  ];
  for (const input of invalidExports) {
    const result = await rpc.handlers.dbExportRun(input, {});
    assert.match(result.error, /^参数无效：/);
    assert.deepEqual(result, {
      ok: false,
      localPath: "",
      bytes: 0,
      tables: 0,
      rows: 0,
      statements: 0,
      error: result.error,
      cancelled: false,
      timedOut: false,
    });
  }
  const invalidImports = [
    { ...base, localPath: "in.sql" },
    { ...base, localPath: "" },
    { ...base, localPath: "/tmp/a\x00.sql" },
    { ...base, localPath: "/" + "x".repeat(4096) },
    { ...base, localPath: "/tmp/in.sql", kind: "redis" },
    { ...base, localPath: "/tmp/in.sql", timeoutSec: 3601 },
    { ...base, localPath: "/tmp/in.sql", port: 70000 },
    { ...base, localPath: "/tmp/in.sql", host: "" },
  ];
  for (const input of invalidImports) {
    const result = await rpc.handlers.dbImportRun(input, {});
    assert.match(result.error, /^参数无效：/);
    assert.deepEqual(result, {
      ok: false,
      localPath: "",
      bytes: 0,
      statements: 0,
      executed: 0,
      failedStatement: 0,
      failedLine: 0,
      affectedRows: 0,
      error: result.error,
      cancelled: false,
      timedOut: false,
    });
  }
  assert.equal(calls.length, callsBeforeInvalid);

  // Driver exceptions are wrapped and redacted for both directions.
  const thrownImport = await rpc.handlers.dbImportRun({ ...base, localPath: "/tmp/throw-in.sql" }, {});
  assert.deepEqual(thrownImport, {
    ok: false,
    localPath: "",
    bytes: 0,
    statements: 0,
    executed: 0,
    failedStatement: 0,
    failedLine: 0,
    affectedRows: 0,
    error: "SQL 导入失败：boom [REDACTED]",
    cancelled: false,
    timedOut: false,
  });
  const longImportThrow = await rpc.handlers.dbImportRun(
    { ...base, localPath: "/tmp/long-throw-in.sql" },
    {}
  );
  assert.equal(longImportThrow.ok, false);
  assert.equal(longImportThrow.error.length, 1000);
  assert.match(longImportThrow.error, /^SQL 导入失败：y/);
  assert.ok(!longImportThrow.error.includes("pw-secret"));

  // Non-boolean / out-of-range driver fields are normalized to fixed types.
  fake.runExport = async () => ({
    ok: "yes",
    localPath: 123,
    bytes: "12",
    tables: -1,
    rows: 1.5,
    statements: null,
    error: 9,
    cancelled: 1,
    timedOut: true,
  });
  const normalizedExport = await rpc.handlers.dbExportRun({ ...base, localPath: "/tmp/norm.sql" }, {});
  assert.deepEqual(normalizedExport, {
    ok: false,
    localPath: "",
    bytes: 0,
    tables: 0,
    rows: 0,
    statements: 0,
    error: "",
    cancelled: false,
    timedOut: true,
  });
  fake.runImport = async () => ({
    ok: true,
    localPath: 5,
    bytes: -3,
    statements: 1.2,
    executed: NaN,
    failedStatement: -1,
    failedLine: "3",
    affectedRows: 7,
    error: "bad pw-secret",
    cancelled: false,
    timedOut: false,
  });
  const normalizedImport = await rpc.handlers.dbImportRun({ ...base, localPath: "/tmp/norm.sql" }, {});
  assert.deepEqual(normalizedImport, {
    ok: true,
    localPath: "",
    bytes: 0,
    statements: 0,
    executed: 0,
    failedStatement: 0,
    failedLine: 0,
    affectedRows: 7,
    error: "bad [REDACTED]",
    cancelled: false,
    timedOut: false,
  });

  // RPC schemas.
  const exportDef = rpc.definition.methods.dbExportRun;
  assert.equal(exportDef.input.additionalProperties, false);
  assert.deepEqual(exportDef.input.required, [
    "requestId",
    "kind",
    "host",
    "port",
    "username",
    "password",
    "database",
    "localPath",
    "timeoutSec",
  ]);
  assert.deepEqual(Object.keys(exportDef.input.properties).sort(), [
    "database",
    "host",
    "includeData",
    "includeSchema",
    "kind",
    "localPath",
    "password",
    "port",
    "requestId",
    "tables",
    "timeoutSec",
    "username",
  ]);
  assert.equal(exportDef.output.additionalProperties, false);
  assert.deepEqual(exportDef.output.required, [
    "ok",
    "localPath",
    "bytes",
    "tables",
    "rows",
    "statements",
    "error",
    "cancelled",
    "timedOut",
  ]);
  assert.deepEqual(Object.keys(exportDef.output.properties).sort(), [
    "bytes",
    "cancelled",
    "error",
    "localPath",
    "ok",
    "rows",
    "statements",
    "tables",
    "timedOut",
  ]);
  const importDef = rpc.definition.methods.dbImportRun;
  assert.equal(importDef.input.additionalProperties, false);
  assert.deepEqual(importDef.input.required, [
    "requestId",
    "kind",
    "host",
    "port",
    "username",
    "password",
    "database",
    "localPath",
    "timeoutSec",
  ]);
  assert.deepEqual(Object.keys(importDef.input.properties).sort(), [
    "database",
    "host",
    "kind",
    "localPath",
    "password",
    "port",
    "requestId",
    "timeoutSec",
    "username",
  ]);
  assert.equal(importDef.output.additionalProperties, false);
  assert.deepEqual(importDef.output.required, [
    "ok",
    "localPath",
    "bytes",
    "statements",
    "executed",
    "failedStatement",
    "failedLine",
    "affectedRows",
    "error",
    "cancelled",
    "timedOut",
  ]);
  assert.deepEqual(Object.keys(importDef.output.properties).sort(), [
    "affectedRows",
    "bytes",
    "cancelled",
    "error",
    "executed",
    "failedLine",
    "failedStatement",
    "localPath",
    "ok",
    "statements",
    "timedOut",
  ]);
  await cleanup();
});

test("dbExportRun and dbImportRun are allowed through operationStart", async () => {
  const { ctx, rpc } = createMockCtx();
  const fake = {
    status: () => ({}),
    runQuery: async () => ({}),
    cancelQuery: () => false,
    cancelAll: () => 0,
    runExport: async (input) => ({
      ok: true,
      localPath: input.localPath,
      bytes: 1,
      tables: 1,
      rows: 0,
      statements: 1,
      error: "",
      cancelled: false,
      timedOut: false,
    }),
    runImport: async (input) => ({
      ok: true,
      localPath: input.localPath,
      bytes: 2,
      statements: 1,
      executed: 1,
      failedStatement: 0,
      failedLine: 0,
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    }),
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const base = { kind: "mysql", host: "h", port: 3306, username: "u", password: "pw", database: "app", timeoutSec: 10 };
  const exportStart = await rpc.handlers.operationStart(
    { requestId: "sql-export-op", method: "dbExportRun", payload: { ...base, localPath: "/tmp/op.sql" } },
    {}
  );
  assert.deepEqual(exportStart, { ok: true, error: "" });
  const exportPoll = await rpc.handlers.operationPoll({ requestId: "sql-export-op", waitSec: 1 }, {});
  assert.equal(exportPoll.done, true);
  const exportResult = JSON.parse(exportPoll.result);
  assert.equal(exportResult.ok, true);
  assert.equal(exportResult.localPath, "/tmp/op.sql");

  const importStart = await rpc.handlers.operationStart(
    { requestId: "sql-import-op", method: "dbImportRun", payload: { ...base, localPath: "/tmp/op.sql" } },
    {}
  );
  assert.deepEqual(importStart, { ok: true, error: "" });
  const importPoll = await rpc.handlers.operationPoll({ requestId: "sql-import-op", waitSec: 1 }, {});
  assert.equal(importPoll.done, true);
  const importResult = JSON.parse(importPoll.result);
  assert.equal(importResult.ok, true);
  assert.equal(importResult.executed, 1);
  await cleanup();
});

test("dbImportScan validates path/kind and reports scan results", async () => {
  const { ctx, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-scan-"));
  try {
    const validPath = join(dir, "valid.sql");
    const content = "CREATE TABLE t (id INT);\nINSERT INTO t VALUES (1);\n";
    await writeFile(validPath, content, "utf8");
    const valid = await rpc.handlers.dbImportScan({ requestId: "s1", kind: "mysql", path: validPath }, {});
    assert.equal(valid.ok, true);
    assert.equal(valid.bytes, Buffer.byteLength(content, "utf8"));
    assert.equal(valid.statements, 2);
    assert.equal(valid.counts.create, 1);
    assert.equal(valid.counts.insert, 1);
    assert.equal(valid.counts.drop, 0);
    assert.equal(valid.destructive, false);
    assert.equal(valid.code, "");
    assert.equal(valid.error, "");
    assert.deepEqual(Object.keys(valid).sort(), [
      "bytes",
      "code",
      "counts",
      "destructive",
      "error",
      "ok",
      "statements",
    ]);

    const dropPath = join(dir, "drop.sql");
    await writeFile(dropPath, "DROP TABLE t;\n", "utf8");
    const drop = await rpc.handlers.dbImportScan({ requestId: "s2", kind: "postgres", path: dropPath }, {});
    assert.equal(drop.ok, true);
    assert.equal(drop.statements, 1);
    assert.equal(drop.counts.drop, 1);
    assert.equal(drop.destructive, true);

    const relative = await rpc.handlers.dbImportScan({ requestId: "s3", kind: "mysql", path: "relative.sql" }, {});
    assert.equal(relative.ok, false);
    assert.equal(relative.code, "BAD_INPUT");
    assert.match(relative.error, /绝对路径/);
    assert.equal(relative.bytes, 0);
    assert.equal(relative.statements, 0);
    assert.deepEqual(relative.counts, {});
    assert.equal(relative.destructive, false);

    const badKind = await rpc.handlers.dbImportScan({ requestId: "s4", kind: "oracle", path: validPath }, {});
    assert.equal(badKind.ok, false);
    assert.equal(badKind.code, "BAD_INPUT");
    const badRequest = await rpc.handlers.dbImportScan({ requestId: "", kind: "mysql", path: validPath }, {});
    assert.equal(badRequest.ok, false);
    assert.equal(badRequest.code, "BAD_INPUT");
    const badPath = await rpc.handlers.dbImportScan({ requestId: "s5", kind: "mysql", path: "" }, {});
    assert.equal(badPath.ok, false);
    assert.equal(badPath.code, "BAD_INPUT");

    const missing = await rpc.handlers.dbImportScan(
      { requestId: "s6", kind: "mysql", path: join(dir, "missing.sql") },
      {}
    );
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "READ_FAILED");
    assert.match(missing.error, /读取 SQL 文件失败/);
    assert.equal(missing.bytes, 0);
    assert.equal(missing.statements, 0);
    assert.deepEqual(missing.counts, {});
    assert.equal(missing.destructive, false);

    const copyPath = join(dir, "copy.sql");
    await writeFile(copyPath, "COPY t (id) FROM stdin;\n1\tsecret-row\n\\.\n", "utf8");
    const copy = await rpc.handlers.dbImportScan({ requestId: "s7", kind: "postgres", path: copyPath }, {});
    assert.equal(copy.ok, false);
    assert.equal(copy.code, "UNSUPPORTED_COPY");
    assert.match(copy.error, /COPY/);
    assert.ok(!copy.error.includes("secret-row"));

    const metaPath = join(dir, "meta.sql");
    await writeFile(metaPath, "\\connect other\nSELECT 1;\n", "utf8");
    const meta = await rpc.handlers.dbImportScan({ requestId: "s8", kind: "postgres", path: metaPath }, {});
    assert.equal(meta.ok, false);
    assert.equal(meta.code, "UNSUPPORTED_META");
    assert.match(meta.error, /第 1 行/);

    // operationStart allows dbImportScan and operationPoll returns its result.
    const started = await rpc.handlers.operationStart(
      { requestId: "scan-op-1", method: "dbImportScan", payload: { kind: "mysql", path: validPath } },
      {}
    );
    assert.deepEqual(started, { ok: true, error: "" });
    const polled = await rpc.handlers.operationPoll({ requestId: "scan-op-1", waitSec: 1 }, {});
    assert.equal(polled.done, true);
    const parsed = JSON.parse(polled.result);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.statements, 2);
    assert.equal(parsed.counts.create, 1);

    const def = rpc.definition.methods.dbImportScan;
    assert.equal(def.input.additionalProperties, false);
    assert.equal(def.output.additionalProperties, false);
    assert.deepEqual(def.input.required, ["requestId", "kind", "path"]);
    assert.deepEqual(Object.keys(def.input.properties).sort(), ["kind", "path", "requestId"]);
    assert.deepEqual(def.output.required, [
      "ok",
      "bytes",
      "statements",
      "counts",
      "destructive",
      "code",
      "error",
    ]);
    assert.deepEqual(def.output.properties.counts, { type: "object", additionalProperties: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await cleanup();
  }
});

test("db_export tool validates inputs, queues a read-only confirmed job and formats export results", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  try {
    const tool = tools.get("db_export");
    assert.ok(tool);
    assert.match(tool.description, /MySQL.*PostgreSQL/);
    assert.match(tool.description, /tables/);
    assert.match(tool.description, /1 GiB/);
    assert.match(tool.description, /工作区/);
    assert.deepEqual(tool.input.required, ["connectionId"]);
    assert.equal(tool.input.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.input.properties).sort(), [
      "connectionId",
      "includeData",
      "includeSchema",
      "localPath",
      "tables",
      "timeoutSec",
    ]);
    assert.equal(tool.input.properties.tables.type, "array");
    assert.equal(tool.input.properties.tables.maxItems, 200);

    const exportCtx = makeToolContext();
    const pending = tool.execute(
      {
        connectionId: "c1",
        tables: ["users", "users"],
        localPath: "/tmp/x.sql",
        includeSchema: true,
        includeData: true,
        timeoutSec: 30,
      },
      exportCtx.context
    );
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    assert.equal(polled.requests.length, 1);
    const req = polled.requests[0];
    assert.equal(req.action, "db_export");
    assert.equal(req.connectionId, "c1");
    assert.equal(req.needsConfirm, true);
    assert.equal(req.meta.readOnly, true);
    assert.equal(req.meta.reason, "sql export");
    assert.deepEqual(req.payload, {
      localPath: "/tmp/x.sql",
      tables: ["users"],
      includeSchema: true,
      includeData: true,
      timeoutSec: 30,
    });
    assert.deepEqual(exportCtx.progressCalls[1], {
      status: "waiting_confirmation",
      action: "db_export",
    });
    await rpc.handlers.finish(
      {
        id: req.id,
        result: {
          action: "db_export",
          localPath: "/tmp/x.sql",
          bytes: 34,
          tables: 1,
          rows: 2,
          statements: 3,
          error: "",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    assert.equal(
      (await pending).content,
      "status: ok\nfile: /tmp/x.sql\nbytes: 34\ntables: 1\nrows: 2\nstatements: 3"
    );

    const defaultPending = tool.execute({ connectionId: "c1" }, makeToolContext().context);
    const defaultPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    const defaultReq = defaultPoll.requests[0];
    assert.deepEqual(defaultReq.payload, {
      localPath: "",
      tables: [],
      includeSchema: true,
      includeData: true,
      timeoutSec: 600,
    });
    assert.equal(defaultReq.needsConfirm, true);
    assert.equal(defaultReq.meta.readOnly, true);
    await rpc.handlers.finish(
      {
        id: defaultReq.id,
        result: {
          action: "db_export",
          localPath: "/ws/db-export-20261229-000000-abcd.sql",
          bytes: 0,
          tables: 0,
          rows: 0,
          statements: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    assert.equal(
      (await defaultPending).content,
      "status: ok\nfile: /ws/db-export-20261229-000000-abcd.sql\nbytes: 0\ntables: 0\nrows: 0\nstatements: 0"
    );

    const invalidInputs = [
      { connectionId: "" },
      { connectionId: "c1", tables: "users" },
      { connectionId: "c1", tables: Array.from({ length: 201 }, (_, i) => `t${i}`) },
      { connectionId: "c1", tables: ["bad\u0001name"] },
      { connectionId: "c1", tables: ["   "] },
      { connectionId: "c1", includeSchema: false, includeData: false },
      { connectionId: "c1", includeSchema: "yes" },
      { connectionId: "c1", timeoutSec: 0 },
      { connectionId: "c1", timeoutSec: 3601 },
      { connectionId: "c1", timeoutSec: 1.5 },
      { connectionId: "c1", localPath: "/tmp/a\u0001.sql" },
    ];
    for (const input of invalidInputs) {
      const out = await tool.execute(input, makeToolContext().context);
      assert.match(out.content, /^error:/, JSON.stringify(input));
    }
    assert.equal(
      (await tool.execute({ connectionId: "c1", tables: "users" }, makeToolContext().context)).content,
      "error: tables 必须是最多 200 项的非空字符串数组（每项不超过 128 字符且不含控制字符）。"
    );
    assert.equal(
      (
        await tool.execute(
          { connectionId: "c1", includeSchema: false, includeData: false },
          makeToolContext().context
        )
      ).content,
      "error: includeSchema 与 includeData 至少一个为 true。"
    );
    assert.equal(
      (await tool.execute({ connectionId: "c1", includeSchema: "yes" }, makeToolContext().context))
        .content,
      "error: includeSchema 必须是布尔值。"
    );
    assert.equal(
      (
        await tool.execute(
          { connectionId: "c1", includeData: 1 },
          makeToolContext().context
        )
      ).content,
      "error: includeData 必须是布尔值。"
    );
    assert.equal(
      (await tool.execute({ connectionId: "c1", timeoutSec: 0 }, makeToolContext().context)).content,
      "error: timeoutSec 必须是 1..3600 的整数。"
    );
    const emptyPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    assert.deepEqual(emptyPoll.requests, []);

    const failPending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/x.sql" },
      makeToolContext().context
    );
    const failPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: failPoll.requests[0].id,
        result: {
          action: "db_export",
          localPath: "/tmp/x.sql",
          error: "目标文件已存在：/tmp/x.sql",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    const failed = await failPending;
    assert.match(failed.content, /^error: 目标文件已存在/);
    assert.match(failed.content, /file: \/tmp\/x\.sql/);

    const cancelPending = tool.execute({ connectionId: "c1" }, makeToolContext().context);
    const cancelPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: cancelPoll.requests[0].id,
        result: { action: "db_export", cancelled: true, timedOut: false, error: "" },
      },
      {}
    );
    assert.equal((await cancelPending).content, "status: cancelled");

    const timeoutPending = tool.execute({ connectionId: "c1" }, makeToolContext().context);
    const timeoutPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: timeoutPoll.requests[0].id,
        result: { action: "db_export", cancelled: false, timedOut: true, error: "" },
      },
      {}
    );
    assert.equal((await timeoutPending).content, "status: timed out");
  } finally {
    await cleanup();
  }
});

test("db_import tool queues a force-manual job and formats import results", async () => {
  const { ctx, tools, rpc } = createMockCtx();
  const cleanup = await createRemoteOps(ctx);
  try {
    const tool = tools.get("db_import");
    assert.ok(tool);
    assert.match(tool.description, /人工审核/);
    assert.match(tool.description, /COPY/);
    assert.match(tool.description, /1 GiB/);
    assert.match(tool.description, /遇错即停|停止/);
    assert.match(tool.description, /mysql|MySQL/);
    assert.deepEqual(tool.input.required, ["connectionId", "localPath"]);
    assert.equal(tool.input.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.input.properties).sort(), [
      "connectionId",
      "localPath",
      "timeoutSec",
    ]);

    const importCtx = makeToolContext();
    const pending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/x.sql", timeoutSec: 60 },
      importCtx.context
    );
    const polled = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    assert.equal(polled.requests.length, 1);
    const req = polled.requests[0];
    assert.equal(req.action, "db_import");
    assert.equal(req.connectionId, "c1");
    assert.equal(req.needsConfirm, true);
    assert.equal(req.meta.readOnly, false);
    assert.equal(req.meta.forceManual, true);
    assert.equal(req.meta.reason, "sql import");
    assert.deepEqual(req.payload, { localPath: "/tmp/x.sql", timeoutSec: 60 });
    assert.deepEqual(importCtx.progressCalls[1], {
      status: "waiting_confirmation",
      action: "db_import",
    });
    await rpc.handlers.finish(
      {
        id: req.id,
        result: {
          action: "db_import",
          localPath: "/tmp/x.sql",
          bytes: 99,
          statements: 5,
          executed: 5,
          affectedRows: 7,
          failedStatement: 0,
          failedLine: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    assert.equal(
      (await pending).content,
      "status: ok\nfile: /tmp/x.sql\nbytes: 99\nstatements: 5\nexecuted: 5\naffectedRows: 7"
    );

    const defaultPending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/y.sql" },
      makeToolContext().context
    );
    const defaultPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    const defaultReq = defaultPoll.requests[0];
    assert.deepEqual(defaultReq.payload, { localPath: "/tmp/y.sql", timeoutSec: 600 });
    assert.equal(defaultReq.needsConfirm, true);
    assert.equal(defaultReq.meta.forceManual, true);
    await rpc.handlers.finish(
      {
        id: defaultReq.id,
        result: {
          action: "db_import",
          localPath: "/tmp/y.sql",
          bytes: 0,
          statements: 0,
          executed: 0,
          affectedRows: 0,
          failedStatement: 0,
          failedLine: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    await defaultPending;

    const invalidInputs = [
      { connectionId: "c1" },
      { connectionId: "c1", localPath: "" },
      { connectionId: "c1", localPath: "/tmp/a\u0001.sql" },
      { connectionId: "c1", localPath: `/${"a".repeat(4096)}` },
      { connectionId: "c1", localPath: "/tmp/x.sql", timeoutSec: 0 },
      { connectionId: "c1", localPath: "/tmp/x.sql", timeoutSec: 3601 },
      { connectionId: "c1", localPath: "/tmp/x.sql", timeoutSec: 1.5 },
      { connectionId: "", localPath: "/tmp/x.sql" },
    ];
    for (const input of invalidInputs) {
      const out = await tool.execute(input, makeToolContext().context);
      assert.match(out.content, /^error:/, JSON.stringify(input));
    }
    assert.equal(
      (
        await tool.execute(
          { connectionId: "c1", localPath: "/tmp/x.sql", timeoutSec: 0 },
          makeToolContext().context
        )
      ).content,
      "error: timeoutSec 必须是 1..3600 的整数。"
    );
    const emptyPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    assert.deepEqual(emptyPoll.requests, []);

    const failPending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/x.sql" },
      makeToolContext().context
    );
    const failPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: failPoll.requests[0].id,
        result: {
          action: "db_import",
          localPath: "/tmp/x.sql",
          bytes: 99,
          statements: 5,
          executed: 2,
          failedStatement: 3,
          failedLine: 8,
          affectedRows: 0,
          error: "syntax error",
          cancelled: false,
          timedOut: false,
        },
      },
      {}
    );
    assert.equal(
      (await failPending).content,
      "error: syntax error\nfile: /tmp/x.sql\nstatement: 3\nline: 8\nexecuted: 2"
    );

    const cancelPending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/x.sql" },
      makeToolContext().context
    );
    const cancelPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: cancelPoll.requests[0].id,
        result: {
          action: "db_import",
          localPath: "/tmp/x.sql",
          cancelled: true,
          timedOut: false,
          error: "",
        },
      },
      {}
    );
    assert.equal((await cancelPending).content, "status: cancelled");

    const timeoutPending = tool.execute(
      { connectionId: "c1", localPath: "/tmp/x.sql" },
      makeToolContext().context
    );
    const timeoutPoll = await rpc.handlers.poll({ clientId: "w", running: [], connected: ["c1"] }, {});
    await rpc.handlers.finish(
      {
        id: timeoutPoll.requests[0].id,
        result: {
          action: "db_import",
          localPath: "/tmp/x.sql",
          cancelled: false,
          timedOut: true,
          error: "",
        },
      },
      {}
    );
    assert.equal((await timeoutPending).content, "status: timed out");
  } finally {
    await cleanup();
  }
});

function createSessionMock(initialRules = []) {
  const sessions = new Map();
  sessions.set("ses_1", { id: "ses_1", permissions: initialRules.map((rule) => ({ ...rule })) });
  const calls = { get: [], update: [] };
  let failGet = false;
  let failUpdate = false;
  return {
    ctxSession: {
      async get(input) {
        calls.get.push(input);
        if (failGet) throw new Error("session get failed");
        const found = sessions.get(input.sessionID);
        if (!found) throw new Error("session not found");
        return {
          ...found,
          permissions: Array.isArray(found.permissions)
            ? found.permissions.map((rule) => ({ ...rule }))
            : found.permissions,
        };
      },
      async update(input) {
        calls.update.push(input);
        if (failUpdate) throw new Error("session update failed");
        const current = sessions.get(input.sessionID) || { id: input.sessionID };
        sessions.set(input.sessionID, {
          ...current,
          permissions: Array.isArray(input.permissions)
            ? input.permissions.map((rule) => ({ ...rule }))
            : input.permissions,
        });
        return { ...sessions.get(input.sessionID) };
      },
    },
    calls,
    rules(sessionID = "ses_1") {
      const found = sessions.get(sessionID);
      return found && Array.isArray(found.permissions)
        ? found.permissions.map((rule) => ({ ...rule }))
        : [];
    },
    setFailGet(value) {
      failGet = value === true;
    },
    setFailUpdate(value) {
      failUpdate = value === true;
    },
  };
}

test("permissionSession RPCs read and update session permission rules safely", async () => {
  const { ctx, rpc } = createMockCtx();
  const session = createSessionMock([
    { action: "remote_ops", resource: "c1|db_query|read", effect: "allow" },
    { action: "edit", resource: "/a", effect: "allow", extra: "drop" },
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "allow" },
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "deny" },
    { action: "remote_ops", resource: 5, effect: "allow" },
    null,
  ]);
  ctx.session = session.ctxSession;
  const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 0 });

  assert.deepEqual(rpc.definition.methods.permissionSessionCheck.input.required, [
    "sessionID",
    "resources",
  ]);
  assert.deepEqual(rpc.definition.methods.permissionSessionRemember.input.required, [
    "sessionID",
    "resource",
  ]);

  const denied = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
  });
  assert.deepEqual(denied, { ok: true, allowed: false, error: "" });

  const allowed = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|db_query|read"],
  });
  assert.deepEqual(allowed, { ok: true, allowed: true, error: "" });

  const missing = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|read"],
  });
  assert.deepEqual(missing, { ok: true, allowed: false, error: "" });

  const updated = await rpc.handlers.permissionSessionRemember({
    sessionID: "ses_1",
    resource: "c1|ssh_exec|write",
  });
  assert.deepEqual(updated, { ok: true, error: "" });
  assert.deepEqual(session.rules(), [
    { action: "remote_ops", resource: "c1|db_query|read", effect: "allow" },
    { action: "edit", resource: "/a", effect: "allow" },
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "allow" },
  ]);
  const allowedAfter = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
  });
  assert.deepEqual(allowedAfter, { ok: true, allowed: true, error: "" });

  const invalidCheck = await rpc.handlers.permissionSessionCheck({
    sessionID: "",
    resources: ["x"],
  });
  assert.equal(invalidCheck.ok, false);
  assert.equal(invalidCheck.allowed, false);
  assert.match(invalidCheck.error, /参数无效/);
  const emptyResources = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: [" ", 5],
  });
  assert.equal(emptyResources.ok, false);
  assert.equal(emptyResources.allowed, false);

  for (const bad of ["", "  ", "a\nb", "r".repeat(257)]) {
    const invalidRemember = await rpc.handlers.permissionSessionRemember({
      sessionID: "ses_1",
      resource: bad,
    });
    assert.equal(invalidRemember.ok, false);
    assert.match(invalidRemember.error, /参数无效/);
  }

  session.setFailGet(true);
  const getFailedCheck = await rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|db_query|read"],
  });
  assert.equal(getFailedCheck.ok, false);
  assert.equal(getFailedCheck.allowed, false);
  const getFailedRemember = await rpc.handlers.permissionSessionRemember({
    sessionID: "ses_1",
    resource: "c1|db_query|read",
  });
  assert.equal(getFailedRemember.ok, false);
  session.setFailGet(false);

  const beforeFailedUpdate = session.rules();
  session.setFailUpdate(true);
  const updateFailed = await rpc.handlers.permissionSessionRemember({
    sessionID: "ses_1",
    resource: "c1|db_query|read",
  });
  assert.equal(updateFailed.ok, false);
  assert.deepEqual(session.rules(), beforeFailedUpdate);
  session.setFailUpdate(false);

  await cleanup();

  const bare = createMockCtx();
  const bareCleanup = await createRemoteOps(bare.ctx, { permissionReplyWaitMs: 0 });
  const bareCheck = await bare.rpc.handlers.permissionSessionCheck({
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
  });
  assert.equal(bareCheck.ok, false);
  assert.equal(bareCheck.allowed, false);
  const bareRemember = await bare.rpc.handlers.permissionSessionRemember({
    sessionID: "ses_1",
    resource: "c1|ssh_exec|write",
  });
  assert.equal(bareRemember.ok, false);
  await bareCleanup();
});

test("permissionAssert writes session rules only for session-mode always replies", async () => {
  async function runAssert({ initialRules = [], metadata = {}, reply = "always", failUpdate = false }) {
    const { ctx, rpc } = createMockCtx();
    const eventMock = createEventMock();
    ctx.event = eventMock.ctx.event;
    const session = createSessionMock(initialRules);
    session.setFailUpdate(failUpdate);
    ctx.session = session.ctxSession;
    let hostCounter = 0;
    ctx.permission = {
      async assert(input) {
        hostCounter += 1;
        const hostId = `per_host_${hostCounter}`;
        eventMock.emit({
          type: "permission.asked",
          data: {
            id: hostId,
            sessionID: "ses_1",
            action: "remote_ops",
            resources: input.resources,
            metadata: input.metadata,
          },
        });
        eventMock.emit({
          type: "permission.replied",
          data: { sessionID: "ses_1", requestID: hostId, reply },
        });
      },
      async hook() {
        return { async dispose() {} };
      },
    };
    const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 0 });
    const result = await rpc.handlers.permissionAssert(
      {
        requestId: "req-" + Math.random().toString(36).slice(2),
        sessionID: "ses_1",
        action: "remote_ops",
        resources: ["c1|ssh_exec|write"],
        save: ["c1|ssh_exec|write"],
        metadata,
      },
      {}
    );
    const state = { rules: session.rules(), updates: session.calls.update.slice() };
    await cleanup();
    return { result, state };
  }

  const sessionAlways = await runAssert({
    metadata: { approvalMemoryMode: "session" },
  });
  assert.deepEqual(sessionAlways.result, {
    ok: true,
    denied: false,
    error: "",
    decision: "always",
  });
  assert.equal(sessionAlways.state.updates.length, 1);
  assert.equal(sessionAlways.state.updates[0].sessionID, "ses_1");
  assert.deepEqual(sessionAlways.state.updates[0].permissions, [
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "allow" },
  ]);

  const sessionUpdateFailed = await runAssert({
    metadata: { approvalMemoryMode: "session" },
    failUpdate: true,
  });
  assert.deepEqual(sessionUpdateFailed.result, {
    ok: true,
    denied: false,
    error: "",
    decision: "once",
  });
  assert.equal(sessionUpdateFailed.state.updates.length, 1);

  const sessionForceManual = await runAssert({
    metadata: { approvalMemoryMode: "session", forceManual: true },
  });
  assert.equal(sessionForceManual.result.decision, "always");
  assert.equal(sessionForceManual.result.ok, true);
  assert.equal(sessionForceManual.state.updates.length, 1);
  assert.deepEqual(sessionForceManual.state.updates[0].permissions, [
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "allow" },
  ]);

  const hostAlways = await runAssert({
    metadata: { approvalMemoryMode: "host" },
  });
  assert.equal(hostAlways.result.decision, "always");
  assert.equal(hostAlways.state.updates.length, 0);

  const hostDefaultAlways = await runAssert({ metadata: {} });
  assert.equal(hostDefaultAlways.result.decision, "always");
  assert.equal(hostDefaultAlways.state.updates.length, 0);

  const hostForceManual = await runAssert({
    metadata: { forceManual: true },
  });
  assert.equal(hostForceManual.result.decision, "always");
  assert.equal(hostForceManual.state.updates.length, 0);
});

test("permission evaluate hook branches by approval memory mode", async () => {
  const { ctx, rpc } = createMockCtx();
  const hooks = [];
  const session = createSessionMock([
    { action: "remote_ops", resource: "c1|ssh_exec|write", effect: "allow" },
    { action: "remote_ops", resource: "c1|ssh_exec|read", effect: "ask" },
    { action: "remote_ops", resource: "c2|ssh_exec|write", effect: "allow" },
    { action: "remote_ops", resource: "c2|ssh_exec|write", effect: "ask" },
  ]);
  ctx.session = session.ctxSession;
  ctx.permission = {
    async assert() {},
    async hook(name, callback) {
      hooks.push({ name, callback });
      return { async dispose() {} };
    },
  };
  const cleanup = await createRemoteOps(ctx, { permissionReplyWaitMs: 0 });
  assert.equal(hooks.length, 1);
  const hook = hooks[0].callback;

  const hostAllow = {
    action: "remote_ops",
    effect: "allow",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
    metadata: {
      approvalMemoryMode: "host",
      reason: "需要确认",
      command: "rm -rf /tmp/x",
      connectionName: "prod-web",
      tool: "ssh_exec",
    },
  };
  await hook(hostAllow);
  assert.equal(hostAllow.effect, "allow");
  assert.equal(hostAllow.message, "prod-web · ssh_exec\n需要确认\nrm -rf /tmp/x");

  const hostAsk = {
    action: "remote_ops",
    effect: "ask",
    resources: ["c1|ssh_exec|write"],
    metadata: { approvalMemoryMode: "host" },
  };
  await hook(hostAsk);
  assert.equal(hostAsk.effect, "ask");

  const hostForceManual = {
    action: "remote_ops",
    effect: "allow",
    resources: ["c1|ssh_exec|write"],
    metadata: { approvalMemoryMode: "host", forceManual: true },
  };
  await hook(hostForceManual);
  assert.equal(hostForceManual.effect, "allow");

  const sessionAllow = {
    action: "remote_ops",
    effect: "ask",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
    metadata: { approvalMemoryMode: "session" },
  };
  await hook(sessionAllow);
  assert.equal(sessionAllow.effect, "allow");

  const sessionNoRule = {
    action: "remote_ops",
    effect: "allow",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|read"],
    metadata: { approvalMemoryMode: "session" },
  };
  await hook(sessionNoRule);
  assert.equal(sessionNoRule.effect, "ask");

  const sessionLastAsk = {
    action: "remote_ops",
    effect: "allow",
    sessionID: "ses_1",
    resources: ["c2|ssh_exec|write"],
    metadata: { approvalMemoryMode: "session" },
  };
  await hook(sessionLastAsk);
  assert.equal(sessionLastAsk.effect, "ask");

  const denyEvent = {
    action: "remote_ops",
    effect: "deny",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
    metadata: { approvalMemoryMode: "session", reason: "x" },
  };
  await hook(denyEvent);
  assert.equal(denyEvent.effect, "deny");
  assert.equal(denyEvent.message, undefined);

  const defaultModeAllow = {
    action: "remote_ops",
    effect: "allow",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
    metadata: {},
  };
  await hook(defaultModeAllow);
  assert.equal(defaultModeAllow.effect, "allow");

  session.setFailGet(true);
  const sessionGetFailed = {
    action: "remote_ops",
    effect: "allow",
    sessionID: "ses_1",
    resources: ["c1|ssh_exec|write"],
    metadata: { approvalMemoryMode: "session" },
  };
  await hook(sessionGetFailed);
  assert.equal(sessionGetFailed.effect, "ask");
  session.setFailGet(false);

  const otherAction = { action: "read", effect: "allow", metadata: {} };
  await hook(otherAction);
  assert.equal(otherAction.effect, "allow");

  await cleanup();
});
