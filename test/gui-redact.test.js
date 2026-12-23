import test from "node:test";
import assert from "node:assert/strict";
import redact from "../gui/lib/redact.js";

const { redactSecrets } = redact;

test("redacts password assignments and database password env vars", () => {
  assert.equal(redactSecrets("password=hunter2 host=x"), "password=[REDACTED] host=x");
  assert.equal(redactSecrets("PGPASSWORD=supersecret psql"), "PGPASSWORD=[REDACTED] psql");
  assert.equal(redactSecrets("MYSQL_PWD='my secret' mysql"), "MYSQL_PWD=[REDACTED] mysql");
  assert.equal(redactSecrets('{"user":"a","password":"p@ss"}'), '{"user":"a","password":[REDACTED]}');
});

test("redacts password flags regardless of separator", () => {
  assert.equal(redactSecrets("cmd --password hunter2 --port 22"), "cmd --password [REDACTED] --port 22");
  assert.equal(redactSecrets("cmd --password=hunter2"), "cmd --password=[REDACTED]");
  assert.equal(redactSecrets("cmd --passphrase 'key pass'"), "cmd --passphrase [REDACTED]");
});

test("redacts bearer tokens and authorization headers", () => {
  assert.equal(redactSecrets("Authorization: Bearer abc.def.ghi"), "Authorization: Bearer [REDACTED]");
  assert.equal(redactSecrets("curl -H 'Authorization: Basic dXNlcjpwYXNz'"), "curl -H 'Authorization: Basic [REDACTED]'");
  assert.equal(redactSecrets("token uses Bearer abcdefgh12345678"), "token uses Bearer [REDACTED]");
});

test("redacts credentials embedded in connection strings", () => {
  assert.equal(
    redactSecrets("postgres://app:secret@db.internal:5432/app"),
    "postgres://app:[REDACTED]@db.internal:5432/app"
  );
  assert.equal(redactSecrets("mysql://root:pw@127.0.0.1/app"), "mysql://root:[REDACTED]@127.0.0.1/app");
});

test("redacts private key blocks and SQL passwords", () => {
  const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----";
  const out = redactSecrets(`before ${pem} after`);
  assert.ok(!out.includes("abc"));
  assert.ok(out.includes("[REDACTED]"));
  assert.equal(
    redactSecrets("CREATE USER x IDENTIFIED BY 'secret'"),
    "CREATE USER x IDENTIFIED BY [REDACTED]"
  );
});

test("redacts Redis credential-bearing command arguments", () => {
  assert.equal(redactSecrets("redis: AUTH hunter2"), "redis: AUTH [REDACTED]");
  assert.equal(redactSecrets("redis: HELLO 3 AUTH default hunter2"), "redis: HELLO 3 AUTH default [REDACTED]");
  assert.equal(redactSecrets("redis: CONFIG SET requirepass hunter2"), "redis: CONFIG SET requirepass [REDACTED]");
  assert.equal(redactSecrets("redis: CONFIG SET masterauth hunter2"), "redis: CONFIG SET masterauth [REDACTED]");
  assert.equal(redactSecrets("redis: ACL SETUSER alice on >hunter2 ~key* +get"), "redis: ACL SETUSER alice on >[REDACTED] ~key* +get");
  assert.equal(redactSecrets("redis: MIGRATE host 6379 key 0 5000 AUTH hunter2"), "redis: MIGRATE host 6379 key 0 5000 AUTH [REDACTED]");
  assert.equal(redactSecrets("redis: MIGRATE host 6379 key 0 5000 AUTH2 alice hunter2"), "redis: MIGRATE host 6379 key 0 5000 AUTH2 alice [REDACTED]");
  assert.equal(redactSecrets("redis: CONFIG SET requirepass \"my secret\""), "redis: CONFIG SET requirepass [REDACTED]");
});

test("redacts AWS/S3 credential assignments and presigned URL query signatures", () => {
  assert.equal(redactSecrets("AWS_SECRET_ACCESS_KEY=abc123"), "AWS_SECRET_ACCESS_KEY=[REDACTED]");
  assert.equal(redactSecrets("secretAccessKey=abc sessionToken=xyz"), "secretAccessKey=[REDACTED] sessionToken=[REDACTED]");
  assert.equal(
    redactSecrets("https://bucket.s3.example.com/k?X-Amz-Credential=AK%2Fdate&X-Amz-Signature=sig&X-Amz-Security-Token=tok"),
    "https://bucket.s3.example.com/k?X-Amz-Credential=[REDACTED]&X-Amz-Signature=[REDACTED]&X-Amz-Security-Token=[REDACTED]"
  );
  assert.equal(
    redactSecrets("aws_session_token='tok' secret_access_key=key"),
    "aws_session_token=[REDACTED] secret_access_key=[REDACTED]"
  );
  assert.equal(
    redactSecrets('{"secretAccessKey":"abc","sessionToken":"xyz"}'),
    '{"secretAccessKey":[REDACTED],"sessionToken":[REDACTED]}'
  );
  assert.equal(
    redactSecrets("https://key:secret@bucket.s3.example.com/k"),
    "https://key:[REDACTED]@bucket.s3.example.com/k"
  );
  assert.equal(
    redactSecrets("https://AKIAUSER@bucket.s3.example.com/k"),
    "https://[REDACTED]@bucket.s3.example.com/k"
  );
});

test("leaves ordinary text untouched and tolerates empty input", () => {
  assert.equal(redactSecrets("ls -la /tmp"), "ls -la /tmp");
  assert.equal(redactSecrets("SELECT * FROM users WHERE id = 1"), "SELECT * FROM users WHERE id = 1");
  assert.equal(redactSecrets(""), "");
  assert.equal(redactSecrets(null), "");
  assert.equal(redactSecrets(undefined), "");
});
