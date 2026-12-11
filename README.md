# SidecarLedger

[简体中文](README.zh-CN.md) · [Run the model-selector example](examples/model-selector.mjs) · [DSH adapter](dsh-bundle/README.md) · [License](LICENSE)

**Source-available evaluation release.** Individuals and companies can run non-production evaluations under BSL 1.1. To use this version in production, including internal deployment, obtain a separate written license. We offer free production pilots in exchange for a short review of a real decision. Describe your host, workflow and proposed trial in a [pilot request](https://github.com/wangshouyong/SidecarLedger/issues/new?template=production-pilot.md). Production permission begins when the licensor grants it in writing. This release converts to [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) on **December 12, 2028**.

SidecarLedger is a local SQLite decision ledger for AI coding agents. It gives an agent host a way to ask a developer a product question just before a code change commits to one interpretation. The ledger records the evidence behind the question, the developer’s answer and the exact action that answer permits.

## The dropdown that needs a product decision

A developer asks for a model switcher in chat. Both possible implementations need to save the selected model ID. The agent can finish that work immediately. Then it reaches the line that supplies the dropdown options. **Should chat show every model returned by the gateway, or only the models enabled in Settings?** Either implementation can pass its tests. The developer owns the choice.

In a React application, the fork could be the array passed to `<ModelPicker models={…} />`. SidecarLedger runs in the Node.js agent host. The runnable example uses a related decision about the selected value. The saved default is `compact`, while the session override is `detailed`. A scripted host uses real SQLite transactions to show how a read-only evaluation resolves the value a component would receive, and how a later correction invalidates a pending choice. You can run it offline without installing React, calling an LLM or providing an API key.

```sh
git clone https://github.com/wangshouyong/SidecarLedger.git
cd SidecarLedger
node examples/model-selector.mjs
```

Use Node.js 24.14.1 for the tested `node:sqlite` runtime. The standalone core has zero third-party runtime dependencies.

## What the host gets

| When | What the ledger does |
| --- | --- |
| Both routes share the next step | Keeps the review internal. A host can also run in shadow mode to record eligible proposals without showing a question. |
| The next edit fixes a costly product choice | Checks the submitted evidence references, task revision, decision stage and interruption budget. The default budget allows two displayed questions per task. |
| The developer selects an alternative | Issues a single-use grant bound to a revision, scope and action key. A grant to evaluate a route permits only that evaluation. |
| A correction arrives before dispatch | A pending user message defers grant consumption. When the host classifies the message as a goal revision, old proposals and unused grants become invalid. |
| The host retries or restarts | SQLite retains operation receipts, delivery state and an ordered audit trail. A retry with the same operation ID and input returns the original receipt. |

## Embed it in an agent loop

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

Give the model the `agent` interface. Keep `host` with the code that authenticates user input, confirms delivery, consumes grants and dispatches tools. The model or review logic supplies the semantic judgment about ambiguity. The ledger enforces the protocol on the evidence and decisions it receives. Anyone with database write access is inside the trust boundary. The [API contract](CORE-CONTRACT.zh-CN.md) lists operations, modes, retries and proposal fields. The [JSON CLI](ledger-cli.mjs) exposes the same two roles for local scripts.

The [DeepSeek Harness adapter](dsh-bundle/README.md) demonstrates a human-in-the-loop approval workflow in a coding agent. After a source read, the model can cite an exact line and request a native choice between continuing the authorized work and evaluating an alternative read-only. Ordinary tool permissions remain with the host. Other hosts can embed the core and supply their own UI and tool dispatch.

## What has been measured?

In a local replay of five paired task snapshots, the revised review rule asked zero questions at the earlier points and one at the later points. The later question was the model-catalog choice above. The five pairs include three expected-silent controls and one case with an inconclusive reference judgment. This sample is too small to estimate time saved, false positives or missed decisions. The public example is a synthetic reproduction of the decision pattern. Private session transcripts are excluded.

Run the portable core and CLI tests from the repository root. They exercise real SQLite files, restart recovery, concurrent CLI writers, retries and single-use grant consumption. The optional adapter suite needs a matching DSH installation. Its setup is in the [adapter guide](dsh-bundle/README.md).

```sh
node --test ledger-core.test.mjs ledger-concurrency.test.mjs
```

If you try this in another agent host, a short issue describing the fork, the evidence available *before* the edit, and whether you would have wanted an interruption will help evaluate the timing rule. Please use a shareable example.
