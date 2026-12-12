import { openStore } from './ledger-store.mjs';
import {
  LedgerError, requireCondition, fields, identifier, text, integer, choice, flag, references, digest,
  DEFAULT_POLICY, FACT_KINDS, OBSERVATION_KINDS, policyFrom, refactorPreferenceFrom, routeFrom, proposalFrom,
} from './ledger-policy.mjs';

export { LedgerError };
export const CORE_VERSION = '0.3.0';

const OPEN = new Set(['registered', 'offered', 'shown']);
const ACKNOWLEDGED = new Set(['shown', 'never']);
const versioned = (revision, id) => `${revision}:${id}`;

function operationKeys(input, keys, optional = []) {
  fields(input, ['taskId', 'opId', ...keys], optional);
  identifier(input.taskId, 'taskId');
  identifier(input.opId, 'opId');
}

export function openLedger(filename, { clock = Date.now, busyTimeoutMs = 5000 } = {}) {
  requireCondition(typeof clock === 'function', 'invalid_input', 'clock must be a function');
  const store = openStore(filename, { busyTimeoutMs });

  function frameFor(taskId) {
    const frame = store.getFrame(taskId);
    requireCondition(frame, 'task_not_found', 'task does not exist');
    frame.refactorPreference = refactorPreferenceFrom(frame);
    return frame;
  }

  function replay(taskId, actor, opId, fingerprint) {
    const prior = store.getReceipt(taskId, actor, opId);
    if (!prior) return undefined;
    requireCondition(prior.fingerprint === fingerprint, 'operation_conflict', 'operation ID is already bound to different input');
    return { ...prior.result, replayed: true };
  }

  function finish(taskId, actor, opId, fingerprint, result) {
    store.insertReceipt(taskId, actor, opId, fingerprint, result);
    return { ...result, replayed: false };
  }

  function context(frame, actor) {
    return { frame, store, actor, now: integer(clock(), 'clock', 0, Number.MAX_SAFE_INTEGER - 2_147_483_647) };
  }

  function command(actor, name, keys, handler, { optional = [], revision = false } = {}) {
    return input => {
      operationKeys(input, revision ? ['revision', ...keys] : keys, optional);
      if (revision) integer(input.revision, 'revision');
      const { taskId, opId } = input;
      const fingerprint = digest([name, input]);
      return store.transaction(() => {
        const frame = frameFor(taskId);
        const prior = replay(taskId, actor, opId, fingerprint);
        if (prior) return prior;
        requireCondition(!revision || input.revision === frame.revision, 'stale_revision', 'goal revision is stale');
        return finish(taskId, actor, opId, fingerprint, handler(context(frame, actor), input));
      });
    };
  }

  function startTask(input) {
    operationKeys(input, ['goal', 'sourceRef', 'route'], ['refactorPreference']);
    const { taskId, opId } = input;
    const refactorPreference = refactorPreferenceFrom(input);
    const route = routeFrom(input.route);
    const goal = text(input.goal, 'goal');
    const sourceRef = text(input.sourceRef, 'sourceRef');
    const fingerprint = digest(['startTask', input]);
    return store.transaction(() => {
      const existing = store.getFrame(taskId);
      if (existing) {
        const prior = replay(taskId, 'host', opId, fingerprint);
        if (prior) return prior;
        throw new LedgerError('task_exists', 'task already exists');
      }
      const frame = { taskId, revision: 1, goal, sourceRef, route, refactorPreference, mode: 'off', policy: DEFAULT_POLICY, inboxSequence: 0 };
      const ctx = context(frame, 'host');
      store.createFrame(frame);
      append(ctx, 'task.created', taskId, { goal, sourceRef, route, policy: DEFAULT_POLICY.version, refactorPreference });
      put(ctx, 'policy', DEFAULT_POLICY.version, DEFAULT_POLICY);
      userFact(ctx, sourceRef, goal);
      return finish(taskId, 'host', opId, fingerprint, { status: 'created', taskId, revision: 1 });
    });
  }

  function status(input, trusted) {
    fields(input, ['taskId']);
    identifier(input.taskId, 'taskId');
    return store.transaction(() => snapshot(context(frameFor(input.taskId), trusted ? 'host' : 'agent'), trusted), { readOnly: true });
  }

  function events(input) {
    fields(input, ['taskId'], ['after', 'limit']);
    identifier(input.taskId, 'taskId');
    const after = integer(input.after ?? 0, 'after', 0);
    const limit = integer(input.limit ?? 100, 'limit', 1, 1000);
    return store.transaction(() => {
      frameFor(input.taskId);
      return store.events(input.taskId, after, limit);
    }, { readOnly: true });
  }

  const host = Object.freeze({
    startTask,
    configure: command('host', 'configure', ['mode'], configure, { optional: ['policy', 'refactorPreference'] }),
    recordFact: command('host', 'recordFact', ['id', 'kind', 'sourceRef', 'text'], recordFact,
      { optional: ['issueKey', 'attemptId', 'outcome', 'actionKey'], revision: true }),
    receiveUserMessage: command('host', 'receiveUserMessage', ['messageId', 'sequence', 'sourceRef'], receiveUserMessage),
    classifyUserMessage: command('host', 'classifyUserMessage', ['messageId', 'disposition'], classifyUserMessage,
      { optional: ['goal', 'route'] }),
    claimDelivery: command('host', 'claimDelivery', ['proposalId'], claimDelivery),
    confirmDelivery: command('host', 'confirmDelivery', ['proposalId', 'deliveryId', 'result'], confirmDelivery),
    answer: command('host', 'answer', ['proposalId', 'deliveryId', 'answer', 'sourceRef'], answer),
    expire: command('host', 'expire', ['proposalId'], expire),
    consumeGrant: command('host', 'consumeGrant', ['grantId', 'scope', 'actionKey'], consumeGrant, { revision: true }),
    status: input => status(input, true),
    events,
  });
  const agent = Object.freeze({
    recordObservation: command('agent', 'recordObservation', ['id', 'kind', 'issueKey', 'entityKey', 'evidenceRefs', 'text'],
      recordObservation, { revision: true }),
    writeEntry: command('agent', 'writeEntry', ['id', 'type', 'status', 'text', 'evidenceRefs'], writeEntry,
      { optional: ['classification', 'decisionImpact', 'voi', 'dependsOn', 'trigger', 'rollback', 'verify'], revision: true }),
    review: command('agent', 'review', ['issueKey', 'evidenceRefs', 'candidate', 'affectsRoute', 'reason'], review,
      { revision: true }),
    requestDecision: command('agent', 'requestDecision', ['proposal'], requestDecision, { revision: true }),
    status: input => status(input, false),
  });
  return Object.freeze({ host, agent, close: () => store.close() });
}

