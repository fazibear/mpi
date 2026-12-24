import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Exercise the extension without installing a second copy of Pi's UI runtime.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8")
  .replace('import { readFile } from "node:fs/promises";', 'const readFile = async () => JSON.stringify(testOptions);')
  .replace('process.stdout.write(', 'terminalWrites.push(')
  .replace('import { homedir }', 'export const terminalWrites = []; export const testOptions = {};\nimport { homedir }')
  .replace('from "diff"', `from ${JSON.stringify(import.meta.resolve("diff"))}`)
  .replace(/import .* from "@earendil-works\/pi-coding-agent";/, `
    const getAgentDir = () => '/tmp/pi-agent';
    export const highlights = [];
    const getLanguageFromPath = (path) => path.endsWith('.ts') ? 'typescript' : undefined;
    const highlightCode = (code, language) => {
      highlights.push({ code, language });
      return code.split('\\n').map((line) => '\\x1b[36m' + line + '\\x1b[39m');
    };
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
    const sliceByColumn = (text, start, end) => {
      const sliced = [...stripAnsi(text)].slice(start, end).join('');
      return text.includes('\\x1b[36m') ? '\\x1b[36m' + sliced + '\\x1b[39m' : sliced;
    };
    export const wrappedInputs = [];
    const wrapTextWithAnsi = (text, width) => {
      wrappedInputs.push(text);
      const chars = [...stripAnsi(text)];
      const lines = [];
      for (let i = 0; i < chars.length; i += width) lines.push(chars.slice(i, i + width).join(''));
      return lines.length ? lines : [''];
    };
    export class Container {
      children = [];
      addChild(child) { this.children.push(child); }
      render(width) { return this.children.flatMap((child) => child.render(width)); }
    }
    class Text {
      constructor(text) { this.text = text; }
      render(width) { return wrapTextWithAnsi(this.text, width); }
      invalidate() {}
    }
  `);
