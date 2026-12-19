# HQ phase-2：自定义 ACP 无头派活 + HQ 读工具 seat 门禁（恢复 AC-10 / AC-12 原口径）

## Initial User Prompt

> 为 HQ 旗舰的 phase-2 跟进任务起草规格草稿：自定义 ACP（`acp|cli-bridge|http` transport）无头派活、`t3_hq_threads` 全景视图 seat 门禁、派活子线程排除 HQ toolkit，恢复 AC-10 / AC-12 原口径。只写 1 个草稿文件，按旗舰计划书的结构组织，含现状证据、恢复后的验收口径、新增/修改点清单、步骤拆分、风险与未决项。

（承接旗舰计划书 `.specs/tasks/in-progress/add-hq-room-command-center-linkage.feature.md` 的 KD5 / D5 显式承诺：L225、L1343、L1434；完成报告 `.specs/tasks/in-progress/add-hq-room-command-center-linkage.completion.md` §4 L80-92、§7 #3。起草日期 2026-12-13。）

### Requirements

- 背景：
  - 旗舰 MVP（D5）把无头派活限定在 provider-instance-backed 成员。`acp|cli-bridge|http` transport 的联系人在能力解析入口即被拦截并返回 `unsupported_transport`，派活据此落一条升级行并以 invalidRequest 失败、不 spawn（可见失败，不静默）。
  - 「原始全口径」的逐字原文**不在仓库里**：最早提交 `8c5366e241` 的计划书 L146/L148 已是 MVP 口径，`.specs/tasks/draft/` 无历史版本。下文 AC-10′ / AC-12′ 是依据下列来源**重建**的，不是原文：
    - 计划书 L225：「AC-10 改为『≥2 个 provider-instance-backed driver（如 claude+codex）混群无头』；AC-12 保留『无重启入群 + mcp-seat 即刻参与』，无头派活限 provider-instance-backed 成员。」反推：原 AC-10 = 多 provider 混群无头，**含自定义 ACP transport 成员**；原 AC-12 = bring-your-own 成员**下一轮即可无头分派**，不限于 provider-instance-backed。
    - 业务底稿 `.specs/scratchpad/business-hq-collaboration.md` L58（FR10「异构一等公民：多 provider 混群…bring-your-own（自定义本地 ACP / ACP Registry）随时进群」）、L82（S4「…下一轮拆解/集思广益即可分派给它，无需重启」）。
    - 完成报告 §4 L80「恢复 AC-10 / AC-12 的原始全口径——自定义 ACP 无头派活」、L92「`unsupported_transport` 仅对真正不支持的 transport 保留」。
