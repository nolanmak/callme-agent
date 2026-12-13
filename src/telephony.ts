/** D20: the daemon's view of Twilio. TwilioClient implements it; tests use a fake. */
export interface CreateCallParams {
  callId: string;
  to: string;
  from: string;
  answerUrl: string;
  statusUrl: string;
  timeLimitS: number;
  machineDetection: 'Enable';
}

export interface RemoteCall { status: string; duration: number | null }

export interface Telephony {
  /** Throws an error with `uncertain: true` when Twilio may or may not have created the call. */
  createCall(p: CreateCallParams): Promise<{ sid: string }>;
  hangup(sid: string): Promise<void>;
  /** Replace the live call's TwiML (D4 realtime: apologise and hang up). */
  updateTwiml(sid: string, twiml: string): Promise<void>;
  fetchCall(sid: string): Promise<RemoteCall>;
  listCalls(q: { to: string; from: string; startedAfter: number }): Promise<Array<{ sid: string; startTime: number }>>;
}

export function isUncertain(e: unknown): boolean {
  return Boolean(e && typeof e === 'object' && (e as { uncertain?: boolean }).uncertain);
}
