import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { openLedger } from './core/sidecar-ledger.mjs';
import { hash, nativeArgs, parameters, proposalFor, toolName, validateChoice } from './global-choice.js';

const advice = [
  'When the user asks for an opinion or a recommendation, answer directly in chat.',
  'If the available source or user-provided constraints support a useful refactor, describe it alongside the direct approach. State the evidence, your recommendation, its benefit and cost, and what would change your recommendation.',
  'If evidence is thin, identify the uncertainty. For advice alone, leave implementation to the user’s decision and finish in chat without opening a choice panel or editing files.',
].join(' ');
const guidance = 'During authorized implementation, when a real implementation fork would cause material rework, first finish shared work and inspect the source. If a concrete next operation depends on a user-owned tradeoff that further inspection cannot resolve, call sidecar_route_choice alone before that operation. Before turning ambiguous user wording into acceptance criteria, tests, or shipped behavior, check whether two plausible readings would produce noticeably different user-visible outcomes. If the conversation and source leave both open, use that tool to ask one concrete question naming the two outcomes before committing to either, even for a small change. If context settles it, proceed. Quote a source line you actually read. Describe both routes and consequences in the user’s language. Keep routine coding, verification, and decisions already delegated to you moving. A choice only continues existing authority or requests read-only evaluation; it never authorizes edits. A skipped, stale, cancelled, or unconfirmed question grants nothing. Do not simulate a user choice.';
const outcome = (status, detail = {}) => ({ status, ...detail });
const safeGoal = text => text.length <= 4096 ? text : `${text.slice(0, 4020)}… [full user input in DSH session]`;
const recentReadLimit = 32;
const exploration = {
  conservative: {
    before: 'Start at the requested change site and the contract it must preserve. Read adjacent code when a concrete dependency blocks a local fix.',
    after: 'Form a minimal compatible route from the observed implementation. Follow a dependency further if the local route would break a required behavior.',
  },
  balanced: {
    before: 'Read the change site and its direct callers. Look for an existing implementation that could be reused within this boundary.',
    after: 'Compare the direct fix with a focused local refactor when the observed callers or duplication suggest it could avoid rework.',
  },
  exploratory: {
    before: 'Trace the relevant dependency across adjacent modules. Inspect where state and interface contracts are owned to find a viable structural alternative.',
    after: 'Compare the local route with a source-supported alternative that moves a responsibility or changes a module boundary. Trace compatibility, migration, verification and rollback costs before presenting it.',
  },
};

