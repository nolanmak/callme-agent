import type { Service } from '../service.js';
import type { CallRow, Store } from '../store.js';

export interface ToolCall { id: string; name: string; input: Record<string, unknown> }
export interface ToolOutcome { id: string; content: string; isError?: boolean; endCall?: boolean }

/** D4: the three voice-layer tools, identical for every layer. */
export function runVoiceTool(t: ToolCall, d: { call: CallRow; svc: Service; store: Store }): ToolOutcome {
  const callId = d.call.id;
  switch (t.name) {
    case 'ask_agent': {
      const q = typeof t.input.question === 'string' ? t.input.question.trim() : '';
      if (!q) return { id: t.id, content: 'question is required', isError: true };
      const qid = d.svc.escalate(callId, q);
      return { id: t.id, content: `Escalated to the agent as ${qid}. Tell the owner you are checking; the answer will arrive as a message from the calling agent.` };
    }
    case 'record_answer': {
      const idx = t.input.index;
      const answer = typeof t.input.answer === 'string' ? t.input.answer.trim() : '';
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= d.call.questions.length) {
        return { id: t.id, content: `No question has index ${String(idx)}; indexes run 0 to ${d.call.questions.length - 1}.`, isError: true };
      }
      if (!answer) return { id: t.id, content: 'answer is required', isError: true };
      d.svc.appendEvent(callId, 'answer', { index: idx, text: answer });
      return { id: t.id, content: 'Recorded.' };
    }
    case 'end_call': {
      const summary = typeof t.input.summary === 'string' ? t.input.summary.trim() : '';
      if (summary) d.store.setSummary(callId, summary);
      return { id: t.id, content: 'Ending the call.', endCall: true };
    }
    default:
      return { id: t.id, content: `Unknown tool ${t.name}`, isError: true };
  }
}
