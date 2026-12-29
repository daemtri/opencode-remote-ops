import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, readdir, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDbDriver } from "../src/lib/db-driver.js";
import { mysqlStringLiteral } from "../src/lib/sql-dump.js";

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-db-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function extractQuotedName(sql, column) {
  const re = new RegExp(`${column} = '([^']*)'`);
  const match = re.exec(sql);
  return match ? match[1] : "";
}

function makeFakeMysql(config = {}) {
  const tables = config.tables || {};
  const views = config.views || {};
  const routines = config.routines || [];
  const triggers = config.triggers || {};
  const events = config.events || {};
  const viewDeps = config.viewDeps || [];
  const state = {
    calls: [],
    closeCount: 0,
    closeArgs: [],
    factoryCount: 0,
  };
  const pageCounts = new Map();

  function handle(sql) {
    state.calls.push(sql);
    if (typeof config.fail === "function") {
      const err = config.fail(sql);
      if (err) throw err;
    }
    if (
      sql === "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ" ||
      sql === "START TRANSACTION READ ONLY" ||
      sql === "COMMIT"
    ) {
      return { columns: [], rows: [] };
    }
    if (
      sql.startsWith(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'"
      )
    ) {
      return { columns: ["TABLE_NAME"], rows: Object.keys(tables).sort().map((name) => [name]) };
    }
    if (
      sql.startsWith(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = "
      )
    ) {
      const name = extractQuotedName(sql, "TABLE_NAME");
      const exists =
        Object.prototype.hasOwnProperty.call(tables, name) ||
        Object.prototype.hasOwnProperty.call(views, name);
      return { columns: ["TABLE_NAME"], rows: exists ? [[name]] : [] };
    }
    if (sql.includes("FROM information_schema.COLUMNS")) {
      const name = extractQuotedName(sql, "TABLE_NAME");
      const def = tables[name] || { columns: [] };
      return {
        columns: ["COLUMN_NAME", "DATA_TYPE", "EXTRA"],
        rows: (def.columns || []).map((col) => [col.name, col.type, col.extra || ""]),
      };
    }
    if (sql.includes("FROM information_schema.STATISTICS")) {
      const name = extractQuotedName(sql, "TABLE_NAME");
      const def = tables[name] || {};
      return { columns: ["COLUMN_NAME"], rows: (def.pk || []).map((col) => [col]) };
    }
    let match = /^SHOW CREATE TABLE `((?:[^`]|``)+)`$/.exec(sql);
    if (match) {
      const name = match[1].replace(/``/g, "`");
      const def = tables[name];
      if (!def) throw new Error(`unknown table: ${name}`);
      return { columns: ["Table", "Create Table"], rows: [[name, def.create]] };
    }
    if (sql.startsWith("SELECT TABLE_NAME FROM information_schema.VIEWS")) {
      return { columns: ["TABLE_NAME"], rows: Object.keys(views).sort().map((name) => [name]) };
    }
    if (sql.includes("FROM information_schema.VIEW_TABLE_USAGE")) {
      return { columns: ["VIEW_NAME", "TABLE_NAME"], rows: viewDeps };
    }
    match = /^SHOW CREATE VIEW `((?:[^`]|``)+)`$/.exec(sql);
    if (match) {
      const name = match[1].replace(/``/g, "`");
      const create = views[name];
      if (create === undefined) throw new Error(`unknown view: ${name}`);
      return {
        columns: ["View", "Create View", "character_set_client", "collation_connection"],
        rows: [[name, create, "utf8mb4", "utf8mb4_general_ci"]],
      };
    }
    if (sql.startsWith("SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.ROUTINES")) {
      return {
        columns: ["ROUTINE_TYPE", "ROUTINE_NAME"],
        rows: routines.map((routine) => [routine.type, routine.name]),
      };
    }
    match = /^SHOW CREATE (PROCEDURE|FUNCTION) `((?:[^`]|``)+)`$/.exec(sql);
    if (match) {
      const routineType = match[1];
      const name = match[2].replace(/``/g, "`");
      const routine = routines.find((item) => item.type === routineType && item.name === name);
      if (!routine) throw new Error(`unknown routine: ${name}`);
      const createColumn = routineType === "FUNCTION" ? "Create Function" : "Create Procedure";
      return {
        columns: [
          routineType === "FUNCTION" ? "Function" : "Procedure",
          "sql_mode",
          createColumn,
          "character_set_client",
          "collation_connection",
          "Database Collation",
        ],
        rows: [[name, "", routine.create, "utf8mb4", "utf8mb4_general_ci", "utf8mb4_general_ci"]],
      };
    }
    if (sql.startsWith("SELECT TRIGGER_NAME FROM information_schema.TRIGGERS")) {
      return {
        columns: ["TRIGGER_NAME"],
        rows: Object.keys(triggers).sort().map((name) => [name]),
      };
    }
    match = /^SHOW CREATE TRIGGER `((?:[^`]|``)+)`$/.exec(sql);
    if (match) {
      const name = match[1].replace(/``/g, "`");
      const create = triggers[name];
      if (create === undefined) throw new Error(`unknown trigger: ${name}`);
      return {
        columns: [
          "Trigger",
          "sql_mode",
          "SQL Original Statement",
          "character_set_client",
          "collation_connection",
          "Database Collation",
          "Created",
        ],
        rows: [[name, "", create, "utf8mb4", "utf8mb4_general_ci", "utf8mb4_general_ci", "2026-01-01 00:00:00"]],
      };
    }
    if (sql.startsWith("SELECT EVENT_NAME FROM information_schema.EVENTS")) {
      return { columns: ["EVENT_NAME"], rows: Object.keys(events).sort().map((name) => [name]) };
    }
    match = /^SHOW CREATE EVENT `((?:[^`]|``)+)`$/.exec(sql);
    if (match) {
      const name = match[1].replace(/``/g, "`");
      const create = events[name];
      if (create === undefined) throw new Error(`unknown event: ${name}`);
      return {
        columns: [
          "Event",
          "sql_mode",
          "time_zone",
          "Create Event",
          "character_set_client",
          "collation_connection",
          "Database Collation",
        ],
        rows: [[name, "", "SYSTEM", create, "utf8mb4", "utf8mb4_general_ci", "utf8mb4_general_ci"]],
      };
    }
    if (sql.startsWith("SELECT ")) {
      const tableMatch = /FROM `((?:[^`]|``)+)`/.exec(sql);
      const table = tableMatch ? tableMatch[1].replace(/``/g, "`") : "";
      if (table && Object.prototype.hasOwnProperty.call(tables, table)) {
        const pageIndex = pageCounts.get(table) || 0;
        pageCounts.set(table, pageIndex + 1);
        if (typeof config.select === "function") {
          const custom = config.select(table, pageIndex, sql);
          if (custom !== undefined) {
            if (custom && typeof custom.then === "function") {
              return custom.then((value) =>
                Array.isArray(value) ? { columns: [], rows: value } : value
              );
            }
            return { columns: [], rows: Array.isArray(custom) ? custom : [] };
          }
        }
        const pages = tables[table].pages || [];
        return { columns: [], rows: pages[pageIndex] || [] };
      }
    }
    throw new Error(`unexpected SQL in fake: ${sql}`);
  }

  const client = {
    close(...args) {
      state.closeCount += 1;
      state.closeArgs.push(args);
    },
    unsafe(sql) {
      return handle(sql);
    },
  };
  const sqlFactory = (url, connection, timeoutSec) => {
    state.factoryCount += 1;
    state.url = url;
    state.timeoutSec = timeoutSec;
    return client;
  };
  return { sqlFactory, state, client };
}

const USERS_CREATE =
  "CREATE TABLE `users` (\n" +
  "  `id` int NOT NULL,\n" +
  "  `name` varchar(255) DEFAULT NULL,\n" +
  "  PRIMARY KEY (`id`)\n" +
  ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4";

