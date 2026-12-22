# HarborDesk · AI Customer Support Agent

[![Build and test](https://github.com/maneesh-bijjula/harbordesk-support-agent/actions/workflows/checks.yml/badge.svg)](https://github.com/maneesh-bijjula/harbordesk-support-agent/actions/workflows/checks.yml)

HarborDesk is a full-stack customer support agent for a fictional subscription business. It brings streaming chat, browser voice, policy-grounded answers, and ticket workflows into a shared conversation, with an interactive trace of each support decision.

**[Try the live demo](https://harbordesk-support-agent.onrender.com/)** — no API keys or sign-in required. The free host may take a moment to wake up on the first request.

## Features

- **Real-time chat and voice** with streaming replies, interim voice transcripts, spoken responses, and interruptible playback.
- **Grounded answers** with policy citations, subscription and contract eligibility checks, and escalation when evidence is insufficient.
- **Multi-step support workflows** with visible identity, plan, and contract checks, explicit customer confirmation, and idempotent simulated ticket creation.
- **Session continuity** across text and voice, with reconnect recovery while the session is available.
- **Observability** including tool progress, retrieval scores, latency, source validation, and model usage when live generation is enabled.
- **Graceful failure handling** with reproducible timeout, rate-limit, and tool-failure scenarios.

## Try it

1. Choose a fictional customer in the account selector and ask, “Can I get a refund for my latest invoice?” Expand the citation and open **Turn trace**.
2. Enable **Voice** in Chrome, allow microphone access, and ask, “Can you open a billing review?” Confirm with “Yes, please.” A Priority or Standard receipt appears based on the account.
3. Try an unsupported request such as “Can you refund my airline ticket?” to see escalation. Select a failure simulation and retry the same question to see recovery.

## Architecture

```mermaid
flowchart LR
    Browser[React + TypeScript] <-->|WebSocket| API[Node.js support workflow]
    Browser <-->|Recognition and synthesis| Speech[Browser speech]
    API <-->|Account checks and review| Tools[Simulated support tools]
    API <-->|Default demo| Demo[Policy corpus + session memory]
    API <-->|Optional live mode| DB[(PostgreSQL + pgvector)]
    API <-->|Optional embeddings and generation| LLM[OpenAI]
    API <-->|Optional streaming audio| Provider[Deepgram]
```

The Node.js server owns the conversation, validates account eligibility, retrieves policy evidence, and gates ticket creation behind confirmation. WebSocket events carry progress, response text, citations, and traces to the React client.

Policy documents are chunked by section to preserve rules and exceptions together. Each section includes a stable ID, version, subscription tier, and contract metadata. Demo mode uses an authored keyword lookup with an in-memory session store. Optional live mode uses cosine similarity in pgvector, metadata filtering before ranking, a configurable retrieval cutoff, and model-assisted evidence selection. Exact source verification limits unsupported claims.

Browser voice uses the Web Speech APIs and shares the text workflow. The browser may use its built-in online speech service when on-device recognition is unavailable. Optional streaming voice adds server-side audio synthesis and automatic spoken interruption handling. Manual Stop playback works with browser voice.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React, TypeScript, Vite, Web Speech API |
| Backend | Node.js, HTTP, WebSockets (`ws`) |
| Retrieval | Versioned Markdown policy corpus, optional OpenAI embeddings and pgvector |
| Persistence | In-memory demo sessions or optional PostgreSQL |
| Deployment | Render, GitHub Actions |

## Run locally

Requires Node.js 22.13 or later.

```sh
git clone https://github.com/maneesh-bijjula/harbordesk-support-agent.git
cd harbordesk-support-agent
npm ci
npm run build
npm start
```

Open `http://localhost:8787` in Chrome. The default demo runs without credentials or a database. For hot reload, run `npm run dev:server` and `npm run dev` in separate terminals.

## Optional live providers

Enable this mode to use OpenAI for evidence selection and PostgreSQL for vector retrieval and persistent sessions.

1. Copy `.env.example` to `.env`. Set `APP_MODE=live`, `OPENAI_API_KEY`, `DATABASE_URL`, and a random `SESSION_SECRET` of at least 32 characters. Store credentials in server-side environment settings.
2. Use a managed PostgreSQL instance with pgvector or run `docker compose up -d --wait` locally. The local URI is `postgresql://harbordesk:local_harbordesk@localhost:55432/harbordesk`. Use the database role that owns the support tables and appropriate TLS settings for remote connections.
3. Run `npm run seed` to create the schema and index the policy documents. Build and start the app. Set `SEED_POLICIES_ON_START=true` for hosts that should seed an empty database on first live startup.
4. Browser voice remains the default. To enable optional streaming speech, set `VOICE_PROVIDER=deepgram` with `DEEPGRAM_API_KEY`.

Sessions use signed cookies, same-origin WebSockets, bounded history, and usage limits. Ticket actions use fictional data. Source validation and the configurable similarity cutoff help the system escalate unsupported requests. The cutoff can be calibrated against a larger domain-specific evaluation set.

## Test and deploy

```sh
npm test
npm run smoke -- https://harbordesk-support-agent.onrender.com
```

The automated suite covers streaming responses, citations, account authorization, cross-mode confirmation, duplicate protection, failure recovery, and WebSocket security. GitHub Actions also verifies the pgvector adapter against a disposable PostgreSQL service. The hosted smoke check exercises simulated browser transcripts over the actual WebSocket session. To test speech recognition and playback, use the Voice control interactively in Chrome.

Pass `--live` to the smoke check when validating a deployment with live answer generation. In optional streaming speech mode, `--audio=/path/to/confirmation.wav` also validates a short mono, signed 16-bit PCM sample saying “Yes, please.”

The included `render.yaml` provisions a free Node.js web service in demo mode with HTTPS, a generated session secret, and a `/healthz` endpoint. Set live-provider credentials in Render’s Environment settings if enabling live retrieval later.
