// Retrieval-only mode: write the conversations, ask for a context pack per question, and record which turns it holds.

/** One spelling for a line: the pack writes dates next to words such as "yesterday", as in `yesterday (= 2023-05-07 Sun)`. */
const plain = (text) => text.replace(/ \(= [^)]*\)/gu, "").replace(/\s+/gu, " ")

/**
 * The turns whose whole line is in the pack, in the order the pack shows them. A conversation is stored one message per
 * line as `speaker: text`, and a pack quotes those lines, so no id has to be written into the text being searched.
 */
export function turnsInPack(rendered, conversation) {
  const pack = plain(rendered)
  return conversation.sessions
    .flatMap((session) => session.turns)
    .map((turn) => ({ id: turn.id, at: pack.indexOf(plain(`${turn.speaker}: ${turn.text}`)) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(({ id }) => id)
}

/** One Space per conversation, one Entry per session. Running it again finds what is already stored. */
export async function ingest(client, conversation, prefix) {
  const space = await client.ensureSpace(`${prefix}-${conversation.id}`)
  for (const session of conversation.sessions) {
    await client.ingest(space, {
      kind: "conversation",
      session_id: `${conversation.id}-${session.id}`,
      messages: session.turns.map((turn) => ({ role: turn.speaker, content: turn.text, timestamp: session.time })),
    })
  }
  const failed = await client.waitUntilSearchable(space)
  if (failed > 0) throw new Error(`${conversation.id}: ${failed} sessions failed to index`)
  return space
}

/** Asks every question not in `done`, `concurrency` at a time, and hands each row to `write` as it finishes. */
export async function ask(client, space, conversation, { request, concurrency = 1, done = new Set(), write, now = () => performance.now() }) {
  const waiting = conversation.questions.filter((question) => !done.has(question.id))
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let question = waiting.shift(); question !== undefined; question = waiting.shift()) {
      const started = now()
      const pack = await client.context(space, question.question, request)
      await write({
        id: question.id,
        kind: question.kind,
        pack_id: pack.pack_id,
        tokens: pack.tokens_used,
        latency_ms: Math.round(now() - started),
        evidence: question.evidence,
        retrieved: turnsInPack(pack.rendered.text, conversation),
      })
    }
  }))
}

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const percentile = (values, share) => values.toSorted((a, b) => a - b)[Math.ceil(share * values.length) - 1]

/** Evidence recall, tokens and latency together (docs/measuring.md, rule 1), overall and per kind of question. */
export function summarize(rows) {
  const recall = (row) => row.evidence.filter((id) => row.retrieved.includes(id)).length / row.evidence.length
  const line = (name, some) => `| ${name} | ${some.length} | ${(100 * mean(some.map(recall))).toFixed(2)}% | ${Math.round(mean(some.map((row) => row.tokens)))} | ${percentile(some.map((row) => row.latency_ms), 0.5)} / ${percentile(some.map((row) => row.latency_ms), 0.95)} ms |`
  const kinds = [...new Set(rows.map((row) => row.kind))].sort()
  return [
    "| Questions | n | Evidence recall in the pack | Context tokens (mean) | Retrieval latency p50 / p95 |",
    "|---|---|---|---|---|",
    line("All", rows),
    ...kinds.map((kind) => line(kind, rows.filter((row) => row.kind === kind))),
  ].join("\n")
}
