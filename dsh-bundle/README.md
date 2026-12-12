# SidecarLedger 开发路线选择

适配器 v0.4.0 将 SidecarLedger 本体 v0.3.0 接入 DSH 普通开发会话。模型在工作区读取源码后，如果下一步涉及需要你决定的取舍，可以调用 `sidecar_route_choice`。DSH 会在原生问答面板中展示引用的源码位置、下一步操作和两个选项。是否提出问题取决于模型判断。

本包允许非商业学术研究与教学、个人非商业使用，以及企业内部非生产验证。商用须事先取得版权方的单独书面授权，包括内部生产部署、商业产品集成和付费客户项目。[许可全文](LICENSE) · [联系商用授权](https://github.com/wangshouyong/SidecarLedger/issues/new?template=commercial-authorization.md)

## 安装与使用

1. 使用 DSH `0.2.2-rc.5`。在插件管理器的 **Add plugin**（添加插件）中选择本目录。包通过 `sidecar-ledger-development` 注册普通开发入口。
2. 在普通根会话中提交开发任务。路线工具要求该会话自本次用户输入起，通过 DSH `read` 成功读取当前工作目录里的文件。模型须从最近 32 份有效读取记录中引用原文。Fork 出来的根会话使用自己的读取记录，子代理不提供此工具。
3. 收到问题时，可以选择继续原授权工作，或要求只读评估替代路线。也可以跳过或输入纠偏。纠偏会更新当前目标，撤回旧提议。选择只读评估后，实施改动仍需单独授权。普通 `write` 和 `edit` 继续执行 DSH 的工具权限检查。

## 设置探索范围

在宿主 `sidecar-ledger-development` 行的 `config.refactorPreference` 中填写下表任一值，省略时使用 `balanced`。在任务文本的第一行单独填写 `refactorPreference=conservative`、`refactorPreference=balanced` 或 `refactorPreference=exploratory`，可以覆盖本次任务的宿主设置。以下任务会按探索档处理。

```text
refactorPreference=exploratory
调整提议校验，保留现有调用方。
```

| 档位 | 首次读取与形成路线时的探索范围 |
| --- | --- |
| `conservative` | 从当前实现和直接受影响的调用约定入手，优先形成最小兼容改动。只有该路径出现具体障碍才深入相邻实现。 |
| `balanced` | 核对当前实现、直接调用方和已有复用点。若源码表明局部重构可避免重复或返工，再与直接改动比较。 |
| `exploratory` | 沿相关依赖追查相邻模块、状态归属和接口边界。若证据支持结构性替代方案，比较迁移、兼容、验证与回退成本。 |

首行按原样匹配，接受 LF 和 CRLF 换行。正文里的示例、带空格的指令和自然语言都沿用宿主默认档。每条新用户任务重新取值，原生面板中的自定义纠偏也按新输入处理。重开同一已入账任务时使用该任务的档位，下一条任务可以使用新的宿主默认值。档位用于指导模型检查哪些源码、比较哪些候选路线。三个档位共用同一套证据要求、提问条件、展示预算和授权边界。

## 本机账本

首次成功读取符合条件的工作区文件时，适配器会在 DSH 数据目录的 `sidecar-ledger` 子目录创建 SQLite 账本。每个会话使用独立数据库。数据库可能包含任务文本（含首行指令）、有效档位、宿主消息及调用标识、绝对文件路径、读取行号与摘要、提问所引的源码片段，以及提议和回答。超过账本长度上限的文本保存摘录和 DSH 来源引用，完整原文保存在对应的 DSH 会话中。共享账本前请审阅这些内容。在插件管理器停用本包即可停止接入，已有账本会保留。

新任务建账后通过单独一次 `host.configure` 启用原生提问。若进程恰好在这两次提交之间退出，重开时会保留已提交的 `off` 模式，宿主可显式配置为 `interactive`。已有账本上配置的 `off` 或 `shadow` 也在重开后继续生效。

## 测试

从包含本目录的发布根目录运行以下命令。测试使用包内本体源码作为读取样本。

```sh
node global-adapter.test.mjs --contract-only
```

此命令使用 Node.js 24 运行包导出、显示资源和问题构造测试。验证原生工具集成时，在 DSH `0.2.2-rc.5` 的 shell 中运行完整测试。

```sh
node --test global-adapter.test.mjs
```

完整测试通过 `DSH_INSTALL_DIR` 加载宿主依赖，Desktop 还通过 `DSH_NODE_EXECUTABLE` 加载打包在 ASAR 内的模块。测试在临时工作区用宿主组装三档提示，执行真实的 DSH `read`、`write`、`edit` 和 `ask_user_question` 工具，并核对新任务、恢复和纠偏后的 SQLite 记录。问题由测试应答器回答。桌面面板的显示以及模型在日常任务中的提问时机需要另行观察。
