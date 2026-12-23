import { homedir } from "node:os";
import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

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
  let fiveHour = "?";
  let sevenDay = "?";

  pi.on("after_provider_response", (event, ctx) => {
    if (ctx.model?.provider !== "openai-codex") return;
    for (const [header, set] of [
      ["x-codex-primary-used-percent", (value: string) => { fiveHour = value; }],
      ["x-codex-secondary-used-percent", (value: string) => { sevenDay = value; }],
    ] as const) {
      const raw = event.headers[header];
      if (raw == null || raw.trim() === "") continue;
      const used = Number(raw);
      if (Number.isFinite(used) && used >= 0 && used <= 100) set(String(Math.round(100 - used)));
    }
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
      const remaining = (used: unknown, previous: string) =>
        typeof used === "number" && Number.isFinite(used) && used >= 0 && used <= 100
          ? String(Math.round(100 - used)) : previous;
      fiveHour = remaining(data?.rate_limit?.primary_window?.used_percent, fiveHour);
      sevenDay = remaining(data?.rate_limit?.secondary_window?.used_percent, sevenDay);
    } catch {
      // Keep the last known quotas when authentication or the usage endpoint is unavailable.
    }
  };

  pi.on("agent_end", (_event, ctx) => refreshQuota(ctx));

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const home = homedir();
    const cwd = ctx.cwd === home ? "~" : ctx.cwd.startsWith(home + "/") ? "~" + ctx.cwd.slice(home.length) : ctx.cwd;
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new PromptEditor(tui, theme, keybindings);
      editor.setPaddingX(0);
      editor.left = () => `\x1b[33m\x1b[39m \x1b[34m${cwd}\x1b[39m \x1b[32m❯\x1b[39m `;
      editor.right = () => {
        const model = ctx.model?.id ?? "no-model";
        const quota = ctx.model?.provider === "openai-codex" ? ctx.ui.theme.fg("mdLink", ` · left ${fiveHour}%/${sevenDay}%`) : "";
        const percent = ctx.getContextUsage()?.percent;
        const context = ctx.ui.theme.fg("mdCode", ` · ctx ${percent == null ? "?" : Math.round(percent)}%`);
        return `${ctx.ui.theme.fg("accent", model)} ${ctx.ui.theme.fg("muted", pi.getThinkingLevel())}${context}${quota}`;
      };
      return editor;
    });
    ctx.ui.setFooter(() => ({
      render: () => [],
      invalidate() {},
    }));
    await refreshQuota(ctx);
  });
}
