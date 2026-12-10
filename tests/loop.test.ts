import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import piLoop from "../index";

const NOW = 1_750_000_000_000;

type Handler = (event: any, ctx: any) => any;
interface CommandDef {
  description: string;
  handler: (args: string, ctx: any) => Promise<void>;
}

interface Harness {
  handlers: Map<string, Handler>;
  commands: Map<string, CommandDef>;
  sent: any[];
  entries: any[];
  notices: { message: string; type?: string }[];
  theme: {
    fg: (color: string, text: string) => string;
    bg: (color: string, text: string) => string;
  };
  renderer: any;
  ctx: any;
  getStatus(): string | undefined;
  setIdle(value: boolean): void;
  setSessionEntries(value: any[]): void;
  setContextEntries(value: any[]): void;
  setModelRegistry(value: any): void;
  shutdown(): Promise<void>;
}

function createHarness(): Harness {
  let idle = true;
  let status: string | undefined;
  let sessionEntries: any[] = [];
  let contextEntries: any[] = [];
  let renderer: any;
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, CommandDef>();
  const sent: any[] = [];
  const entries: any[] = [];
  const notices: { message: string; type?: string }[] = [];

  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
  };
  const ctx: any = {
    ui: {
      theme,
      setStatus(_key: string, value: string | undefined) {
        status = value;
      },
      notify(message: string, type?: string) {
        notices.push({ message, type });
      },
    },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ percent: 12 }),
    model: { provider: "faux", id: "faux-1", contextWindow: 200_000 },
    compact() {},
    abort() {
      idle = true;
    },
    sessionManager: {
      getEntries: () => sessionEntries,
      buildContextEntries: () => contextEntries,
    },
    modelRegistry: {
      getAvailable: () => [],
      getModelsOfType: () => [],
      complete: async () => {
        throw new Error("测试未定义 complete");
      },
      classify: async () => {
        throw new Error("测试未定义 classify");
      },
    },
  };
  const pi: any = {
    registerMessageRenderer(_type: string, fn: any) {
      renderer = fn;
    },
    registerCommand(name: string, def: CommandDef) {
      commands.set(name, def);
    },
    on(name: string, fn: Handler) {
      handlers.set(name, fn);
    },
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage(message: any) {
      sent.push(message);
      idle = false;
    },
  };
  piLoop(pi);

  return {
    handlers,
    commands,
    sent,
    entries,
    notices,
    theme,
    renderer,
    ctx,
    getStatus: () => status,
    setIdle(value: boolean) {
      idle = value;
    },
    setSessionEntries(value: any[]) {
      sessionEntries = value;
    },
    setContextEntries(value: any[]) {
      contextEntries = value;
    },
    setModelRegistry(value: any) {
      ctx.modelRegistry = value;
    },
    async shutdown() {
      await handlers.get("session_shutdown")?.({}, ctx);
    },
  };
}

let harness: Harness | undefined;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterEach(async () => {
  await harness?.shutdown();
  harness = undefined;
  jest.useRealTimers();
});

const loop = (args: string) => harness!.commands.get("loop")!.handler(args, harness!.ctx);
const offNow = () => harness!.commands.get("loop-off-now")!.handler("", harness!.ctx);
const off = () => harness!.commands.get("loop-off")!.handler("", harness!.ctx);
const handler = (name: string) => harness!.handlers.get(name)!;
async function beforeSettle(outcome: string): Promise<any> {
  return handler("agent_before_settle")({ outcome, entries: [] }, harness!.ctx);
}

