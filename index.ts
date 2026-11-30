/**
 * pi-loop：Pi 自我迭代扩展
 *
 * 把模型自然结束改写成下一轮，直到外部停止或预算到期。
 * 命令：/loop [时长] [目标]、/loop-off、/loop-off-now。
 * 用户可见行为见 README.md；设计契约见 AGENTS.md。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import { Box, Text } from "@earendil-works/pi-tui";

const STATUS_KEY = "pi-loop";
const ENTRY_TYPE = "pi-loop-state";
const TICK_TYPE = "pi-loop-tick";

const DEFAULT_GOAL = "持续推进当前项目：完成或改进当前最高价值的未完成工作，并自行验证结果。";
const ERROR_BACKOFF_START_MS = 5_000;
const ERROR_BACKOFF_MAX_MS = 60_000;
const RESTART_MIN_DELAY_MS = 1_000;
const RESTART_MAX_DELAY_MS = 30_000;
const SESSION_RESUME_DELAY_MS = 1_500;
const WATCHDOG_INTERVAL_MS = 15_000;

/** 时间预算单位与范围：时长写在目标之前，可组合成 1h30m 这类写法 */
const BUDGET_UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const DURATION_TOKEN = /^(?:\d+(?:\.\d+)?[smhd])+$/i;
const DURATION_PART = /(\d+(?:\.\d+)?)([smhd])/gi;
const MIN_BUDGET_MS = 1_000;
const MAX_BUDGET_MS = 365 * 24 * 60 * 60 * 1_000;
/** 剩余时间进入这个范围后状态栏变黄 */
const BUDGET_WARN_MS = 10 * 60 * 1_000;

/** 状态栏上下文占用阈值（%）：低于 SHOW 不显示，达到 WARN 变黄，达到 ERROR 变红 */
const CONTEXT_SHOW_PERCENT = 50;
const CONTEXT_WARN_PERCENT = 80;
const CONTEXT_ERROR_PERCENT = 92;

/**
 * 限流与配额类错误不是超限：退避重试即可。
 * 超限特征复用宿主的 isContextOverflow，升级宿主即可继承服务商文案。
 */
const NON_OVERFLOW_PATTERNS = [
  /rate limit/i,
  /too many requests/i,
  /throttl/i,
  /quota/i,
  /billing/i,
];

type LoopPhase = "off" | "running" | "stopping";
type TickOutcome = "completed" | "aborted" | "error" | "interrupted" | "overflow" | undefined;

/** 写入 pi-loop-state 的会话记录。 */
interface PersistedState {
  phase: LoopPhase;
  goal: string;
  iteration: number;
  /** 时间预算截止时间（epoch 毫秒）；未设置预算时省略 */
  deadline?: number;
  /** 时间预算总时长（毫秒），用于状态栏与收尾提示 */
  budgetMs?: number;
}

interface TickDetails {
  iteration: number;
  goal: string;
  stallStreak: number;
  /** 普通迭代轮或时间预算收尾轮 */
  kind?: "iteration" | "report";
}

interface LoopArgs {
  goal: string;
  budgetMs?: number;
  /** 第一个词像时长但超出范围或为零：拒绝执行，不静默当成目标 */
  invalidBudget?: string;
}

/** 注入到会话的自定义消息。 */
interface TickMessage {
  customType: string;
  content: string;
  display: boolean;
  details: TickDetails;
}

type Theme = ExtensionContext["ui"]["theme"];
type SessionEntry = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number];

interface ContinueResult {
  continue: true;
  entries: [
    {
      type: "custom_message";
      customType: string;
      content: string;
      display: boolean;
      details: TickDetails;
    },
  ];
}

/** 把消息内容转成纯文本，兼容字符串与文本块。 */
function toText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        const typed = block as { type?: string; text?: string } | undefined;
        return typed?.type === "text" ? (typed.text ?? "") : "[non-text]";
      })
      .join("");
  }
  return "";
}

// === 时长与参数 ===

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 把毫秒格式化成状态栏用的短时长。 */
function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 把毫秒格式化成预算与剩余时间：2h、1h30m、90m、45s。 */
function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  if (minutes > 0) return `${minutes}m`;
  return `${totalSeconds}s`;
}

/** 剩余时间向上取整到秒：刚激活的 2h 显示为 2h，而不是 1h59m。 */
function formatRemaining(ms: number): string {
  return formatDurationMs(Math.max(0, Math.ceil(ms / 1000) * 1000));
}

/** 解析单个时长词：1h30m、90m、1.5h；超出范围返回 undefined。 */
function parseDurationToken(token: string): number | undefined {
  let total = 0;
  for (const match of token.matchAll(DURATION_PART)) {
    const value = Number(match[1]);
    const unit = BUDGET_UNITS[match[2].toLowerCase()];
    if (!Number.isFinite(value) || unit === undefined) return undefined;
    total += value * unit;
  }
  if (!Number.isFinite(total) || total < MIN_BUDGET_MS || total > MAX_BUDGET_MS) {
    return undefined;
  }
  return Math.round(total);
}

