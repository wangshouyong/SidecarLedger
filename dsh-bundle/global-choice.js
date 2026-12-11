import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(value).digest('hex');
export const toolName = 'sidecar_route_choice';
const string = description => ({ type: 'string', description });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const option = object({ label: string('Concise, concrete route.'), impact: string('Effect and cost of this route.'),
  rollback: string('How to reverse or stop it.'), verify: string('How to check its outcome.') });
export const parameters = object({
  file_path: string('Absolute source path returned by read, or the same workspace-relative path.'),
  quote: string('Exact meaningful excerpt from one source line in that read.'),
  issue: string('Explain the unresolved user-owned tradeoff and likely rework, grounded in the cited code.'),
  question: string('A self-contained question in the user’s language.'),
  next_step: string('Specific imminent operation that depends on this choice.'),
  keep: { ...option, description: 'Continue only work the user already authorized.' },
  evaluate: { ...option, description: 'Read-only investigation of the alternative. No implementation or artifact writes.' },
});

export function validateChoice(args) {
  function check(value, schema) {
    if (schema.type === 'string') return typeof value === 'string' && value.trim().length > 0 && value.length <= 1024;
    return value && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).length === schema.required.length && schema.required.every(k => Object.hasOwn(value, k) && check(value[k], schema.properties[k]));
  }
  if (!check(args, parameters) || args.keep.label.trim() === args.evaluate.label.trim() ||
      args.quote.trim().length < 3 || /[\r\n]/u.test(args.quote)) throw new Error('Provide two distinct routes, an exact source-line excerpt, and a concrete next step.');
}

export function proposalFor(args, read, line, callId) {
  const issueKey = `issue:${hash(args.issue.trim())}`;
  function route(id, route, scope) {
    const item = args[id];
    return { id, label: item.label.trim(), route, scope, actionKey: id === 'keep' ? null : `evaluate:${hash(item.label)}`,
      feasibility: 'unknown', cost: item.impact, impact: item.impact, currentMetric: args.quote, expectedMetric: item.verify,
      verify: item.verify, rollback: item.rollback };
  }
  return { id: `decision:${hash(callId)}`, issueKey, basisKey: `basis:${hash(JSON.stringify([read.path, args.quote]))}`,
    level: 2, owner: 'user', stage: 'commit', materialRework: true, routeChanges: true, canCheckFirst: false,
    problem: args.issue, question: args.question, checkpointId: `step:${hash(args.next_step)}`, nextStep: args.next_step,
    rationale: `${read.path}:${line} · ${args.quote}`, evidenceRefs: [read.id], defaultOptionId: 'keep',
    options: [route('keep', 'keep', 'continue'), route('evaluate', 'change', 'evaluate')] };
}

export function nativeArgs(packet, timed) {
  return { questions: [{ id: packet.id, header: '路线选择', multi_select: false,
    question: `${packet.question}\n${packet.problem}\n源码依据：${packet.rationale}\n即将进行：${packet.nextStep}`,
    options: packet.options.map(o => ({ label: o.label,
      description: `${o.scope === 'continue' ? '限原任务已授权范围' : '仅只读评估，实施需另行授权'}。${o.impact}；${o.rollback}；${o.verify}` })) }], ...(timed ? { timeout: -1 } : {}) };
}
