import { agreement, discipline, entry } from './gate-prompts.js';

// Read only normalized tool output. The rendered result contains counts alone.
function gateStatus(value) {
  const { todos, counts } = value ?? {};
  if (!Array.isArray(todos) || !counts) return;
  let pending = 0, inProgress = 0, completed = 0, matches = 0, status;
  for (const item of todos) {
    if (typeof item?.content !== 'string' || !item.content.trim()) return;
    switch (item.status) {
      case 'pending': pending++; break;
      case 'in_progress': inProgress++; break;
      case 'completed': completed++; break;
      default: return;
    }
    if (item.content === entry) {
      matches++;
      status = item.status;
    }
  }
  if (counts.pending !== pending || counts.inProgress !== inProgress || counts.completed !== completed) return;
  return matches === 1 ? status : 'absent';
}

// One live input owns this controller. Never rebuild it from session history.
export function createGate() {
  let armed = false, passed = false, due = false;
  let prepared, request, batch;
  const seen = new Set();

  function assemble(available) {
    prepared = { available, due };
    // Only the agreement requires a currently available planning tool.
    return [available && agreement, due && discipline].filter(Boolean).join('\n');
  }

  function preStep(turn, step, signal) {
    batch = request = undefined;
    if (!prepared || signal?.aborted || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) return;
    request = { ...prepared, turn, step, signal };
  }

  function assistant(data) {
    if (!request || request.turn !== data.turn || request.step !== data.step) return;
    const current = request;
    request = undefined;
    if (current.signal?.aborted || data.interrupted || !Array.isArray(data.message?.content)) return;
    // A non-interrupted response commits the step. Previews, failed attempts
    // and rejected requests cannot consume a pending reminder.
    if (current.due) due = false;
    if (!current.available || passed) return;
    const calls = data.message.content.filter(block => block?.type === 'tool-call');
    const ids = new Set(calls.filter(call => call.name === 'todo_write' && typeof call.id === 'string' && call.id).map(call => call.id));
    // Count declared calls, even if the executor skipped a sibling entirely.
    if (ids.size) batch = { ids, single: calls.length === 1 };
  }

  function receive(exec, result) {
    if (passed || exec.parent || exec.name !== 'todo_write' || !batch?.ids.delete(exec.callId) || seen.has(exec.callId)) return;
    seen.add(exec.callId);
    if (exec.signal.aborted || result.isError !== false) return;
    const status = gateStatus(result.value);
    if (status === 'pending') armed = true;
    else if (status !== 'in_progress') {
      if (status === 'completed' && armed && batch.single) passed = due = true;
      armed = false;
    }
  }

  function resetDirectory() {
    // Discard both partial and unsent transitions without authorizing a second
    // successful transition for an input that already passed the gate.
    armed = due = false;
    prepared = request = batch = undefined;
  }

  return { assemble, preStep, assistant, receive, resetDirectory };
}
