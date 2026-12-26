# Benchmarks

Measures what a running Mirabase puts in a context pack, over the public `/v2` API. It follows [docs/measuring.md](../docs/measuring.md). So far: LoCoMo, retrieval only, with no model key.

## Run it

Against the [starter](../docs/self-hosting.md#starter), from the repository root:

```bash
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
pnpm install && pnpm --filter @mirabase/sdk build
node benchmarks/run.mjs locomo --mode retrieval --limit 20
```

`--conversations N` stops after N conversations, `--concurrency N` asks N questions at once, and `--tier` and `--budget` change the request (default `deep` and 4000, as in [docs/benchmarks.md](../docs/benchmarks.md)). `--resume <run-id>` asks only the questions a stopped run is missing. `synthetic` in place of `locomo` runs two made-up conversations from `fixture/`.

LoCoMo (CC BY-NC 4.0) is downloaded to `benchmarks/data/` and checked against its SHA-256. It is never committed. Each conversation gets a Space of its own, one Entry per session; a second run reuses them, and `--spaces <name>` writes new ones.

## What a run writes

`results/<run-id>/`:

- `config.json`: the commit of the checkout that holds the harness, the `service_version` of the Mirabase that answered, the request, and how many questions were left out and why.
- `per-question.jsonl`: ids, tokens, latency, the evidence turns and the turns the pack holds. No text of the dataset.
- `summary.md`: evidence recall in the pack, tokens and latency, overall and per kind of question.

A turn counts as in the pack when its whole line is there. The dates that the pack adds to words such as "yesterday" are left out before looking. A turn cut by the budget or by a chunk border does not count.

## Did a change make a question worse?

Keep the `per-question.jsonl` of the last release, run again on your branch, and compare:

```bash
node benchmarks/compare.mjs before.jsonl after.jsonl
```

It names each question that lost evidence and exits with 1 if there is one. The mean cannot show this: it stays the same when one question loses evidence and another gains it.

The same Spaces give the same packs, but writing the conversations again can move a turn at the edge of the budget. When the two sides do not share their Spaces, give several runs a side, separated by commas and each with its own `--spaces`:

```bash
node benchmarks/compare.mjs before-1.jsonl,before-2.jsonl,before-3.jsonl after-1.jsonl,after-2.jsonl,after-3.jsonl
```

A turn then counts as lost only if every run before held it and no run after does. Questions whose evidence differs between the runs of one side are counted apart.

## Tests

`node --test benchmarks/*.test.mjs` runs the loader, a whole run, resuming and the comparison on the made-up conversations, with a stand-in for the service, no network and nothing to install.
