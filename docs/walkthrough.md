# Loom walkthrough

Record the demo browser tab and your webcam. The main cut runs about **6 minutes and 20 seconds**. Use the live URL in Chrome and start in a fresh session with the **Alex · Pro annual** demo account. Check the microphone and speaker before recording. Keep provider dashboards and secrets outside the recorded tab.

## 0:00–0:35 · Introduce HarborDesk

**On screen** — Open Billing support and point out the demo account selector, chat composer, Voice button, and Turn trace.

> Hi, I’m Maneesh. I built HarborDesk for Loopp’s AI Engineer assessment. It’s a billing support agent with streaming chat and live voice. Both modes use one conversation and the same server-side workflow. I’ll start in chat, carry the issue into voice, interrupt the answer, and open a simulated billing review. Then I’ll show what happens when the available policies or a provider can’t answer the question.

## 0:35–1:35 · Show a grounded chat answer

**On screen** — Select Refund policy. Leave the trace open while the tool steps stream. Expand the Annual plan billing review citation after the response appears.

> I’m asking whether the latest invoice is refundable. The server first verifies the demo identity, then checks the subscription and contract. Alex is on a Pro annual plan, so annual billing policy applies. The answer cites the policy section and keeps the limitation that a review doesn’t guarantee a refund. In the trace, each step has an outcome and a duration. I can expand the source to read the policy text used in the answer.

## 1:35–3:15 · Switch to voice, interrupt, and confirm

**On screen** — Enable Voice and ask, “How does my annual contract affect that?” Let the reply begin playing. Click Stop playback, then ask “Can you open a billing review?” Wait for the proposal, say “Yes, please,” and show the ticket receipt and its trace.

> I’ll switch to voice in the same conversation. The audio waveform responds to input and interim text updates while I speak. The follow-up can refer to the earlier invoice question because both channels share the same session. [Speak the first question, wait for audio, then interrupt.]
>
> Stop playback cancels the spoken reply, and the browser begins listening again. The transcript and existing ticket context stay visible. The review workflow pulls the annual policy and the Pro support guide before asking for confirmation. [Confirm aloud and wait for the receipt.]
>
> The ticket was routed to the Priority queue. The write happens only after confirmation. If the same review is confirmed again in this demo session, the server returns the existing receipt.

## 3:15–4:15 · Show escalation and recovery

**On screen** — Turn Voice off. Ask “Can you refund my airline ticket?” Then choose Model timeout in the failure selector and click Refund policy. Retry once the fallback appears.

> The airline question is outside this fictional billing policy, so the agent escalates and records the reason in the trace. I’ll simulate a model timeout next. The customer sees a readable fallback, and the conversation stays available. The next request can proceed normally. The same demo control also covers rate limits and a contract-tool error.

## 4:15–6:20 · Explain the design and close

**On screen** — Show the architecture diagram in the README and one policy chunk from `policies/billing.md`. Switch back to the successful refund turn and expand its prompt trace. Point out latency, usage, and the estimate. End on the app.

> React uses a WebSocket to receive text and workflow events. The Node service owns the session and the state machine. Browser speech recognition sends finalized transcripts into the same path as typed text, and browser speech synthesis reads the answer aloud. An optional Deepgram adapter supports streaming audio.
>
> For retrieval, I chunked the handbook by section. That keeps a rule with its exceptions and gives each citation a stable name and version. Postgres uses pgvector to rank the sections by cosine similarity. The query filters by plan and contract before ranking. The cutoff is configurable, and the model can decline a question when the retrieved passages don’t answer it. The server checks that each returned passage is actually present in an eligible source before streaming it.
>
> The tools are mock implementations, but the boundaries are explicit. Account checks and ticket writes stay server-side, and the model can’t grant itself permission to act. Postgres stores the session, so it can be recovered after a reconnect. The trace shows where time went and what the model used. The dollar figure estimates OpenAI usage, and the first-audio-frame metric is available when the optional streaming provider is selected.
>
> The repo includes a local demo, a live configuration, and automated tests for filtering, confirmation, interrupted playback, and recovery. Thanks for reviewing HarborDesk.

## Five-minute cut

If your Loom workspace has a five-minute recording cap, use the screen and webcam in one take and let the timer reach **5:00**. Keep the voice handoff and interruption intact. Use these checkpoints and shorten the architecture explanation to the chunking, guards, and trace paragraphs.

| Time | Show |
| --- | --- |
| 0:00–0:25 | Introduce the app and Pro annual persona. |
| 0:25–1:20 | Refund answer, citation, streamed checks. |
| 1:20–2:55 | Voice transcript, interrupt playback, confirm the review, show the receipt. |
| 2:55–3:40 | Unsupported question and simulated timeout. |
| 3:40–5:00 | Explain heading-based chunking, metadata filters, evidence validation, server-owned confirmation, and key trace metrics. |

Before sending the submission, open the demo and Loom in a fresh browser session and verify that the reviewer can access the GitHub repository. Use repository collaborator access for a private submission or set visibility explicitly if you want public access.
