import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { diffWordsWithSpace } from "diff";
import { CustomEditor, getAgentDir, getLanguageFromPath, highlightCode, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text, sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

type DiffRow = { left: string; right: string; removed?: boolean; added?: boolean };

function splitDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  let delta = 0;
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push({ left: removed[i] ?? "", right: added[i] ?? "", removed: i < removed.length, added: i < added.length });
    }
    delta += added.length - removed.length;
    removed = [];
    added = [];
  };
  for (const line of diff.split("\n")) {
    const match = /^([ +\-])(\s*\d+) (.*)$/.exec(line);
    if (match?.[1] === "-") {
      if (added.length) flush();
      removed.push(`${match[2]} ${match[3]}`);
    } else if (match?.[1] === "+") {
      added.push(`${match[2]} ${match[3]}`);
    } else {
      flush();
      if (match) {
        const number = String(Number(match[2]) + delta).padStart(match[2].length);
        rows.push({ left: `${match[2]} ${match[3]}`, right: `${number} ${match[3]}` });
      } else {
        rows.push({ left: line, right: line });
      }
    }
  }
  flush();
  return rows;
}

class PromptEditor extends CustomEditor {
  left = () => "";
  right = () => "";
  private prefixWidth = 0;
  private autocompleteStartRow = Infinity;

  render(width: number): string[] {
    const prefix = truncateToWidth(this.left(), Math.max(0, width - 2), "");
    this.prefixWidth = visibleWidth(prefix);
    const borderColor = this.borderColor;
    this.borderColor = (text) => borderColor(text.replaceAll("─", " "));
    let lines: string[];
    try {
      lines = super.render(Math.max(1, width - this.prefixWidth));
    } finally {
      this.borderColor = borderColor;
    }
    // shortcut: Pi's internal row count locates the menu; revisit if its editor layout changes.
    this.autocompleteStartRow = (this as unknown as { renderedVisibleLineCount: number }).renderedVisibleLineCount + 2;
    const indent = " ".repeat(this.prefixWidth);
    const result = lines.map((line, index) => index >= this.autocompleteStartRow ? line : (index === 1 ? prefix : indent) + line);
    if (result.length > 1) {
      const right = this.right();
      const inputWidth = visibleWidth(result[1].trimEnd());
      const rightColumn = width - visibleWidth(right);
      if (rightColumn > inputWidth) {
        result[1] = sliceByColumn(result[1], 0, rightColumn) + right;
      }
    }
    return result;
  }

