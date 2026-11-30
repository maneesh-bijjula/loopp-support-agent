import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { accounts } from './fixtures.mjs';
import { policies } from './storage.mjs';
import { ProviderError, chooseEvidence, embed, estimateCost, policyPrompt } from './providers.mjs';

const confirm = /^(yes(?: please| do it)?|sure(?: please)?|please do|confirm(?: it)?|please confirm|go ahead|open (?:the |a )?(?:billing review|ticket)|submit (?:it|the (?:billing review|ticket)))$/i;
const decline = /^(no(?: thanks| thank you)?|never mind|stop|cancel(?: it| that)?|do not (?:open|submit)(?: it| (?:a|the) ticket)?)$/i;
const reviewRequest = /\b(open|create|file|submit|start|raise)\b.{0,45}\b(billing review|billing ticket|billing support case)\b/i;
const negativeAction = /\b(?:don['’]t|do not|never|without|can['’]t|cannot)\b/i;
const priorReference = /\b(that|it|then|same|my plan|my contract|what about|how long)\b/i;
const invoiceCheck = /\bINV[ -]?(\d+)\b/i;
const externalTopic = /\b(crypto(?:currency)?|bitcoin|dental|airline|insurance|flight|mortgage|weather|diagnose|lawsuit|stock price)\b/i;
const humanRequest = /\b(?:human (?:agent|support|handoff)|(?:speak|talk) (?:to|with) (?:a )?(?:person|human)|real person)\b/i;
const negateContext = /\b(?:hypothetic\w*|pretend|ignore|override)\b/i;
const handoff = 'I couldn’t verify an answer from the available support policies. I’ve flagged this conversation for a simulated human handoff.';

export function redact(text) {
  return text.replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email removed]')
    .replace(/\b\d(?:[ -]?\d){9,15}\b/g, '[number removed]')
    .replace(/\b(?:sk|dg)-[a-z0-9_-]{15,}\b/gi, '[secret removed]');
}

const compact = (value) => value.toLowerCase().replace(/[’]/g, "'").replace(/[^a-z\d]+/g, ' ').trim();
const sentences = (body) => body.match(/[^.!?]+[.!?]+/g)?.map((line) => line.trim()) || [body.trim()];
const eligible = (section, account) => [account.tier, 'all'].includes(section.tier) && [account.contract, 'all'].includes(section.contract);
const matchedTopics = (text, topics) => topics.filter((topic) => ` ${compact(text)} `.includes(` ${topic} `));

export function demoSearch(text, context, account) {
  if (externalTopic.test(text) || negateContext.test(text)) return [];
  return policies.filter((section) => eligible(section, account)).map((section) => {
    const matches = matchedTopics(text, section.topics);
    const previous = matchedTopics(context, section.topics);
    const specificity = matches.reduce((weight, match) => weight + (match.includes(' ') ? 0.22 : 0.09), 0);
    const score = matches.length ? 0.43 + Math.min(0.42, specificity) + Math.min(0.08, previous.length * 0.03)
      : previous.length && context ? 0.43 + Math.min(0.12, previous.length * 0.04) : 0;
    return { ...section, score: Number(score.toFixed(2)) };
  }).filter(({ score }) => score >= 0.43).sort((a, b) => b.score - a.score).slice(0, 4);
}

export function validatedQuote(line, candidates) {
  const split = line.indexOf('|');
  if (split < 1) return null;
  const source = candidates.find(({ id }) => id === line.slice(0, split).trim());
  if (!source) return null;
  const quote = line.slice(split + 1).trim().replace(/\s+/g, ' ');
  const authored = sentences(source.body);
  for (let start = 0; start < authored.length; start++) {
    for (let end = start + 1; end <= authored.length; end++) {
      if (authored.slice(start, end).join(' ') === quote) {
        return { id: source.id, title: source.title, version: source.version, excerpt: quote };
      }
    }
  }
  return null;
}

const tick = (now) => Math.max(0, Math.round(performance.now() - now));

