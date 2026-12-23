import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Exercise the extension without installing a second copy of Pi's UI runtime.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
  .replace(/import .* from "@earendil-works\/pi-coding-agent";/, `
    class CustomEditor {
      borderColor = (text) => text;
      text = '';
      renderedVisibleLineCount = 1;
      menu = [];
      setPaddingX() {}
      render(width) {
        return [this.borderColor('─'.repeat(width)), (this.text + '▏').padEnd(width), this.borderColor('─'.repeat(width)), ...this.menu];
      }
      handleMouse(event) { return event; }
    }
  `)
  .replace(/import .* from "@earendil-works\/pi-tui";/, `
    import { stripVTControlCharacters as stripAnsi } from 'node:util';
    const visibleWidth = (text) => [...stripAnsi(text)].length;
    const truncateToWidth = (text, width) => [...stripAnsi(text)].slice(0, width).join('');
    const sliceByColumn = (text, start, end) => [...stripAnsi(text)].slice(start, end).join('');
  `);
const { default: extension } = await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source)));
const handlers = {};
extension({
  on(name, handler) { handlers[name] = handler; },
  getThinkingLevel: () => "minimal",
});
let editor;
const colors = [];
const ctx = {
  mode: "tui",
  cwd: "/tmp/project",
  getContextUsage: () => ({ percent: 24.6 }),
  model: { id: "gpt-6.1-sol", provider: "openai-codex" },
  ui: {
    theme: {
      fg(role, text) {
        assert.ok(["warning", "mdLink", "success", "accent", "muted", "mdCode"].includes(role), `Unknown theme color: ${role}`);
        colors.push([role, text]);
        return text;
      },
      style(text, { fg }) { return this.fg(fg, text); },
    },
    setEditorComponent(factory) { editor = factory(); },
    setFooter(factory) { assert.deepEqual(factory().render(), []); },
  },
};
await handlers.session_start({}, ctx);
const borderColor = editor.borderColor;
assert.ok(editor.render(100)[1].startsWith(" /tmp/project ❯ "));
assert.equal(editor.left(), "\x1b[33m\x1b[39m \x1b[34m/tmp/project\x1b[39m \x1b[32m❯\x1b[39m ");
assert.ok(editor.render(100)[1].endsWith("gpt-6.1-sol minimal · ctx 25% · left ?%/?%"));
assert.ok(colors.some(([role, text]) => role === "accent" && text === "gpt-6.1-sol"));
assert.ok(colors.some(([role, text]) => role === "muted" && text === "minimal"));
assert.ok(colors.some(([role, text]) => role === "mdCode" && text === " · ctx 25%"));
ctx.getContextUsage = () => undefined;
assert.ok(editor.right().includes(" · ctx ?%"));
ctx.getContextUsage = () => ({ percent: 0 });
assert.ok(editor.right().includes(" · ctx 0%"));
ctx.getContextUsage = () => ({ percent: 24.6 });
assert.ok(colors.some(([role, text]) => role === "mdLink" && text === " · left ?%/?%"));
assert.equal(editor.borderColor, borderColor);
handlers.after_provider_response({ headers: {
  "x-codex-primary-used-percent": "25",
  "x-codex-secondary-used-percent": "60",
} }, ctx);
assert.ok(editor.render(100)[1].endsWith("75%/40%"));
handlers.after_provider_response({ headers: { "x-codex-primary-used-percent": "bad" } }, ctx);
assert.ok(editor.render(100)[1].endsWith("75%/40%"));
editor.text = "x".repeat(60);
assert.ok(!editor.render(100)[1].includes("gpt-6.1-sol"));
editor.text = "─";
assert.ok(editor.render(100)[1].includes("─"));
assert.ok(!editor.render(100)[0].includes("─"));
for (const width of [1, 2, 10, 40]) {
  editor.text = "";
  assert.ok(editor.render(width).every((line) => [...line].length <= width));
}
editor.render(100);
assert.equal(editor.handleMouse({ x: 20, y: 1, width: 100 }).width, 83);
assert.equal(editor.handleMouse({ x: 20, y: 1, width: 100 }).x, 3);
editor.menu = ["/help", "/model"];
assert.deepEqual(editor.render(100).slice(3), ["/help", "/model"]);
assert.equal(editor.handleMouse({ x: 2, y: 3, width: 100 }).x, 2);
editor.menu = [];
const originalFetch = globalThis.fetch;
const token = `test.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
})).toString("base64url")}.test`;
ctx.modelRegistry = { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: token, baseUrl: "https://example.test/codex/" }) };
try {
  globalThis.fetch = async (url, options) => {
    assert.equal(url, "https://example.test/codex/wham/usage");
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.headers["chatgpt-account-id"], "test-account");
    return { ok: true, json: async () => ({ rate_limit: {
      primary_window: { used_percent: 12 }, secondary_window: { used_percent: 34 },
    } }) };
  };
  await handlers.session_start({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("88%/66%"));
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ rate_limit: {
    primary_window: { used_percent: 20 }, secondary_window: { used_percent: -1 },
  } }) });
  await handlers.agent_end({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("80%/66%"));
  globalThis.fetch = async () => { throw new Error("offline"); };
  await handlers.agent_end({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("80%/66%"));
} finally {
  globalThis.fetch = originalFetch;
}
console.log("Prompt layout, overflow, quotas, border and mouse checks passed");