function append(ctx, kind, entityId, data) {
  const { taskId, revision } = ctx.frame;
  return ctx.store.appendEvent({ taskId, revision, actor: ctx.actor, kind, entityId, at: ctx.now, data });
}

function get(ctx, bucket, key) {
  return ctx.store.getItem(ctx.frame.taskId, bucket, key);
}

function list(ctx, bucket, revision) {
  return ctx.store.listItems(ctx.frame.taskId, bucket, revision);
}

function put(ctx, bucket, key, body, revision = ctx.frame.revision) {
  ctx.store.putItem(ctx.frame.taskId, bucket, key, revision, body);
}

function save(ctx) {
  ctx.store.saveFrame(ctx.frame);
}

function pending(ctx) {
  return list(ctx, 'inbox').filter(item => item.status === 'pending').sort((a, b) => a.sequence - b.sequence);
}

function fallback(ctx, revision) {
  if (revision !== ctx.frame.revision) return { kind: 'blocked', reason: 'stale_revision' };
  if (pending(ctx).length) return { kind: 'blocked', reason: 'user_update_pending' };
  if (!ctx.frame.route) return { kind: 'blocked', reason: 'no_authorized_route' };
  return { kind: 'continue', route: ctx.frame.route };
}

function configure(ctx, input) {
  const mode = choice(input.mode, 'mode', ['off', 'shadow', 'interactive']);
  const policy = Object.hasOwn(input, 'policy') ? policyFrom(input.policy) : ctx.frame.policy;
  const previous = get(ctx, 'policy', policy.version);
  requireCondition(!previous || digest(previous) === digest(policy), 'policy_version_conflict', 'version already has different policy values');
  const refactorPreference = refactorPreferenceFrom(input, ctx.frame.refactorPreference);
  const gateChanged = mode !== ctx.frame.mode || policy.version !== ctx.frame.policy.version;
  if (!gateChanged && refactorPreference === ctx.frame.refactorPreference) return { status: 'unchanged', mode };
  if (!previous) put(ctx, 'policy', policy.version, policy);
  const from = { mode: ctx.frame.mode, policy: ctx.frame.policy.version, refactorPreference: ctx.frame.refactorPreference };
  ctx.frame.mode = mode;
  ctx.frame.policy = policy;
  ctx.frame.refactorPreference = refactorPreference;
  save(ctx);
  append(ctx, 'task.configured', ctx.frame.taskId, { from, mode, policy, refactorPreference });
  if (gateChanged) invalidateOpen(ctx, 'configuration_changed');
  return { status: 'configured', mode, policyVersion: policy.version };
}

