import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger } from './dsh-bundle/core/sidecar-ledger.mjs';

// Run `node global-adapter.test.mjs --contract-only` without a DSH installation.
const contractOnly = process.argv.includes('--contract-only');
if (!process.env.SIDECAR_DSH_TEST_CHILD) {
  test('the package exports one development Host, both localized descriptions, and its icon', async () => {
    const manifestUrl = new URL('./dsh-bundle/package.json', import.meta.url);
    const manifest = JSON.parse(readFileSync(manifestUrl, 'utf8'));
    const load = createRequire(manifestUrl);
    const plugin = `${manifest.name}/development`;
    assert.equal(load.resolve(manifest.name), load.resolve(plugin));
    const bundle = await import('./dsh-bundle/development.js');
    assert.deepEqual(bundle.inject, ['agents', 'tools', 'systemPrompt', 'workingDirectory']);
    assert.equal(typeof bundle.apply, 'function');
    assert.equal(load.resolve(`${manifest.name}/icon`), load.resolve(`${plugin}/icon`));
    for (const lang of ['zh', 'en']) {
      const locale = load(`${plugin}/locale/${lang}.json`);
      assert.deepEqual(locale, load(`${manifest.name}/locale/${lang}.json`));
      assert.ok(locale.meta.title.trim() && locale.meta.description.trim());
    }
    const patch = readFileSync(new URL(manifest.dsh.bundle.patch, manifestUrl), 'utf8');
    assert.deepEqual([...patch.matchAll(/^\s*- id: (\S+)$/gmu)].map(match => match[1]), ['sidecar-ledger-development']);
    assert.ok(patch.includes(`name: '${plugin}'`));
    assert.match(patch, /^        refactorPreference: balanced$/mu);
    for (const refactorPreference of ['aggressive', 'toString', null, 1]) {
      assert.throws(() => bundle.apply({}, { refactorPreference }), /refactorPreference/);
    }
    for (const file of manifest.files) assert.ok(existsSync(new URL(file, manifestUrl)), file);
  });

  test('a source-grounded question carries the cited line, both routes and the next operation', async () => {
    const { nativeArgs, proposalFor, validateChoice } = await import('./dsh-bundle/global-choice.js');
    const args = { file_path: 'settings.js', quote: 'keepPrevious', issue: 'Some callers still use the earlier format.',
      next_step: 'Change the settings reader.', question: 'Keep compatibility or evaluate a migration?',
      keep: { label: 'Keep compatibility', impact: 'Read both formats', rollback: 'Restore the reader', verify: 'Run reader tests' },
      evaluate: { label: 'Evaluate a migration', impact: 'Inspect callers', rollback: 'Stop the review', verify: 'List callers' } };
    validateChoice(args);
    assert.throws(() => validateChoice({ ...args, evaluate: args.keep }));
    const packet = proposalFor(args, { id: 'read:sample', path: args.file_path }, 17, 'call-1');
    assert.deepEqual(packet.evidenceRefs, ['read:sample']);
    assert.equal(packet.rationale, 'settings.js:17 · keepPrevious');
    assert.deepEqual(packet.options.map(option => option.scope), ['continue', 'evaluate']);
    const [{ question, id, options }] = nativeArgs(packet, false).questions;
    assert.equal(id, packet.id);
    assert.ok(question.includes(packet.rationale) && question.includes(args.next_step));
    assert.deepEqual(options.map(option => option.label), [args.keep.label, args.evaluate.label]);
  });
}

