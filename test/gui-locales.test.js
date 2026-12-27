import test from "node:test";
import assert from "node:assert/strict";
import { catalogs } from "../test-support/i18n.js";

const LOCALES = ["en", "zh", "zht", "ja", "ko", "de", "es", "fr"];

function placeholders(value) {
  return Array.from(String(value).matchAll(/\{\{(\w+)\}\}/g), (m) => m[1]).sort();
}

test("always-allow confirm labels are present in every locale catalog", () => {
  for (const locale of LOCALES) {
    const catalog = catalogs[locale];
    assert.equal(typeof catalog["confirm.always"], "string", `${locale}:confirm.always`);
    assert.ok(catalog["confirm.always"].length > 0, `${locale}:confirm.always is empty`);
    assert.equal(
      typeof catalog["confirm.reasonRemembered"],
      "string",
      `${locale}:confirm.reasonRemembered`
    );
    assert.ok(
      catalog["confirm.reasonRemembered"].length > 0,
      `${locale}:confirm.reasonRemembered is empty`
    );
    assert.equal(
      typeof catalog["confirm.alwaysHint"],
      "string",
      `${locale}:confirm.alwaysHint`
    );
    assert.ok(
      catalog["confirm.alwaysHint"].length > 0,
      `${locale}:confirm.alwaysHint is empty`
    );
  }
  assert.equal(catalogs.zh["confirm.always"], "始终允许");
  assert.equal(catalogs.en["confirm.always"], "Always allow");
  assert.equal(
    catalogs.zh["confirm.alwaysHint"],
    "「始终允许」会记住此连接、工具与读/写类型的全部后续操作。"
  );
  assert.equal(
    catalogs.en["confirm.alwaysHint"],
    "\"Always allow\" remembers every operation of this connection, tool, and read/write mode."
  );
  assert.equal(catalogs.zh["confirm.reasonRemembered"], "已记住的授权");
  assert.equal(catalogs.en["confirm.reasonRemembered"], "Remembered approval");
  assert.equal(catalogs.ko["confirm.reasonRemembered"], "기억된 승인");
});

test("remembered approval settings labels are present in every locale catalog", () => {
  const keys = [
    "confirm.clearRememberedTitle",
    "confirm.clearRememberedBody",
    "settings.rememberedTitle",
    "settings.rememberedHint",
    "settings.rememberedEmpty",
    "settings.rememberedItem",
    "settings.rememberedRead",
    "settings.rememberedWrite",
    "settings.rememberedRevoke",
    "settings.rememberedClear",
  ];
  for (const locale of LOCALES) {
    const catalog = catalogs[locale];
    for (const key of keys) {
      assert.equal(typeof catalog[key], "string", `${locale}:${key}`);
      assert.ok(catalog[key].length > 0, `${locale}:${key} is empty`);
    }
    assert.deepEqual(
      placeholders(catalog["settings.rememberedItem"]),
      ["connection", "mode", "tool"],
      `${locale}:settings.rememberedItem placeholders`
    );
  }
  assert.equal(catalogs.zh["confirm.clearRememberedTitle"], "清空已记住的授权？");
  assert.equal(
    catalogs.zh["confirm.clearRememberedBody"],
    "之后这些连接、工具与读写类型对应的操作会重新弹出授权确认。"
  );
  assert.equal(catalogs.zh["settings.rememberedTitle"], "已记住的授权");
  assert.equal(
    catalogs.zh["settings.rememberedHint"],
    "「始终允许」会按 连接 + 工具 + 读/写 类型记住，可在下方撤销；只读连接仍会拒绝写操作。"
  );
  assert.equal(catalogs.zh["settings.rememberedEmpty"], "还没有已记住的授权。");
  assert.equal(catalogs.zh["settings.rememberedItem"], "{{connection}} · {{tool}} · {{mode}}");
  assert.equal(catalogs.zh["settings.rememberedRead"], "读操作");
  assert.equal(catalogs.zh["settings.rememberedWrite"], "写操作");
  assert.equal(catalogs.zh["settings.rememberedRevoke"], "撤销");
  assert.equal(catalogs.zh["settings.rememberedClear"], "清空已记住的授权");
  assert.equal(catalogs.en["confirm.clearRememberedTitle"], "Clear remembered approvals?");
  assert.equal(catalogs.en["settings.rememberedTitle"], "Remembered approvals");
  assert.equal(catalogs.en["settings.rememberedRead"], "Read");
  assert.equal(catalogs.en["settings.rememberedWrite"], "Write");
  assert.equal(catalogs.en["settings.rememberedRevoke"], "Revoke");
  assert.equal(catalogs.en["settings.rememberedClear"], "Clear remembered approvals");
});

