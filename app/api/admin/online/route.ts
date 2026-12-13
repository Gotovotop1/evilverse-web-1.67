import { bearerMatches } from "@/lib/auth"
import { pool } from "@/lib/db"
import { ensureDeliveryColumns } from "@/lib/db/ensure"
import { clientIp, rateLimited } from "@/lib/server-utils"

export const dynamic = "force-dynamic"

/*
 * Історія онлайну для адмінки (/admin.html → «Онлайн»). Тільки читання, токен ADMIN_TOKEN.
 *   GET ?days=30 → по днях (середній / пік / мінімум), по годинах доби та днях тижня (час Києва),
 *                  погодинно за останні 7 днів, порівняння «цей тиждень / минулий».
 * Точки пише POST /api/stats (сервер раз на ~5 хв).
 */

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

// Назва поясу Києва залежить від бази: нові знають лише Europe/Kyiv, старі — лише Europe/Kiev
let tzName: Promise<string> | null = null
function kyivTz() {
  tzName ??= pool
    .query(`SELECT name FROM pg_timezone_names WHERE name IN ('Europe/Kyiv', 'Europe/Kiev') ORDER BY name DESC LIMIT 1`)
    .then((r) => String(r.rows[0]?.name ?? "EET"))
    .catch(() => {
      tzName = null
      return "EET"
    })
  return tzName
}

function guard(req: Request) {
  if (rateLimited(`admin:${clientIp(req)}`, 60, 5 * 60_000)) return json({ error: "too_many_requests" }, 429)
  const ok = bearerMatches(req, process.env.ADMIN_TOKEN)
  if (ok === null) return json({ error: "ADMIN_TOKEN is not configured" }, 503)
  if (!ok) return json({ error: "unauthorized" }, 401)
  return null
}

export async function GET(req: Request) {
  const denied = guard(req)
  if (denied) return denied
  await ensureDeliveryColumns()
  const days = Math.min(365, Math.max(7, Number(new URL(req.url).searchParams.get("days")) || 30))
  const TZ = await kyivTz()
  const since = "at > now() - make_interval(days => $1)"
  const [daily, byHour, byDow, hourly, week, last, first] = await Promise.all([
    pool.query(
      `SELECT to_char(at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS d, avg(online) AS avg, max(online) AS peak, min(online) AS low, count(*) AS n
       FROM online_history WHERE ${since} GROUP BY 1 ORDER BY 1`, [days]),
    pool.query(
      `SELECT extract(hour FROM at AT TIME ZONE '${TZ}')::int AS h, avg(online) AS avg, max(online) AS peak
       FROM online_history WHERE ${since} GROUP BY 1 ORDER BY 1`, [days]),
    pool.query(
      `SELECT extract(isodow FROM at AT TIME ZONE '${TZ}')::int AS dow, avg(online) AS avg, max(online) AS peak
       FROM online_history WHERE ${since} GROUP BY 1 ORDER BY 1`, [days]),
    pool.query(
      `SELECT to_char(date_trunc('hour', at AT TIME ZONE '${TZ}'), 'YYYY-MM-DD"T"HH24') AS t, avg(online) AS avg, max(online) AS peak
       FROM online_history WHERE at > now() - interval '7 days' GROUP BY 1 ORDER BY 1`),
    pool.query(
      `SELECT avg(online) FILTER (WHERE at > now() - interval '7 days') AS cur,
              avg(online) FILTER (WHERE at <= now() - interval '7 days' AND at > now() - interval '14 days') AS prev,
              max(online) FILTER (WHERE at > now() - interval '7 days') AS cur_peak,
              max(online) FILTER (WHERE at <= now() - interval '7 days' AND at > now() - interval '14 days') AS prev_peak
       FROM online_history WHERE at > now() - interval '14 days'`),
    pool.query(`SELECT at, online, max FROM online_history ORDER BY at DESC LIMIT 1`),
    pool.query(`SELECT min(at) AS at FROM online_history`),
  ])
  const w = week.rows[0] ?? {}
  return json({
    days,
    since: first.rows[0]?.at ?? null,
    last: last.rows[0] ? { at: last.rows[0].at, online: num(last.rows[0].online), max: num(last.rows[0].max) } : null,
    week: { cur: num(w.cur), prev: num(w.prev), curPeak: num(w.cur_peak), prevPeak: num(w.prev_peak) },
    daily: daily.rows.map((r) => ({ d: r.d, avg: num(r.avg), peak: num(r.peak), low: num(r.low), n: num(r.n) })),
    byHour: byHour.rows.map((r) => ({ h: num(r.h), avg: num(r.avg), peak: num(r.peak) })),
    byDow: byDow.rows.map((r) => ({ dow: num(r.dow), avg: num(r.avg), peak: num(r.peak) })),
    hourly: hourly.rows.map((r) => ({ t: r.t, avg: num(r.avg), peak: num(r.peak) })),
  })
}
