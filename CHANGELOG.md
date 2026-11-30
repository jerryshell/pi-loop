# 变更记录

## 0.3.2 - 2026-11-30

### 工具链

- 新增 Bun 测试套件 `tests/loop.test.ts`，用假时钟覆盖预算、结算、恢复与停止路径。
- `bun run check` 加入类型感知 lint、测试覆盖率与 `fallow`。
- 新增 `fallow` 质量报告：死代码、重复、复杂度与依赖。
- 新增 `@types/bun` 与 `oxlint-tsgolint` 开发依赖；`tsconfig` 加入 Bun 类型与测试文件。
- 移除直接依赖 `@types/node`：`@types/bun` 已传递提供，`tsconfig` 类型只保留 `bun`。
- 覆盖率门槛 75%，写在 `bunfig.toml`；`coverage/` 不提交。
- 评估 Vite 后不引入：项目没有 Web 构建或浏览器测试。

### 变更

- 拆分状态栏、会话恢复、结算与命令处理，降低复杂度；行为不变。

## 0.3.1 - 2026-11-30

### 变更

- 会话恢复时，停止中且已空闲的循环直接完成停止，不再停在「停止中…」。

### 文档

- 新增 `AGENTS.md`，确立单一事实来源规则、设计契约、修改与发布流程。
- README 只保留用户可见行为；设计契约与维护约定迁入 `AGENTS.md`。
- 注释按 `// === 主题 ===` 分段，删除与文档重复的规则，补充预算与点火的局部约束。
- 更新停止、预算与状态栏的过期表述。

### 界面

- 手动停止显示「停止中…」，与预算收尾的「报告收尾中…」区分。
- 命令描述缩短为一句示例；展开的迭代指令恢复正文颜色，便于阅读。
- 预算激活通知说明计时起点；非法时长提示给出可用示例。

## 0.3.0 - 2026-11-30

### 新增

- `/loop` 支持时间预算：`/loop 2h 优化性能` 在 2 小时后自动收尾。单位支持 `s`、`m`、`h`、`d`，可组合为 `1h30m`。
- 到点在轮次边界注入收尾指令，模型写完报告后停止，不打断进行中的轮次。
- 收尾报告汇总完成项、验证结果、未完成事项与下一步建议；收尾轮不计入迭代次数。
- 状态栏显示剩余时间（不足 10 分钟变黄）与「报告收尾中…」。
- 截止时间写入会话，`--continue` 恢复后按原截止时间收尾。

### 变更

- 已激活时再次执行 `/loop`：带时长重置预算，不带时长保留现有预算。
- 时间预算与上下文超限同时命中时预算优先，不再压缩。
- `/loop-off-now` 同时清除时间预算。

## 0.2.1 - 2026-11-30

### 依赖

- 宿主包下限提升至 `^1.7.0`：`@earendil-works/pi-ai`、`@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui`。
- 开发依赖下限提升：`@types/node` `^26.6.11`、`oxfmt` `^0.80.0`、`oxlint` `^1.95.0`；`packageManager` 固定为 `bun@1.4.5`。
- 传递依赖 `lru-cache` 由 11.5.3 升至 11.5.4，`bun.lock` 同步刷新。
- 直接依赖的数量与分类不变；`bun prune --check` 无多余包。

## 0.2.0 - 2026-11-05

### 变更

- 上下文超限判定改用宿主 `isContextOverflow()`，覆盖所有服务商文案，并支持静默溢出检测。原先的 8 条本地正则删除。
- 宿主自动压缩失败（`session_compact_failed`，`reason: "overflow"`）时不再重复压缩，直接停止并带上宿主的失败原因。
- 宿主自动完成超限恢复（`session_compact`，`reason: "overflow"`）时给出提示，不再静默。
- 状态栏新增上下文占用（50% 起显示，80% 变黄，92% 变红）与会话累计花费（含目录估算时前置 `~`）。

### 依赖

- 新增宿主包 `@earendil-works/pi-ai`，用于 `isContextOverflow()`。
- `@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui` 下限提升至 `^1.5.0`。

### 打包

- 包管理统一为 bun：只维护 `bun.lock`，移除 `package-lock.json` 并加入 `.gitignore`，`package.json` 增加 `packageManager`。
- 新增 `files` 白名单，只随包发布 `index.ts` 与 `CHANGELOG.md`；`README`、`LICENSE` 由 npm 自动包含。

## 0.1.0 - 2026-11-04

首个版本：`/loop`、`/loop-off`、`/loop-off-now` 三个命令，四道点火机制，迭代指令注入与状态栏。
