import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openLedger } from './sidecar-ledger.mjs';

const CLI = fileURLToPath(new URL('./ledger-cli.mjs', import.meta.url));

// Signal the parent immediately before entering the real SQLite write transaction.
const WRITE_SIGNAL = `data:text/javascript,${encodeURIComponent(`
  import { DatabaseSync } from 'node:sqlite';
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === 'BEGIN IMMEDIATE') process.send('begin-immediate');
    return Reflect.apply(exec, this, [sql]);
  };
`)}`;

async function temporaryDatabase(t) {
  const directory = await mkdtemp(resolve(tmpdir(), 'sidecar-ledger-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'ledger.sqlite');
}

function spawnCli(args, { stdin, reportWrite = false } = {}) {
  const nodeOptions = reportWrite ? ['--disable-warning=ExperimentalWarning', '--import', WRITE_SIGNAL] : [];
  const stdio = [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'];
  if (reportWrite) stdio.push('ipc');
  const child = spawn(process.execPath, [...nodeOptions, CLI, ...args], {
    stdio,
    timeout: 12_000,
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  if (stdin !== undefined) child.stdin.end(stdin);
  return { child, done };
}

function cliResult({ code, signal, stdout, stderr }) {
  assert.equal(code, 0, stderr || `CLI exited with ${signal}`);
  assert.equal(stderr, '');
  assert.match(stdout, /^[^\r\n]+\n$/u);
  return JSON.parse(stdout);
}

async function call(database, role, method, input) {
  return cliResult(await spawnCli([database, role, method, JSON.stringify(input)]).done);
}

function awaitWrite({ child, done }) {
  return Promise.race([
    once(child, 'message').then(([message]) => assert.equal(message, 'begin-immediate')),
    done.then(({ code, signal, stderr }) => {
      assert.fail(`CLI exited before entering the write transaction (${code ?? signal}): ${stderr}`);
    }),
  ]);
}

async function concurrentWrites(database, method, requests) {
  const lock = new DatabaseSync(database);
  const writers = [];
  try {
    // Keep the CLI processes at BEGIN IMMEDIATE before they can acquire the lock.
    lock.exec('BEGIN IMMEDIATE');
    for (const request of requests) {
      writers.push(spawnCli([database, 'host', method, JSON.stringify(request)], { reportWrite: true }));
    }
    await Promise.all(writers.map(awaitWrite));
  } finally {
    try {
      lock.close();
    } finally {
      await Promise.allSettled(writers.map(({ done }) => done));
    }
  }
  return Promise.all(writers.map(async ({ done }) => cliResult(await done)));
}

test('CLI replays task creation and serializes concurrent inbox writes to the same file', async t => {
  const database = await temporaryDatabase(t);
  const taskId = 'task-concurrent';
  const start = { taskId, opId: 'create-once', goal: '核对并发写入', sourceRef: 'user:goal', route: null };
  const initial = await call(database, 'host', 'startTask', start);
  assert.equal(initial.status, 'created');
  assert.equal(initial.replayed, false);

  const replay = cliResult(await spawnCli([database, 'host', 'startTask'], {
    stdin: `${JSON.stringify(start)}\n`,
  }).done);
  assert.deepEqual(replay, { ...initial, replayed: true });

  const message = { taskId, opId: 'receive-once', messageId: 'msg-1', sequence: 1, sourceRef: 'user:msg-1' };
  const receipts = await concurrentWrites(database, 'receiveUserMessage', [message, message]);
  const [received, receivedReplay] = receipts.sort((a, b) => Number(a.replayed) - Number(b.replayed));
  assert.equal(received.status, 'received');
  assert.equal(received.replayed, false);
  assert.deepEqual(receivedReplay, { ...received, replayed: true });

  const events = await call(database, 'host', 'events', { taskId });
  assert.deepEqual(events.map(event => event.kind), ['task.created', 'evidence.recorded', 'inbox.received']);
  const [created, evidence, inbox] = events;
  assert.equal(created.entityId, taskId);
  assert.equal(inbox.entityId, message.messageId);
  assert.ok(created.seq < evidence.seq && evidence.seq < inbox.seq);

  const view = await call(database, 'agent', 'status', { taskId });
  assert.equal(view.taskId, taskId);
  assert.equal(view.goal, start.goal);
  assert.equal(view.revision, 1);
  assert.deepEqual(view.pending, [{ messageId: message.messageId, sequence: message.sequence }]);
});

test('CLI processes with different operation IDs can consume the same grant only once', async t => {
  const database = await temporaryDatabase(t);
  const taskId = 'task-grant-race';
  const actionKey = 'evaluate-shared-scroll';
  const route = { id: 'keep-scroll', label: '保留独立滚动' };
  const evidenceRefs = ['scroll-containers'];
  const proposalId = 'choose-scroll';
  const ledger = openLedger(database);
  let resume;
  try {
    const { host, agent } = ledger;
    const created = host.startTask({
      taskId, opId: 'create', goal: '统一内容区的滚动行为', sourceRef: 'user:goal', route,
    });
    assert.equal(created.status, 'created');
    assert.equal(host.configure({ taskId, opId: 'configure', mode: 'interactive' }).status, 'configured');
    const fact = host.recordFact({
      taskId, revision: created.revision, opId: 'fact', id: 'scroll-containers', kind: 'code',
      sourceRef: 'code:layout', text: '当前三个容器各自滚动。',
    });
    assert.equal(fact.status, 'recorded');
    const review = agent.review({
      taskId, revision: created.revision, opId: 'review', issueKey: 'layout', evidenceRefs,
      candidate: true, affectsRoute: true, reason: '独立滚动可能只是实现细节。',
    });
    assert.equal(review.status, 'queued');

    const optionDetails = {
      cost: '检查现有布局', impact: '影响内容区滚动', currentMetric: '三个滚动容器',
      expectedMetric: '核对可否使用一个容器', rollback: '保留独立容器', verify: '核对焦点和滚动行为',
      feasibility: 'unknown',
    };
    const decision = agent.requestDecision({
      taskId, revision: created.revision, opId: 'propose', proposal: {
        id: proposalId, issueKey: 'layout', basisKey: 'independent-scroll', level: 2, owner: 'user', stage: 'commit',
        materialRework: true, routeChanges: true, canCheckFirst: false, problem: '布局即将固化滚动方式。',
        question: '保留独立滚动，还是评估统一滚动？', checkpointId: 'before-layout',
        nextStep: '根据裁决保留结构或评估合并。', rationale: '后续改动会重做布局规则。', evidenceRefs,
        defaultOptionId: 'keep', options: [
          { ...optionDetails, id: 'keep', label: route.label, route: 'keep', scope: 'continue', actionKey: route.id },
          { ...optionDetails, id: 'change', label: '评估统一滚动', route: 'change', scope: 'evaluate', actionKey },
        ],
      },
    });
    assert.equal(decision.status, 'registered');
    const claim = host.claimDelivery({ taskId, opId: 'claim', proposalId });
    assert.equal(claim.status, 'claimed');
    const delivery = { taskId, proposalId, deliveryId: claim.deliveryId };
    assert.equal(host.confirmDelivery({ ...delivery, opId: 'confirm', result: 'shown' }).proposalStatus, 'shown');
    const selected = host.answer({ ...delivery, opId: 'answer', answer: 'change', sourceRef: 'ui:choice' });
    assert.equal(selected.status, 'selected');
    resume = selected.resume;
    assert.equal(resume.scope, 'evaluate');
    assert.equal(resume.actionKey, actionKey);
  } finally {
    ledger.close();
  }

  const request = { taskId, revision: resume.revision, grantId: resume.grantId, scope: resume.scope, actionKey };
  const receipts = await concurrentWrites(database, 'consumeGrant', [
    { ...request, opId: 'consume-a' },
    { ...request, opId: 'consume-b' },
  ]);
  assert.deepEqual(receipts.map(receipt => receipt.status).sort(), ['authorized', 'grant-unavailable']);
  assert.deepEqual(receipts.map(receipt => receipt.replayed), [false, false]);

  const events = await call(database, 'host', 'events', { taskId });
  const consumed = events.filter(event => event.kind === 'grant.consumed');
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0].entityId, resume.grantId);
  assert.deepEqual(consumed[0].data, { scope: 'evaluate', actionKey });
});

test('CLI sends one stable JSON error to stderr and rejects methods outside the public role', async t => {
  const database = await temporaryDatabase(t);
  for (const [args, expectedCode] of [
    [[database], 'invalid_arguments'],
    [[database, 'constructor', 'status', '{}'], 'invalid_role'],
    [[database, 'host', 'toString', '{}'], 'invalid_method'],
    [[database, 'host', 'close', '{}'], 'invalid_method'],
    [[database, 'agent', 'startTask', '{}'], 'invalid_method'],
    [[database, 'agent', 'status', '{'], 'invalid_json'],
    [[database, 'agent', 'status', '{}'], 'invalid_input'],
  ]) {
    const { code, signal, stdout, stderr } = await spawnCli(args).done;
    assert.equal(signal, null);
    assert.equal(code, 1, stderr);
    assert.equal(stdout, '');
    assert.match(stderr, /^[^\r\n]+\n$/u);
    const { error } = JSON.parse(stderr);
    assert.deepEqual(Object.keys(error).sort(), ['code', 'message']);
    assert.equal(error.code, expectedCode);
    assert.ok(error.message.length > 0);
  }
});
