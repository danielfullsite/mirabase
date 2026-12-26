import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { compareRuns, readRun, report } from "./compare.mjs"
import { fetchDataset, loadLocomo, sessionTime } from "./locomo.mjs"
import { summarize, turnsInPack } from "./retrieval.mjs"
import { run } from "./run.mjs"

const fixture = JSON.parse(await readFile(new URL("fixture/synthetic.json", import.meta.url), "utf8"))
const folder = async () => pathToFileURL(`${await mkdtemp(join(tmpdir(), "mirabase-bench-"))}/`)
const settings = { runId: "test", prefix: "bench", dataset: { name: "synthetic" }, commit: "c0", request: { tier: "fast" }, concurrency: 2, log: () => {} }

/** A stand-in for the service: a pack holds the `size` messages that share most words with the question. */
function standIn(size) {
  const spaces = new Map()
  const words = (text) => new Set(text.toLowerCase().match(/[a-z]{4,}/gu) ?? [])
  return {
    version: "stand-in",
    asked: [],
    ensureSpace: async (id) => (spaces.set(id, spaces.get(id) ?? []), id),
    ingest: async (space, { messages }) => void spaces.get(space).push(...messages),
    waitUntilSearchable: async () => 0,
    async context(space, question) {
      this.asked.push(question)
      const wanted = words(question)
      const score = ({ content }) => [...words(content)].filter((word) => wanted.has(word)).length
      const picked = spaces.get(space).toSorted((a, b) => score(b) - score(a)).slice(0, size)
      return { pack_id: "pack", tokens_used: 10 * size, rendered: { text: picked.map(({ role, content }) => `[c1] Conversation\n${role}: ${content}`).join("\n\n") } }
    },
  }
}

test("the loader leaves out adversarial questions and reads several ids in one entry", () => {
  const raw = structuredClone(fixture)
  raw[0].qa[0].evidence = ["D1:3; D1:5"]
  raw[0].qa[1].evidence = ["D9:9"]
  const { conversations, leftOut } = loadLocomo(raw)
  assert.deepEqual(leftOut, { adversarial: 1, "no usable evidence": 1 })
  assert.deepEqual(conversations[0].questions[0].evidence, ["D1:3", "D1:5"])
  assert.equal(conversations[0].sessions[1].time, "2025-03-21T18:40:00.000Z")
  assert.equal(sessionTime("12:09 am on 13 September, 2023"), "2023-09-13T00:09:00.000Z")
})

test("a download with another checksum is refused and not kept", async () => {
  const path = new URL("data/set.json", await folder())
  const get = async () => new Response("[]")
  await assert.rejects(fetchDataset(path, { url: "x", sha256: "0" }, get), /sha256/u)
  const sha256 = createHash("sha256").update("[]").digest("hex")
  assert.deepEqual(await fetchDataset(path, { url: "x", sha256 }, get), [])
  assert.deepEqual(await fetchDataset(path, { url: "x", sha256 }, () => assert.fail("downloaded again")), [])
})

test("a pack holds a turn only when its whole line is there", () => {
  const { conversations: [conversation] } = loadLocomo(fixture)
  const pack = "[c1] Conversation\n[2025-03-21 (Fri) 18:40] Marcus: I can lend you my small kiln\nuntil then.\n\n[c2] → ent_1 — Ines: Harbour Lane, right behind"
  assert.deepEqual(turnsInPack(pack, conversation), ["D2:4"])
  // The engine writes the date a relative word stands for into the line.
  assert.deepEqual(turnsInPack("Ines: We opened yesterday (= 2025-04-26 Sat)! Eleven people came to the first class.", conversation), ["D3:1"])
  const row = { kind: "multi-hop", tokens: 40, latency_ms: 7, evidence: ["D2:1", "D2:4"], retrieved: ["D2:4"] }
  assert.match(summarize([row, { ...row, retrieved: row.evidence, tokens: 60, latency_ms: 9 }]), /\| All \| 2 \| 75\.00% \| 50 \| 7 \/ 9 ms \|/u)
})

test("a run writes one line per question, and resuming asks only what is missing", async () => {
  const directory = await folder()
  await run(standIn(3), fixture, { ...settings, directory, limit: 6, count: undefined }).then((rows) => assert.equal(rows.length, 6))
  const lines = (await readFile(new URL("per-question.jsonl", directory), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(Object.keys(lines[0]), ["id", "kind", "pack_id", "tokens", "latency_ms", "evidence", "retrieved"])
  assert.match(await readFile(new URL("summary.md", directory), "utf8"), /\| All \| 6 \|/u)

  const again = standIn(3)
  await run(again, fixture, { ...settings, directory, limit: 6, count: undefined })
  assert.deepEqual(again.asked, [])
  await assert.rejects(run(standIn(3), fixture, { ...settings, directory, limit: 7, count: undefined }), /another configuration/u)
})

test("the comparison names the questions that lost evidence", async () => {
  const [before, after] = [await folder(), await folder()]
  await run(standIn(4), fixture, { ...settings, directory: before })
  await run(standIn(1), fixture, { ...settings, directory: after })
  const [old, now] = await Promise.all([before, after].map((directory) => readRun(new URL("per-question.jsonl", directory))))
  assert.deepEqual(compareRuns([old], [old]).lost, [])
  assert.match(report(compareRuns([old], [now])), /^LOST syn-1:q\d: D\d:\d/mu)
  now.delete("syn-1:q0")
  assert.throws(() => compareRuns([old], [now]), /same questions/u)
})

test("with several runs a side, a turn is lost only when every run before held it and none after does", () => {
  const runOf = (...held) => new Map([["q1", { evidence: ["D1:1", "D1:2"], held: new Set(held) }]])
  const [both, first, second] = [runOf("D1:1", "D1:2"), runOf("D1:1"), runOf("D1:2")]
  const changes = (before, after) => {
    const { recall, lost, gained, unstable } = compareRuns(before, after)
    return [recall, lost.flatMap(({ turns }) => turns), gained.flatMap(({ turns }) => turns), unstable.length]
  }
  assert.deepEqual(changes([both, both], [first, first]), [[1, 0.5], ["D1:2"], [], 0])
  // The mean is the same, and the question still lost one of its two turns.
  assert.deepEqual(changes([first], [second]), [[0.5, 0.5], ["D1:1"], ["D1:2"], 0])
  // One run after that still holds the turn, or one before that did not, is enough: the difference is not the version's.
  assert.deepEqual(changes([both, both], [first, both]), [[1, 0.75], [], [], 1])
  assert.deepEqual(changes([both, first], [first, first]), [[0.75, 0.5], [], [], 1])
})