- 现状证据（2026-12-13 直接读源码核实）：
  - **拦截点**：`apps/server/src/mcp/toolkits/hq/capabilities.ts:225-228`。
    - 代码：`const transport = agent.transport; if (transport !== undefined && transport !== "mcp-seat") { return unsupportedTransportFailure(agent); }`
    - 拒绝文案在 `:147-154`；错误码联合在 `:62-65`（`unsupported_transport | no_capable_provider | provider_disabled`）。
    - 落地点：`apps/server/src/mcp/toolkits/hq/dispatch.ts:288-292`，升级行 id `dispatch-refused-<taskId>-<agentKey>`（`:188-205`），随后 invalidRequest，不 spawn。
  - **主持人座位同样被拦**：`apps/server/src/orchestration-v2/HqModeratorReactor.ts:500-518` 的 `provisionSeat` 用同一个 `resolveDispatchTarget`，失败即 `no dispatch target: …`。`acp` transport 的主持人今天无法自动开座。
  - **契约缺口（根因）**：`packages/contracts/src/hqRegistry.ts:42-70` 的 `HqAgentSetting` 没有任何字段把联系人绑到 provider 实例（无 instanceId / endpoint / 命令），只有 `model: TrimmedString`。
    - 即使去掉拦截，解析会落到内置 driver 亲和（`capabilities.ts:117-122`）或「任意 capable driver」（`:112-115` 注释「Bring-your-own contacts have no affinity…」）。
    - 后果：联系人会被**别的 driver 冒名执行**，所以不能只删拦截。
  - **表单缺口**：`apps/web/src/components/settings/HqRegistrySettings.tsx:204-230` 新增联系人只采集 key / name / transport / seat 线程，`model: ""` 写死（`:220`）。
    - `:511-517` 是 phase-2 提示，文案被 `HqRegistrySettings.browser.test.tsx:221` 钉住。
  - **无头线程创建路径已存在，且对 ACP 实例可用**（不需要新开一条）：
    - `dispatch.ts:308-334`：`threads.dispatch({ type: "thread.create", …, modelSelection: resolved.modelSelection, initialMessage: { …, workspaceStrategy: { type: "worktree", baseRef } } })`。
    - `apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:71-76`：按 instanceId 取 `instance.orchestrationAdapter`。
    - ACP 运行时 `packages/provider-acp/src/server/AcpSessionRuntime.ts:2283-2295`：走 `session/new` 新建会话。
    - `ProviderAdapterRegistry.ts:129-133` 的 `list()` 返回**全部**实例 id，所以 `dispatch.ts:260` 的 `capableIds` 本来就含 ACP 实例。
  - **`AcpRegistrySessions` 不是创建路径**：`apps/server/src/provider/AcpRegistrySessions.ts:147-266` 的 `importSession` 只把**已存在的原生会话**绑到 T3 线程。
    - `:153-161` 检查 canLoad/canResume；`:220-231` 传 `importedNativeThread` → `session/load|resume`（`AcpSessionRuntime.ts:2272-2282`）。
  - **「自定义本地 ACP」在本仓库已是 provider 实例**：
    - driver kind `acpRegistry`（`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:120`）。
    - 或内置本地 ACP agent：`packages/provider-acp-registry/src/localAcpAgents.ts:43` `LOCAL_ACP_AGENTS = [DSH_AGENT, HERMES_AGENT]`、`:53` `isLocalAcpAgentDriver`；web 侧判定 `apps/web/src/acpSessionDrivers.ts:8-10`。
  - **`cli-bridge` / `http` 零实现**：`cli-bridge` 在 `*.ts`/`*.tsx` 里只有 6 处字面量（`hqRegistry.ts:10`、`HqRegistrySettings.tsx:64`/`:514` 及其 browser test `:221`、`capabilities.ts:12`、`capabilities.test.ts:167`）；没有任何对应的 provider driver kind。
  - **`t3_hq_threads` / `t3_hq_thread_memory` 无 seat 门禁**：`apps/server/src/mcp/toolkits/hq/handlers.ts:537-618`、`:619-639` 全程不取 `callerSeatThreadId` / `findCallerSeat`（定义在 `:82-93`）；对照 `t3_hq_read`（`:173-183`）的「caller thread is not an HQ seat」。
  - **测试基线**（完成报告 L14-31）：hq toolkit 12 文件 205 测试、`HqFlagshipE2E.test.ts` 12、`HqModeratorReactor.test.ts` 27、`packages/contracts/src/hqRegistry.test.ts` 31、web hq 142，全绿。
- R1 自定义 ACP 联系人可无头分派：`transport: "acp"` 且已绑定 provider 实例的联系人，下一次拆解 / 集思广益轮次即可被 `t3_hq_dispatch` 无头派活，子线程由该实例的 driver 驱动。
- R2 身份不被替换：绑定联系人的解析只在绑定实例内进行，绝不跨 driver 回退（AC-11 署名归属的前提）。
- R3 免重启入群不变：绑定与邀请都不需要重启应用；mcp-seat 发言路径不受影响。
- R4 可见失败：未绑定的 `acp`、以及 `cli-bridge|http`，继续返回**可操作的**拒绝码与升级行，不静默成功。
- R5 HQ 读工具 seat 门禁：`t3_hq_threads`、`t3_hq_thread_memory` 与写路径 / `t3_hq_read` 一致，非 seat 一律拒绝；派活子线程（`server:hq-dispatch:*`）拿不到任何 HQ 读面。
- 非目标：
  - 不新增 `cli-bridge` / `http` 的 provider driver（无实现基础，继续 `unsupported_transport`）。
  - 不在 HQ 表单里就地创建 provider 实例 / 安装 agent（先在 Provider 设置里添加，再到 HQ 绑定；见未决问题 Q2）。
  - 不做跨 environment 绑定。
  - 不改 NC1–NC3、D1=B 回退差量、看门狗等 MVP 已决项。
- 来源：旗舰计划书 L146/L148/L225/L569-570/L672-676/L1219-1226/L1309-1311/L1335/L1343/L1434；完成报告 §4、§7 #3/#4；业务底稿 L58/L82。