function recordFact(ctx, input) {
  const id = identifier(input.id, 'id');
  const kind = choice(input.kind, 'kind', FACT_KINDS);
  const sourceRef = text(input.sourceRef, 'sourceRef');
  const description = text(input.text, 'text');
  const attempt = kind === 'attempt';
  const validation = kind === 'validation';
  requireCondition(['issueKey', 'attemptId', 'outcome'].every(key => Object.hasOwn(input, key) === attempt),
    'invalid_input', 'attempt metadata is required only for attempts');
  requireCondition(Object.hasOwn(input, 'actionKey') === validation, 'invalid_input', 'actionKey is required only for validation');
  const details = {};
  if (attempt) {
    details.issueKey = identifier(input.issueKey, 'issueKey');
    details.attemptId = identifier(input.attemptId, 'attemptId');
    details.outcome = choice(input.outcome, 'outcome', ['success', 'failure']);
  }
  if (validation) details.actionKey = identifier(input.actionKey, 'actionKey');
  const canonical = digest(attempt ? ['attempt', details.issueKey, details.attemptId] : ['host', kind, sourceRef]);
  return storeEvidence(ctx, { id, origin: 'host', kind, sourceRef, text: description, canonical, ...details });
}

function userFact(ctx, sourceRef, goal) {
  const canonical = digest(['host', 'user-message', sourceRef]);
  return storeEvidence(ctx, { id: `message:${canonical}`, origin: 'host', kind: 'user-message', sourceRef, text: goal, canonical });
}

function recordObservation(ctx, input) {
  const id = identifier(input.id, 'id');
  const kind = choice(input.kind, 'kind', OBSERVATION_KINDS);
  const issueKey = identifier(input.issueKey, 'issueKey');
  const entityKey = identifier(input.entityKey, 'entityKey');
  const evidenceRefs = references(input.evidenceRefs, 'evidenceRefs').sort();
  const anchors = evidenceFor(ctx, evidenceRefs);
  requireCondition(anchors.every(item => item.origin === 'host'), 'untrusted_evidence', 'observations require host evidence');
  const canonical = digest(['agent', kind, issueKey, entityKey]);
  return storeEvidence(ctx, { id, origin: 'agent', kind, issueKey, entityKey, evidenceRefs,
    text: text(input.text, 'text'), canonical });
}

function storeEvidence(ctx, item) {
  const rev = ctx.frame.revision;
  const idKey = versioned(rev, item.id);
  const existing = get(ctx, 'evidence', idKey);
  const key = versioned(rev, item.canonical);
  const canonical = get(ctx, 'evidence-key', key);
  requireCondition(!existing || existing.canonical === item.canonical, 'evidence_conflict', 'ID is bound to a different fact');
  if (canonical) {
    const original = get(ctx, 'evidence', versioned(rev, canonical.id));
    const { seq: _seq, revision: _revision, id: _id, ...prior } = original;
    const { id: _incoming, ...next } = item;
    const compare = item.kind === 'attempt' ? ['kind', 'issueKey', 'attemptId', 'outcome'] : Object.keys(next);
    requireCondition(item.origin === 'agent' || compare.every(name => digest(prior[name]) === digest(next[name])),
      'evidence_conflict', 'source already has different evidence');
    return { status: 'already-recorded', id: canonical.id };
  }
  const seq = append(ctx, 'evidence.recorded', item.id, item);
  put(ctx, 'evidence', idKey, { ...item, revision: rev, seq });
  put(ctx, 'evidence-key', key, { id: item.id });
  return { status: 'recorded', id: item.id };
}

