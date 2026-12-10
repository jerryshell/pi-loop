# AGENTS.md

pi-loop 维护规则。修改代码、文档或界面文案前先读本文件。

## 单一事实来源

项目铁律：每个事实只有一个权威位置。其他位置只引用，不复制。

| 事实                                               | 唯一来源       |
| -------------------------------------------------- | -------------- |
| 用户可见行为：安装、命令、预算、状态栏、停止、排查 | `README.md`    |
| 设计契约：点火、上下文、迭代、依赖、发布           | `AGENTS.md`    |
| 版本历史与升级说明                                 | `CHANGELOG.md` |
| 版本号、包元数据、发布内容                         | `package.json` |
| 可执行行为、提示词字面量、界面字符串               | `index.ts`     |

规则：

- 行为变化在同一次提交更新权威文档。README 改用户可见表现，AGENTS.md 改契约，CHANGELOG 记历史，package.json 提版本。
- 引用其他文档时写章节名，不抄段落。
- 代码注释只解释局部原因、约束和取舍，不复述 README 或本文件。
- 过期认知直接删除；历史只写入 CHANGELOG。
- 文档与代码冲突视为回归。先确认预期行为，再同时修正两侧。
- 文档、注释、界面文案使用简体中文，遵守 `docstyle`：直角引号「」、中西文留白、无第二人称、无破折号、短句、一词一义。

## 项目结构

- 入口 `index.ts`，单文件，无构建步骤。Pi 内置 TypeScript 加载，`pi -e .` 直接运行。
- 测试在 `tests/loop.test.ts`，用 Bun 测试与假时钟驱动扩展，不加载真实 Pi。
- 只依赖宿主提供的 `@earendil-works/pi-coding-agent`、`@earendil-works/pi-tui`、`@earendil-works/pi-ai`。
- `peerDependencies` 全部为 `"*"`；`devDependencies` 只用于编辑器类型、测试与 `bun run check`。宿主包不放入 `dependencies`。
- 包管理用 bun，只提交 `bun.lock`。`package.json` 的 `pi.extensions` 指向 `index.ts`，`pi.changelogPath` 指向 `CHANGELOG.md`，`files` 只发布入口与变更日志。
- 配置：`tsconfig.json` 严格模式并包含 Bun 类型，`oxlint` 配置 `.oxlintrc.json`，`oxfmt` 配置 `.oxfmtrc.json`，覆盖率门槛写在 `bunfig.toml`，`fallow` 配置 `.fallowrc.jsonc`。

## 设计契约

用户可见表现见 README。本节只写实现约束。改动任一契约前，先检查其余契约。

### 1. 停止与继续

对外表现见 README 的「继续与停止」。实现必须满足：

- 模型自述、提问、报错、中断都不设置停止状态。只有 `/loop-off`、`/loop-off-now` 与两个例外会停止。
- 例外一：上下文超限。用宿主 `isContextOverflow()` 判定，排除限流、配额、计费类错误；先压缩恢复，失败或压缩后仍超限才停止。
- 例外二：时间预算到点。不硬中断，在轮次边界注入一次收尾指令，报告结算后停止。
- 预算与超限同时命中时预算优先：不再压缩，直接停止并说明未生成报告。
- 宿主已自行压缩并失败（`session_compact_failed`，`reason: "overflow"`）时，本地不重复压缩。

### 2. 点火与互斥

| 机制                  | 时机         | 作用                                   |
| --------------------- | ------------ | -------------------------------------- |
| `agent_before_settle` | 模型即将结束 | 问裁判；注入下一轮；预算到点改注入收尾 |
| `agent_settled`       | 运行彻底结束 | 延迟重新点火；预算到点走收尾           |
| 看门狗                | 每 15 s      | 已激活但空闲时点火；刷新剩余时间       |
| `session_start`       | 会话启动恢复 | 读会话状态；按预算续跑或收尾           |

- `runActive`、`restartArmed`、`pendingRestart` 互斥。改动一道机制，必须检查其余三道。
- 点火前检查 `ctx.isIdle()` 与 `ctx.hasPendingMessages()`。用户输入优先，避免迭代指令插进用户的运行。
- 定时点火的回调在触发时检查截止时间，不能在调度时判断。延迟期间预算可能到期。
- 恢复会话时，若阶段为 `stopping` 且已空闲，直接完成停止。

### 3. 上下文只追加

- `context` 钩子在运行期间不裁剪消息。删除历史任意一条，都会让其后缀的前缀缓存失效。
- 只在两个时机清理：压缩成功后，缓存本就要重建；循环关闭后，不残留循环指令。
- 不要恢复按轮删除上一条指令。