function within(cwd, file) {
  const path = relative(cwd, file);
  return path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function newInput(task, id, text, ref) {
  if (id === task.input?.id) return;
  task.offer?.controller.abort();
  task.reads.length = 0;
  const [firstLine] = text.split(/\r?\n/u, 1);
  const override = Object.keys(exploration).find(value => firstLine === `refactorPreference=${value}`);
  task.input = { id, text: safeGoal(text.trim()), ref, override, refactorPreference: override ?? task.defaultPreference };
  if (task.ledger) revise(task);
  else if (existsSync(task.filename)) ensureLedger(task);
}

function revise(task) {
  const { host } = task.ledger;
  const { ref, id, text } = task.input;
  const state = host.status({ taskId: task.id });
  function configure() {
    const { refactorPreference } = task.input;
    if (state.refactorPreference !== refactorPreference) {
      host.configure({ taskId: task.id, opId: `preference:${randomUUID()}`, mode: state.mode, refactorPreference });
    }
  }
  if (state.sourceRef === ref) {
    task.revision = state.revision;
    task.input.refactorPreference = task.input.override ?? state.refactorPreference;
    configure();
    return;
  }
  const messageId = `m:${hash(id)}`;
  const base = { taskId: task.id, messageId };
  const sequence = state.pending.find(item => item.messageId === messageId)?.sequence ?? state.inboxSequence + 1;
  const receipt = host.receiveUserMessage({ ...base, opId: `in:${messageId}`, sequence, sourceRef: ref });
  // A crash between receiving and classifying may leave an older pending message.
  const pending = host.status({ taskId: task.id }).pending;
  for (const item of pending) {
    const current = item.messageId === messageId;
    // Commit the effective preference while the inbox still blocks decisions. A
    // replay after classification then sees the same goal and preference together.
    if (current) configure();
    const answer = host.classifyUserMessage({ taskId: task.id, messageId: item.messageId, opId: `class:${item.messageId}`,
      ...(current ? { disposition: 'revise', goal: text, route: null } : { disposition: 'unchanged' }) });
    task.revision = answer.revision;
  }
  if (receipt.replayed && !pending.length) throw new Error('Replayed user input has already been superseded');
}

function ensureLedger(task) {
  if (task.ledger) return;
  mkdirSync(task.stateDir, { recursive: true, mode: 0o700 });
  const ledger = openLedger(task.filename);
  task.ledger = ledger;
  try {
    try { ledger.host.status({ taskId: task.id }); }
    catch (error) {
      if (error.code !== 'task_not_found') throw error;
      ledger.host.startTask({ taskId: task.id, opId: 'start', goal: task.input.text, sourceRef: task.input.ref,
        route: null, refactorPreference: task.input.refactorPreference });
      ledger.host.configure({ taskId: task.id, opId: 'start-interactive', mode: 'interactive' });
    }
    revise(task);
  } catch (error) {
    ledger.close();
    task.ledger = undefined;
    throw error;
  }
}

export function applyGlobal(ctx, { stateDir, refactorPreference = 'balanced' } = {}) {
  if (typeof refactorPreference !== 'string' || !Object.hasOwn(exploration, refactorPreference)) {
    throw new Error('refactorPreference must be conservative, balanced or exploratory');
  }
  if (!stateDir || !isAbsolute(stateDir)) throw new Error('SidecarLedger needs an absolute stateDir for ordinary sessions');
  const tasks = new Map();
  const bySession = new WeakMap();
  const dispatches = new Map();
  const log = ctx.logger('sidecar-ledger-global');
  const root = agent => agent?.id && agent.session?.header?.cwd && agent.session.header.origin !== 'subagent';
  const cwd = agent => ctx.workingDirectory?.get(agent.session) ?? agent.session.header.cwd;

  function acceptMessage({ agent, message }) {
    if (message?.source?.kind !== 'user' || !message.id || !root(agent)) return;
    const text = message.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
    let task = tasks.get(agent);
    if (!text.trim()) {
      if (task) disarm(task);
      return task;
    }
    if (!task) {
      const key = hash(agent.id);
      task = { id: `global:${key}`, filename: join(stateDir, `${key}.sqlite`), stateDir,
        agent, reads: [], defaultPreference: refactorPreference };
      tasks.set(agent, task);
      bySession.set(agent.session, task);
    }
    try {
      newInput(task, message.id, text, `dsh:${agent.id}:user:${message.id}`);
    } catch (error) { disarm(task); log.warn('SidecarLedger user input unavailable: %s', error.message); }
    return task;
  }
  ctx.on('agent/inbox/inserted', event => {
    const task = acceptMessage(event);
    if (task) task.sawLiveInput = true;
  }, { global: true });

  function disarm(task) {
    task.offer?.controller.abort();
    task.input = undefined;
    task.reads.length = 0;
  }
  // The loop resolves tools and assembles the prompt before agent/pre-step.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const task = bySession.get(session);
    if (task?.input && task.input.turn === event.data.turn) disarm(task);
  }, { global: true });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const task = tasks.get(agent);
    if (task?.input && task.input.id === message.id) disarm(task);
  }, { global: true });
  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    // Resume claims persisted messages without replaying insertions. Once a live
    // user update arrives, a late claim must never replace that newer steering.
    let task = tasks.get(agent);
    if (!task?.sawLiveInput) task = acceptMessage({ agent, message });
    if (task?.input?.id === message.id) task.input.turn = turn;
  }, { global: true });
  ctx.on('agent/pre-step', ({ agent, turn }, next) => {
    const task = tasks.get(agent);
    if (task?.input?.turn !== undefined && task.input.turn !== turn) disarm(task);
    return next();
  }, { global: true });

  ctx.on('tools/execute', (exec, next) => {
    const task = tasks.get(exec.agent);
    if (task?.input && exec.name === 'read') {
      try { dispatches.set(exec.token, { task, input: task.input, dir: cwd(exec.agent) }); }
      catch (error) { log.warn('SidecarLedger read context unavailable: %s', error.message); }
    }
    const offer = task?.offer;
    if (offer && exec.name === 'ask_user_question' && exec.callId === offer.callId && !offer.controller.signal.aborted) offer.dispatched = true;
    return next();
  }, { global: true });

  ctx.on('tools/result', (exec, result) => {
    const dispatch = dispatches.get(exec.token);
    if (!dispatch) return;
    dispatches.delete(exec.token);
    const { task, input, dir } = dispatch;
    const value = result.value;
    if (task.input !== input || result.isError !== false || exec.signal.aborted || !value || typeof value.path !== 'string' ||
        !isAbsolute(value.path) || !within(dir, value.path) || !Array.isArray(value.lines) || !value.lines.length ||
        !value.lines.every(line => Number.isSafeInteger(line?.number) && line.number > 0 && typeof line.text === 'string')) return;
    try {
      ensureLedger(task);
      const ref = `dsh:${exec.agent.id}:result:${exec.callId}`;
      const id = `read:${hash(ref)}`;
      task.ledger.host.recordFact({ taskId: task.id, revision: task.revision, opId: id, id, kind: 'code', sourceRef: ref,
        text: `read ${value.path} [${value.lines[0].number}-${value.lines.at(-1).number}] sha256=${hash(JSON.stringify(value.lines))}` });
      task.reads.unshift({ id, path: value.path, dir, lines: value.lines });
      if (task.reads.length > recentReadLimit) task.reads.pop();
    } catch (error) { log.warn('SidecarLedger read receipt unavailable: %s', error.message); }
  }, { global: true });

  const enabled = agent => !!(tasks.get(agent)?.input && tasks.get(agent).reads.length && root(agent) && ctx.tools.get('ask_user_question', agent));
  ctx.systemPrompt.section({ name: 'sidecar-ledger:route-choice', order: 7500, interpolate: false,
    text: ({ scope, toolSet }) => {
      const task = tasks.get(scope);
      if (!task?.input || !root(scope)) return '';
      const range = exploration[task.input.refactorPreference];
      if (task.reads.length) {
        const canAsk = ctx.tools.executable('ask_user_question', scope, toolSet) && ctx.tools.executable(toolName, scope, toolSet);
        const decision = canAsk ? guidance : 'Continue authorized work common to the routes. If the next operation depends on an unresolved user decision, explain the alternatives and ask in chat before taking that step.';
        return `${advice} ${range.after} ${decision}`;
      }
      return ctx.tools.executable('read', scope, toolSet) ? `${advice} ${range.before}` : advice;
    } });

  async function choose(args, exec) {
    validateChoice(args);
    const task = tasks.get(exec.agent);
    const native = ctx.tools.executable('ask_user_question', exec.agent, exec.toolSet);
    if (!task?.input || !task.ledger || !root(exec.agent) || !native) return outcome('unavailable');
    if (task.offer) return outcome('issue-pending');
    exec.signal.throwIfAborted();
    const file = resolve(cwd(exec.agent), args.file_path);
    const read = task.reads.find(item => relative(item.path, file) === '' && within(cwd(exec.agent), file) && item.lines.some(l => l.text.includes(args.quote)));
    if (!read) return outcome('no-evidence', { message: 'Read the source in this session and quote an exact line excerpt.' });
    const line = read.lines.find(l => l.text.includes(args.quote)).number;
    const packet = proposalFor(args, read, line, exec.callId);
    const { host, agent: model } = task.ledger;
    const base = { taskId: task.id };
    const rev = { ...base, revision: task.revision };
    model.review({ ...rev, opId: `review:${packet.id}`, issueKey: packet.issueKey, evidenceRefs: packet.evidenceRefs,
      candidate: true, affectsRoute: true, reason: args.issue });
    const registered = model.requestDecision({ ...rev, opId: `request:${packet.id}`, proposal: packet });
    if (registered.status !== 'registered' || registered.replayed) return outcome(registered.replayed ? 'duplicate' : registered.status);
    const delivery = host.claimDelivery({ ...base, opId: `claim:${packet.id}`, proposalId: packet.id });
    if (delivery.status !== 'claimed' || delivery.replayed) return outcome('unavailable');
    const binding = { ...base, proposalId: packet.id, deliveryId: delivery.deliveryId };
    const offer = { callId: `sidecar-${randomUUID()}`, controller: new AbortController() };
    task.offer = offer;
    const deadline = AbortSignal.timeout(Math.max(1, registered.expiresAt - Date.now()));
    const signal = AbortSignal.any([exec.signal, deadline, offer.controller.signal]);
    const input = task.input;
    const ref = `dsh:${exec.agent.id}:result:${offer.callId}`;
    try {
      const batch = await ctx.tools.execute({ agent: exec.agent, toolSet: exec.toolSet, signal, calls: [{ type: 'tool-call',
        id: offer.callId, name: 'ask_user_question', arguments: JSON.stringify(nativeArgs(packet, !!native.parameters?.properties?.timeout)) }] });
      signal.throwIfAborted();
      if (task.input !== input || task.offer !== offer || task.revision !== rev.revision) return outcome('stale');
      if (Date.now() >= registered.expiresAt) { host.expire({ ...base, proposalId: packet.id, opId: `expire:${packet.id}` }); return outcome('timed-out'); }
      const entry = batch.results?.length === 1 && batch.results[0];
      const answers = entry?.result?.value?.answers;
      const answer = Array.isArray(answers) && answers.length === 1 && answers[0];
      if (!offer.dispatched || entry.callId !== offer.callId || entry.result.isError !== false || !answer || answer.id !== packet.id ||
          !Array.isArray(answer.selected) || answer.selected.length > 1 || (answer.custom !== undefined && typeof answer.custom !== 'string')) return outcome('unavailable');
      const option = packet.options.find(o => o.label === answer.selected[0]);
      if (answer.selected.length && !option) return outcome('unavailable');
      const shown = host.confirmDelivery({ ...binding, opId: `shown:${packet.id}`, result: 'shown' });
      if (shown.proposalStatus !== 'shown') return outcome(shown.proposalStatus);
      if (answer.custom?.trim()) {
        newInput(task, offer.callId, answer.custom, ref);
        task.input.turn = input.turn;
        return outcome('corrected', { text: answer.custom.trim(), message: 'Follow the new user input. The previous options carry no authority.' });
      }
      const decision = host.answer({ ...binding, opId: `answer:${packet.id}`, answer: option?.id ?? 'skip', sourceRef: ref });
      if (decision.status !== 'selected') return outcome(decision.status);
      if (decision.resume?.kind === 'grant') {
        const grant = decision.resume;
        const used = host.consumeGrant({ ...rev, opId: `evaluate:${packet.id}`, grantId: grant.grantId, scope: 'evaluate', actionKey: option.actionKey });
        if (used.status !== 'authorized' || used.replayed) return outcome('stale');
      }
      return outcome('selected', { label: option.label, scope: option.scope, message: option.scope === 'evaluate'
        ? 'Investigate this route read-only and report in chat. Implementation or artifact writes require separate authorization.'
        : 'Continue only within the original human request. This choice adds no write permission.' });
    } catch (error) {
      if (task.stopped || task.input !== input) return outcome('stale');
      if (deadline.aborted) { host.expire({ ...base, proposalId: packet.id, opId: `expire:${packet.id}` }); return outcome('timed-out'); }
      if (signal.aborted) return outcome('cancelled');
      log.warn('SidecarLedger question unavailable: %s', error.message);
      return outcome('unavailable');
    } finally {
      if (task.offer === offer) task.offer = undefined;
      offer.controller.abort();
      if (!task.stopped && task.input === input) {
        // Never assert that an unacknowledged panel was displayed. Preserve the held budget if dispatch was attempted.
        if (!offer.dispatched) host.confirmDelivery({ ...binding, opId: `never:${packet.id}`, result: 'not-shown' });
        else if (host.status(base).proposals.some(p => p.id === packet.id && p.status === 'offered')) {
          host.configure({ ...base, opId: `close:${packet.id}`, mode: 'off' });
          host.configure({ ...base, opId: `resume:${packet.id}`, mode: 'interactive' });
        }
      }
    }
  }

  ctx.tools.register({ name: toolName, description: 'Ask when an authorized implementation step depends on a user decision grounded in a successful source read. Answer requests for advice directly in chat.',
    parameters, output: { schema: { type: 'object', additionalProperties: true }, render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    execute: choose }, { when: ({ agent }) => enabled(agent) });

  function dispose(task) {
    if (!task) return;
    task.stopped = true;
    task.offer?.controller.abort();
    task.input = undefined;
    task.ledger?.close();
    tasks.delete(task.agent);
    bySession.delete(task.agent.session);
    for (const [token, entry] of dispatches) if (entry.task === task) dispatches.delete(token);
  }
  ctx.on('agent/disposed', ({ agent }) => dispose(tasks.get(agent)), { global: true });
  ctx.effect(() => () => { for (const task of tasks.values()) dispose(task); }, 'SidecarLedger ordinary sessions');
}