describe("时间预算", () => {
  test("激活时解析目标与时长", async () => {
    harness = createHarness();
    await loop("2h 优化性能");
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0].content).toContain("优化性能");
    expect(harness.sent[0].content).toContain("时间预算剩余 2h");
    expect(harness.getStatus()).toContain("剩 2h");
  });

  test("组合时长与非法时长", async () => {
    harness = createHarness();
    await loop("1h30m 打磨");
    expect(harness.getStatus()).toContain("剩 1h30m");
    await offNow();

    const before = harness.sent.length;
    await loop("0s 优化");
    expect(harness.sent).toHaveLength(before);
    expect(harness.notices.at(-1)?.type).toBe("error");
    expect(harness.notices.at(-1)?.message).toContain("无效");
  });

  test("未到点的结算继续下一轮", async () => {
    harness = createHarness();
    await loop("2h 目标");
    const next = await beforeSettle("completed");
    expect(next?.continue).toBe(true);
    expect(next?.entries[0].details.kind).toBe("iteration");
    expect(harness.getStatus()).toContain("#2");
  });

  test("出错退避后继续；退避跨过截止时间改收尾", async () => {
    harness = createHarness();
    await loop("2h 目标");

    const first = beforeSettle("error");
    jest.advanceTimersByTime(5_000);
    const tick = await first;
    expect(tick?.entries[0].details.kind).toBe("iteration");

    jest.setSystemTime(NOW + 2 * 60 * 60 * 1000);
    const second = beforeSettle("error");
    jest.advanceTimersByTime(10_000);
    const report = await second;
    expect(report?.entries[0].details.kind).toBe("report");
  });

  test("到点结算注入收尾，报告后停止", async () => {
    harness = createHarness();
    await loop("2h 目标");
    jest.setSystemTime(NOW + 2 * 60 * 60 * 1000);

    const report = await beforeSettle("completed");
    expect(report?.entries[0].details.kind).toBe("report");
    expect(report?.entries[0].content).toContain("TIME BUDGET");
    expect(harness.getStatus()).toContain("报告收尾中");

    const after = await beforeSettle("completed");
    expect(after).toBeUndefined();
    expect(harness.getStatus()).toBeUndefined();
    expect(harness.entries.at(-1)?.data.deadline).toBeUndefined();
  });

  test("空闲到点由定时点火补发收尾", async () => {
    harness = createHarness();
    await loop("30m 目标");
    harness.setIdle(true);
    jest.setSystemTime(NOW + 30 * 60 * 1000);

    await handler("agent_settled")({ aborted: true }, harness.ctx);
    jest.advanceTimersByTime(1_000);

    expect(harness.sent.at(-1)?.content).toContain("TIME BUDGET");
    expect(harness.getStatus()).toContain("报告收尾中");
    const after = await beforeSettle("completed");
    expect(after).toBeUndefined();
  });

  test("会话恢复按原截止时间收尾", async () => {
    harness = createHarness();
    harness.setSessionEntries([
      {
        type: "custom",
        customType: "pi-loop-state",
        data: {
          phase: "running",
          goal: "恢复目标",
          iteration: 4,
          deadline: NOW - 1,
          budgetMs: 60_000,
        },
      },
    ]);

    await handler("session_start")({}, harness.ctx);
    jest.advanceTimersByTime(1_500);

    expect(harness.sent.at(-1)?.content).toContain("TIME BUDGET");
    expect(harness.sent.at(-1)?.content).toContain("恢复目标");
    expect(harness.sent.at(-1)?.content).toContain("共 4 轮");

    const after = await beforeSettle("completed");
    expect(after).toBeUndefined();
    expect(harness.getStatus()).toBeUndefined();
  });

  test("停止中恢复且空闲时直接停止", async () => {
    harness = createHarness();
    harness.setSessionEntries([
      {
        type: "custom",
        customType: "pi-loop-state",
        data: {
          phase: "stopping",
          goal: "目标",
          iteration: 3,
          deadline: NOW + 60_000,
          budgetMs: 60_000,
        },
      },
    ]);

    await handler("session_start")({}, harness.ctx);
    expect(harness.getStatus()).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("当前空闲");
    expect(harness.notices.at(-1)?.message).toContain("预算 1m");
  });
});

