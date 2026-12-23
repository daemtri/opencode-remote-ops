import test from "node:test";
import assert from "node:assert/strict";
import {
  buildS3ClientOptions,
  normalizeS3Date,
  redactS3Error,
  createS3Driver,
} from "../src/lib/s3-driver.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function toBytes(value) {
  if (typeof value === "string") return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value === null || value === undefined) return new Uint8Array(0);
  return Uint8Array.from(value);
}

function makeFakeS3Client(spec = {}) {
  const calls = {
    list: [],
    stat: [],
    file: [],
    write: [],
    delete: [],
    presign: [],
    slice: [],
    bytes: [],
  };
  const client = {
    calls,
    _deferred: null,
    list(options) {
      calls.list.push(options);
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve(spec.listResult || { contents: [], isTruncated: false });
    },
    stat(key) {
      calls.stat.push(key);
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve(spec.statResult);
    },
    file(key) {
      calls.file.push(key);
      return {
        slice(start, end) {
          calls.slice.push({ key, start, end });
          return {
            bytes() {
              calls.bytes.push({ key, start, end });
              if (spec.hang) return (client._deferred = deferred()).promise;
              if (spec.bytesError) return Promise.reject(spec.bytesError);
              if (spec.error) return Promise.reject(spec.error);
              const bytes = toBytes(spec.objects ? spec.objects[key] : undefined);
              return Promise.resolve(bytes.slice(start, end));
            },
          };
        },
        write(content, options) {
          calls.write.push({ key, content, options });
          if (spec.hang) return (client._deferred = deferred()).promise;
          if (spec.error) return Promise.reject(spec.error);
          return Promise.resolve(spec.writeResult);
        },
      };
    },
    write(key, content, options) {
      calls.write.push({ key, content, options });
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve(spec.writeResult);
    },
    delete(key) {
      calls.delete.push(key);
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve();
    },
    presign(key, options) {
      calls.presign.push({ key, options });
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve(spec.presignUrl === undefined ? "https://signed" : spec.presignUrl);
    },
  };
  return client;
}

const BASE = {
  requestId: "r1",
  endpoint: "",
  region: "us-east-1",
  bucket: "bucket",
  accessKeyId: "AK",
  secretAccessKey: "SK",
  sessionToken: "",
  virtualHostedStyle: false,
  timeoutSec: 5,
};

const S3_OPTIONS = {
  accessKeyId: "AK",
  secretAccessKey: "SK",
  bucket: "bucket",
  region: "us-east-1",
};

test("buildS3ClientOptions builds explicit client options and only attaches non-empty endpoint/sessionToken", () => {
  assert.deepEqual(
    buildS3ClientOptions({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "",
      endpoint: "",
      region: "us-east-1",
      bucket: "bucket",
      virtualHostedStyle: false,
    }),
    {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      bucket: "bucket",
      region: "us-east-1",
      virtualHostedStyle: false,
    }
  );
  assert.deepEqual(
    buildS3ClientOptions({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "TOKEN",
      endpoint: "https://s3.example.com/base",
      region: "us-west-2",
      bucket: "bucket",
      virtualHostedStyle: true,
    }),
    {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "TOKEN",
      endpoint: "https://s3.example.com/base",
      region: "us-west-2",
      bucket: "bucket",
      virtualHostedStyle: true,
    }
  );
  assert.deepEqual(
    buildS3ClientOptions({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      region: "",
      bucket: "bucket",
    }),
    {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      bucket: "bucket",
      region: "us-east-1",
      virtualHostedStyle: false,
    }
  );
  assert.equal(
    buildS3ClientOptions({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      endpoint: "https://s3.example.com/base/",
      bucket: "bucket",
    }).endpoint,
    "https://s3.example.com/base"
  );
});

