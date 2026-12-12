import { createHash } from 'node:crypto';

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export function requireCondition(condition, code, message) {
  if (!condition) throw new LedgerError(code, message);
}

export function fields(input, required, optional = [], name = 'input') {
  requireCondition(input && typeof input === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(input)), 'invalid_input', `${name} must be an object`);
  const allowed = new Set([...required, ...optional]);
  requireCondition(required.every(key => Object.hasOwn(input, key)), 'invalid_input', `${name} is missing required fields`);
  requireCondition(Object.keys(input).every(key => allowed.has(key)), 'invalid_input', `${name} has unknown fields`);
  return input;
}

export function identifier(value, name) {
  requireCondition(typeof value === 'string' && /^[A-Za-z0-9_.:/-]{1,128}$/u.test(value),
    'invalid_input', `${name} must be a stable ID of at most 128 characters`);
  return value;
}

export function text(value, name) {
  requireCondition(typeof value === 'string' && value.trim().length > 0 && value.length <= 4096,
    'invalid_input', `${name} must be non-empty text of at most 4096 characters`);
  return value.trim();
}

export function integer(value, name, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  requireCondition(Number.isSafeInteger(value) && value >= minimum && value <= maximum,
    'invalid_input', `${name} must be an integer in [${minimum}, ${maximum}]`);
  return value;
}

export function choice(value, name, choices) {
  requireCondition(choices.includes(value), 'invalid_input', `${name} must be ${choices.join(' or ')}`);
  return value;
}

export function flag(value, name) {
  requireCondition(typeof value === 'boolean', 'invalid_input', `${name} must be true or false`);
  return value;
}

export function references(values, name, { empty = false } = {}) {
  requireCondition(Array.isArray(values) && (empty || values.length > 0), 'invalid_input', `${name} must contain IDs`);
  const refs = Array.from(values, item => identifier(item, name));
  requireCondition(new Set(refs).size === refs.length, 'invalid_input', `${name} must contain unique IDs`);
  return refs;
}

// Canonical fingerprints make retries independent of JSON field order.
function canonical(value, ancestors = new Set()) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  requireCondition(value && typeof value === 'object' && !ancestors.has(value), 'invalid_input', 'input must be JSON data');
  ancestors.add(value);
  const encoded = Array.isArray(value)
    ? `[${Array.from(value, item => canonical(item, ancestors)).join(',')}]`
    : canonicalObject(value, ancestors);
  ancestors.delete(value);
  return encoded;
}

function canonicalObject(value, ancestors) {
  requireCondition([Object.prototype, null].includes(Object.getPrototypeOf(value)), 'invalid_input', 'input must be plain JSON data');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key], ancestors)}`).join(',')}}`;
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function refactorPreferenceFrom(input, fallback = 'balanced') {
  if (!Object.hasOwn(input, 'refactorPreference')) return fallback;
  return choice(input.refactorPreference, 'refactorPreference', ['conservative', 'balanced', 'exploratory']);
}

export const DEFAULT_POLICY = Object.freeze({
  version: 'v0.2-default',
  syncPoints: 3,
  patchLayers: 2,
  consecutiveFailures: 2,
  listenerSources: 2,
  budget: 2,
  ttlMs: 600_000,
  repeatDelayMs: 900_000,
});

export const FACT_KINDS = ['user-message', 'code', 'tool-result', 'validation', 'attempt'];
export const OBSERVATION_KINDS = ['sync-point', 'patch-layer', 'listener-source', 'existing-state-coupling', 'affected-file'];

export function policyFrom(input) {
  fields(input, ['version'], Object.keys(DEFAULT_POLICY).filter(key => key !== 'version'), 'policy');
  const policy = { ...DEFAULT_POLICY, ...input };
  identifier(policy.version, 'policy.version');
  integer(policy.budget, 'policy.budget', 1, 3);
  for (const key of ['syncPoints', 'patchLayers', 'consecutiveFailures', 'listenerSources']) integer(policy[key], key);
  integer(policy.ttlMs, 'policy.ttlMs', 1, 2_147_483_647);
  integer(policy.repeatDelayMs, 'policy.repeatDelayMs', 1, 2_147_483_647);
  return policy;
}

export function routeFrom(value) {
  if (value === null) return null;
  fields(value, ['id', 'label'], [], 'route');
  return { id: identifier(value.id, 'route.id'), label: text(value.label, 'route.label') };
}

export function proposalFrom(input, fallback) {
  fields(input, ['id', 'issueKey', 'basisKey', 'level', 'owner', 'stage', 'materialRework',
    'routeChanges', 'canCheckFirst', 'problem', 'question', 'checkpointId', 'nextStep',
    'rationale', 'evidenceRefs', 'defaultOptionId', 'options'], [], 'proposal');
  const proposal = { ...input };
  for (const key of ['id', 'issueKey', 'basisKey', 'checkpointId', 'defaultOptionId']) identifier(proposal[key], key);
  for (const key of ['problem', 'question', 'nextStep', 'rationale']) proposal[key] = text(proposal[key], key);
  for (const key of ['materialRework', 'routeChanges', 'canCheckFirst']) flag(proposal[key], key);
  choice(proposal.level, 'level', [2, 3]);
  choice(proposal.owner, 'owner', ['user', 'agent']);
  choice(proposal.stage, 'stage', ['shared-work', 'commit']);
  proposal.evidenceRefs = references(proposal.evidenceRefs, 'evidenceRefs');
  requireCondition(Array.isArray(proposal.options) && proposal.options.length >= 2, 'invalid_proposal', 'include at least two options');
  proposal.options = Array.from(proposal.options, option => optionFrom(option, fallback));
  requireCondition(new Set(proposal.options.map(option => option.id)).size === proposal.options.length,
    'invalid_proposal', 'option IDs must be unique');
  requireCondition(proposal.options.some(option => option.route === 'keep' && option.id === proposal.defaultOptionId) &&
    proposal.options.some(option => option.route === 'change'), 'invalid_proposal', 'default to a keep option and include a different route');
  return proposal;
}

function optionFrom(input, fallback) {
  fields(input, ['id', 'label', 'route', 'scope', 'actionKey', 'cost', 'impact', 'currentMetric',
    'expectedMetric', 'rollback', 'verify', 'feasibility'], ['verificationRefs'], 'option');
  const option = { ...input };
  identifier(option.id, 'option.id');
  requireCondition(!['skip', 'timeout', 'delegate'].includes(option.id.toLowerCase()), 'invalid_proposal', 'reserved option ID');
  for (const key of ['label', 'cost', 'impact', 'currentMetric', 'expectedMetric', 'rollback', 'verify']) {
    option[key] = text(option[key], `option.${key}`);
  }
  choice(option.route, 'option.route', ['keep', 'change']);
  choice(option.feasibility, 'option.feasibility', ['unknown', 'supported']);
  if (Object.hasOwn(option, 'verificationRefs')) {
    option.verificationRefs = references(option.verificationRefs, 'verificationRefs');
  }
  if (option.route === 'keep') {
    requireCondition(option.scope === 'continue' && option.actionKey === (fallback?.id ?? null),
      'invalid_proposal', 'keep must match the authorized route');
  } else {
    choice(option.scope, 'option.scope', ['evaluate', 'implement']);
    identifier(option.actionKey, 'option.actionKey');
    requireCondition(option.actionKey !== fallback?.id, 'invalid_proposal', 'change must select a different route');
    if (option.scope === 'implement') requireCondition(option.feasibility === 'supported' && option.verificationRefs?.length,
      'unsupported_implementation', 'implementation needs verified feasibility');
  }
  return option;
}