## Description

（待 /plan-task 细化：固化测试命令、rubric 权重、各步骤写作用域的逐文件清单。本稿已给出可直接开工的步骤边界与验收口径。）

## Acceptance Criteria

> 「AC-10′ / AC-12′」表示**恢复后**替换旗舰计划书 L146 / L148 的口径；「P2-AC-n」为本任务新增。原 AC-10 / AC-12 逐字原文未入库，以下为重建稿（见 Requirements 背景）。

- **AC-10′ 多 provider 混群无头（恢复全口径）**：Given 一个房间含 ≥2 种不同 driver 的成员（如 claude + 一个绑定了 ACP provider 实例的自定义 ACP 联系人），When B1 任务分别分派给两者，Then 两者的子线程各由自己的 driver 无头驱动完成（内置无头 driver / ACP `session/new`），全程不启动任何 agent GUI；自定义 ACP 联系人的子线程 `modelSelection.instanceId` 等于其绑定实例，审计行注明绑定解析、无 fallback。
- **AC-12′ bring-your-own 无重启入群并可分派（恢复全口径）**：When 用户在协作中途添加自定义本地 ACP（或 ACP Registry）agent 为联系人（绑定其已存在的 provider 实例）并邀入群，Then 无需重启应用，该成员即刻在群里可见并可经 mcp-seat 发言参与，且下一次拆解 / 集思广益轮次即可无头分派给它。
- **P2-AC-1 绑定解析不回退**：Given 联系人 `transport: "acp"` 且已绑定实例 I，When I 不可用（禁用 / 未安装 / 未认证 / 不在 capable 集合），Then 返回 `provider_disabled` 或 `no_capable_provider`（消息点名 I），**不**解析到其他 driver，不 spawn，落升级行。
- **P2-AC-2 未绑定可见拒绝**：Given 联系人 `transport: "acp"` 且未绑定，When 解析，Then 返回 `unbound_transport`（消息指引到设置页绑定），不 spawn，落升级行。
- **P2-AC-3 真正不支持的 transport**：Given `transport` 为 `cli-bridge` 或 `http`，When 解析，Then 返回 `unsupported_transport`（table-driven 两 transport）。
- **P2-AC-4 设置页绑定**：Given 设置 → HQ → 添加联系人，When transport 选 `acp`，Then 表单出现「绑定 provider 实例」选择器，只列出 ACP 类实例（`isAcpSessionDriver`）；提交的 `addAgent` intent 带 `providerBinding.instanceId`；提示文案区分「acp 绑定后可派活」与「cli-bridge / http 仍不支持」。
- **P2-AC-5 兼容旧设置**：Given 旧版 registry 设置（联系人无 `providerBinding` 字段），When 服务端解码，Then 解码成功且行为与 MVP 一致（`mcp-seat` 可派、`acp` 走 P2-AC-2）。
- **P2-AC-6 主持人座位**：Given 主持人联系人 `transport: "acp"` 且已绑定实例，When 房间首次触发，Then `provisionSeat` 用绑定实例开座，审计行 `hq-mod-seat:<roomId>:<now>`（`HqModeratorReactor.ts:548`）照常写入。
- **P2-AC-7 HQ 读面 seat 门禁**：Given 调用线程不是任何联系人的 `seatThreadId`（含 `server:hq-dispatch:*` 子线程），When 调用 `t3_hq_threads` 或 `t3_hq_thread_memory`，Then 返回 `caller thread is not an HQ seat`；已登记 seat 的读取结果不变。

## Architecture Overview

### Solution strategy

把「transport 拦截」换成「绑定解析」：联系人显式绑定一个 provider 实例，能力解析在绑定实例内求解；线程创建、worktree、幂等、审计、失败落点全部复用 `dispatch.ts` 现有路径。ACP 实例的无头会话由现有 ACP 运行时的 `session/new` 提供。

### Key decisions

- **KD-P2-1 绑定字段，而非新 launch 路径**：`HqAgentSetting` 增加可选 `providerBinding: { instanceId }`；**不**经 `AcpRegistrySessions` 另起一条无头路径。
  - 理由：`importSession` 面向已存在的原生会话（load/resume），而 `thread.create` + `modelSelection` 对 ACP 实例已经走通（证据见 Requirements）。
  - 取舍：完成报告 §4 L86 与计划书 L1343/L1434 的表述需同步更正。
