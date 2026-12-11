# SidecarLedger

You ask your AI coding assistant to add an **Export** button to an orders page. It builds one. You click it and get the 20 orders on screen. You meant all 800 orders that matched your filter. The button works, the tests pass, and someone still has to redo the export.

**SidecarLedger gives a coding assistant a way to ask you that question before it writes the wrong behavior.** It remembers your answer and what you agreed the assistant could do next. It runs in Node.js and is designed for people building or extending AI coding agents.

[简体中文](README.zh-CN.md) · [Runnable example](examples/model-selector.mjs) · [Evaluation license and free pilots](#evaluation-license-and-free-production-pilots)

## Three moments when it helps

### “Add an export button to the orders page”

The assistant reads the page and finds a date filter and a table that shows 20 rows at a time. It can work out where the button goes. When it reaches the code that fetches the rows, the requirement leaves a choice open. **“Should the download contain the 20 orders on this page or all 800 that match your filter?”** If you choose all 800, switching pages should have no effect on the export. This is an illustrative scenario.

### “Let me switch models inside a chat”

Either design needs to remember which model you picked for this chat. The assistant can finish that shared work. The question comes when it builds the menu. **“Should the menu list every model the gateway offers, or just the ones you enabled in Settings?”** This choice came up in a recorded development task. If the request already says “enabled models only,” the assistant has its answer. [Evaluation results](#what-have-we-tested)

### “First, check what would change if we replaced the picker”

The app defaults to `compact`, but you selected `detailed` for this chat. Choosing a read-only evaluation lets the assistant inspect which value the new component should display. Editing the component requires separate authority. Now consider a second run. While the question is open, you say, “Just document how it works today.” Once the host records the new goal, a late click on the old question cannot authorize the earlier plan. The example below exercises both paths.

## Try it locally

Use Node.js 24.14.1. The example scripts the conversation and uses a real temporary SQLite database. It runs offline with no API key or third-party npm packages.

```sh
git clone https://github.com/wangshouyong/SidecarLedger.git
cd SidecarLedger
node examples/model-selector.mjs
```

Look for `implement scope rejected` when the host tries to spend a read-only grant on an edit. Then look for `old choice=not-open (invalidated)` after the correction. The example inspects the value a React component would receive. All the code that runs here is Node.js. [Example source](examples/model-selector.mjs)

## Integrate it into a coding agent

The model judges whether a request leaves a meaningful choice open. SidecarLedger records the source evidence, question, answer and action grant in SQLite. The host shows the question to the user and checks the grant before dispatching the action. Start in **shadow mode** to record eligible questions silently. Interactive mode allows two displayed questions per task by default.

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

The portable tests exercise SQLite persistence, restart recovery, concurrent CLI writers and single-use grants. The repository includes shareable test inputs. Private session transcripts stay local.

```sh
node --test ledger-core.test.mjs ledger-concurrency.test.mjs
```

## Evaluation license and free production pilots

This release is source-available under BSL 1.1. Individuals and companies can evaluate it in non-production for free. Production use, including internal deployment, requires separate written permission from the licensor. This release converts to Apache-2.0 on **December 12, 2028**. [License](LICENSE)

Teams can request a free production pilot in exchange for a short review of one real decision. What was the assistant about to do? Did it ask too early, too late or at the right time? Did the answer change the next action? Share only anonymized information in the request. The pilot starts when the licensor grants written permission. [Request a free pilot](https://github.com/wangshouyong/SidecarLedger/issues/new?template=production-pilot.md)