### 4. 迭代判定

- `tool_execution_start` 置位本轮真实动作。零工具调用累加 `stallStreak`，下一轮附停滞警告。
- `tool_execution_end` 只统计顶层调用的失败次数与耗时。嵌套调用带 `parentToolCallId`，不计入次数与耗时。
- 有调用但全部失败时单独提示状态栏 `✗`，不参与 `stallStreak`。
- 收尾轮不是迭代：不增加 `iteration`，不参与 `stallStreak`。

### 5. 状态持久化

- `phase`、`goal`、`iteration`、`deadline`、`budgetMs` 与裁判字段（`judge`、`judgeModel`、`judgeDown`）通过 `pi.appendEntry("pi-loop-state", ...)` 写入会话。进程内变量只是缓存。
- 恢复时先重置为无状态，再读最后一条状态记录。会话切换不继承旧循环。
- `deadline` 是 epoch 毫秒。恢复后按原截止时间判断，不重新计时。
- `wrapUpRequested` 与 `budgetNotified` 只在进程内使用，不跨进程恢复。

### 6. 退避与延迟

- 模型请求错误：5 s → 10 s → … → 60 s。
- 上下文超限：不走退避。压缩期间其余点火让位。
- 时间预算：不走退避。收尾请求只发一次；报告轮出错或被中断直接停止，不重试。
- 重新点火：1 s 起指数增加，30 s 封顶；运行成功启动后归零。
- 会话恢复：延迟 1.5 s，避免抢占用户启动时提交的第一条消息。

### 7. 时间预算

对外用法见 README 的「时间预算」。实现约束：

- 解析与计时规则见 README 的「时间预算」。第一个词形似时长但无效时拒绝执行，不静默当成目标。
- 到点不打断当前轮。`agent_before_settle` 注入收尾指令并返回 `continue: true`，下一次结算停止。
- 空闲到点时，定时点火发送收尾指令。`wrapUpRequested` 标记报告已请求，报告结算后停止。
- 截止时间与总时长写入会话。计时起点与再次 `/loop` 的规则见 README 的「时间预算」。
- 停止与 `/loop-off-now` 清除预算状态。
- 收尾轮不计入迭代，不触发停滞判定，也不触发压缩恢复。

### 8. 裁判判定

对外用法见 README 的「裁判判定」。实现约束：

- 判定点在 `agent_before_settle` 的错误恢复之后、注入下一轮之前。预算到点与收尾轮不判定：预算优先。
- 判定失败（`null`，调用失败、超时、模型缺失）与答非所问（`undefined`，读不出判定词）都计入 `judgeDown`；到 `JUDGE_FAILURES` 停止循环。可用判定（`go`）归零。
- 失败通知带真实原因（`failed` 字段），同一次连续失败只发一次；计数立即写入会话。停止通知取最后一次失败的原因。
- 判定停止即调 `stopLoop`，理由取回答中第一个非判定词行，截断到 120 字符。
- 裁判模型解析：`chat` 未命名时用 `ctx.model`，命名时在 `modelRegistry.getAvailable()` 按 provider/modelId 精确、裸 id 唯一匹配；`ask` 未命名时唯一分类器自动选用。命令执行时校验，不把不可用模型带进循环；拒绝时给出 `/loop-llm chat` 这条出路。`chat` 未命名且没有会话模型时同样拒绝。
- 裁判调用用 `withJudgeTimeout` 包裹（60 s，`AbortSignal`），聊天调用限 `JUDGE_MAX_TOKENS`。调用花费经 `addCost` 计入状态栏花费。
- `judge`、`judgeModel`、`judgeDown` 写入 `pi-loop-state`，字段清单见「5. 状态持久化」。`judgeDown` 恢复时钳制在 `JUDGE_FAILURES - 1` 以内：重启后仍需一次新失败才停止，失败轮也不会被读成结束。
- 会话视图读 `buildContextEntries()` 末尾 `JUDGE_VIEW_ENTRIES` 条，只取 user 与 assistant 的文本，每条截断到 `JUDGE_TEXT_CHARS`；视图构建失败返回空列表，照常判定（空视图下模型只能靠目标判断）。
- 命令、解析与判定的分支已按 `fallow` 阈值拆分：改任一处后跑 `bun run quality`，不放宽阈值。

### 9. 依赖与打包

- 只用宿主提供的包。`pi-ai` 只用于 `isContextOverflow()`，不复制服务商正则。
- 升级宿主版本：先提升 `devDependencies` 下限并 `bun install`，再 `bun run check`。`peerDependencies` 保持 `"*"`。
- 新增依赖前确认宿主提供清单（Pi 文档 `packages.md`）。
- 发布：提升 `package.json` 版本，新增 `CHANGELOG.md` 小节，运行检查，提交并推送。