  handleMouse(event: Parameters<CustomEditor["handleMouse"]>[0]) {
    return super.handleMouse({
      ...event,
      x: event.y >= this.autocompleteStartRow ? event.x : event.x - this.prefixWidth,
      width: Math.max(1, event.width - this.prefixWidth),
    });
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerToolRenderer((name, next) => {
    const original = next();
    if (name === "bash" || name === "codemode") return {
      ...original,
      renderResult(result, options, theme, context) {
        const fallback = () => original?.renderResult?.(result, options, theme, context);
        const codemode = name === "codemode";
        if ((codemode && options.isPartial) || result.content.some((block) => block.type !== "text")) return fallback();
        const blocks = result.content.map((block) => block.type === "text" ? block.text : "");
        if (codemode && /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/.test(blocks[0] ?? "")) blocks.shift();
        const output = blocks.join("\n");
        const sgr = /^\x1b\[[\d;:]*m$/;
        const parts = output.split(/(\x1b\[[\d;:]*m)/);
        if (parts.length === 1) return fallback();
        // Forward SGR only; shell output must not control the terminal.
        const colored = parts.map((part) => sgr.test(part) ? part : stripVTControlCharacters(part)
          .replace(/\r\n?/g, "\n").replaceAll("\t", "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")).join("").trimEnd();
        const preview = {
          render(width: number) {
            const lines = wrapTextWithAnsi(colored + "\x1b[0m", Math.max(1, width));
            if (options.expanded || lines.length <= 5) return ["", ...lines];
            const hint = (direction: string) => theme.fg("muted", truncateToWidth(`… (${lines.length - 5} ${direction} lines)`, width));
            return codemode ? ["", ...lines.slice(0, 5), hint("more")] : ["", hint("earlier"), ...lines.slice(-5)];
          },
          invalidate() {},
        };
        if (!codemode) return preview;
        const summary = original?.renderResult?.({ ...result, content: [] }, options, theme, context);
        if (!(summary instanceof Container)) return fallback();
        summary.addChild(preview);
        if (!options.expanded) {
          const path = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
          if (path) summary.addChild(new Text(theme.fg("muted", `Full output: ${stripVTControlCharacters(path).replace(/[\x00-\x1f\x7f-\x9f]/g, "")}`), 0, 0));
        }
        return summary;
      },
    };
    if (name !== "edit") return original;
    return {
      ...original,
      renderCall(args, theme) {
        // Pi's edit call renderer includes a unified preview; the result owns the only diff.
        const { path, file_path } = (args ?? {}) as { path?: unknown; file_path?: unknown };
        const file = path ?? file_path;
        const label = typeof file === "string" ? stripVTControlCharacters(file).replace(/[\x00-\x1f\x7f-\x9f]/g, "") : "";
        return new Text(`${theme.fg("toolTitle", theme.bold("edit"))}${label ? ` ${label}` : ""}`, 0, 0);
      },
      renderResult(result, options, theme, context) {
        const diff = (result.details as { diff?: string } | undefined)?.diff;
        const fallback = () => original?.renderResult?.(result, options, theme, context)
          ?? new Text(result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"), 0, 0);
        if (context.isError || options.isPartial || typeof diff !== "string" || !diff) return fallback();
        const rows = splitDiff(diff);
        const path = (context.args as { path?: string } | undefined)?.path;
        const language = path ? getLanguageFromPath(path) : undefined;
        const code = (text: string) => text.replace(/^\s*\d+ /, "").replaceAll("\t", "    ");
        const highlightedLeft = highlightCode(rows.map((row) => code(row.left)).join("\n"), language);
        const highlightedRight = highlightCode(rows.map((row) => code(row.right)).join("\n"), language);
        return {
          invalidate() {},
          render(width: number) {
            if (width < 40) return fallback().render(width);
            const leftWidth = Math.floor((width - 5) / 2);
            const rightWidth = width - 5 - leftWidth;
            const cell = (text: string, columns: number) => {
              const clipped = truncateToWidth(text, columns);
              return clipped + "\x1b[49m" + " ".repeat(Math.max(0, columns - visibleWidth(clipped)));
            };
            const numberWidth = Math.min(leftWidth - 4, rows.reduce((width, row) => Math.max(width,
              /^\s*(\d+) /.exec(row.left)?.[1].length ?? 0,
              /^\s*(\d+) /.exec(row.right)?.[1].length ?? 0), 2));
            const gutterWidth = numberWidth + 3;
            const lines: string[] = [];
            for (const [index, row] of (options.expanded ? rows : rows.slice(0, 20)).entries()) {
              const leftNumber = /^\s*(\d+) /.exec(row.left);
              const rightNumber = /^\s*(\d+) /.exec(row.right);
              let leftText = highlightedLeft[index] ?? "";
              let rightText = highlightedRight[index] ?? "";
              if (row.removed || row.added) {
                const changes = diffWordsWithSpace(code(row.left), code(row.right));
                const overlay = (highlighted: string, added: boolean) => {
                  let column = 0;
                  return changes.filter((part) => added ? !part.removed : !part.added).map((part) => {
                    const start = column;
                    column += visibleWidth(part.value);
                    const text = sliceByColumn(highlighted, start, column);
                    return (added ? part.added : part.removed)
                      ? `\x1b[48;5;${added ? 28 : 88}m${text}\x1b[49m`
                      : text;
                  }).join("");
                };
                leftText = overlay(leftText, false);
                rightText = overlay(rightText, true);
              }
              const left = wrapTextWithAnsi(leftText, leftWidth - gutterWidth);
              const right = wrapTextWithAnsi(rightText, rightWidth - gutterWidth);
              const panel = (text: string, columns: number, number: string, changed: boolean | undefined, added: boolean) => {
                const gutter = theme.fg(changed ? (row.added && row.removed ? "warning" : added ? "toolDiffAdded" : "toolDiffRemoved") : "muted", number.slice(-numberWidth).padStart(numberWidth))
                  + theme.fg("dim", " │ ");
                const content = theme.fg("toolDiffContext", cell(text, columns - gutterWidth));
                return "\x1b[49m" + gutter + content;
              };
              for (let i = 0; i < Math.max(left.length, right.length); i++) {
                lines.push(theme.fg("dim", "│ ") + panel(left[i] ?? "", leftWidth, i === 0 ? leftNumber?.[1] ?? "" : "", row.removed, false)
                  + theme.fg("dim", " │ ")
                  + panel(right[i] ?? "", rightWidth, i === 0 ? rightNumber?.[1] ?? "" : "", row.added, true));
              }
            }
            if (!options.expanded && rows.length > 20) {
              lines.push(truncateToWidth(theme.fg("muted", `… ${rows.length - 20} more rows (${context.keyHint("app.tools.expand", "to expand")})`), width));
            }
            return lines;
          },
        };
      },
    };
  });

  let publishStatus: (() => void) | undefined;
  const quotas = {
    primary: { remaining: "?", resetAt: 0 },
    secondary: { remaining: "?", resetAt: 0 },
  };
  const windows = ["primary", "secondary"] as const;
  const updateQuota = (quota: typeof quotas.primary, used: unknown, resetAt: unknown, resetAfter: unknown) => {
    if (typeof used === "number" && Number.isFinite(used) && used >= 0 && used <= 100) {
      quota.remaining = String(Math.round(100 - used));
    }
    if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > 0) {
      quota.resetAt = resetAt * 1000;
    } else if (typeof resetAfter === "number" && Number.isFinite(resetAfter) && resetAfter >= 0) {
      quota.resetAt = Date.now() + resetAfter * 1000;
    }
  };
  const formatQuota = ({ remaining, resetAt }: typeof quotas.primary) => {
    const minutes = Math.ceil((resetAt - Date.now()) / 60_000);
    if (remaining !== "0" || minutes <= 0) return `${remaining}%`;
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes / 60) % 24;
    const mins = minutes % 60;
    if (days) return `${days}d${hours ? `${hours}h` : ""}`;
    return `${hours ? `${hours}h` : ""}${mins ? `${mins}m` : ""}`;
  };

  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== "openai-codex") return;
    for (const window of windows) {
      const number = (suffix: string) => Number(event.headers[`x-codex-${window}-${suffix}`]?.trim() || NaN);
      updateQuota(quotas[window], number("used-percent"), number("reset-at"), number("reset-after-seconds"));
    }
    publishStatus?.();
  });

  const refreshQuota = async (ctx: ExtensionContext) => {
    const model = ctx.model;
    if (model?.provider !== "openai-codex" || ctx.mode !== "tui") return;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok || !auth.apiKey) return;
      const payload = JSON.parse(Buffer.from(auth.apiKey.split(".")[1] ?? "", "base64url").toString("utf8"));
      const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
      if (typeof accountId !== "string" || !accountId) return;
      const base = (auth.baseUrl ?? model.baseUrl).replace(/\/+$/, "");
      const response = await fetch(`${base}/wham/usage`, {
        headers: { ...auth.headers, Authorization: `Bearer ${auth.apiKey}`, "chatgpt-account-id": accountId },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return;
      const data = await response.json();
      for (const window of windows) {
        const usage = data?.rate_limit?.[`${window}_window`];
        updateQuota(quotas[window], usage?.used_percent, usage?.reset_at, usage?.reset_after_seconds);
      }
    } catch {
      // Keep the last known quotas when authentication or the usage endpoint is unavailable.
    }
  };

  let gitBranch = "";
  let gitChanges = "";
  const refreshGit = async (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    gitBranch = gitChanges = "";
    try {
      const { code, stdout } = await pi.exec("git", ["status", "--porcelain=v1", "--branch", "--untracked-files=no"], { cwd: ctx.cwd, timeout: 2000 });
      if (code !== 0) return;
      const [header, ...changes] = stdout.trimEnd().split("\n");
      if (!header.startsWith("## ")) return;
      const branch = header.slice(3).replace(/^(?:No commits yet on |Initial commit on )/, "").split("...")[0];
      gitBranch = ` ${branch === "HEAD (no branch)" ? "detached HEAD" : branch}`;
      if (!changes.length) return;
      const base = /^## (?:No commits yet on |Initial commit on )/.test(header) ? "--cached" : "HEAD";
      const diff = await pi.exec("git", ["diff", "--numstat", "--no-ext-diff", "--no-textconv", base, "--"], { cwd: ctx.cwd, timeout: 2000 });
      if (diff.code !== 0) return;
      let added = 0;
      let removed = 0;
      for (const line of diff.stdout.split("\n")) {
        const counts = /^(\d+)\t(\d+)\t/.exec(line);
        if (!counts) continue;
        added += Number(counts[1]);
        removed += Number(counts[2]);
      }
      if (added || removed) gitChanges = ` ${ctx.ui.theme.fg("toolDiffAdded", `+${added}`)}${ctx.ui.theme.fg("toolDiffRemoved", `-${removed}`)}`;
    } catch {
      // Git may be unavailable.
    }
  };

  const refreshStatus = async (ctx: ExtensionContext) => {
    await Promise.all([refreshQuota(ctx), refreshGit(ctx)]);
    publishStatus?.();
  };
  let unwatchBranch: (() => void) | undefined;
  pi.on("agent_end", (_event, ctx) => refreshStatus(ctx));
  pi.on("model_select", () => { publishStatus?.(); });
  pi.on("thinking_level_select", () => { publishStatus?.(); });
  pi.on("session_shutdown", () => {
    unwatchBranch?.();
    unwatchBranch = publishStatus = undefined;
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const publishRightPrompt = await readFile(join(getAgentDir(), "settings.json"), "utf8")
      .then((text) => JSON.parse(text)?.mpi?.rightPrompt === "osc")
      .catch(() => false);
    const home = homedir();
    const cwd = ctx.cwd === home ? "~" : ctx.cwd.startsWith(home + "/") ? "~" + ctx.cwd.slice(home.length) : ctx.cwd;
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new PromptEditor(tui, theme, keybindings);
      editor.setPaddingX(0);
      editor.left = () => `\x1b[33m\x1b[39m \x1b[34m${cwd}\x1b[39m \x1b[32m\x1b[39m `;
      let lastPublished: string | undefined;
      editor.right = () => {
        const model = ctx.model?.name ?? ctx.model?.id ?? "no-model";
        const thinking = { off: "󰂎", minimal: "󰁺", low: "󰁼", medium: "󰁾", high: "󰂀", xhigh: "󰂂", max: "󰁹" }[pi.getThinkingLevel()];
        const quota = ctx.model?.provider === "openai-codex" ? ctx.ui.theme.fg("mdLink", ` 󱎫 ${formatQuota(quotas.primary)}/${formatQuota(quotas.secondary)}`) : "";
        const percent = ctx.getContextUsage()?.percent;
        const context = ctx.ui.theme.fg("mdCode", ` 󰧑 ${percent == null ? "?" : Math.round(percent)}%`);
        const git = gitBranch ? ` ${ctx.ui.theme.fg("warning", gitBranch)}${gitChanges}` : "";
        const prompt = `${ctx.ui.theme.fg("accent", `${thinking} ${model}`)}${context}${quota}${git} `;
        if (!publishRightPrompt) return prompt;
        if (prompt !== lastPublished) {
          lastPublished = prompt;
          const userVar = (name: string, value: string) => `\x1b]1337;SetUserVar=${name}=${Buffer.from(value).toString("base64")}\x07`;
          process.stdout.write(userVar("right_status", prompt) + userVar("right_status_timestamp", String(Math.floor(Date.now() / 1000))));
        }
        return "";
      };
      publishStatus = () => {
        if (publishRightPrompt) editor.right();
        else tui.requestRender();
      };
      return editor;
    });
    unwatchBranch?.();
    ctx.ui.setFooter((_tui, _theme, footerData) => {
      unwatchBranch = footerData.onBranchChange(async () => {
        await refreshGit(ctx);
        publishStatus?.();
      });
      return { render: () => [], invalidate() {} };
    });
    await refreshStatus(ctx);
  });
}