test("buildS3ClientOptions rejects invalid endpoint, bucket, credentials and style", () => {
  const valid = { accessKeyId: "AK", secretAccessKey: "SK", bucket: "bucket" };
  for (const endpoint of [
    "ftp://s3.example.com",
    "s3.example.com",
    "https://user:pass@s3.example.com",
    "https://user@s3.example.com",
    "https://s3.example.com?x=1",
    "https://s3.example.com#frag",
    "https://",
  ]) {
    assert.throws(() => buildS3ClientOptions({ ...valid, endpoint }), /Endpoint/);
  }
  for (const bucket of ["", "  ", "bad bucket", "bad\u0000bucket"]) {
    assert.throws(() => buildS3ClientOptions({ ...valid, bucket }), /Bucket/);
  }
  for (const accessKeyId of ["", "  ", "bad key", "bad\u0000key"]) {
    assert.throws(() => buildS3ClientOptions({ ...valid, accessKeyId }), /Access Key ID/);
  }
  for (const secretAccessKey of ["", undefined, null]) {
    assert.throws(() => buildS3ClientOptions({ ...valid, secretAccessKey }), /Secret Access Key/);
  }
  assert.throws(
    () => buildS3ClientOptions({ ...valid, virtualHostedStyle: "yes" }),
    /virtualHostedStyle/
  );
  assert.throws(() => buildS3ClientOptions({ ...valid, region: "bad region" }), /Region/);
});

test("normalizeS3Date normalizes Date and date strings to ISO strings", () => {
  assert.equal(normalizeS3Date(new Date("2026-01-02T03:04:05.000Z")), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeS3Date("2026-01-02T03:04:05.000Z"), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeS3Date("2026-01-02T03:04:05Z"), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeS3Date(Date.parse("2026-01-02T03:04:05.000Z")), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeS3Date(null), "");
  assert.equal(normalizeS3Date(undefined), "");
  assert.equal(normalizeS3Date(""), "");
  assert.equal(normalizeS3Date("not a date"), "not a date");
});

test("redactS3Error removes secret values, encoded values and URL userinfo", () => {
  const redacted = redactS3Error("failed https://user:pass@example.com sk token", {
    secretAccessKey: "sk",
    sessionToken: "token",
  });
  assert.ok(!redacted.includes("sk"));
  assert.ok(!redacted.includes("token"));
  assert.ok(!redacted.includes("user:pass"));
  assert.match(redacted, /https:\/\/\[REDACTED\]@example\.com/);

  const encoded = redactS3Error(
    "failed https://u:p@example.com sk%2F1 tok%2B1 sk/1 tok+1",
    { secretAccessKey: "sk/1", sessionToken: "tok+1" }
  );
  assert.ok(!encoded.includes("sk%2F1"));
  assert.ok(!encoded.includes("sk/1"));
  assert.ok(!encoded.includes("tok%2B1"));
  assert.ok(!encoded.includes("tok+1"));
  assert.match(encoded, /https:\/\/\[REDACTED\]@example\.com/);

  const fromError = redactS3Error(new Error("boom sk"), { secretAccessKey: "sk" });
  assert.match(fromError, /boom/);
  assert.ok(!fromError.includes("sk"));
  assert.equal(redactS3Error("plain", null), "plain");
});

test("default factory errors when Bun.S3Client is unavailable", async () => {
  const prevBun = globalThis.Bun;
  delete globalThis.Bun;
  try {
    const driver = createS3Driver();
    const result = await driver.runAction({ ...BASE, action: "list" });
    assert.match(result.error, /Bun\.S3Client|内置 S3 驱动不可用/);
    assert.equal(result.result, null);
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  } finally {
    if (prevBun !== undefined) globalThis.Bun = prevBun;
    else delete globalThis.Bun;
  }
});

