# Design

**Problem.** A plain model + search loop misses the hard part of these prompts: deterministic time resolution, cross-conversation recall, and honest proof of whether something actually changed.

**How it works.**

```text
Browser (fetch SSE) -> Hono (/api/chat)
  -> Preflight: getNow() + chrono-node date resolution + JSONL recall (date -> +-1d -> lexical)
  -> Agent: AI SDK streamText loop (max 3 steps, 30s deadline, 1 batched web_search tool, max 12 queries)
  -> Postflight: validate [S#] IDs against turn ledger -> append JSONL -> SSE done
```

Preflight owns clock, timezone validation, date resolution, and history recall. The agent exposes one batched `web_search` tool (`now` without publish-date filter for pricing/docs, `since` for dated announcements, `news` for recent news) with bounded concurrency (5) and per-query timeouts (8s). Postflight strips any ungrounded `[S#]` citation before persistence and rendering.

**Important decisions.**

1. **Memory is deterministic context, not a second tool.** The server owns `data/messages.jsonl`, so preflight lookup costs zero model round trips and keeps the exposed tool count at one.
2. **Date resolution is code and timezone-aware.** Relative phrases (`Monday`, `last Tuesday`, `yesterday`) resolve against wall-clock calendar fields in the user's IANA timezone, with pure calendar-day arithmetic so DST transitions do not shift dates.
3. **"Changed" requires dated evidence or comparable old/new values.** A current pricing page alone yields `Could not establish`, never `Changed` or `unchanged`. Empty search results report zero results rather than claiming no change.
4. **Search, model steps, and latency are bounded.** Caps (12 queries, 5 concurrent, 8s per query, 30s turn, 3 steps) prevent runaway spend; if tool steps finish without streamed text, one tool-free synthesis step formats the collected ledger.

**Measured results.**

Evaluated across the 16-case behaviour suite (`npm run eval`) using recorded search fixtures and fixed clock `2026-12-05T04:30:00Z`:

| Configuration | Pass rate | p50 / p95 TTFT | p50 / p95 total | Avg searches/turn | Tokens (in / out, 16 cases) |
|---|---:|---:|---:|---:|---:|
| Deterministic mock (`MockLanguageModelV3`) | 16 / 16 | — | 5 ms / 16 ms | 1.56 | — |
| Live single model (`gemini-3.5-flash-lite`, `thinkingLevel: low`) | 14 / 16 | 15,963 ms / 19,852 ms | 16,075 ms / 20,138 ms | 1.56 | 49,878 / 2,413 |

- Live `gemini-3.5-flash` hit the free-tier 5 RPM / 20 RPD quota before completing a full 16-case pass, so single-model `gemini-3.5-flash-lite` is the default and two-gear routing was not retained without benchmark evidence showing an improvement.
- Live Exa `/search` (`contents.highlights` + `objective`) and `gemini-3.5-flash-lite` end-to-end verification passed with 6 retrieved sources and 4 valid `[S#]` citations (`0` invalid); Exa request shaping and error handling are also verified in `test/search.test.ts`.
- Unit suite (`npm test`): 24 / 24 passing (`typecheck` clean).

**Rejected.** Vector DB / embeddings (exact calendar dates are the primary key), second memory/fetch tools, critic model, multi-agent frameworks, hosted DB, and unbounded deep research.

**Limits.** Cannot prove unannounced changes when pages lack dates or prior snapshots; search providers can miss evergreen changelogs; English date phrases only; single local unauthenticated JSONL store bound to `127.0.0.1`; model calls subject to upstream free-tier RPM/RPD quotas.

**Next week.** Snapshot cited URLs on first retrieval for exact historical diffs; run live Exa coverage tests once an Exa key is available; add a second search provider only if measured availability/recall requires it; support multilingual date phrases.

