# add-hq-room-command-center-linkage — 完成报告（Step 19 收官验证与文档）

- 日期：2026-12-13
- 分支：`feat/hq-contacts-layer`，HEAD = `ac1f2780cb`（Step 18 E2E）
- 执行：dev-step19（haiku 级收官验证与文档）。**纯文档步骤：未修改任何源码**；回归全绿，无返工项。
- 计划书：`.specs/tasks/in-progress/add-hq-room-command-center-linkage.feature.md`（Step 1–19 全部交付）

---

## 1. Step 19 全量回归门禁（2026-12-13 复跑，计划书 targeted 口径）

| 套件                                                                          | 文件数 | 测试数  | 结果        |
| ----------------------------------------------------------------------------- | ------ | ------- | ----------- |
| `apps/server/src/mcp/toolkits/hq`（全部）                                     | 12     | 205     | 全 PASS     |
| `apps/server/src/orchestration-v2/HqFlagshipE2E.test.ts`                      | 1      | 12      | 全 PASS     |
| `apps/server/src/orchestration-v2/HqModeratorReactor.test.ts`                 | 1      | 27      | 全 PASS     |
| `packages/contracts/src/hqRegistry.test.ts`                                   | 1      | 31      | 全 PASS     |
| `apps/web/src/hq` + `apps/web/src/components/hq`（全部，含 chromium browser） | 9      | 142     | 全 PASS     |
| **合计**                                                                      | **24** | **417** | **全 PASS** |

静态门禁：

- 根 `pnpm typecheck`：**EXIT 0**（vp run 42/42 successful；输出仅 effect `schemaClassMissingBrand` suggestion 级提示，非错误）。
- `pnpm run i18n:check`：**EXIT 0**（apps/web、apps/mobile、apps/desktop catalog 与源一致）。
- `pnpm knip:check:exports`：**EXIT 0**（26 workspace 无未用导出）。
- lint：本次未复跑（纯文档步骤，lint 不适用于 .md；Step 13/18 交付时各自 lint 门禁已绿）。

细节与说明：

