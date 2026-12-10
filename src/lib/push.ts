import "server-only";
import { and, asc, count, eq, gte, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { generateRequestDetails } from "web-push";
import { articles, events, getDb, picks, pushSubscriptions } from "./db";
import { pickDay } from "./format";

// The morning's 「今朝の N 本」 as a Web Push notification, sent by the hourly cron (/api/cron) once a
// day to each subscribed browser, but only on a day the app has not been opened yet. See 「通知」 in
// README.md.

const JST_OFFSET_MS = 9 * 3600_000;
/** The hours (JST) a notification may go out in: from 12:00 to 21:59. */
const FIRST_HOUR = 12;
const LAST_HOUR = 21;
/** How long the push service keeps a notification for a phone that is off: until the evening. */
const TTL_SECONDS = 10 * 3600;
/** How long one push service may take to answer. */
const SEND_TIMEOUT_MS = 10_000;
/** Where a notification opens: the Board, which has the picks at its top. */
export const PUSH_URL = "/?from=push";

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

/**
 * The VAPID key pair and subject, from VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT, or
 * null while any of them is missing: then nothing is sent and 「通知」 on /feeds cannot be turned on.
 * Read on each call, not built in, so the keys can be set or changed without a new build.
 */
export function vapidKeys(): VapidKeys | null {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT;
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

/** Why a run sends nothing. */
export type PushSkip = "no-keys" | "outside-hours" | "no-subscriptions" | "already-sent" | "no-picks" | "visited";

export type PushRun = {
  /** The pick day the run is for. */
  day: string;
  /** Why nothing is sent, or null when it sends (or, with `dry`, would send). */
  skipped: PushSkip | null;
  /** The subscriptions it sends to (or would). */
  targets: number;
  title?: string;
  body?: string;
  url?: string;
  /** Without `dry`: how many the push services took, said were gone (404/410), or failed otherwise. */
  sent?: number;
  gone?: number;
  failed?: number;
};

/** The hour of `at` in JST. */
function jstHour(at: Date) {
  return new Date(at.getTime() + JST_OFFSET_MS).getUTCHours();
}

/** When pick day `day` starts (6:00 JST), as an instant. */
function dayStart(day: string) {
  return new Date(`${day}T06:00:00+09:00`);
}

/**
 * Whether the app was opened on pick day `day` by a person: a `visit` or an `open` in `env` without
 * `props.automated` (a headless check or an E2E run is marked so, see lib/track.ts). `env` is the
 * one this server writes its events in (`production` in production), so another deployment's
 * visits do not count.
 */
export async function visitedOn(day: string, env = currentEnv()): Promise<boolean> {
  const db = await getDb();
  const start = dayStart(day);
  const [{ n }] = await db
    .select({ n: count() })
    .from(events)
    .where(
      and(
        inArray(events.type, ["visit", "open"]),
        eq(events.env, env),
        sql`${events.props}->>'automated' is null`,
        gte(events.createdAt, start),
        lt(events.createdAt, new Date(start.getTime() + 86_400_000)),
      ),
    );
  return n > 0;
}

/** The env /api/activity writes events in. */
function currentEnv() {
  return process.env.VERCEL_ENV ?? "development";
}

/**
 * The notification for the picks of `day`, or null when there are none: 「今朝の N 本」 with the first
 * one's title.
 */
async function notificationFor(day: string) {
  const db = await getDb();
  const rows = await db
    .select({ title: articles.title, titleJa: articles.titleJa })
    .from(picks)
    .innerJoin(articles, eq(articles.id, picks.articleId))
    .where(eq(picks.day, day))
    .orderBy(asc(picks.position));
  if (rows.length === 0) return null;
  return {
    title: `今朝の ${rows.length} 本`,
    body: rows[0].titleJa ?? rows[0].title,
    url: PUSH_URL,
    // One notification a day on screen: the next day's replaces it rather than piling up.
    tag: `picks-${day}`,
  };
}

/**
 * Sends one push message with fetch. web-push builds it (the payload encrypted for the browser, the
 * VAPID signature), but its own sendNotification speaks only https; fetch also reaches the E2E
 * stub, which listens on http. A push service answers with a status and nothing to read, and never
 * redirects: a redirect is taken as a failure.
 */
async function deliver(
  sub: { endpoint: string; p256dh: string; auth: string },
  payload: string,
  keys: VapidKeys,
): Promise<number> {
  const details = generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    { vapidDetails: keys, TTL: TTL_SECONDS },
  );
  const headers = new Headers();
  for (const [name, value] of Object.entries(details.headers)) {
    if (name.toLowerCase() !== "content-length") headers.set(name, String(value));
  }
  const res = await fetch(details.endpoint, {
    method: details.method,
    headers,
    body: details.body ? new Uint8Array(details.body) : null,
    redirect: "manual",
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  await res.body?.cancel().catch(() => {});
  return res.status;
}

/**
 * One run of the morning notification, for the hourly cron. Sends to each subscription that has not
 * had today's, when it is between 12:00 and 21:59 JST, today's picks are chosen, and nobody has
 * opened the app today. `at` stands in for now; with `dry` nothing is sent or written, and the
 * answer says what would be. A push service's 404 or 410 marks the subscription as gone for good;
 * any other failure is logged and tried again on the next run. That includes 403 (and 401), which
 * comes for a subscription made with replaced keys but also for a bad signature of ours (a wrong
 * VAPID_SUBJECT, a skewed clock): fixing the setting brings it back on the next run (#276).
 */
export async function sendMorningPush({ at = new Date(), dry = false }: { at?: Date; dry?: boolean } = {}): Promise<PushRun> {
  const day = pickDay(at);
  const skip = (skipped: PushSkip): PushRun => ({ day, skipped, targets: 0 });
  const keys = vapidKeys();
  if (!keys) return skip("no-keys");
  const hour = jstHour(at);
  if (hour < FIRST_HOUR || hour > LAST_HOUR) return skip("outside-hours");

  const db = await getDb();
  const live = await db
    .select()
    .from(pushSubscriptions)
    .where(isNull(pushSubscriptions.failedAt))
    .orderBy(asc(pushSubscriptions.id));
  if (live.length === 0) return skip("no-subscriptions");
  const due = live.filter((s) => s.lastSentDay !== day);
  if (due.length === 0) return skip("already-sent");
  const notification = await notificationFor(day);
  if (!notification) return skip("no-picks");
  if (await visitedOn(day)) return skip("visited");

  const run: PushRun = {
    day,
    skipped: null,
    targets: due.length,
    title: notification.title,
    body: notification.body,
    url: notification.url,
  };
  if (dry) return run;

  const payload = JSON.stringify(notification);
  run.sent = run.gone = run.failed = 0;
  for (const sub of due) {
    // Claimed before sending, so that two runs at once do not both send it.
    const [claimed] = await db
      .update(pushSubscriptions)
      .set({ lastSentDay: day })
      .where(
        and(
          eq(pushSubscriptions.id, sub.id),
          or(isNull(pushSubscriptions.lastSentDay), ne(pushSubscriptions.lastSentDay, day)),
        ),
      )
      .returning({ id: pushSubscriptions.id });
    if (!claimed) continue;
    let status: number | null = null;
    try {
      status = await deliver(sub, payload, keys);
    } catch (err) {
      console.error("push failed", sub.id, err);
    }
    if (status !== null && status >= 200 && status < 300) {
      run.sent++;
      continue;
    }
    if (status === 404 || status === 410) {
      run.gone++;
      await db.update(pushSubscriptions).set({ failedAt: new Date() }).where(eq(pushSubscriptions.id, sub.id));
      continue;
    }
    if (status !== null) console.error("push failed", sub.id, `status ${status}`);
    run.failed++;
    // Not sent: the next run tries again.
    await db
      .update(pushSubscriptions)
      .set({ lastSentDay: sub.lastSentDay })
      .where(eq(pushSubscriptions.id, sub.id));
  }
  return run;
}

/** The longest endpoint saved; the push services' are well under it. */
const MAX_ENDPOINT = 1024;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** A subscription as PushSubscription.toJSON() gives it. */
export type SubscriptionInput = { endpoint: string; p256dh: string; auth: string };

/**
 * Whether `endpoint` is a URL a push message may be sent to: https, or http to this machine (the
 * E2E stub). Push services are all https.
 */
export function isPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
}

/** The subscription in `body`, or null when it is not one. */
export function parseSubscription(body: unknown): SubscriptionInput | null {
  if (typeof body !== "object" || body === null) return null;
  const { endpoint, keys } = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (!isPushEndpoint(endpoint) || typeof keys !== "object" || keys === null) return null;
  const { p256dh, auth } = keys;
  const key = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && BASE64URL.test(v);
  if (!key(p256dh, 200) || !key(auth, 100)) return null;
  return { endpoint, p256dh, auth };
}
