// Shared translator hook for pure GUI helper modules (commands/schema).
// The plugin halves install the host I18n-backed translator during setup;
// without one (unit tests calling helpers directly) Chinese fallbacks are used.

let activeTranslator = null;

function formatFallback(template, args) {
  const text = String(template);
  if (!args) return text;
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    const value = args[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

function setTranslator(fn) {
  activeTranslator = typeof fn === "function" ? fn : null;
}

function msg(key, fallback, args) {
  if (activeTranslator) {
    try {
      const value = activeTranslator(key, args);
      if (typeof value === "string" && value !== key) return value;
    } catch (e) {
      // fall back to the built-in Chinese text
    }
  }
  return formatFallback(fallback, args);
}

module.exports = { setTranslator, msg, formatFallback };
