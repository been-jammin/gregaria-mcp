// coaching_triage orchestrator: resolve roster and window, fetch each athlete
// in parallel (shared concurrency cap), run rules, assemble one sorted list.
// One athlete failing becomes a `skipped` entry, never a failed call.
import {
  listAthletes,
  getAthleteInfo,
  getActivities,
  getEvents,
  getActivityMessages,
  getActivityDetails,
  getChatMessages,
} from "../intervals/index.js"
import { ROSTER, MAX_IN_FLIGHT, SHARE_CHAT_ID, ACTIVE_ROSTER_TAG } from "./config.js"
import { createLimiter, withRetry, fetchAthleteData } from "./fetch.js"
import { runChecks, assembleItems } from "./assemble.js"
import { fetchShareItems } from "./shares.js"

const DEFAULT_API = { listAthletes, getAthleteInfo, getActivities, getEvents, getActivityMessages, getActivityDetails, getChatMessages }

// The roster passed in by the caller (the project's athlete summary CSV) is the
// source of truth. ROSTER in config only supplies overrides for athletes it
// knows: a nicer display name and a status (e.g. onboarding). Without a passed
// roster, ROSTER is used as-is (fallback for callers that don't send one).
export function resolveRoster(athleteIds, passedRoster) {
  const known = (id) => ROSTER.find((a) => a.id === id)
  const base = passedRoster?.length
    ? passedRoster.map(({ id, name }) => {
      const k = known(id)
      return { id, name: k?.name ?? name ?? id, status: k?.status ?? "active" }
    })
    : ROSTER
  if (!athleteIds?.length) return base
  return athleteIds.map((id) => base.find((a) => a.id === id) ?? known(id) ?? { id, name: id, status: "active" })
}

// Athletes tagged ACTIVE_ROSTER_TAG on the intervals.icu Athletes page.
// Returns [] if none are tagged. Throws if the list can't be read.
export function taggedRoster(records, tag = ACTIVE_ROSTER_TAG) {
  const want = tag.trim().toLowerCase()
  const list = Array.isArray(records) ? records : (records?.athletes ?? [])
  return list
    .filter((r) => r?.id && r.icu_permission !== "NONE")
    .filter((r) => (r.icu_tags ?? []).some((t) => String(t).trim().toLowerCase() === want))
    .map((r) => ({ id: String(r.id), name: r.name ?? String(r.id) }))
}

// Source of truth, in order: the intervals.icu tag, then the roster the caller
// passed (the project's CSV), then the built-in ROSTER.
export async function loadRoster(args, { api, call, apiKey }) {
  let note = null
  try {
    const tagged = taggedRoster(await call(() => api.listAthletes(apiKey)))
    if (tagged.length) return { roster: resolveRoster(args.athlete_ids, tagged), source: "intervals_tag", note }
    note = `No athletes tagged "${ACTIVE_ROSTER_TAG}" on intervals.icu`
  } catch (e) {
    note = `Couldn't read the intervals.icu athlete list: ${e.message}`
  }
  if (args.roster?.length) return { roster: resolveRoster(args.athlete_ids, args.roster), source: "csv", note }
  return { roster: resolveRoster(args.athlete_ids), source: "built_in", note }
}

export async function runTriage(args = {}, apiKey, { api = DEFAULT_API, now = Date.now(), sleep, shareChatId = SHARE_CHAT_ID } = {}) {
  const nowMs = typeof now === "number" ? now : Date.parse(now)
  const sinceMs = args.since ? Date.parse(args.since) : nowMs - 24 * 3600_000
  if (Number.isNaN(sinceMs)) throw new Error(`Invalid 'since': ${args.since}`)
  const horizonDays = args.horizon_days ?? 14
  const include = args.include?.length ? new Set(args.include) : null

  const limit = createLimiter(MAX_IN_FLIGHT)
  const call = (fn) => limit(() => withRetry(fn, sleep ? { sleep } : undefined))

  const { roster, source: rosterSource, note: rosterNote } = await loadRoster(args, { api, call, apiKey })
  const results = []
  const skipped = []

  const sharesWanted = shareChatId && shareChatId !== "off" && (!include || include.has("shared_workout"))
  const sharesTask = sharesWanted
    ? fetchShareItems({ chatId: shareChatId, apiKey, api, call, sinceMs, roster })
      .then((shared) => {
        const ids = args.athlete_ids?.length ? new Set(args.athlete_ids) : null
        const byAthlete = new Map()
        for (const { athlete, item } of shared) {
          if (ids && !ids.has(athlete.id)) continue
          if (!byAthlete.has(athlete.id)) byAthlete.set(athlete.id, { athlete, items: [] })
          byAthlete.get(athlete.id).items.push(item)
        }
        results.push(...byAthlete.values())
      })
      .catch((e) => {
        skipped.push({ athlete_id: null, athlete_name: "Shared workouts chat", reason: `Error: ${e.message}` })
      })
    : Promise.resolve()

  await Promise.all([sharesTask, ...roster.map(async (athlete) => {
    try {
      const data = await fetchAthleteData(athlete, { apiKey, api, call, nowMs, sinceMs, horizonDays })
      const ctx = { athlete, nowMs, sinceMs, horizonDays, ...data }
      results.push({ athlete, items: runChecks(ctx, include) })
      const stubs = data.activities.filter((a) => a.is_stub).length
      if (stubs) {
        skipped.push({
          athlete_id: athlete.id,
          athlete_name: athlete.name,
          reason: `${stubs} Strava-only ${stubs === 1 ? "activity" : "activities"}, not readable via API`,
        })
      }
    } catch (e) {
      skipped.push({ athlete_id: athlete.id, athlete_name: athlete.name, reason: `Error: ${e.message}` })
    }
  })])

  skipped.sort((a, b) => a.athlete_name.localeCompare(b.athlete_name))
  return {
    generated_at: new Date(nowMs).toISOString(),
    window: { since: new Date(sinceMs).toISOString(), horizon_days: horizonDays },
    roster: { source: rosterSource, count: roster.length, ...(rosterNote ? { note: rosterNote } : {}) },
    items: assembleItems(results, { minPriority: args.min_priority ?? "low" }),
    skipped,
  }
}
