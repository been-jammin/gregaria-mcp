// shared_workout items: workouts Ben shares into his own athlete account's
// chat (SHARE_CHAT_ID) to flag them for follow-up. No handled state is kept —
// like every other triage item, a share is "new" only if it arrived at or
// after `since`, so each one shows up in one triage pass.
import { COACH_ID, COMMENT_MAX_CHARS, ROSTER, SHARE_RECENT_COMMENTS } from "./config.js"

const ACTIVITY_LINK = /activities\/(i?\d+)/g

const clip = (text, max) => {
  const t = (text ?? "").replace(/\s+/g, " ").trim()
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…"
}

// The API may return a bare array or an object wrapping it.
export function messageList(raw) {
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw?.messages)) return raw.messages
  return []
}

// Pull activity ids out of a chat message: from links anywhere in the message
// (content or any attachment field) and from any *activity_id* field.
export function extractActivityIds(message) {
  const ids = new Set()
  for (const m of JSON.stringify(message ?? {}).matchAll(ACTIVITY_LINK)) ids.add(m[1])
  for (const [k, v] of Object.entries(message ?? {})) {
    if (/activity_?id/i.test(k) && v != null && v !== "") ids.add(String(v))
  }
  return [...ids]
}

// Shares at or after `since`, oldest first. Each keeps any text Ben typed
// alongside the link (share_note).
export function parseShares(rawMessages, sinceMs) {
  return messageList(rawMessages)
    .filter((m) => m?.created && Date.parse(m.created) >= sinceMs)
    .map((m) => ({
      message_id: m.id ?? null,
      created: m.created,
      activity_ids: extractActivityIds(m),
      share_note: clip(String(m.content ?? "").replace(/https?:\/\/\S+/g, ""), COMMENT_MAX_CHARS) || null,
      raw_content: clip(m.content ?? "", COMMENT_MAX_CHARS),
    }))
    .sort((a, b) => a.created.localeCompare(b.created))
}

export function rosterAthlete(id, fallbackName, roster = ROSTER) {
  if (!id) return { id: "unknown", name: fallbackName || "Unknown athlete" }
  // Match the roster whether or not the id carries the "i" prefix, but never
  // rewrite an unmatched id: "12207106" and "i12207106" are different accounts.
  const raw = String(id)
  const r = roster.find((a) => a.id === raw) || (!raw.startsWith("i") && roster.find((a) => a.id === `i${raw}`))
  return r ? { id: r.id, name: r.name } : { id: raw, name: fallbackName || raw }
}

// Builds one item per shared activity (deduped, newest share wins), plus one
// item per share where no workout link could be found, so nothing is lost.
// lookups: { [activityId]: { activity, messages, athleteName } | { error } }
export function buildShareItems(shares, lookups, roster = ROSTER) {
  const byActivity = new Map()
  const items = []
  for (const s of shares) {
    if (!s.activity_ids.length) {
      items.push({
        athlete: { id: "unknown", name: "Unknown athlete" },
        item: {
          type: "shared_workout",
          date: s.created.slice(0, 10),
          summary: clip(`Shared in chat (no workout link found): ${s.raw_content || "(empty)"}`, 120),
          ref: { chat_message_id: s.message_id },
          detail: { shared_at: s.created, message: s.raw_content },
        },
      })
      continue
    }
    for (const id of s.activity_ids) byActivity.set(id, s)
  }

  for (const [id, share] of byActivity) {
    const found = lookups[id] ?? { error: "not fetched" }
    if (found.error) {
      items.push({
        athlete: { id: "unknown", name: "Unknown athlete" },
        item: {
          type: "shared_workout",
          date: share.created.slice(0, 10),
          summary: clip(`Shared workout ${id} (couldn't load: ${found.error})`, 120),
          ref: { activity_id: id, chat_message_id: share.message_id },
          detail: { shared_at: share.created, share_note: share.share_note },
        },
      })
      continue
    }
    const a = found.activity ?? {}
    const athlete = rosterAthlete(a.icu_athlete_id ?? a.athlete_id, found.athleteName, roster)
    const comments = (found.messages ?? []).slice(-SHARE_RECENT_COMMENTS).map((m) => ({
      from: m.athlete_id === COACH_ID || `i${m.athlete_id}` === COACH_ID ? "coach" : (m.name || "athlete"),
      created: m.created ?? null,
      content: clip(m.content, COMMENT_MAX_CHARS),
    }))
    const label = `${a.type || "Workout"}${a.name ? ` "${clip(a.name, 50)}"` : ""}`
    const last = comments.at(-1)
    items.push({
      athlete,
      item: {
        type: "shared_workout",
        date: (a.start_date_local ?? share.created).slice(0, 10),
        summary: clip(last ? `Shared: ${label}; last comment (${last.from}): ${last.content}` : `Shared: ${label}; no comments`, 120),
        ref: { activity_id: id, chat_message_id: share.message_id },
        detail: {
          activity_name: a.name ?? null,
          activity_type: a.type ?? null,
          shared_at: share.created,
          share_note: share.share_note,
          recent_comments: comments,
          link: `https://intervals.icu/activities/${id}`,
        },
      },
    })
  }
  return items
}

// I/O: read the chat, then each shared activity and its comment thread.
export async function fetchShareItems({ chatId, apiKey, api, call, sinceMs, roster = ROSTER }) {
  const shares = parseShares(await call(() => api.getChatMessages(chatId, apiKey)), sinceMs)
  const ids = [...new Set(shares.flatMap((s) => s.activity_ids))]
  const lookups = {}
  await Promise.all(ids.map(async (id) => {
    try {
      const [activity, msgs] = await Promise.all([
        call(() => api.getActivityDetails(id, apiKey)),
        call(() => api.getActivityMessages(id, apiKey)),
      ])
      let athleteName = null
      const aid = activity?.icu_athlete_id
      if (aid && !roster.some((r) => r.id === aid)) {
        try { athleteName = (await call(() => api.getAthleteInfo(aid, apiKey)))?.name ?? null } catch { /* id is fine */ }
      }
      lookups[id] = { activity, messages: messageList(msgs), athleteName }
    } catch (e) {
      lookups[id] = { error: e.message }
    }
  }))
  return buildShareItems(shares, lookups, roster)
}