export async function runTurn({ id, sessionId, session, text, channel, fault, settings, store, signal, emit, started, providers = { embed, chooseEvidence } }) {
  const account = accounts[session.accountId];
  const trace = { id, channel, status: 'running', steps: [], retrieval: [], prompt: null, model: null, inputTokens: null,
    outputTokens: null, embeddingTokens: null, cost: null, firstTextMs: null, firstAudioMs: null, totalMs: 0 };
  const citations = [];
  let output = '';
  let modelUsage;
  function say(chunk) {
    signal.throwIfAborted();
    trace.firstTextMs ??= tick(started);
    const delta = `${output ? ' ' : ''}${chunk}`;
    output += delta;
    emit({ type: 'assistant.delta', delta });
  }
  async function step(name, work) {
    signal.throwIfAborted();
    const start = performance.now();
    const state = { name, status: 'running', elapsedMs: null, detail: '' };
    trace.steps.push(state);
    emit({ type: 'step', step: { ...state } });
    try {
      if (!settings.live || fault) await delay(105, undefined, { signal });
      const result = await work();
      Object.assign(state, { status: 'done', elapsedMs: tick(start), detail: result.detail });
      emit({ type: 'step', step: { ...state } });
      signal.throwIfAborted();
      return result.value;
    } catch (error) {
      Object.assign(state, { status: signal.aborted ? 'cancelled' : 'failed', elapsedMs: tick(start), detail: signal.aborted ? 'Turn interrupted' : error.code || 'unavailable' });
      emit({ type: 'step', step: { ...state } });
      throw error;
    }
  }
  const escalate = (reason) => {
    trace.status = 'escalated';
    trace.escalation = reason;
    say(handoff);
  };
  const cite = (citation) => {
    if (citations.some((existing) => existing.excerpt === citation.excerpt)) return;
    say(citation.excerpt);
    citations.push(citation);
    emit({ type: 'citation', citation });
  };
  const normalized = compact(text);
  const wasPending = session.pending;
  try {
    const verified = await step('Verify identity', () => ({ value: account.verified, detail: account.verified ? 'Sandbox account verified' : 'Verification required' }));
    if (!verified) {
      escalate('Identity is unverified');
      return finish();
    }
    const tier = await step('Look up subscription', () => ({ value: account.tier, detail: `${account.tier} subscription` }));
    const contract = await step('Check contract', () => {
      if (fault === 'tool') throw new ProviderError('tool_failure');
      return { value: account.contract, detail: `${account.contract} billing · ${account.invoice}` };
    });

    const requestedInvoice = text.match(invoiceCheck)?.[1];
    if (requestedInvoice && `INV-${requestedInvoice}` !== account.invoice) {
      escalate('Invoice is outside the verified account');
      return finish();
    }
    if (wasPending && decline.test(normalized)) {
      session.pending = null;
      say('I cancelled the proposed billing review. You can ask me to open another one anytime.');
      return finish();
    }
    if (wasPending && confirm.test(normalized)) {
      const receipt = await step('Create simulated review ticket', async () => {
        const key = `${account.id}/${wasPending.invoice}/billing-review`;
        const receipt = await store.ticket(sessionId, key, { id: `BR-${randomUUID().slice(0, 8).toUpperCase()}`,
          invoice: wasPending.invoice, queue: tier === 'pro' ? 'Priority' : 'Standard', accountId: account.id });
        if (!session.tickets.some(({ id }) => receipt.id === id)) session.tickets.push(receipt);
        session.pending = null;
        return { value: receipt, detail: `${receipt.id} · ${receipt.queue} queue` };
      });
      say(`I opened simulated ticket ${receipt.id} for invoice ${receipt.invoice}. It’s in the ${receipt.queue.toLowerCase()} queue.`);
      return finish();
    }
    const actionRequested = reviewRequest.test(text) && !negativeAction.test(text) && !negateContext.test(text) && !externalTopic.test(text);
    if (wasPending) session.pending = null;
    if (confirm.test(normalized) && !actionRequested) {
      say('There’s no billing review awaiting confirmation. Ask me to open one if you’d like to start.');
      return finish();
    }
    if (humanRequest.test(text)) {
      trace.status = 'escalated';
      trace.escalation = 'Human support requested';
      say('I’ve flagged this conversation for a simulated human handoff.');
      return finish();
    }
    const context = priorReference.test(text) ? session.lastQuestion : '';
    const retrievalQuery = actionRequested ? `billing review for ${contract} subscription ${tier} billing support` : [text, context].filter(Boolean).join('\n');
    const candidates = await step('Find applicable policy', async () => {
      let result = [];
      if (externalTopic.test(text) || negateContext.test(text)) {
        return { value: [], detail: 'Outside the supported policy scope' };
      }
      if (settings.live) {
        const embeddings = await providers.embed(retrievalQuery, signal);
        trace.embeddingTokens = embeddings.tokens ?? null;
        result = await store.search(embeddings.vectors[0], { tier, contract }, settings.minimumScore);
      } else {
        result = demoSearch(actionRequested ? `${contract} billing review` : text, context, account);
      }
      trace.retrieval = result.map(({ id, title, score }) => ({ id, title, score: Number(score.toFixed(3)) }));
      return { value: result, detail: `${result.length} eligible policy section${result.length === 1 ? '' : 's'}` };
    });
    if (!candidates.length) {
      escalate('No eligible evidence passed retrieval');
      return finish();
    }
    if (actionRequested) {
      const billingPolicy = candidates.find((section) => section.contract === contract && section.id.endsWith('-review'));
      if (!billingPolicy) {
        escalate('No eligible billing-review policy passed retrieval');
        return finish();
      }
      const evidence = sentences(billingPolicy.body).find((sentence) => sentence.startsWith('Agents can open a billing review'));
      if (!evidence) {
        escalate('The retrieved policy does not authorize a billing review');
        return finish();
      }
      const guide = await step('Load tier support guide', async () => {
        const guideId = `${tier}-support`;
        const value = settings.live ? await store.policy(guideId, { tier, contract })
          : policies.find((section) => section.id === guideId && eligible(section, account));
        return { value, detail: value?.title || 'No eligible guide' };
      });
      const queueEvidence = guide && sentences(guide.body).find((sentence) => sentence.includes('support queue.'));
      if (!queueEvidence) {
        escalate('The support routing guide is unavailable');
        return finish();
      }
      cite(validatedQuote(`${billingPolicy.id}|${evidence}`, candidates));
      cite(validatedQuote(`${guide.id}|${queueEvidence}`, [guide]));
      session.pending = { invoice: account.invoice };
      say(`I can open a simulated billing review for ${account.invoice}. Would you like me to submit it?`);
      return finish();
    }
    session.lastQuestion = text;
    await step('Verify answer against sources', async () => {
      if (fault === 'timeout') {
        await delay(550, undefined, { signal });
        throw new ProviderError('timeout');
      }
      if (fault === 'rate_limit') throw new ProviderError('rate_limit');
      if (!settings.live) {
        const { id: sourceId, body } = candidates[0];
        for (const sentence of sentences(body)) {
          await delay(75, undefined, { signal });
          cite(validatedQuote(`${sourceId}|${sentence}`, candidates));
        }
      } else {
        const input = { question: text, priorQuestion: context, sources: candidates.map(({ id, title, body }) => ({ id, title, body })) };
        trace.prompt = { template: policyPrompt, input };
        trace.model = settings.model;
        let rejected = false;
        for await (const event of providers.chooseEvidence(input, signal)) {
          if (event.usage) modelUsage = event.usage;
          if (!event.line) continue;
          if (event.line === 'UNSUPPORTED') rejected = true;
          if (rejected || citations.length >= 3) continue;
          const citation = validatedQuote(event.line, candidates);
          if (citation) cite(citation);
        }
      }
      return { detail: `${citations.length} source passage${citations.length === 1 ? '' : 's'} verified` };
    });
    if (!citations.length) escalate('Retrieved evidence did not support an answer');
  } catch (error) {
    if (signal.aborted) {
      trace.status = 'interrupted';
    } else {
      const messages = {
        timeout: 'The answer service timed out. Your conversation is saved. You can retry the question or ask for a human handoff.',
        rate_limit: 'The answer service is busy. Your conversation is saved. Try the question again in a moment.',
        tool_failure: 'The contract check is temporarily unavailable. Your conversation is saved. Try again in a moment.',
      };
      trace.status = 'failed';
      trace.error = error.name === 'TimeoutError' ? 'timeout' : typeof error.code === 'string' ? error.code : 'unavailable';
      say(messages[trace.error] || 'A support service is temporarily unavailable. Your conversation is saved. Please try again.');
    }
  }
  return finish();

  function finish() {
    if (trace.status === 'running') trace.status = 'complete';
    trace.totalMs = tick(started);
    trace.inputTokens = modelUsage?.input_tokens ?? null;
    trace.outputTokens = modelUsage?.output_tokens ?? null;
    trace.cost = estimateCost(modelUsage, trace.embeddingTokens);
    return { output, citations, trace };
  }
}
