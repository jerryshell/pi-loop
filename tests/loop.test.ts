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
  shutdown(): Promise<void>;
}

function createHarness(): Harness {
  let idle = true;
  let status: string | undefined;
  let sessionEntries: any[] = [];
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
    model: { contextWindow: 200_000 },
    compact() {},
    abort() {
      idle = true;
    },
    sessionManager: { getEntries: () => sessionEntries },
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
const beforeSettle = (outcome: string) =>
  handler("agent_before_settle")({ outcome, entries: [] }, harness!.ctx);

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