describe("循环命令", () => {
  test("运行中不带时长保留预算", async () => {
    harness = createHarness();
    await loop("2h 目标");
    await loop("新目标");
    expect(harness.getStatus()).toContain("剩 2h");
    expect(harness.notices.at(-1)?.message).toContain("目标已更新");
  });

  test("立即停止清除预算", async () => {
    harness = createHarness();
    await loop("2h 目标");
    await offNow();
    expect(harness.getStatus()).toBeUndefined();
    expect(harness.entries.at(-1)?.data.deadline).toBeUndefined();
  });

  test("里程碑停止带上预算", async () => {
    harness = createHarness();
    await loop("1h 目标");
    harness.setIdle(false);
    await off();
    expect(harness.getStatus()).toContain("停止中");

    await beforeSettle("completed");
    expect(harness.getStatus()).toBeUndefined();
    expect(harness.notices.some((item) => item.message.includes("预算 1h"))).toBe(true);
  });
});

describe("终端显示", () => {
  test("折叠标签区分迭代与收尾", () => {
    harness = createHarness();
    const render = (details: any, expanded = false) =>
      harness!
        .renderer({ details, content: "完整指令" }, { expanded, outputPad: 0 }, harness!.theme)
        .children[0].render(80)
        .join("\n");

    expect(render({ iteration: 2, goal: "x", stallStreak: 0, kind: "iteration" })).toContain(
      "自我迭代",
    );
    expect(render({ iteration: 2, goal: "x", stallStreak: 0, kind: "report" })).toContain(
      "收尾指令",
    );
    expect(render({ iteration: 2, goal: "x", stallStreak: 0 }, true)).toContain("完整指令");
  });
});

