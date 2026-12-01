# ADR 0021 — Deepgram's hosted LLM as an alternative to Sarvam-105B

**Status:** Accepted as an opt-in. **Not the default, and measured worse.** · **Date:** 2026-12-01

## Context

ADR 0003 rejected a Deepgram-managed LLM because it was "only reachable from inside"
the Voice Agent orchestrator, which ADR 0001 refused. That stopped being true:
Deepgram runs its own models (`think-fast`, `phonellm-mini-alpha-2-fp8`) behind a
stateless, Chat Completions-shaped `POST https://agent.deepgram.com/v1/think` that a
plain HTTPS client can call. The prompt for revisiting it was practical: Sarvam's
balance ran out (402 `insufficient_quota_error`) and every voice session ended in
silence, because the LLM is the one hop with no standby.

## Decision

`LLM_PRIMARY=sarvam|deepgram` (default `sarvam`) chooses the client `createLlm`
returns, for the voice turn loop and the memory distiller alike. `DeepgramLlm`
(`ai/src/providers/deepgram-llm.ts`) is the client. **Sarvam stays the default.**
`LLM_PRIMARY=groq` is refused at boot.

## What was measured (`npm run verify:llm`, live key, 2026-12-01)

The repo's real system prompt, tool registry and executor, driven through the real
client by the same `runTurn` as `verify:tools`, on twelve scenarios with known
right answers. Sarvam could not be run on the same suite (no credits), so the
comparison below is against its recorded results, not a paired test.

| | tool called correctly | first spoken text, median |
|---|---|---|
| `sarvam-105b-conversations` | 7/7 on `verify:tools` (ADR 0003), this suite not run | 313 ms (ADR 0003 addendum) |
| `think-fast`, repo prompt | 21/36 (58%) | 536 ms |
| `think-fast`, + a plain tool-use rule | 46/60 (77%) | 557 ms |
| Groq `openai/gpt-oss-20b` | not measurable: 429 after two requests | ~3,070 ms |

What fails on `think-fast`: it says "I'll speak slower" or "I'll note that down" and
calls nothing, so nothing is saved; it never called `repeat_that` or `set_preference`
on their scenarios; and once it invented a tool, `lookup_product`, that does not
exist. In the same runs it was reliable on `get_time`, on "remember" plus a time
question in one turn, and on not calling a tool while somebody simply talks, in
Hindi, Tamil and English. Every reply was in the script the person wrote in, and none
carried markdown.

Groq was tried because it was the proposed fallback. The key's cap is 8,000 tokens a
minute, and one voice request carries the whole prompt and every tool schema, so it
throttles after two. A paid tier would lift that; its Indic quality and its 3 s
reasoning delay before the first word were not the deciding factor but would be.

## Consequences

- **Privacy.** `think-fast` requires Deepgram's Model Improvement Program: every
  request is kept for training. A request carries the person's name, remembered facts
  and, with `VITALS_SNAPSHOT_IN_PROMPT`, their readings. The only opt-out is
  `phonellm-mini` with a paid add-on, and it measured badly in Indic languages
  (mixed scripts, invented content). Global endpoint only; there is no India host.
- **Stability.** Early Access, contract customers only, and Deepgram says not to
  run production traffic on it. No per-minute limit is published; only concurrency
  (429).
- **A model that claims to have acted is a safety problem here**, not a quality one:
  with `log_vital` registered, "I've noted your blood pressure" without the call is a
  reading that was never filed.
- **`tool_choice` is rejected by the endpoint.** The turn loop only uses `"none"`
  (the final tool round must speak); `DeepgramLlm` honours it by leaving `tools` out of
  that request. Verified to produce prose from a history that contains tool calls.
- **No LLM standby exists yet.** Either provider failing still ends the session.
  That, not which model thinks, is why a spent balance silenced the product.

## Revisit when

`think-fast` clears the same suite at Sarvam's rate, or a standby is built so a
spent Sarvam balance degrades a turn instead of ending it. A prompt written for
this model, not Sarvam's tuned `SYSTEM_PROMPT` plus a one-paragraph rule, is the
cheapest untried lever.

## Addendum, 2026-12-01 — Azure and Bedrock measured, and a choice made

`OpenAiCompatLlm` (`LLM_PRIMARY=openai`) was added for any OpenAI-compatible endpoint,
and the same twelve scenarios were run against the two deployments this account has.
Sarvam still could not be run (no credits), so none of this is a paired test against it.

| Deployment | tool called correctly | first spoken text, median | last-round `tool_choice: none` |
|---|---|---|---|
| Bedrock `openai.gpt-oss-120b`, ap-south-1 | **35/36 (97%)** | 1,095 ms (includes tool rounds); **531 ms** on plain talk turns, 356-1,418 ms | prose |
| Bedrock `openai.gpt-oss-20b`, ap-south-1 | 32/36 (89%) | 1,054 ms | **called a tool anyway** |
| Azure `gpt-5-nano`, default reasoning | 34/36 (94%) | **6,021 ms** (p90 10,184) | prose |
| Azure `gpt-5-nano`, `reasoning_effort: minimal` | 15/36 (42%) | 617 ms | prose |
| Deepgram `think-fast` + tool rule | 46/60 (77%) | 557 ms | prose |

Two things this settles. First, on `gpt-5-nano` the tool-calling ability and the delay are
the same thing: reasoning buys the accuracy and costs the seconds, and turning it down
loses both. A larger non-reasoning Azure deployment (GPT-4.1 class) was not available to
try. Second, `gpt-oss-120b` on Bedrock clears the bar the others miss: it chose the right
tool in 35 of 36 runs, in Hindi, Tamil, English and Bengali replies written in the person's
own script, and started speaking in about half a second on a plain turn, against Sarvam's
recorded 313 ms.

**Chosen for this deployment: Bedrock `openai.gpt-oss-120b`, ap-south-1** (`.env`).

Not settled by any of this: whether Bedrock keeps inference in India. The Mumbai
endpoint lists the model and answers, which says nothing about where it runs, and the
region's contract is Amazon's to state (docs/05 Q14). It is a reasoning model, whose
hidden thinking varies the first word (356-1,418 ms here); the Hindi and Tamil turns
were the slow ones. Its output was not checked for the speakability gates, only for
script and markdown.
