import http from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { config, validateConfig } from './config.mjs';
import { accounts, newSession } from './fixtures.mjs';
import { memoryStore, pgStore } from './storage.mjs';
import { redact, runTurn } from './agent.mjs';
import { openTranscription, streamSpeech } from './voice.mjs';
import { seedPolicies } from './seed.mjs';

const dist = fileURLToPath(new URL('../dist', import.meta.url));
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.png': 'image/png', '.svg': 'image/svg+xml' };
const faults = new Set(['timeout', 'rate_limit', 'tool']);
const age = 86_400;
const supportedRate = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000]);

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export function createApp({ settings = config, store = settings.live ? pgStore(settings.databaseUrl) : memoryStore(),
  transcribe = openTranscription, speak = streamSpeech } = {}) {
  const streamingVoice = settings.voiceProvider === 'deepgram' && Boolean(settings.deepgramKey);
  const clients = new Map();
  const loads = new Map();
  const budgets = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32_768, perMessageDeflate: false });
  function signature(value) { return createHmac('sha256', settings.secret).update(value).digest('base64url'); }
  function identity(request) {
    const cookie = request.headers.cookie?.match(/(?:^|;\s*)harbordesk=([\w.-]+)/)?.[1];
    const match = cookie?.match(/^([a-f\d-]{36})\.(\d{10})\.([\w-]{43})$/);
    if (!match) return null;
    const [, id, expires, hash] = match;
    if (Number(expires) <= Date.now() / 1000) return null;
    if (!timingSafeEqual(Buffer.from(hash), Buffer.from(signature(`${id}.${expires}`)))) return null;
    return id;
  }
  function setCookie(request, response, id) {
    const expires = Math.floor(Date.now() / 1000) + age;
    const secure = settings.live || request.socket.encrypted || request.headers['x-forwarded-proto'] === 'https';
    response.setHeader('Set-Cookie', `harbordesk=${id}.${expires}.${signature(`${id}.${expires}`)}; Path=/; SameSite=Lax; HttpOnly; Max-Age=${age}${secure ? '; Secure' : ''}`);
  }
  function consume(key, limit) {
    const now = Date.now();
    const window = budgets.get(key);
    if (!window || window.until < now) {
      budgets.set(key, { count: 1, until: now + 600_000 });
      return true;
    }
    return ++window.count <= limit;
  }
  function sessionFor(id) {
    const connected = clients.get(id);
    if (connected) return Promise.resolve(connected.session);
    if (!loads.has(id)) {
      loads.set(id, store.load(id).then((state) => state || newSession()).finally(() => loads.delete(id)));
    }
    return loads.get(id);
  }
  const snapshot = (state) => ({ ...state, accounts: Object.values(accounts).map(({ id, label }) => ({ id, label })),
    voice: streamingVoice ? 'streaming' : 'browser', faults: settings.faults, mode: settings.mode });

  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    try {
      const url = new URL(request.url, 'http://local');
      if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { error: 'Method not allowed' });
      if (url.pathname === '/healthz') return json(response, (await store.ready()) ? 200 : 503, { mode: settings.mode });
      if (url.pathname === '/api/bootstrap') {
        let id = identity(request);
        if (!id) {
          if (!consume(`ip:${request.socket.remoteAddress}`, 240)) return json(response, 429, { error: 'Please try again in a moment.' });
          id = randomUUID();
        }
        const state = await sessionFor(id);
        setCookie(request, response, id);
        return json(response, 200, snapshot(state));
      }
      const pathname = decodeURIComponent(url.pathname);
      const file = pathname === '/' ? resolve(dist, 'index.html') : resolve(dist, `.${pathname}`);
      if (!file.startsWith(`${dist}${sep}`) || !mime[extname(file)]) return json(response, 404, { error: 'Not found' });
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return json(response, 404, { error: 'Not found. Run npm run build to serve the app.' });
      response.writeHead(200, { 'Content-Type': mime[extname(file)], 'Content-Length': info.size,
        'Cache-Control': pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
      if (request.method === 'HEAD') return response.end();
      createReadStream(file).on('error', () => response.destroy()).pipe(response);
    } catch (error) {
      console.error('HTTP request failed', error.code || error.name);
      json(response, 503, { error: 'The support service is temporarily unavailable.' });
    }
  });

  server.on('upgrade', (request, socket, head) => {
    let validOrigin = false;
    try { validOrigin = new URL(request.headers.origin).host === request.headers.host; } catch { /* Browser Origin required. */ }
    const id = identity(request);
    if (request.url !== '/ws' || !id || !validOrigin || sockets.clients.size >= 32) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, id));
  });

  sockets.on('connection', (socket, id) => {
    let client;
    let voice;
    let alive = true;
    let accepting = true;
    let audioBudget = 0;
    let bytesPerSecond = 0;
    let budgetAt = performance.now();
    const send = (event) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 524_288) return socket.close(1013, 'Slow connection');
      socket.send(JSON.stringify(event));
    };
    const stopVoice = () => { voice?.close(); voice = null; };
    const stop = (reason) => { client?.active?.abort.abort(reason); };
    const failure = () => send({ type: 'error', message: 'The connection was interrupted. Please try again.' });
    socket.on('error', () => socket.close());
    socket.on('pong', () => { alive = true; });
    const heartbeat = setInterval(() => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, 20_000).unref();
    const ready = sessionFor(id).then(async (session) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const prior = clients.get(id);
      client = { session, active: null, replaced: false, close: () => socket.close(4001, 'Opened in another tab'), ready: null };
      clients.set(id, client);
      if (prior) {
        prior.replaced = true;
        prior.active?.abort.abort('opened in another tab');
        prior.close();
        client.ready = Promise.all([prior.ready, prior.active?.done]);
        await client.ready;
      }
      if (client.replaced || socket.readyState !== WebSocket.OPEN) return;
      send({ type: 'session', state: snapshot(session) });
    }).catch(() => { failure(); socket.close(1011); });

    async function submit(raw, channel, fault) {
      if (!client || client.replaced || socket.readyState !== WebSocket.OPEN || typeof raw !== 'string') return;
      const text = redact(raw.trim().slice(0, 1200));
      if (!text) return;
      if (!consume(`turn:${id}`, 25) || !consume('turn:global', 240)) {
        send({ type: 'error', message: 'This demo has reached its short-term usage limit. Please try again later.' });
        return;
      }
      stop('superseded');
      await client.active?.done;
      if (client.replaced || socket.readyState !== WebSocket.OPEN) return;
      const { session } = client;
      const abort = new AbortController();
      const turnId = randomUUID();
      const emit = (event) => send({ ...event, turnId });
      const started = performance.now();
      const user = { id: `${turnId}:user`, turnId, role: 'user', channel, text };
      session.messages = [...session.messages.slice(-38), user];
      emit({ type: 'turn.start', message: user });
      const active = { abort, done: null };
      client.active = active;
      active.done = (async () => {
        try {
          const result = await runTurn({ id: turnId, sessionId: id, session, text, channel, fault, settings, store,
            signal: abort.signal, emit, started });
          const { trace } = result;
          const assistant = { id: `${turnId}:assistant`, turnId, role: 'assistant', channel, text: result.output,
            citations: result.citations, status: trace.status };
          if (result.output) session.messages.push(assistant);
          session.traces = [...session.traces.slice(-19), trace];
          // Persist the action and transcript before acknowledging the answer or starting synthesis.
          await store.save(id, session);
          emit({ type: 'turn.answer', message: result.output ? assistant : null, pending: session.pending,
            tickets: session.tickets, trace });
          if (channel === 'voice' && streamingVoice && result.output && !abort.signal.aborted) {
            try {
              await speak(result.output, abort.signal, (pcm) => {
                if (abort.signal.aborted) return;
                trace.firstAudioMs ??= Math.round(performance.now() - started);
                emit({ type: 'voice.audio', pcm });
              });
            } catch {
              if (!abort.signal.aborted) emit({ type: 'voice.warning', message: 'Spoken playback is unavailable. The answer is still visible in the transcript.' });
            }
            if (abort.signal.aborted && trace.status === 'complete') trace.status = 'interrupted';
            trace.totalMs = Math.round(performance.now() - started);
            assistant.status = trace.status;
            await store.save(id, session);
          }
          emit({ type: 'turn.end', trace });
        } catch (error) {
          console.error('Turn failed', error.code || error.name);
          emit({ type: 'turn.error', message: 'The turn could not be saved. Refresh to check the conversation before retrying.' });
        } finally {
          if (client.active === active) client.active = null;
        }
      })();
    }
    // Serialize user commands without blocking audio frame forwarding or cancellation.
    let commands = ready;
    function enqueue(action) { commands = commands.then(action).catch(failure); }
    function beginVoice(sampleRate) {
      stopVoice();
      if (!streamingVoice || !supportedRate.has(sampleRate)) {
        return send({ type: 'voice.error', message: 'Streaming voice is unavailable at this sample rate.' });
      }
      if (!consume(`voice:${id}`, 6) || !consume('voice:global', 32)) {
        return send({ type: 'voice.error', message: 'The live voice demo is busy. You can keep chatting.' });
      }
      bytesPerSecond = sampleRate * 2;
      audioBudget = bytesPerSecond;
      budgetAt = performance.now();
      voice = transcribe({ sampleRate, onEvent(event) {
        if (event.type === 'voice.speech_start') stop('barge-in');
        if (event.type === 'voice.final') {
          const text = redact(event.text.slice(0, 1200));
          send({ ...event, text });
          enqueue(() => submit(text, 'voice'));
        } else {
          send(event.type === 'voice.partial' ? { ...event, text: redact(event.text.slice(0, 1200)) } : event);
        }
      }, onError(message) { send({ type: 'voice.error', message }); stopVoice(); } });
    }
    socket.on('message', (data, binary) => {
      if (binary) {
        if (!voice || !data.length || data.length % 2 || data.length > 16_384) return;
        const now = performance.now();
        audioBudget = Math.min(bytesPerSecond, audioBudget + (now - budgetAt) * bytesPerSecond / 1000);
        budgetAt = now;
        if (audioBudget >= data.length) {
          audioBudget -= data.length;
          voice.audio(data);
        }
        return;
      }
      if (!accepting || data.length > 8192) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'turn.cancel') { stop('cancelled'); return; }
      if (msg.type === 'voice.stop') { stopVoice(); stop('voice disabled'); return; }
      if (msg.type === 'voice.interrupted' && typeof msg.turnId === 'string') {
        enqueue(async () => {
          if (!client || client.replaced) return;
          await client.active?.done;
          const trace = client.session.traces.find(({ id }) => id === msg.turnId);
          if (trace?.channel !== 'voice' || trace.voiceInterrupted) return;
          trace.voiceInterrupted = true;
          await store.save(id, client.session);
          send({ type: 'trace.update', trace });
        });
        return;
      }
      if (msg.type === 'turn.submit') {
        enqueue(() => submit(msg.text, !streamingVoice && msg.channel === 'voice' ? 'voice' : 'chat',
          settings.faults && faults.has(msg.fault) ? msg.fault : undefined));
      } else if (msg.type === 'voice.start') {
        enqueue(() => beginVoice(msg.sampleRate));
      } else if (msg.type === 'session.account' && Object.hasOwn(accounts, msg.accountId)) {
        enqueue(async () => {
          if (!client || client.replaced) return;
          stop('account changed');
          await client.active?.done;
          if (client.replaced) return;
          Object.assign(client.session, newSession(), { accountId: msg.accountId });
          await store.save(id, client.session);
          send({ type: 'session', state: snapshot(client.session) });
        });
      }
    });
    socket.on('close', () => {
      accepting = false;
      clearInterval(heartbeat);
      stopVoice();
      stop('disconnected');
      Promise.resolve(client?.active?.done).finally(() => { if (clients.get(id) === client) clients.delete(id); });
    });
  });
  const prune = setInterval(() => {
    for (const [key, entry] of budgets) if (entry.until < Date.now()) budgets.delete(key);
    store.prune().catch((error) => console.error('Session cleanup failed', error.code || error.name));
  }, 300_000).unref();
  server.on('close', () => clearInterval(prune));
  return { server, sockets, store };
}

if (isMain) {
  validateConfig();
  const { server, sockets, store } = createApp();
  if (config.live && process.env.SEED_POLICIES_ON_START === 'true' && !await store.ready()) {
    await seedPolicies(store);
  }
  server.listen(config.port, process.env.BIND_HOST || '127.0.0.1', () => console.log(`HarborDesk (${config.mode}) on port ${config.port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    for (const socket of sockets.clients) socket.close(1001, 'Server restart');
    setTimeout(() => process.exit(1), 4000).unref();
    server.close(async () => { await store.close?.(); });
  });
}