describe("裁判判定", () => {
  const loopLlm = (args: string) => harness!.commands.get("loop-llm")!.handler(args, harness!.ctx);

  const chatRegistry = (text: () => string, calls?: { count: number }) => ({
    getAvailable: () => [{ provider: "faux", id: "faux-1" }],
    getModelsOfType: () => [],
    complete: async (_model: any, _context: any, _options: any) => {
      if (calls) calls.count += 1;
      return {
        role: "assistant",
        content: [{ type: "text", text: text() }],
        stopReason: "stop",
        usage: { cost: { total: 0.01, totalFromProvider: true } },
      };
    },
  });

  test("裁判说 YES 时继续下一轮，并读取目标与会话", async () => {
    harness = createHarness();
    const prompts: string[] = [];
    harness.setModelRegistry({
      ...chatRegistry(() => "YES\n政策页还有工作"),
      complete: async (_model: any, context: any) => {
        prompts.push(context.messages[0].content);
        return {
          role: "assistant",
          content: [{ type: "text", text: "YES\n政策页还有工作" }],
          stopReason: "stop",
          usage: { cost: { total: 0.01, totalFromProvider: true } },
        };
      },
    });
    harness.setContextEntries([
      { type: "message", message: { role: "user", content: "修政策页" } },
      {
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "继续修" }] },
      },
    ]);

    await loopLlm("chat faux/faux-1 1h 修政策页");
    expect(harness.getStatus()).toContain("裁判chat");

    const next = await beforeSettle("completed");
    expect(next?.continue).toBe(true);
    expect(next?.entries[0].details.kind).toBe("iteration");
    expect(prompts[0]).toContain("目标：修政策页");
    expect(prompts[0]).toContain("[你] 修政策页");
    expect(prompts[0]).toContain("[Pi] 继续修");
  });

  test("裁判说 NO 时停止，理由进通知", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "NO\n目标已完成"));
    await loopLlm("chat 修政策页");
    harness.setIdle(true);

    const result = await beforeSettle("completed");
    expect(result).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("裁判判定停止");
    expect(harness.notices.at(-1)?.message).toContain("目标已完成");
  });

  test("裁判连续失败三轮后停止，失败期间继续", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      ...chatRegistry(() => {
        throw new Error("裁判模型不可用");
      }),
      complete: async () => {
        throw new Error("裁判模型不可用");
      },
    });
    await loopLlm("chat 修政策页");

    const first = await beforeSettle("completed");
    expect(first?.continue).toBe(true);
    const second = await beforeSettle("completed");
    expect(second?.continue).toBe(true);

    const third = await beforeSettle("completed");
    expect(third).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("连续 3 轮没有可用判定");
  });

  test("答非所问也计入失败轮数", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "我觉得差不多可以了"));
    await loopLlm("chat 修政策页");

    await beforeSettle("completed");
    await beforeSettle("completed");
    const third = await beforeSettle("completed");
    expect(third).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("连续 3 轮");
  });

  test("分类器裁判读判定与置信度；无分类器时拒绝", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      getAvailable: () => [],
      getModelsOfType: (type: string) =>
        type === "classifier" ? [{ provider: "faux-jev", id: "jev-1" }] : [],
      classify: async () => ({
        answers: { verdict: { type: "choice", choice: "stop", confidence: 0.9 } },
        stopReason: "stop",
        usage: { cost: { total: 0.005, totalFromProvider: true } },
      }),
    });

    await loopLlm("ask 修政策页");
    expect(harness.getStatus()).toContain("裁判ask");
    const result = await beforeSettle("completed");
    expect(result).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("裁判判定停止");
    expect(harness.notices.at(-1)?.message).toContain("置信度 0.90");
  });

  test("无分类器时 ask 被拒绝，循环状态不变", async () => {
    harness = createHarness();
    await loopLlm("ask 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");
    expect(harness.notices.at(-1)?.message).toContain("没有可用的分类器模型");
    expect(harness.commands.get("loop")).toBeDefined();
    expect(harness.getStatus()).toBeUndefined();
  });

  test("多个分类器时要求指定", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      getAvailable: () => [],
      getModelsOfType: (type: string) =>
        type === "classifier"
          ? [
              { provider: "faux-jev", id: "jev-1" },
              { provider: "other", id: "other-1" },
            ]
          : [],
    });
    await loopLlm("ask 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");
    expect(harness.notices.at(-1)?.message).toContain("请指定一个");
  });

  test("off 清除裁判；/loop 保留裁判设置", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "YES\n继续"));
    await loopLlm("chat 修政策页");
    expect(harness.getStatus()).toContain("裁判chat");

    await offNow();
    // 没有裁判时 /loop 直接沿用上次设置
    await loop("新目标");
    expect(harness.getStatus()).toContain("裁判chat");

    await loopLlm("off");
    expect(harness.getStatus()).not.toContain("裁判");
  });

  test("裁判设置写入会话，恢复后沿用", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "YES\n继续"));
    await loopLlm("chat faux/faux-1 修政策页");
    await offNow();

    const saved = [...harness.entries]
      .reverse()
      .find((entry: any) => entry.customType === "pi-loop-state");
    expect(saved?.data.judge).toBe("chat");
    expect(saved?.data.judgeModel).toBe("faux/faux-1");

    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "YES\n继续"));
    harness.setSessionEntries([
      {
        type: "custom",
        customType: "pi-loop-state",
        data: {
          phase: "off",
          goal: "旧目标",
          iteration: 2,
          judge: "chat",
          judgeModel: "faux/faux-1",
        },
      },
    ]);
    await handler("session_start")({}, harness.ctx);
    await loop("再来");
    expect(harness.getStatus()).toContain("裁判chat");
  });

  test("参数解析：模式、模型名、时长、目标的顺序", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "YES\n继续"));

    await loopLlm("sometimes 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");

    await loopLlm("off 30m");
    expect(harness.notices.at(-1)?.type).toBe("error");

    await loopLlm("ask 0s 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");

    await loopLlm("chat faux/faux-1 30m 修政策页");
    expect(harness.getStatus()).toContain("裁判chat");
    expect(harness.getStatus()).toContain("剩 30m");
  });

  test("裁判调用失败时通知带真实原因，同一次连续失败只提示一次", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      ...chatRegistry(() => ""),
      complete: async () => {
        throw new Error("裁判模型不可用");
      },
    });
    await loopLlm("chat faux/faux-1 修政策页");

    const first = await beforeSettle("completed");
    expect(first?.continue).toBe(true);
    const down = () => harness!.notices.filter((item) => item.message.includes("没有给出可用判定"));
    expect(down()).toHaveLength(1);
    expect(down()[0].message).toContain("裁判模型不可用");
    expect(down()[0].message).toContain("/loop-llm chat");
    expect(down()[0].type).toBe("warning");

    const second = await beforeSettle("completed");
    expect(second?.continue).toBe(true);
    expect(down()).toHaveLength(1);
  });

  test("裁判超时时通知说明超时", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      ...chatRegistry(() => ""),
      complete: () => new Promise(() => {}),
    });
    await loopLlm("chat faux/faux-1 1h 目标");

    const pending = beforeSettle("completed");
    jest.advanceTimersByTime(60_000);
    const result = await pending;

    expect(result?.continue).toBe(true);
    expect(harness.notices.at(-1)?.message).toContain("60 s 内没有回应");
  });

  test("答非所问的原因与失败上限原因", async () => {
    harness = createHarness();
    harness.setModelRegistry(chatRegistry(() => "我觉得差不多可以了"));
    await loopLlm("chat 修政策页");

    await beforeSettle("completed");
    expect(harness.notices.at(-1)?.message).toContain("读不出 YES 或 NO");
    await beforeSettle("completed");
    const third = await beforeSettle("completed");
    expect(third).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("读不出 YES 或 NO");
  });

  test("ask 指定的分类器不可用时拒绝并指向 chat", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      getAvailable: () => [],
      getModelsOfType: () => [{ provider: "faux-jev", id: "jev-1" }],
      classify: async () => {
        throw new Error("测试不应调用 classify");
      },
    });

    await loopLlm("ask other/other-1 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");
    expect(harness.notices.at(-1)?.message).toContain("分类器模型「other/other-1」不可用");
    expect(harness.notices.at(-1)?.message).toContain("/loop-llm chat");
    expect(harness.getStatus()).toBeUndefined();
  });

  test("chat 没有会话模型时启动前拒绝", async () => {
    harness = createHarness();
    harness.ctx.model = undefined;

    await loopLlm("chat 修政策页");
    expect(harness.notices.at(-1)?.type).toBe("error");
    expect(harness.notices.at(-1)?.message).toContain("会话没有当前模型");
    expect(harness.notices.at(-1)?.message).toContain("/loop-llm chat");
    expect(harness.getStatus()).toBeUndefined();
  });

  test("重启后失败的轮次重试，计数继续累计", async () => {
    harness = createHarness();
    harness.setModelRegistry({
      ...chatRegistry(() => ""),
      complete: async () => {
        throw new Error("裁判模型不可用");
      },
    });
    harness.setSessionEntries([
      {
        type: "custom",
        customType: "pi-loop-state",
        data: {
          phase: "running",
          goal: "恢复目标",
          iteration: 2,
          judge: "chat",
          judgeModel: "faux/faux-1",
          judgeDown: 1,
        },
      },
    ]);

    await handler("session_start")({}, harness.ctx);
    jest.advanceTimersByTime(1_500);
    // 恢复后先点火一轮：失败的轮是重试，不是结束
    expect(harness.sent.at(-1)?.content).toContain("恢复目标");
    expect(harness.getStatus()).toContain("裁判chat");

    const retried = await beforeSettle("completed");
    expect(retried?.continue).toBe(true);
    const saved = [...harness.entries]
      .reverse()
      .find((entry: any) => entry.customType === "pi-loop-state");
    expect(saved?.data.judgeDown).toBe(2);

    // 计数从会话接着算：再一次失败就到顶
    const third = await beforeSettle("completed");
    expect(third).toBeUndefined();
    expect(harness.notices.at(-1)?.message).toContain("连续 3 轮没有可用判定");
  });
});
