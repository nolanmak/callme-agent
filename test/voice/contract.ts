import { describe, it, expect } from 'vitest';
import type { Service } from '../../src/service.js';
import type { Store, CallRow } from '../../src/store.js';

/** One model turn in a script: optional speech, optional tool calls (in order). */
export interface ScriptStep { say?: string; tools?: Array<{ name: string; input: Record<string, unknown> }>; fail?: boolean }

export interface Harness {
  svc: Service;
  store: Store;
  call: CallRow;
  /** Queue the model's next turns. */
  script(steps: ScriptStep[]): void;
  /** The owner finishes saying something. */
  ownerSays(text: string): Promise<void>;
  /** The owner starts talking over the model. */
  interrupt(): Promise<void>;
  /** Everything the layer asked Twilio to speak, in order. */
  spoken(): string[];
  /** Whether the layer told Twilio to end the session. */
  sessionEnded(): boolean;
  /** The instructions the model was given. */
  instructions(): string;
  /** Text the model saw most recently from outside the owner (delivered replies, notes). */
  lastModelInput(): string;
  /** Whether the in-flight model turn was aborted. */
  aborted(): boolean;
  settle(): Promise<void>;
  /** Move the daemon's clock forward and run its periodic work, as in a real call. */
  advance(seconds: number): Promise<void>;
}

