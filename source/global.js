import { sep } from 'node:path';
import { createGate } from './gate.js';
import { createIntentGuide } from './intent.js';
import { createObserver, foregroundCheck } from './architecture.js';
import { createDiscovery } from './native-discovery.js';
import { canonicalPath, workspaceRelative } from './workspace.js';

const shell = new Set(['pwsh', 'bash', 'shell']);
const writes = new Set(['edit', 'write']);
const searches = new Set(['grep', 'glob']);

function options({ architectureMode = 'off', nativeDiscovery = 'off', thinkingRules = true,
  ruleEvidence = true, designGate = true, hybridReview = false } = {}) {
  for (const [key, value] of Object.entries({ thinkingRules, ruleEvidence, designGate, hybridReview })) {
    if (typeof value !== 'boolean') throw new Error(`Invalid ${key}`);
  }
  if (!['off', 'observe', 'assist'].includes(architectureMode)) throw new Error('Invalid architectureMode');
  if (!['off', 'guided', 'auto'].includes(nativeDiscovery)) throw new Error('Invalid nativeDiscovery');
  // Preserve the old exclusion of automatic prompts until the user migrates.
  const active = architectureMode === 'assist' && !(hybridReview && ruleEvidence);
  return {
    guide: active && thinkingRules,
    gate: active && thinkingRules && designGate,
    observe: active && ruleEvidence,
    discover: active && ruleEvidence && nativeDiscovery !== 'off',
  };
}

function disarm(task) {
  task.input?.discovery?.close();
  task.input?.observer?.close();
  task.input = undefined;
}

function incrementalPrompt(input) {
  const rows = input.observer?.evidence() ?? [];
  rows.push(...(input.discovery?.evidence() ?? []));
  const lines = new Map();
  for (const { key, text } of rows) {
    if (input.delivered.has(key)) continue;
    lines.set(key, text);
    if (lines.size === 3) break;
  }
  const flags = input.observer?.report();
  const limited = flags?.edits && flags.incomplete && Object.keys(flags.coverage.reasons).some(
    reason => /timeout|budget|limit|window|large-vue|projection|snapshot|analysis-error/.test(reason));
  if (limited && !lines.size && !input.delivered.has('gap')) {
    lines.set('gap', '部分源码未完成检查，当前未命中不能视作已排除风险。');
  }
  input.prepared = [...lines.keys()];
  if (limited && !lines.has('gap')) input.prepared.push('gap');
  const result = [input.intent];
  if (lines.size) {
    const coverage = flags?.incomplete ? '，覆盖不完整' : '';
    if (lines.has('gap')) result.push(`Sidecar 检查范围。${lines.get('gap')}`);
    else result.push(`Sidecar 增量证据（本轮历史回执${coverage}，以当前源码为准，不授权删除）`, ...lines.values());
  }
  return result.filter(Boolean).join('\n');
}

// A preview can be repeated. Consume only the keys captured at pre-step, not
// those from a later preview or a deferred check that finished during dispatch.
function consume(input) {
  const request = input.request;
  if (!request || request.signal?.aborted) return;
  input.intent = '';
  for (const key of request.keys) {
    input.delivered.add(key);
    if (input.delivered.size > 128) input.delivered.delete(input.delivered.values().next().value);
  }
  input.request = input.prepared = undefined;
}

