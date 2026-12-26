// node benchmarks/run.mjs locomo --mode retrieval [--limit 20] [--conversations 2] [--resume <run-id>] [--spaces <name>]
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { fetchDataset, loadLocomo, LOCOMO } from "./locomo.mjs"
import { ask, ingest, summarize } from "./retrieval.mjs"

const here = (path) => new URL(path, import.meta.url)

/** The calls the harness makes, over the public /v2 API. */
async function connect() {
  const { Mirabase } = await import("@mirabase/sdk").catch(() => import("../sdk/dist/index.js"))
  const mb = new Mirabase()
  const discovery = await fetch(new URL("/.well-known/mirabase", process.env.MIRABASE_API_URL ?? "https://api.mirabase.io"))
  return {
    version: (await discovery.json()).service_version,
    ensureSpace: async (id) => (await mb.spaces.ensure(id, { name: id })).id,
    ingest: (space, body) => mb.entries.ingest(body, { space }),
    waitUntilSearchable: async (space) => (await mb.spaces.waitUntil({ space, waitTimeoutMs: 3_600_000 })).counts.failed,
    context: (space, question, request) => mb.context(question, { spaces: [space], ...request }),
  }
}

/** The first `limit` questions, over the first `conversations`; conversations left without questions are not written. */
export function select(conversations, { limit = Infinity, count = Infinity }) {
  let left = limit
  return conversations.slice(0, count).flatMap((conversation) => {
    const questions = conversation.questions.slice(0, left)
    left -= questions.length
    return questions.length === 0 ? [] : [{ ...conversation, questions }]
  })
}

export async function run(client, raw, { runId, directory, prefix, request, dataset, commit, concurrency, limit, count, log = console.log }) {
  const { conversations, leftOut } = loadLocomo(raw)
  const chosen = select(conversations, { limit, count })
  const config = { dataset, mode: "retrieval", commit, service_version: client.version, request, limit, conversations: count, left_out: leftOut }
  await mkdir(directory, { recursive: true })
  const configPath = new URL("config.json", directory)
  const before = await readFile(configPath, "utf8").catch(() => undefined)
  if (before !== undefined && before !== `${JSON.stringify(config, null, 2)}\n`) throw new Error(`${runId}: the run to resume has another configuration`)
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)

  const output = new URL("per-question.jsonl", directory)
  const read = async () => (await readFile(output, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const done = new Set((await read()).map((row) => row.id))
  for (const conversation of chosen) {
    if (conversation.questions.every((question) => done.has(question.id))) continue
    const space = await ingest(client, conversation, prefix)
    await ask(client, space, conversation, { request, concurrency, done, write: (row) => appendFile(output, `${JSON.stringify(row)}\n`) })
    log(`${conversation.id}: done`)
  }
  // Questions finish out of order; a sorted file can be compared line by line.
  const order = new Map(chosen.flatMap((conversation) => conversation.questions).map((question, index) => [question.id, index]))
  const rows = (await read()).sort((a, b) => order.get(a.id) - order.get(b.id))
  await writeFile(output, rows.map((row) => `${JSON.stringify(row)}\n`).join(""))
  const summary = summarize(rows)
  await writeFile(new URL("summary.md", directory), `${summary}\n`)
  log(summary)
  return rows
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mode: { type: "string", default: "retrieval" },
      limit: { type: "string" },
      conversations: { type: "string" },
      concurrency: { type: "string", default: "1" },
      tier: { type: "string", default: "deep" },
      budget: { type: "string", default: "4000" },
      resume: { type: "string" },
      spaces: { type: "string", default: "bench" },
    },
  })
  const [name] = positionals
  if (!["locomo", "synthetic"].includes(name) || values.mode !== "retrieval") {
    console.error("usage: node benchmarks/run.mjs locomo|synthetic --mode retrieval [--limit N] [--conversations N] [--concurrency N] [--tier deep] [--budget 4000] [--resume RUN_ID] [--spaces NAME]")
    process.exit(2)
  }
  const number = (option) => {
    const text = values[option]
    if (text !== undefined && !/^[1-9]\d*$/u.test(text)) {
      console.error(`--${option} takes a whole number of at least 1, not ${text}`)
      process.exit(2)
    }
    return text && Number(text)
  }
  const [limit, count, concurrency, budget] = ["limit", "conversations", "concurrency", "budget"].map(number)
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: here("."), encoding: "utf8" }).trim()
  const runId = values.resume ?? `${name}-${new Date().toISOString().replace(/\D/gu, "").slice(0, 14)}-${commit.slice(0, 7)}`
  if (values.resume === undefined) {
    // Two runs started in the same second must not write to one folder.
    await mkdir(here("results/"), { recursive: true })
    await mkdir(here(`results/${runId}/`))
  }
  const raw = name === "locomo" ? await fetchDataset(here("data/locomo10.json")) : JSON.parse(await readFile(here("fixture/synthetic.json"), "utf8"))
  if (name === "locomo") console.log(`LoCoMo: ${LOCOMO.licence}`)
  await run(await connect(), raw, {
    runId,
    directory: here(`results/${runId}/`),
    prefix: `${values.spaces}-${name}`,
    dataset: name === "locomo" ? { name, sha256: LOCOMO.sha256 } : { name },
    commit,
    request: { tier: values.tier, render: "compact", budget_tokens: budget },
    concurrency,
    limit,
    count,
  })
  console.log(`Outputs: benchmarks/results/${runId}/`)
}
