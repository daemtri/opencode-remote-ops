import fs from "node:fs";

const LOCALE_DIR = new URL("../gui/locales/", import.meta.url);

function loadCatalog(id) {
  try {
    return JSON.parse(fs.readFileSync(new URL(`${id}.json`, LOCALE_DIR), "utf8"));
  } catch (e) {
    return {};
  }
}

export const catalogs = {
  en: loadCatalog("en"),
  zh: loadCatalog("zh"),
  zht: loadCatalog("zht"),
  ja: loadCatalog("ja"),
  ko: loadCatalog("ko"),
  de: loadCatalog("de"),
  es: loadCatalog("es"),
  fr: loadCatalog("fr"),
};

function formatMessage(template, args) {
  if (!args) return String(template);
  return String(template).replace(/\{\{(\w+)\}\}/g, (_, name) => {
    const value = args[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

export function createI18nMock(createSignal, initialLocale = "zh") {
  const changed = createSignal();
  let locale = Object.prototype.hasOwnProperty.call(catalogs, initialLocale)
    ? initialLocale
    : "en";

  function info(id) {
    const value = id || locale;
    return { id: value, tag: value, label: value, rtl: false };
  }

  return {
    T(key, args) {
      const current = catalogs[locale] || {};
      const english = catalogs.en || {};
      if (args && typeof args.count === "number") {
        const category = args.count === 1 ? "one" : "other";
        for (const suffix of [category, "other"]) {
          const pluralKey = `${key}.${suffix}`;
          if (Object.prototype.hasOwnProperty.call(current, pluralKey)) {
            return formatMessage(current[pluralKey], args);
          }
          if (Object.prototype.hasOwnProperty.call(english, pluralKey)) {
            return formatMessage(english[pluralKey], args);
          }
        }
      }
      const value = Object.prototype.hasOwnProperty.call(current, key)
        ? current[key]
        : english[key];
      return typeof value === "string" ? formatMessage(value, args) : key;
    },
    Has(key) {
      return (
        Object.prototype.hasOwnProperty.call(catalogs[locale] || {}, key) ||
        Object.prototype.hasOwnProperty.call(catalogs.en || {}, key)
      );
    },
    Locale() {
      return info();
    },
    Direction() {
      return "ltr";
    },
    Plural(count) {
      return count === 1 ? "one" : "other";
    },
    Changed: changed,
    setLocale(next) {
      if (!next || next === locale) return;
      locale = next;
      changed.Fire(info());
    },
  };
}
