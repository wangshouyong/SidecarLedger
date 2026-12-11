// Run from the release root with: node examples/model-selector.mjs
// Synthetic host, agent and user inputs. No model calls, UI or application writes.
// React illustrates a possible UI route. This script only assesses the value a
// component would receive. React integration and feasibility need a separate test.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../sidecar-ledger.mjs';

// Both routes need to know which model the existing selector actually uses.
const selector = Object.freeze({
  savedDefault: 'compact',
  sessionOverride: 'detailed',
});
const currentRoute = { id: 'keep-selector', label: 'Keep the existing selector and its state contract' };
const issueKey = 'selector-state-ownership';
const evaluation = 'inspect-selector-state';

function requestAtCheckpoint(agent, task, evidenceId, stage) {
  const shared = stage === 'shared-work';
  return agent.requestDecision({
    ...task, opId: `request-${stage}`, revision: 1,
    proposal: {
      id: `selector-${stage}`, issueKey, basisKey: 'two-selection-values',
      level: 2, owner: 'user', stage, materialRework: true, routeChanges: true,
      canCheckFirst: shared, checkpointId: stage,
      problem: 'The saved default and the current session select different models.',
      question: 'Keep the existing selector, or evaluate state ownership for a React alternative first?',
      nextStep: shared ? 'Inspect both values in the fixture.' : 'Write the existing selector binding.',
      rationale: shared ? 'Either route needs the current state contract.' : 'Choosing a different state owner after binding the selector would require rework.',
      evidenceRefs: [evidenceId], defaultOptionId: 'keep',
      options: [
        {
          id: 'keep', label: 'Continue with the existing selector', route: 'keep', scope: 'continue',
          actionKey: currentRoute.id, cost: 'One binding change', impact: 'Preserve session override precedence',
          currentMetric: 'Two selection inputs', expectedMetric: 'One effective selection',
          rollback: 'Revert the binding change', verify: 'Exercise both selection inputs', feasibility: 'unknown',
        },
        {
          id: 'inspect', label: 'Evaluate a React alternative read-only', route: 'change', scope: 'evaluate',
          actionKey: evaluation, cost: 'One read-only state inspection', impact: 'Identify the value a component would receive',
          currentMetric: 'Two selection inputs', expectedMetric: 'One effective selection and its source',
          rollback: 'Discard the assessment', verify: 'Compare the effective selection with the session override', feasibility: 'unknown',
        },
      ],
    },
  });
}

function showProposal({ host, agent }, task) {
  host.startTask({ ...task, opId: 'start', goal: 'Improve the model selector while preserving session overrides.', sourceRef: 'fixture/brief', route: currentRoute });
  host.configure({ ...task, opId: 'enable', mode: 'interactive' });
  const fact = host.recordFact({
    ...task, opId: 'inspect-inputs', revision: 1, id: 'selection-inputs', kind: 'tool-result', sourceRef: 'fixture/selector',
    text: `Saved default = ${selector.savedDefault}. Session override = ${selector.sessionOverride}.`,
  });
  const review = agent.review({
    ...task, opId: 'review', revision: 1, issueKey, evidenceRefs: [fact.id], candidate: true,
    affectsRoute: true, reason: 'Moving selection ownership into a component could change override precedence.',
  });
  assert.equal(review.status, 'queued');
  const shared = requestAtCheckpoint(agent, task, fact.id, 'shared-work');
  assert.equal(shared.status, 'internal-only');
  assert.equal(host.status(task).proposals.length, 0);
  console.log(`Shared inspection: default=${selector.savedDefault}, override=${selector.sessionOverride}; ${shared.status}`);

  const commit = requestAtCheckpoint(agent, task, fact.id, 'commit');
  assert.equal(commit.status, 'registered');
  const { proposalId } = commit;
  const claim = host.claimDelivery({ ...task, opId: 'claim', proposalId });
  assert.equal(claim.status, 'claimed');
  const delivery = { ...task, proposalId, deliveryId: claim.deliveryId };
  // A synthetic host supplies a delivery receipt in place of a UI adapter.
  const shown = host.confirmDelivery({ ...delivery, opId: 'show', result: 'shown' });
  assert.equal(shown.proposalStatus, 'shown');
  console.log(`Before the binding write: ${commit.status} -> ${shown.proposalStatus}`);
  return delivery;
}

function evaluateSelection(host, delivery) {
  const answer = host.answer({ ...delivery, opId: 'choose', answer: 'inspect', sourceRef: 'fixture/choice' });
  assert.equal(answer.status, 'selected');
  const { kind, revision, grantId, actionKey, scope } = answer.resume;
  assert.equal(kind, 'grant');
  assert.equal(scope, 'evaluate');
  assert.equal(actionKey, evaluation);
  const grant = { taskId: delivery.taskId, grantId, revision, actionKey };
  assert.throws(() => host.consumeGrant({ ...grant, opId: 'attempt-write', scope: 'implement' }), { code: 'grant_scope_mismatch' });
  const consumed = host.consumeGrant({ ...grant, opId: 'evaluate', scope });
  assert.equal(consumed.status, 'authorized');

  // A hypothetical React component would receive this resolved value as a prop.
  // Only the host can enforce read-only execution in a real application.
  const effective = selector.sessionOverride ?? selector.savedDefault;
  const source = selector.sessionOverride == null ? 'saved default' : 'session override';
  assert.equal(effective, 'detailed');
  console.log(`Selected ${scope}: ${consumed.status}; implement scope rejected; effective model=${effective} (${source})`);
}

function correctGoal(host, delivery) {
  const { taskId } = delivery;
  const message = { taskId, messageId: 'preserve-binding' };
  host.receiveUserMessage({ ...message, opId: 'receive', sequence: 1, sourceRef: 'fixture/correction' });
  const choice = { ...delivery, answer: 'inspect', sourceRef: 'fixture/late-choice' };
  const pending = host.answer({ ...choice, opId: 'answer-while-pending' });
  assert.equal(pending.status, 'user-update-pending');
  const revised = host.classifyUserMessage({ ...message, opId: 'revise', disposition: 'revise',
    goal: 'Document the current selector without changing its binding.', route: { id: 'document', label: 'Document current behavior' } });
  assert.equal(revised.revision, 2);
  const late = host.answer({ ...choice, opId: 'answer-after-revision' });
  assert.equal(late.status, 'not-open');
  assert.equal(late.proposalStatus, 'invalidated');
  assert.equal(host.status({ taskId }).grants.length, 0);
  console.log(`Correction: ${pending.status} -> revision ${revised.revision}; old choice=${late.status} (${late.proposalStatus})`);
}

console.log('Synthetic model selector | temporary SQLite ledger | no model or UI connection');
const directory = mkdtempSync(join(tmpdir(), 'model-selector-'));
try {
  const ledger = openLedger(join(directory, 'ledger.sqlite'));
  try {
    console.log('\nRead-only evaluation');
    evaluateSelection(ledger.host, showProposal(ledger, { taskId: 'evaluate-selector' }));
    console.log('\nCorrection before the answer');
    correctGoal(ledger.host, showProposal(ledger, { taskId: 'correct-selector' }));
  } finally {
    ledger.close();
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