function fullConfig(overrides = {}) {
  return {
    tables: {
      users: {
        columns: [
          { name: "id", type: "int", extra: "" },
          { name: "name", type: "varchar", extra: "" },
        ],
        pk: ["id"],
        create: USERS_CREATE,
        pages: [[["1", "a'b\\c"], ["2", "bob"]]],
      },
    },
    views: {
      v_users:
        "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v_users` AS select `id`,`name` from `users`",
    },
    viewDeps: [["v_users", "users"]],
    routines: [
      {
        type: "PROCEDURE",
        name: "p_clean",
        create:
          "CREATE DEFINER=`root`@`localhost` PROCEDURE `p_clean`()\nBEGIN\n  DELETE FROM `users` WHERE `name` = 'x';\nEND",
      },
    ],
    triggers: {
      trg_u:
        "CREATE DEFINER=`root`@`localhost` TRIGGER `trg_u` BEFORE INSERT ON `users` FOR EACH ROW SET NEW.name = TRIM(NEW.name)",
    },
    events: {
      ev_clean:
        "CREATE DEFINER=`root`@`localhost` EVENT `ev_clean` ON SCHEDULE EVERY 1 DAY DO DELETE FROM `users` WHERE id < 0",
    },
    ...overrides,
  };
}

function exportInput(overrides = {}) {
  return {
    requestId: "e1",
    kind: "mysql",
    host: "h",
    port: 3306,
    username: "u",
    password: "pw-secret",
    database: "app",
    localPath: "",
    tables: [],
    includeSchema: true,
    includeData: true,
    timeoutSec: 30,
    ...overrides,
  };
}

test("exports MySQL schema, data, views, routines, triggers and events atomically", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "nested", "export.sql");
  const fake = makeFakeMysql(fullConfig());
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const res = await driver.runExport(exportInput({ requestId: "e1", localPath }));

  assert.equal(res.ok, true);
  assert.equal(res.localPath, localPath);
  assert.equal(res.tables, 1);
  assert.equal(res.rows, 2);
  assert.equal(res.statements, 21);
  const text = await readFile(localPath, "utf8");
  assert.equal(res.bytes, Buffer.byteLength(text));
  assert.match(text, /^-- Remote Ops SQL export\n-- exportedAt: .+\n-- kind: mysql\n/);
  assert.match(text, /SET NAMES utf8mb4;\n/);
  assert.match(text, /DROP TABLE IF EXISTS `users`;\nCREATE TABLE `users`/);
  assert.match(text, /INSERT INTO `users` \(`id`, `name`\) VALUES \(1, 'a\\'b\\\\c'\),\(2, 'bob'\);/);
  assert.match(text, /DROP VIEW IF EXISTS `v_users`;/);
  assert.match(text, /CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v_users`/);
  assert.ok(!text.includes("DEFINER="));
  assert.match(text, /DELIMITER ;;\nCREATE PROCEDURE `p_clean`/);
  assert.match(
    text,
    /SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS;\nSET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;\nSET SQL_MODE=@OLD_SQL_MODE;\n$/
  );
  assert.ok(!text.includes("pw-secret"));

  const calls = fake.state.calls;
  assert.ok(calls.includes("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ"));
  assert.ok(calls.includes("START TRANSACTION READ ONLY"));
  assert.ok(calls.includes("COMMIT"));
  assert.ok(calls.includes("SHOW CREATE TABLE `users`"));
  assert.ok(calls.includes("SHOW CREATE VIEW `v_users`"));
  assert.ok(calls.includes("SHOW CREATE PROCEDURE `p_clean`"));
  assert.ok(calls.includes("SHOW CREATE TRIGGER `trg_u`"));
  assert.ok(calls.includes("SHOW CREATE EVENT `ev_clean`"));
  assert.deepEqual(
    (await readdir(dirname(localPath))).filter((name) => name.includes(".tmp-")),
    []
  );
  assert.ok(!JSON.stringify(res).includes("pw-secret"));
  assert.equal(fake.state.closeCount, 1);
});

test("MySQL export honors tables subset and schema/data combination flags", async (t) => {
  const dir = await makeTempDir(t);

  // Subset: only the selected base table, no views/routines/triggers/events.
  {
    const localPath = join(dir, "subset.sql");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({
        requestId: "subset",
        password: "pw",
        localPath,
        tables: ["users"],
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 2);
    assert.equal(res.statements, 13);
    const text = await readFile(localPath, "utf8");
    assert.match(text, /DROP TABLE IF EXISTS `users`;/);
    assert.match(text, /INSERT INTO `users`/);
    assert.ok(!text.includes("v_users"));
    assert.ok(!text.includes("p_clean"));
    assert.ok(!text.includes("trg_u"));
    assert.ok(!text.includes("ev_clean"));
    assert.ok(
      !fake.state.calls.some(
        (sql) =>
          sql.includes("information_schema.VIEWS") ||
          sql.includes("information_schema.ROUTINES") ||
          sql.includes("information_schema.TRIGGERS") ||
          sql.includes("information_schema.EVENTS")
      )
    );
  }

  // includeData=false: structure only (whole database), still header/footer/objects.
  {
    const localPath = join(dir, "schema-only.sql");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({
        requestId: "schema-only",
        password: "pw",
        localPath,
        includeData: false,
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 0);
    assert.equal(res.statements, 20);
    const text = await readFile(localPath, "utf8");
    assert.ok(!text.includes("INSERT INTO"));
    assert.match(text, /^-- Remote Ops SQL export\n/);
    assert.match(text, /DROP TABLE IF EXISTS `users`;\nCREATE TABLE `users`/);
    assert.match(text, /SET SQL_MODE=@OLD_SQL_MODE;\n$/);
    assert.ok(text.includes("DROP VIEW IF EXISTS `v_users`;"));
    assert.ok(!fake.state.calls.some((sql) => sql.includes("information_schema.COLUMNS")));
  }

  // includeSchema=false: data only (whole database), still header/footer.
  {
    const localPath = join(dir, "data-only.sql");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({
        requestId: "data-only",
        password: "pw",
        localPath,
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 2);
    assert.equal(res.statements, 11);
    const text = await readFile(localPath, "utf8");
    assert.ok(text.includes("-- Remote Ops SQL export"));
    assert.ok(!text.includes("DROP TABLE"));
    assert.ok(!text.includes("CREATE TABLE"));
    assert.ok(!text.includes("DROP VIEW"));
    assert.ok(!text.includes("DELIMITER"));
    assert.match(
      text,
      /INSERT INTO `users` \(`id`, `name`\) VALUES \(1, 'a\\'b\\\\c'\),\(2, 'bob'\);/
    );
    assert.match(text, /SET FOREIGN_KEY_CHECKS=0;\n/);
    assert.ok(!fake.state.calls.some((sql) => sql.startsWith("SHOW CREATE")));
  }
});

test("MySQL export encodes binary, JSON and generated columns", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "types.sql");
  const fake = makeFakeMysql({
    tables: {
      t: {
        columns: [
          { name: "id", type: "int", extra: "" },
          { name: "b", type: "blob", extra: "" },
          { name: "j", type: "json", extra: "" },
          { name: "g", type: "int", extra: "VIRTUAL GENERATED" },
          { name: "s", type: "int", extra: "STORED GENERATED" },
          { name: "created_at", type: "timestamp", extra: "DEFAULT_GENERATED" },
        ],
        pk: ["id"],
        create:
          "CREATE TABLE `t` (\n  `id` int NOT NULL,\n  `b` blob,\n  `j` json,\n  `g` int GENERATED ALWAYS AS (`id` + 1) VIRTUAL,\n  `s` int GENERATED ALWAYS AS (`id` * 2) STORED,\n  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB",
        pages: [[["1", "00ff", { a: "x'y" }, "2026-01-29 12:34:56"]]],
      },
    },
  });
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const res = await driver.runExport(
    exportInput({
      requestId: "types",
      password: "pw",
      localPath,
      tables: ["t"],
      includeSchema: false,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.rows, 1);
  assert.equal(res.statements, 11); // 7 header + 1 insert + 3 footer
  const text = await readFile(localPath, "utf8");
  const selectCall = fake.state.calls.find((sql) => sql.startsWith("SELECT CAST(`id` AS CHAR)"));
  assert.ok(selectCall);
  assert.match(
    selectCall,
    /^SELECT CAST\(`id` AS CHAR\), HEX\(`b`\), `j`, CAST\(`created_at` AS CHAR\) FROM `t`/
  );
  assert.match(selectCall, /ORDER BY `id` LIMIT 500$/);
  assert.ok(
    text.includes(
      "INSERT INTO `t` (`id`, `b`, `j`, `created_at`) VALUES (1, X'00ff', "
    )
  );
  assert.ok(!text.includes("`g`"));
  assert.ok(!text.includes("`s`"));
  assert.ok(text.includes("'2026-01-29 12:34:56'"));
  assert.match(text, /VALUES \(1, X'00ff', '\{\\"a\\":\\"x\\'y\\"\}', '2026-01-29 12:34:56'\);/);
});

test("MySQL export preserves large JSON object cells without truncation", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "large-json.sql");
  const bigValue = {
    items: Array.from({ length: 120 }, (_, i) => `row-${i}-${"x".repeat(12)}`),
  };
  const jsonText = JSON.stringify(bigValue);
  assert.ok(jsonText.length > 2000, `expected JSON > 2000 chars, got ${jsonText.length}`);

  const fake = makeFakeMysql({
    tables: {
      docs: {
        columns: [
          { name: "id", type: "int", extra: "" },
          { name: "j", type: "json", extra: "" },
        ],
        pk: ["id"],
        create: "CREATE TABLE `docs` (`id` int NOT NULL, `j` json, PRIMARY KEY (`id`)) ENGINE=InnoDB",
        pages: [[["1", bigValue]]],
      },
    },
  });
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const res = await driver.runExport(
    exportInput({
      requestId: "large-json",
      password: "pw",
      localPath,
      tables: ["docs"],
      includeSchema: false,
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.rows, 1);
  const text = await readFile(localPath, "utf8");
  assert.ok(!text.includes("…"), "export must not contain truncation ellipsis");
  assert.ok(
    text.includes(`INSERT INTO \`docs\` (\`id\`, \`j\`) VALUES (1, ${mysqlStringLiteral(jsonText)});`),
    "full JSON cell must be present in the generated INSERT"
  );
  assert.ok(text.includes("row-119-xxxxxxxxxxxx"));
});

