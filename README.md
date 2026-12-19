# HarborDesk Support

A portfolio billing-support agent originally built for an AI Engineer assessment. It streams chat replies and workflow status, offers browser voice with live transcripts and interruptible playback, and shares one server-owned session across both modes.

[Try the hosted demo](https://loopp-harbordesk.onrender.com/).

## Run locally

```sh
npm ci
npm run build
npm start
```

Open `http://localhost:8787`. Default demo mode uses an in-memory session store and a deterministic policy lookup. It needs no API keys. Voice uses the browser’s built-in speech recognition and speech synthesis by default, with no speech-provider API key. Chrome is recommended, and recognition requires microphone permission. The browser may use its own online recognition service if an on-device recognizer is unavailable. Live answer generation is optional.

To work with hot reload, run `npm run dev:server` and `npm run dev` in separate terminals. Vite proxies calls to the local Node server on port 8787.

## Live providers and deployment

1. Copy `.env.example` to `.env`. Set `APP_MODE=live`, `OPENAI_API_KEY`, `DATABASE_URL`, and a random `SESSION_SECRET` of at least 32 characters. Keep secrets on the server. Use a direct or session-mode PostgreSQL connection URI with TLS settings appropriate to the host.
2. Use Supabase Postgres with the vector extension available, or run `docker compose up -d --wait` for a local pgvector database. For the local container, use `postgresql://harbordesk:local_harbordesk@localhost:55432/harbordesk`. The application uses its own `support_*` tables. Row-level security keeps the tables server-only. Seed and run the app with the database role that owns these tables.
3. Run `npm run seed` to create the schema and embed all six Markdown sections. The seed replaces policy sections atomically. Accounts and tickets are fictional. Build and start the app, then check `/healthz`.
4. On Render, connect the GitHub repository as a Blueprint and supply the database and provider secrets. `render.yaml` uses a paid Starter service, one instance, managed HTTPS, and policy seeding before each deployment. On a free web service, omit the Blueprint pre-deploy command and set `SEED_POLICIES_ON_START=true` to seed an empty database on the first live start. Run `npm run seed` after updating policies on an existing database. Expect a cold start on the free plan.
5. Open the HTTPS URL in Chrome. Try the scripted cases below. Browser voice works in both demo and live answer modes. A speech-provider account is optional. Set `VOICE_PROVIDER=deepgram` and `DEEPGRAM_API_KEY` to enable the advanced streaming speech integration. `DEMO_FAULTS=true` exposes the one-turn failure selector for the review.

## Verify the deployed demo

Run the smoke check against the exact link you plan to send. It opens a fresh session, checks a cited refund answer and streamed tool progress, confirms one Priority ticket, retries the same write, and checks escalation. `--live` fails if the host is running the local demo configuration.

```sh
npm run smoke -- https://your-demo-host.example --live
```

The smoke check also sends a simulated browser transcript through the shared session. Verify the microphone and spoken replies interactively in Chrome. For the optional Deepgram streaming mode, add a short mono, signed 16-bit PCM WAV of “Yes, please.” For example, on macOS you can generate it without a microphone:

```sh
say --file-format=WAVE --data-format=LEI16@24000 --channels=1 -o /tmp/harbordesk-confirm.wav 'Yes, please.'
npm run smoke -- https://your-demo-host.example --live --audio=/tmp/harbordesk-confirm.wav
```

The optional audio check uses the streaming speech-provider session and verifies a transcript and returned PCM frames.

## Architecture

```mermaid
flowchart LR
    UI[React chat and Web Audio] <-->|WebSocket| API[Node session and workflow]
    API <-->|Identity, plan, contract and ticket| Tools[Mock support tools]
    API <-->|Eligible policy vectors and session state| DB[(Postgres with pgvector)]
    API <-->|Embeddings and streamed evidence selection| LLM[OpenAI]
    UI <-->|Speech recognition and synthesis| Voice[Browser speech]
    API <-->|Optional streaming speech| Provider[Deepgram]
```

- **Orchestration.** The state machine verifies the selected demo identity, checks the subscription and contract, and retrieves eligible policy. It selects an answer, escalation, clarification, or ticket proposal based on the outcome. A confirmation gates the simulated ticket write. A unique account, invoice, and action key keeps repeated submissions idempotent within the session. A handoff is recorded as an escalation in the trace for the demo.
- **Grounding.** Each level-two Markdown heading is a chunk so rules and exceptions stay together. Authored metadata includes a stable section ID, version, tier, contract, and retrieval terms. The live query uses exact cosine ranking on the tiny corpus with eligibility filters inside SQL and a configurable initial similarity cutoff of 0.40. The score is a similarity measure and the cutoff still needs calibration on live provider data. The model selects complete passages and the backend checks every excerpt against an eligible source before sending it. This limits fluency in exchange for an auditable answer. The local lookup uses authored keywords and should be evaluated independently from vector retrieval.
- **Voice and continuity.** Interim speech events render as a live transcript. Final utterances pass through the same state machine as typed turns. In browser voice mode, listening resumes after the reply finishes. Stop playback interrupts the spoken answer and restarts listening. The optional streaming provider also supports automatic speech-start interruption. Turn IDs suppress late output. A committed ticket receipt survives interruption. Chat will continue to work if voice is unavailable.
- **Observability.** Each turn reports step status and timing, policy retrieval scores, prompt template and redacted inputs when the model was used, token counts, and estimated OpenAI cost. The first-audio figure measures the first PCM frame in optional streaming mode. Browser-generated speech does not report a server audio frame. The estimate uses provider-reported usage and excludes Deepgram charges. Demo turns have no model usage to report.
- **Failure and state.** The server bounds upstream calls and returns specific fallback messages for timeouts, rate limits, and simulated tool errors. One transient embedding HTTP retry fits inside the turn budget. Signed session cookies, same-origin sockets, usage limits, bounded transcript history, and a one-day retention window suit a single-instance review demo. Raw audio is not saved by this app. Use only fictional data. The regex redaction covers common patterns and is unsuitable as a general-purpose sensitive-data detector.

## Review and evaluation

```sh
npm test
```

The suite exercises the orchestration, source validation, fault handling, WebSocket authentication, cross-mode sessions, interrupted audio, and idempotent writes. GitHub Actions also exercises the database adapter against a disposable PostgreSQL service with pgvector. Provider-dependent tests use controlled inputs. Run this table again with real providers on the HTTPS URL before sharing it.

| Try | Expected behavior |
| --- | --- |
| Pro annual · “Can I get a refund for my latest invoice?” | Cites the annual policy and includes the refund limitation. |
| Starter monthly · “How long does a billing review take?” | Cites Starter support and the three-business-day response target. |
| “Open a billing review” then “Yes, please” in voice | One receipt associated with the verified account. Repeating returns the same receipt. |
| Click Stop playback and speak a follow-up | Audio stops and the new utterance appears in the same session. |
| “Can you refund my airline ticket?” | Escalates without a policy answer or billing action. |
| Select the unverified persona and request a ticket | Stops at identity verification. |
| Turn on a model timeout, rate limit, or tool failure | Displays a specific fallback. A subsequent turn can proceed normally. |

[Walkthrough script](docs/walkthrough.md)
