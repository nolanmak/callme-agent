import Anthropic from '@anthropic-ai/sdk';

export type LlmHistory = Anthropic.MessageParam[];

export interface LlmToolUse { id: string; name: string; input: Record<string, unknown> }
export interface LlmTurn {
  /** The assistant content exactly as returned, to append to history unchanged (thinking blocks included). */
  assistantContent: unknown[];
  text: string;
  toolUses: LlmToolUse[];
}

export interface ChatLlm {
  turn(instructions: string, history: LlmHistory, o: { signal: AbortSignal; onText: (t: string) => void }): Promise<LlmTurn>;
}

export const VOICE_TOOLS: Anthropic.Tool[] = [
  {
    name: 'ask_agent',
    description: 'Escalate a question the owner asked that the brief cannot answer. Returns immediately; the answer arrives later as a message from the calling agent.',
    input_schema: { type: 'object', properties: { question: { type: 'string', description: 'The question, phrased for the agent.' } }, required: ['question'], additionalProperties: false },
  },
  {
    name: 'record_answer',
    description: "Record the owner's answer to one of the agent's numbered questions.",
    input_schema: {
      type: 'object',
      properties: { index: { type: 'integer', description: '0-based question index (question 1 is index 0).' }, answer: { type: 'string', description: "The owner's answer in their own words." } },
      required: ['index', 'answer'], additionalProperties: false,
    },
  },
  {
    name: 'end_call',
    description: 'End the call after you have said goodbye.',
    input_schema: { type: 'object', properties: { summary: { type: 'string', description: 'One or two sentences on what the owner decided.' } }, required: ['summary'], additionalProperties: false },
  },
];

export class RefusalError extends Error {}

/** Relay layer model: Anthropic Messages, streamed (D4). Uses the official SDK. */
export class AnthropicLlm implements ChatLlm {
  private readonly client: Anthropic;
  constructor(private readonly o: { apiKey: string; model: string; client?: Anthropic }) {
    this.client = o.client ?? new Anthropic({ apiKey: o.apiKey, maxRetries: 1, timeout: 20_000 });
  }

  async turn(instructions: string, history: LlmHistory, o: { signal: AbortSignal; onText: (t: string) => void }): Promise<LlmTurn> {
    const stream = this.client.messages.stream({
      model: this.o.model,
      max_tokens: 2048,
      system: instructions,
      messages: history,
      tools: VOICE_TOOLS,
      // A phone call needs fast first words; low effort keeps adaptive thinking short.
      output_config: { effort: 'low' },
    }, { signal: o.signal });
    stream.on('text', (t) => o.onText(t));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new RefusalError('model declined to continue');
    const text = msg.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('');
    const toolUses = msg.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
    return { assistantContent: msg.content, text, toolUses };
  }
}