function evidenceFor(ctx, refs) {
  return refs.map(id => {
    const item = get(ctx, 'evidence', versioned(ctx.frame.revision, id));
    requireCondition(item, 'evidence_not_found', `evidence ${id} does not exist in the current goal revision`);
    return item;
  });
}

function writeEntry(ctx, input) {
  const id = identifier(input.id, 'id');
  const type = choice(input.type, 'type', ['constraint', 'assumption', 'dru', 'task']);
  const status = choice(input.status, 'status', ['open', 'active', 'pending-evidence', 'obsolete']);
  const evidenceRefs = references(input.evidenceRefs, 'evidenceRefs', { empty: type === 'task' });
  evidenceFor(ctx, evidenceRefs);
  const body = { id, type, status, evidenceRefs, text: text(input.text, 'text'), revision: ctx.frame.revision };
  const key = versioned(ctx.frame.revision, id);
  const previous = get(ctx, 'entry', key);
  requireCondition(!previous || previous.type === type, 'entry_conflict', 'entry type cannot change');
  if (type === 'constraint') body.classification = choice(input.classification, 'classification', ['hard', 'soft', 'candidate']);
  else requireCondition(!Object.hasOwn(input, 'classification'), 'invalid_input', 'only constraints have classification');
  for (const name of ['decisionImpact', 'trigger', 'rollback', 'verify']) {
    if (Object.hasOwn(input, name)) body[name] = text(input[name], name);
  }
  if (Object.hasOwn(input, 'voi')) body.voi = choice(input.voi, 'voi', ['high', 'medium', 'low']);
  if (Object.hasOwn(input, 'dependsOn')) {
    body.dependsOn = references(input.dependsOn, 'dependsOn', { empty: true });
    checkDependencies(ctx, body);
  }
  if (previous && digest(previous) === digest(body)) return { status: 'unchanged', id };
  append(ctx, 'entry.written', id, body);
  put(ctx, 'entry', key, body);
  return { status: 'written', id };
}

function checkDependencies(ctx, entry) {
  const remaining = [...entry.dependsOn];
  const visited = new Set();
  while (remaining.length) {
    const id = remaining.pop();
    requireCondition(id !== entry.id, 'dependency_cycle', 'entry depends on itself');
    if (visited.has(id)) continue;
    visited.add(id);
    const item = get(ctx, 'entry', versioned(ctx.frame.revision, id));
    requireCondition(item, 'entry_not_found', 'dependency must exist in the current goal revision');
    remaining.push(...(item.dependsOn ?? []));
  }
}

function metricsFor(ctx, issueKey) {
  const items = list(ctx, 'evidence', ctx.frame.revision).filter(item => item.issueKey === issueKey);
  const count = kind => items.filter(item => item.kind === kind).length;
  let consecutiveFailures = 0;
  const attempts = items.filter(item => item.kind === 'attempt').sort((a, b) => b.seq - a.seq);
  for (const attempt of attempts) {
    if (attempt.outcome === 'success') break;
    consecutiveFailures += 1;
  }
  return { syncPoints: count('sync-point'), patchLayers: count('patch-layer'), listenerSources: count('listener-source'),
    stateCoupling: count('existing-state-coupling'), affectedFiles: count('affected-file'), consecutiveFailures };
}

function review(ctx, input) {
  const issueKey = identifier(input.issueKey, 'issueKey');
  const candidate = flag(input.candidate, 'candidate');
  const affectsRoute = flag(input.affectsRoute, 'affectsRoute');
  const reason = text(input.reason, 'reason');
  const evidenceRefs = references(input.evidenceRefs, 'evidenceRefs', { empty: !candidate });
  evidenceFor(ctx, evidenceRefs);
  const metrics = metricsFor(ctx, issueKey);
  const policy = ctx.frame.policy;
  const triggers = [];
  if (candidate) triggers.push('candidate');
  if (metrics.syncPoints >= policy.syncPoints && metrics.patchLayers >= policy.patchLayers) triggers.push('sync-and-patches');
  if (metrics.consecutiveFailures >= policy.consecutiveFailures) triggers.push('consecutive-failures');
  if (metrics.listenerSources >= policy.listenerSources && metrics.stateCoupling > 0) triggers.push('listeners-and-coupling');
  if (triggers.length === 0) return { status: 'below-threshold', metrics };
  const issueFacts = list(ctx, 'evidence', ctx.frame.revision).filter(item => item.issueKey === issueKey);
  return queueReview(ctx, { issueKey, evidenceRefs: [...new Set([...evidenceRefs, ...issueFacts.map(item => item.id)])],
    affectsRoute, reason, metrics, triggers });
}