- **KD-P2-2 绑定内解析、禁跨 driver 回退**：`resolveOnce` 对已绑定联系人在 Rung 0（绑定实例 + `model`）→ Rung 1（绑定实例默认模型）内求解，跳过 Rung 2（`capabilities.ts:280-302`）。
  - 理由：Rung 2 会把自定义 ACP 联系人交给别的 driver 执行，破坏 AC-11 署名归属。
  - 取舍：绑定实例不可用时失败而非降级。
- **KD-P2-3 新增错误码 `unbound_transport`**：与 `unsupported_transport`（`cli-bridge|http`）区分，供 UI 给出「去绑定」的可操作指引。
  - 取舍：多一个契约字面量；若要零契约增量，可退化为复用 `unsupported_transport` + 不同文案（未决问题 Q3）。
- **KD-P2-4 `cli-bridge|http` 维持不支持**：两者没有 driver kind，属于完成报告 §4 L92 所说「真正不支持的 transport」。
  - 取舍：AC-10′ 的「自定义 ACP」只由 `acp` transport 兑现。
- **KD-P2-5 绑定对所有 transport 生效（建议项）**：`mcp-seat` 联系人若带 `providerBinding`，同样按绑定解析。
  - 理由：BYO 的 `mcp-seat` 联系人今天 `model: ""`，会被「任意 capable driver」执行，是同一个身份缺口。
- **KD-P2-6 读面门禁用显式 seat 校验**：不做「找不到 seat 就当用户」（同计划书 L566）。
  - 「派活子线程排除 HQ toolkit」：toolkit 注册是全局的（`apps/server/src/mcp/McpHttpServer.ts:1323`、`:1400`），且未见按调用线程过滤的机制；本任务以「全部 HQ 工具 seat 门禁」作为等价控制，工具包级排除留作后续项。

### Contracts to add/extend

- `packages/contracts/src/hqRegistry.ts:42-70` `HqAgentSetting`：+ `providerBinding: Schema.optionalKey(Schema.Struct({ instanceId: ProviderInstanceId }))`。
  - optionalKey 保证旧设置可解码（P2-AC-5）；`hqRegistryUpsertAgent`（`:943`）/ `hqRegistryAddAgent`（`:954`）与 intent `addAgent`（`:1063`）原样透传，无需改动。
- `apps/server/src/mcp/toolkits/hq/capabilities.ts:62-65` `HqDispatchErrorCode`：+ `"unbound_transport"`。
  - `apps/server/src/mcp/toolkits/hq/tools.ts` 的 `t3_hq_dispatch` 结果 schema 若枚举了错误码需同步（未逐行核实）。
- `apps/web/src/hq/registry.ts:15-29` 本地 `HqAgent` 类型：+ `providerBinding?`。

### Expected changes

| 文件                                                                               | 变更                                                          |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `packages/contracts/src/hqRegistry.ts`（+ `hqRegistry.test.ts`）                   | `HqAgentSetting.providerBinding`；旧 payload 解码、round-trip |
| `apps/server/src/mcp/toolkits/hq/capabilities.ts`（+ `.test.ts`）                  | `resolveOnce` 绑定分支、新错误码；`:167` table 拆分           |
| `apps/server/src/mcp/toolkits/hq/dispatch.ts`（+ `.test.ts`）                      | 绑定实例预检；绑定派活 / 拒绝用例                             |
| `apps/server/src/mcp/toolkits/hq/handlers.ts`（+ `.test.ts`）                      | `t3_hq_threads`、`t3_hq_thread_memory` seat 门禁              |
| `apps/server/src/orchestration-v2/HqModeratorReactor.test.ts`                      | `acp` 主持人开座用例                                          |
| `apps/server/src/orchestration-v2/HqFlagshipE2E.test.ts`                           | S14 混群无头 E2E                                              |
| `apps/web/src/components/settings/HqRegistrySettings.tsx`（+ `.browser.test.tsx`） | 绑定选择器、提示文案                                          |
| `apps/web/src/hq/registry.ts` + zh 词条                                            | 类型、新文案                                                  |
| 旗舰计划书 + 完成报告                                                              | AC-10′/AC-12′ 改写、路径更正、§7 #3 关闭                      |

新增 MCP 工具数 = 0，`agentContextBudget.json`（63166 tool-list bytes）不变。

