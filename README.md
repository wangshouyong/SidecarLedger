# SidecarLedger

**让 DeepSeek Harness 在写代码时，留意项目里已经有的实现。**

SidecarLedger 是一个面向 DeepSeek Harness（DSH）的开发辅助插件。它在调研结束时提醒主 AI 比较设计方案，在修改代码后指出值得复查的调用位置，例如绕过公共封装、重复实现同一逻辑，或删除了导出却留下旧调用方。

插件跟随现有开发对话工作。你照常描述需求即可，无需新命令、额外的模型密钥或独立数据库。

**0.23.0** · 适配 **DSH 0.2.2-rc.5** · 支持 **JavaScript、TypeScript、JSX、TSX、Vue**

[安装](#安装) · [工作方式](#工作方式) · [配置](#配置) · [测试](#测试) · [许可](#许可)

## 页面为什么又写了一次 `fetch`？

假设 `services/Tasks.ts` 已经提供了加载任务列表的函数。

```ts
export function load() { return fetch('/tasks') }
```

给页面加刷新按钮时，AI 在 `ui/Panel.tsx` 里把原来的 `load()` 换成了直接请求。

```diff
- export function Panel() { return load() }
+ export function Panel() { return fetch('/tasks') }
```

在这个例子里，DSH 本轮读过公共函数，也返回了页面修改前后的代码。SidecarLedger 在下一次主请求中标出了两个相关位置。

```text
直连与封装匹配 ui/Panel.tsx:1 ↔ services/Tasks.ts:1
```

主 AI 可以沿这两个位置检查 `load()` 是否还负责鉴权、缓存或错误处理，再判断刷新操作应该复用它，还是确实需要独立请求。插件不会擅自替换代码，也不会弹窗打断编辑。

这条提示来自可复现的[离线示例](<source/test/offline-smoke.test.mjs>)。它进入主 AI 的上下文，聊天窗口里不一定会原样显示。

## 安装

[下载 0.23.0 安装包](<sidecar-ledger-dsh-0.23.0.tgz>)，或使用本仓库的 [source 目录](<source/>)。宿主版本要求见[插件清单](<source/package.json>)。

> 仓库根目录的 SQLite 核心和 `dsh-bundle` 下的旧适配器供旧项目使用。安装 0.23.0 只需上面的安装包或 `source` 目录。旧版文档可查看 [English](https://github.com/wangshouyong/SidecarLedger/blob/adapter-v0.4.1/README.md) · [简体中文](https://github.com/wangshouyong/SidecarLedger/blob/adapter-v0.4.1/README.zh-CN.md)。

1. 如果已启用旧版 SidecarLedger，先保存原配置并停用旧版，避免重复加载同一个入口。
2. 在 DSH 中将下面的文件路径换成你下载到本机的绝对路径，发送给助手。

   > 请用插件管理器安装并启用 `D:\Downloads\sidecar-ledger-dsh-0.23.0.tgz`，完成后核对插件版本和启用状态。

   如果使用源码，在 DSH 的「插件 → 添加插件」中选择解压后的 `source` 目录。请选择包含[插件清单](<source/package.json>)的那一层。目录安装会链接到本地源码，请保留该目录。

3. 在插件列表中确认 **SidecarLedger 开发指引** 已启用，版本为 `0.23.0`。若宿主提示需要重启，按提示操作后再打开新会话。

### 第一次使用

找一个已有公共请求函数的页面，照常向 DSH 描述你想要的效果。

> 给任务列表加一个刷新按钮。刷新时保留筛选条件，加载失败时保留上一次成功的数据。

观察 AI 是否检查了现有请求入口、数据由谁维护，以及刷新失败会影响哪些状态。已有实现合理时，保留它也可以是正确的设计决定。

## 工作方式

| 时机 | 插件做什么 |
| --- | --- |
| 接到开发任务 | 提醒主 AI 区分用户目标、明确约束、可选建议和待验证假设。 |
| 调研结束，准备设计 | 观察 DSH 原生 Todo 的 `GATE` 信号，提醒主 AI 比较不同方案的代价与影响。 |
| 阅读和修改代码 | 利用本轮已有的工具结果，比较名称、参数结构、数据访问、操作行为、返回结构、调用位置、替换关系和行为差异。 |
| 继续开发或验证 | 每次主请求最多补充 3 条增量线索。观察到相关代码变化后撤回过期线索。连续叠加条件或反复验证失败时，也可能提示重新核查根因。 |

### 什么时候会触发 GATE？

新增功能、交互改造或结构性重构通常需要比较方案。插件会提醒主 AI 在原生计划里单列以下待办项。

```text
[GATE] 完成项目调研，进入方案设计
```

固定项先登记为 `pending`，调研完成后由主 AI 单独调用一次 `todo_write` 标记为 `completed`。插件收到成功回执后，在下一次有效主请求中加入一次设计提醒。你无需手动勾选。

纯排查、查依赖和明确的单步修复通常不需要这一步。原生 Todo 不可用、直接登记为完成，或完成时同时调用其他工具，都不会触发这次提醒。详见 [GATE 触发条件](<source/GATE.md>)。

### 能力边界与数据处理

- **覆盖范围取决于本轮读到了什么。** 插件不会全仓扫描、自动补搜或在 Shell 改动后自行读文件。没有提示也可能是覆盖不足。
- **相似代码需要结合业务判断。** 搜索结果只能提供候选位置。兼容分支、不同的错误策略或有意隔离的模块都可能需要保留。
- **不额外调用模型。** 提示会占用主模型上下文，仍可能产生相应的 token 费用。进入模型请求的内容由宿主和所选模型服务处理。
- **只在内存中跟踪本轮证据。** 插件不读写旧账本，重启后不恢复旧提示或失败计数。DSH 自身的会话记录仍由宿主管理。

## 配置

安装后可直接使用[随包默认配置](<source/cordis.patch.yml>)。如需调整，请在 `sidecar-ledger-development` 条目中保留完整的 `config`。同名覆盖可能替换整段配置。

```yaml
config:
  architectureMode: assist
  thinkingRules: true
  designGate: true
  ruleEvidence: true
  nativeDiscovery: guided
```

| 想要的效果 | 在默认配置上修改 |
| --- | --- |
| 只看代码证据 | `thinkingRules: false`，同时关闭 GATE |
| 保留思维引导，关闭方案设计提醒 | `designGate: false` |
| 只保留思维引导和 GATE | `ruleEvidence: false` |
| 保留代码检测，忽略 `grep` 和 `glob` 候选 | `nativeDiscovery: 'off'` |
| 关闭全部插件提示 | `architectureMode: 'off'` |

从 0.22.0 升级后如果没有提示，请先检查旧配置中的 `hybridReview` 和 `architectureMode`。具体规则见[升级与回退说明](<source/README.md#从-0220-升级>)及[变更记录](<source/CHANGELOG.md>)。

## 测试

使用 Node.js 24 和 npm 11，在仓库根目录执行以下命令。测试使用模拟宿主事件，不需要启动 DSH 或连接模型服务。

```sh
cd source
npm test --offline
```

如果只想验证公共请求函数的例子，可以在 `source` 目录单独运行这项测试。

```sh
node --test test/offline-smoke.test.mjs
```

0.23.0 的源码和解包版本分别通过 **110 项离线测试**，其中包含 21 项取消、跨窗口和验证计数相关的边界用例。这些测试验证了插件在给定输入下的行为。实际项目中 AI 是否采纳提示、最终方案是否更好，仍需通过业务验收判断。

## 许可

本项目采用 [SidecarLedger Limited Use License 1.0](<source/LICENSE>)。允许个人非商业使用、非商业学术研究与教学，以及企业内部非生产验证。企业生产使用、商业产品集成、付费客户项目等需要事先取得[单独书面授权](https://github.com/wangshouyong/SidecarLedger/issues/new?template=commercial-authorization.md)。转载或分发前请查阅许可原文。

[第三方组件及许可声明](<source/core/THIRD-PARTY.txt>)