test("MySQL export paginates with keyset when primary key exists and offset otherwise", async (t) => {
  const dir = await makeTempDir(t);
  const firstPage = Array.from({ length: 500 }, (_, i) => [String(i + 1), `n${i + 1}`]);

  // Keyset pagination for a table with a primary key.
  {
    const localPath = join(dir, "keyset.sql");
    const fake = makeFakeMysql({
      tables: {
        big: {
          columns: [
            { name: "id", type: "int", extra: "" },
            { name: "name", type: "varchar", extra: "" },
          ],
          pk: ["id"],
          create:
            "CREATE TABLE `big` (`id` int NOT NULL, `name` varchar(255), PRIMARY KEY (`id`)) ENGINE=InnoDB",
          pages: [firstPage, [["501", "last"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({
        requestId: "keyset",
        password: "pw",
        localPath,
        tables: ["big"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.rows, 501);
    assert.equal(res.statements, 14); // 7 header + 4 inserts + 3 footer
    const selects = fake.state.calls.filter((sql) => sql.startsWith("SELECT CAST(`id` AS CHAR)"));
    assert.equal(selects.length, 2);
    assert.match(selects[0], /FROM `big` ORDER BY `id` LIMIT 500$/);
    assert.match(selects[1], /FROM `big` WHERE \(`id`\) > \(500\) ORDER BY `id` LIMIT 500$/);
    const text = await readFile(localPath, "utf8");
    assert.equal((text.match(/^INSERT INTO `big`/gm) || []).length, 4);
  }

  // Offset pagination for a table without a primary key.
  {
    const localPath = join(dir, "offset.sql");
    const fake = makeFakeMysql({
      tables: {
        nopk: {
          columns: [
            { name: "a", type: "int", extra: "" },
            { name: "b", type: "varchar", extra: "" },
          ],
          pk: [],
          create: "CREATE TABLE `nopk` (`a` int, `b` varchar(255)) ENGINE=InnoDB",
          pages: [firstPage, [["501", "last"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({
        requestId: "offset",
        password: "pw",
        localPath,
        tables: ["nopk"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true);
    assert.equal(res.rows, 501);
    assert.equal(res.statements, 14);
    const selects = fake.state.calls.filter((sql) => sql.startsWith("SELECT CAST(`a` AS CHAR)"));
    assert.equal(selects.length, 2);
    assert.match(selects[0], /LIMIT 500 OFFSET 0$/);
    assert.match(selects[1], /LIMIT 500 OFFSET 500$/);
  }
});

test("MySQL export rejects existing target, bad tables, spatial columns and cleans up on errors", async (t) => {
  const dir = await makeTempDir(t);

  // Existing target is never touched and the DB is not contacted.
  {
    const localPath = join(dir, "existing.sql");
    await writeFile(localPath, "keep-me", "utf8");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({ requestId: "exists", localPath })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /目标文件已存在/);
    assert.equal(await readFile(localPath, "utf8"), "keep-me");
    assert.equal(fake.state.factoryCount, 0);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
  }

  // Missing table.
  {
    const localPath = join(dir, "ghost.sql");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({ requestId: "ghost", password: "pw", localPath, tables: ["ghost"] })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /表不存在：ghost/);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
    assert.equal(fake.state.closeCount, 1);
  }

  // View requested as a table.
  {
    const localPath = join(dir, "view.sql");
    const fake = makeFakeMysql(fullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({ requestId: "view", password: "pw", localPath, tables: ["v_users"] })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /不是基础表：v_users/);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
  }

  // Spatial column fails data export but allows schema-only export.
  {
    const geoConfig = fullConfig({
      tables: {
        users: {
          columns: [
            { name: "id", type: "int", extra: "" },
            { name: "g", type: "geometry", extra: "" },
          ],
          pk: ["id"],
          create:
            "CREATE TABLE `users` (`id` int NOT NULL, `g` geometry NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB",
          pages: [],
        },
      },
    });
    const localPath = join(dir, "geo.sql");
    const fake = makeFakeMysql(geoConfig);
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({ requestId: "geo", password: "pw", localPath, tables: ["users"] })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /不支持导出的列类型：users\.g \(geometry\)/);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );

    const okPath = join(dir, "geo-schema.sql");
    const fake2 = makeFakeMysql(geoConfig);
    const driver2 = createDbDriver({ sqlFactory: fake2.sqlFactory });
    const okRes = await driver2.runExport(
      exportInput({
        requestId: "geo-ok",
        password: "pw",
        localPath: okPath,
        tables: ["users"],
        includeData: false,
      })
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.rows, 0);
    assert.equal(okRes.statements, 12); // 7 header + drop + create + 3 footer
    const text = await readFile(okPath, "utf8");
    assert.ok(!text.includes("INSERT INTO"));
    assert.match(text, /DROP TABLE IF EXISTS `users`;\nCREATE TABLE `users`/);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
  }

  // Client/database error is redacted and temp files are cleaned up.
  {
    const localPath = join(dir, "boom.sql");
    const fake = makeFakeMysql(
      fullConfig({
        fail: (sql) => (sql.startsWith("SHOW CREATE TABLE") ? new Error("boom pw-secret") : null),
      })
    );
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      exportInput({ requestId: "boom", localPath, tables: ["users"] })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /\[REDACTED\]/);
    assert.ok(!res.error.includes("pw-secret"));
    assert.ok(!JSON.stringify(res).includes("pw-secret"));
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
    assert.ok(fake.state.closeCount >= 1);
  }
});

test("MySQL export supports cancellation, timeout and rejects duplicate requestId", async (t) => {
  const dir = await makeTempDir(t);

  // Cancellation of a pending page query.
  {
    const localPath = join(dir, "cancel.sql");
    const started = deferred();
    const fake = makeFakeMysql(
      fullConfig({
        select: (table) => {
          if (table === "users") {
            started.resolve();
            return new Promise(() => {});
          }
          return undefined;
        },
      })
    );
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const promise = driver.runExport(
      exportInput({
        requestId: "e2",
        password: "pw",
        localPath,
        tables: ["users"],
      })
    );
    await started.promise;
    assert.equal(driver.cancelQuery("e2"), true);
    const res = await promise;
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.statements, 9); // 7 header + drop + create before pending page
    assert.ok(fake.state.closeCount >= 1);
    assert.ok(fake.state.closeArgs.some((args) => args[0] && args[0].timeout === 0));
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
    assert.equal(driver.cancelQuery("e2"), false);
  }

  // Timeout via options.timeoutMs.
  {
    const localPath = join(dir, "timeout.sql");
    const fake = makeFakeMysql(
      fullConfig({
        select: () => new Promise(() => {}),
      })
    );
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory, timeoutMs: 10 });
    const res = await driver.runExport(
      exportInput({
        requestId: "e-timeout",
        password: "pw",
        localPath,
        tables: ["users"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.cancelled, false);
    assert.ok(fake.state.closeCount >= 1);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
  }

  // Duplicate requestId is rejected while running; cancelAll covers exports.
  {
    const localPath = join(dir, "dup.sql");
    const started = deferred();
    const fake = makeFakeMysql(
      fullConfig({
        select: (table) => {
          if (table === "users") {
            started.resolve();
            return new Promise(() => {});
          }
          return undefined;
        },
      })
    );
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const input = exportInput({
      requestId: "dup",
      password: "pw",
      localPath,
      tables: ["users"],
      includeSchema: false,
    });
    const first = driver.runExport(input);
    await started.promise;
    const second = await driver.runExport(input);
    assert.equal(second.ok, false);
    assert.equal(second.error, "requestId 正在执行中");
    assert.equal(driver.cancelAll(), 1);
    const firstRes = await first;
    assert.equal(firstRes.ok, false);
    assert.equal(firstRes.cancelled, true);
    assert.equal(driver.cancelAll(), 0);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
  }
});

function pgExportInput(overrides = {}) {
  return {
    requestId: "p1",
    kind: "postgres",
    host: "h",
    port: 5432,
    username: "u",
    password: "pw-secret",
    database: "app",
    localPath: "",
    tables: [],
    includeSchema: true,
    includeData: true,
    timeoutSec: 30,
    ...overrides,
  };
}

function pgFullConfig(overrides = {}) {
  return {
    schema: "public",
    enums: [{ name: "mood", labels: ["happy", "sad"] }],
    tables: {
      events: {
        columns: [
          { name: "id", type: "integer", notNull: true, identity: "a" },
          { name: "note", type: "text" },
        ],
        pk: ["id"],
        pages: [[["'1'", "'hello'"]]],
      },
      users: {
        comment: "Users table",
        columns: [
          {
            name: "id",
            type: "integer",
            notNull: true,
            defaultExpr: "nextval('users_id_seq'::regclass)",
          },
          { name: "name", type: "text", comment: "User's name" },
          { name: "mood", type: "mood", typeSchema: "public", typeName: "mood", typeKind: "e" },
          { name: "meta", type: "jsonb" },
          {
            name: "tags",
            type: "text[]",
            typeSchema: "pg_catalog",
            typeName: "_text",
            typeKind: "b",
          },
        ],
        pk: ["id"],
        pages: [
          [
            ["'1'", "'alice'", "'happy'", "'{\"a\": 1}'", "'{x,y}'"],
            ["'2'", "'b''ob\\c'", null, null, null],
          ],
        ],
      },
    },
    sequences: [
      {
        name: "events_id_seq",
        dataType: "integer",
        incrementBy: 1,
        minValue: 1,
        maxValue: 2147483647,
        startWith: 1,
        cacheSize: 1,
        cycle: false,
        dependType: "i",
        ownerTable: "events",
        ownerColumn: "id",
        lastValue: 7,
        isCalled: false,
      },
      {
        name: "users_id_seq",
        dataType: "integer",
        incrementBy: 1,
        minValue: 1,
        maxValue: 2147483647,
        startWith: 1,
        cacheSize: 1,
        cycle: false,
        dependType: "a",
        ownerTable: "users",
        ownerColumn: "id",
        lastValue: 42,
        isCalled: true,
      },
    ],
    functions: [
      {
        oid: 10,
        prokind: "f",
        name: "f_before",
        identityArgs: "",
        definition:
          'CREATE OR REPLACE FUNCTION "f_before"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$',
        tableDependent: false,
      },
      {
        oid: 20,
        prokind: "f",
        name: "f_after",
        identityArgs: "integer",
        definition:
          'CREATE OR REPLACE FUNCTION "f_after"(integer) RETURNS integer LANGUAGE sql AS $$ SELECT $1 $$',
        tableDependent: true,
      },
      {
        oid: 30,
        prokind: "p",
        name: "p_touch",
        identityArgs: "",
        definition:
          'CREATE OR REPLACE PROCEDURE "p_touch"() LANGUAGE sql AS $$ SELECT 1 $$',
        tableDependent: true,
      },
      {
        oid: 40,
        prokind: "f",
        name: "f_after_view",
        identityArgs: "",
        definition:
          'CREATE OR REPLACE FUNCTION "f_after_view"() RETURNS SETOF v_users LANGUAGE sql AS $$ SELECT * FROM v_users $$',
        tableDependent: false,
        viewDependent: true,
      },
    ],
    views: [
      { name: "mv_users", relkind: "m", definition: " SELECT count(*) AS total FROM users" },
      { name: "v_users", relkind: "v", definition: " SELECT id, name FROM users" },
    ],
    viewDeps: [["mv_users", "v_users"]],
    triggers: [
      {
        name: "trg_users",
        table: "users",
        definition:
          "CREATE TRIGGER trg_users BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION f_before()",
      },
    ],
    constraints: [
      { table: "events", name: "events_pkey", contype: "p", definition: 'PRIMARY KEY ("id")' },
      {
        table: "users",
        name: "users_group_fkey",
        contype: "f",
        definition: 'FOREIGN KEY ("mood") REFERENCES "groups"("name")',
      },
      { table: "users", name: "users_pkey", contype: "p", definition: 'PRIMARY KEY ("id")' },
    ],
    indexes: [
      {
        table: "users",
        name: "users_name_idx",
        definition: 'CREATE INDEX users_name_idx ON "public".users USING btree (name)',
      },
    ],
    ...overrides,
  };
}

function pgExtractLiteral(sql, field) {
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*=\\s*'((?:[^']|'')*)'`).exec(sql);
  return match ? match[1].replace(/''/g, "'") : "";
}

function makeFakePostgres(config = {}) {
  const tables = config.tables || {};
  const views = config.views || [];
  const enums = config.enums || [];
  const sequences = config.sequences || [];
  const functions = config.functions || [];
  const triggers = config.triggers || [];
  const constraints = config.constraints || [];
  const indexes = config.indexes || [];
  const viewDeps = config.viewDeps || [];
  const schema = config.schema || "public";
  const state = {
    calls: [],
    closeCount: 0,
    closeArgs: [],
    factoryCount: 0,
  };
  const pageCounts = new Map();

  function findView(name) {
    return views.find((view) => view.name === name);
  }

  function columnRows(table) {
    const def = tables[table];
    if (!def) return [];
    return (def.columns || []).map((col, index) => ({
      attnum: index + 1,
      name: col.name,
      data_type: col.type ?? col.dataType ?? "text",
      type_schema: col.typeSchema ?? "pg_catalog",
      type_name: col.typeName ?? col.type ?? col.dataType ?? "text",
      type_kind: col.typeKind ?? "b",
      elem_type_schema: col.elemTypeSchema ?? null,
      elem_type_name: col.elemTypeName ?? null,
      elem_type_kind: col.elemTypeKind ?? null,
      not_null: col.notNull ?? false,
      identity: col.identity ?? "",
      generated: col.generated ?? "",
      default_expr: col.defaultExpr ?? null,
      collation_name: col.collationName ?? null,
      comment: col.comment ?? null,
    }));
  }

  function handle(sql) {
    state.calls.push(sql);
    if (typeof config.fail === "function") {
      const err = config.fail(sql);
      if (err) throw err;
    }
    if (
      sql === "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY" ||
      sql === "COMMIT"
    ) {
      return { columns: [], rows: [] };
    }
    if (sql === "SELECT current_schema()") {
      return { columns: ["current_schema"], rows: [[schema]] };
    }
    if (sql.includes("FROM pg_attribute a")) {
      const table = pgExtractLiteral(sql, "c.relname");
      return { rows: columnRows(table) };
    }
    if (sql.includes("pg_enum e")) {
      const rows = [];
      for (const item of [...enums].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        for (const label of item.labels || []) rows.push({ name: item.name, label });
        if (!(item.labels || []).length) rows.push({ name: item.name, label: null });
      }
      return { rows };
    }
    if (sql.includes("pg_sequence s")) {
      const rows = [...sequences]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((seq) => ({
          name: seq.name,
          data_type: seq.dataType ?? "bigint",
          increment_by: seq.incrementBy ?? 1,
          min_value: seq.minValue ?? 1,
          max_value: seq.maxValue ?? "9223372036854775807",
          start_with: seq.startWith ?? 1,
          cache_size: seq.cacheSize ?? 1,
          cycle: seq.cycle ?? false,
          depend_type: seq.dependType ?? null,
          owner_table: seq.ownerTable ?? null,
          owner_column: seq.ownerColumn ?? null,
        }));
      return { rows };
    }
    let match = /^SELECT last_value, is_called FROM "((?:[^"]|"")*)"$/.exec(sql);
    if (match) {
      const name = match[1].replace(/""/g, '"');
      const seq = sequences.find((item) => item.name === name);
      if (!seq) throw new Error(`unknown sequence: ${name}`);
      return {
        columns: ["last_value", "is_called"],
        rows: [[seq.lastValue ?? "1", seq.isCalled ?? false]],
      };
    }
    if (sql.includes("FROM pg_proc p")) {
      const rows = [...functions]
        .sort((a, b) => Number(a.oid) - Number(b.oid))
        .map((fn) => ({
          oid: fn.oid,
          prokind: fn.prokind ?? "f",
          name: fn.name,
          identity_args: fn.identityArgs ?? "",
          definition: fn.definition ?? "",
          table_dependent: fn.tableDependent ?? false,
          view_dependent: fn.viewDependent ?? false,
        }));
      return { rows };
    }
    if (sql.includes("FROM pg_rewrite r")) {
      return {
        rows: viewDeps.map(([viewName, dependsOn]) => ({
          view_name: viewName,
          depends_on: dependsOn,
        })),
      };
    }
    if (sql.includes("pg_get_viewdef")) {
      const rows = [...views]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((view) => ({
          oid: view.oid ?? view.name,
          name: view.name,
          relkind: view.relkind ?? "v",
          definition: view.definition ?? "",
        }));
      return { rows };
    }
    if (sql.includes("FROM pg_trigger t")) {
      const rows = [...triggers]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((trigger) => ({
          name: trigger.name,
          table_name: trigger.table,
          definition: trigger.definition ?? "",
        }));
      return { rows };
    }
    if (sql.includes("FROM pg_index i")) {
      const rows = [...indexes]
        .sort((a, b) =>
          a.table === b.table
            ? a.name < b.name
              ? -1
              : a.name > b.name
                ? 1
                : 0
            : a.table < b.table
              ? -1
              : 1
        )
        .map((index) => ({
          table_name: index.table,
          index_name: index.name,
          definition: index.definition ?? "",
        }));
      return { rows };
    }
    if (sql.includes("FROM pg_constraint con") && sql.includes("array_position(con.conkey")) {
      const table = pgExtractLiteral(sql, "c.relname");
      const def = tables[table];
      return { rows: (def?.pk || []).map((name) => ({ name })) };
    }
    if (sql.includes("FROM pg_constraint con")) {
      const rows = [...constraints]
        .sort((a, b) =>
          a.table === b.table
            ? a.name < b.name
              ? -1
              : a.name > b.name
                ? 1
                : 0
            : a.table < b.table
              ? -1
              : 1
        )
        .map((constraint) => ({
          table_name: constraint.table,
          name: constraint.name,
          contype: constraint.contype,
          definition: constraint.definition ?? "",
        }));
      return { rows };
    }
    if (sql.startsWith("SELECT c.relkind AS relkind")) {
      const name = pgExtractLiteral(sql, "c.relname");
      const def = tables[name];
      if (def) {
        return {
          rows: [
            {
              relkind: def.relkind ?? "r",
              relispartition: def.relispartition ?? false,
              comment: def.comment ?? null,
            },
          ],
        };
      }
      const view = findView(name);
      if (view) {
        return {
          rows: [{ relkind: view.relkind ?? "v", relispartition: false, comment: null }],
        };
      }
      return { rows: [] };
    }
    if (sql.startsWith("SELECT c.relname AS name") && sql.includes("c.relkind = 'r'")) {
      const rows = Object.keys(tables)
        .sort()
        .filter((name) => {
          const def = tables[name];
          const relkind = def.relkind ?? "r";
          return relkind === "r" && !def.relispartition && !def.extension;
        })
        .map((name) => ({ name, comment: tables[name].comment ?? null }));
      return { rows };
    }
    if (sql.startsWith("SELECT quote_literal(")) {
      match = /FROM "((?:[^"]|"")*)"/.exec(sql);
      const table = match ? match[1].replace(/""/g, '"') : "";
      const def = tables[table];
      if (!def) throw new Error(`unknown table in select: ${table}`);
      const pageIndex = pageCounts.get(table) || 0;
      pageCounts.set(table, pageIndex + 1);
      if (typeof config.select === "function") {
        const custom = config.select(table, pageIndex, sql);
        if (custom !== undefined) {
          if (custom && typeof custom.then === "function") {
            return custom.then((value) =>
              Array.isArray(value) ? { columns: [], rows: value } : value
            );
          }
          return { columns: [], rows: Array.isArray(custom) ? custom : [] };
        }
      }
      const pages = def.pages || [];
      return { columns: [], rows: pages[pageIndex] || [] };
    }
    throw new Error(`unexpected SQL in fake: ${sql}`);
  }

  const client = {
    close(...args) {
      state.closeCount += 1;
      state.closeArgs.push(args);
    },
    unsafe(sql) {
      return handle(sql);
    },
  };
  const sqlFactory = (url, connection, timeoutSec) => {
    state.factoryCount += 1;
    state.url = url;
    state.connection = connection;
    state.timeoutSec = timeoutSec;
    return client;
  };
  return { sqlFactory, state, client };
}

test("exports PostgreSQL schema, sequences, identity data and objects in order", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "pg-full.sql");
  const fake = makeFakePostgres(pgFullConfig());
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const base = {
    host: "h",
    port: 5432,
    username: "u",
    password: "pw-secret",
    database: "app",
  };
  const res = await driver.runExport({
    requestId: "p1",
    kind: "postgres",
    ...base,
    localPath,
    tables: [],
    includeSchema: true,
    includeData: true,
    timeoutSec: 30,
  });

  assert.equal(res.ok, true, res.error);
  assert.equal(res.localPath, localPath);
  assert.equal(res.tables, 2);
  assert.equal(res.rows, 3);
  assert.equal(res.statements, 39);
  const text = await readFile(localPath, "utf8");
  assert.equal(res.bytes, Buffer.byteLength(text));
  assert.match(text, /^-- Remote Ops SQL export\n-- exportedAt: .+\n-- kind: postgres\n/);
  assert.match(
    text,
    /SET statement_timeout = 0;\nSET lock_timeout = 0;\nSET standard_conforming_strings = on;\nSET check_function_bodies = false;\nBEGIN;\n/
  );
  assert.ok(text.indexOf("BEGIN;") < text.indexOf('DROP TABLE IF EXISTS "users" CASCADE;'));
  assert.ok(
    text.indexOf('DROP MATERIALIZED VIEW IF EXISTS "mv_users" CASCADE;') <
      text.indexOf('DROP VIEW IF EXISTS "v_users" CASCADE;')
  );
  assert.ok(text.includes('DROP FUNCTION IF EXISTS "f_before"() CASCADE;'));
  assert.ok(text.includes('DROP FUNCTION IF EXISTS "f_after"(integer) CASCADE;'));
  assert.ok(text.includes('DROP PROCEDURE IF EXISTS "p_touch"() CASCADE;'));
  assert.ok(
    text.indexOf('CREATE TYPE "mood" AS ENUM (\'happy\', \'sad\');') <
      text.indexOf('CREATE TABLE "users"')
  );
  assert.ok(
    text.indexOf(
      'CREATE SEQUENCE "users_id_seq" AS integer INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1;'
    ) < text.indexOf('CREATE TABLE "users"')
  );
  assert.match(
    text,
    /CREATE TABLE "users" \(\n  "id" integer DEFAULT nextval\('users_id_seq'::regclass\) NOT NULL,\n  "name" text/
  );
  assert.match(text, /CREATE TABLE "events" \(\n  "id" integer GENERATED ALWAYS AS IDENTITY/);
  assert.match(text, /COMMENT ON TABLE "users" IS 'Users table';/);
  assert.match(text, /COMMENT ON COLUMN "users"\."name" IS 'User''s name';/);
  assert.match(
    text,
    /INSERT INTO "users" \("id", "name", "mood", "meta", "tags"\) VALUES \(/
  );
  assert.ok(text.includes("('1', 'alice', 'happy', '{\"a\": 1}', '{x,y}')"));
  assert.ok(text.includes("('2', 'b''ob\\c', NULL, NULL, NULL)"));
  assert.match(
    text,
    /INSERT INTO "events" \("id", "note"\) OVERRIDING SYSTEM VALUE VALUES \('1', 'hello'\);/
  );
  const pkPos = text.indexOf(
    'ALTER TABLE "users" ADD CONSTRAINT "users_pkey" PRIMARY KEY ("id");'
  );
  const indexPos = text.indexOf("CREATE INDEX users_name_idx ON users USING btree (name);");
  const fkPos = text.indexOf(
    'ALTER TABLE "users" ADD CONSTRAINT "users_group_fkey" FOREIGN KEY ("mood") REFERENCES "groups"("name");'
  );
  assert.ok(pkPos > 0);
  assert.ok(indexPos > pkPos);
  assert.ok(fkPos > indexPos);
  assert.ok(text.includes('ALTER TABLE "events" ADD CONSTRAINT "events_pkey" PRIMARY KEY ("id");'));
  assert.match(text, /ALTER SEQUENCE "users_id_seq" OWNED BY "users"\."id";/);
  assert.match(text, /SELECT pg_catalog\.setval\('"users_id_seq"', 42, true\);/);
  assert.match(text, /SELECT pg_catalog\.setval\('"events_id_seq"', 7, false\);/);
  assert.ok(!text.includes('CREATE SEQUENCE "events_id_seq"'));
  assert.ok(!text.includes('DROP SEQUENCE IF EXISTS "events_id_seq"'));
  assert.ok(!text.includes('ALTER SEQUENCE "events_id_seq" OWNED BY'));
  assert.ok(
    text.indexOf('CREATE OR REPLACE FUNCTION "f_before"') < text.indexOf('CREATE TABLE "users"')
  );
  const afterPos = text.indexOf('CREATE OR REPLACE FUNCTION "f_after"');
  assert.ok(afterPos > text.indexOf('CREATE TABLE "users"'));
  assert.ok(afterPos < pkPos);
  assert.ok(text.indexOf('CREATE OR REPLACE PROCEDURE "p_touch"') > afterPos);
  const viewPos = text.indexOf('CREATE VIEW "v_users" AS SELECT id, name FROM users;');
  const matviewPos = text.indexOf(
    'CREATE MATERIALIZED VIEW "mv_users" AS SELECT count(*) AS total FROM users WITH NO DATA;'
  );
  assert.ok(viewPos > 0);
  assert.ok(matviewPos > viewPos);
  const viewFunctionPos = text.indexOf('CREATE OR REPLACE FUNCTION "f_after_view"');
  assert.ok(viewFunctionPos > matviewPos);
  assert.ok(viewFunctionPos < text.indexOf('DROP TRIGGER IF EXISTS "trg_users" ON "users";'));
  assert.ok(text.includes('DROP TRIGGER IF EXISTS "trg_users" ON "users";'));
  assert.ok(
    text.indexOf('DROP TRIGGER IF EXISTS "trg_users" ON "users";') > matviewPos
  );
  const functionsQuery = fake.state.calls.find((sql) => sql.includes("FROM pg_proc p"));
  assert.ok(functionsQuery);
  assert.match(functionsQuery, /refclassid = 'pg_class'::regclass/);
  assert.match(functionsQuery, /refclassid = 'pg_type'::regclass/);
  assert.match(functionsQuery, /t\.typrelid/);
  assert.ok(
    text.includes(
      "CREATE TRIGGER trg_users BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION f_before();"
    )
  );
  assert.match(text, /COMMIT;\n$/);
  assert.ok(!text.includes("DEFINER"));
  assert.ok(!text.includes("pw-secret"));
  assert.ok(!JSON.stringify(res).includes("pw-secret"));

  const calls = fake.state.calls;
  assert.ok(calls.includes("SELECT current_schema()"));
  assert.ok(calls.includes("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"));
  assert.ok(calls.includes("COMMIT"));
  assert.ok(fake.state.url.startsWith("postgres://"));
  assert.equal(fake.state.closeCount, 1);
  assert.deepEqual(
    (await readdir(dirname(localPath))).filter((name) => name.includes(".tmp-")),
    []
  );
});

test("PostgreSQL export handles subsets, schema-only, data-only, pagination and unsupported types", async (t) => {
  const dir = await makeTempDir(t);

  // Subset: only selected base table, its enum/sequence/constraints.
  {
    const localPath = join(dir, "pg-subset.sql");
    const config = pgFullConfig();
    config.enums.push({ name: "unused_mood", labels: ["x"] });
    config.indexes = [
      {
        table: "users",
        name: "users_name_idx",
        definition: "CREATE INDEX users_name_idx ON public.users USING btree (name)",
      },
    ];
    const fake = makeFakePostgres(config);
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-subset", localPath, tables: ["users"] })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 2);
    const text = await readFile(localPath, "utf8");
    assert.ok(text.includes('DROP TABLE IF EXISTS "users" CASCADE;'));
    assert.ok(text.includes('DROP SEQUENCE IF EXISTS "users_id_seq" CASCADE;'));
    assert.ok(!text.includes("DROP TYPE IF EXISTS"));
    assert.ok(!text.includes('"events"'));
    assert.ok(!text.includes('"part"'));
    assert.ok(text.includes('CREATE TYPE "mood" AS ENUM (\'happy\', \'sad\');'));
    assert.ok(!text.includes("unused_mood"));
    assert.ok(text.includes('CREATE SEQUENCE "users_id_seq"'));
    assert.ok(text.includes('CREATE TABLE "users"'));
    assert.ok(text.includes('INSERT INTO "users"'));
    assert.ok(text.includes('ADD CONSTRAINT "users_pkey"'));
    assert.ok(text.includes('ADD CONSTRAINT "users_group_fkey"'));
    assert.ok(text.includes("CREATE INDEX users_name_idx ON users USING btree (name);"));
    assert.ok(text.includes('ALTER SEQUENCE "users_id_seq" OWNED BY "users"."id";'));
    assert.ok(text.includes('SELECT pg_catalog.setval(\'"users_id_seq"\', 42, true);'));
    assert.ok(!text.includes("f_before"));
    assert.ok(!text.includes("f_after"));
    assert.ok(!text.includes("p_touch"));
    assert.ok(!text.includes("v_users"));
    assert.ok(!text.includes("mv_users"));
    assert.ok(!text.includes("trg_users"));
    assert.ok(!text.includes("DROP VIEW"));
    assert.ok(!text.includes("DROP FUNCTION"));
    assert.ok(!text.includes("DROP PROCEDURE"));
    assert.ok(
      !fake.state.calls.some(
        (sql) =>
          sql.includes("FROM pg_proc") ||
          sql.includes("pg_get_viewdef") ||
          sql.includes("FROM pg_rewrite") ||
          sql.includes("FROM pg_trigger")
      )
    );
    assert.equal(fake.state.closeCount, 1);
  }

  // Subset enum array usage and enum label escaping.
  {
    const localPath = join(dir, "pg-enum-array.sql");
    const fake = makeFakePostgres({
      schema: "public",
      enums: [
        { name: "mood", labels: ["happy", "sad"] },
        { name: "odd", labels: ["a'b", "c\\d"] },
        { name: "unused", labels: ["x"] },
      ],
      tables: {
        posts: {
          columns: [
            { name: "id", type: "integer", notNull: true },
            {
              name: "moods",
              type: "mood[]",
              typeSchema: "public",
              typeName: "_mood",
              typeKind: "b",
              elemTypeSchema: "public",
              elemTypeName: "mood",
              elemTypeKind: "e",
            },
            {
              name: "odd_choice",
              type: "odd",
              typeSchema: "public",
              typeName: "odd",
              typeKind: "e",
            },
            { name: "label", type: "text", collationName: "C" },
            {
              name: "upper_label",
              type: "text",
              generated: "s",
              defaultExpr: "upper(label)",
            },
          ],
          pk: ["id"],
          pages: [[["'1'", "'{happy}'", "'a''b'", "'hi'"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-enum", localPath, tables: ["posts"] })
    );
    assert.equal(res.ok, true, res.error);
    const text = await readFile(localPath, "utf8");
    assert.ok(text.includes('CREATE TYPE "mood" AS ENUM (\'happy\', \'sad\');'));
    assert.ok(text.includes('CREATE TYPE "odd" AS ENUM (\'a\'\'b\', \'c\\d\');'));
    assert.ok(!text.includes("unused"));
    assert.ok(
      text.includes(
        '"label" text COLLATE "C",\n  "upper_label" text GENERATED ALWAYS AS (upper(label)) STORED\n'
      )
    );
    assert.ok(
      text.includes(
        'INSERT INTO "posts" ("id", "moods", "odd_choice", "label") VALUES (\'1\', \'{happy}\', \'a\'\'b\', \'hi\');'
      )
    );
    assert.ok(!text.includes('INSERT INTO "posts" ("id", "moods", "odd_choice", "label", "upper_label")'));
  }

  // Subset with an identity column: owned identity sequence is dropped/state-restored, not created.
  {
    const localPath = join(dir, "pg-subset-identity.sql");
    const fake = makeFakePostgres(pgFullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-subset-events", localPath, tables: ["events"] })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 1);
    const text = await readFile(localPath, "utf8");
    assert.ok(text.includes('DROP TABLE IF EXISTS "events" CASCADE;'));
    assert.ok(text.includes('DROP SEQUENCE IF EXISTS "events_id_seq" CASCADE;'));
    assert.ok(!text.includes('CREATE SEQUENCE "events_id_seq"'));
    assert.ok(text.includes('CREATE TABLE "events"'));
    assert.ok(
      text.includes(
        'INSERT INTO "events" ("id", "note") OVERRIDING SYSTEM VALUE VALUES (\'1\', \'hello\');'
      )
    );
    assert.ok(text.includes('SELECT pg_catalog.setval(\'"events_id_seq"\', 7, false);'));
    assert.ok(!text.includes("OWNED BY"));
    assert.ok(!text.includes("users_id_seq"));
    assert.ok(!text.includes('"users"'));
    assert.ok(!text.includes('CREATE TYPE "mood"'));
  }

  // includeSchema=false: data only, still header/footer.
  {
    const localPath = join(dir, "pg-data-only.sql");
    const fake = makeFakePostgres(pgFullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({
        requestId: "p-data",
        localPath,
        tables: ["users"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.tables, 1);
    assert.equal(res.rows, 2);
    assert.equal(res.statements, 7);
    const text = await readFile(localPath, "utf8");
    assert.match(text, /^-- Remote Ops SQL export\n/);
    assert.match(text, /SET statement_timeout = 0;\n/);
    assert.match(text, /BEGIN;\n/);
    assert.ok(text.includes('INSERT INTO "users" ("id", "name", "mood", "meta", "tags") VALUES'));
    assert.match(text, /COMMIT;\n$/);
    assert.ok(!text.includes("DROP TABLE"));
    assert.ok(!text.includes("CREATE TABLE"));
    assert.ok(!text.includes("CREATE TYPE"));
    assert.ok(!text.includes("CREATE SEQUENCE"));
    assert.ok(!text.includes("DROP SEQUENCE"));
    assert.ok(!text.includes("ALTER TABLE"));
    assert.ok(!text.includes("CREATE INDEX"));
    assert.ok(!text.includes("CREATE VIEW"));
    assert.ok(!text.includes("DROP TRIGGER"));
    assert.ok(!text.includes("COMMENT ON"));
    assert.ok(!text.includes("OWNED BY"));
    assert.ok(!text.includes("setval"));
    assert.ok(
      !fake.state.calls.some(
        (sql) =>
          sql.includes("pg_enum e") ||
          sql.includes("pg_sequence s") ||
          sql.includes("FROM pg_proc") ||
          sql.includes("pg_get_constraintdef") ||
          sql.includes("pg_get_indexdef") ||
          sql.includes("pg_get_viewdef") ||
          sql.includes("FROM pg_rewrite") ||
          sql.includes("FROM pg_trigger")
      )
    );
  }

  // includeData=false: structure only, still sequence state and objects.
  {
    const localPath = join(dir, "pg-schema-only.sql");
    const fake = makeFakePostgres(pgFullConfig());
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-schema", localPath, includeData: false })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.tables, 2);
    assert.equal(res.rows, 0);
    const text = await readFile(localPath, "utf8");
    assert.ok(!text.includes("INSERT INTO"));
    assert.ok(!fake.state.calls.some((sql) => sql.startsWith("SELECT quote_literal(")));
    assert.ok(text.includes('CREATE TABLE "users"'));
    assert.ok(text.includes('ALTER TABLE "users" ADD CONSTRAINT "users_pkey"'));
    assert.ok(text.includes("CREATE INDEX users_name_idx ON users USING btree (name);"));
    assert.ok(text.includes('SELECT pg_catalog.setval(\'"users_id_seq"\', 42, true);'));
    assert.ok(text.includes('CREATE VIEW "v_users"'));
    assert.ok(text.includes('DROP TRIGGER IF EXISTS "trg_users" ON "users";'));
  }

  // Keyset pagination with a single primary key.
  {
    const localPath = join(dir, "pg-keyset.sql");
    const firstPage = Array.from({ length: 500 }, (_, i) => [
      `'${i + 1}'`,
      `'name-${i + 1}'`,
    ]);
    const fake = makeFakePostgres({
      tables: {
        big: {
          columns: [
            { name: "id", type: "integer", notNull: true },
            { name: "name", type: "text" },
          ],
          pk: ["id"],
          pages: [firstPage, [["'501'", "'last'"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({
        requestId: "p-keyset",
        localPath,
        tables: ["big"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.rows, 501);
    assert.equal(res.statements, 10);
    const selects = fake.state.calls.filter((sql) => sql.startsWith("SELECT quote_literal("));
    assert.equal(selects.length, 2);
    assert.match(selects[0], /FROM "big" ORDER BY "id" LIMIT 500$/);
    assert.match(
      selects[1],
      /FROM "big" WHERE \("id"\) > \('500'\) ORDER BY "id" LIMIT 500$/
    );
    const text = await readFile(localPath, "utf8");
    assert.equal((text.match(/^INSERT INTO "big"/gm) || []).length, 4);
  }

  // Keyset pagination with a composite primary key.
  {
    const localPath = join(dir, "pg-composite.sql");
    const firstPage = Array.from({ length: 500 }, (_, i) => [
      `'${i + 1}'`,
      `'b${i + 1}'`,
      `'v${i + 1}'`,
    ]);
    const fake = makeFakePostgres({
      tables: {
        comp: {
          columns: [
            { name: "a", type: "integer", notNull: true },
            { name: "b", type: "text", notNull: true },
            { name: "v", type: "text" },
          ],
          pk: ["a", "b"],
          pages: [firstPage, [["'501'", "'b501'", "'last'"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({
        requestId: "p-composite",
        localPath,
        tables: ["comp"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.rows, 501);
    const selects = fake.state.calls.filter((sql) => sql.startsWith("SELECT quote_literal("));
    assert.equal(selects.length, 2);
    assert.match(
      selects[1],
      /FROM "comp" WHERE \("a", "b"\) > \('500', 'b500'\) ORDER BY "a", "b" LIMIT 500$/
    );
  }

  // Offset pagination for a table without a primary key.
  {
    const localPath = join(dir, "pg-offset.sql");
    const firstPage = Array.from({ length: 500 }, (_, i) => [
      `'${i + 1}'`,
      `'n${i + 1}'`,
    ]);
    const fake = makeFakePostgres({
      tables: {
        nopk: {
          columns: [
            { name: "a", type: "integer" },
            { name: "b", type: "text" },
          ],
          pk: [],
          pages: [firstPage, [["'501'", "'last'"]]],
        },
      },
    });
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({
        requestId: "p-offset",
        localPath,
        tables: ["nopk"],
        includeSchema: false,
      })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.rows, 501);
    assert.equal(res.statements, 10);
    const selects = fake.state.calls.filter((sql) => sql.startsWith("SELECT quote_literal("));
    assert.equal(selects.length, 2);
    assert.match(selects[0], /FROM "nopk" LIMIT 500 OFFSET 0$/);
    assert.match(selects[1], /FROM "nopk" LIMIT 500 OFFSET 500$/);
  }

  // Unsupported user-defined column types fail schema export but allow data-only.
  {
    const domainConfig = {
      schema: "public",
      tables: {
        users: {
          columns: [
            { name: "id", type: "integer", notNull: true },
            {
              name: "col",
              type: "public.my_domain",
              typeSchema: "public",
              typeName: "my_domain",
              typeKind: "d",
            },
          ],
          pk: ["id"],
          pages: [[["'1'", "'ok'"]]],
        },
      },
    };
    const localPath = join(dir, "pg-domain.sql");
    const fake = makeFakePostgres(domainConfig);
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-domain", localPath, tables: ["users"] })
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /不支持的用户定义类型：users\.col/);
    await assert.rejects(stat(localPath));
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp-")),
      []
    );
    assert.ok(fake.state.closeCount >= 1);

    const dataPath = join(dir, "pg-domain-data.sql");
    const fake2 = makeFakePostgres(domainConfig);
    const driver2 = createDbDriver({ sqlFactory: fake2.sqlFactory });
    const res2 = await driver2.runExport(
      pgExportInput({
        requestId: "p-domain-data",
        localPath: dataPath,
        tables: ["users"],
        includeSchema: false,
      })
    );
    assert.equal(res2.ok, true, res2.error);
    assert.equal(res2.rows, 1);
    const text2 = await readFile(dataPath, "utf8");
    assert.ok(text2.includes(`INSERT INTO "users" ("id", "col") VALUES ('1', 'ok');`));
  }

  // Partitioned tables, missing tables and views are handled as specified.
  {
    const config = pgFullConfig();
    config.tables = {
      ...config.tables,
      part: {
        relkind: "p",
        columns: [{ name: "id", type: "integer", notNull: true }],
        pk: [],
        pages: [],
      },
      part_child: {
        relkind: "r",
        relispartition: true,
        columns: [{ name: "id", type: "integer", notNull: true }],
        pk: [],
        pages: [],
      },
    };
    for (const [requestId, table, pattern] of [
      ["p-part", "part", /不支持导出分区表：part/],
      ["p-part-child", "part_child", /不支持导出分区表：part_child/],
      ["p-ghost", "ghost", /表不存在：ghost/],
      ["p-view", "v_users", /不是基础表：v_users/],
    ]) {
      const localPath = join(dir, `${requestId}.sql`);
      const fake = makeFakePostgres(config);
      const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
      const res = await driver.runExport(
        pgExportInput({ requestId, localPath, tables: [table] })
      );
      assert.equal(res.ok, false, `${table} should fail`);
      assert.match(res.error, pattern);
      await assert.rejects(stat(localPath));
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.includes(".tmp-")),
        []
      );
      assert.ok(fake.state.closeCount >= 1);
    }

    // Whole-db export skips partitioned tables instead of failing.
    const localPath = join(dir, "pg-skip-partitions.sql");
    const fake = makeFakePostgres(config);
    const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
    const res = await driver.runExport(
      pgExportInput({ requestId: "p-skip", localPath, includeData: false })
    );
    assert.equal(res.ok, true, res.error);
    assert.equal(res.tables, 2);
    const text = await readFile(localPath, "utf8");
    assert.ok(!text.includes('"part"'));
    assert.ok(!text.includes('"part_child"'));
    assert.ok(text.includes('CREATE TABLE "users"'));
  }
});

test("PostgreSQL export omits triggers on non-exported relations", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "pg-trigger-filter.sql");
  const base = pgFullConfig();
  const config = pgFullConfig({
    tables: {
      ...base.tables,
      part: {
        relkind: "p",
        columns: [{ name: "id", type: "integer", notNull: true }],
        pk: [],
        pages: [],
      },
      ext_table: {
        extension: true,
        columns: [{ name: "id", type: "integer", notNull: true }],
        pk: [],
        pages: [],
      },
    },
    triggers: [
      ...base.triggers,
      {
        name: "trg_part",
        table: "part",
        definition:
          "CREATE TRIGGER trg_part BEFORE INSERT ON part FOR EACH ROW EXECUTE FUNCTION f_before()",
      },
      {
        name: "trg_ext",
        table: "ext_table",
        definition:
          "CREATE TRIGGER trg_ext BEFORE INSERT ON ext_table FOR EACH ROW EXECUTE FUNCTION f_before()",
      },
    ],
  });
  const fake = makeFakePostgres(config);
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const res = await driver.runExport(
    pgExportInput({ requestId: "p-trigger-filter", localPath, includeData: false })
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(res.tables, 2);
  const text = await readFile(localPath, "utf8");
  assert.ok(text.includes('DROP TRIGGER IF EXISTS "trg_users" ON "users";'));
  assert.ok(!text.includes("trg_part"));
  assert.ok(!text.includes("trg_ext"));
  assert.ok(!text.includes('"part"'));
  assert.ok(!text.includes('"ext_table"'));
});

test("PostgreSQL export emits virtual generated columns and zero-column tables", async (t) => {
  const dir = await makeTempDir(t);
  const localPath = join(dir, "pg-virtual-empty.sql");
  const fake = makeFakePostgres({
    tables: {
      empty: {
        columns: [],
        pk: [],
        pages: [],
      },
      virt: {
        columns: [
          { name: "id", type: "integer", notNull: true },
          { name: "label", type: "text" },
          {
            name: "virt_label",
            type: "text",
            generated: "v",
            defaultExpr: "lower(label)",
          },
        ],
        pk: ["id"],
        pages: [[["'1'", "'Hi'"]]],
      },
    },
  });
  const driver = createDbDriver({ sqlFactory: fake.sqlFactory });
  const res = await driver.runExport(
    pgExportInput({ requestId: "p-virt-empty", localPath })
  );
  assert.equal(res.ok, true, res.error);
  const text = await readFile(localPath, "utf8");
  assert.ok(text.includes("CREATE TABLE \"empty\" ();"));
  assert.ok(!text.includes("CREATE TABLE \"empty\" (\n\n);"));
  assert.ok(
    text.includes(
      '"virt_label" text GENERATED ALWAYS AS (lower(label)) VIRTUAL\n'
    )
  );
  assert.ok(!text.includes('"virt_label" text DEFAULT'));
  assert.ok(
    text.includes('INSERT INTO "virt" ("id", "label") VALUES (\'1\', \'Hi\');')
  );
});
