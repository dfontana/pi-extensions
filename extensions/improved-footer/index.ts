/**
 * Improved Footer Extension
 *
 * Replaces pi's default footer with one that:
 * - Shows jj bookmark (jj:name) instead of git branch, with git fallback
 * - Uses OpenRouter's /api/v1/generation API for accurate cost tracking
 *   instead of pi's client-side estimation
 * - Shows 5-hour and weekly ChatGPT Codex usage in the TUI footer
 *
 * Footer layout mirrors pi's default exactly:
 *   Line 1: ~/cwd (jj:bookmark) • session-name
 *   Line 2: ↑tokens ↓tokens CHhit% $cost ctx%/window  model • thinking
 *   Line 3: Codex usage (when active) + extension statuses
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "child_process";
import { visibleWidth, truncateToWidth } from "@earendil-works/pi-tui";
import {
  cacheStats,
  formatCacheStat,
  formatContextStat,
  formatCostStat,
  formatTokens,
} from "../shared/usage-helpers.ts";
import {
  fetchCodexUsage,
  formatCodexUsage,
  getCodexAccountId,
  type CodexUsageSnapshot,
} from "./codex-usage.ts";

// ─── Jujutsu Bookmark Detection (async, activity-triggered) ───────────────

function execJj(args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("jj", ["--ignore-working-copy", ...args], { cwd, encoding: "utf8", timeout: 5000 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim());
    });
  });
}

async function detectJjRepo(cwd: string): Promise<boolean> {
  const result = await execJj(["root", "--quiet"], cwd);
  return result !== null;
}

async function resolveJjBookmark(cwd: string): Promise<string | null> {
  const result = await execJj(
    ["log", "-r", "ancestors(@) & bookmarks()", "-T", "local_bookmarks.map(|c| c.name())", "-n", "1", "--no-graph"],
    cwd,
  );
  if (result) {
    const bookmark = result.trim().split("\n")[0];
    if (bookmark) return `jj:${bookmark}`;
  }
  return "jj:??";
}

// ─── OpenRouter Cost Tracking ─────────────────────────────────────────────

interface CostState {
  /** OpenRouter API cost (more accurate than pi's estimate — fetched from /api/v1/generation) */
  orCost: number;
  /** pi's built-in cost for non-OpenRouter providers (accumulated from message_end events) */
  piCost: number;
  totalCacheDiscount: number;
  lastProvider: string;
  lastModel: string;
  /** Tracks OpenRouter gen-ids that have already been fetched */
  seenIds: Set<string>;
}

async function fetchGenerationCost(
  responseId: string,
  apiKey: string,
): Promise<{ totalCost: number; cacheDiscount: number; provider: string; model: string } | null> {
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/generation?id=${responseId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const data = json?.data;
    if (!data || typeof data.total_cost !== "number") return null;
    return {
      totalCost: data.total_cost ?? 0,
      cacheDiscount: data.cache_discount ?? 0,
      provider: data.provider_name ?? "",
      model: data.model ?? "",
    };
  } catch {
    return null;
  }
}

/**
 * Fetch OpenRouter's model catalog and build a slug → per-token-rate map.
 * `pricing.prompt`/`pricing.completion` are USD-per-token strings.
 */
async function fetchOpenRouterPricing(
  apiKey: string | null,
): Promise<Map<string, { prompt: number; completion: number }> | null> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch("https://openrouter.ai/api/v1/models", {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const json = await res.json();
    const data = json?.data;
    if (!Array.isArray(data)) return null;
    const map = new Map<string, { prompt: number; completion: number }>();
    for (const m of data) {
      const id = m?.id;
      const p = m?.pricing;
      if (typeof id === "string" && p) {
        const prompt = parseFloat(p.prompt);
        const completion = parseFloat(p.completion);
        if (Number.isFinite(prompt) && Number.isFinite(completion)) {
          map.set(id, { prompt, completion });
        }
      }
    }
    return map;
  } catch {
    return null;
  }
}

/** Format a USD-per-token rate as a per-million-token price (e.g. $15, $3.5, $0.27). */
function formatRate(perToken: number): string {
  const perM = perToken * 1_000_000;
  if (perM === 0) return "$0";
  if (perM >= 10) return `$${Math.round(perM)}`;
  if (perM >= 1) return `$${perM.toFixed(1)}`;
  return `$${perM.toFixed(2)}`;
}

async function getOpenRouterApiKey(ctx: ExtensionContext): Promise<string | null> {
  return (await ctx.modelRegistry.getApiKeyForProvider("openrouter")) ?? null;
}

