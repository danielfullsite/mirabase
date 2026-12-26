// LoCoMo: download with a checksum, and the shape the harness uses.
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"

export const LOCOMO = {
  url: "https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json",
  sha256: "79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4",
  licence: "CC BY-NC 4.0, https://github.com/snap-research/locomo/blob/main/LICENSE.txt",
}

const KINDS = { 1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop" }
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]

/** Reads the dataset from a file URL, downloading it the first time. A file with another checksum is never used. */
export async function fetchDataset(path, source = LOCOMO, get = fetch) {
  let body = await readFile(path).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  const downloaded = body === undefined
  if (downloaded) {
    const response = await get(source.url)
    if (!response.ok) throw new Error(`${source.url}: HTTP ${response.status}`)
    body = Buffer.from(await response.arrayBuffer())
  }
  const sha256 = createHash("sha256").update(body).digest("hex")
  if (sha256 !== source.sha256) throw new Error(`${path}: sha256 ${sha256}, expected ${source.sha256}`)
  if (downloaded) {
    await mkdir(new URL(".", path), { recursive: true })
    await writeFile(path, body)
  }
  return JSON.parse(body.toString("utf8"))
}

/** "1:56 pm on 8 May, 2023" as an instant. The dataset names no time zone: UTC. */
export function sessionTime(text) {
  const match = /^(\d{1,2}):(\d{2}) (am|pm) on (\d{1,2}) (\w+), (\d{4})$/u.exec(text)
  const month = match === null ? -1 : MONTHS.indexOf(match[5].toLowerCase())
  if (month < 0) throw new Error(`unknown session time: ${text}`)
  const hour = (Number(match[1]) % 12) + (match[3] === "pm" ? 12 : 0)
  return new Date(Date.UTC(Number(match[6]), month, Number(match[4]), hour, Number(match[2]))).toISOString()
}

/**
 * Conversations with their sessions and scored questions. Adversarial questions (category 5) are left out, as in
 * docs/benchmarks.md, and so are those whose evidence names no turn of the conversation. `leftOut` counts both.
 */
export function loadLocomo(raw) {
  const leftOut = { adversarial: 0, "no usable evidence": 0 }
  const conversations = raw.map(({ sample_id, conversation, qa }) => {
    const sessions = Object.keys(conversation)
      .filter((key) => /^session_\d+$/u.test(key))
      .map((key) => ({
        id: key,
        time: sessionTime(conversation[`${key}_date_time`]),
        turns: conversation[key].map((turn) => ({
          id: turn.dia_id,
          speaker: turn.speaker,
          text: [turn.text, turn.blip_caption && `(photo: ${turn.blip_caption})`].filter(Boolean).join(" ").replace(/\s+/gu, " ").trim(),
        })),
      }))
    const turns = new Set(sessions.flatMap((session) => session.turns.map((turn) => turn.id)))
    const questions = []
    for (const [index, { question, category, evidence = [] }] of qa.entries()) {
      // A few entries hold several ids in one string.
      const ids = [...new Set(evidence.flatMap((entry) => entry.match(/D\d+:\d+/gu) ?? []))].filter((id) => turns.has(id))
      if (category === 5) leftOut.adversarial += 1
      else if (ids.length === 0) leftOut["no usable evidence"] += 1
      else questions.push({ id: `${sample_id}:q${index}`, kind: KINDS[category] ?? String(category), question, evidence: ids })
    }
    return { id: sample_id, sessions, questions }
  })
  return { conversations, leftOut }
}
