import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { Config } from '../config.js';
import type { VoiceHooks } from '../main.js';
import type { Logger } from '../redact.js';
import type { Service } from '../service.js';
import type { CallRow, Store } from '../store.js';
import { verifyTwilioSignature } from '../twilio.js';
import { AnthropicLlm, type ChatLlm } from './llm.js';
import { RelaySession, relayTwiml } from './relay.js';
import { RealtimeSession } from './realtime.js';
import type { Telephony } from '../telephony.js';

export interface VoiceDeps {
  svc: Service;
  store: Store;
  log: Logger;
  config: () => Config;
  llm?: (cfg: Config) => ChatLlm;
  telephony?: Telephony;
  realtime?: (args: { call: CallRow; cfg: Config; ws: import('ws').WebSocket }) => void;
}

/** T11: verify X-Twilio-Signature on a WS upgrade when present, against both URL forms we might be signed with. */
function wsSignatureOk(cfg: Config, req: IncomingMessage, log: Logger, callId: string): boolean {
  const h = req.headers['x-twilio-signature'];
  const sig = Array.isArray(h) ? h[0] : h;
  if (!sig) { log.info('websocket upgrade had no signature header (T11)', { call_id: callId }); return true; }
  const path = new URL(req.url ?? '/', 'http://local').pathname;
  const forms = [cfg.publicUrl.replace(/^https:/, 'wss:') + path, cfg.publicUrl + path];
  const ok = forms.some((u) => verifyTwilioSignature(cfg.twilio.authToken, u, {}, sig));
  log.info(ok ? 'websocket upgrade signature verified (T11)' : 'websocket upgrade signature did not verify (T11)', { call_id: callId });
  return ok;
}

/** D4: picks the voice layer from config and handles its websocket upgrades. */
export function makeVoice(d: VoiceDeps): VoiceHooks {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  return {
    connectVoice: (call, ctx) => {
      return ctx.config.voice === 'realtime' ? streamTwiml(call, ctx.config.publicUrl) : relayTwiml(call, ctx.config.publicUrl);
    },
    onUpgrade: (kind: 'relay' | 'stream', call: CallRow, req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const cfg = d.config();
      if (!wsSignatureOk(cfg, req, d.log, call.id)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      wss.handleUpgrade(req, socket, head, (ws) => {
        if (kind === 'relay') {
          const llm = d.llm ? d.llm(cfg) : new AnthropicLlm({ apiKey: cfg.anthropic.apiKey, model: cfg.anthropic.model });
          new RelaySession({ ws, call, svc: d.svc, store: d.store, llm, log: d.log });
        } else if (d.realtime) {
          d.realtime({ call, cfg, ws });
        } else {
          new RealtimeSession({
            twilio: ws, call, svc: d.svc, store: d.store, log: d.log, cfg,
            sayAndHangup: async (text) => {
              const sid = d.store.getCall(call.id)?.sid;
              if (sid && d.telephony) await d.telephony.updateTwiml(sid, `<Response><Say>${text.replace(/[<&>]/g, '')}</Say><Hangup/></Response>`);
              else ws.close();
            },
          });
        }
      });
    },
  };
}

export function streamTwiml(call: CallRow, publicUrl: string): string {
  const wss = publicUrl.replace(/^https:/, 'wss:') + `/twilio/stream/${call.id}/${call.token}`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${wss.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" /></Connect></Response>`;
}