function queueReview(ctx, reviewItem) {
  const key = versioned(ctx.frame.revision, reviewItem.issueKey);
  const previous = get(ctx, 'review', key);
  const body = { ...reviewItem, revision: ctx.frame.revision,
    evidenceRefs: [...new Set([...(previous?.evidenceRefs ?? []), ...reviewItem.evidenceRefs])],
    voi: reviewItem.affectsRoute || previous?.voi === 'high' ? 'high' : 'low' };
  append(ctx, 'review.queued', body.issueKey, body);
  put(ctx, 'review', key, body);
  return { status: 'queued', issueKey: body.issueKey, voi: body.voi, metrics: body.metrics, triggers: body.triggers };
}

function receiveUserMessage(ctx, input) {
  const messageId = identifier(input.messageId, 'messageId');
  const sequence = integer(input.sequence, 'sequence');
  const sourceRef = text(input.sourceRef, 'sourceRef');
  const previous = get(ctx, 'inbox', messageId);
  if (previous) {
    requireCondition(previous.sequence === sequence && previous.sourceRef === sourceRef,
      'message_conflict', 'message ID already has another source or sequence');
    return { status: 'already-received', messageId };
  }
  requireCondition(sequence > ctx.frame.inboxSequence, 'inbox_out_of_order', 'user message sequence must increase');
  ctx.frame.inboxSequence = sequence;
  save(ctx);
  const message = { messageId, sequence, sourceRef, status: 'pending' };
  append(ctx, 'inbox.received', messageId, message);
  put(ctx, 'inbox', messageId, message);
  return { status: 'received', messageId };
}

function classifyUserMessage(ctx, input) {
  const messageId = identifier(input.messageId, 'messageId');
  const disposition = choice(input.disposition, 'disposition', ['unchanged', 'revise']);
  const revision = disposition === 'revise';
  requireCondition(['goal', 'route'].every(key => Object.hasOwn(input, key) === revision), 'invalid_input', 'goal and route are only accepted for a revision');
  const next = pending(ctx)[0];
  requireCondition(next?.messageId === messageId, 'inbox_out_of_order', 'classify the oldest unclassified user message first');
  if (revision) {
    const oldRevision = ctx.frame.revision;
    invalidateOpen(ctx, 'goal_revised');
    revokeGrants(ctx, 'goal_revised');
    ctx.frame.revision = integer(oldRevision + 1, 'next revision');
    ctx.frame.goal = text(input.goal, 'goal');
    ctx.frame.route = routeFrom(input.route);
    ctx.frame.sourceRef = next.sourceRef;
    save(ctx);
    append(ctx, 'task.revised', ctx.frame.taskId, { oldRevision, goal: ctx.frame.goal, route: ctx.frame.route, sourceRef: next.sourceRef });
    const fact = userFact(ctx, next.sourceRef, ctx.frame.goal);
    queueReview(ctx, { issueKey: 'goal-revision', evidenceRefs: [fact.id], affectsRoute: true,
      reason: 'The user revised the goal or a constraint that affects the available routes.',
      metrics: metricsFor(ctx, 'goal-revision'), triggers: ['user-revision'] });
  }
  const result = { ...next, status: disposition, resolvedRevision: ctx.frame.revision };
  put(ctx, 'inbox', messageId, result);
  append(ctx, 'inbox.classified', messageId, result);
  return { status: revision ? 'revised' : 'unchanged', revision: ctx.frame.revision };
}

function budgetFor(ctx) {
  const rows = list(ctx, 'proposal');
  const shown = rows.filter(item => item.deliveryState === 'shown').length;
  const held = rows.filter(item => ['reserved', 'unknown'].includes(item.deliveryState)).length;
  return { limit: ctx.frame.policy.budget, shown, held, available: Math.max(0, ctx.frame.policy.budget - shown - held) };
}

