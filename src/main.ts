import { appendFileSync } from 'node:fs';
import { loadConfig, secretsOf, type Config } from './config.js';
import { startDaemon, type ListenSpec, type RunningDaemon } from './daemon.js';
import { ApiError } from './errors.js';
import { startHttp, type HttpDeps, type HttpServer } from './http.js';
import { CallLifecycle } from './lifecycle.js';
import { usageSummary } from './limits.js';
import type { Paths } from './paths.js';
import { createLogger, type Logger } from './redact.js';
import { Service } from './service.js';
import { Store, type CallRow } from './store.js';
import type { Telephony } from './telephony.js';
import { TwilioClient } from './twilio.js';
import { makeVoice } from './voice/index.js';

export interface VoiceHooks {
  connectVoice: (call: CallRow, ctx: { config: Config; svc: Service; log: Logger }) => string;
  onUpgrade?: HttpDeps['onUpgrade'];
}

export interface BuildOptions {
  paths: Paths;
  listen: ListenSpec;
  telephony?: (cfg: Config) => Telephony;
  voice?: (deps: { svc: Service; store: Store; log: Logger; config: () => Config; telephony: Telephony }) => VoiceHooks;
  httpPort?: number;
  idleMs?: number;
  tickMs?: number;
  logSink?: (line: string) => void;
  now?: () => number;
}

export interface BuiltDaemon { daemon: RunningDaemon; svc: Service; store: Store; stop(): Promise<void>; httpPort(): number }

export async function buildDaemon(o: BuildOptions): Promise<BuiltDaemon> {
  const now = o.now ?? Date.now;
  const sink = o.logSink ?? ((l: string) => { try { process.stderr.write(l + '\n'); } catch { appendFileSync(o.paths.logFile, l + '\n'); } });
  const store = Store.open(o.paths.db);
  store.purge(now());

  let cached: { cfg: Config; at: number } | null = null;
  const config = (): Config => {
    if (cached && now() - cached.at < 2_000) return cached.cfg;
    const cfg = loadConfig(o.paths.config);
    cached = { cfg, at: now() };
    return cfg;
  };
  let secrets: string[] = [];
  try { secrets = secretsOf(config()); } catch { /* not configured yet */ }
  const log = createLogger(sink, secrets);

  let telephony: Telephony | null = null;
  const tel = (): Telephony => {
    if (!telephony) {
      const cfg = config();
      telephony = o.telephony ? o.telephony(cfg) : new TwilioClient({ accountSid: cfg.twilio.accountSid, authToken: cfg.twilio.authToken });
    }
    return telephony;
  };
  const lazyTel: Telephony = {
    createCall: (p) => tel().createCall(p), hangup: (s) => tel().hangup(s), updateTwiml: (s, t) => tel().updateTwiml(s, t),
    fetchCall: (s) => tel().fetchCall(s), listCalls: (q) => tel().listCalls(q),
  };

  const svc = new Service({ store, config, telephony: lazyTel, now, log });
  const voice = o.voice ? o.voice({ svc, store, log, config, telephony: lazyTel }) : makeVoice({ svc, store, log, config, telephony: lazyTel });
  const lifecycle = new CallLifecycle({
    store, svc, telephony: lazyTel, now, log, config,
    connectVoice: (call) => voice.connectVoice(call, { config: config(), svc, log }),
  });

  let http: HttpServer | null = null;
  const ensureHttp = async () => {
    if (http) return;
    const cfg = config();
    http = await startHttp({ port: o.httpPort ?? cfg.listenPort, host: '127.0.0.1', config, store, lifecycle, log, ...(voice.onUpgrade ? { onUpgrade: voice.onUpgrade } : {}) });
  };

  const handle = async (op: string, params: unknown): Promise<unknown> => {
    switch (op) {
      case 'call': await ensureHttp(); return svc.call(params);
      case 'await': return svc.await(params);
      case 'end': return svc.end(params);
      case 'result': return svc.result(params);
      case 'reply': return svc.reply(params);
      case 'operator.disable': {
        store.setDisabled(true);
        const active = store.activeCall();
        if (active) await svc.end({ call_id: active.id });
        return { enabled: false, ended_call: active?.id ?? null };
      }
      case 'operator.enable': store.setDisabled(false); return { enabled: true };
      case 'operator.status': {
        let cfg: Config | null = null; let configError: string | null = null;
        try { cfg = config(); } catch (e) { configError = (e as Error).message; }
        const active = store.activeCall();
        return {
          daemon: 'running', configured: cfg !== null, ...(configError ? { config_error: configError } : {}),
          enabled: !store.isDisabled(), voice: cfg?.voice ?? null, public_url: cfg?.publicUrl ?? null,
          http_listening: http !== null,
          active_call: active ? { call_id: active.id, state: active.state } : null,
          limits: cfg ? usageSummary(store, cfg, now()) : null,
        };
      }
      default: throw new ApiError('invalid_request', `unknown op ${op}`);
    }
  };

  const daemon = startDaemon({
    listen: o.listen, idleMs: o.idleMs ?? 10 * 60_000,
    reconcile: async () => {
      try { config(); } catch { return; }
      await lifecycle.reconcile();
      await ensureHttp().catch((e) => log.error('http listener failed to start', { error: e }));
    },
    handle, hasActiveCall: () => store.activeCall() !== null,
    onHandlerError: (e) => log.error('request handler failed', { error: e }),
  });
  const ticker = setInterval(() => { void lifecycle.tick(); }, o.tickMs ?? 5_000);
  ticker.unref();
  svc.events.on('ended', () => daemon.touch());

  let stopped = false;
  const stop = async () => {
    if (stopped) return; stopped = true;
    clearInterval(ticker);
    await daemon.stop();
    if (http) await (http as HttpServer).close();
    store.close();
  };
  void daemon.exited.then(stop);
  await daemon.ready;
  const httpPort = () => { const a = (http as HttpServer | null)?.server.address(); return a && typeof a === 'object' ? a.port : 0; };
  return { daemon, svc, store, stop, httpPort };
}
