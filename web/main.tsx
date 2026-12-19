import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { upsert, type Citation, type Message, type Receive, type Session, type Step, type Trace } from './protocol';
import { useVoice } from './voice';
import './style.css';

const prompts = [
  ['Refund policy', 'Can I get a refund for my latest invoice?'],
  ['Open a billing review', 'Can you open a billing review for my latest invoice?'],
  ['Response times', 'How long does a billing review take?'],
];
const statuses: Record<string, string> = { running: 'In progress', complete: 'Complete', interrupted: 'Interrupted', escalated: 'Escalated', failed: 'Needs attention' };
const faultLabels: Record<string, string> = { timeout: 'Model timeout', rate_limit: 'Model rate limit', tool: 'Contract tool failure' };
const money = (value: number | null) => value === null ? '—' : `$${value.toFixed(6)}`;
const ms = (value: number | null) => value === null ? '—' : `${value.toLocaleString()} ms`;

function StepList({ steps }: { steps: Step[] }) {
  return <ol className="step-list">{steps.map((step) => <li key={step.name} className={`step ${step.status}`}>
    <span className="step-glyph" aria-label={step.status}>{step.status === 'done' ? '✓' : step.status === 'failed' ? '!' : step.status === 'cancelled' ? '·' : ''}</span>
    <div><strong>{step.name}</strong>{step.detail && <small>{step.detail}</small>}</div>
    {step.elapsedMs !== null && <span className="timing">{ms(step.elapsedMs)}</span>}
  </li>)}</ol>;
}