function snapshot(ctx, trusted) {
  const { frame } = ctx;
  const current = bucket => list(ctx, bucket, frame.revision);
  const proposals = current('proposal').map(item => ({ ...item, refactorPreference: refactorPreferenceFrom(item) }));
  const state = {
    ...frame, budget: budgetFor(ctx), pending: pending(ctx).map(item => ({ messageId: item.messageId, sequence: item.sequence })),
    evidence: current('evidence'), entries: current('entry'), reviews: current('review'), proposals,
  };
  if (trusted) {
    state.grants = current('grant').filter(item => item.status === 'active');
    state.unconfirmedDeliveries = list(ctx, 'proposal').filter(item => item.deliveryState === 'unknown')
      .map(({ id, deliveryId, status, revision }) => ({ proposalId: id, deliveryId, status, revision }));
  }
  return state;
}

function groundingKeys(ctx, items) {
  return [...new Set(items.flatMap(item => item.origin === 'host' ? [item.canonical] :
    evidenceFor(ctx, item.evidenceRefs).map(anchor => anchor.canonical)))].sort();
}

function requestDecision(ctx, input) {
  const proposal = proposalFrom(input.proposal, ctx.frame.route);
  const evidence = evidenceFor(ctx, proposal.evidenceRefs);
  for (const option of proposal.options) {
    if (!option.verificationRefs) continue;
    const verification = evidenceFor(ctx, option.verificationRefs);
    requireCondition(verification.every(item => item.origin === 'host' && item.kind === 'validation' &&
      item.actionKey === option.actionKey && proposal.evidenceRefs.includes(item.id)),
    'untrusted_evidence', 'feasibility references must be included host validation facts for the proposed action');
  }
  const gate = gateProposal(ctx, proposal, evidence);
  append(ctx, 'decision.evaluated', proposal.id, { issueKey: proposal.issueKey, checkpointId: proposal.checkpointId,
    stage: proposal.stage, nextStep: proposal.nextStep, rationale: proposal.rationale, evidenceRefs: proposal.evidenceRefs,
    policyVersion: ctx.frame.policy.version, refactorPreference: ctx.frame.refactorPreference, status: gate.status });
  if (!['registered', 'shadow'].includes(gate.status)) return { status: gate.status, proposalId: proposal.id };
  const interactive = gate.status === 'registered';
  const body = { ...proposal, revision: ctx.frame.revision, policyVersion: ctx.frame.policy.version,
    refactorPreference: ctx.frame.refactorPreference,
    status: gate.status, grounding: gate.grounding, evidenceSignature: gate.evidenceSignature,
    registeredAt: ctx.now, expiresAt: ctx.now + ctx.frame.policy.ttlMs,
    deliveryState: interactive ? 'reserved' : 'none',
    deliveryId: interactive ? `delivery:${digest([ctx.frame.taskId, proposal.id])}` : null };
  put(ctx, 'proposal', proposal.id, body);
  append(ctx, interactive ? 'decision.registered' : 'decision.shadowed', proposal.id, body);
  return { status: gate.status, proposalId: proposal.id, revision: body.revision, expiresAt: body.expiresAt };
}

function gateProposal(ctx, proposal, evidence) {
  if (pending(ctx).length) return { status: 'user-update-pending' };
  if (ctx.frame.mode === 'off') return { status: 'off' };
  const reviewItem = get(ctx, 'review', versioned(ctx.frame.revision, proposal.issueKey));
  if (!reviewItem || !proposal.evidenceRefs.some(id => reviewItem.evidenceRefs.includes(id))) return { status: 'no-review' };
  if (proposal.owner !== 'user' || proposal.stage !== 'commit' || !proposal.materialRework ||
    !proposal.routeChanges || proposal.canCheckFirst) return { status: 'internal-only' };
  const grounding = groundingKeys(ctx, evidence);
  const evidenceSignature = digest(evidence.map(item => item.canonical).sort());
  const previous = list(ctx, 'proposal').filter(item => item.issueKey === proposal.issueKey);
  if (get(ctx, 'proposal', proposal.id)) return { status: 'duplicate-id' };
  for (const item of previous) expireIfDue(ctx, item);
  const settled = previous.filter(item => item.status === 'selected').sort((a, b) => b.resolvedSeq - a.resolvedSeq);
  const rejected = settled.find(item => item.selectedScope === 'continue');
  if (rejected) {
    if (proposal.basisKey === rejected.basisKey || !grounding.some(key => !rejected.grounding.includes(key))) {
      return { status: 'rejected-basis' };
    }
    if (settled.slice(0, 2).length === 2 && settled.slice(0, 2).every(item => item.selectedScope === 'continue') &&
      ctx.now < rejected.resolvedAt + ctx.frame.policy.repeatDelayMs) return { status: 'rejection-cooldown' };
  }
  const same = previous.filter(item => item.revision === ctx.frame.revision &&
    (item.status !== 'shadow' || ctx.frame.mode === 'shadow'));
  if (same.some(item => item.basisKey === proposal.basisKey || item.evidenceSignature === evidenceSignature)) return { status: 'duplicate' };
  if (ctx.frame.mode === 'interactive') {
    if (previous.some(item => OPEN.has(item.status))) return { status: 'issue-pending' };
    for (const item of list(ctx, 'proposal')) expireIfDue(ctx, item);
    if (budgetFor(ctx).available === 0) return { status: 'budget' };
  }
  return { status: ctx.frame.mode === 'shadow' ? 'shadow' : 'registered', grounding, evidenceSignature };
}