const { default: extension, Container, wrappedInputs, highlights, terminalWrites, testOptions } = await import("data:text/javascript," + encodeURIComponent(stripTypeScriptTypes(source)));
const handlers = {};
let resolveRenderer;
let git = { code: 1, stdout: "" };
extension({
  async exec(command, args, options) {
    assert.equal(command, "git");
    assert.equal(options.cwd, "/tmp/project");
    if (args[0] === "diff") {
      assert.deepEqual(args, ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "HEAD", "--"]);
      return { code: 0, stdout: "10\t8\tindex.ts\n2\t4\tindex.test.mjs\n-\t-\timage.png\n" };
    }
    assert.deepEqual(args, ["status", "--porcelain=v1", "--branch", "--untracked-files=no"]);
    return git;
  },
  registerToolRenderer(resolver) { resolveRenderer = resolver; },
  on(name, handler) { handlers[name] = handler; },
  getThinkingLevel: () => "minimal",
});
let editor;
let redraws = 0;
const branchListeners = new Set();
const colors = [];
const bold = [];
const ctx = {
  mode: "tui",
  cwd: "/tmp/project",
  getContextUsage: () => ({ percent: 24.6 }),
  model: { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", provider: "openai-codex" },
  ui: {
    theme: {
      bold(text) { bold.push(text); return `\x1b[1m${text}\x1b[22m`; },
      fg(role, text) {
        assert.ok(["warning", "mdLink", "success", "accent", "muted", "dim", "mdCode", "toolDiffRemoved", "toolDiffAdded", "toolDiffContext", "toolTitle"].includes(role), `Unknown theme color: ${role}`);
        colors.push([role, text]);
        return text;
      },
      style(text, { fg }) { return this.fg(fg, text); },
    },
    setEditorComponent(factory) { editor = factory({ requestRender() { redraws++; } }); },
    setFooter(factory) {
      assert.deepEqual(factory(undefined, undefined, { onBranchChange(listener) {
        branchListeners.add(listener);
        return () => branchListeners.delete(listener);
      } }).render(), []);
    },
  },
};
await handlers.session_start({}, ctx);
const borderColor = editor.borderColor;
assert.ok(editor.render(100)[1].startsWith(" /tmp/project  "));
assert.equal(editor.borderColor, borderColor);
assert.equal(editor.left(), "\x1b[33m\x1b[39m \x1b[34m/tmp/project\x1b[39m \x1b[32m\x1b[39m ");
assert.ok(editor.render(100)[1].endsWith("󰁺 GPT-6.1 Sol 󰧑 25% 󱎫 ?%/?% "));
assert.equal(terminalWrites.length, 0);
const inlinePrompt = editor.right();
testOptions.mpi = { rightPrompt: "osc" };
await handlers.session_start({}, ctx);
assert.ok(!editor.render(100)[1].includes("GPT-6.1 Sol"));
assert.equal(terminalWrites.length, 1);
const [, encodedPrompt, encodedTimestamp] = /^\x1b\]1337;SetUserVar=right_status=([^\x07]+)\x07\x1b\]1337;SetUserVar=right_status_timestamp=([^\x07]+)\x07$/.exec(terminalWrites[0]);
assert.equal(Buffer.from(encodedPrompt, "base64").toString(), inlinePrompt);
assert.equal(editor.right(), "");
assert.ok(Math.abs(Number(Buffer.from(encodedTimestamp, "base64").toString()) - Date.now() / 1000) < 2);
assert.equal(terminalWrites.length, 1);
git = { code: 0, stdout: "## osc-refresh\n" };
await handlers.agent_end({}, ctx);
assert.equal(terminalWrites.length, 2);
assert.ok(Buffer.from(terminalWrites[1].split("right_status=")[1].split("\x07")[0], "base64").toString().includes("osc-refresh"));
await handlers.agent_end({}, ctx);
assert.equal(terminalWrites.length, 2);
git = { code: 1, stdout: "" };
delete testOptions.mpi;
await handlers.session_start({}, ctx);
assert.ok(colors.some(([role, text]) => role === "accent" && text === "󰁺 GPT-6.1 Sol"));
assert.ok(colors.some(([role, text]) => role === "mdCode" && text === " 󰧑 25%"));
ctx.getContextUsage = () => undefined;
assert.ok(editor.right().includes(" 󰧑 ?%"));
ctx.getContextUsage = () => ({ percent: 0 });
assert.ok(editor.right().includes(" 󰧑 0%"));
ctx.getContextUsage = () => ({ percent: 24.6 });
assert.ok(colors.some(([role, text]) => role === "mdLink" && text === " 󱎫 ?%/?%"));
handlers.after_provider_response({
  headers: {
    "x-codex-primary-used-percent": "25",
    "x-codex-secondary-used-percent": "60",
  }
}, ctx);
assert.ok(editor.render(100)[1].endsWith("75%/40% "));
handlers.after_provider_response({ headers: { "x-codex-primary-used-percent": "bad" } }, ctx);
assert.ok(editor.render(100)[1].endsWith("75%/40% "));
editor.text = "x".repeat(60);
assert.ok(!editor.render(100)[1].includes("GPT-6.1 Sol"));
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
handlers.after_provider_response({ headers: {
  "x-codex-primary-used-percent": "100",
  "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3690),
  "x-codex-secondary-used-percent": "100",
  "x-codex-secondary-reset-after-seconds": "90",
} }, ctx);
assert.ok(editor.right().endsWith("1h2m/2m "));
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
    return {
      ok: true, json: async () => ({
        rate_limit: {
          primary_window: { used_percent: 12 }, secondary_window: { used_percent: 34 },
        }
      })
    };
  };
  await handlers.session_start({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("88%/66% "));
  globalThis.fetch = async () => ({ ok: true, json: async () => ({
    rate_limit: { primary_window: { used_percent: 100, reset_after_seconds: 90 },
      secondary_window: { used_percent: 100, reset_after_seconds: 93600 } },
  }) });
  await handlers.agent_end({}, ctx);
  assert.ok(editor.right().endsWith("2m/1d2h "));
  handlers.after_provider_response({ headers: { "x-codex-secondary-used-percent": "34" } }, ctx);
  globalThis.fetch = async () => ({
    ok: true, json: async () => ({
      rate_limit: {
        primary_window: { used_percent: 20 }, secondary_window: { used_percent: -1 },
      }
    })
  });
  await handlers.agent_end({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("80%/66% "));
  globalThis.fetch = async () => { throw new Error("offline"); };
  await handlers.agent_end({}, ctx);
  assert.ok(editor.render(100)[1].endsWith("80%/66% "));
} finally {
  globalThis.fetch = originalFetch;
}
git = { code: 0, stdout: '## feature/prompt...origin/feature/prompt\n M index.ts\nM  index.test.mjs\n' };
await handlers.agent_end({}, ctx);
assert.ok(editor.render(120)[1].endsWith("80%/66%  feature/prompt +12-12 "));
assert.ok(colors.some(([role, text]) => role === "warning" && text === " feature/prompt"));
git = { code: 0, stdout: '## feature/prompt\n' };
await handlers.agent_end({}, ctx);
assert.ok(editor.right().endsWith("80%/66%  feature/prompt "));
git = { code: 1, stdout: "" };
await handlers.agent_end({}, ctx);
assert.ok(editor.right().startsWith("󰁺 GPT-6.1 Sol"));
assert.equal(branchListeners.size, 1);
const [branchChanged] = branchListeners;
const previousRedraws = redraws;
git = { code: 0, stdout: "## idle-refresh\n" };
await branchChanged();
assert.equal(redraws, previousRedraws + 1);
assert.ok(editor.right().endsWith(" idle-refresh "));
handlers.session_shutdown();
assert.equal(branchListeners.size, 0);
delete ctx.model.name;
assert.ok(editor.right().startsWith("󰁺 gpt-6.1-sol"));
// Rendering is display-only: preserve other tools, the edit header and fallback output.
const original = {
  renderCall: () => "original header",
  renderResult: () => ({ render: () => ["original result"], invalidate() { } }),
};
assert.equal(resolveRenderer("write", () => original), original);
const renderer = resolveRenderer("edit", () => original);
assert.deepEqual(renderer.renderCall({ path: "index.ts" }, ctx.ui.theme).render(80).map(stripVTControlCharacters), ["edit index.ts"]);
const renderContext = { isError: false, args: { path: "index.ts" }, keyHint: () => "Ctrl+E to expand" };
const renderDiff = (diff, expanded = true, width = 80) => renderer.renderResult(
  { content: [], details: { diff } }, { expanded, isPartial: false }, ctx.ui.theme, renderContext,
).render(width).map(stripVTControlCharacters);
const bashRenderer = resolveRenderer("bash", () => original);
assert.equal(bashRenderer.renderCall, original.renderCall);
const renderBash = (text, expanded) => bashRenderer.renderResult(
  { content: [{ type: "text", text }] }, { expanded, isPartial: false }, ctx.ui.theme, renderContext,
).render(80);
assert.deepEqual(renderBash("plain", true), ["original result"]);
for (const expanded of [true, false]) {
  assert.deepEqual(renderBash("\x1b[2J\x1b[31mred\x1b[0m\x1b[10C\x07", expanded), ["", "red"]);
  assert.equal(wrappedInputs.at(-1), "\x1b[31mred\x1b[0m\x1b[0m");
}
assert.ok(renderBash("\x1b[31m" + "x".repeat(480), false).includes("… (1 earlier lines)"));
const codemodeRenderer = resolveRenderer("codemode", () => ({
  ...original,
  renderResult(result) {
    assert.deepEqual(result.content, []);
    assert.deepEqual(result.details.calls, ["git"]);
    const summary = new Container();
    summary.addChild({ render: () => ["git call"] });
    return summary;
  },
}));
for (const expanded of [true, false]) {
  const rendered = codemodeRenderer.renderResult({
    content: [
      { type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n" },
      { type: "text", text: "\x1b[2J\x1b[31mred\x1b[0m" },
    ],
    details: { calls: ["git"] },
  }, { expanded, isPartial: false }, ctx.ui.theme, renderContext).render(80);
  assert.deepEqual(rendered, ["git call", "", "red"]);
  assert.equal(wrappedInputs.at(-1), "\x1b[31mred\x1b[0m\x1b[0m");
}
const diff = " 1 same\n-2 old\n+2 new\n+3 extra\n 3 after\n   ...\n-9 gone";
const lines = renderDiff(diff);
assert.equal(highlights.at(-1).language, "typescript");
assert.ok(highlights.at(-1).code.includes("new\nextra"));
assert.ok(!lines.some((line) => /Before|After/.test(line)));
assert.match(lines[1], /2 │ old\s+│\s+2 │ new/);
assert.match(lines[2], /^│\s+│\s+│\s+3 │ extra/);
assert.ok(lines.every((line) => line.startsWith("│ ")));
assert.ok(colors.filter(([, text]) => text.includes("│")).every(([role]) => role === "dim"));
assert.match(lines[3], /3 │ after\s+│\s+4 │ after/);
assert.match(lines[5], /9 │ gone\s+│\s+│\s*$/);
assert.equal(colors.filter(([role, text]) => role === "warning" && text.trim() === "2").length, 2);
assert.ok(colors.some(([role, text]) => role === "toolDiffRemoved" && text.trim() === "9"));
assert.ok(colors.some(([role, text]) => role === "toolDiffAdded" && text.trim() === "3"));
assert.ok(wrappedInputs.some((text) => text.includes("\x1b[48;5;88m\x1b[36mgone")));
assert.ok(wrappedInputs.some((text) => text.includes("\x1b[48;5;28m\x1b[36mextra")));
assert.ok(!colors.some(([role, text]) => (role === "toolDiffRemoved" || role === "toolDiffAdded") && text.includes(" │ ")));
assert.match(renderDiff("-1 a\n-2 b\n+1 c\n 3 tail")[2], /3 │ tail\s+│\s+2 │ tail/);
bold.length = 0;
colors.length = 0;
wrappedInputs.length = 0;
assert.match(renderDiff("-1 const old = 1;\n+1 const next = 1;")[0], /1 │ const old = 1;\s+│\s+1 │ const next = 1;/);
assert.deepEqual(bold, []);
assert.ok(wrappedInputs.some((text) => text.includes("\x1b[48;5;88m\x1b[36mold\x1b[39m\x1b[49m")));
assert.ok(wrappedInputs.some((text) => text.includes("\x1b[48;5;28m\x1b[36mnext\x1b[39m\x1b[49m")));
assert.ok(!colors.some(([role, text]) => (role === "toolDiffRemoved" || role === "toolDiffAdded") && text.includes("const")));
assert.ok(wrappedInputs.every((text) => !/\x1b\[48;5;\d+m\x1b\[36mconst/.test(text)));
const styled = renderer.renderResult({ content: [], details: { diff } }, { expanded: true }, ctx.ui.theme, renderContext).render(80);
assert.ok(styled.every((line) => !/\x1b\[(?:4[0-8]|10[0-7])(?:;\d+)*m/.test(line)));
assert.ok(styled.every((line) => /\x1b\[49m * │ \x1b\[49m/.test(line)));
assert.ok(styled.every((line) => /\x1b\[49m *$/.test(line)));
assert.match(renderDiff("+1 inserted")[0], /^│\s+│\s+│\s+1 │ inserted/);
assert.match(renderDiff("-1 deleted")[0], /1 │ deleted\s+│\s+│\s*$/);
for (const width of [40, 41, 80, 120]) {
  const wrapped = renderDiff(`-1 ${"x".repeat(150)}\n+1 new\tvalue`, true, width);
  assert.ok(wrapped.length > 2);
  assert.ok(wrapped.every((line) => [...line].length <= width));
  assert.ok(!wrapped.join("\n").includes("\t"));
}
const largeDiff = Array.from({ length: 25 }, (_, i) => `+${i + 1} line`).join("\n");
assert.equal(renderDiff(largeDiff, true).length, 25);
assert.ok(renderDiff(largeDiff, false).at(-1).includes("5 more rows (Ctrl+E to expand)"));
assert.deepEqual(renderDiff(diff, true, 39), ["original result"]);
for (const [result, options, context] of [
  [{ content: [], details: {} }, {}, renderContext],
  [{ content: [], details: { diff } }, { isPartial: true }, renderContext],
  [{ content: [], details: { diff } }, {}, { ...renderContext, isError: true }],
]) {
  assert.deepEqual(renderer.renderResult(result, options, ctx.ui.theme, context).render(80), ["original result"]);
}
const withoutOriginal = resolveRenderer("edit", () => undefined);
assert.deepEqual(withoutOriginal.renderResult({ content: [{ type: "text", text: "failed" }] }, {}, ctx.ui.theme, renderContext).render(80), ["failed"]);
console.log("Prompt layout, quotas, mouse and side-by-side diff checks passed");
