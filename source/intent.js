// The original request stays in the conversation at user priority. Keep only
// delivery state here, scoped to one input by the caller.
const guidance = '开发意图以用户原话和最新澄清为准。从用户能观察和验证的结果提炼核心目标，保留明确约束，区分实现建议和自身推断，两者都不自动成为要求。' +
  '独立判断哪些限制来自现有实现。若要增加状态、同步或补偿，考虑调整职责或数据来源能否消除这份复杂性。' +
  '结合已有能力、调用方和反例比较复用、替换与保留的代价。替换时核实旧路径去留，检验原有行为和目标是否兼顾。';

/** Create one guide per user input. Only the first main-agent assembly consumes it. */
export function createIntentGuide() {
  let pending = true;
  return {
    prompt() {
      if (!pending) return '';
      pending = false;
      return guidance;
    },
  };
}