// A stock Node cannot load packages inside Desktop's app.asar. Use the running
// installation's ASAR-aware Node, without opening the GUI or touching its profile.
if (!contractOnly && process.env.DSH_NODE_EXECUTABLE && !process.versions.electron && !process.env.SIDECAR_DSH_TEST_CHILD) {
  test('global adapter through the installed DSH native executor', t => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', SIDECAR_DSH_TEST_CHILD: '1' };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.env.DSH_NODE_EXECUTABLE, [fileURLToPath(import.meta.url)], {
      env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    t.diagnostic(run.stdout.trim());
  });
} else if (!contractOnly) {
  assert.ok(process.env.DSH_INSTALL_DIR, 'Run from DSH or set DSH_INSTALL_DIR to the matching CLI installation');
  const load = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const { Context } = load('@deepseek-ai/cordis');
  const { ToolsService } = load('@deepseek-ai/dsh-tools');
  const { SystemPrompt } = load('@deepseek-ai/dsh-system-prompt');
  const { agentEvents } = load('@deepseek-ai/dsh-agent');
  const { LocalFileSystem } = load('@deepseek-ai/dsh-fs-local');
  const bundle = await import('./dsh-bundle/development.js');
  assert.ok(bundle.inject.includes('workingDirectory'), 'The desktop host requires explicit injection to access the working directory service');
  const name = 'sidecar_route_choice';
  const filename = 'ledger-policy.mjs';
  const source = new URL('./dsh-bundle/core/ledger-policy.mjs', import.meta.url);
  const quote = 'export function proposalFrom(input, fallback) {';
  const line = readFileSync(source, 'utf8').split(/\r?\n/u).indexOf(quote) + 1;
  assert.ok(line > 1, 'the read window must point to an actual source declaration');
  const goal = '调整路线提议校验，保留现有调用方。';
  const request = {
    file_path: filename, quote,
    issue: '调整提议校验会影响使用旧格式的调用方。', question: '继续兼容旧格式，还是先评估新的提议格式？',
    next_step: '修改 proposalFrom 的输入校验。',
    keep: { label: '保持兼容', impact: '保留当前调用约定', rollback: '还原校验改动', verify: '运行现有契约测试' },
    evaluate: { label: '评估新格式', impact: '核对受影响的调用方', rollback: '放弃评估结论', verify: '只读检查调用位置' },
  };

  async function setup(t, answer, config = {}, { nativeQuestions = true } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'sidecar-global-'));
    const cwd = join(root, 'ordinary-project');
    const stateDir = join(root, 'state');
    mkdirSync(cwd);
    mkdirSync(stateDir);
    copyFileSync(source, join(cwd, filename));
    const ctx = new Context();
    const questions = [];
    const calls = [];
    const fibers = [];
    t.after(async () => {
      try { for (const fiber of fibers.reverse()) await fiber.dispose(); }
      finally { rmSync(root, { recursive: true, force: true }); }
    });
    ctx.provide('agents', {});
    const currentDirectories = new WeakMap();
    const currentDirectory = session => currentDirectories.get(session) ?? session.header.cwd;
    // Production services belong to sibling fibers. Providing workingDirectory on
    // the root would accidentally grant every descendant undeclared access to it.
    fibers.push(ctx.plugin({ apply(provider) {
      provider.provide('workingDirectory', { get: currentDirectory, ensure: async agent => currentDirectory(agent.session) });
    } }));
    ctx.provide('userQuestions', { async ask(input) {
      questions.push(input);
      const { id } = input.questions[0];
      return { answers: [{ id, ...await answer(input) }] };
    } });
    for (const plugin of [SystemPrompt, ToolsService, LocalFileSystem]) fibers.push(ctx.plugin(plugin));
    await Promise.all(fibers.map(fiber => fiber.inertia));
    // Services dependent on another plugin can activate in the next microtask.
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(ctx.tools && ctx.fs && ctx.systemPrompt);
    load('@deepseek-ai/dsh-tool-executor-native').apply(ctx);
    const fs = load('@deepseek-ai/dsh-tool-fs');
    fs.apply(ctx, fs.Config({ readImage: false }));
    if (nativeQuestions) load('@deepseek-ai/dsh-tool-ask-user').apply(ctx);
    let mounted;
    async function mount(settings) {
      if (mounted) await mounted.dispose();
      mounted = ctx.plugin(bundle, { stateDir, ...settings });
      fibers.push(mounted);
      await mounted.inertia;
    }
    await mount(config);
    assert.ok(ctx.tools.get(name), 'global route tool registered');
    ctx.on('tools/result', (exec, result) => { calls.push({ name: exec.name, callId: exec.callId, result }); }, { global: true });
    function agent(header = {}) {
      const id = randomUUID();
      return { id, session: { header: { id, cwd, ...header } } };
    }
    function message(agent, text = goal) {
      const message = { id: randomUUID(), source: { kind: 'user' }, content: [{ type: 'text', text }] };
      agentEvents(ctx, agent).emit('agent/inbox/inserted', { message });
      return message;
    }
    async function call(agent, name, args, signal = new AbortController().signal) {
      const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: {} });
      const id = randomUUID();
      try {
        const batch = await ctx.tools.execute({ agent, toolSet, signal, calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] });
        assert.equal(batch.results.length, 1);
        assert.equal(batch.results[0].callId, id);
        return batch.results[0].result;
      } finally { toolSet.dispose(); }
    }
    function withHost(agent, run) {
      const key = createHash('sha256').update(agent.id).digest('hex');
      const path = join(stateDir, `${key}.sqlite`);
      assert.ok(existsSync(path), 'adapter has committed session evidence');
      const ledger = openLedger(path);
      const taskId = `global:${key}`;
      try { return run(ledger.host, taskId); }
      finally { ledger.close(); }
    }
    function audit(agent) {
      return withHost(agent, (host, taskId) => ({ ...host.status({ taskId }), events: host.events({ taskId, limit: 1000 }) }));
    }
    async function observe(agent, offset = line) {
      const read = await call(agent, 'read', { file_path: filename, offset, limit: 1 });
      assert.equal(read.isError, false, JSON.stringify(read));
      assert.equal(read.value.lines.length, 1);
      assert.equal(read.value.lines[0].number, offset);
      if (offset === line) assert.equal(read.value.lines[0].text, quote);
      return read;
    }
    async function prompt(agent) {
      const signal = new AbortController().signal;
      const modelSelection = { provider: 'test', model: 'test' };
      const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection });
      try {
        const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, signal, modelSelection, toolSet });
        return assembly.sections.find(section => section.name === 'sidecar-ledger:route-choice')?.text ?? '';
      } finally { toolSet.dispose(); }
    }
    return { cwd, ctx, agent, message, call, withHost, audit, observe, prompt, mount, questions, calls, currentDirectories };
  }

  const scopes = {
    conservative: { before: /change site and the contract it must preserve/u, after: /minimal compatible route/u },
    balanced: { before: /change site and its direct callers/u, after: /focused local refactor/u },
    exploratory: { before: /dependency across adjacent modules/u, after: /changes a module boundary/u },
  };

  test('identical user input and source yield three exploration scopes with the same native decision and budget', async t => {
    let firstQuestion, firstBudget;
    const before = new Set(), after = new Set();
    for (const [refactorPreference, patterns] of Object.entries(scopes)) {
      const f = await setup(t, () => ({ selected: [request.evaluate.label] }), { refactorPreference });
      const agent = f.agent();
      assert.equal(await f.prompt(agent), '');
      f.message(agent);
      const initial = await f.prompt(agent);
      before.add(initial);
      assert.match(initial, patterns.before);
      assert.doesNotMatch(initial, /call sidecar_route_choice/u);
      await f.observe(agent);
      const grounded = await f.prompt(agent);
      after.add(grounded);
      assert.match(initial, /answer directly in chat/u);
      assert.match(grounded, /answer directly in chat/u);
      assert.match(grounded, patterns.after);
      assert.match(grounded, /further inspection cannot resolve, call sidecar_route_choice alone/u);
      assert.equal((await f.call(agent, name, request)).value.scope, 'evaluate');
      const state = f.audit(agent);
      assert.equal(state.refactorPreference, refactorPreference);
      assert.equal(state.proposals[0].refactorPreference, refactorPreference);
      assert.equal(state.budget.shown, 1);
      assert.deepEqual(state.grants, []);
      const [question] = f.questions[0].questions;
      const presentation = { question: question.question.replace(f.cwd, '<workspace>'), options: question.options };
      firstQuestion ??= presentation;
      firstBudget ??= state.budget;
      assert.deepEqual(presentation, firstQuestion);
      assert.deepEqual(state.budget, firstBudget);
    }
    assert.equal(before.size, 3);
    assert.equal(after.size, 3);
  });

  for (const nativeQuestions of [true, false]) {
    test(`an opinion request gets chat guidance before and after a read (native questions ${nativeQuestions})`, async t => {
      const f = await setup(t, () => assert.fail('advice should not open a panel'), {}, { nativeQuestions });
      const agent = f.agent();
      f.message(agent, '你觉得这里值得重构吗？');
      const initial = await f.prompt(agent);
      await f.observe(agent);
      const grounded = await f.prompt(agent);
      for (const prompt of [initial, grounded]) {
        assert.match(prompt, /answer directly in chat/u);
        assert.match(prompt, /evidence, your recommendation, its benefit and cost/u);
        assert.match(prompt, /leave implementation to the user’s decision/u);
      }
      assert.equal(grounded.includes('call sidecar_route_choice'), nativeQuestions);
      if (!nativeQuestions) assert.match(grounded, /ask in chat before taking that step/u);
      assert.deepEqual(f.audit(agent).proposals, []);
      assert.equal(f.audit(agent).budget.shown, 0);
      assert.deepEqual(f.calls.map(call => call.name), ['read']);
    });
  }

  test('only an exact first line overrides the host for one revision and remains in the audit', async t => {
    const f = await setup(t, () => ({ selected: [] }), { refactorPreference: 'conservative' });
    const agent = f.agent();
    const directive = 'refactorPreference=exploratory';
    const inputs = [
      [`${directive}\r\n${goal}`, 'exploratory'], [goal, 'conservative'],
      [`refactorPreference=balanced\n${goal}`, 'balanced'], [`\n${directive}\n${goal}`, 'conservative'],
      [` ${directive}\n${goal}`, 'conservative'], [`${directive} \n${goal}`, 'conservative'],
      [`${goal}\n${directive}`, 'conservative'], ['评估大重构，尽量多找几种路线。', 'conservative'],
      ['refactorPreference=Exploratory', 'conservative'], ['refactorPreference=wide', 'conservative'],
    ];
    for (const [index, [text, expected]] of inputs.entries()) {
      const message = f.message(agent, text);
      assert.match(await f.prompt(agent), scopes[expected].before);
      await f.observe(agent);
      assert.match(await f.prompt(agent), scopes[expected].after);
      const state = f.audit(agent);
      assert.equal(state.revision, index + 1);
      assert.equal(state.refactorPreference, expected);
      assert.equal(state.goal, text.trim());
      assert.equal(state.sourceRef, `dsh:${agent.id}:user:${message.id}`);
      assert.ok(state.evidence.some(fact => fact.kind === 'user-message' && fact.text === text.trim()));
      assert.equal(state.budget.shown, 0);
    }
    assert.deepEqual(f.questions, []);
  });

  test('a preference revision preserves a host-disabled decision gate and its budget', async t => {
    const f = await setup(t, () => ({ selected: [request.evaluate.label] }));
    const agent = f.agent();
    f.message(agent);
    await f.observe(agent);
    f.withHost(agent, (host, taskId) => host.configure({ taskId, opId: 'disable', mode: 'off' }));
    const previous = f.audit(agent);
    f.message(agent, `refactorPreference=exploratory\n${goal}`);
    await f.observe(agent);
    assert.equal((await f.call(agent, name, request)).value.status, 'off');
    const current = f.audit(agent);
    assert.equal(current.refactorPreference, 'exploratory');
    assert.equal(current.mode, 'off');
    assert.deepEqual(current.budget, previous.budget);
    assert.deepEqual(current.grants, []);
    assert.deepEqual(f.questions, []);
  });

  for (const mode of ['off', 'shadow']) {
    test(`the first read after reopening a ${mode} ledger preserves its delivery mode`, async t => {
      const f = await setup(t, () => ({ selected: [request.evaluate.label] }));
      const first = f.agent();
      const message = f.message(first, `refactorPreference=exploratory\n${goal}`);
      await f.observe(first);
      f.withHost(first, (host, taskId) => host.configure({ taskId, opId: 'set-mode', mode }));
      const previous = f.audit(first);
      await f.mount({ refactorPreference: 'conservative' });
      const resumed = { id: first.id, session: { header: { ...first.session.header } } };
      agentEvents(f.ctx, resumed).emit('agent/inbox/claimed', { message, turn: 2 });
      await f.observe(resumed);
      assert.equal(f.audit(resumed).mode, mode);
      assert.equal((await f.call(resumed, name, request)).value.status, mode);
      const state = f.audit(resumed);
      assert.equal(state.refactorPreference, 'exploratory');
      assert.deepEqual(state.budget, previous.budget);
      assert.deepEqual(f.questions, []);
    });
  }

  test('a late claim for an older live message cannot revise or disarm the newer steering', async t => {
    const f = await setup(t, () => ({ selected: [] }));
    const agent = f.agent();
    const events = agentEvents(f.ctx, agent);
    const older = f.message(agent, `refactorPreference=conservative\n${goal}`);
    await f.observe(agent);
    const current = f.message(agent, `refactorPreference=exploratory\n${goal}`);
    const before = f.audit(agent);
    events.emit('agent/inbox/claimed', { message: older, turn: 1 });
    f.ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 1 } });
    assert.deepEqual(f.audit(agent).events, before.events);
    assert.match(await f.prompt(agent), scopes.exploratory.before);
    events.emit('agent/inbox/claimed', { message: current, turn: 2 });
    await f.observe(agent);
    assert.match(await f.prompt(agent), scopes.exploratory.after);
    f.ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn: 2 } });
    assert.equal(await f.prompt(agent), '');
  });

  test('a restored pending input reopens its recorded preference before the first read; the next input uses the current default', async t => {
    const f = await setup(t, () => ({ selected: [] }), { refactorPreference: 'exploratory' });
    const first = f.agent();
    const message = f.message(first);
    await f.observe(first);
    const initial = f.audit(first);
    await f.mount({ refactorPreference: 'conservative' });
    const resumed = { id: first.id, session: { header: { ...first.session.header } } };
    const events = agentEvents(f.ctx, resumed);
    events.emit('agent/inbox/claimed', { message, turn: 2 });
    assert.match(await f.prompt(resumed), scopes.exploratory.before);
    assert.deepEqual(f.audit(resumed).events, initial.events);
    assert.equal((await f.call(resumed, name, request)).error.info.code, 'UNKNOWN_TOOL');
    await f.observe(resumed);
    assert.match(await f.prompt(resumed), scopes.exploratory.after);
    f.message(resumed, '核对原有输入。');
    assert.match(await f.prompt(resumed), scopes.conservative.before);
    assert.equal(f.audit(resumed).refactorPreference, 'conservative');
    assert.equal(f.audit(resumed).revision, initial.revision + 1);
    assert.deepEqual(f.questions, []);
  });

  for (const [option, scope] of [['keep', 'continue'], ['evaluate', 'evaluate']]) {
    test(`ordinary root uses the observed source window and native ${option} option`, async t => {
      const f = await setup(t, () => ({ selected: [request[option].label] }));
      const agent = f.agent();
      f.message(agent);
      await f.observe(agent);
      const result = await f.call(agent, name, request);
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(f.questions.length, 1, JSON.stringify(result));
      const [native] = f.questions;
      const [question] = native.questions;
      assert.equal(native.agent, agent);
      assert.equal(native.questions.length, 1);
      assert.ok(!question.multiSelect);
      assert.equal(result.value.status, 'selected');
      assert.equal(result.value.scope, scope);
      assert.equal(result.value.label, request[option].label);
      for (const detail of [request.question, quote, `${filename}:${line}`, request.next_step]) {
        assert.ok(question.question.includes(detail), `native question should show ${detail}`);
      }
      assert.deepEqual(question.options.map(o => o.label), [request.keep.label, request.evaluate.label]);
      const state = f.audit(agent);
      const [proposal] = state.proposals;
      assert.equal(proposal.id, question.id);
      assert.equal(proposal.selectedScope, scope);
      assert.equal(state.budget.shown, 1);
      const ask = f.calls.find(call => call.name === 'ask_user_question');
      assert.ok(proposal.answerSourceRef.includes(ask.callId));
      assert.deepEqual(ask.result.value.answers, [{ id: question.id, selected: [request[option].label] }]);
      const read = f.calls.find(call => call.name === 'read');
      const fact = state.evidence.find(e => e.sourceRef === `dsh:${agent.id}:result:${read.callId}`);
      assert.ok(fact && proposal.evidenceRefs.includes(fact.id), 'decision cites the actual successful read receipt');
      assert.equal(state.events.filter(row => row.kind === 'user.decision').length, 1);
      for (const kind of ['grant.issued', 'grant.consumed']) {
        assert.equal(state.events.filter(row => row.kind === kind).length, option === 'evaluate' ? 1 : 0);
      }
      assert.deepEqual(state.grants, []);
      assert.deepEqual(f.calls.map(call => call.name), ['read', 'ask_user_question', name]);
    });
  }

  test('the mounted Host resolves relative evidence through its declared workingDirectory service', async t => {
    const f = await setup(t, () => ({ selected: [request.keep.label] }));
    const probe = f.ctx.plugin({ apply() {} });
    try {
      await probe.inertia;
      assert.throws(() => probe.ctx.workingDirectory, /cannot get property "workingDirectory" without inject/);
    } finally { await probe.dispose(); }
    const agent = f.agent();
    const moved = join(f.cwd, '..', 'another-project');
    mkdirSync(moved);
    copyFileSync(source, join(moved, filename));
    f.currentDirectories.set(agent.session, moved);
    f.message(agent);
    const read = await f.observe(agent);
    assert.equal(read.value.path, join(moved, filename));
    const result = await f.call(agent, name, request);
    assert.equal(result.value?.status, 'selected', JSON.stringify(result));
    assert.equal(f.questions.length, 1);
    assert.ok(f.questions[0].questions[0].question.includes(`${read.value.path}:${line}`));
    const [proposal] = f.audit(agent).proposals;
    assert.equal(proposal.selectedScope, 'continue');
  });

  test('unread, failed, out-of-window and previous-goal reads cannot open a native question', async t => {
    const f = await setup(t, () => ({ selected: [] }));
    const agent = f.agent();
    f.message(agent);
    async function refused(args) {
      const result = await f.call(agent, name, args);
      if (result.isError) assert.equal(result.error.info.code, 'UNKNOWN_TOOL', JSON.stringify(result));
      else assert.equal(result.value.status, 'no-evidence', JSON.stringify(result));
      assert.equal(f.questions.length, 0, JSON.stringify(result));
    }
    await refused(request);
    const failed = await f.call(agent, 'read', { file_path: 'missing.mjs' });
    assert.equal(failed.isError, true);
    await refused({ ...request, file_path: 'missing.mjs' });
    await f.observe(agent, line - 1);
    await refused(request);
    await f.observe(agent);
    f.message(agent, '改为只整理现有校验的测试。');
    await refused(request);
    assert.equal(f.calls.filter(call => call.name === name).length, 4);
  });

  test('a seeded root can choose after its own read, and neither a new turn nor a discarded input reuses it', async t => {
    const f = await setup(t, () => ({ selected: [request.keep.label] }));
    const agent = f.agent({ isSeeded: true });
    const events = agentEvents(f.ctx, agent);
    const message = f.message(agent);
    const signal = new AbortController().signal;
    function preStep(turn, messages) {
      return events.waterfall('agent/pre-step', { turn, step: 1, messages, signal, modelSelection: {} },
        async () => ({ kind: 'enter', messages }));
    }
    events.emit('agent/inbox/claimed', { message, turn: 1 });
    assert.equal((await preStep(1, [message])).kind, 'enter');
    await f.observe(agent);
    assert.equal((await f.call(agent, name, request)).value.status, 'selected');
    // The DSH agent loop resolves the next step's tool set before its pre-step waterfall.
    const toolSet = await f.ctx.tools.resolve({ agent, signal, modelSelection: {} });
    try {
      await preStep(2, []);
      const result = await f.ctx.tools.execute({ agent, signal, toolSet, calls: [{ type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(request) }] });
      const stale = result.results[0].result;
      assert.ok(stale.error?.info?.code === 'UNKNOWN_TOOL' || stale.value?.status === 'unavailable', JSON.stringify(stale));
    } finally { toolSet.dispose(); }
    await f.observe(agent);
    assert.equal((await f.call(agent, name, request)).error.info.code, 'UNKNOWN_TOOL');
    const pending = f.message(agent, '重新审查输入校验。');
    events.emit('agent/inbox/discarded', { message: pending });
    await f.observe(agent);
    assert.equal((await f.call(agent, name, request)).error.info.code, 'UNKNOWN_TOOL');
    const child = f.agent({ origin: 'subagent' });
    f.message(child);
    await f.observe(child);
    assert.equal((await f.call(child, name, request)).error.info.code, 'UNKNOWN_TOOL');
    assert.equal(f.questions.length, 1);
  });

  test('turn end hides the route schema before the next step and preserves queued human steering', async t => {
    const f = await setup(t, () => ({ selected: [] }));
    const agent = f.agent();
    const events = agentEvents(f.ctx, agent);
    const end = turn => f.ctx.emit('session/event', agent.session, { type: 'turn/end', data: { turn, reason: 'completed' } });
    async function visible() {
      const set = await f.ctx.tools.resolve({ agent, signal: new AbortController().signal, modelSelection: {} });
      try { return f.ctx.tools.schemas(agent, set).some(schema => schema.name === name); }
      finally { set.dispose(); }
    }
    events.emit('agent/inbox/claimed', { message: f.message(agent), turn: 1 });
    await f.observe(agent);
    assert.equal(await visible(), true);
    end(1);
    assert.equal(await visible(), false);
    events.emit('agent/inbox/claimed', { message: f.message(agent, '核对变更影响。'), turn: 2 });
    const next = f.message(agent, '保留旧格式，重新评估。');
    end(2);
    events.emit('agent/inbox/claimed', { message: next, turn: 3 });
    await f.observe(agent);
    assert.equal(await visible(), true);
    assert.equal(f.audit(agent).goal, next.content[0].text);
  });

  test('normal write and edit keep their native results and respect an existing host denial', async t => {
    const f = await setup(t, () => ({ selected: [] }));
    const agent = f.agent();
    f.message(agent);
    const path = 'settings.js';
    const write = await f.call(agent, 'write', { file_path: path, content: 'export const enabled = true;\n' });
    assert.equal(write.isError, false, JSON.stringify(write));
    assert.equal(write.value.operation, 'create');
    const args = { file_path: path, old_string: 'true', new_string: 'false' };
    const edit = await f.call(agent, 'edit', args);
    assert.equal(edit.isError, false, JSON.stringify(edit));
    assert.equal(edit.value.after, 'export const enabled = false;\n');
    f.ctx.tools.guard(exec => exec.name === 'write' ? 'existing-workspace-policy' : undefined);
    const denied = await f.call(agent, 'write', { file_path: path, content: 'unexpected' });
    assert.equal(denied.isError, true);
    assert.match(denied.error.message, /existing-workspace-policy/);
    assert.equal(readFileSync(join(f.cwd, path), 'utf8'), edit.value.after);
    assert.deepEqual(f.questions, []);
  });

  test('a skipped native choice grants nothing', async t => {
    const f = await setup(t, () => ({ selected: [] }));
    const agent = f.agent();
    f.message(agent);
    await f.observe(agent);
    await f.call(agent, name, request);
    const state = f.audit(agent);
    assert.equal(state.proposals[0].status, 'skipped');
    assert.deepEqual(state.grants, []);
    assert.equal(state.events.some(e => e.kind === 'grant.issued'), false);
  });

  test('an unrecognized native option cannot spend the display budget or authorize a route', async t => {
    const f = await setup(t, () => ({ selected: ['直接实施新格式'] }));
    const agent = f.agent();
    f.message(agent);
    await f.observe(agent);
    const result = await f.call(agent, name, request);
    assert.equal(result.value.status, 'unavailable');
    assert.equal(f.questions.length, 1);
    const state = f.audit(agent);
    assert.equal(state.budget.shown, 0);
    assert.equal(state.events.some(e => e.kind === 'user.decision' || e.kind === 'grant.issued'), false);
  });

  test('caller cancellation while the native question is open discards even a late selection', async t => {
    const caller = new AbortController();
    let aborted;
    const f = await setup(t, input => {
      caller.abort();
      aborted = input.signal.aborted;
      return { selected: [request.evaluate.label] };
    });
    const agent = f.agent();
    f.message(agent);
    await f.observe(agent);
    const result = await f.call(agent, name, request, caller.signal);
    assert.equal(aborted, true);
    assert.ok(result.isError || result.value.status === 'cancelled');
    const state = f.audit(agent);
    assert.equal(state.events.some(e => e.kind === 'user.decision' || e.kind === 'grant.issued'), false);
    assert.deepEqual(state.grants, []);
  });

  for (const [correction, expected] of [
    ['只补充历史输入的契约测试。', 'balanced'],
    ['refactorPreference=exploratory\n先检查接口迁移的影响。', 'exploratory'],
    [' refactorPreference=exploratory\n优先审查输入校验。', 'balanced'],
  ]) {
    test(`custom correction ${JSON.stringify(correction)} records the new goal and ${expected} preference without a grant`, async t => {
      const f = await setup(t, () => ({ selected: [], custom: correction }));
      const agent = f.agent();
      f.message(agent, `refactorPreference=conservative\n${goal}`);
      await f.observe(agent);
      await f.call(agent, name, request);
      const state = f.audit(agent);
      assert.equal(state.goal, correction.trim());
      assert.equal(state.revision, 2);
      assert.equal(state.refactorPreference, expected);
      assert.match(await f.prompt(agent), scopes[expected].before);
      assert.equal(state.events.some(e => e.kind === 'decision.invalidated'), true);
      assert.equal(state.events.some(e => e.kind === 'grant.issued'), false);
    });
  }

  test('same-workspace roots isolate source receipts, native answers and steering', async t => {
    const correction = '暂停提议格式改动，先补旧格式的测试。';
    let onAnswer;
    const f = await setup(t, input => onAnswer(input));
    const first = f.agent(), second = f.agent();
    f.message(first);
    f.message(second);
    await f.observe(first);
    await f.call(second, name, request);
    assert.equal(f.questions.length, 0, 'second root cannot reuse first root read');
    await f.observe(second);
    onAnswer = async input => {
      assert.equal(input.agent, first);
      f.message(second, '继续核对旧的调用约定。');
      assert.equal(input.signal.aborted, false, 'other root cannot cancel this choice');
      f.message(first, correction);
      assert.equal(input.signal.aborted, true, 'same root steering withdraws the question');
      return { selected: [request.evaluate.label] };
    };
    await f.call(first, name, request);
    assert.equal(f.questions.length, 1);
    const previous = f.audit(first);
    assert.equal(previous.goal, correction);
    assert.equal(previous.events.some(e => e.kind === 'user.decision' || e.kind === 'grant.issued'), false);
    onAnswer = () => ({ selected: [request.keep.label] });
    await f.observe(second);
    await f.call(second, name, request);
    assert.equal(f.questions.length, 2);
    assert.equal(f.audit(second).proposals[0].selectedScope, 'continue');
    assert.deepEqual(f.audit(first).events, previous.events);
  });
}