function proposalFor(ctx, input) {
  const id = identifier(input.proposalId, 'proposalId');
  const proposal = get(ctx, 'proposal', id);
  requireCondition(proposal, 'proposal_not_found', 'proposal does not exist');
  proposal.refactorPreference = refactorPreferenceFrom(proposal);
  return proposal;
}

function saveProposal(ctx, proposal) {
  put(ctx, 'proposal', proposal.id, proposal, proposal.revision);
}

function closeProposal(ctx, proposal, status, reason) {
  proposal.status = status;
  proposal.closedReason = reason;
  if (proposal.deliveryState === 'reserved') proposal.deliveryState = 'none';
  proposal.resolvedAt = ctx.now;
  proposal.resolvedSeq = append(ctx, `decision.${status}`, proposal.id, {
    proposalRevision: proposal.revision, reason, refactorPreference: ctx.frame.refactorPreference,
  });
  saveProposal(ctx, proposal);
}

function invalidateOpen(ctx, reason) {
  for (const item of list(ctx, 'proposal', ctx.frame.revision)) {
    if (OPEN.has(item.status)) closeProposal(ctx, item, 'invalidated', reason);
  }
}

function revokeGrants(ctx, reason) {
  for (const grant of list(ctx, 'grant', ctx.frame.revision)) {
    if (grant.status !== 'active') continue;
    grant.status = 'revoked';
    append(ctx, 'grant.revoked', grant.id, { cause: reason });
    put(ctx, 'grant', grant.id, grant, grant.revision);
  }
}

function expireIfDue(ctx, proposal) {
  if (!OPEN.has(proposal.status) || ctx.now < proposal.expiresAt) return false;
  closeProposal(ctx, proposal, 'timed-out', 'deadline');
  return true;
}

function claimDelivery(ctx, input) {
  const proposal = proposalFor(ctx, input);
  if (pending(ctx).length) return { status: 'user-update-pending' };
  expireIfDue(ctx, proposal);
  if (proposal.status === 'offered') return { status: 'reconcile', deliveryId: proposal.deliveryId };
  if (proposal.status !== 'registered' || proposal.revision !== ctx.frame.revision || ctx.frame.mode !== 'interactive') {
    return { status: 'not-open', proposalStatus: proposal.status };
  }
  proposal.status = 'offered';
  proposal.deliveryState = 'unknown';
  append(ctx, 'delivery.claimed', proposal.id, { deliveryId: proposal.deliveryId });
  saveProposal(ctx, proposal);
  return { status: 'claimed', deliveryId: proposal.deliveryId, proposal };
}

function checkDelivery(proposal, value) {
  const deliveryId = identifier(value, 'deliveryId');
  requireCondition(deliveryId === proposal.deliveryId, 'delivery_mismatch', 'delivery ID does not match the proposal');
}