## Implementation Process

#### Step P2-1 — 契约：`providerBinding` + `unbound_transport` [DRAFT]

- **目标**：联系人可声明其 provider 实例；旧设置零迁移。
- **产出**：`packages/contracts/src/hqRegistry.ts`、`packages/contracts/src/hqRegistry.test.ts`。
- **成功标准**：
  - 无 `providerBinding` 的旧 payload 解码成功。
  - 带绑定的 payload round-trip。
  - 根 `pnpm typecheck` EXIT 0。
- **子任务**：(1) 字段 + 注释（写明「绑定时只在绑定实例内解析」）；(2) 两个方向的测试；(3) 确认 web 是否可直接复用 contracts 类型。
- **Depends on**：无。**Parallel with**：Step P2-5（文件不相交）。**Agent**：sonnet。**Wave**：1。
- **风险+缓解**：R11 版本偏斜（Med）→ optionalKey + 新旧 payload 双向测试。
- **体量**：Small。**覆盖**：P2-AC-5。
- **Verification**：级别 **MEDIUM → Single**。阈值 4.0/5.0。

#### Step P2-2 — 能力解析：绑定分支 [DRAFT]

- **目标**：`capabilities.ts:225-228` 的 transport 硬拦截替换为三分支：已绑定 → 绑定内解析；`acp` 未绑定 → `unbound_transport`；`cli-bridge|http` → `unsupported_transport`。
- **产出**：`apps/server/src/mcp/toolkits/hq/capabilities.ts`、`capabilities.test.ts`。
- **成功标准**：
  - 绑定 + 实例健康 → `ok` 且 `providerInstanceId === 绑定实例`、无 `fallback`。
  - 绑定实例禁用 → `provider_disabled`（点名实例）。
  - 绑定实例不在 capable / 项目未启用 → `no_capable_provider`。
  - 任何情况下不返回绑定以外的实例。
  - 未绑定路径与现有 36 个测试行为不变。
  - `resolveCapabilityDispatch`（`:374-400`）同样遵守绑定。
- **子任务**：(1) 抽出 `resolveBound(agent, instances, options)`，复用现有 Rung 0/1 的模型匹配；(2) 改写 `capabilities.test.ts:167` 的 `it.each`；(3) 新增「绑定不回退」负向用例（池内有其他健康 driver 仍失败）；(4) 更新 `:8-13` 头注释。
- **Depends on**：Step P2-1。**Parallel with**：Step P2-5。**Agent**：opus。**Wave**：2。
- **风险+缓解**：身份冒名（High）→「池内存在其他 capable driver 仍不回退」必测；`model: ""`（Low）→ 走 Rung 1 默认模型并补用例。
- **体量**：Medium。**覆盖**：AC-10′（解析侧）、P2-AC-1/2/3/5。
- **Verification**：级别 **HIGH → Panel**（3 独立评审，均分 ≥4.0 且无单项均分 <3.0）。
- **Test Cases to Cover**：
  - **P2-AC-1 绑定解析不回退**：`[unit] Given agent={transport:"acp", providerBinding:{instanceId:"acp-1"}, model:"m"}，instances=[codex(健康), acp-1(健康, models:[m])]，When resolve，Then ok 且 providerInstanceId="acp-1"、无 fallback`
  - `[unit] Given 同上但 acp-1 enabled=false，When resolve，Then provider_disabled 且 message 含 "acp-1"`
  - `[unit] Given 同上但 acp-1 不在 orchestrationCapableInstanceIds，When resolve，Then no_capable_provider，绝不返回 codex`
  - **P2-AC-2 / P2-AC-3**：`[unit] Given transport="acp" 且无绑定，When resolve，Then unbound_transport`；`[unit] Given transport ∈ {cli-bridge, http}，When resolve，Then unsupported_transport（table-driven）`

#### Step P2-3 — 派活与主持人座位走通 ACP 实例 [DRAFT]