export function applyGlobal(ctx, config) {
  const { guide, gate, observe, discover } = options(config);
  const tasks = new Map();
  const bySession = new WeakMap();
  const disposed = new WeakSet();
  const log = ctx.logger('sidecar-ledger-global');
  const root = agent => agent?.id && agent.session?.header?.cwd && agent.session.header.origin !== 'subagent';
  const cwd = agent => ctx.workingDirectory?.get(agent.session) ?? agent.session.header.cwd;

  // Retain message identities only for the lifetime of this live agent. No
  // transcript lookup, user text copy or cross-restart replay guarantee.
  function accept({ agent, message, turn }, live) {
    if (!(guide || observe) || !root(agent) || disposed.has(agent) || message?.source?.kind !== 'user' || !message.id) return;
    let task = tasks.get(agent);
    if (!task) {
      task = { seen: new Set(), ended: -1 };
      tasks.set(agent, task);
      bySession.set(agent.session, task);
    }
    if (!live) {
      if (!Number.isSafeInteger(turn) || turn <= task.ended || turn < task.input?.turn) return;
      if (task.input?.id === message.id) {
        task.input.turn ??= turn;
        return;
      }
      // Resume may claim persisted inputs without new insertions. After a live
      // insertion only a matching claim can own the active user message.
      if (task.live) return;
    }
    if (task.seen.has(message.id)) return;
    if (live) task.live = true;
    task.seen.add(message.id);
    disarm(task);
    if (!message.content?.some(block => block.type === 'text' && block.text?.trim())) return;
    task.input = {
      id: message.id, turn: live ? undefined : turn,
      intent: guide ? createIntentGuide().prompt() : '', gate: gate ? createGate() : undefined,
      calls: new Set(), dispatches: new Map(), delivered: new Set(),
    };
  }
  ctx.on('agent/inbox/inserted', event => accept(event, true), { global: true });
  ctx.on('agent/inbox/claimed', event => accept(event, false), { global: true });
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    const task = tasks.get(agent);
    if (task?.input?.id === message.id) disarm(task);
  }, { global: true });

  // Only a claim assigns a turn. Between an insertion and its claim the
  // preceding request may still be running tools for a different input.
  function currentInput(agent) {
    const input = tasks.get(agent)?.input;
    return input?.turn !== undefined ? input : undefined;
  }

  function resetEvidence(input) {
    input.discovery?.close();
    input.observer?.close();
    input.epoch = Symbol();
    input.delivered.clear();
    input.prepared = input.request = undefined;
    if (!observe) return;
    input.cache = new Map();
    input.observer = createObserver(input.dir, input.cache, { idleRetry: true });
    if (discover) input.discovery = createDiscovery(input.dir, input.cache);
  }
  function bindDirectory(input, dir) {
    if (input.dir === dir) return;
    input.dir = dir;
    input.gate?.resetDirectory();
    input.dispatches.clear();
    resetEvidence(input);
  }
  ctx.on('session/event', (session, event) => {
    const task = bySession.get(session);
    if (!task) return;
    if (event.type === 'turn/end') {
      task.ended = Math.max(task.ended, event.data.turn);
      if (task.input?.turn === event.data.turn) disarm(task);
    } else if (event.type === 'working-directory/change' && task.input?.dir) {
      bindDirectory(task.input, event.data.cwd);
    } else if (event.surfaceOp?.op === 'replace' && event.type !== 'system/message') {
      // The driver routinely reconciles the system prompt by replacement.
      disarm(task);
    } else if (event.type === 'assistant/message') {
      task.input?.gate?.assistant(event.data);
    }
  }, { global: true });

  // The host assembles before pre-step. Never alter its admission decision.
  ctx.on('agent/pre-step', ({ agent, turn, step, signal }, next) => {
    const task = tasks.get(agent);
    const input = currentInput(agent);
    if (!input || turn <= task.ended || turn < input.turn) return next();
    if (input.turn !== turn) {
      disarm(task);
      return next();
    }
    const keys = input.prepared;
    input.request = undefined;
    function admit(decision) {
      if (task.input === input && decision?.kind !== 'reject' && !signal?.aborted && input.prepared === keys) {
        if (keys) input.request = { keys, signal };
        input.gate?.preStep(turn, step, signal);
      }
      return decision;
    }
    const decision = next();
    return decision?.then ? decision.then(admit) : admit(decision);
  }, { global: true });

  ctx.on('tools/execute', (exec, next) => {
    const input = currentInput(exec.agent);
    if (input && !exec.signal.aborted && !input.calls.has(exec.callId)) {
      try {
        bindDirectory(input, cwd(exec.agent));
        if (!exec.parent) consume(input);
        if ((gate && !exec.parent && exec.name === 'todo_write') || (observe &&
          (exec.name === 'read' || writes.has(exec.name) || shell.has(exec.name) || (discover && searches.has(exec.name))))) {
          input.calls.add(exec.callId);
          input.dispatches.set(exec.token, { id: exec.callId, name: exec.name, epoch: input.epoch, observer: input.observer });
        }
      } catch (error) { log.warn('SidecarLedger context unavailable: %s', error.message); }
    }
    return next();
  }, { global: true });

  function invalidate(input, file) {
    // The first receipt for a path may still be in flight. Match its resolved
    // result, including individual search hits, without trusting call arguments.
    const key = canonicalPath(file);
    let affected;
    for (const dispatch of input.dispatches.values()) {
      if (dispatch.name === 'read' || writes.has(dispatch.name) || searches.has(dispatch.name)) {
        (dispatch.invalidated ??= new Set()).add(key);
      } else if (shell.has(dispatch.name)) {
        affected ??= input.observer.affectsChecks(file);
        if (affected) dispatch.interrupted = true;
      }
    }
    if (input.observer.hasPath(file)) input.observer.uncertain(file);
    if (input.discovery?.hasPath(file)) input.discovery.uncertain(file);
  }
  function invalidateShell(dir, exec) {
    const command = canonicalPath(String(exec.arguments?.command ?? '').replaceAll('\\', '/'));
    if (/^\s*(?:git\s+(?:diff|log|show|status|grep)\b|(?:rg|grep|cat|Get-Content|Select-String)\s)[^;&|>`\r\n]*$/iu.test(command)) return;
    const checkout = /\bgit\s+(?:restore|checkout|switch|reset|rebase|merge|pull|apply|stash|cherry-pick)\b/iu.test(command);
    for (const { input } of tasks.values()) {
      if (!input?.observer || input.dir !== dir) continue;
      if (checkout) resetEvidence(input);
      else for (const [file] of input.observer.snapshots()) {
        if (command.includes(canonicalPath(file.split('/').at(-1)))) invalidate(input, file);
      }
    }
  }

  function receive(exec, result) {
    const input = currentInput(exec.agent);
    const dispatch = input?.dispatches.get(exec.token);
    if (dispatch) {
      if (dispatch.id !== exec.callId || dispatch.name !== exec.name) return;
      input.dispatches.delete(exec.token);
      bindDirectory(input, cwd(exec.agent));
    } else if (input?.calls.has(exec.callId)) return;
    const current = dispatch && !exec.signal.aborted && dispatch.observer === input.observer;
    const value = result.value;
    const written = writes.has(exec.name) && result.isError === false && typeof value?.path === 'string';
    // Even a late write by a different agent can invalidate an active snapshot.
    // Never import the other agent's source or findings.
    if (observe && written) {
      for (const { input: peer } of tasks.values()) {
        if (!peer?.observer || (current && peer === input)) continue;
        const local = workspaceRelative(peer.dir, value.path);
        if (local) invalidate(peer, local.split(sep).join('/'));
      }
    }
    if (!dispatch) return;
    if (exec.name === 'todo_write') {
      input.gate?.receive(exec, result);
      return;
    }
    if (!current) return;
    const stale = dispatch.epoch !== input.epoch;
    if (shell.has(exec.name)) {
      if (!foregroundCheck(exec)) invalidateShell(input.dir, exec);
      // An external dependency change already severed its failure chain.
      // An older check must not clear a new chain established since then.
      else if (!dispatch.interrupted) {
        if (stale) input.observer.interruptValidation(exec, result);
        else input.observer.observe(exec, result);
      }
      return;
    }
    if (stale && !written) return;
    if ((dispatch.invalidated || stale) && (written || exec.name === 'read')) {
      const file = workspaceRelative(input.dir, value?.path)?.split(sep).join('/');
      if (!file) return;
      const key = canonicalPath(file);
      if (dispatch.invalidated?.has(key)) {
        if (written) invalidate(input, file);
        return;
      }
      // After a parallel local mutation, accept only a write consistent with
      // the newest available before-image for its actual destination.
      if (stale) {
        const prior = input.observer.snapshots().find(([path]) => canonicalPath(path) === key)?.[1];
        if (prior !== undefined && (typeof value.before !== 'string' || prior !== value.before.replaceAll('\r\n', '\n'))) {
          invalidate(input, file);
          return;
        }
      }
    }
    if (written) input.epoch = Symbol();
    const start = performance.now();
    const analysis = input.observer.observe(exec, result);
    // Search candidates share the parser cache and never warrant a second
    // large parse after a source receipt has exhausted the synchronous budget.
    const skipParse = !!analysis && (performance.now() - start >= 35 || value?.before?.length > 48000 ||
      value?.after?.length > 48000 || value?.totalLines > 1000 || exec.arguments?.content?.length > 48000);
    const finding = input.discovery?.receive(exec, result, { skipParse, invalidated: dispatch.invalidated });
    if (finding?.limited) input.observer.noteDiscoveryLimit();
  }
  ctx.on('tools/result', (exec, result) => {
    try { receive(exec, result); }
    catch (error) { log.warn('SidecarLedger analysis unavailable: %s', error.message); }
  }, { global: true });

  ctx.systemPrompt.section({ name: 'sidecar-ledger:evidence', order: 7500, interpolate: false,
    text: ({ scope, toolSet, signal }) => {
      const input = currentInput(scope);
      if (signal?.aborted || !input || !root(scope)) return '';
      bindDirectory(input, cwd(scope));
      if (input.observer) {
        const changes = new Set([...input.observer.changedPaths(), ...(input.discovery?.changedPaths() ?? [])]);
        for (const file of changes) invalidate(input, file);
      }
      const existing = incrementalPrompt(input);
      if (!input.gate) return existing;
      const available = !!toolSet && ctx.tools?.executable?.('todo_write', scope, toolSet)?.name === 'todo_write';
      return [existing, input.gate.assemble(available)].filter(Boolean).join('\n');
    },
  });

  function dispose(agent) {
    disposed.add(agent);
    const task = tasks.get(agent);
    if (!task) return;
    disarm(task);
    tasks.delete(agent);
    bySession.delete(agent.session);
  }
  ctx.on('agent/disposed', ({ agent }) => dispose(agent), { global: true });
  ctx.effect(() => () => { for (const agent of tasks.keys()) dispose(agent); }, 'SidecarLedger ordinary sessions');
}
