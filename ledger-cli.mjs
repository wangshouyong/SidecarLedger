const USAGE = '用法：node ledger-cli.mjs <db> <host|agent> <method> [JSON]；省略 JSON 时从标准输入读取。';

function cliError(code, message) {
  return Object.assign(new Error(message), { code });
}

async function readPayload(json) {
  if (json === undefined) {
    process.stdin.setEncoding('utf8');
    json = '';
    for await (const chunk of process.stdin) json += chunk;
  }
  try {
    return JSON.parse(json);
  } catch {
    throw cliError('invalid_json', '请求参数必须是有效的 JSON。');
  }
}

async function loadLedger() {
  // Node 24 emits this warning on import. Keep stderr available for the CLI error record.
  const emitWarning = process.emitWarning;
  process.emitWarning = function (warning, type, ...args) {
    if (type === 'ExperimentalWarning' && typeof warning === 'string' &&
        warning.startsWith('SQLite is an experimental feature')) return;
    return Reflect.apply(emitWarning, this, [warning, type, ...args]);
  };
  try {
    return await import('./sidecar-ledger.mjs');
  } finally {
    process.emitWarning = emitWarning;
  }
}

async function run(args) {
  const [database, role, method, json] = args;
  if (args.length < 3 || args.length > 4 || !database || !method) {
    throw cliError('invalid_arguments', USAGE);
  }
  if (role !== 'host' && role !== 'agent') {
    throw cliError('invalid_role', '角色必须是 host 或 agent。');
  }

  const input = await readPayload(json);
  const { openLedger } = await loadLedger();
  const ledger = openLedger(database);
  try {
    const actor = ledger[role];
    const descriptor = Object.getOwnPropertyDescriptor(actor, method);
    if (!descriptor?.enumerable || typeof descriptor.value !== 'function') {
      throw cliError('invalid_method', '指定的方法不是该角色的公开方法。');
    }
    const result = JSON.stringify(await Reflect.apply(descriptor.value, actor, [input]));
    if (result === undefined) throw cliError('invalid_result', '账本方法没有返回 JSON 结果。');
    return result;
  } finally {
    await ledger.close();
  }
}

try {
  const result = await run(process.argv.slice(2));
  process.stdout.write(`${result}\n`);
} catch (error) {
  process.exitCode = 1;
  const code = typeof error?.code === 'string' ? error.code : 'ledger_error';
  const message = typeof error?.message === 'string' ? error.message : '账本操作失败。';
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
}
