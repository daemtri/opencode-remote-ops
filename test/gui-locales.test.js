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
  }
  assert.equal(catalogs.zh["confirm.always"], "始终允许");
  assert.equal(catalogs.en["confirm.always"], "Always allow");
  assert.equal(catalogs.zh["confirm.reasonRemembered"], "已记住的授权");
  assert.equal(catalogs.en["confirm.reasonRemembered"], "Remembered approval");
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