test("default factory passes explicit options to Bun.S3Client", async () => {
  const prevBun = globalThis.Bun;
  const prevEnv = process.env.AWS_SECRET_ACCESS_KEY;
  let constructed = null;
  let listOptions = null;
  class FakeS3Client {
    constructor(options) {
      constructed = { ...options };
    }
    async list(options) {
      listOptions = options;
      return { contents: [], isTruncated: false };
    }
  }
  globalThis.Bun = { S3Client: FakeS3Client, version: "1.4.5" };
  process.env.AWS_SECRET_ACCESS_KEY = "env-secret-should-not-leak";
  try {
    const driver = createS3Driver();
    const result = await driver.runAction({
      ...BASE,
      action: "list",
      endpoint: "https://s3.example.com/base",
      region: "us-west-2",
      sessionToken: "TOKEN",
      virtualHostedStyle: true,
      maxKeys: 10,
    });
    assert.equal(result.error, "");
    assert.deepEqual(result.result, { objects: [], isTruncated: false });
    assert.deepEqual(constructed, {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      bucket: "bucket",
      region: "us-west-2",
      virtualHostedStyle: true,
      endpoint: "https://s3.example.com/base",
      sessionToken: "TOKEN",
    });
    assert.deepEqual(listOptions, { maxKeys: 10 });
  } finally {
    if (prevEnv === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevEnv;
    if (prevBun !== undefined) globalThis.Bun = prevBun;
    else delete globalThis.Bun;
  }
});

test("clientFactory receives explicit client options without endpoints or tokens when empty", async () => {
  let captured = null;
  const driver = createS3Driver({
    clientFactory(options) {
      captured = options;
      return makeFakeS3Client({ listResult: { contents: [], isTruncated: false } });
    },
  });
  const result = await driver.runAction({ ...BASE, action: "list" });
  assert.equal(result.error, "");
  assert.deepEqual(captured, { ...S3_OPTIONS, virtualHostedStyle: false });
  assert.equal("endpoint" in captured, false);
  assert.equal("sessionToken" in captured, false);

  let full = null;
  const driver2 = createS3Driver({
    clientFactory(options) {
      full = options;
      return makeFakeS3Client({ listResult: { contents: [], isTruncated: false } });
    },
  });
  await driver2.runAction({
    ...BASE,
    action: "list",
    endpoint: "https://s3.example.com/base/",
    region: "us-west-2",
    sessionToken: "TOKEN",
    virtualHostedStyle: true,
  });
  assert.deepEqual(full, {
    accessKeyId: "AK",
    secretAccessKey: "SK",
    bucket: "bucket",
    region: "us-west-2",
    virtualHostedStyle: true,
    endpoint: "https://s3.example.com/base",
    sessionToken: "TOKEN",
  });
});

test("list calls client.list with options and normalizes object fields", async () => {
  const fake = makeFakeS3Client({
    listResult: {
      contents: [
        {
          key: "img/a.png",
          size: 12,
          lastModified: new Date("2026-01-02T03:04:05.000Z"),
          eTag: '"abc"',
        },
      ],
      isTruncated: true,
    },
  });
  const driver = createS3Driver({ clientFactory: () => fake });
  const list = await driver.runAction({
    ...BASE,
    action: "list",
    prefix: "img/",
    maxKeys: 50,
    startAfter: "img/a",
  });
  assert.deepEqual(list, {
    action: "list",
    result: {
      objects: [
        { key: "img/a.png", size: 12, lastModified: "2026-01-02T03:04:05.000Z", etag: '"abc"' },
      ],
      isTruncated: true,
      nextStartAfter: "img/a.png",
    },
    error: "",
    cancelled: false,
    timedOut: false,
  });
  assert.deepEqual(fake.calls.list, [{ prefix: "img/", maxKeys: 50, startAfter: "img/a" }]);
});

test("list supports default options, lowercase etag and string dates and omits nextStartAfter when not truncated", async () => {
  const fake = makeFakeS3Client({
    listResult: {
      contents: [
        {
          key: "b.txt",
          size: 1,
          lastModified: "2026-01-02T03:04:05.000Z",
          etag: '"e"',
        },
      ],
      isTruncated: false,
    },
  });
  const driver = createS3Driver({ clientFactory: () => fake });
  const list = await driver.runAction({ ...BASE, action: "list" });
  assert.deepEqual(list.result, {
    objects: [{ key: "b.txt", size: 1, lastModified: "2026-01-02T03:04:05.000Z", etag: '"e"' }],
    isTruncated: false,
  });
  assert.equal("nextStartAfter" in list.result, false);
  assert.deepEqual(fake.calls.list, [{ maxKeys: 200 }]);

  assert.deepEqual(
    (
      await driver.runAction({
        ...BASE,
        requestId: "r2",
        action: "list",
        maxKeys: 1,
      })
    ).result.isTruncated,
    false
  );
  assert.deepEqual(fake.calls.list[1], { maxKeys: 1 });
});

test("stat normalizes metadata and returns requested key", async () => {
  const fake = makeFakeS3Client({
    statResult: {
      size: 3,
      etag: '"e"',
      type: "text/plain",
      lastModified: new Date("2026-01-02T03:04:05.000Z"),
    },
  });
  const driver = createS3Driver({ clientFactory: () => fake });
  const stat = await driver.runAction({ ...BASE, action: "stat", key: "k" });
  assert.deepEqual(stat.result, {
    key: "k",
    size: 3,
    etag: '"e"',
    type: "text/plain",
    lastModified: "2026-01-02T03:04:05.000Z",
  });
  assert.deepEqual(fake.calls.stat, ["k"]);
});

test("read returns text ranges, empty reads and offset-past-end reads", async () => {
  const objects = {
    k: "abcdefgh",
    unicode: "你好世界",
    empty: new Uint8Array(0),
  };
  const fake = makeFakeS3Client({ objects });
  const driver = createS3Driver({ clientFactory: () => fake });

  const textRead = await driver.runAction({
    ...BASE,
    action: "read",
    key: "k",
    offset: 2,
    maxBytes: 4,
  });
  assert.deepEqual(textRead.result, {
    key: "k",
    offset: 2,
    bytesRead: 4,
    binary: false,
    text: "cdef",
    truncated: true,
  });
  assert.equal(textRead.truncated, true);
  assert.deepEqual(fake.calls.slice[0], { key: "k", start: 2, end: 7 });

  const exactRead = await driver.runAction({
    ...BASE,
    requestId: "exact",
    action: "read",
    key: "k",
    offset: 2,
    maxBytes: 6,
  });
  assert.deepEqual(exactRead.result, {
    key: "k",
    offset: 2,
    bytesRead: 6,
    binary: false,
    text: "cdefgh",
    truncated: false,
  });
  assert.equal("truncated" in exactRead, false);

  const emptyRead = await driver.runAction({
    ...BASE,
    requestId: "empty",
    action: "read",
    key: "empty",
    offset: 0,
    maxBytes: 10,
  });
  assert.deepEqual(emptyRead.result, {
    key: "empty",
    offset: 0,
    bytesRead: 0,
    binary: false,
    text: "",
    truncated: false,
  });

  const pastEnd = await driver.runAction({
    ...BASE,
    requestId: "past",
    action: "read",
    key: "k",
    offset: 100,
    maxBytes: 10,
  });
  assert.deepEqual(pastEnd.result, {
    key: "k",
    offset: 100,
    bytesRead: 0,
    binary: false,
    text: "",
    truncated: false,
  });

  const unicodeRead = await driver.runAction({
    ...BASE,
    requestId: "unicode",
    action: "read",
    key: "unicode",
    offset: 0,
    maxBytes: 12,
  });
  assert.deepEqual(unicodeRead.result, {
    key: "unicode",
    offset: 0,
    bytesRead: 12,
    binary: false,
    text: "你好世界",
    truncated: false,
  });
});

test("read falls back to stat and returns empty text when Bun range fetch fails on empty or past-end objects", async () => {
  const rangeError = Object.assign(new Error("an unexpected error has occurred"), {
    code: "UnknownError",
    name: "S3Error",
  });

  const emptyClient = makeFakeS3Client({ bytesError: rangeError, statResult: { size: 0 } });
  const emptyDriver = createS3Driver({ clientFactory: () => emptyClient });
  const emptyRead = await emptyDriver.runAction({
    ...BASE,
    requestId: "empty-416",
    action: "read",
    key: "empty",
    offset: 0,
    maxBytes: 10,
  });
  assert.deepEqual(emptyRead.result, {
    key: "empty",
    offset: 0,
    bytesRead: 0,
    binary: false,
    text: "",
    truncated: false,
  });
  assert.deepEqual(emptyClient.calls.stat, ["empty"]);

  const pastClient = makeFakeS3Client({ bytesError: rangeError, statResult: { size: 8 } });
  const pastDriver = createS3Driver({ clientFactory: () => pastClient });
  const pastRead = await pastDriver.runAction({
    ...BASE,
    requestId: "past-416",
    action: "read",
    key: "k",
    offset: 8,
    maxBytes: 10,
  });
  assert.deepEqual(pastRead.result, {
    key: "k",
    offset: 8,
    bytesRead: 0,
    binary: false,
    text: "",
    truncated: false,
  });

  const realErrorClient = makeFakeS3Client({ bytesError: rangeError, statResult: { size: 8 } });
  const realErrorDriver = createS3Driver({ clientFactory: () => realErrorClient });
  const failed = await realErrorDriver.runAction({
    ...BASE,
    requestId: "real-error",
    action: "read",
    key: "k",
    offset: 0,
    maxBytes: 10,
  });
  assert.equal(failed.result, null);
  assert.match(failed.error, /unexpected error/);

  const noStatClient = makeFakeS3Client({ bytesError: rangeError });
  noStatClient.stat = undefined;
  const noStatDriver = createS3Driver({ clientFactory: () => noStatClient });
  const noStatFailed = await noStatDriver.runAction({
    ...BASE,
    requestId: "no-stat",
    action: "read",
    key: "empty",
    offset: 0,
    maxBytes: 10,
  });
  assert.equal(noStatFailed.result, null);
  assert.match(noStatFailed.error, /unexpected error/);
});

test("read trims incomplete trailing UTF-8 characters at truncated boundaries instead of returning hex", async () => {
  const objects = {
    cjk: "a你b好c",
    emoji: "x😀y",
    invalid: new Uint8Array([0x61, 0xff, 0x62]),
  };
  const fake = makeFakeS3Client({ objects });
  const driver = createS3Driver({ clientFactory: () => fake });

  const cutInsideYou = await driver.runAction({
    ...BASE,
    action: "read",
    key: "cjk",
    offset: 0,
    maxBytes: 2,
  });
  assert.deepEqual(cutInsideYou.result, {
    key: "cjk",
    offset: 0,
    bytesRead: 1,
    binary: false,
    text: "a",
    truncated: true,
  });
  assert.equal(cutInsideYou.truncated, true);

  const cutInsideYouAgain = await driver.runAction({
    ...BASE,
    requestId: "cjk-3",
    action: "read",
    key: "cjk",
    offset: 0,
    maxBytes: 3,
  });
  assert.deepEqual(cutInsideYouAgain.result, {
    key: "cjk",
    offset: 0,
    bytesRead: 1,
    binary: false,
    text: "a",
    truncated: true,
  });

  const cutCompleteChar = await driver.runAction({
    ...BASE,
    requestId: "cjk-4",
    action: "read",
    key: "cjk",
    offset: 0,
    maxBytes: 4,
  });
  assert.deepEqual(cutCompleteChar.result, {
    key: "cjk",
    offset: 0,
    bytesRead: 4,
    binary: false,
    text: "a你",
    truncated: true,
  });

  const cutInsideHao = await driver.runAction({
    ...BASE,
    requestId: "cjk-6",
    action: "read",
    key: "cjk",
    offset: 0,
    maxBytes: 6,
  });
  assert.deepEqual(cutInsideHao.result, {
    key: "cjk",
    offset: 0,
    bytesRead: 5,
    binary: false,
    text: "a你b",
    truncated: true,
  });

  const cutInsideEmoji2 = await driver.runAction({
    ...BASE,
    requestId: "emoji-2",
    action: "read",
    key: "emoji",
    offset: 0,
    maxBytes: 3,
  });
  assert.deepEqual(cutInsideEmoji2.result, {
    key: "emoji",
    offset: 0,
    bytesRead: 1,
    binary: false,
    text: "x",
    truncated: true,
  });

  const cutInsideEmoji3 = await driver.runAction({
    ...BASE,
    requestId: "emoji-3",
    action: "read",
    key: "emoji",
    offset: 0,
    maxBytes: 4,
  });
  assert.deepEqual(cutInsideEmoji3.result, {
    key: "emoji",
    offset: 0,
    bytesRead: 1,
    binary: false,
    text: "x",
    truncated: true,
  });

  const stillBinary = await driver.runAction({
    ...BASE,
    requestId: "invalid",
    action: "read",
    key: "invalid",
    offset: 0,
    maxBytes: 2,
  });
  assert.deepEqual(stillBinary.result, {
    key: "invalid",
    offset: 0,
    bytesRead: 2,
    binary: true,
    hex: "0x61ff",
    truncated: true,
  });
});

test("read handles binary objects with hex preview, truncation and 256-byte preview limit", async () => {
  const large = new Uint8Array(1025);
  large.set([0x00, 0x01, 0xff, 0xfe]);
  const objects = {
    bin: large,
    tiny: new Uint8Array([0x00, 0x01, 0xff, 0xfe]),
  };
  const fake = makeFakeS3Client({ objects });
  const driver = createS3Driver({ clientFactory: () => fake });

  const tinyRead = await driver.runAction({
    ...BASE,
    action: "read",
    key: "tiny",
    offset: 0,
    maxBytes: 1024,
  });
  assert.equal(tinyRead.result.binary, true);
  assert.equal(tinyRead.result.hex, "0x0001fffe");
  assert.equal(tinyRead.result.truncated, false);
  assert.equal(tinyRead.result.bytesRead, 4);
  assert.equal("text" in tinyRead.result, false);

  const binSlice = await driver.runAction({
    ...BASE,
    requestId: "bin-slice",
    action: "read",
    key: "bin",
    offset: 0,
    maxBytes: 4,
  });
  assert.equal(binSlice.result.binary, true);
  assert.equal(binSlice.result.hex, "0x0001fffe");
  assert.equal(binSlice.result.truncated, true);
  assert.equal(binSlice.result.bytesRead, 4);

  const binRead = await driver.runAction({
    ...BASE,
    requestId: "bin-preview",
    action: "read",
    key: "bin",
    offset: 0,
    maxBytes: 1024,
  });
  assert.equal(binRead.result.binary, true);
  assert.equal(binRead.result.bytesRead, 1024);
  assert.ok(binRead.result.hex.startsWith("0x0001fffe"));
  assert.ok(binRead.result.hex.endsWith("…"));
  assert.equal(binRead.result.hex.length, 2 + 256 * 2 + 1);
  assert.equal(binRead.result.truncated, true);
  assert.equal(binRead.truncated, true);
  assert.deepEqual(fake.calls.slice[1], { key: "bin", start: 0, end: 5 });
  assert.deepEqual(fake.calls.slice[2], { key: "bin", start: 0, end: 1025 });
});

test("write records content and options, uses returned byte count and falls back to UTF-8 length", async () => {
  const fake = makeFakeS3Client({ writeResult: 5 });
  const driver = createS3Driver({ clientFactory: () => fake });
  const write = await driver.runAction({
    ...BASE,
    action: "write",
    key: "k",
    content: "hello",
    contentType: "text/plain",
  });
  assert.deepEqual(write.result, { key: "k", bytesWritten: 5, contentType: "text/plain" });
  assert.deepEqual(fake.calls.write, [
    { key: "k", content: "hello", options: { type: "text/plain" } },
  ]);

  const fakeNoReturn = makeFakeS3Client();
  const driver2 = createS3Driver({ clientFactory: () => fakeNoReturn });
  const fallback = await driver2.runAction({
    ...BASE,
    requestId: "fallback",
    action: "write",
    key: "k",
    content: "你好",
  });
  assert.deepEqual(fallback.result, { key: "k", bytesWritten: 6 });
  assert.equal("contentType" in fallback.result, false);
  assert.deepEqual(fakeNoReturn.calls.write, [
    { key: "k", content: "你好", options: undefined },
  ]);
});

test("delete and presign return normalized results and pass options", async () => {
  const fake = makeFakeS3Client({ presignUrl: "https://signed" });
  const driver = createS3Driver({ clientFactory: () => fake });

  const del = await driver.runAction({ ...BASE, action: "delete", key: "k" });
  assert.deepEqual(del.result, { key: "k", deleted: true });
  assert.deepEqual(fake.calls.delete, ["k"]);

  const presign = await driver.runAction({ ...BASE, action: "presign", key: "k" });
  assert.deepEqual(presign.result, {
    key: "k",
    method: "GET",
    url: "https://signed",
    expiresIn: 3600,
  });
  assert.deepEqual(fake.calls.presign, [{ key: "k", options: { method: "GET", expiresIn: 3600 } }]);

  const head = await driver.runAction({
    ...BASE,
    requestId: "head",
    action: "presign",
    key: "k",
    method: "HEAD",
    expiresIn: 120,
  });
  assert.deepEqual(head.result, {
    key: "k",
    method: "HEAD",
    url: "https://signed",
    expiresIn: 120,
  });
  assert.deepEqual(fake.calls.presign[1], { key: "k", options: { method: "HEAD", expiresIn: 120 } });
});

test("runAction rejects invalid input without creating clients", async () => {
  let calls = 0;
  const driver = createS3Driver({
    clientFactory() {
      calls += 1;
      return makeFakeS3Client();
    },
  });
  const invalids = [
    { ...BASE, requestId: "" },
    { ...BASE, action: "copy" },
    { ...BASE, timeoutSec: 0 },
    { ...BASE, timeoutSec: 3601 },
    { ...BASE, bucket: "" },
    { ...BASE, accessKeyId: "" },
    { ...BASE, secretAccessKey: "" },
    { ...BASE, endpoint: "ftp://s3.example.com" },
    { ...BASE, endpoint: "https://user:pass@s3.example.com" },
    { ...BASE, endpoint: "https://s3.example.com?x=1" },
    { ...BASE, virtualHostedStyle: "yes" },
    { ...BASE, action: "list", maxKeys: 0 },
    { ...BASE, action: "list", maxKeys: 201 },
    { ...BASE, action: "list", prefix: "bad\u0000prefix" },
    { ...BASE, action: "stat", key: "" },
    { ...BASE, action: "stat", key: "a".repeat(1025) },
    { ...BASE, action: "read", key: "k", offset: -1 },
    { ...BASE, action: "read", key: "k", maxBytes: 0 },
    { ...BASE, action: "read", key: "k", maxBytes: 65537 },
    { ...BASE, action: "write", key: "k", content: 123 },
    { ...BASE, action: "write", key: "k", content: "x", contentType: "bad\nvalue" },
    { ...BASE, action: "presign", key: "k", method: "PUT" },
    { ...BASE, action: "presign", key: "k", expiresIn: 59 },
    { ...BASE, action: "presign", key: "k", expiresIn: 604801 },
  ];
  for (const input of invalids) {
    const result = await driver.runAction(input);
    assert.match(result.error, /参数无效/);
    assert.equal(result.result, null);
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  }
  assert.equal(calls, 0);
});

test("runAction rejects duplicate active request ids", async () => {
  const fake = makeFakeS3Client({ hang: true });
  const driver = createS3Driver({ clientFactory: () => fake });
  const first = driver.runAction({ ...BASE, requestId: "dup", action: "list" });
  await new Promise((resolve) => setImmediate(resolve));
  const duplicate = await driver.runAction({ ...BASE, requestId: "dup", action: "list" });
  assert.match(duplicate.error, /正在执行中/);
  assert.equal(duplicate.result, null);
  assert.equal(duplicate.cancelled, false);
  assert.equal(duplicate.timedOut, false);
  assert.equal(driver.cancelAction("dup"), true);
  const cancelled = await first;
  assert.equal(cancelled.cancelled, true);
});

test("runAction times out, ignores late results and late rejections", async () => {
  const timeoutFake = makeFakeS3Client({ hang: true });
  const timeoutDriver = createS3Driver({
    clientFactory: () => timeoutFake,
    timeoutMs: 20,
  });
  const timedOut = await timeoutDriver.runAction({
    ...BASE,
    requestId: "timeout",
    action: "list",
  });
  assert.deepEqual(timedOut, {
    action: "list",
    result: null,
    error: "",
    cancelled: false,
    timedOut: true,
  });
  assert.equal(timeoutDriver.cancelAction("timeout"), false);
  timeoutFake._deferred.resolve({ contents: [], isTruncated: false });
  await new Promise((resolve) => setImmediate(resolve));

  const rejectFake = makeFakeS3Client({ hang: true });
  const rejectDriver = createS3Driver({
    clientFactory: () => rejectFake,
    timeoutMs: 20,
  });
  const timedOutAgain = await rejectDriver.runAction({
    ...BASE,
    requestId: "timeout-reject",
    action: "list",
  });
  assert.equal(timedOutAgain.timedOut, true);
  rejectFake._deferred.reject(new Error("late failure"));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
});

test("cancelAction and cancelAll cancel active requests and ignore late results", async () => {
  const fakes = [];
  const driver = createS3Driver({
    clientFactory() {
      const fake = makeFakeS3Client({ hang: true });
      fakes.push(fake);
      return fake;
    },
  });
  const p1 = driver.runAction({ ...BASE, requestId: "r1", action: "list" });
  const p2 = driver.runAction({ ...BASE, requestId: "r2", action: "list" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(driver.cancelAction("unknown"), false);
  assert.equal(driver.cancelAction("r1"), true);
  const r1 = await p1;
  assert.deepEqual(r1, {
    action: "list",
    result: null,
    error: "",
    cancelled: true,
    timedOut: false,
  });
  assert.equal(driver.cancelAction("r1"), false);
  assert.equal(driver.cancelAll(), 1);
  const r2 = await p2;
  assert.equal(r2.cancelled, true);
  assert.equal(r2.timedOut, false);
  assert.equal(r2.result, null);
  assert.equal(driver.cancelAll(), 0);
  fakes[0]._deferred.resolve({ contents: [], isTruncated: false });
  fakes[1]._deferred.resolve({ contents: [], isTruncated: false });
  await new Promise((resolve) => setImmediate(resolve));
});

test("runAction redacts secrets and endpoint userinfo from client errors and factory errors", async () => {
  const fake = makeFakeS3Client({
    error: new Error("list failed https://user:pass@example.com sk token"),
  });
  const driver = createS3Driver({ clientFactory: () => fake });
  const result = await driver.runAction({
    ...BASE,
    action: "list",
    secretAccessKey: "sk",
    sessionToken: "token",
  });
  assert.match(result.error, /list failed/);
  assert.match(result.error, /https:\/\/\[REDACTED\]@example\.com/);
  assert.ok(!result.error.includes("sk"));
  assert.ok(!result.error.includes("token"));
  assert.ok(!result.error.includes("user:pass"));
  assert.equal(result.result, null);
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);

  const encoded = makeFakeS3Client({
    error: new Error("denied key=sk%2F1 token=tok%2B1"),
  });
  const encodedDriver = createS3Driver({ clientFactory: () => encoded });
  const encodedResult = await encodedDriver.runAction({
    ...BASE,
    requestId: "encoded",
    action: "list",
    secretAccessKey: "sk/1",
    sessionToken: "tok+1",
  });
  assert.ok(!encodedResult.error.includes("sk%2F1"));
  assert.ok(!encodedResult.error.includes("sk/1"));
  assert.ok(!encodedResult.error.includes("tok%2B1"));
  assert.ok(!encodedResult.error.includes("tok+1"));
  assert.match(encodedResult.error, /\[REDACTED\]/);

  const factoryDriver = createS3Driver({
    clientFactory() {
      throw new Error("factory failed sk https://u:p@example.com");
    },
  });
  const factoryResult = await factoryDriver.runAction({
    ...BASE,
    requestId: "factory",
    action: "list",
    secretAccessKey: "sk",
  });
  assert.match(factoryResult.error, /factory failed/);
  assert.ok(!factoryResult.error.includes("sk"));
  assert.ok(!factoryResult.error.includes("u:p"));
  assert.match(factoryResult.error, /https:\/\/\[REDACTED\]@example\.com/);
  assert.equal(factoryResult.result, null);
  assert.equal(factoryResult.cancelled, false);
  assert.equal(factoryResult.timedOut, false);
});

test("runAction reports invalid clients returned by factory without rejecting", async () => {
  const driver = createS3Driver({ clientFactory: () => ({}) });
  const result = await driver.runAction({ ...BASE, action: "list" });
  assert.match(result.error, /客户端无效/);
  assert.equal(result.result, null);
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);
});