- browser 测试 3 个文件（HqMessageRow 6 / HqDetailsPane 8 / HqPage 6 = 20 测试）在 chromium 全绿；运行期 WARN(#40)「Could not discover the primary environment」为测试沙箱无远端环境探测所致，不影响断言。
- toolkits/hq 分项：handlers 55、capabilities 36、brainstorm 20、roomLog 20、HqMirrorBridge 16、moderator 17、dispatch 10、registryIntents 10、ClaudeMemClient 7、messageArchive 7、threadMemory 5、crossEntryLock 2。
- web 分项：model 66、chat 29、registry 8、HqDetailsPane.logic 11、recovery 5、HqRoomListPane 3 + browser 20。
- orchestration-v2 分项：HqModeratorReactor 27（含 watchdog KD8 6 项）、HqFlagshipE2E 12（S1–S13 场景含 S13 确定性重放）。

## 2. 步骤 → 提交映射（19 步全表）

| Step                   | 提交（短 sha）                          | 内容                                                                                                                  |
| ---------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1                      | —（无独立提交，基线验证纯记录）         | 基线 7 文件绿 + 锚点核对 + D1–D5/NC1–NC3 决策记入 scratchpad                                                          |
| 2 / 3 / 4b / 6 / 7 / 8 | `8c5366e241`                            | 旗舰大提交：契约扩展、单一锁写+attempt 持久化、CLI 接线（binCli 纯补依赖）、presence 投影、能力解析、无头派活生命周期 |
| 4                      | `7cd7c641c8`                            | 服务端 HQ 写 RPC（registry intents + queued bootstrap）                                                               |
| 4c                     | `d2ab213760`                            | `t3_hq_read` seat 门禁（R6 隔离补漏）                                                                                 |
| 5                      | `7cd7c641c8`                            | Web 写收口（与 Step 4 同提交；降级已记录，见 §7 已知限制 #6）                                                         |
| 9                      | `6eb78cf444`                            | MCP 工具扩展（9a 工具面 + 9b reassign）                                                                               |
| 10                     | `def954e778`                            | 单向镜像桥（R1 交错测试 + AC-17 负向 + AC-20 折叠）                                                                   |
| 11                     | `de6aff3a86`                            | 主持人 reactor 触发+综合+seat bootstrap                                                                               |
| 12                     | `b2439a2ab5`                            | 看门狗+兜底+有界恢复（KD8）                                                                                           |
| 13                     | `d7c6702ca0`                            | 集思广益 scoop（KD4，第 3 工具 `t3_hq_scoop`）                                                                        |
| 14 + 16                | `085564de99`                            | Web 触发/steering/动作 + 详情树两层 UX                                                                                |
| 15                     | `4be8a2ac94`                            | Web 卡片/署名/合并                                                                                                    |
| 17                     | `88468b17ff`                            | Web 设置（主持人/capability/BYO transport）+ seat 反映                                                                |
| 18                     | `ac1f2780cb`                            | E2E S1–S13 + 既有测试扩展                                                                                             |
| 19                     | —（本报告；按提交规则待用户批准后提交） | 收官验证与文档                                                                                                        |

计划书标题行的 `[DONE — sha]` 标注已在本步补齐：Step 11/13/15/18 原缺标注、Step 12 原标注无 sha，均已按上表补写。

## 3. Definition of Done 14 项逐条审计

| #   | DoD 项                                                                               | 结论               | 证据                                                                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | 27 AC 全过 + traceability                                                            | ✅                 | Step 18 E2E 12 测试覆盖 S1–S13 逐条映射 AC；GUI 侧 AC（10/12/27）由 capabilities/web suites 承接；AC-01/02 由单测承接（见 §7 #2）                                                                                         |
| 2   | AC-13 scripted S1 用户消息=1，testkit 禁 live LLM                                    | ✅                 | `HqFlagshipE2E.test.ts` 读 `fixtures/hq-flagship-e2e-s1.ndjson` 走 scripted seat + 真 handlers；S13「the same fixture replays deterministically」；全程无 live LLM                                                        |
| 3   | 单一锁写路径 + web 零整份 registry commit + R1 并发无丢行                            | ✅（含已记录降级） | `registryWrite.ts` 单写路径 + `crossEntryLock.test.ts` + `registryIntents.test.ts`；web 侧 resetRegistry 保留 commitWhole 通道为 Step 5 已记录降级（revision CAS 缓解，见 §7 #6）；HqMirrorBridge 16 测试含 R1 交错无丢行 |
| 4   | 单向镜像 + 隔离（房间消息不自动进 agent 上下文）                                     | ✅                 | `def954e778` + HqMirrorBridge 测试（AC-17 负向：无 agent↔agent 直通道；唯一入站=主持人受控舀入）                                                                                                                          |
| 5   | 有界自治（确定性 id + 轮次上限 + 重试≤2 + 限速 + 看门狗）                            | ✅                 | watchdog 119s 不触发/120s 兜底卡 BVA（`TestClock.adjust("119 seconds")`）、watchdogMs 可覆盖、driver 失败立即、round 上限与重试≤2 在 moderator/dispatch 测试                                                              |
| 6   | 新增工具≤3 + AgentContextBudget 测试绿                                               | ✅                 | `t3_hq_task_create`/`t3_hq_dispatch`/`t3_hq_scoop` 恰 3 个；Step 13 交付时 `agentContextBudget.json` 更新至 63166 tool-list bytes 后预算测试绿（历史门禁数字）                                                            |
| 7   | 既有 7 测试文件 + 新增全绿 + typecheck/lint                                          | ✅                 | server 5（handlers/moderator/roomLog/messageArchive/threadMemory）+ web 2（model/registry）本次全部复跑绿；typecheck EXIT 0；lint 于各交付步已绿                                                                          |
| 8   | 两层 UX 文案 + 「独立线程/worktree」标注 + scoped 勺可见 + 无整段上下文渲染（AC-27） | ✅                 | Step 16 `085564de99`（HqDetailsPane 两层 UX）；AC-27 在 web suites 承接                                                                                                                                                   |
| 9   | 2000 条归档检索 + 导航可用（AC-21）                                                  | ✅                 | `messageArchive.test.ts`（2000 条 BVA）+ browser 测试「searches the room log from the archive entry and links hits back to tasks」                                                                                        |
| 10  | phase-2 草稿落盘 + NC1–NC3 确认跟踪                                                  | ✅                 | 本报告 §4 / §6                                                                                                                                                                                                            |
| 11  | 全程无 agent GUI 启动（NFR2）                                                        | ✅                 | dispatch 无头驱动路径；E2E 全 scripted；browser 测试仅测 web UI，不启动任何 agent GUI                                                                                                                                     |
| 12  | 主持人独立 seat bootstrap + 生命周期 + moderator-scoped 凭证隔离                     | ✅                 | `de6aff3a86`（ensureModeratorSeat 懒 provisioning/换人/重建/幂等）+ HqModeratorReactor seat provisioning/dedupe 测试                                                                                                      |
| 13  | version-skew 守卫 + 在途任务迁移 + R1 回滚程序文档化                                 | ✅                 | registry intents version-skew 拒绝 stale 整份 commit + 迁移测试；回滚程序文档化于计划书「新增风险 R1 门禁事后失败回滚」节（并转载于本报告 §5）                                                                            |
| 14  | 每步 Verification 评审记录在案（19 步/41 评审）                                      | ✅                 | 计划书 Verification Summary 表 + §8 汇总                                                                                                                                                                                  |

**DoD 结论：14/14 全项核验通过**（第 3 项含一处已在 Step 5 交付时记录的降级口径，不构成新偏差）。

## 4. Phase-2 草稿任务（checkbox 1 落盘）

**目标**：恢复 AC-10 / AC-12 的**原始全口径**——自定义 ACP 无头派活。

**背景（MVP 口径，D5 已决）**：`acp|cli-bridge|http` transport 当前没有无头线程创建路径；MVP 对这类 transport 派活返回可见的 `unsupported_transport` 提示（不静默成功），联系人仍可 mcp-seat 进群发言。AC-10 收窄为「≥2 个 provider-instance-backed driver（claude+codex 等）混群无头」，AC-12 无头分派限 provider-instance-backed 成员。

**草稿范围**：

1. **headless 线程创建路径**：在 `apps/server/src/provider/Drivers/AcpRegistrySessions.ts` 补自定义 ACP（`acp|cli-bridge|http` transport）的 headless 线程创建与驱动路径（新 launch 路径 + 会话生命周期管理）。
2. **AC-10 原始范围恢复**：多 provider 混群无头验收扩展回「含自定义 ACP transport 成员」的全口径；移除/降级 `unsupported_transport` 分支为过渡兼容提示。
3. **AC-12 原始范围恢复**：bring-your-own 无头分派扩展到自定义 ACP 成员（下一次拆解/集思广益轮次即可无头派活）。
4. **附带项（Notes 承诺）**：`t3_hq_threads` 全景视图 seat 门禁（Step 4c 评审 should-fix，用户决定归入 Step 9/phase-2）：补门禁或显式豁免，与「派活子线程排除 HQ toolkit」一并处理。
5. **风险提示（承 D5 决策理由）**：补 ACP 无头路径是大型新增（新 launch 路径 + 会话生命周期），独立成 phase-2 任务以控制风险面；实现时按 Step 8 同型 testkit（scripted seat + fixture）承接确定性测试。

**验收口径**：AC-10/AC-12 按上述恢复后口径改写并补 E2E 用例；`unsupported_transport` 仅对真正不支持的 transport 保留。

## 5. D1=B 回退 delta 文档（checkbox 2 落盘）

**D1=A（已实施口径）**：全部 HQ 写收口服务端 RPC——Step 4 = 服务端 HQ 写 RPC（registry intents + queued bootstrap，`7cd7c641c8`），Step 5 = Web 写收口（web 零整份 registry commit，同提交；resetRegistry 降级见 §7 #6）。

**D1=B fallback（未启用，仅回退时按差量替换 Step 4/5）**：

- **Step 4 差量**：不做 server HQ 写 RPC；改为 M7 `serverSettings.ts` 的 hqRegistry patch 增加 **revision/CAS 守卫**，拒绝 stale 整份写。
- **Step 5 差量**：由 Large 缩为 Small——web 直写（整份 commit）携带 revision + 冲突时 re-read 重试 helper；即「web 直写回退路径」与 D1=A 的核心差异 = **web 保留整份 registry commit 通道（带 CAS），而非走 intent RPC**。
- **其余步骤与依赖脊柱不变**；R1 门禁（镜像桥写路径在写收口上线前禁用 + 并发交错无丢行）同样适用。

**R1 门禁事后失败回滚程序（gap 5，已文档化于计划书，此处转载）**：若 Step 10 合并后 R1 并发测试暴露丢行——

1. 撤销 Step 5 web 收口（恢复整份 commit 于 feature-flag 后）；
2. 保留 Step 4 服务端 intent（增量向后兼容）；
3. 按 KD7 D1=B fallback 差量改道。

Step 4 intent 设计保持可加性以支撑该回滚。

## 6. NC1–NC3 确认跟踪（checkbox 3 落盘）

| NC  | 内容              | 默认假设（已按此实施）                                                                          | 确认状态                           | 反转影响（若用户改判）                                                             |
| --- | ----------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------------------------------- |
| NC1 | 派活批准门        | 拆解卡展示后子任务自动 approved→running；用户可随时取消/改派；破坏性/对外动作需显式拍板         | **按默认假设接受，待用户拍板**     | 重开 Step 9 派活审批门（dispatch 须显式 approve），AC-04 守卫改写，同步测试        |
| NC2 | B2 线程连续性     | 每轮全新隔离上下文 + 受控舀入（含该 agent 自己上轮想法）；隔离原则优先                          | **按默认假设接受，待用户拍板**     | 重开 Step 13 线程生命周期（复用线程而非每轮新建），AC-07/08 隔离口径改写，同步测试 |
| NC3 | 主持人 stall 阈值 | 120s 无协调进展触发兜底（**可配置**，`watchdogMs` 已被测试证明可覆盖）；driver 显式失败立即兜底 | **按默认假设接受，待用户拍板数值** | AC-18 口径调整；数值变更仅需改默认常量（已预留可配置）                             |

NC1–NC3 为非阻塞项：MVP 按默认假设验收（计划书「决策状态」节已锁定）；用户任一改判须同步对应 AC 与测试（计划书「NC1/NC2 反转返工影响」节）。

## 7. 已知限制（收官时点如实记录）

1. **E2E S1 为单任务综合场景**：S1 在一个 scripted fixture 内综合多断言；S2–S13 为独立场景。
2. **AC-01/02 由单测承接**：E2E 注释明确「GUI-side ACs (10/12/27) live in the capabilities/web suites」，AC-01/02 同理由单测承接而非 E2E 直测。
3. **AC-10/12 自定义 ACP 无头归 phase-2**：MVP 口径收窄（D5 已决），恢复草稿见 §4。
4. **ProviderReplayHarness 未字面使用**：E2E 采用同型 scripted-seat 模式（真 handlers + ndjson fixture + 确定性重放），满足 MUST 6「禁 live LLM」的实质要求；计划书字面名与实现名存在此一偏差。
5. **看门狗 E2E 测 119/120s 未测 121s**：BVA 上点以 119s（不触发）/120s（触发）承接，121s 点未单列。
6. **Step 5 降级已记录**：`resetRegistry` 保留 commitWhole 通道（+ revision CAS）——DoD 3「web 零整份 registry commit」按此降级口径执行，为 Step 5 交付时已记录项，非本次新发现。
7. **Step 19 lint 未复跑**：本步骤纯 .md 文档，vp lint 不适用；各源码交付步 lint 已各自绿。
8. **工作区状态**：`t3-pilot/` 为 untracked 目录，与本任务无关，未纳入本次交付；计划书工作区改动仅本步勾选/标注。

## 8. Verification 记录汇总（19 步 / 41 评审）

- **HIGH → Panel（12 步 × 3 评审 = 36）**：Steps 2/3/4/5/8/9/10/11/12/13/15/18，均分 ≥4.0/5.0 且无单项 <3.0。
- **MEDIUM → Single（5 步 × 1 评审 = 5）**：Steps 6/7/14/16/17，加权 ≥4.0/5.0。
- **LOW → None（2 步 × 0 评审）**：Steps 1/19，Gate 0 SkipAll 机械清单核对。
- **合计 41 评审，19 步全部验证在案**；AC 覆盖闭合：27 条 AC 均 ≥1 用例，数值边界取 BVA 三点，无孤儿 AC。
- Step 19 本身的 LOW→None 机械清单核对即本报告：回归矩阵（§1）、DoD 14 项（§3）、四项产出落盘（§4/§5/§6 + 计划书 4 条 checkbox 已勾）。

## 9. 遗留问题与后续

- **无红灯遗留**：本次全量回归 24 文件 / 417 测试全绿，静态门禁三 EXIT 0，无返工项。
- **待用户动作**：① NC1–NC3 拍板（不改则默认假设即为终态）；② 本报告 + 计划书勾选改动按提交规则（每个 commit 前必须先问用户）批准后提交；③ phase-2 任务（§4）择期立项。
- 旗舰计划 Step 1–19 至此全部交付。
