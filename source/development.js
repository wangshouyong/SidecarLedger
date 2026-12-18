import { applyGlobal } from './global.js';

export const inject = ['agents', 'tools', 'systemPrompt', 'workingDirectory'];
export function apply(ctx, config) {
  applyGlobal(ctx, config);
}
