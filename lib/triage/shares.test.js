import { test, describe } from "node:test"
import assert from "node:assert/strict"
import { extractActivityIds, parseShares, buildShareItems, messageList, rosterAthlete } from "./shares.js"
import { runTriage } from "./index.js"
import { priorityFor } from "./assemble.js"

const SINCE = Date.parse("2026-11-30T12:00:00Z")

describe("extractActivityIds", () => {
  test("finds ids in links and activity_id fields, deduped", () => {
    assert.deepEqual(extractActivityIds({ content: "look https://intervals.icu/activities/i111 and intervals.icu/activities/i111" }), ["i111"])
    assert.deepEqual(extractActivityIds({ content: "", activity_id: "i222" }).sort(), ["i222"])
    assert.deepEqual(extractActivityIds({ content: "", attachment: { url: "https://intervals.icu/activities/333" } }), ["333"])
    assert.deepEqual(extractActivityIds({ content: "no link here" }), [])
  })
})

describe("parseShares", () => {
  test("keeps only messages at/after since, oldest first, strips links from the note", () => {
    const shares = parseShares([
      { id: 3, created: "2026-11-30T15:00:00Z", content: "https://intervals.icu/activities/i2 check pacing" },
      { id: 1, created: "2026-11-29T15:00:00Z", content: "https://intervals.icu/activities/i0" },
      { id: 2, created: "2026-11-30T13:00:00Z", content: "https://intervals.icu/activities/i1" },
    ], SINCE)
    assert.deepEqual(shares.map((s) => s.message_id), [2, 3])
    assert.equal(shares[1].share_note, "check pacing")
    assert.equal(shares[0].share_note, null)
  })
  test("accepts a wrapped response", () => {
    assert.equal(messageList({ messages: [{ id: 1 }] }).length, 1)
  })
})