/** 拆分 /loop 参数：第一个词识别为时长时消费掉，其余是目标。 */
function parseLoopArgs(raw: string): LoopArgs {
  const trimmed = raw.trim();
  if (!trimmed) return { goal: "" };
  const [first, ...rest] = trimmed.split(/\s+/);
  if (!DURATION_TOKEN.test(first)) return { goal: trimmed };
  const parsed = parseDurationToken(first);
  if (parsed === undefined) return { goal: "", invalidBudget: first };
  return { goal: rest.join(" "), budgetMs: parsed };
}

export default function piLoop(pi: ExtensionAPI): void {
  // === 状态 ===
  // 进程内变量只是缓存；持久化字段见 PersistedState。
  let phase: LoopPhase = "off";
  let goal = DEFAULT_GOAL;
  let iteration = 0;
  let stallStreak = 0;
  /** 本轮是否调用过工具：决定迭代是否真实 */
  let usedToolThisRound = false;
  /** 本轮顶层工具调用次数（嵌套调用计入所属顶层调用，不重复计数） */
  let roundToolCalls = 0;
  /** 本轮顶层工具调用失败次数 */
  let roundToolErrors = 0;
  /** 本轮顶层工具累计执行耗时（毫秒）；宿主未记录耗时的调用不计入 */
  let roundToolMs = 0;
  /** 上一轮调用了工具但全部失败：独立于「零工具调用的停滞」 */
  let lastRoundAllFailed = false;
  /** 最近一次失败的模型响应：结算事件只带 outcome，超限判定需要整条消息 */
  let lastError: AssistantMessage | undefined;
  /** 上下文占用百分比：getContextUsage 会重建会话投影，只在必要时刷新 */
  let contextPercent: number | null = null;
  /** 本次会话累计花费（美元），costIsEstimate 为真表示含目录估算，不是供应商账单 */
  let totalCost = 0;
  let costIsEstimate = false;
  /** 时间预算截止时间（epoch 毫秒）；未设置预算时为空 */
  let deadline: number | undefined;
  /** 时间预算总时长（毫秒），仅用于展示 */
  let budgetMs: number | undefined;
  /** 已请求收尾报告：报告轮结算后停止循环 */
  let wrapUpRequested = false;
  /** 预算到期提示只发一次 */
  let budgetNotified = false;
  /** 宿主 overflow 恢复失败的原因：说明宿主本轮已放弃，本地不再重复压缩 */
  let hostOverflowFailure: string | undefined;
  /** 连续上下文超限次数：压缩成功后再次超限说明恢复无效，直接停止 */
  let overflowErrorStreak = 0;
  /** 已请求压缩恢复，等待 agent_settled 执行；期间禁止一切重新点火 */
  let overflowRecoveryPending = false;
  /** 压缩恢复代号：停止、重新激活、恢复会话时递增，使旧压缩回调失效 */
  let overflowRecoveryToken = 0;
  /** 本轮迭代指令是否已注入：决定是否评估停滞 */
  let tickInjected = false;
  // 四道点火机制可能同时命中，以下标志保证同一时刻只有一次点火
  /** 已结束运行但循环仍在激活：等待重新点火 */
  let restartArmed = false;
  let errorBackoffMs = 0;
  let restartDelayMs = 0;
  /** 当前是否有运行在执行（乐观置位，避免看门狗重复点火） */
  let runActive = false;
  /** 压缩会重写历史、前缀缓存必然失效：借压缩后的第一次请求清理旧迭代指令 */
  let trimTicksAfterCompact = false;
  let disposed = false;
  let pendingRestart: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;

  // === 时间预算 ===
  /** 截止时间是否已到；未设置预算时永远为假。 */
  function budgetExpired(): boolean {
    return deadline !== undefined && Date.now() >= deadline;
  }

  /** 清空预算与收尾标记。 */
  function clearBudget(): void {
    deadline = undefined;
    budgetMs = undefined;
    wrapUpRequested = false;
    budgetNotified = false;
  }

  /** 设置预算并从当前时刻计时；再次 /loop 的规则见 README。 */
  function setBudget(ms: number): void {
    budgetMs = ms;
    deadline = Date.now() + ms;
    wrapUpRequested = false;
    budgetNotified = false;
  }

  // === 上下文与花费 ===
  /** 判断错误消息是否为上下文超限：特征库用宿主的，本地只额外排除限流与配额类错误。 */
  function isOverflowError(ctx: ExtensionContext, message: AssistantMessage | undefined): boolean {
    if (!message) return false;
    const text = message.errorMessage ?? "";
    if (NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text))) return false;
    // 传 contextWindow 才能识别静默溢出：供应商不报错，但用量已越过窗口
    return isContextOverflow(message, ctx.model?.contextWindow);
  }

  /** 取错误文本首行并限长，用于通知与停止原因。 */
  function summarizeError(text: string): string {
    const line = text.split("\n")[0]?.trim() ?? "";
    return line.length > 120 ? `${line.slice(0, 120)}…` : line || "未知错误";
  }

  /** 刷新上下文占用：getContextUsage 会重建会话投影，只在轮次开始、消息结束、压缩后调用。 */
  function refreshContextUsage(ctx: ExtensionContext): void {
    try {
      contextPercent = ctx.getContextUsage()?.percent ?? null;
    } catch {
      contextPercent = null;
    }
  }

  /** 累计花费：任一响应缺 totalFromProvider 就标为估算，与宿主「全部来自供应商才算真实」一致。 */
  function addCost(usage: AssistantMessage["usage"]): void {
    const total = usage?.cost?.total;
    if (typeof total !== "number" || !Number.isFinite(total)) return;
    totalCost += total;
    if (usage.cost.totalFromProvider !== true) costIsEstimate = true;
  }

  // === 持久化与显示 ===
  /** 递增代号，使进行中的压缩回调失效。 */
  function invalidateOverflowRecovery(): void {
    overflowRecoveryToken += 1;
    overflowRecoveryPending = false;
  }

  /** 识别本扩展注入的自定义消息。 */
  function isTick(message: unknown): boolean {
    const candidate = message as { role?: string; customType?: string } | undefined;
    return candidate?.role === "custom" && candidate.customType === TICK_TYPE;
  }

  /** 写入会话状态。 */
  function persist(): void {
    const state: PersistedState = { phase, goal, iteration, deadline, budgetMs };
    pi.appendEntry(ENTRY_TYPE, state);
  }

  // === 状态栏 ===
  /** 时间预算段：到点后显示「预算到期」。 */
  function budgetStatus(theme: Theme): string | undefined {
    if (deadline === undefined) return undefined;
    const remaining = deadline - Date.now();
    const text = remaining > 0 ? `剩 ${formatRemaining(remaining)}` : "预算到期";
    return theme.fg(remaining > BUDGET_WARN_MS ? "dim" : "warning", text);
  }

  /** 上下文段：低于阈值的占用不占位。 */
  function contextStatus(theme: Theme): string | undefined {
    if (contextPercent === null || contextPercent < CONTEXT_SHOW_PERCENT) return undefined;
    const color =
      contextPercent >= CONTEXT_ERROR_PERCENT
        ? "error"
        : contextPercent >= CONTEXT_WARN_PERCENT
          ? "warning"
          : "dim";
    return theme.fg(color, `ctx ${Math.round(contextPercent)}%`);
  }

  /** 工具段：只统计顶层调用，耗时满 1 s 才显示。 */
  function toolsStatus(theme: Theme): string | undefined {
    if (roundToolCalls === 0) return undefined;
    let tools = `工具 ${roundToolCalls} 次`;
    if (roundToolErrors > 0) tools += ` ${roundToolErrors} 失败`;
    if (roundToolMs >= 1000) tools += ` ${formatDuration(roundToolMs)}`;
    return theme.fg("dim", tools);
  }

  /** 花费段：小于 0.1 美元保留三位，避免显示为 0.00。 */
  function costStatus(theme: Theme): string | undefined {
    if (totalCost <= 0) return undefined;
    const amount = totalCost < 0.1 ? totalCost.toFixed(3) : totalCost.toFixed(2);
    return theme.fg("dim", `${costIsEstimate ? "~" : ""}$${amount}`);
  }

  /** 状态标记：等待点火、停滞、工具全失败。 */
  function statusFlags(theme: Theme): string {
    return (
      (restartArmed ? theme.fg("accent", " ↻") : "") +
      (stallStreak > 0 ? theme.fg("warning", " ⚠") : "") +
      (lastRoundAllFailed ? theme.fg("error", " ✗") : "")
    );
  }

  /** 重绘底部状态栏：先决定状态，再按优先级拼段。 */
  function updateStatus(ctx: ExtensionContext): void {
    const theme = ctx.ui.theme;
    if (phase === "off") {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }

    const label = theme.fg("accent", "∞ loop") + theme.fg("dim", ` #${iteration}`);
    if (phase === "stopping") {
      ctx.ui.setStatus(STATUS_KEY, label + theme.fg("warning", " 停止中…"));
      return;
    }
    // 收尾轮只显示一个状态：这一轮的目标是写报告，不是继续推进
    if (wrapUpRequested) {
      ctx.ui.setStatus(STATUS_KEY, label + theme.fg("warning", " 报告收尾中…"));
      return;
    }
    // 段顺序即优先级：窄终端截断时先丢右侧的花费与工具统计
    const segments = [
      budgetStatus(theme),
      contextStatus(theme),
      toolsStatus(theme),
      costStatus(theme),
    ].filter((segment): segment is string => segment !== undefined);
    const activity = segments.length > 0 ? ` · ${segments.join(theme.fg("dim", " · "))}` : "";
    ctx.ui.setStatus(STATUS_KEY, label + activity + statusFlags(theme));
  }

  /** 普通迭代指令：五条规则、预算剩余与长期目标。 */
  function buildTickContent(outcome: TickOutcome, prevAllFailed: boolean): string {
    const lines = [
      `[PI-LOOP ACTIVE] 第 ${iteration} 轮自我迭代：这是一个不会自行停止的外部循环。`,
      "",
      "1. 立即开始当前最高价值的下一步工作并直接动手；不征求许可、不复述计划、不以提问结束。",
      "2. 本轮必须有真实产出（文件修改、命令执行、验证结果），纯文字回复不算迭代。",
      "3. 完成后自行验证（测试、构建、运行），简短记录结果和新发现，然后继续下一轮。",
      "4. 当前目标完成后，主动寻找下一个更高价值的改进点继续推进。",
      "5. 循环只由外部指令 /loop-off、/loop-off-now 或时间预算结束；不自行收尾，也不询问是否继续。",
      "",
    ];
    if (deadline !== undefined) {
      lines.push(`时间预算剩余 ${formatRemaining(deadline - Date.now())}，到点会自动收尾。`, "");
    }
    lines.push(`长期目标：${goal}`);
    if (stallStreak > 0) {
      lines.push("", `⚠ 最近连续 ${stallStreak} 轮没有工具调用，本轮必须执行真实动作。`);
    }
    if (prevAllFailed) {
      lines.push("", "⚠ 上一轮工具调用全部失败：先查看错误输出定位原因，修复后再继续推进目标。");
    }
    if (outcome === "error") {
      lines.push("", "⚠ 上一轮模型请求出错：先诊断原因并规避该错误，再继续推进目标。");
    }
    if (outcome === "interrupted") {
      lines.push("", "⚠ 上一轮被外部中断（循环并未关闭）：从中断处继续，不等待确认。");
    }
    if (outcome === "overflow") {
      lines.push(
        "",
        "⚠ 上一轮因上下文超限中断：会话已自动压缩，直接从中断处继续，不重复已完成的工作。",
      );
    }
    return lines.join("\n");
  }

  // === 会话恢复 ===
  /** 清空一轮的运行缓存；重新激活与会话恢复共用。 */
  function resetRoundRuntime(): void {
    cancelRestart();
    invalidateOverflowRecovery();
    errorBackoffMs = 0;
    restartDelayMs = 0;
    overflowErrorStreak = 0;
    stallStreak = 0;
    usedToolThisRound = false;
    roundToolCalls = 0;
    roundToolErrors = 0;
    roundToolMs = 0;
    lastRoundAllFailed = false;
    tickInjected = false;
    lastError = undefined;
    hostOverflowFailure = undefined;
  }

  /** 回到无会话状态；会话切换不继承旧循环。 */
  function resetRuntimeState(): void {
    resetRoundRuntime();
    trimTicksAfterCompact = false;
    runActive = false;
    phase = "off";
    goal = DEFAULT_GOAL;
    iteration = 0;
    clearBudget();
  }

  /** 还原预算字段；不合法或缺失时返回空。 */
  function readBudgetState(state: Partial<PersistedState> | undefined): {
    deadline?: number;
    budgetMs?: number;
  } {
    const deadline =
      typeof state?.deadline === "number" && Number.isFinite(state.deadline)
        ? state.deadline
        : undefined;
    const budgetMs =
      typeof state?.budgetMs === "number" && Number.isFinite(state.budgetMs) && state.budgetMs > 0
        ? state.budgetMs
        : undefined;
    return deadline === undefined ? {} : { deadline, budgetMs };
  }

  /** 读最后一条 pi-loop-state；无记录时保持无状态。 */
  function restorePersistedState(entries: readonly SessionEntry[]): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const state = entry.data as Partial<PersistedState> | undefined;
      phase = state?.phase ?? "off";
      goal = state?.goal?.trim() ? state.goal : DEFAULT_GOAL;
      iteration = typeof state?.iteration === "number" ? state.iteration : 0;
      const budget = readBudgetState(state);
      deadline = budget.deadline;
      budgetMs = budget.budgetMs;
      if (phase === "off" || deadline === undefined) clearBudget();
      break;
    }
  }

  /** 用历史中的助手响应回填累计花费。 */
  function backfillCost(entries: readonly SessionEntry[]): void {
    totalCost = 0;
    costIsEstimate = false;
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const message = entry.message as { role?: string; usage?: AssistantMessage["usage"] };
      if (message?.role === "assistant" && message.usage) addCost(message.usage);
    }
  }

  /** 恢复后的运行中循环：提示剩余预算，延迟点火。 */
  function resumeRestoredLoop(ctx: ExtensionContext): void {
    if (phase !== "running") return;
    const budgetNote =
      deadline !== undefined ? `，剩 ${formatRemaining(deadline - Date.now())}` : "";
    ctx.ui.notify(`pi-loop 已恢复（第 ${iteration} 轮${budgetNote}）；/loop-off 停止`, "info");
    fireRestart(ctx, undefined, SESSION_RESUME_DELAY_MS);
  }

  /** 每 15 s 刷新状态栏；已激活但空闲时补一次点火。 */
  function startWatchdog(ctx: ExtensionContext): void {
    if (watchdog !== undefined) clearInterval(watchdog);
    watchdog = setInterval(() => {
      if (disposed || phase === "off") return;
      updateStatus(ctx);
      if (phase !== "running" || runActive || restartArmed || overflowRecoveryPending) return;
      fireRestart(ctx, "interrupted", 0);
    }, WATCHDOG_INTERVAL_MS);
  }

  // === 轮次与报告 ===
  /** 开始新一轮：推进计数、更新停滞统计，并返回本轮注入内容。 */
  function beginRound(
    ctx: ExtensionContext,
    outcome: TickOutcome,
    evaluateStall: boolean,
  ): TickMessage {
    iteration += 1;
    restartArmed = false;
    // 新的一轮开始前，上下文一定被重新请求过：刷新占用并清除上一轮的宿主压缩失败标记
    refreshContextUsage(ctx);
    hostOverflowFailure = undefined;
    // 全失败与零调用是两种不同情况：前者不动 stallStreak，只单独提示
    const prevAllFailed = evaluateStall && roundToolCalls > 0 && roundToolErrors === roundToolCalls;
    if (evaluateStall) {
      if (usedToolThisRound) stallStreak = 0;
      else stallStreak += 1;
    }
    lastRoundAllFailed = prevAllFailed;
    usedToolThisRound = false;
    roundToolCalls = 0;
    roundToolErrors = 0;
    roundToolMs = 0;
    tickInjected = true;
    persist();
    return {
      customType: TICK_TYPE,
      content: buildTickContent(outcome, prevAllFailed),
      display: true,
      details: { iteration, goal, stallStreak, kind: "iteration" },
    };
  }

  /** 收尾轮：只汇总事实，不开启新工作。 */
  function buildReportContent(): string {
    const budget = budgetMs !== undefined ? formatDurationMs(budgetMs) : "已到期";
    return [
      `[PI-LOOP TIME BUDGET] 时间预算（${budget}，共 ${iteration} 轮）已用完，循环即将停止。`,
      "",
      "1. 不再开始新的工作，不再修改文件或执行命令。",
      "2. 直接写一份简短的收尾报告，只写事实：",
      "   - 本次预算内完成的工作（关键文件、命令、验证结果）。",
      "   - 未完成的事项与发现的问题。",
      "   - 建议的下一步。",
      "3. 未执行的检查必须说明未执行，不声称未验证的结果。",
      "",
      `长期目标：${goal}`,
    ].join("\n");
  }

  /** 标记收尾并提示一次；下一次结算由调用方停止循环。 */
  function requestFinalReport(ctx: ExtensionContext): TickMessage {
    wrapUpRequested = true;
    if (!budgetNotified) {
      budgetNotified = true;
      const budget = budgetMs !== undefined ? formatDurationMs(budgetMs) : "已到期";
      ctx.ui.notify(`pi-loop：时间预算已用完（${budget}），正在生成收尾报告…`, "warning");
    }
    return {
      customType: TICK_TYPE,
      content: buildReportContent(),
      display: true,
      details: { iteration, goal, stallStreak, kind: "report" },
    };
  }

  // === 结算动作 ===
  /** 手动停止：在最后一个结算点完成停止。 */
  function finishStopping(ctx: ExtensionContext): void {
    const rounds = iteration;
    const budgetNote = budgetMs !== undefined ? `，预算 ${formatDurationMs(budgetMs)}` : "";
    phase = "off";
    cancelRestart();
    clearBudget();
    updateStatus(ctx);
    persist();
    ctx.ui.notify(`pi-loop 已在里程碑处停止（共 ${rounds} 轮${budgetNote}）`, "info");
  }

  /** 收尾轮结算：报告写完或失败后停止。 */
  function finishReportRound(ctx: ExtensionContext, outcome: TickOutcome): void {
    stopLoop(
      ctx,
      outcome === "completed" ? "预算到点，收尾报告已生成" : "预算到点，收尾报告未完成",
    );
  }

  /** 预算到点：上下文超限则停止，否则返回收尾指令。 */
  function budgetTick(ctx: ExtensionContext, outcome: TickOutcome): TickMessage | undefined {
    errorBackoffMs = 0;
    if (outcome === "error" && isOverflowError(ctx, lastError)) {
      stopLoop(ctx, "预算到点，上下文超限，未生成收尾报告");
      return undefined;
    }
    return requestFinalReport(ctx);
  }

  /** 上下文超限：排队压缩恢复；已失败或重复超限则停止。 */
  function handleOverflow(ctx: ExtensionContext): void {
    errorBackoffMs = 0;
    // 宿主本轮已经压缩过且失败：再压缩只会重复失败，带上宿主的失败原因直接停止
    if (hostOverflowFailure !== undefined) {
      stopLoop(ctx, `上下文超限且压缩失败：${summarizeError(hostOverflowFailure)}`);
      return;
    }
    // 恢复还没开始的重复超限不重复计数：让本次结算照常触发已排队的压缩
    if (!overflowRecoveryPending) overflowErrorStreak += 1;
    if (overflowErrorStreak > 1) {
      stopLoop(ctx, `上下文超限且压缩后仍未恢复：${summarizeError(lastError?.errorMessage ?? "")}`);
      return;
    }
    overflowRecoveryPending = true;
    runActive = true;
    updateStatus(ctx);
  }

  /** 请求出错：指数退避；退避跨过截止时间时改为收尾。 */
  async function backoffThenReport(ctx: ExtensionContext): Promise<TickMessage | undefined> {
    errorBackoffMs =
      errorBackoffMs === 0
        ? ERROR_BACKOFF_START_MS
        : Math.min(errorBackoffMs * 2, ERROR_BACKOFF_MAX_MS);
    await sleep(errorBackoffMs);
    if (phase !== "running") return undefined;
    return budgetExpired() ? requestFinalReport(ctx) : undefined;
  }

  /** 出错结算：超限走压缩，其余退避；返回继续结果或进入下一轮。 */
  async function handleErrorSettle(
    ctx: ExtensionContext,
  ): Promise<ContinueResult | "next" | undefined> {
    if (isOverflowError(ctx, lastError)) {
      handleOverflow(ctx);
      return undefined;
    }
    const report = await backoffThenReport(ctx);
    if (phase !== "running") return undefined;
    return report ? continueWith(ctx, report) : "next";
  }

  /** 正常完成：清除超限恢复标记。 */
  function clearOverflowState(): void {
    errorBackoffMs = 0;
    overflowErrorStreak = 0;
    overflowRecoveryPending = false;
    hostOverflowFailure = undefined;
  }

  /** 把注入指令作为继续请求返回。 */
  function continueWith(ctx: ExtensionContext, tick: TickMessage): ContinueResult {
    runActive = true;
    updateStatus(ctx);
    return {
      continue: true as const,
      entries: [{ type: "custom_message" as const, ...tick }],
    };
  }

  // === 点火与停止 ===
  /** 取消待执行的点火，并清除等待标记。 */
  function cancelRestart(): void {
    if (pendingRestart !== undefined) {
      clearTimeout(pendingRestart);
      pendingRestart = undefined;
    }
    restartArmed = false;
  }

  /**
   * 运行已结束或尚未开始：安排一次点火。
   * 预算与空闲状态在回调触发时检查，因为延迟期间两者都可能变化。
   */
  function fireRestart(ctx: ExtensionContext, outcome: TickOutcome, delayMs: number): void {
    if (disposed || phase !== "running" || pendingRestart !== undefined) return;
    restartArmed = true;
    runActive = true; // 乐观置位，避免看门狗重复点火
    updateStatus(ctx);
    pendingRestart = setTimeout(() => {
      pendingRestart = undefined;
      if (disposed || phase !== "running") {
        restartArmed = false;
        if (!disposed) updateStatus(ctx);
        return;
      }
      // 用户输入优先：退避期间用户已开始新运行或有排队消息时本轮不点火，
      // 否则迭代指令会以 steer 插进用户的运行；用户运行结束时会在结算点自然续上
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        restartArmed = false;
        runActive = !ctx.isIdle();
        updateStatus(ctx);
        return;
      }
      const finalReport = budgetExpired();
      const tick = finalReport ? requestFinalReport(ctx) : beginRound(ctx, outcome, false);
      if (finalReport) restartArmed = false;
      runActive = true;
      updateStatus(ctx);
      pi.sendMessage(tick, { triggerTurn: true });
    }, delayMs);
  }

  /** 停止循环并清空预算；通知文案先算好，再清状态。 */
  function stopLoop(ctx: ExtensionContext, reason: string): void {
    phase = "off";
    cancelRestart();
    invalidateOverflowRecovery();
    const span = budgetMs !== undefined ? `，预算 ${formatDurationMs(budgetMs)}` : "";
    clearBudget();
    updateStatus(ctx);
    persist();
    ctx.ui.notify(`pi-loop 已停止（完成 ${iteration} 轮${span}）：${reason}`, "info");
  }

  /**
   * 上下文超限恢复：压缩成功即续跑，失败则停止。
   * 超限时重试只会让上下文更长，因此不注入迭代指令，也不退避。
   */
  function startOverflowRecovery(ctx: ExtensionContext): void {
    const token = ++overflowRecoveryToken;
    overflowRecoveryPending = true;
    runActive = true;
    updateStatus(ctx);
    ctx.ui.notify("pi-loop：上下文超限，正在压缩会话后自动继续…", "warning");
    try {
      ctx.compact({
        onComplete: () => {
          if (token !== overflowRecoveryToken) return;
          overflowRecoveryPending = false;
          runActive = false;
          if (disposed || phase === "off") return;
          if (phase === "stopping") {
            stopLoop(ctx, "上下文超限恢复完成");
            return;
          }
          fireRestart(ctx, "overflow", RESTART_MIN_DELAY_MS);
        },
        onError: (error) => {
          if (token !== overflowRecoveryToken) return;
          overflowRecoveryPending = false;
          runActive = false;
          if (disposed || phase !== "running") return;
          stopLoop(ctx, `上下文超限且压缩失败：${summarizeError(error.message)}`);
        },
      });
    } catch (error) {
      // 压缩无法启动时不能把 pending 留在原处：看门狗会让位，循环将永远停摆
      if (token !== overflowRecoveryToken) return;
      overflowRecoveryPending = false;
      runActive = false;
      if (disposed || phase !== "running") return;
      stopLoop(
        ctx,
        `上下文超限且压缩无法启动：${summarizeError(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  // === 终端显示 ===
  // 折叠为一行；展开后显示全文。报告轮用警告色区分。

  pi.registerMessageRenderer(TICK_TYPE, (message, { expanded, outputPad }, theme) => {
    const details = message.details as TickDetails | undefined;
    const isReport = details?.kind === "report";
    const suffix =
      !isReport && details && details.stallStreak > 0 ? `（已停滞 ${details.stallStreak} 轮）` : "";
    let label =
      theme.fg("accent", "∞ loop") +
      theme.fg("dim", ` #${details?.iteration ?? 0} `) +
      (isReport ? theme.fg("warning", "收尾指令") : theme.fg("muted", `自我迭代${suffix}`));
    if (expanded) {
      label += "\n" + theme.fg("text", toText(message.content));
    }
    const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(label, 0, 0));
    return box;
  });

  // === 命令 ===
  /** 已运行时只更新目标或预算，不新起点火。 */
  function notifyLoopRunning(
    ctx: ExtensionContext,
    requestedGoal: boolean,
    requestedBudget: number | undefined,
  ): void {
    const budgetNote =
      requestedBudget !== undefined ? `，时间预算 ${formatDurationMs(requestedBudget)}` : "";
    ctx.ui.notify(
      requestedGoal
        ? `pi-loop 目标已更新：${goal}${budgetNote}`
        : `pi-loop 已在运行（第 ${iteration} 轮）${budgetNote}`,
      "info",
    );
  }

  /** 激活：空闲立即起一轮，运行中等待本轮结束接管。 */
  function activateLoop(ctx: ExtensionContext): void {
    if (!ctx.isIdle()) {
      const budgetNote = budgetMs !== undefined ? `，时间预算 ${formatDurationMs(budgetMs)}` : "";
      const timing = budgetMs !== undefined ? "（从现在计时）" : "";
      ctx.ui.notify(`pi-loop 已激活，将在本轮结束时接管${budgetNote}${timing}：${goal}`, "info");
      return;
    }

    const tick = beginRound(ctx, undefined, false);
    runActive = true;
    updateStatus(ctx);
    pi.sendMessage(tick, { triggerTurn: true });
    const budgetNote = budgetMs !== undefined ? `，时间预算 ${formatDurationMs(budgetMs)}` : "";
    const budgetHint =
      budgetMs !== undefined ? "\n时间预算从激活时计时，到点后自动收尾并报告。" : "";
    ctx.ui.notify(
      `pi-loop 已激活（第 ${iteration} 轮${budgetNote}）：${goal}${budgetHint}\n停止：/loop-off（里程碑）、/loop-off-now（立即）`,
      "info",
    );
  }

  pi.registerCommand("loop", {
    description: "持续自我迭代，可设时间预算（如 /loop 2h 目标）",
    handler: async (args, ctx) => {
      const parsed = parseLoopArgs(args);
      // 非法时长直接返回，不改变循环状态
      if (parsed.invalidBudget !== undefined) {
        ctx.ui.notify(
          `pi-loop：时长「${parsed.invalidBudget}」无效。改用 30m、2h 或 1h30m，范围 1 s 到 365 d。`,
          "error",
        );
        return;
      }

      const requestedGoal = parsed.goal.trim();
      if (requestedGoal) goal = requestedGoal;
      const requestedBudget = parsed.budgetMs;

      const activeBefore = phase === "running";
      const wasRunning = activeBefore && !restartArmed;
      phase = "running";
      errorBackoffMs = 0;

      if (requestedBudget !== undefined) {
        setBudget(requestedBudget);
      } else if (!activeBefore) {
        // 运行中不带时长时保留预算，避免更新目标时误清除
        clearBudget();
      }

      if (!wasRunning) resetRoundRuntime();
      updateStatus(ctx);
      persist();

      if (wasRunning) {
        notifyLoopRunning(ctx, Boolean(requestedGoal), requestedBudget);
        return;
      }
      activateLoop(ctx);
    },
  });

  pi.registerCommand("loop-off", {
    description: "在下一个里程碑（当前轮自然结束）停止循环",
    handler: async (_args, ctx) => {
      if (phase === "off") {
        ctx.ui.notify("pi-loop 当前未激活", "info");
        return;
      }
      if (ctx.isIdle()) {
        stopLoop(ctx, "当前空闲");
        return;
      }
      phase = "stopping";
      cancelRestart();
      updateStatus(ctx);
      persist();
      ctx.ui.notify(`pi-loop 将在本轮里程碑处停止（当前第 ${iteration} 轮）`, "warning");
    },
  });

  pi.registerCommand("loop-off-now", {
    description: "立即中止当前运行并停止循环",
    handler: async (_args, ctx) => {
      if (phase === "off") {
        ctx.ui.notify("pi-loop 当前未激活", "info");
        return;
      }
      const streaming = !ctx.isIdle();
      phase = "off";
      cancelRestart();
      invalidateOverflowRecovery();
      clearBudget();
      updateStatus(ctx);
      persist();
      if (streaming) ctx.abort();
      ctx.ui.notify(`pi-loop 已立即停止（已完成 ${iteration} 轮）`, "warning");
    },
  });

  // === 事件 ===

  pi.on("agent_start", async () => {
    // 运行真正开始：清除等待标记，退避归零
    runActive = true;
    restartArmed = false;
    restartDelayMs = 0;
  });

  // 本轮是否真的调用过工具（纯文字回复不算迭代）
  pi.on("tool_execution_start", async (event) => {
    usedToolThisRound = true;
    // 嵌套调用（codemode 等工具内部发起）的耗时已含在其顶层调用中，不重复统计
    if (!event.parentToolCallId) roundToolCalls += 1;
  });

  // 记录顶层工具的执行结果：只用于状态栏与下一轮提示，不参与 stallStreak 判定，
  // 因为调试时运行失败的测试或构建同样是有效动作
  pi.on("tool_execution_end", async (event, ctx) => {
    if (event.parentToolCallId) return;
    if (typeof event.durationMs === "number") roundToolMs += event.durationMs;
    if (event.isError) roundToolErrors += 1;
    if (phase !== "off") updateStatus(ctx);
  });

  // 宿主的压缩事件带 reason 与 willRetry：用它区分「阈值压缩」「宿主自己的超限恢复」与本地发起的压缩
  pi.on("session_compact", async (event, ctx) => {
    trimTicksAfterCompact = true;
    refreshContextUsage(ctx);
    if (event.reason === "overflow" && !overflowRecoveryPending) {
      const retried = event.willRetry ? "并重试本轮" : "";
      ctx.ui.notify(`pi-loop：宿主已自动压缩上下文${retried}`, "info");
    }
    if (phase !== "off") updateStatus(ctx);
  });

  // 宿主自己的超限恢复失败：本轮已经压缩过且放弃了，本地再压缩一次只会重复失败
  pi.on("session_compact_failed", async (event, ctx) => {
    if (event.reason !== "overflow" || event.aborted) return;
    if (overflowRecoveryPending) return; // 本地发起的压缩由 startOverflowRecovery 的 onError 处理
    hostOverflowFailure = event.errorMessage ?? "宿主压缩失败";
    if (phase !== "off") updateStatus(ctx);
  });

  // 记录最近一次失败的模型响应（超限判定需要整条消息），并累计花费与上下文占用
  pi.on("message_end", async (event, ctx) => {
    if (event.message.role !== "assistant") return;
    lastError = event.message.stopReason === "error" ? event.message : undefined;
    addCost(event.message.usage);
    refreshContextUsage(ctx);
    if (phase !== "off") updateStatus(ctx);
  });

  // 历史只追加：删除中间消息会让前缀缓存失效。清理时机见 AGENTS.md。
  pi.on("context", async (event) => {
    const ticks = event.messages.filter(isTick);
    if (ticks.length === 0) return;

    if (phase === "off") {
      trimTicksAfterCompact = false;
      return { messages: event.messages.filter((message) => !isTick(message)) };
    }

    // 压缩改写历史后缓存本就要重建，此时清理旧指令不产生额外代价
    if (!trimTicksAfterCompact) return;
    trimTicksAfterCompact = false;
    const keep = ticks[ticks.length - 1];
    return { messages: event.messages.filter((message) => !isTick(message) || message === keep) };
  });

  // 结算点：先处理停止与预算，再决定是否继续下一轮
  pi.on("agent_before_settle", async (event, ctx) => {
    if (phase === "off") return;
    if (phase === "stopping") return finishStopping(ctx);
    if (wrapUpRequested) return finishReportRound(ctx, event.outcome);
    if (event.outcome === "aborted") return;

    if (budgetExpired()) {
      const report = budgetTick(ctx, event.outcome);
      return report ? continueWith(ctx, report) : undefined;
    }

    if (event.outcome === "error") {
      const result = await handleErrorSettle(ctx);
      if (result !== "next") return result;
    } else {
      clearOverflowState();
    }

    return continueWith(
      ctx,
      beginRound(ctx, event.outcome === "error" ? "error" : undefined, tickInjected),
    );
  });

  // 运行彻底结束：预算、压缩恢复、退避点火三条路径
  pi.on("agent_settled", async (_event, ctx) => {
    runActive = false;
    if (disposed) return;
    if (phase === "stopping") {
      // 运行期间执行了 /loop-off：这是最后一个结算点，在这里收尾
      stopLoop(ctx, "当前轮结束");
      return;
    }
    if (phase !== "running") return;
    // 收尾轮已结束或被中断：不再重发报告
    if (wrapUpRequested) {
      stopLoop(ctx, "预算到点，收尾报告未完成");
      return;
    }
    if (overflowRecoveryPending) {
      // 预算已到点就不再压缩：压缩只为继续迭代，而循环已经要收尾了
      if (budgetExpired()) {
        overflowRecoveryPending = false;
        stopLoop(ctx, "预算到点，上下文超限，未生成收尾报告");
        return;
      }
      // 上一步已判定上下文超限：先压缩再续跑，压缩期间禁止其他点火
      startOverflowRecovery(ctx);
      return;
    }
    const delay = restartDelayMs <= 0 ? RESTART_MIN_DELAY_MS : restartDelayMs;
    restartDelayMs = Math.min(Math.max(delay * 2, RESTART_MIN_DELAY_MS), RESTART_MAX_DELAY_MS);
    fireRestart(ctx, "interrupted", delay);
  });

  // 恢复会话：先停掉旧会话的定时器与压缩回调，再读最后一条记录
  pi.on("session_start", async (_event, ctx) => {
    const entries = ctx.sessionManager.getEntries();
    resetRuntimeState();
    restorePersistedState(entries);
    backfillCost(entries);
    refreshContextUsage(ctx);

    // 停止状态恢复后如果已经空闲，没有下一次结算点，直接在这里完成停止
    if (phase === "stopping" && ctx.isIdle()) {
      stopLoop(ctx, "当前空闲");
    }
    updateStatus(ctx);
    resumeRestoredLoop(ctx);
    startWatchdog(ctx);
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    cancelRestart();
    invalidateOverflowRecovery();
    if (watchdog !== undefined) {
      clearInterval(watchdog);
      watchdog = undefined;
    }
  });
}