function confirmDelivery(ctx, input) {
  const proposal = proposalFor(ctx, input);
  checkDelivery(proposal, input.deliveryId);
  const disposition = choice(input.result, 'result', ['shown', 'not-shown']);
  const state = disposition === 'shown' ? 'shown' : 'never';
  if (ACKNOWLEDGED.has(proposal.deliveryState)) {
    requireCondition(proposal.deliveryState === state, 'delivery_conflict', 'delivery already has a conflicting receipt');
    return { status: 'already-confirmed', proposalStatus: proposal.status };
  }
  requireCondition(proposal.deliveryState === 'unknown', 'delivery_not_claimed', 'delivery has no claim to reconcile');
  expireIfDue(ctx, proposal);
  proposal.deliveryState = state;
  append(ctx, 'delivery.confirmed', proposal.id, { deliveryId: proposal.deliveryId, result: disposition });
  if (proposal.status === 'offered' && disposition === 'shown') proposal.status = 'shown';
  if (proposal.status === 'offered' && disposition === 'not-shown') closeProposal(ctx, proposal, 'delivery-failed', 'not-shown');
  else saveProposal(ctx, proposal);
  return { status: 'confirmed', proposalStatus: proposal.status,
    ...(proposal.status === 'delivery-failed' ? { resume: fallback(ctx, proposal.revision) } : {}) };
}

function answer(ctx, input) {
  const proposal = proposalFor(ctx, input);
  checkDelivery(proposal, input.deliveryId);
  const value = identifier(input.answer, 'answer');
  const sourceRef = text(input.sourceRef, 'sourceRef');
  if (pending(ctx).length) return { status: 'user-update-pending' };
  if (expireIfDue(ctx, proposal)) return { status: 'timed-out', resume: fallback(ctx, proposal.revision) };
  if (proposal.revision !== ctx.frame.revision || proposal.status !== 'shown' || ctx.frame.mode !== 'interactive') {
    return { status: 'not-open', proposalStatus: proposal.status };
  }
  const option = proposal.options.find(item => item.id === value);
  requireCondition(option || value === 'skip', 'option_not_found', 'answer does not select an option');
  if (value === 'skip') {
    proposal.answerSourceRef = sourceRef;
    closeProposal(ctx, proposal, 'skipped', 'user-skipped');
    append(ctx, 'user.decision', proposal.id, { sourceRef, outcome: 'skip', refactorPreference: ctx.frame.refactorPreference });
    return { status: 'skipped', resume: fallback(ctx, proposal.revision) };
  }
  proposal.selectedOptionId = option.id;
  proposal.selectedScope = option.scope;
  proposal.answerSourceRef = sourceRef;
  closeProposal(ctx, proposal, 'selected', 'user-selected');
  append(ctx, 'user.decision', proposal.id, { sourceRef, optionId: option.id, scope: option.scope, actionKey: option.actionKey,
    refactorPreference: ctx.frame.refactorPreference });
  if (option.route === 'keep') return { status: 'selected', optionId: option.id, resume: fallback(ctx, proposal.revision) };
  const grant = {
    id: `grant:${digest([ctx.frame.taskId, proposal.id, option.id])}`, proposalId: proposal.id, revision: proposal.revision,
    level: proposal.level, scope: option.scope, actionKey: option.actionKey, status: 'active', sourceRef,
  };
  append(ctx, 'grant.issued', grant.id, grant);
  put(ctx, 'grant', grant.id, grant);
  return { status: 'selected', optionId: option.id, resume: { kind: 'grant', grantId: grant.id, scope: grant.scope, actionKey: grant.actionKey, revision: grant.revision } };
}

function expire(ctx, input) {
  const proposal = proposalFor(ctx, input);
  if (expireIfDue(ctx, proposal)) return { status: 'timed-out', resume: fallback(ctx, proposal.revision) };
  return OPEN.has(proposal.status) ? { status: 'not-due' } : { status: 'not-open', proposalStatus: proposal.status };
}

function consumeGrant(ctx, input) {
  const id = identifier(input.grantId, 'grantId');
  const scope = choice(input.scope, 'scope', ['evaluate', 'implement']);
  const actionKey = identifier(input.actionKey, 'actionKey');
  const grant = get(ctx, 'grant', id);
  requireCondition(grant, 'grant_not_found', 'grant does not exist');
  requireCondition(grant.scope === scope && grant.actionKey === actionKey, 'grant_scope_mismatch', 'grant does not cover the action');
  if (pending(ctx).length) return { status: 'user-update-pending' };
  if (grant.status !== 'active' || grant.revision !== ctx.frame.revision) return { status: 'grant-unavailable' };
  grant.status = 'consumed';
  append(ctx, 'grant.consumed', id, { scope, actionKey });
  put(ctx, 'grant', id, grant, grant.revision);
  return { status: 'authorized', grantId: id, scope, actionKey, revision: grant.revision };
}