describe("buildShareItems", () => {
  test("roster name, title, last 3 comments, coach labelled", () => {
    const shares = parseShares([{ id: 9, created: "2026-11-30T14:00:00Z", content: "https://intervals.icu/activities/i555" }], SINCE)
    const items = buildShareItems(shares, {
      i555: {
        activity: { icu_athlete_id: "i799428", name: "Threshold swim", type: "Swim", start_date_local: "2026-11-30T07:00:00" },
        messages: [
          { athlete_id: "i799428", name: "Jacky", content: "one" },
          { athlete_id: "i799428", name: "Jacky", content: "two" },
          { athlete_id: "i782141", name: "Ben", content: "three" },
          { athlete_id: "i799428", name: "Jacky", content: "Felt rough, shoulder sore?" },
        ],
      },
    })
    assert.equal(items.length, 1)
    const { athlete, item } = items[0]
    assert.deepEqual(athlete, { id: "i799428", name: "Jacky Janelle" })
    assert.equal(item.type, "shared_workout")
    assert.equal(item.date, "2026-11-30")
    assert.deepEqual(item.detail.recent_comments.map((c) => c.from), ["Jacky", "coach", "Jacky"])
    assert.match(item.summary, /Swim "Threshold swim".*shoulder sore/)
  })

  test("same activity shared twice -> one item; failures and link-less shares still listed", () => {
    const shares = parseShares([
      { id: 1, created: "2026-11-30T13:00:00Z", content: "https://intervals.icu/activities/i7" },
      { id: 2, created: "2026-11-30T14:00:00Z", content: "https://intervals.icu/activities/i7 again" },
      { id: 3, created: "2026-11-30T14:30:00Z", content: "https://intervals.icu/activities/i8" },
      { id: 4, created: "2026-11-30T15:00:00Z", content: "remind me about Mark's FTP test" },
    ], SINCE)
    const items = buildShareItems(shares, {
      i7: { activity: { icu_athlete_id: "i999", name: "Run" }, messages: [], athleteName: "New Person" },
      i8: { error: "403 Forbidden" },
    })
    assert.equal(items.length, 3)
    const i7 = items.find((x) => x.item.ref.activity_id === "i7")
    assert.equal(i7.item.ref.chat_message_id, 2, "newest share wins")
    assert.equal(i7.athlete.name, "New Person")
    assert.match(items.find((x) => x.item.ref.activity_id === "i8").item.summary, /couldn't load/)
    assert.match(items.find((x) => !x.item.ref.activity_id).item.summary, /no workout link found.*FTP/)
  })
})

describe("runTriage with shares", () => {
  const api = {
    getAthleteInfo: async () => ({ timezone: "America/Toronto", name: "Someone" }),
    getActivities: async () => [],
    getEvents: async () => [],
    getChatMessages: async (chatId) => {
      assert.equal(chatId, "2370528")
      return [{ id: 5, created: "2026-11-30T20:00:00Z", content: "https://intervals.icu/activities/i42" }]
    },
    getActivityDetails: async () => ({ icu_athlete_id: "i783609", name: "Long ride", type: "Ride", start_date_local: "2026-11-29T09:00:00" }),
    getActivityMessages: async () => [{ athlete_id: "i783609", name: "Trevor", content: "legs were dead" }],
  }

  test("shared workouts land in the sorted list as high priority", async () => {
    const out = await runTriage({ athlete_ids: ["i783609"], since: "2026-11-30T12:00:00Z" }, "key", { api, now: "2026-11-30T21:00:00Z" })
    const s = out.items.find((i) => i.type === "shared_workout")
    assert.ok(s)
    assert.equal(s.priority, "high")
    assert.equal(s.athlete_name, "Trevor Rivington")
    assert.deepEqual(out.skipped, [])
  })

  test("shares older than since are ignored; include can exclude them; chat errors become skipped", async () => {
    let out = await runTriage({ since: "2026-11-30T20:30:00Z", athlete_ids: ["i783609"] }, "key", { api, now: "2026-11-30T21:00:00Z" })
    assert.ok(!out.items.some((i) => i.type === "shared_workout"))
    out = await runTriage({ include: ["tbd"], athlete_ids: ["i783609"], since: "2026-11-30T12:00:00Z" }, "key", { api, now: "2026-11-30T21:00:00Z" })
    assert.ok(!out.items.some((i) => i.type === "shared_workout"))
    out = await runTriage({ athlete_ids: ["i783609"] }, "key", {
      api: { ...api, getChatMessages: async () => { throw new Error("403 Forbidden") } }, now: "2026-11-30T21:00:00Z",
    })
    assert.match(out.skipped.find((s) => s.athlete_name === "Shared workouts chat").reason, /403/)
  })

  test("rank sits right after athlete notes", () => {
    assert.deepEqual(priorityFor("shared_workout"), { type: "shared_workout", priority: "high", rank: 2.5 })
  })
})

describe("roster passed by the caller", () => {
  const api = {
    getAthleteInfo: async () => ({ timezone: "America/Toronto" }),
    getActivities: async () => [],
    getEvents: async () => [],
    getChatMessages: async () => [{ id: 1, created: "2026-11-30T20:00:00Z", content: "https://intervals.icu/activities/i9" }],
    getActivityDetails: async () => ({ icu_athlete_id: "i810406", name: "Flex ride", type: "Ride" }),
    getActivityMessages: async () => [],
  }

  test("scans exactly the passed roster, keeps config overrides, names shares from it", async () => {
    const { resolveRoster } = await import("./index.js")
    const r = resolveRoster(null, [
      { id: "i810406", name: "mfendley" },
      { id: "i784852", name: "hk" },
      { id: "i785965", name: "Danderson" },
    ])
    assert.deepEqual(r, [
      { id: "i810406", name: "mfendley", status: "active" },
      { id: "i784852", name: "Holly Kelly", status: "onboarding" },
      { id: "i785965", name: "Drew Anderson", status: "active" },
    ])
    const scanned = []
    const out = await runTriage(
      { roster: [{ id: "i810406", name: "mfendley" }], since: "2026-11-30T12:00:00Z" },
      "key",
      { api: { ...api, getActivities: async (id) => { scanned.push(id); return [] } }, now: "2026-11-30T21:00:00Z" },
    )
    assert.deepEqual(scanned, ["i810406"])
    assert.equal(out.items.find((i) => i.type === "shared_workout").athlete_name, "mfendley")
  })

  test("no roster passed -> built-in list (backwards compatible)", async () => {
    const { resolveRoster } = await import("./index.js")
    const { ROSTER } = await import("./config.js")
    assert.equal(resolveRoster(null, undefined), ROSTER)
  })
})

describe("live roster from the intervals.icu Active Roster tag", () => {
  const base = {
    getAthleteInfo: async () => ({ timezone: "America/Toronto" }),
    getActivities: async () => [],
    getEvents: async () => [],
    getChatMessages: async () => [],
  }
  const athletes = [
    { id: "i804602", name: "Kieran Rourke", icu_tags: ["Active roster"], icu_permission: "WRITE" },
    { id: "i784852", name: "Holly K", icu_tags: ["Active Roster", "new"], icu_permission: "WRITE" },
    { id: "i792770", name: "Don Devenny", icu_tags: ["Archived"], icu_permission: "WRITE" },
    { id: "i1", name: "Follower only", icu_tags: ["Active Roster"], icu_permission: "NONE" },
    { id: "i782141", name: "Ben", icu_tags: null },
  ]

  test("tag wins over the passed CSV roster; case-insensitive; config overrides kept", async () => {
    const scanned = []
    const out = await runTriage({ roster: [{ id: "i799428", name: "Jacky" }] }, "key", {
      api: { ...base, listAthletes: async () => athletes, getActivities: async (id) => { scanned.push(id); return [] } },
      now: "2026-11-30T21:00:00Z",
    })
    assert.deepEqual(scanned.sort(), ["i784852", "i804602"])
    assert.deepEqual(out.roster, { source: "intervals_tag", count: 2 })
  })

  test("falls back to the CSV roster when the list fails or nobody is tagged", async () => {
    let out = await runTriage({ roster: [{ id: "i799428", name: "Jacky" }] }, "key", {
      api: { ...base, listAthletes: async () => { throw new Error("403 Forbidden") } }, now: "2026-11-30T21:00:00Z",
    })
    assert.equal(out.roster.source, "csv")
    assert.match(out.roster.note, /403/)
    out = await runTriage({ roster: [{ id: "i799428", name: "Jacky" }] }, "key", {
      api: { ...base, listAthletes: async () => [{ id: "i9", icu_tags: [] }] }, now: "2026-11-30T21:00:00Z",
    })
    assert.equal(out.roster.source, "csv")
    assert.match(out.roster.note, /No athletes tagged/)
  })

  test("nothing at all -> built-in list", async () => {
    const out = await runTriage({}, "key", { api: { ...base, listAthletes: async () => [] }, now: "2026-11-30T21:00:00Z" })
    assert.equal(out.roster.source, "built_in")
  })
})

describe("rosterAthlete id handling", () => {
  const roster = [{ id: "i783747", name: "Abdal" }, { id: "12207106", name: "Ben" }]
  test("bare ids not on the roster pass through unchanged", () => {
    assert.deepEqual(rosterAthlete("99999", "X", roster), { id: "99999", name: "X" })
  })
  test("bare roster ids match exactly", () => {
    assert.equal(rosterAthlete("12207106", null, roster).name, "Ben")
  })
  test("bare id still finds an i-prefixed roster entry", () => {
    assert.equal(rosterAthlete("783747", null, roster).id, "i783747")
  })
})
