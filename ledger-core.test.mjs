import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openLedger, CORE_VERSION } from './sidecar-ledger.mjs';

const route = { id: 'keep-scroll', label: '保留独立滚动' };
const evalAction = 'check-shared-scroll';
const implAction = 'apply-shared-scroll';
const taskId = 'scroll';

function makeTemp(t, close = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'sidecar-ledger-'));
  t.after(() => {
    try {
      close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return join(directory, 'ledger.sqlite');
}

function fixture(t, { fallback = route, mode, policy, goal = '三块内容一起移动', sourceRef = 'message:1' } = {}) {
  let ledger;
  const path = makeTemp(t, () => ledger?.close());
  let tick = 1_000;
  ledger = openLedger(path, { clock: () => tick });
  let count = 0;
  const initial = { taskId, opId: 'init', goal, sourceRef, route: fallback };
  assert.equal(ledger.host.startTask(initial).status, 'created');
  const send = (actor, method, value = {}) => ledger[actor][method]({ taskId, opId: `op-${++count}`, ...value });
  if (mode) send('host', 'configure', { mode, ...(policy ? { policy } : {}) });
  return {
    path, send, fallback, initial,
    get ledger() { return ledger; },
    setTime(time) { tick = time; },
    reopen() { ledger.close(); ledger = openLedger(path, { clock: () => tick }); },
    status() { return ledger.host.status({ taskId }); },
    audit(after) { return ledger.host.events({ taskId, ...(after ? { after } : {}), limit: 1000 }); },
  };
}

function addFact(f, id, { revision = 1, ...fields } = {}) {
  return f.send('host', 'recordFact', { revision, id, kind: 'code', sourceRef: `src:${id}`, text: id, ...fields });
}

function queue(f, evidenceRefs = ['containers'], extra = {}) {
  return f.send('agent', 'review', { revision: 1, issueKey: 'layout', evidenceRefs, candidate: true,
    affectsRoute: true, reason: '容器独立滚动可能只是实现细节', ...extra });
}

function proposal(f, updates = {}, action = 'evaluate') {
  const option = { cost: '校验现有行为', impact: '影响布局', currentMetric: '3 容器', expectedMetric: '预计 1 容器',
    rollback: '还原容器结构', verify: '检查图片和焦点行为', feasibility: 'unknown' };
  return {
    id: 'P1', issueKey: 'layout', basisKey: 'independent-scroll', level: 2, owner: 'user', stage: 'commit',
    materialRework: true, routeChanges: true, canCheckFirst: false,
    problem: '布局实现即将固化滚动方式', question: '三块需要独立滚动吗？', checkpointId: 'before-layout',
    nextStep: '决定尝试合并或者保持结构', rationale: '选错会重做滚动规则', evidenceRefs: ['containers'],
    defaultOptionId: 'keep', options: [
      { ...option, id: 'keep', label: '保留现状', route: 'keep', scope: 'continue', actionKey: f.fallback?.id ?? null },
      { ...option, id: 'change', label: '尝试统一滚动', route: 'change', scope: action,
        actionKey: action === 'implement' ? implAction : evalAction },
    ], ...updates,
  };
}

function submit(f, packet = proposal(f), revision = 1) {
  return f.send('agent', 'requestDecision', { revision, proposal: packet });
}

function launch(f, proposalId = 'P1') {
  const delivery = f.send('host', 'claimDelivery', { proposalId });
  assert.equal(delivery.status, 'claimed');
  const { deliveryId } = delivery;
  const confirmed = f.send('host', 'confirmDelivery', { proposalId, deliveryId, result: 'shown' });
  assert.equal(confirmed.proposalStatus, 'shown');
  return { proposalId, deliveryId };
}

function answer(f, delivery, value, extra = {}) {
  return f.send('host', 'answer', { ...delivery, answer: value, sourceRef: 'ui:choice', ...extra });
}

test('持久化追加事件、正交读写接口、分页及幂等启动', t => {
  const f = fixture(t);
  assert.equal(CORE_VERSION, '0.2.0');
  assert.equal(f.status().mode, 'off');
  assert.equal(f.ledger.agent.answer, undefined);
  assert.equal(f.ledger.agent.consumeGrant, undefined);
  const source = f.status().evidence[0];
  assert.equal(source.sourceRef, 'message:1');
  addFact(f, 'containers');
  const entry = { revision: 1, id: 'A1', type: 'assumption', status: 'pending-evidence',
    text: '独立滚动可能非必要', evidenceRefs: ['containers'] };
  assert.equal(f.send('agent', 'writeEntry', entry).status, 'written');
  f.send('agent', 'writeEntry', { ...entry, text: '仍待核对体验意图' });
  assert.throws(() => f.send('agent', 'writeEntry', { ...entry, status: 'confirmed' }), { code: 'invalid_input' });
  f.reopen();
  assert.equal(f.status().entries[0].text, '仍待核对体验意图');
  assert.deepEqual(f.ledger.host.startTask(f.initial), { status: 'created', taskId, revision: 1, replayed: true });
  assert.throws(() => f.ledger.host.startTask({ ...f.initial, goal: '不同目的' }), { code: 'operation_conflict' });
  const first = f.ledger.host.events({ taskId, limit: 1 })[0];
  const secondPage = f.audit(first.seq);
  assert.ok(secondPage.every(event => event.seq > first.seq));
  assert.deepEqual(secondPage.filter(x => x.kind === 'entry.written').map(x => x.data.text), [entry.text, '仍待核对体验意图']);
  assert.equal(first.kind, 'task.created');
});

test('内部候选和计数阈值独立，规范对象去重', t => {
  const f = fixture(t);
  addFact(f, 'containers');
  const requireReview = (extra = {}) => queue(f, [], { candidate: false, ...extra });
  assert.equal(requireReview().status, 'below-threshold');
  assert.equal(queue(f).voi, 'high');
  const observe = (kind, key, id = key) => f.send('agent', 'recordObservation', { revision: 1, id,
    kind, issueKey: 'layout', entityKey: key, evidenceRefs: ['containers'], text: key });
  for (const id of ['list', 'body', 'head']) observe('sync-point', id);
  observe('patch-layer', 'first');
  assert.equal(observe('sync-point', 'body', 'duplicate').status, 'already-recorded');
  assert.equal(requireReview().status, 'below-threshold');
  observe('patch-layer', 'second');
  const result = requireReview({ affectsRoute: false });
  assert.deepEqual(result.triggers, ['sync-and-patches']);
  assert.equal(result.metrics.syncPoints, 3);
  assert.equal(result.voi, 'high');
  assert.throws(() => observe('listener-source', 'list'), { code: 'evidence_conflict' });
  assert.equal(submit(f).status, 'off');
  assert.equal(f.status().budget.held, 0);
});

test('失败按同一目标的独立尝试累计，成功后清零', t => {
  const f = fixture(t);
  const attempt = (id, attemptId, outcome) => addFact(f, id, { kind: 'attempt', issueKey: 'layout', attemptId, outcome });
  const run = () => queue(f, [], { candidate: false });
  attempt('failed-1', 'first', 'failure');
  assert.equal(attempt('same-output-read', 'first', 'failure').id, 'failed-1');
  assert.equal(run().metrics.consecutiveFailures, 1);
  attempt('failed-2', 'second', 'failure');
  assert.deepEqual(run().triggers, ['consecutive-failures']);
  attempt('succeeded', 'third', 'success');
  assert.equal(run().metrics.consecutiveFailures, 0);
  attempt('failed-3', 'fourth', 'failure');
  assert.equal(run().status, 'below-threshold');
  assert.throws(() => attempt('contradiction', 'fourth', 'success'), { code: 'evidence_conflict' });
});

test('独立校准版本、监听信号及阶段门禁，影子提议无投递与预算', t => {
  const f = fixture(t, { mode: 'shadow', policy: { version: 'trial-1', listenerSources: 1 } });
  addFact(f, 'containers');
  const observe = (kind, id) => f.send('agent', 'recordObservation', { revision: 1, id, issueKey: 'layout',
    kind, entityKey: id, text: '源码中可定位的监听', evidenceRefs: ['containers'] });
  observe('listener-source', 'listener-a');
  assert.equal(queue(f, [], { candidate: false }).status, 'below-threshold');
  observe('existing-state-coupling', 'state-a');
  assert.deepEqual(queue(f, ['containers'], { candidate: false }).triggers, ['listeners-and-coupling']);
  assert.equal(submit(f, proposal(f, { stage: 'shared-work' })).status, 'internal-only');
  assert.equal(submit(f, proposal(f, { canCheckFirst: true })).status, 'internal-only');
  assert.equal(submit(f).status, 'shadow');
  assert.equal(f.send('host', 'claimDelivery', { proposalId: 'P1' }).status, 'not-open');
  assert.equal(f.status().budget.held, 0);
  assert.equal(f.audit().filter(row => row.kind === 'decision.shadowed').length, 1);
  assert.throws(() => f.send('host', 'configure', { mode: 'interactive', policy: { version: 'trial-1', listenerSources: 2 } }),
    { code: 'policy_version_conflict' });
  f.send('host', 'configure', { mode: 'interactive' });
  assert.equal(submit(f, proposal(f, { id: 'P2' })).status, 'registered');
});

test('跨重启投递对账与限权评估，授权只能消费一次', t => {
  const f = fixture(t, { mode: 'interactive', policy: { version: 'one-card', budget: 1 } });
  addFact(f, 'containers');
  queue(f);
  assert.equal(submit(f).status, 'registered');
  f.reopen();
  assert.deepEqual(f.status().budget, { limit: 1, shown: 0, held: 1, available: 0 });
  const claimed = f.send('host', 'claimDelivery', { proposalId: 'P1', opId: 'claim' });
  assert.equal(claimed.status, 'claimed');
  f.reopen();
  assert.equal(f.status().unconfirmedDeliveries[0].deliveryId, claimed.deliveryId);
  assert.equal(f.send('host', 'claimDelivery', { proposalId: 'P1' }).status, 'reconcile');
  assert.equal(f.send('host', 'claimDelivery', { proposalId: 'P1', opId: 'claim' }).replayed, true);
  const delivery = { proposalId: 'P1', deliveryId: claimed.deliveryId };
  assert.equal(answer(f, delivery, 'change').status, 'not-open');
  f.send('host', 'confirmDelivery', { ...delivery, result: 'shown' });
  const selected = answer(f, delivery, 'change', { opId: 'answer' });
  assert.equal(selected.resume.scope, 'evaluate');
  assert.equal(answer(f, delivery, 'change', { opId: 'answer' }).replayed, true);
  assert.throws(() => answer(f, delivery, 'keep', { opId: 'answer' }), { code: 'operation_conflict' });
  const use = { revision: 1, grantId: selected.resume.grantId, scope: 'evaluate', actionKey: evalAction };
  assert.throws(() => f.send('host', 'consumeGrant', { ...use, scope: 'implement' }), { code: 'grant_scope_mismatch' });
  assert.equal(f.send('host', 'consumeGrant', { ...use, opId: 'consume' }).status, 'authorized');
  f.reopen();
  assert.equal(f.send('host', 'consumeGrant', { ...use, opId: 'consume' }).replayed, true);
  assert.equal(f.send('host', 'consumeGrant', use).status, 'grant-unavailable');
  assert.equal(f.audit().filter(row => row.kind === 'grant.consumed').length, 1);
  assert.deepEqual(f.status().budget, { limit: 1, shown: 1, held: 0, available: 0 });
});

test('L3 实施要求证据绑定具体动作和明确选项，跳过保守继续', t => {
  const f = fixture(t, { mode: 'interactive' });
  addFact(f, 'containers');
  queue(f);
  const packet = proposal(f, { level: 3 }, 'implement');
  assert.throws(() => submit(f, packet), { code: 'unsupported_implementation' });
  packet.options[1].feasibility = 'supported';
  packet.options[1].verificationRefs = ['verify'];
  packet.evidenceRefs.push('verify');
  addFact(f, 'verify', { kind: 'validation', actionKey: 'another-action' });
  assert.throws(() => submit(f, packet), { code: 'untrusted_evidence' });
  addFact(f, 'correct-action', { kind: 'validation', actionKey: implAction });
  packet.options[1].verificationRefs = ['correct-action'];
  packet.evidenceRefs = ['containers', 'correct-action'];
  packet.options[1].id = 'skip';
  assert.throws(() => submit(f, packet), { code: 'invalid_proposal' });
  packet.options[1].id = 'change';
  assert.equal(submit(f, packet).status, 'registered');
  const delivery = launch(f);
  assert.throws(() => answer(f, delivery, 'delegate'), { code: 'option_not_found' });
  assert.deepEqual(answer(f, delivery, 'skip').resume, { kind: 'continue', route });
  assert.equal(f.status().grants.length, 0);
  assert.equal(f.audit().some(row => row.kind === 'grant.issued'), false);
  assert.deepEqual(f.audit().find(row => row.kind === 'user.decision').data, { sourceRef: 'ui:choice', outcome: 'skip' });
  addFact(f, 'cost-change');
  const revised = { ...packet, id: 'P2', basisKey: 'new-cost', evidenceRefs: [...packet.evidenceRefs, 'cost-change'] };
  assert.equal(submit(f, revised).status, 'registered');
  const { resume } = answer(f, launch(f, 'P2'), 'change');
  assert.equal(resume.scope, 'implement');
  const result = f.send('host', 'consumeGrant', { revision: 1, scope: 'implement',
    actionKey: implAction, grantId: resume.grantId });
  assert.equal(result.status, 'authorized');
  assert.equal(f.audit().filter(row => row.kind === 'grant.issued').length, 1);
});

test('队列暂停旧授权，目标修订撤销未消费授权且事务失败可回滚', t => {
  const f = fixture(t, { mode: 'interactive' });
  addFact(f, 'containers');
  queue(f);
  assert.equal(submit(f).status, 'registered');
  const delivery = launch(f);
  const grant = answer(f, delivery, 'change').resume;
  const consume = { revision: 1, grantId: grant.grantId, actionKey: grant.actionKey, scope: 'evaluate' };
  const input = { messageId: 'next', sequence: 5, sourceRef: 'message:next' };
  f.send('host', 'receiveUserMessage', input);
  f.send('host', 'receiveUserMessage', { messageId: 'clarifier', sequence: 6, sourceRef: 'message:also' });
  assert.equal(f.send('host', 'consumeGrant', consume).status, 'user-update-pending');
  assert.throws(() => f.send('host', 'classifyUserMessage', { messageId: 'clarifier', disposition: 'unchanged' }), { code: 'inbox_out_of_order' });
  assert.throws(() => f.send('host', 'classifyUserMessage', { messageId: 'next', disposition: 'revise', goal: '', route: null }),
    { code: 'invalid_input' });
  assert.equal(f.audit().filter(row => row.kind === 'grant.revoked').length, 0);
  assert.equal(f.status().grants.length, 1);
  f.reopen();
  const revised = f.send('host', 'classifyUserMessage', { messageId: 'next', disposition: 'revise', goal: '只需列表对齐', route: null });
  assert.equal(revised.revision, 2);
  f.send('host', 'classifyUserMessage', { messageId: 'clarifier', disposition: 'unchanged' });
  assert.throws(() => f.send('host', 'consumeGrant', consume), { code: 'stale_revision' });
  assert.equal(f.send('host', 'consumeGrant', { ...consume, revision: 2 }).status, 'grant-unavailable');
  assert.equal(f.status().reviews[0].triggers[0], 'user-revision');
  assert.equal(f.status().budget.shown, 1);
  assert.equal(f.audit().filter(row => row.kind === 'grant.revoked').length, 1);
});

test('用户纠偏在显示前使旧提议失效，迟到回执只用于对账', t => {
  const f = fixture(t, { mode: 'interactive', policy: { version: 'limited', budget: 1 } });
  addFact(f, 'containers');
  queue(f);
  submit(f);
  f.send('host', 'receiveUserMessage', { messageId: 'pending', sequence: 1, sourceRef: 'pending:1' });
  assert.equal(f.send('host', 'claimDelivery', { proposalId: 'P1' }).status, 'user-update-pending');
  assert.equal(submit(f, proposal(f, { id: 'blocked' })).status, 'user-update-pending');
  f.send('host', 'classifyUserMessage', { messageId: 'pending', disposition: 'unchanged' });
  const { deliveryId } = f.send('host', 'claimDelivery', { proposalId: 'P1' });
  const delivery = { proposalId: 'P1', deliveryId };
  f.send('host', 'receiveUserMessage', { messageId: 'new-goal', sequence: 2, sourceRef: 'goal:2' });
  assert.equal(answer(f, delivery, 'change').status, 'user-update-pending');
  f.send('host', 'classifyUserMessage', { messageId: 'new-goal', disposition: 'revise', goal: '同步高亮', route });
  f.reopen();
  assert.equal(f.status().unconfirmedDeliveries[0].status, 'invalidated');
  assert.equal(f.status().budget.held, 1);
  assert.equal(f.send('host', 'confirmDelivery', { ...delivery, result: 'shown' }).proposalStatus, 'invalidated');
  assert.equal(answer(f, delivery, 'change').status, 'not-open');
  assert.equal(f.status().budget.shown, 1);
});

test('超时保持保守路径，缺少已授权路线时返回受阻', t => {
  const f = fixture(t, { fallback: null, mode: 'interactive', policy: { version: 'quick', ttlMs: 100, budget: 1 } });
  addFact(f, 'containers');
  queue(f);
  submit(f);
  assert.equal(f.send('host', 'expire', { proposalId: 'P1' }).status, 'not-due');
  f.setTime(1100);
  const expired = f.send('host', 'expire', { proposalId: 'P1' });
  assert.equal(expired.status, 'timed-out');
  assert.deepEqual(expired.resume, { kind: 'blocked', reason: 'no_authorized_route' });
  assert.equal(f.status().budget.available, 1);
  // Different grounds within the same issue can reopen exploration after expiration.
  addFact(f, 'measured');
  const next = proposal(f, { id: 'P2', basisKey: 'new-cost', evidenceRefs: ['containers', 'measured'] });
  assert.equal(submit(f, next).status, 'registered');
  const claim = f.send('host', 'claimDelivery', { proposalId: 'P2' });
  const failure = f.send('host', 'confirmDelivery', { proposalId: 'P2', deliveryId: claim.deliveryId, result: 'not-shown' });
  assert.equal(failure.proposalStatus, 'delivery-failed');
  assert.equal(f.status().budget.available, 1);
});

test('实质依据去重，拒绝后要求新来源，两次拒绝启动冷却', t => {
  const f = fixture(t, { mode: 'interactive', policy: { version: 'cooldown', budget: 3, repeatDelayMs: 50 } });
  addFact(f, 'containers');
  queue(f);
  submit(f);
  assert.equal(submit(f, proposal(f, { id: 'same' })).status, 'duplicate');
  addFact(f, 'measured');
  const newPacket = proposal(f, { id: 'P2', basisKey: 'new-cost', evidenceRefs: ['containers', 'measured'] });
  assert.equal(submit(f, newPacket).status, 'issue-pending');
  answer(f, launch(f), 'keep');
  assert.equal(submit(f, proposal(f, { id: 'same' })).status, 'rejected-basis');
  assert.equal(submit(f, newPacket).status, 'registered');
  answer(f, launch(f, 'P2'), 'keep');
  addFact(f, 'more');
  const third = proposal(f, { id: 'P3', basisKey: 'further', evidenceRefs: ['containers', 'measured', 'more'] });
  assert.equal(submit(f, third).status, 'rejection-cooldown');
  f.setTime(1050);
  assert.equal(submit(f, third).status, 'registered');
  queue(f, ['containers'], { issueKey: 'other' });
  assert.equal(submit(f, proposal(f, { id: 'P4', issueKey: 'other' })).status, 'budget');
});

test('拒绝打开其他应用的 SQLite 文件且未更改文件内容', t => {
  const path = makeTemp(t);
  const unrelated = new DatabaseSync(path);
  unrelated.exec('CREATE TABLE other (name TEXT); INSERT INTO other VALUES (\'example\');');
  unrelated.close();
  const before = readFileSync(path);
  assert.throws(() => openLedger(path), /does not belong/u);
  assert.deepEqual(readFileSync(path), before);
});
