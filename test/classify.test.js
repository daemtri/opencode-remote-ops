import test from "node:test";
import assert from "node:assert/strict";
import { classifyCommand, classifySql, classifyRedisCommand } from "../src/lib/classify.js";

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

test("quoted pipeline separators and operators stay literal arguments", () => {
  const cmd =
    "journalctl -u short-admin --since '2026-12-23 12:30:00' --no-pager -o short-iso | grep -n -E 'deletePt|代理不存在|promotion/link|Error|450' | tail -60";
  assert.equal(classifyCommand(cmd).readOnly, true);
  assert.equal(classifyCommand("grep -E 'a|b' file").readOnly, true);
  assert.equal(classifyCommand('grep "a|b" file').readOnly, true);
  assert.equal(classifyCommand("grep 'a;b>c' file").readOnly, true);
  assert.equal(classifyCommand("grep 'a|b' file; rm x").readOnly, false);
  assert.equal(classifyCommand("grep 'a|b' file && rm x").readOnly, false);
  assert.equal(classifyCommand("grep 'a|b' file || rm x").readOnly, false);
  assert.equal(classifyCommand("grep 'a|b' file > out").readOnly, false);
  assert.equal(classifyCommand("grep 'unterminated file").readOnly, false);
});

test("safe read-only redirects and command chains are allowed", () => {
  assert.equal(classifyCommand("systemctl cat short-admin 2>&1 | head -80").readOnly, true);
  assert.equal(
    classifyCommand("journalctl -u short-admin --no-pager 2>/dev/null | tail -50").readOnly,
    true
  );
  assert.equal(classifyCommand("cat /etc/hosts >/dev/null").readOnly, true);
  assert.equal(classifyCommand("cat /etc/hosts 1>/dev/null 2>&1").readOnly, true);
  assert.equal(classifyCommand("df -h /tmp | tail -3; du -sh /tmp 2>/dev/null").readOnly, true);
  assert.equal(
    classifyCommand(
      "systemctl status short-admin --no-pager -l 2>&1 | head -40; echo '---PS---'; ps -ef | grep -E 'bun|short-admin' | grep -v grep; journalctl -u short-admin -n 20"
    ).readOnly,
    true
  );
  assert.equal(classifyCommand("nginx -T 2>/dev/null | grep -nE 'proxy_pass' | head -20").readOnly, true);
  assert.equal(classifyCommand("sleep 1; systemctl is-active short-admin").readOnly, true);
  assert.equal(classifyCommand("du -sh /mnt/app 2>&1; systemctl is-active short-admin").readOnly, true);
  assert.equal(classifyCommand("cat a && grep b c").readOnly, true);
  assert.equal(classifyCommand("systemctl status x | head -12; journalctl -u x -n 5").readOnly, true);

  // Still reject real writes, dangerous redirects and non-read-only chains.
  assert.equal(classifyCommand("echo hi > /tmp/a").readOnly, false);
  assert.equal(classifyCommand("cat a 2>/tmp/err").readOnly, false);
  assert.equal(classifyCommand("cat a >> /dev/null").readOnly, false);
  assert.equal(classifyCommand("cat a > /dev/nullx").readOnly, false);
  assert.equal(classifyCommand("echo ok; rm -rf /tmp/x").readOnly, false);
  assert.equal(classifyCommand("grep a f && rm -f f").readOnly, false);
  assert.equal(classifyCommand("grep a f || rm -f f").readOnly, false);
  assert.equal(classifyCommand("nginx -s reload").readOnly, false);
  assert.equal(classifyCommand("nginx").readOnly, false);
  assert.equal(classifyCommand('echo "$(rm x)"').readOnly, false);
  assert.equal(classifyCommand('echo "`rm x`"').readOnly, false);
  assert.equal(classifyCommand("sleep 1 & rm x").readOnly, false);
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

test("Redis read-only whitelist commands skip confirmation", () => {
  for (const args of [
    ["get", "k"],
    ["  SCAN ", "0", "MATCH", "user:*"],
    ["MGET", "a", "b"],
    ["TTL", "k"],
    ["TYPE", "k"],
    ["EXISTS", "k"],
    ["HGETALL", "u:1"],
    ["HRANDFIELD", "u:1"],
    ["LRANGE", "list", "0", "-1"],
    ["SMEMBERS", "set"],
    ["ZRANGE", "zset", "0", "-1", "WITHSCORES"],
    ["XLEN", "stream"],
    ["XINFO", "STREAM", "stream"],
    ["INFO"],
    ["PING"],
    ["COMMAND"],
    ["COMMAND", "COUNT"],
    ["COMMAND", "LIST"],
    ["COMMAND", "INFO", "GET"],
    ["COMMAND", "DOCS"],
    ["COMMAND", "GETKEYS", "GET", "k"],
  ]) {
    const verdict = classifyRedisCommand(args);
    assert.equal(verdict.readOnly, true, JSON.stringify(args) + ": " + verdict.reason);
    assert.equal(verdict.rejected, false, JSON.stringify(args));
  }
});

test("Redis write, admin and unknown commands require confirmation", () => {
  for (const args of [
    ["SET", "k", "v"],
    ["DEL", "k"],
    ["HSET", "h", "f", "v"],
    ["EXPIRE", "k", "60"],
    ["INCR", "counter"],
    ["EVAL", "return 1", "0"],
    ["FLUSHDB"],
    ["CONFIG", "GET", "requirepass"],
    ["CONFIG", "SET", "requirepass", "x"],
    ["MEMORY", "USAGE", "k"],
    ["ACL", "LIST"],
    ["CLIENT", "LIST"],
    ["AUTH", "pw"],
    ["SELECT", "1"],
    ["COMMAND", "UNKNOWN"],
    ["UNKNOWNCMD"],
    [],
    ["   "],
  ]) {
    const verdict = classifyRedisCommand(args);
    assert.equal(verdict.readOnly, false, JSON.stringify(args));
    assert.equal(verdict.rejected, false, JSON.stringify(args));
    assert.ok(verdict.reason, JSON.stringify(args));
  }
});

test("Redis streaming, blocking and transaction commands are rejected", () => {
  for (const args of [
    ["SUBSCRIBE", "chan"],
    ["PSUBSCRIBE", "pat*"],
    ["SSUBSCRIBE", "chan"],
    ["UNSUBSCRIBE"],
    ["PUNSUBSCRIBE"],
    ["SUNSUBSCRIBE"],
    ["MONITOR"],
    ["SYNC"],
    ["PSYNC"],
    ["BLPOP", "list", "1"],
    ["BRPOP", "list", "1"],
    ["BZPOPMIN", "zset", "1"],
    ["BZPOPMAX", "zset", "1"],
    ["BLMOVE", "a", "b", "LEFT", "RIGHT", "1"],
    ["BRPOPLPUSH", "a", "b", "1"],
    ["BLMPOP", "1", "2", "list", "LEFT"],
    ["BZMPOP", "1", "2", "zset", "MIN"],
    ["MULTI"],
    ["EXEC"],
    ["DISCARD"],
    ["WATCH", "k"],
    ["UNWATCH"],
    ["XREAD", "BLOCK", "1000", "STREAMS", "s", "$"],
    ["xread", "block", "1", "streams", "s", "0"],
  ]) {
    const verdict = classifyRedisCommand(args);
    assert.equal(verdict.rejected, true, JSON.stringify(args));
    assert.equal(verdict.readOnly, false, JSON.stringify(args));
    assert.ok(verdict.reason, JSON.stringify(args));
  }
  const xread = classifyRedisCommand(["XREAD", "STREAMS", "s", "0"]);
  assert.equal(xread.rejected, false);
  assert.equal(xread.readOnly, false);
});
