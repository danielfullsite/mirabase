// node benchmarks/compare.mjs <before.jsonl>[,<before2.jsonl>,...] <after.jsonl>[,<after2.jsonl>,...]
// Which questions lost evidence between two runs. The mean can stay the same while some lose it and others gain it.
// Exits with 1 when a question lost evidence, and with 2 when the files cannot be compared.
import { readFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"

/** A `per-question.jsonl` as question id -> the turns that answer it and the turns the pack held. */
export async function readRun(path) {
  const rows = new Map()
  for (const line of (await readFile(path, "utf8")).split("\n").filter(Boolean)) {
    const { id, evidence, retrieved } = JSON.parse(line)
    if (rows.has(id)) throw new Error(`${path}: ${id} is there twice`)
    rows.set(id, { evidence, held: new Set(retrieved) })
  }
  if (rows.size === 0) throw new Error(`${path}: no questions`)
  return rows
}

/**
 * Compares whole packs: every turn in a pack reaches the model, so its place in the pack does not count. A turn is lost
 * when every run before held it and no run after does, and gained the other way round. A turn that only some runs of one
 * side held is noise: its question is listed in `unstable`, and never as lost for that turn.
 */
export function compareRuns(before, after) {
  const all = [...before, ...after]
  const result = { questions: before[0].size, recall: [before, after].map(meanRecall), lost: [], gained: [], unstable: [] }
  for (const run of all) if (run.size !== result.questions) throw new Error("the runs do not hold the same questions")
  for (const [id, { evidence }] of before[0]) {
    if (all.some((run) => String(run.get(id)?.evidence) !== String(evidence))) throw new Error(`${id}: not in every run with the same evidence`)
    const holding = (runs, turn) => runs.filter((run) => run.get(id).held.has(turn)).length
    const turns = evidence.map((turn) => ({ turn, had: holding(before, turn), has: holding(after, turn) }))
    const lost = turns.filter(({ had, has }) => had === before.length && has === 0).map(({ turn }) => turn)
    const gained = turns.filter(({ had, has }) => had === 0 && has === after.length).map(({ turn }) => turn)
    if (lost.length > 0) result.lost.push({ id, turns: lost })
    if (gained.length > 0) result.gained.push({ id, turns: gained })
    if (turns.some(({ had, has }) => had % before.length !== 0 || has % after.length !== 0)) result.unstable.push(id)
  }
  return result
}

function meanRecall(runs) {
  const recalls = runs.flatMap((run) => [...run.values()].map(({ evidence, held }) => evidence.filter((turn) => held.has(turn)).length / evidence.length))
  return recalls.reduce((sum, value) => sum + value, 0) / recalls.length
}

export function report({ questions, recall, lost, gained, unstable }) {
  const [was, is] = recall.map((value) => `${(100 * value).toFixed(2)}%`)
  return [
    `evidence recall: ${was} before, ${is} after (${questions} questions)`,
    `questions that lost evidence: ${lost.length}, that gained evidence: ${gained.length}, that differ between runs of one side: ${unstable.length}`,
    ...lost.map(({ id, turns }) => `LOST ${id}: ${turns.join(", ")}`),
  ].join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sides = process.argv.slice(2).map((files) => files.split(","))
  try {
    if (sides.length !== 2) throw new Error("usage: node benchmarks/compare.mjs <before.jsonl>[,...] <after.jsonl>[,...]")
    const [before, after] = await Promise.all(sides.map((files) => Promise.all(files.map(readRun))))
    const result = compareRuns(before, after)
    console.log(report(result))
    if (result.lost.length > 0) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
