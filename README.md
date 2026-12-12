# SidecarLedger — a local decision ledger that makes an AI coding agent ask before committing to a product fork

[![Core CI on Linux and Windows](https://github.com/wangshouyong/SidecarLedger/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/wangshouyong/SidecarLedger/actions/workflows/ci.yml)

You ask your AI coding assistant to add an **Export** button to an orders page. It builds one. You click it and get the 20 orders on screen. You meant all 800 orders that matched your filter. The button works, the tests pass, and someone still has to redo the export.

**SidecarLedger gives a coding assistant a way to ask you that question before it writes the wrong behavior.** It remembers your answer and what you agreed the assistant could do next. It runs in Node.js and is designed for people building or extending AI coding agents.

[简体中文](README.zh-CN.md) · [Runnable example](examples/model-selector.mjs) · [Permitted uses and commercial authorization](#permitted-uses-and-commercial-authorization)

## Three moments when it helps

### “Add an export button to the orders page”

The assistant reads the page and finds a date filter and a table that shows 20 rows at a time. It can work out where the button goes. When it reaches the code that fetches the rows, the requirement leaves a choice open. **“Should the download contain the 20 orders on this page or all 800 that match your filter?”** If you choose all 800, switching pages should have no effect on the export. This is an illustrative scenario.

### “Let me switch models inside a chat”

Either design needs to remember which model you picked for this chat. The assistant can finish that shared work. The question comes when it builds the menu. **“Should the menu list every model the gateway offers, or just the ones you enabled in Settings?”** This choice came up in a recorded development task. If the request already says “enabled models only,” the assistant has its answer. [Evaluation results](#what-have-we-tested)

### “First, check what would change if we replaced the picker”

The app defaults to `compact`, but you selected `detailed` for this chat. Choosing a read-only evaluation lets the assistant inspect which value the new component should display. Editing the component requires separate authority. Now consider a second run. While the question is open, you say, “Just document how it works today.” Once the host records the new goal, a late click on the old question cannot authorize the earlier plan. The example below exercises both paths.

## Why ask at that particular moment?

We paused the model-switcher task at two points. Just before the assistant saved the current model, either answer about the menu would have led to exactly the same storage code. Just before it wired up the menu, the answer determined which list the next line would read. That gave us a design rule: **finish the work both routes need. Ask when the answer changes the next action and guessing wrong would mean doing it again.**

Two replays we excluded taught us something else. In each, the user's correction had already reached the inbox before the proposed action, even though it appeared in the chat transcript later. Judging by the transcript alone would have given the assistant credit for a question it was already too late to ask. The ledger tracks receipt and handling separately. It holds an old grant while a new message awaits review and invalidates the old choice if the goal changes.

## How a choice travels through the code

1. **The assistant identifies the choice.** In DSH it quotes a line it actually read during this turn, names its next action and explains what the user needs to decide. The model judges whether the line supports the question. The adapter checks that the quoted text appeared in the read result. [Source check](dsh-bundle/global.js)
2. **The ledger checks whether the question can be shown.** It checks the goal revision, evidence references, previous proposals and remaining question budget. A host can use shadow mode to record questions it would have asked. Interactive mode allows two displayed questions per task by default. [Ledger rules](sidecar-ledger.mjs)
3. **The host acts on the answer.** A read-only evaluation gets a single-use grant tied to that goal revision and action. SQLite stores the decision and its receipt so a restarted host can tell whether the grant has been spent. The host retains control over file access. [Runnable example](examples/model-selector.mjs) · [Concurrency tests](ledger-concurrency.test.mjs)

## How far should the assistant explore a refactor?

Suppose the task is to fix three panels that occasionally scroll out of sync. `refactorPreference` guides the assistant's search for alternatives before it proposes a change.

| Setting | What to inspect on this task |
| --- | --- |
| `conservative` | Trace the existing scroll listeners and look for a local fix you can verify. |
| `balanced` (default) | Start locally. If all three listeners need the same fix, compare it with sharing the synchronization logic. |
| `exploratory` | Even when a local fix is viable, investigate whether one scroll container could work and what that would mean for keyboard focus and independent scrolling. |

If you ask whether the panels are worth refactoring, the assistant should give its recommendation in chat. For example, a local fix could stop stale scroll updates. Sharing synchronization could also remove repeated fixes across the three listeners, at the cost of checking focus and independent scrolling again. You decide whether to implement it. The route panel is for an unresolved choice that blocks an actual next step.

In DSH, put the setting on the first line of the task message:

```text
refactorPreference=exploratory
Fix the scrolling glitch. Preserve keyboard focus and independent scrolling in each panel.
```

All three settings must respect the explicit requirement to preserve independent scrolling. A vote to evaluate a route still grants only a read-only evaluation. The next ordinary task uses the host's configured default. Other hosts can set the preference through `host.startTask` or `host.configure` and read it back from the task snapshot and proposal records. [API contract](CORE-CONTRACT.zh-CN.md) · [DSH adapter guide](dsh-bundle/README.md)

## Try it locally

Use Node.js 22 LTS from 22.16.0 onward, or Node.js 24+. The core uses SQLite’s `database.isTransaction` for rollback. CI runs the commands below on 22.16.0, 22.23.4 and 24.14.1. This checkout contains [core v0.3.0](package.json) and [DSH adapter v0.4.1](dsh-bundle/package.json). The example scripts the conversation and uses a real temporary SQLite database. It runs offline with no API key or third-party npm packages.

```sh
git clone https://github.com/wangshouyong/SidecarLedger.git
cd SidecarLedger
node examples/model-selector.mjs
```

Look for `implement scope rejected` when the host tries to spend a read-only grant on an edit. Then look for `old choice=not-open (invalidated)` after the correction. The example inspects the value a React component would receive. All the code that runs here is Node.js. [Example source](examples/model-selector.mjs)

## Integrate it into a coding agent

In a ReAct loop, a natural place for this check is after the assistant observes a tool result and before it chooses its next action. We first replayed historical tasks to study that timing, then built the SQLite core independently of any host. The DSH adapter adds source reads and native questions. The next question for pilots is whether an interruption helps while there is still time to change course.

- **DeepSeek Harness** users can install the adapter. The assistant can quote a line it just read and open a native choice between continuing the authorized work and evaluating an alternative read-only. [Adapter guide](dsh-bundle/README.md)
- **Other agent hosts** can embed `openLedger()` or use the JSON CLI. Give the model the `agent` interface. Keep `host` and database write access with the trusted code that handles user input and tool calls. [API contract](CORE-CONTRACT.zh-CN.md) · [CLI](ledger-cli.mjs)

```js
import { openLedger } from './sidecar-ledger.mjs';

const ledger = openLedger('decisions.sqlite');
try {
  ledger.host.startTask({
    taskId: 'chat-models', opId: 'start', goal: 'Add a model switcher to chat',
    sourceRef: 'user:request-1', route: null,
  });
  console.log(ledger.agent.status({ taskId: 'chat-models' }).mode); // off
} finally {
  ledger.close();
}
```

## What have we tested?

In a replay of five pairs of early and late task snapshots, the revised review rule asked zero questions at the early checkpoints and one at the later checkpoints. That question was about which models to list in chat. Three controls were expected to stay quiet. One case had an inconclusive reference judgment. The sample is too small to estimate false positives, missed decisions or time saved.

We also gave three independent assistants the same synthetic scrolling bug, changing only the post-read exploration guidance, once per setting. All three wanted to trace event timing before asking the user. Conservative and balanced both suggested sharing one pending animation frame. Exploratory also considered moving vertical synchronization into the parent component and described the migration and rollback. These were written proposals. Repair quality and user preference remain open questions.

The portable tests exercise SQLite persistence, restart recovery, concurrent CLI writers and single-use grants. The repository includes shareable test inputs. Private session transcripts stay local.

```sh
node --test ledger-core.test.mjs ledger-concurrency.test.mjs
```

## Permitted uses and commercial authorization

This source-available release permits non-commercial academic research and teaching, personal non-commercial use, and internal, non-production verification by an enterprise. A team can test compatibility in a sandbox under this license. Using it in the team’s daily production workflow, shipping it in a commercial IDE, selling a hosted service, or using it for paid client work requires separate written authorization from the copyright holder. [License](LICENSE) · [Contact for commercial authorization](https://github.com/wangshouyong/SidecarLedger/issues/new?template=commercial-authorization.md)

Tried it on a shareable task? Tell us what the assistant was about to do, when you would have wanted it to ask, and whether the answer changed the next action. [Share feedback](https://github.com/wangshouyong/SidecarLedger/issues)