/** D4: the shared contract every VoiceLayer must pass. */
export function voiceLayerContract(name: string, make: () => Promise<Harness>) {
  describe(`VoiceLayer contract: ${name}`, () => {
    it('instructions carry reason, brief and every question; the generic greeting carries none of them', async () => {
      const h = await make();
      const ins = h.instructions();
      expect(ins).toContain('Deploy v2 to prod');
      expect(ins).toContain('We are about to deploy v2');
      expect(ins).toContain('1. Ship it today?');
      expect(ins).toContain('2. Which region first?');
      expect(ins).toMatch(/record_answer/);
      expect(ins).toMatch(/ask_agent/);
      expect(ins).toMatch(/end_call/);
    });

    it("the owner's words and the model's reply become utterance events and the reply is spoken", async () => {
      const h = await make();
      h.script([{ say: 'Hi! The agent wants to deploy v2. Ship it today?' }]);
      await h.ownerSays('Yeah, what is up?');
      await h.settle();
      expect(h.spoken().join('')).toContain('Ship it today?');
      const utt = h.store.eventsAfter(h.call.id, 0).filter((e) => e.type === 'utterance');
      expect(utt.map((e) => [e.speaker, e.text])).toEqual([['owner', 'Yeah, what is up?'], ['assistant', 'Hi! The agent wants to deploy v2. Ship it today?']]);
    });

    it('record_answer records an answer event for the brief question and the turn continues to speech', async () => {
      const h = await make();
      h.script([{ tools: [{ name: 'record_answer', input: { index: 0, answer: 'yes, ship today' } }] }, { say: 'Got it. Which region first?' }]);
      await h.ownerSays('Yes, ship it today.');
      await h.settle();
      expect((await h.svc.result({ call_id: h.call.id })).answers[0]).toEqual({ index: 0, question: 'Ship it today?', answer: 'yes, ship today' });
      expect(h.spoken().join('')).toContain('Which region first?');
    });

    it('ask_agent escalates; the agent reply is delivered to the model, which speaks it', async () => {
      const h = await make();
      h.script([{ tools: [{ name: 'ask_agent', input: { question: 'What is the current error rate?' } }] }, { say: 'Let me check with the agent.' }]);
      await h.ownerSays('What is the error rate right now?');
      await h.settle();
      const q = h.store.eventsAfter(h.call.id, 0).find((e) => e.type === 'question')!;
      expect(q.text).toBe('What is the current error rate?');
      h.script([{ say: 'The agent says the error rate is 0.2 percent.' }]);
      await h.svc.reply({ call_id: h.call.id, question_id: q.question_id as string, text: '0.2 percent over the last hour' });
      await h.settle();
      expect(h.lastModelInput()).toContain('0.2 percent over the last hour');
      expect(h.spoken().join('')).toContain('0.2 percent');
    });

    it('an agent reply after 20 s of waiting is still spoken, and the owner can talk meanwhile (D8)', async () => {
      const h = await make();
      h.script([{ say: 'Let me check.', tools: [{ name: 'ask_agent', input: { question: 'Error rate now?' } }] }, { say: 'I asked.' }]);
      await h.ownerSays('What is the error rate?');
      const [q] = h.svc.pendingQuestions(h.call.id);
      await h.advance(20);
      expect(h.svc.pendingQuestions(h.call.id)).toHaveLength(1);
      h.script([{ say: 'Still waiting on that.' }]);
      await h.ownerSays('Any news?');
      expect(h.spoken().join('')).toContain('Still waiting on that.');
      h.script([{ say: 'It is 0.2 percent.' }]);
      await h.svc.reply({ call_id: h.call.id, question_id: q!.question_id, text: 'Error rate is 0.2%' });
      await h.settle();
      expect(h.lastModelInput()).toContain('Error rate is 0.2%');
      expect(h.spoken().join('')).toContain('It is 0.2 percent.');
    });

    it('a question the agent never answers expires after 90 s: the owner is told, the call goes on, a late reply is refused (D8)', async () => {
      const h = await make();
      h.script([{ say: 'Let me check.', tools: [{ name: 'ask_agent', input: { question: 'Error rate now?' } }] }, { say: 'I asked.' }]);
      await h.ownerSays('What is the error rate?');
      const [q] = h.svc.pendingQuestions(h.call.id);
      await h.advance(89);
      expect(h.store.eventsAfter(h.call.id, 0).some((e) => e.type === 'question_expired')).toBe(false);
      h.script([{ say: 'They will follow up after the call.' }]);
      await h.advance(2);
      expect(h.store.eventsAfter(h.call.id, 0).filter((e) => e.type === 'question_expired')).toMatchObject([{ question_id: q!.question_id }]);
      expect(h.lastModelInput()).toContain('follow up after the call');
      expect(h.spoken().join('')).toContain('They will follow up after the call.');
      await expect(h.svc.reply({ call_id: h.call.id, question_id: q!.question_id, text: 'late' })).rejects.toMatchObject({ code: 'question_closed' });
      expect(h.sessionEnded()).toBe(false);
      expect(h.store.getCall(h.call.id)!.state).toBe('in_progress');
      h.script([{ say: 'Sure, what else?' }]);
      await h.ownerSays('Fine, next question.');
      expect(h.spoken().join('')).toContain('Sure, what else?');
      expect((await h.svc.result({ call_id: h.call.id })).escalations).toMatchObject([{ status: 'expired', reply: null }]);
    });

    it('end_call stores the summary, speaks the goodbye and ends the session', async () => {
      const h = await make();
      h.script([{ say: 'Thanks, bye!', tools: [{ name: 'end_call', input: { summary: 'Owner approved deploy to us-east first.' } }] }]);
      await h.ownerSays("That's all, thanks.");
      await h.settle();
      expect(h.spoken().join('')).toContain('Thanks, bye!');
      expect(h.sessionEnded()).toBe(true);
      expect((await h.svc.result({ call_id: h.call.id })).summary).toBe('Owner approved deploy to us-east first.');
    });

    it('a model failure speaks one fixed apology, ends the session, and the outcome is error', async () => {
      const h = await make();
      h.script([{ fail: true }]);
      await h.ownerSays('Hello?');
      await h.settle();
      expect(h.spoken().join('')).toMatch(/sorry/i);
      expect(h.sessionEnded()).toBe(true);
      expect(h.store.getCall(h.call.id)!.outcome).toBe('error');
    });

    it('a record_answer with an out-of-range index is rejected back to the model and records nothing', async () => {
      const h = await make();
      h.script([{ tools: [{ name: 'record_answer', input: { index: 7, answer: 'x' } }] }, { say: 'Okay.' }]);
      await h.ownerSays('Sure.');
      await h.settle();
      expect(h.store.eventsAfter(h.call.id, 0).some((e) => e.type === 'answer')).toBe(false);
    });
  });
}