// ─── Extension ────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  let costState: CostState = {
    orCost: 0,
    piCost: 0,
    totalCacheDiscount: 0,
    lastProvider: "",
    lastModel: "",
    seenIds: new Set(),
  };

  let openRouterApiKey: string | null = null;
  // OpenRouter per-token pricing (slug → rates), fetched once and cached for the process.
  let openRouterPricing: Map<string, { prompt: number; completion: number }> | null = null;
  let pricingFetchStarted = false;
  let footerTui: { requestRender: () => void } | null = null;
  let modelId = "";
  let thinkingLevel = "off";
  let codexUsage: CodexUsageSnapshot | undefined;
  let codexUsageModel: NonNullable<ExtensionContext["model"]> | undefined;
  let codexUsageGeneration = 0;
  let codexUsageLastFetchAt = 0;
  let codexUsageController: AbortController | undefined;
  let codexUsageTimer: ReturnType<typeof setInterval> | undefined;

  // ─── Cached token totals (updated incrementally on message_end) ─────────
  let cachedTotalInput = 0;
  let cachedTotalOutput = 0;
  let latestCacheHitRate: number | undefined;
  let hasCacheActivity = false;

  // ─── VCS state: jj bookmark (activity-triggered), git from FooterDataProvider ──
  let jjBookmark: string | null = null;
  let isJjRepo = false;
  let vcsCwd: string | null = null;

  function requestRender() {
    footerTui?.requestRender();
  }

  function usesCodexOAuth(ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>): boolean {
    try {
      return ctx.modelRegistry.isUsingOAuth(model);
    } catch {
      return false;
    }
  }

  function clearCodexUsage() {
    codexUsageController?.abort();
    codexUsageController = undefined;
    codexUsageLastFetchAt = 0;
    if (codexUsage) {
      codexUsage = undefined;
      requestRender();
    }
  }

  function stopCodexUsage(clearDisplay = true) {
    codexUsageGeneration++;
    if (codexUsageTimer) clearInterval(codexUsageTimer);
    codexUsageTimer = undefined;
    codexUsageController?.abort();
    codexUsageController = undefined;
    codexUsageModel = undefined;
    codexUsageLastFetchAt = 0;
    if (clearDisplay && codexUsage) {
      codexUsage = undefined;
      requestRender();
    }
  }

  async function refreshCodexUsage(
    ctx: ExtensionContext,
    model: NonNullable<ExtensionContext["model"]>,
    generation: number,
  ) {
    if (ctx.mode !== "tui" || model.provider !== "openai-codex" || generation !== codexUsageGeneration) return;
    if (!usesCodexOAuth(ctx, model)) {
      clearCodexUsage();
      return;
    }
    if (codexUsageController) return;
    const now = Date.now();
    if (now - codexUsageLastFetchAt < 10_000) return;
    codexUsageLastFetchAt = now;

    const controller = new AbortController();
    codexUsageController = controller;
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (generation !== codexUsageGeneration || controller.signal.aborted) return;
      if (!usesCodexOAuth(ctx, model)) {
        clearCodexUsage();
        return;
      }
      if (!auth.ok || !auth.apiKey) return;
      const accountId = getCodexAccountId(auth.apiKey);
      if (!accountId) return;
      const usage = await fetchCodexUsage(auth.apiKey, accountId, { signal: controller.signal });
      if (generation !== codexUsageGeneration || controller.signal.aborted) return;
      if (!usesCodexOAuth(ctx, model)) {
        clearCodexUsage();
        return;
      }
      if (!usage) return;
      codexUsage = usage;
      requestRender();
    } catch {
      // Usage is a best-effort footer detail; leave the last successful snapshot visible.
    } finally {
      if (codexUsageController === controller) codexUsageController = undefined;
    }
  }

  function syncCodexUsage(ctx: ExtensionContext, model: ExtensionContext["model"]) {
    if (ctx.mode !== "tui" || model?.provider !== "openai-codex") {
      stopCodexUsage();
      return;
    }
    if (codexUsageModel?.id === model.id && codexUsageTimer) return;
    stopCodexUsage(false);
    codexUsageModel = model;
    const generation = codexUsageGeneration;
    void refreshCodexUsage(ctx, model, generation);
    codexUsageTimer = setInterval(() => void refreshCodexUsage(ctx, model, generation), 60_000);
    codexUsageTimer.unref?.();
  }

  function ensureOpenRouterPricing(ctx: ExtensionContext) {
    if (openRouterPricing || pricingFetchStarted) return;
    pricingFetchStarted = true;
    void (async () => {
      if (!openRouterApiKey) openRouterApiKey = await getOpenRouterApiKey(ctx);
      const map = await fetchOpenRouterPricing(openRouterApiKey);
      if (map) {
        openRouterPricing = map;
        requestRender();
      } else {
        pricingFetchStarted = false; // allow a later retry
      }
    })();
  }

  function refreshJjBookmark() {
    if (!isJjRepo || !vcsCwd) return;
    void resolveJjBookmark(vcsCwd).then((value) => {
      if (value !== jjBookmark) {
        jjBookmark = value;
        requestRender();
      }
    });
  }

  // ─── Event: model changes ───────────────────────────────────────────────

  pi.on("model_select", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    modelId = event.model.id;
    syncCodexUsage(ctx, event.model);
    ensureOpenRouterPricing(ctx);
    requestRender();
  });

  pi.on("thinking_level_select", async (event, ctx) => {
    if (ctx.mode !== "tui") return;
    thinkingLevel = event.level;
    requestRender();
  });

  // ─── Event: track cost from responses (OpenRouter API or pi built-in) ───

  pi.on("message_end", async (event, ctx) => {
    if (ctx.mode !== "tui" || event.message.role !== "assistant") return;
    const provider = event.message.provider;
    if (provider === "openai-codex" && codexUsageModel) {
      void refreshCodexUsage(ctx, codexUsageModel, codexUsageGeneration);
    }

    // Incrementally accumulate token totals (avoids re-iterating all entries in render)
    cachedTotalInput += event.message.usage.input;
    cachedTotalOutput += event.message.usage.output;
    const cache = cacheStats(event.message.usage);
    latestCacheHitRate = cache.hitRate;
    hasCacheActivity ||= cache.hasActivity;

    // Refresh jj bookmark on activity (cheap: only fires when user is interacting)
    refreshJjBookmark();

    if (provider === "openrouter") {
      // OpenRouter: use generation API for accurate provider-agnostic cost
      const responseId = event.message.responseId;
      if (!responseId || !responseId.startsWith("gen-")) return;
      if (costState.seenIds.has(responseId)) return;
      costState.seenIds.add(responseId);

      if (!openRouterApiKey) {
        openRouterApiKey = await getOpenRouterApiKey(ctx);
      }
      if (!openRouterApiKey) return;

      const gen = await fetchGenerationCost(responseId, openRouterApiKey);
      if (!gen) return;

      costState.orCost += gen.totalCost;
      costState.totalCacheDiscount += gen.cacheDiscount;
      if (gen.provider) costState.lastProvider = gen.provider;
      if (gen.model) costState.lastModel = gen.model;
    } else {
      // Non-OpenRouter: use pi's built-in cost from usage
      costState.piCost += event.message.usage.cost.total;
      if (event.message.provider) costState.lastProvider = event.message.provider;
      if (event.message.model) costState.lastModel = event.message.model;
    }

    requestRender();
  });

  // ─── Session start: install custom footer ───────────────────────────────

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    // Reset state
    costState = { orCost: 0, piCost: 0, totalCacheDiscount: 0, lastProvider: "", lastModel: "", seenIds: new Set() };
    cachedTotalInput = 0;
    cachedTotalOutput = 0;
    latestCacheHitRate = undefined;
    hasCacheActivity = false;
    stopCodexUsage();
    modelId = ctx.model?.id ?? "";
    thinkingLevel = pi.getThinkingLevel();
    syncCodexUsage(ctx, ctx.model);
    vcsCwd = ctx.cwd;
    isJjRepo = await detectJjRepo(ctx.cwd);
    ensureOpenRouterPricing(ctx);

    // Backfill token totals from existing session entries (session restore)
    try {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "message" && entry.message.role === "assistant") {
          cachedTotalInput += entry.message.usage.input;
          cachedTotalOutput += entry.message.usage.output;
          const cache = cacheStats(entry.message.usage);
          latestCacheHitRate = cache.hitRate;
          hasCacheActivity ||= cache.hasActivity;
        }
      }
    } catch { /* session may not be loaded yet */ }

    // Fire initial jj bookmark lookup
    refreshJjBookmark();

    let unsubBranchChange: (() => void) | null = null;

    ctx.ui.setFooter((tui, theme, footerData) => {
      footerTui = tui;

      // Subscribe to git branch changes from FooterDataProvider (file-watcher based)
      unsubBranchChange = footerData.onBranchChange(() => requestRender());

      return {
        invalidate() {},
        dispose() {
          footerTui = null;
          unsubBranchChange?.();
          unsubBranchChange = null;
        },
        render(width: number): string[] {
          // ── Context usage ──
          const contextUsage = ctx.getContextUsage();
          const contextWindow = contextUsage?.contextWindow ?? 0;
          const contextPercentValue = contextUsage?.percent ?? 0;

          // ── Line 1: CWD + VCS + session name ──
          let pwd = ctx.sessionManager.getCwd();
          const home = process.env.HOME || process.env.USERPROFILE;
          if (home && pwd.startsWith(home)) {
            pwd = `~${pwd.slice(home.length)}`;
          }
          // jj repos: use our async bookmark; git repos: use FooterDataProvider's watcher
          const vcsInfo = isJjRepo ? jjBookmark : footerData.getGitBranch();
          if (vcsInfo) {
            pwd = `${pwd} (${vcsInfo})`;
          }
          const sessionName = ctx.sessionManager.getSessionName();
          if (sessionName) {
            pwd = `${pwd} • ${sessionName}`;
          }
          const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

          // ── Line 2: Token stats + cost + context % | right-aligned model ──
          const statsParts: string[] = [];
          if (cachedTotalInput) statsParts.push(`↑${formatTokens(cachedTotalInput)}`);
          if (cachedTotalOutput) statsParts.push(`↓${formatTokens(cachedTotalOutput)}`);
          const cacheStat = formatCacheStat({ hitRate: latestCacheHitRate, hasActivity: hasCacheActivity });
          if (cacheStat) statsParts.push(cacheStat);

          const costStat = formatCostStat(costState.orCost + costState.piCost);
          if (costStat) statsParts.push(costStat);

          // Context percentage with color
          const contextPercentDisplay = formatContextStat(contextUsage?.percent, contextWindow);

          if (contextPercentValue > 90) {
            statsParts.push(theme.fg("error", contextPercentDisplay));
          } else if (contextPercentValue > 70) {
            statsParts.push(theme.fg("warning", contextPercentDisplay));
          } else {
            statsParts.push(contextPercentDisplay);
          }

          const statsLeft = statsParts.join(" ");

          // Model + per-token rate + thinking on the right
          const mId = modelId || ctx.model?.id || "no-model";
          const rate = openRouterPricing?.get(mId);
          const modelLabel = rate
            ? `${mId} ${formatRate(rate.prompt)}/${formatRate(rate.completion)}`
            : mId;
          let rightSide = modelLabel;
          if (ctx.model?.reasoning) {
            const tl = thinkingLevel || "off";
            rightSide = tl === "off" ? `${modelLabel} • thinking off` : `${modelLabel} • ${tl}`;
          }

          const statsLine2 = theme.fg("dim", padBetween(statsLeft, rightSide, width));

          const lines = [pwdLine, statsLine2];

          // ── Line 3: Codex usage + extension statuses ──
          const statusParts: string[] = [];
          if (codexUsage) {
            const remaining = [codexUsage.fiveHour, codexUsage.weekly]
              .filter((window): window is NonNullable<typeof window> => !!window)
              .map((window) => 100 - window.usedPercent);
            const lowestRemaining = Math.min(...remaining);
            const color = lowestRemaining <= 5 ? "error" : lowestRemaining <= 20 ? "warning" : "dim";
            statusParts.push(theme.fg(color, formatCodexUsage(codexUsage)));
          }
          const extensionStatuses = footerData.getExtensionStatuses();
          const sortedStatuses = Array.from(extensionStatuses.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim());
          statusParts.push(...sortedStatuses);
          if (statusParts.length > 0) {
            lines.push(truncateToWidth(statusParts.join(" "), width, theme.fg("dim", "...")));
          }

          return lines;
        },
      };
    });
  });

  // ─── Cleanup ────────────────────────────────────────────────────────────

  pi.on("session_shutdown", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    stopCodexUsage();
    vcsCwd = null;
    isJjRepo = false;
    jjBookmark = null;
    ctx.ui.setFooter(undefined);
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Lay out left-aligned and right-aligned text, truncating the right side if needed. */
function padBetween(left: string, right: string, width: number): string {
  const lw = visibleWidth(left);
  const rw = visibleWidth(right);
  if (lw + 2 + rw <= width) {
    return left + " ".repeat(width - lw - rw) + right;
  }
  // Not enough room for both — show left, truncate right
  const available = width - lw - 2;
  if (available > 0) {
    const truncRight = truncateToWidth(right, available, "");
    const trw = visibleWidth(truncRight);
    return left + " ".repeat(width - lw - trw) + truncRight;
  }
  return truncateToWidth(left, width, "...");
}