## 修改流程

1. 判断改动属于用户可见行为、设计契约、界面文案还是历史记录。
2. 只改权威位置。需要引用时写章节名。
3. 行为变化同提交更新 README；契约变化同提交更新本文件；发布变化写 CHANGELOG 并提版本。
4. 运行 `bun run check`。必要时用临时事件模拟器覆盖改动路径，模拟器不提交。
5. 通读 diff，删除复述、过期表述和未引用的临时文件。

| 改动                             | 更新                                                   |
| -------------------------------- | ------------------------------------------------------ |
| 命令、参数、状态栏、通知         | README 对应小节与 `index.ts` 字面量                    |
| 点火、退避、预算、裁判、停止条件 | AGENTS.md「设计契约」与 README 用户表现                |
| 提示词规则                       | README「每轮注入的迭代指令」与 `index.ts` 函数         |
| 测试、覆盖率、质量阈值           | `tests/loop.test.ts`、`bunfig.toml`、`.fallowrc.jsonc` |
| 安装方式、加载路径               | README「安装」                                         |
| 包清单、依赖、发布内容           | `package.json`、AGENTS.md「依赖与打包」                |
| 版本与历史                       | `CHANGELOG.md`、`package.json`                         |

## 界面与文案

终端界面遵循 `ui-skills` 的 `baseline-ui`：层级清楚、只用一个强调色、错误靠近动作、空状态给下一步。

- 状态栏按「轮次 → 预算 → 上下文 → 工具 → 花费」排序。窄终端截断时先损失右侧低优先级信息。
- 状态栏只显示当前有用的段。上下文低于 50%、花费为 0、没有工具调用时不占位。
- 颜色只表达语义：强调色给循环标签与等待标记，警告色给预算、停滞与收尾，错误色给失败。不要用颜色当唯一信息。
- 折叠消息一行只放「轮次 + 状态」。完整指令在展开后显示。
- 通知先给结论，再给下一步。错误通知必须说明怎么修正。
- 时间和金额使用固定格式，不加多余单位与空格。
- 不使用动画、渐变、装饰符号堆叠。

## 文档风格

- 简体中文，短句，一段一个信息点。
- 直角引号「」，中西文之间留白，不使用第二人称，不使用破折号。
- 标题反映用途，列表项保持平行。
- 代码标识符、路径、命令保持原样。

## 质量工具

| 工具                  | 作用                                  | 命令                                                  |
| --------------------- | ------------------------------------- | ----------------------------------------------------- |
| `tsc`                 | 类型检查                              | `bun run typecheck`                                   |
| `oxlint`              | 正确性 lint                           | `bun run lint`                                        |
| `oxlint --type-aware` | 类型感知 lint，依赖 `oxlint-tsgolint` | `bun run lint:types`                                  |
| `oxfmt`               | 格式                                  | `bun run format` / `format:check`                     |
| `bun test`            | 行为回归与覆盖率                      | `bun run test` / `test:coverage`                      |
| `fallow`              | 死代码、重复、复杂度、依赖与架构      | `bun run quality` / `quality:health` / `quality:dead` |

- `bun run check` 汇总以上检查，提交前必须通过。
- 覆盖率门槛 75%，写在 `bunfig.toml`。新增分支先补测试，再考虑提高门槛。
- `fallow` 的 CRAP 阈值按静态估计设为 40。Bun 只输出 text/lcov，`fallow` 读 Istanbul JSON，未接入实测覆盖。
- 测试文件不参与 `fallow` 复杂度评分；产品代码仍按阈值检查。
- 不运行 `fallow agent install`：它会改写 `AGENTS.md` 与技能目录，SSOT 由本文件维护。
- Vite 与 `tsrs` 不引入：项目没有 Web 构建；`tsc` 已是唯一类型检查器，避免两套诊断口径。

## 验证

- `bun run check`：类型检查、`oxlint`、类型感知 lint、格式、测试覆盖率、`fallow`。
- `tests/loop.test.ts` 覆盖：
  - 激活与解析
  - 未到点续轮
  - 出错退避与退避跨过截止时间
  - 到点收尾与报告后停止
  - 空闲到点补发收尾
  - 会话恢复与预算保留
  - 停止中恢复
  - 裁判判定：准入拒绝、失败原因、超时、跨重启计数
  - 命令与显示标签
- 新路径先补测试；临时模拟器只用于一次性验证，不提交。
- 界面改动至少检查：普通运行、等待点火、预算剩余、报告收尾、手动停止、窄终端。
