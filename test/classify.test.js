import test from "node:test";
import assert from "node:assert/strict";
import { classifyCommand, classifySql } from "../src/lib/classify.js";

test("read-only shell commands are allowed", () => {
  assert.equal(classifyCommand("ls -la /var/log").readOnly, true);
  assert.equal(classifyCommand("cat /etc/hosts | grep localhost").readOnly, true);
  assert.equal(classifyCommand("df -h").readOnly, true);
  assert.equal(classifyCommand("/bin/ls").readOnly, true);
  assert.equal(classifyCommand("systemctl status nginx").readOnly, true);
  assert.equal(classifyCommand("journalctl -u nginx -n 100").readOnly, true);
  assert.equal(classifyCommand("docker ps -a").readOnly, true);
  assert.equal(classifyCommand("docker logs --tail 50 web").readOnly, true);
  assert.equal(classifyCommand("find /var/log -name '*.log'").readOnly, true);
  assert.equal(classifyCommand("git status").readOnly, true);
  assert.equal(classifyCommand("git branch -a").readOnly, true);
});

test("writing or unknown shell commands require confirmation", () => {
  assert.equal(classifyCommand("rm -rf /tmp/x").readOnly, false);
  assert.equal(classifyCommand("systemctl restart nginx").readOnly, false);
  assert.equal(classifyCommand("echo hi > /tmp/a").readOnly, false);
  assert.equal(classifyCommand("ls; rm -rf /").readOnly, false);
  assert.equal(classifyCommand("cat a && rm b").readOnly, false);
  assert.equal(classifyCommand("cat a || true").readOnly, false);
  assert.equal(classifyCommand("find / -name '*.log' -delete").readOnly, false);
  assert.equal(classifyCommand("find / -exec rm {} \\;").readOnly, false);
  assert.equal(classifyCommand("docker rm x").readOnly, false);
  assert.equal(classifyCommand("journalctl --vacuum-size=1G").readOnly, false);
  assert.equal(classifyCommand("unknowncmd").readOnly, false);
  assert.equal(classifyCommand("sudo ls").readOnly, false);
  assert.equal(classifyCommand("cat $(rm x)").readOnly, false);
  assert.equal(classifyCommand("cat `rm x`").readOnly, false);
  assert.equal(classifyCommand("cat a | rm b").readOnly, false);
  assert.equal(classifyCommand("").readOnly, false);
  assert.equal(classifyCommand("   ").readOnly, false);
  assert.equal(classifyCommand("git push").readOnly, false);
  assert.equal(classifyCommand("git branch -D old").readOnly, false);
});

test("SQL classification separates reads from writes", () => {
  assert.equal(classifySql("SELECT * FROM users").readOnly, true);
  assert.equal(classifySql("  -- comment\n SELECT 1;").readOnly, true);
  assert.equal(classifySql("select 1; select 2").readOnly, true);
  assert.equal(classifySql("SHOW TABLES").readOnly, true);
  assert.equal(classifySql("DESCRIBE users").readOnly, true);
  assert.equal(classifySql("EXPLAIN SELECT 1").readOnly, true);
  assert.equal(classifySql("WITH x AS (SELECT 1) SELECT * FROM x").readOnly, true);
  assert.equal(classifySql("select 'insert into x' as s").readOnly, true);
  assert.equal(classifySql("select 1 /* delete from x */").readOnly, true);

  assert.equal(classifySql("SELECT 1; DELETE FROM users").readOnly, false);
  assert.equal(classifySql("INSERT INTO users VALUES (1)").readOnly, false);
  assert.equal(classifySql("UPDATE users SET a = 1").readOnly, false);
  assert.equal(classifySql("DELETE FROM users").readOnly, false);
  assert.equal(classifySql("DROP TABLE users").readOnly, false);
  assert.equal(classifySql("EXPLAIN ANALYZE DELETE FROM users").readOnly, false);
  assert.equal(classifySql("WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x").readOnly, false);
  assert.equal(classifySql("SELECT * INTO OUTFILE '/tmp/x' FROM users").readOnly, false);
  assert.equal(classifySql("SELECT * FROM users FOR UPDATE").readOnly, false);
  assert.equal(classifySql("SET GLOBAL read_only = 0").readOnly, false);
  assert.equal(classifySql("").readOnly, false);
  assert.equal(classifySql("   ;  ").readOnly, false);
});

test("SQL dollar-quoted strings do not confuse classification", () => {
  assert.equal(classifySql("SELECT $$delete from x$$ AS note").readOnly, true);
  assert.equal(
    classifySql("SELECT $tag$ insert into x; drop table y $tag$ AS note").readOnly,
    true
  );
});
