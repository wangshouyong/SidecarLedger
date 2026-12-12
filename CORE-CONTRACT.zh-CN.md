# 旁路本体接口契约 v0.3.0

本体独立于 DSH，通过本地 JavaScript 接口和命令行操作单个 SQLite 文件。适配器可按以下契约接入自己的 Agent 执行环、用户消息与裁决界面。

## 运行与边界

- 支持 Node.js 22 LTS（22.16.0 起）及 24.0.0 以上版本，使用内置 `node:sqlite`。22.x 的最低版本取决于事务回滚使用的 `database.isTransaction`。各测试版本及运行结果见[公开 CI](https://github.com/wangshouyong/SidecarLedger/actions/workflows/ci.yml)。数据库事务同时提交审计事件、查询投影与幂等收据。SQLite 使用 WAL、完整同步和写事务，数据库文件与其 WAL 应位于同一台机器的本地文件系统。数据库格式以 `application_id` 和 `user_version` 标识。
- API 以 `openLedger(file)` 返回 `host`、`agent` 和 `close`。宿主绑定真实用户及工具来源，只把 `agent` 方法注册给模型。命令行是有数据库访问权限的本机操作者入口。持有宿主接口或数据库写权限的进程属于可信边界。
- 本体根据输入证据和策略决定是否提交提议。证据是否支持模型的语义归因仍由复审节点判断。实际界面展示、用户身份验证、暂停或派发 DSH 工具以及恢复 Agent 循环由宿主接入负责。
- 业务结果使用 `status`。入参错误、版本冲突、对象找不到、操作标识冲突抛出 `LedgerError` 与稳定的 `code`。业务拒绝也可重放。变更命令需要 `opId`，同任务同入口同操作标识重放返回原业务收据并标记 `replayed`，不同参数则报冲突。重放收据只用于对账。待处理消息状态变化后重试业务判断时使用新的 `opId`。适配器依据当前投影、待处理用户消息和未使用授权决定能否派发。

## 数据与操作

公共 ID 为非空短字符串，可含字母、数字、点、下划线、冒号、斜线或连字符。所有变更传一个对象。除 `startTask` 外以 `taskId` 定位，模型写入传当前 `revision`。原始来源用稳定引用或对象 ID 表示，保留能核查事实的最小内容。

| 入口 | 操作及要求 |
| --- | --- |
| `host.startTask` | `taskId, opId, goal, sourceRef, route, refactorPreference?`。`route` 可为 `null` 或 `{id, label}`，表示已授权的保守路线。创建第 1 个目标版本及关联用户需求证据。初始偏好默认为 `balanced`，默认关闭对外裁决。 |
| `host.configure` | `taskId, opId, mode, policy?, refactorPreference?`。`mode` 必填，可为 `off`、`shadow` 或 `interactive`。宿主只改偏好时传当前 `mode`。省略 `policy` 或 `refactorPreference` 分别保留当前值。有效配置有变化返回 `status=configured`，相同配置返回 `status=unchanged`。 |
| `host.recordFact` | `taskId, revision, opId, id, kind, sourceRef, text`。`kind` 为 `user-message`、`code`、`tool-result`、`validation` 或 `attempt`。`attempt` 额外传 `issueKey, attemptId, outcome`，其中 `outcome` 为 `success` 或 `failure`。`validation` 代表已成功的验证，额外传它支持的 `actionKey`。同一来源事实与同一操作尝试去重，重复请求返回已有的证据 ID。 |
| `agent.recordObservation` | `taskId, revision, opId, id, kind, issueKey, entityKey, evidenceRefs, text`。`kind` 为 `sync-point`、`patch-layer`、`listener-source`、`existing-state-coupling` 或 `affected-file`。`entityKey` 是该对象的规范标识，同一问题同一对象只计一次。必须挂当前版本的宿主证据。 |
| `agent.writeEntry` | `taskId, revision, opId, id, type, status, text, evidenceRefs`。`type` 为 `constraint`、`assumption`、`dru` 或 `task`。约束再带 `classification=hard/soft/candidate`。可选 `decisionImpact, voi, dependsOn, trigger, rollback, verify`。模型状态为 `open/active/pending-evidence/obsolete`。人类裁决通过独立入口追加。 |
| `agent.review` | `taskId, revision, opId, issueKey, evidenceRefs, candidate, affectsRoute, reason`。有据候选独立触发，工具也会聚合同一问题的信号。`affectsRoute` 为真时升高 VoI。对外提议可照常受配置和证据要求限制。 |
| `agent.requestDecision` | `taskId, revision, opId, proposal`。提议形状见下文。校验成功在影子模式留痕，在交互模式预留展示名额并登记，返回稳定提议 ID。 |
| `host.receiveUserMessage` | `taskId, opId, messageId, sequence, sourceRef`。可信适配器在消息进入宿主收件箱、尚未完成分类时写入。`sequence` 随实际用户消息顺序严格递增，消息 ID 可幂等重放。 |
| `host.classifyUserMessage` | `taskId, opId, messageId, disposition`，按收件顺序处理。`unchanged` 保持版本，`revise` 必须再传 `goal, route`，递增目标版本、保存来源证据、使旧提议与未消费授权失效，并登记一次定义层复审。 |
| `host.claimDelivery` | `taskId, opId, proposalId`。在调用界面之前持久化投递占用，返回稳定 `deliveryId`。已取得的投递只能按同一 ID 对账，由宿主保持传输幂等。 |
| `host.confirmDelivery` | `taskId, opId, proposalId, deliveryId, result`。`result` 为 `shown` 或 `not-shown`，后者只用于确认界面从未显示。由于故障无法确认时保留占用。 |
| `host.answer` | `taskId, opId, proposalId, deliveryId, answer, sourceRef`。必须由宿主验证真实用户操作，`answer` 为选项 ID 或 `skip`。 |
| `host.expire` | `taskId, opId, proposalId`。时钟达到提议截止时间后追加超时事件。注册后未投递的提议释放展示预留。 |
| `host.consumeGrant` | `taskId, revision, opId, grantId, scope, actionKey`。作用域与动作键必须完全匹配，当前版本且无待分类用户消息才可消费。每条授权仅消费一次。 |
| `agent.status` / `host.status` | `taskId`。读取同一数据库快照下的当前目标、账本、复审、提议、预算与待分类消息。`host` 额外读取活跃授权与未对账投递。 |
| `host.events` | `taskId, after?, limit?`。按审计序号读取事件。本地查询默认 100 条，支持分页。 |

### 任务级重构偏好

`refactorPreference` 描述用户愿意在当前任务中考虑哪种路线。`conservative` 优先考虑局部改动，`balanced` 权衡局部改动与结构调整，`exploratory` 鼓励比较有证据支撑的结构替代方案。仅接受这三个精确字符串，显式传 `null` 或其他值抛出 `LedgerError`，错误码为 `invalid_input`。`host.status` 与 `agent.status` 的顶层 `refactorPreference` 是当前值，跨目标修订保留。

`proposals[].refactorPreference` 固定为提交时的偏好。`host.events` 中 `decision.evaluated` 包括未登记的判断，`decision.shadowed` 与 `decision.registered` 包括已保存的提议，三者的 `data.refactorPreference` 均为评估时的值。随后关闭提议及 `user.decision` 事件记录各自发生时的值。旧库缺少此字段的任务与提议在快照中读为 `balanced`，旧审计事件保持原貌，读取方可将缺失的历史偏好解释为 `balanced`。按原参数及 `opId` 重放返回原始收据。

单独更新偏好只改变后续路线比较所用的上下文，保留目标版本、现有提议和授权。三档共用同一套复审门槛、投递预算、证据去重、拒绝冷却和一次性授权规则。展示次数由策略与投递状态决定，选择某个偏好不授予评估或实施权限。

### 策略值

默认策略 `v0.2-default` 为 `syncPoints=3` 同时 `patchLayers=2`，或 `consecutiveFailures=2`，或 `listenerSources=2` 且与既有状态耦合。成功尝试重置连续失败次数。校准由宿主提供新 `policy.version`，并按需覆盖以上四个计数及 `budget, ttlMs, repeatDelayMs`。默认每任务展示预算 2，上限 3，提议有效期 10 分钟，连续拒绝两次后同一问题重新提议至少间隔 15 分钟。同一任务内，相同策略版本只能对应一组参数。影子与内部复审不占展示预算。

### 提议与恢复

`proposal` 需要 `id, issueKey, basisKey, level, owner, stage, materialRework, routeChanges, canCheckFirst, problem, question, checkpointId, nextStep, rationale, evidenceRefs, defaultOptionId, options`。`level` 为 2 或 3。`owner` 为 `user/agent`，`stage` 为 `shared-work/commit`。工具只对拥有用户取舍、已经分叉、有返工代价、且无法先及时查证的提议开放对外路径。工具可记录过早的检查结果并保留内部复审。

每个选项带 `id, label, route, scope, actionKey, cost, impact, currentMetric, expectedMetric, rollback, verify, feasibility`。需同时提供 `keep` 保守选项和 `change` 替代选项，默认指向保守选项。`keep` 的 `scope=continue`，其 `actionKey` 可为现有授权路线 ID 或 `null`（本次没有保守实施路径）。`change` 的 `scope=evaluate/implement`，需指定具体 `actionKey`。`feasibility=unknown/supported`。实施选项始终需要 `supported` 且附 `verificationRefs`，这些引用必须是当前版本且 `actionKey` 与选项一致的宿主验证事实。用户可以授权评估尚未验证的方案。

用户选择 `evaluate` 或 `implement` 后，生成绑定到目标版本、选项范围和动作键的一次性授权。选 `keep`、`skip` 或超时仅恢复已授权路线，没有可继续的路径则返回受阻。若有待分类用户消息，提议登记、领取投递、用户答复和授权消费暂缓。对账仍可收录界面是否显示。目标变更后旧提议和授权不可驱动当前版本。切换交互模式或策略使待裁决提议失效。宿主通过 `host.events` 的 `decision.invalidated` 事件撤下已显示的旧选项。已显示的提议始终计入预算，已领取但未对账的提议占用名额。持久化历史用于可靠对账与审计。同一问题同时只保留一条进行中的交互提议，相同证据或同一实质依据不重复弹出。用户拒绝后须有新的宿主证据或由新证据支撑的观察；连续拒绝触发冷却。跳过和超时不记为拒绝。