function TraceDrawer({ trace, traces, selected, select, steps, inProgress, close }: {
  trace: Trace | undefined; traces: Trace[]; selected: string; select: (value: string) => void;
  steps: Step[]; inProgress: boolean; close: () => void;
}) {
  return <aside className="trace-drawer" aria-label="Turn observability">
    <div className="drawer-header"><div><h2>Turn trace</h2><p>Tools, evidence and model usage</p></div>
      <button className="icon-button" type="button" onClick={close} aria-label="Close turn trace">×</button></div>
    {traces.length > 0 && <label className="field-label">Turn
      <select value={selected} onChange={(event) => select(event.target.value)}>
        <option value="">Latest{inProgress ? ' · In progress' : ''}</option>
        {[...traces].reverse().map((item) => <option key={item.id} value={item.id}>{item.channel === 'voice' ? 'Voice' : 'Chat'} · {statuses[item.status]} · {item.id.slice(0, 6)}</option>)}
      </select>
    </label>}
    {(!trace && !inProgress) && <p className="drawer-empty">Send a message to see how the agent handles it.</p>}
    {trace && <>
      <div className={`trace-state ${trace.status}`}>{statuses[trace.status]}{trace.escalation ? ` · ${trace.escalation}` : ''}</div>
      {trace.voiceInterrupted && <p className="muted">Playback was interrupted in the browser.</p>}
      <div className="metrics">
        {[['First text', ms(trace.firstTextMs)], ['First audio frame', ms(trace.firstAudioMs)], ['Total', ms(trace.totalMs)],
          ['Estimated OpenAI cost', money(trace.cost)], ['Input / output tokens', `${trace.inputTokens ?? '—'} / ${trace.outputTokens ?? '—'}`],
          ['Embedding tokens', trace.embeddingTokens ?? '—']].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
      </div>
    </>}
    {(inProgress ? steps : trace?.steps || []).length > 0 && <section><h3>Workflow</h3><StepList steps={inProgress ? steps : trace?.steps || []} /></section>}
    {trace && <section><h3>Retrieved policies</h3>
      {trace.retrieval.length ? trace.retrieval.map((item) => <div className="result" key={item.id}><span>{item.title}</span><code>{item.score.toFixed(3)}</code></div>) : <p className="muted">This turn returned no policy sections.</p>}
    </section>}
    {trace && <section><h3>Prompt trace</h3>
      {trace.prompt ? <details className="prompt"><summary>{trace.model} · redacted inputs</summary>
        <pre>{trace.prompt.template}</pre><pre>{JSON.stringify(trace.prompt.input, null, 2)}</pre>
      </details> : <p className="muted">This turn used no answer-generation prompt.</p>}
    </section>}
  </aside>;
}

function Sources({ citations }: { citations: Citation[] }) {
  const groups = Map.groupBy(citations, (item) => item.id);
  return <div className="sources">{Array.from(groups, ([id, passages]) => <details key={id}>
    <summary>{passages[0].title}</summary>
    <div><small>Policy version {passages[0].version}</small>{passages.map(({ excerpt }) => <p key={excerpt}>{excerpt}</p>)}</div>
  </details>)}</div>;
}

function Bubble({ message, streaming }: { message: Message; streaming: boolean }) {
  return <article className={`message ${message.role}`} aria-label={`${message.role === 'user' ? 'You' : 'HarborDesk'}${message.channel === 'voice' ? ', voice' : ''}`}>
    {message.role === 'assistant' && <span className="avatar" aria-hidden="true">H</span>}
    <div className="message-content">
      <div className="message-meta"><strong>{message.role === 'assistant' ? 'HarborDesk' : 'You'}</strong>{message.channel === 'voice' && <span>Voice</span>}
        {message.status && message.status !== 'complete' && <span className={`message-status ${message.status}`}>{statuses[message.status]}</span>}
      </div>
      <div className="bubble">{message.text}{streaming && <span className="cursor" aria-hidden="true" />}</div>
      {Boolean(message.citations?.length) && <Sources citations={message.citations!} />}
    </div>
  </article>;
}

function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [connected, setConnected] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [traces, setTraces] = useState<Trace[]>([]);
  const [steps, setSteps] = useState<Step[]>([]);
  const [active, setActive] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [partial, setPartial] = useState('');
  const [input, setInput] = useState('');
  const [notice, setNotice] = useState('');
  const [drawer, setDrawer] = useState(false);
  const [selection, setSelection] = useState('');
  const [fault, setFault] = useState('');
  const [connectAttempt, setConnectAttempt] = useState(0);
  const socket = useRef<WebSocket | null>(null);
  const receive = useRef<(event: Receive) => void>(() => {});
  const onDisconnect = useRef<() => void>(() => {});
  const activeId = useRef('');
  const silencedTurn = useRef('');
  const bottom = useRef<HTMLDivElement | null>(null);
  const scroll = useRef<HTMLDivElement | null>(null);
  const followScroll = useRef(true);
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const traceButton = useRef<HTMLButtonElement | null>(null);
  const send = (data: Record<string, unknown>) => {
    if (socket.current?.readyState !== WebSocket.OPEN) return false;
    socket.current.send(JSON.stringify(data));
    return true;
  };
  const voice = useVoice({ send, audio(data) {
    if (socket.current?.readyState === WebSocket.OPEN && socket.current.bufferedAmount < 262_144) socket.current.send(data);
  }, onPartial: setPartial, onBargeIn() { stopResponse(); }, onError: setNotice });

  function stopResponse() {
    silencedTurn.current = activeId.current;
    cutPlayback();
    voice.resumeBrowser();
    setStreaming(false);
    send({ type: 'turn.cancel' });
  }

  function cutPlayback() {
    if (voice.cut() && activeId.current) send({ type: 'voice.interrupted', turnId: activeId.current });
  }

  receive.current = (event) => {
    if (event.type === 'session') {
      setSession(event.state);
      setMessages(event.state.messages);
      setTraces(event.state.traces);
      setSteps([]); setActive(''); setStreaming(false); setConnected(true); setReplaced(false); setSelection('');
      activeId.current = ''; silencedTurn.current = '';
      return;
    }
    if (event.type === 'turn.start') {
      activeId.current = event.turnId;
      silencedTurn.current = '';
      if (event.message.channel === 'voice') voice.awaitBrowserResponse();
      setActive(event.turnId); setStreaming(true); setSteps([]); setPartial('');
      setMessages((items) => [...items.slice(-38), event.message]);
      return;
    }
    if (event.type === 'voice.speech_start') {
      silencedTurn.current = activeId.current;
      setStreaming(false);
      cutPlayback();
      return;
    }
    if (event.type === 'voice.partial') { setPartial(event.text); return; }
    if (event.type === 'voice.final') { setPartial(''); return; }
    if (event.type === 'voice.ready') { voice.markReady(); return; }
    if (event.type === 'voice.error') { voice.stop(false); setNotice(event.message); return; }
    if (event.type === 'error' || event.type === 'voice.warning') { setNotice(event.message); return; }
    if (event.type === 'trace.update') {
      setTraces((items) => upsert(items, event.trace, (trace) => trace.id));
      return;
    }
    if (!('turnId' in event) || event.turnId !== activeId.current) return;
    if (event.type === 'step') setSteps((items) => upsert(items, event.step, (step) => step.name));
    if (event.type === 'assistant.delta' && silencedTurn.current !== event.turnId) {
      const id = `${event.turnId}:assistant`;
      setMessages((items) => {
        const prior = items.find((item) => item.id === id);
        const user = items.find((item) => item.id === `${event.turnId}:user`);
        return upsert(items, { id, turnId: event.turnId, role: 'assistant', channel: user?.channel || 'chat', ...prior, text: (prior?.text || '') + event.delta }, (item) => item.id);
      });
    }
    if (event.type === 'citation' && silencedTurn.current !== event.turnId) {
      setMessages((items) => items.map((item) => item.id === `${event.turnId}:assistant` ? { ...item, citations: [...item.citations || [], event.citation] } : item));
    }
    if (event.type === 'turn.answer') {
      setStreaming(false);
      setTraces((items) => upsert(items.slice(-19), event.trace, (trace) => trace.id));
      setSession((state) => state && { ...state, pending: event.pending, tickets: event.tickets });
      const message = event.message;
      if (message) setMessages((items) => upsert(items, message, (item) => item.id));
      if (event.trace.channel === 'voice' && session?.voice === 'browser') {
        if (message && silencedTurn.current !== event.turnId) voice.browserSpeak(message.text);
        else voice.resumeBrowser();
      }
    }
    if (event.type === 'voice.audio' && silencedTurn.current !== event.turnId) voice.play(event.pcm);
    if (event.type === 'turn.end') {
      setTraces((items) => upsert(items, event.trace, (trace) => trace.id));
      setMessages((items) => items.map((item) => item.id === `${event.turnId}:assistant` ? { ...item, status: event.trace.status } : item));
      setStreaming(false); setActive('');
    }
    if (event.type === 'turn.error') {
      setNotice(event.message); setStreaming(false); setActive(''); voice.resumeBrowser();
    }
  };
  onDisconnect.current = () => { voice.stop(false); setConnected(false); setStreaming(false); setActive(''); };

  useEffect(() => {
    const abort = new AbortController();
    let timer: number | undefined;
    let failures = 0;
    let local: WebSocket | null = null;
    function retry() {
      if (abort.signal.aborted) return;
      failures++;
      setNotice('Connecting to support. Your session will resume when the connection returns.');
      timer = window.setTimeout(connect, Math.min(7000, 400 * 2 ** failures));
    }
    async function connect() {
      try {
        const response = await fetch('/api/bootstrap', { signal: abort.signal });
        if (!response.ok) throw new Error('Bootstrap unavailable');
        if (abort.signal.aborted) return;
        const url = new URL('/ws', window.location.href);
        url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        local = new WebSocket(url);
        socket.current = local;
        local.onmessage = (message) => {
          const event = JSON.parse(message.data) as Receive;
          if (event.type === 'session') { failures = 0; setNotice(''); }
          receive.current(event);
        };
        local.onclose = (event) => {
          if (abort.signal.aborted) return;
          onDisconnect.current();
          if (event.code === 4001) {
            setNotice('This conversation is open in another tab.');
            setReplaced(true);
          } else retry();
        };
      } catch { retry(); }
    }
    void connect();
    return () => { abort.abort(); clearTimeout(timer); local?.close(); };
  }, [connectAttempt]);

  useEffect(() => { if (followScroll.current) bottom.current?.scrollIntoView({ block: 'end' }); }, [messages, steps, partial]);

  function submit(text: string, useFault = false) {
    const value = text.trim();
    if (!value || !connected) return;
    cutPlayback();
    voice.resumeBrowser();
    if (active) send({ type: 'turn.cancel' });
    if (send({ type: 'turn.submit', text: value, ...(useFault && fault ? { fault } : {}) })) {
      setInput(''); setFault(''); setNotice(''); followScroll.current = true;
    }
  }
  function onSubmit(event: FormEvent) { event.preventDefault(); submit(input, true); }
  function closeTrace() { setDrawer(false); traceButton.current?.focus(); }
  const trace = selection ? traces.find((item) => item.id === selection) : traces.at(-1);
  const traceRunning = Boolean(active && streaming && !selection);
  const voiceLabel = { off: 'Voice', connecting: 'Connecting mic', listening: 'Listening', processing: 'Working on it', speaking: 'Speaking' }[voice.status];
  const visibleSteps = streaming && active ? steps : [];

  return <div className="app" onKeyDown={(event) => { if (event.key === 'Escape' && drawer) closeTrace(); }}>
    <header className="site-header"><div className="header-inner">
      <div className="brand"><span className="logo" aria-hidden="true"><i /><i /><i /></span><div><strong>HarborDesk</strong><span>Support workspace</span></div></div>
      <div className="header-actions"><span className={`connection ${connected ? 'online' : ''}`}><i />{connected ? 'Connected' : 'Connecting'}</span>
        <button className="trace-button" ref={traceButton} onClick={() => setDrawer(!drawer)} aria-expanded={drawer} type="button"><span className="trace-icon" aria-hidden="true">▤</span> Turn trace</button></div>
    </div></header>
    <main className="layout">
      <aside className="sidebar" aria-label="Demo controls">
        <div className="side-section"><h2>Demo account</h2><label className="field-label sr-only" htmlFor="account">Support identity</label>
          <select id="account" disabled={!connected} value={session?.accountId || ''} onChange={(event) => {
            stopResponse(); setInput(''); setFault(''); setNotice(''); followScroll.current = true;
            send({ type: 'session.account', accountId: event.target.value });
          }}>
            {!session && <option value="">Connecting…</option>}{session?.accounts.map((account) => <option key={account.id} value={account.id}>{account.label}</option>)}
          </select><p>Fictional account and billing data.</p>
        </div>
        <div className="side-section prompt-section"><h2>Try a question</h2>
          {prompts.map(([label, value]) => <button className="starter" type="button" key={label} disabled={!connected} onClick={() => submit(value, true)}>{label}</button>)}
        </div>
        {session?.faults && <div className="side-section fault-section"><h2>Failure simulation</h2><label htmlFor="fault" className="sr-only">Simulate a failure on the next chat turn</label>
          <select id="fault" value={fault} onChange={(event) => setFault(event.target.value)}><option value="">Off</option>
            {Object.entries(faultLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
          </select><p>Applies to the next chat turn.</p></div>}
        {Boolean(session?.tickets.length) && <div className="side-section receipts"><h2>Ticket receipts</h2>{session?.tickets.map((ticket) => <div key={ticket.id}><strong>{ticket.id}</strong><small>{ticket.invoice} · {ticket.queue}</small></div>)}</div>}
        <p className="mode-label">{session?.mode === 'live' ? 'Live answers' : 'Demo mode'}</p>
      </aside>
      <section className="conversation" aria-label="Support conversation">
        <div className="conversation-head"><div><h1>Billing support</h1><p>Ask about invoices, refunds, and billing reviews.</p></div>
          <button className={`voice-toggle ${voice.status !== 'off' ? 'enabled' : ''}`} type="button" disabled={!connected || !session} aria-pressed={voice.status !== 'off'} aria-label={voice.status === 'off' ? 'Turn on voice' : 'Turn off voice'}
            onClick={() => {
              setNotice('');
              if (voice.status !== 'off') { stopResponse(); voice.stop(); }
              else if (session) void voice.start(session.voice);
            }}><span className="mic-icon" aria-hidden="true" />{voiceLabel}</button>
        </div>
        {voice.status !== 'off' && <div className="voice-panel"><div className="wave" aria-hidden="true">{voice.wave.map((level, index) => <i key={index} style={{ height: `${5 + level * 28}px` }} />)}</div>
          <div><strong role="status">{voiceLabel}</strong><small>{session?.voice === 'streaming' ? 'AI-generated voice' : 'Browser speech'}</small></div>
          {voice.status === 'speaking' && <button type="button" className="subtle" onClick={stopResponse}>Stop playback</button>}
        </div>}
        <div className="messages" ref={scroll} onScroll={() => {
          const element = scroll.current;
          if (element) followScroll.current = element.scrollHeight - element.scrollTop - element.clientHeight < 112;
        }}>
          <div className="message-stack">
            {messages.length === 0 && <div className="welcome"><span className="welcome-mark" aria-hidden="true">H</span><h2>How can I help?</h2><p>Start with a question or turn on voice to talk through a billing issue.</p>
              <div>{prompts.slice(0, 2).map(([label, text]) => <button type="button" className="chip" disabled={!connected} onClick={() => submit(text, true)} key={label}>{label}</button>)}</div></div>}
            {messages.map((message) => <Bubble key={message.id} message={message} streaming={streaming && message.turnId === active && message.role === 'assistant'} />)}
            {visibleSteps.length > 0 && <div className="live-workflow" aria-label="Live workflow"><h3>Working on your request</h3><StepList steps={visibleSteps} /></div>}
            {partial && <div className="partial"><span>Live transcript</span>{partial}</div>}
            <div ref={bottom} />
          </div>
        </div>
        <div className="composer-wrap">
          {notice && <div className="notice" role="status">{notice}{replaced && <button type="button" className="subtle" onClick={() => { setReplaced(false); setConnectAttempt((value) => value + 1); }}>Reconnect here</button>}</div>}
          {session?.pending && !active && <div className="confirmation"><strong>Submit review for {session.pending.invoice}?</strong><div>
            <button type="button" className="chip" disabled={!connected} onClick={() => submit('No thanks')}>Cancel</button>
            <button type="button" className="chip confirm" disabled={!connected} onClick={() => submit('Yes, please')}>Confirm review</button></div></div>}
          <form className="composer" onSubmit={onSubmit}>
            <label className="sr-only" htmlFor="message">Message</label>
            <textarea ref={composer} id="message" rows={1} placeholder="Message HarborDesk…" value={input} maxLength={1200} onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(input, true); } }} />
            {active && <button className="subtle" type="button" onClick={stopResponse}>Stop</button>}
            <button className="send" type="submit" disabled={!connected || !input.trim()}>Send</button>
          </form>
          <p className="privacy-note">Use demo data only. Ticket actions are simulated.</p>
        </div>
      </section>
      {drawer && <TraceDrawer trace={traceRunning ? undefined : trace} traces={traces} selected={selection} select={setSelection} steps={steps} inProgress={traceRunning} close={closeTrace} />}
    </main>
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