- **目标**：`dispatchTask` / `provisionSeat` 对绑定联系人端到端可用；失败点仍可见。
- **产出**：`apps/server/src/mcp/toolkits/hq/dispatch.ts`（仅预检）、`dispatch.test.ts`、`apps/server/src/orchestration-v2/HqModeratorReactor.test.ts`。
- **成功标准**：
  - `thread.create` 命令的 `modelSelection.instanceId` 等于绑定实例。
  - 幂等键不变（`dispatch.ts:70-77`）。
  - 子线程仍无 `seatThreadId`、无 HQ 凭证（`dispatch.test.ts:257` 断言延续）。
  - 绑定实例未安装 / 未认证时**预检拒绝**并点名实例，而非笼统的 `no_capable_provider`（`isDispatchHealthy` 在 `dispatch.ts:261` 已把不健康实例滤出池外）。
- **子任务**：(1) `dispatch.ts:258-278` 在过滤前保留绑定实例的健康信息，预检失败走 `recordPreSpawnFailure`（`:188-205`）；(2) `dispatch.test.ts` harness 增加「绑定 ACP 实例」provider fixture；(3) `HqModeratorReactor.test.ts` 增加 `acp` 主持人开座（P2-AC-6）；(4) 复核 worktree 路径是否传到 `session/new` 的 `cwd`（`AcpSessionRuntime.ts:2284-2288`，未核实）。
- **Depends on**：Step P2-2。**Parallel with**：Step P2-4（文件不相交）。**Agent**：opus。**Wave**：3。
- **风险+缓解**：R4 异构缺口（Med）→ Step P2-6 的真实 ACP 回放 E2E 兜底；post-spawn 失败（Med）→ `recordPostSpawnFailure`（`dispatch.ts:207-235`）已有，补一条 ACP 场景用例。
- **体量**：Medium。**覆盖**：AC-03/16/17（回归）、AC-10′（派活侧）、P2-AC-6。
- **Verification**：级别 **HIGH → Panel**。

#### Step P2-4 — Web：绑定选择器与提示文案 [DRAFT]

- **目标**：添加联系人时可绑定 ACP provider 实例；提示不再一刀切。
- **产出**：`apps/web/src/components/settings/HqRegistrySettings.tsx`、`HqRegistrySettings.browser.test.tsx`、`apps/web/src/hq/registry.ts`、zh 词条。
- **成功标准**：
  - transport=`acp` 时出现实例选择器，数据来自 `useEnvironmentProviders()`（`apps/web/src/state/environments.ts:60`，返回形状未核实），并按 `isAcpSessionDriver(driver)`（`apps/web/src/acpSessionDrivers.ts:8-10`）过滤。
  - `addAgent` intent 携带 `providerBinding`。
  - `:511-517` 提示拆成两句（acp / cli-bridge+http）。
  - `HqRegistrySettings.browser.test.tsx:221` 同步。
  - `pnpm run i18n:check` EXIT 0。
- **子任务**：(1) 状态 + 选择器；(2) 文案（保留 `data-phase2-hint`）；(3) browser test；(4) zh 词条。
- **Depends on**：Step P2-1。**Parallel with**：Step P2-2/3。**Agent**：sonnet。**Wave**：2。
- **风险+缓解**：BYO 静默失败（Med，同计划书 L1219-1226）→ 未绑定提交时内联提示「不绑定则不可派活」。
- **体量**：Small。**覆盖**：P2-AC-4。
- **Verification**：级别 **MEDIUM → Single**。

#### Step P2-5 — HQ 读工具 seat 门禁 [DRAFT]

- **目标**：`t3_hq_threads`、`t3_hq_thread_memory` 与 `t3_hq_read` 同一门禁。
- **产出**：`apps/server/src/mcp/toolkits/hq/handlers.ts`、`handlers.test.ts`。
- **成功标准**：
  - 非 seat 调用两工具均得 `caller thread is not an HQ seat`。
  - seat 调用结果与现状逐字段一致。
  - 先做调用方普查，确认没有合法的非 seat 读者（web 走 settings / WS；是否存在其他调用方未核实）。
- **子任务**：(1) 在 `handlers.ts:537`、`:619` 开头加 `callerSeatThreadId` + `findCallerSeat`（模式同 `:178-183`）；(2) 正负向测试各一；(3) 普查结论写回本节。
- **Depends on**：无。**Parallel with**：Step P2-1/2。**Agent**：sonnet。**Wave**：1。
- **风险+缓解**：误伤合法读者（Med，同计划书 L566）→ 普查先行；若确有「用户经 MCP 读」的需求，改为显式用户身份，不放宽门禁。
- **体量**：Small。**覆盖**：P2-AC-7。
- **Verification**：级别 **MEDIUM → Single**。