test("vault import/export labels are present in every locale catalog", () => {
  const keys = [
    "common.import",
    "settings.vaultTitle",
    "settings.vaultExportTitle",
    "settings.vaultExportHint",
    "settings.vaultImportTitle",
    "settings.vaultImportHint",
    "vault.exportTitle",
    "vault.exportHint",
    "vault.exportAll",
    "vault.exportNone",
    "vault.exportTunnelDependency",
    "vault.exportConfirm",
    "vault.exportPassphraseTitle",
    "vault.exportPassphraseBody",
    "vault.exportPassphraseConfirmLabel",
    "vault.exportConfirmPassphraseTitle",
    "vault.exportConfirmPassphraseBody",
    "vault.exportConfirmPassphraseLabel",
    "vault.importPickTitle",
    "vault.importPassphraseTitle",
    "vault.importPassphraseBody",
    "vault.importDecrypt",
    "vault.importDialogTitle",
    "vault.importSummary",
    "vault.importContainsCredentials",
    "vault.importStatusNew",
    "vault.importStatusConflict",
    "vault.importStatusInvalid",
    "vault.importWillSkip",
    "vault.importWillOverwrite",
    "vault.importPolicyLabel",
    "vault.importPolicySkip",
    "vault.importPolicyOverwrite",
    "vault.importConfirm",
    "vault.importResult",
    "vault.importFailedItem",
    "vault.importFailedNotice",
    "vault.errorTooMany",
    "vault.errorSecretTooLong",
    "vault.errorPayloadTooLarge",
    "vault.invalidEntry",
    "vault.invalidId",
    "vault.duplicateId",
    "vault.duplicateName",
    "vault.secretTooLong",
    "vault.tunnelTargetFailed",
    "vault.overwriteMissing",
    "toast.vaultExported",
    "errors.vaultBusy",
    "errors.vaultPassphraseTooShort",
    "errors.vaultPassphraseTooLong",
    "errors.vaultPassphraseMismatch",
    "errors.vaultSameMachineRequired",
    "errors.vaultExportEmpty",
    "errors.vaultExportSecrets",
    "errors.vaultExportFailed",
    "errors.vaultExportUnavailable",
    "errors.vaultBadFormat",
    "errors.vaultBadPassphrase",
    "errors.vaultFileTooLarge",
    "errors.vaultReadFailed",
    "errors.vaultTooLarge",
    "errors.vaultPayloadInvalid",
    "errors.vaultFailed",
    "errors.vaultImportFailed",
    "errors.vaultFilePickerUnavailable",
  ];
  for (const locale of LOCALES) {
    const catalog = catalogs[locale];
    for (const key of keys) {
      assert.equal(typeof catalog[key], "string", `${locale}:${key}`);
      assert.ok(catalog[key].length > 0, `${locale}:${key} is empty`);
      assert.deepEqual(
        placeholders(catalog[key]),
        placeholders(catalogs.en[key]),
        `${locale}:${key} placeholders`
      );
    }
  }
  assert.equal(catalogs.zh["settings.vaultTitle"], "账号导入导出");
  assert.equal(catalogs.zh["vault.exportTitle"], "导出账号");
  assert.equal(catalogs.zh["vault.importPolicySkip"], "跳过同名（保留本机）");
  assert.equal(catalogs.zh["errors.vaultBadPassphrase"], "口令错误或文件损坏");
  assert.equal(catalogs.zh["vault.importResult"], "新增 {{added}}，覆盖 {{overwritten}}，跳过 {{skipped}}，失败 {{failed}}");
  assert.equal(catalogs.zh["toast.vaultExported"], "已导出 {{count}} 个账号到 {{path}}");
  assert.equal(catalogs.en["settings.vaultTitle"], "Account import/export");
  assert.equal(catalogs.en["vault.exportTitle"], "Export accounts");
  assert.equal(catalogs.en["vault.importPolicySkip"], "Skip existing (keep local)");
  assert.equal(catalogs.en["errors.vaultBadPassphrase"], "Wrong passphrase or corrupted file");
  assert.equal(catalogs.en["vault.importResult"], "Added {{added}}, overwritten {{overwritten}}, skipped {{skipped}}, failed {{failed}}");
  assert.equal(catalogs.en["toast.vaultExported"], "Exported {{count}} accounts to {{path}}");
});

test("GUI locale catalogs have matching flat keys and placeholders", () => {
  const expectedKeys = Object.keys(catalogs.en).sort();
  assert.ok(expectedKeys.length > 100);
  for (const locale of LOCALES) {
    const catalog = catalogs[locale];
    assert.ok(catalog && typeof catalog === "object", locale);
    assert.deepEqual(Object.keys(catalog).sort(), expectedKeys, locale);
    for (const key of expectedKeys) {
      assert.equal(typeof catalog[key], "string", `${locale}:${key}`);
      assert.ok(catalog[key].length > 0, `${locale}:${key} is empty`);
      assert.deepEqual(
        placeholders(catalog[key]),
        placeholders(catalogs.en[key]),
        `${locale}:${key} placeholders`
      );
    }
  }
});
