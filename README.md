# minimi

A local-first web research chat agent built with Node.js, TypeScript, Hono, and the Vercel AI SDK. It combines deterministic timezone-aware date resolution, append-only local conversation recall, and a single bounded `web_search` tool to answer current questions and verify whether previously discussed facts or prices changed.

## Requirements

- Node.js `>=22.21.0`
- npm

## Quick start

```bash
npm install
cp .env.example .env
```

Edit `.env` and set:

- `GEMINI_API_KEY` or `ANTHROPIC_API_KEY` (auto-selects `gemini-3.5-flash-lite` or `claude-sonnet-4-5`, or override with `MODEL_MAIN`)
- `EXA_API_KEY` for live web search

Start the development server:

```bash
npm run dev
```

Open `http://127.0.0.1:3000`. The server binds to `127.0.0.1` by default and includes no authentication or multi-user isolation; keep it bound to loopback for local use.

## Data and demo history

- Messages and saved source evidence are stored locally in `data/messages.jsonl`.
- The store starts empty on a fresh clone.
- To populate labelled demo conversations for testing the three recall/change-check flows:

```bash
npm run seed:demo
```

Pass `--force` to overwrite an existing non-empty `data/messages.jsonl`.

## Verification scripts

```bash
npm run typecheck
npm test
npm run eval
```

- `npm test` runs 24 deterministic unit tests using temporary directories and mocked/in-memory providers.
- `npm run eval` runs the 16-case recorded-fixture agent evaluation suite.
- To run the fixture-backed evaluation against a live model configured in `.env`:

```bash
npm run eval -- --live --model gemini-3.5-flash-lite --reps 1 --delay-ms 4000
```

See [DESIGN.md](./DESIGN.md) for architecture decisions, measured results, and known limits.