#### Step P2-6 — E2E + 文档收口 [DRAFT]

- **目标**：真实 ACP 回放下的混群无头 E2E；文档回到恢复口径。
- **产出**：`apps/server/src/orchestration-v2/HqFlagshipE2E.test.ts`（新增 S14）、旗舰计划书、完成报告。
- **成功标准**：
  - S14：claude（内置）+ 绑定 `acpRegistry` 实例的联系人同群，任务分派后两者子线程各自无头完成。
  - ACP 侧用 `apps/server/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit.ts:97-107` 的 `AcpRegistryOrchestratorReplayHarness`（真实适配器 + 回放 agent 脚本，无 live LLM）。
  - 断言绑定子线程的 `modelSelection.instanceId` 与审计行。
  - S13 fixture 重放仍确定。
  - 计划书 L146/L148 替换为 AC-10′/AC-12′，L1309/L1311 的 E2E 清单同步。
  - 完成报告 §7 #3 关闭；§4 L86 与计划书 L1343/L1434 的路径及「经 AcpRegistrySessions」表述更正。
- **子任务**：(1) 在 `HqFlagshipE2E.test.ts:277` 的 `makeHarness` 扩展 providers 选项；(2) S14 用例；(3) 文档改写。
- **Depends on**：Step P2-2/3/4/5。**Agent**：opus。**Wave**：4。
- **风险+缓解**：E2E 不稳定（Med）→ 沿用 `TestClock` + ndjson fixture（`apps/server/src/orchestration-v2/testkit/fixtures/hq-flagship-e2e-s1.ndjson`，路径解析见 `HqFlagshipE2E.test.ts:496-501`）；全程禁用 live LLM。
- **体量**：Medium。**覆盖**：AC-10′、AC-12′。
- **Verification**：级别 **HIGH → Panel**。

**门禁（每步）**：根 `pnpm typecheck` EXIT 0；`pnpm run i18n:check` EXIT 0；`pnpm knip:check:exports` EXIT 0；lint 0 error；受影响测试文件全绿（测试命令在 /plan-task 时固化）。

## Notes

- **必做的文档更正**：`apps/server/src/provider/Drivers/AcpRegistrySessions.ts` **不存在**；真实路径是 `apps/server/src/provider/AcpRegistrySessions.ts`（`:41` class、`:147` `importSession`、`:271` layer）。错误出现在完成报告 §4 L86、计划书 L1343、L1434。
- **未核实清单（实现前先查）**：
  1. worktree 路径如何传到 ACP `session/new` 的 `cwd`（`AcpSessionRuntime.ts:2284-2288`）。
  2. ACP 实例的 `installed` / `status` / `auth.status` 如何填充，`isDispatchHealthy`（`dispatch.ts:112-121`）对它们是否给出正确结论（ACP 就绪来自 probe 而非登录，见 `apps/web/src/acpSessionDrivers.ts:4-6` 注释）。
  3. 生产装配是否走 `ProviderAdapterRegistry.layerFromProviderInstanceRegistry`（`ProviderAdapterRegistry.ts:62-66`）。
  4. `useEnvironmentProviders()` 的返回形状与实例 → 模型列表。
  5. `t3_hq_threads` / `t3_hq_thread_memory` 的现有调用方普查。
  6. 是否存在按线程过滤 MCP toolkit 的机制（本稿只确认注册是全局的）。
  7. `resolveCapabilityDispatch` 中 `capability` 是否参与实例筛选，还是仅用于审计 reason。
  8. 回放 agent 脚本 `apps/server/scripts/acp-replay-agent.ts`（由 `AcpRegistryAdapterV2.testkit.ts:57` 的相对路径推出）是否存在。
- **未决问题（默认假设已写成可测行为）**：
  - Q1 `cli-bridge` / `http` 是否保留字面量？默认：保留并继续 `unsupported_transport`（P2-AC-3）。若决定移除，另开契约清理任务。
  - Q2 HQ 表单是否要就地创建 provider 实例？默认：不做，先在 Provider 设置添加再到 HQ 绑定（P2-AC-4）。
  - Q3 是否接受新增错误码？默认：新增 `unbound_transport`（P2-AC-2）。
- **不在本任务**：工具包级「派活子线程排除 HQ toolkit」（KD-P2-6）、跨 environment 绑定、`cli-bridge|http` driver。
