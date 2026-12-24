import "server-only";
import { and, asc, count, eq, gte, isNull, lt, ne, or, sql } from "drizzle-orm";
import { generateRequestDetails } from "web-push";
import { articles, events, getDb, picks, pushSubscriptions } from "./db";
import { pickDay } from "./format";

// The morning's 「今朝の N 本」 as Web Push notifications, one article each, sent by the hourly cron
// (/api/cron) to each subscribed browser in up to five slots a day: the first pick in the one from
// 9:00, the second from 12:00, and so on (#286). See 「通知」 in README.md.

const JST_OFFSET_MS = 9 * 3600_000;
const DAY_MS = 86_400_000;
/**
 * The hours (JST) the day's notifications start in, one pick each in `picks.position` order. A slot
 * lasts until the next one starts, the last one until 22:59: Hobby's cron runs late at times, so the
 * first run within a slot sends it. A slot no run fell in is not sent in a later one.
 */
const SLOT_HOURS = [9, 12, 15, 18, 21];
const LAST_HOUR = 22;
/** How long one push service may take to answer. */
const SEND_TIMEOUT_MS = 10_000;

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
export type PushSkip =
  | "no-keys"
  | "outside-hours"
  | "no-subscriptions"
  | "already-sent"
  | "no-picks"
  | "no-more-picks"
  | "opened";

export type PushRun = {
  /** The pick day the run is for. */
  day: string;
  /** Which of the day's notifications the run is for (1 from 9:00 to 5 from 21:00), once inside the hours. */
  slot?: number;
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

/** Which of the day's notifications `at` falls in, 1 to 5, or null outside them (before 9:00, from 23:00). */
function slotAt(at: Date): number | null {
  const hour = jstHour(at);
  if (hour < SLOT_HOURS[0] || hour > LAST_HOUR) return null;
  return SLOT_HOURS.filter((h) => h <= hour).length;
}

/**
 * How long, in seconds, the push service keeps a notification sent at `at` for a phone that is off:
 * until 24:00 JST that day, so that 「今朝の」 never arrives on the next one. An hour at the least,
 * since the last slot ends at 22:59.
 */
function ttlAt(at: Date) {
  const jst = at.getTime() + JST_OFFSET_MS;
  return Math.floor(((Math.floor(jst / DAY_MS) + 1) * DAY_MS - jst) / 1000);
}

/** When pick day `day` starts (6:00 JST), as an instant. */
function dayStart(day: string) {
  return new Date(`${day}T06:00:00+09:00`);
}

/**
 * Whether a person opened article `articleId` on pick day `day`: an `open` of it in `env` without
 * `props.automated` (a headless check or an E2E run marks its events so, see lib/track.ts). `env` is
 * the one this server writes its events in (`production` in production), so another deployment's
 * opens do not count.
 */
async function openedOn(day: string, articleId: number, env = currentEnv()): Promise<boolean> {
  const db = await getDb();
  const start = dayStart(day);
  const [{ n }] = await db
    .select({ n: count() })
    .from(events)
    .where(
      and(
        eq(events.type, "open"),
        eq(events.articleId, articleId),
        eq(events.env, env),
        sql`${events.props}->>'automated' is null`,
        gte(events.createdAt, start),
        lt(events.createdAt, new Date(start.getTime() + DAY_MS)),
      ),
    );
  return n > 0;
}

/** The env /api/activity writes events in. */
function currentEnv() {
  return process.env.VERCEL_ENV ?? "development";
}

/**
 * Slot `slot`'s notification of the picks of `day`: 「今朝の N 本（slot/N）」 with that pick's title,
 * opening the article. "no-picks" when the day has none, "no-more-picks" when it has fewer than `slot`.
 */
async function notificationFor(day: string, slot: number) {
  const db = await getDb();
  const rows = await db
    .select({ id: articles.id, title: articles.title, titleJa: articles.titleJa })
    .from(picks)
    .innerJoin(articles, eq(articles.id, picks.articleId))
    .where(eq(picks.day, day))
    .orderBy(asc(picks.position));
  if (rows.length === 0) return "no-picks";
  const pick = rows[slot - 1];
  if (!pick) return "no-more-picks";
  return {
    articleId: pick.id,
    title: `今朝の ${rows.length} 本（${slot}/${rows.length}）`,
    body: pick.titleJa ?? pick.title,
    // As the article's URL opened directly; `from=push` marks the visit (lib/track.ts).
    url: `/articles/${pick.id}?from=push`,
    // One per slot: a slot's notification does not replace the one before it on screen.
    tag: `picks-${day}-${slot}`,
  };
}

/**
 * Whether `sub` was sent slot `slot` of `day`, or a later one. A row with the day and no slot was
 * sent the day's one notification by the code before #286: it is still sent the day's slots.
 */
function sentAlready(sub: { lastSentDay: string | null; lastSentSlot: number | null }, day: string, slot: number) {
  return sub.lastSentDay === day && sub.lastSentSlot !== null && sub.lastSentSlot >= slot;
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
  ttl: number,
): Promise<number> {
  const details = generateRequestDetails(
    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
    payload,
    { vapidDetails: keys, TTL: ttl },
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
 * One run of the morning notifications, for the hourly cron. Within the hours (9:00-22:59 JST), sends
 * the slot `at` falls in, the pick of that slot, to each subscription that has not had it, when that
 * pick exists and no person has opened its article today; opening the app does not stop the rest of
 * the day's. `at` stands in for now; with `dry` nothing is sent or written, and the answer says what
 * would be. A push service's 404 or 410 marks the subscription as gone for good; any other failure
 * is logged and tried again on the next run, while it is still in the same slot. That includes 403
 * (and 401), which comes for a subscription made with replaced keys but also for a bad signature of
 * ours (a wrong VAPID_SUBJECT, a skewed clock): fixing the setting brings it back on the next run
 * (#276).
 */
export async function sendMorningPush({ at = new Date(), dry = false }: { at?: Date; dry?: boolean } = {}): Promise<PushRun> {
  const day = pickDay(at);
  const keys = vapidKeys();
  if (!keys) return { day, skipped: "no-keys", targets: 0 };
  const slot = slotAt(at);
  if (slot === null) return { day, skipped: "outside-hours", targets: 0 };
  const skip = (skipped: PushSkip): PushRun => ({ day, slot, skipped, targets: 0 });

  const db = await getDb();
  const live = await db
    .select()
    .from(pushSubscriptions)
    .where(isNull(pushSubscriptions.failedAt))
    .orderBy(asc(pushSubscriptions.id));
  if (live.length === 0) return skip("no-subscriptions");
  const due = live.filter((s) => !sentAlready(s, day, slot));
  if (due.length === 0) return skip("already-sent");
  const notification = await notificationFor(day, slot);
  if (typeof notification === "string") return skip(notification);
  if (await openedOn(day, notification.articleId)) return skip("opened");

  const { title, body, url, tag } = notification;
  const run: PushRun = { day, slot, skipped: null, targets: due.length, title, body, url };
  if (dry) return run;

  const payload = JSON.stringify({ title, body, url, tag });
  const ttl = ttlAt(at);
  run.sent = run.gone = run.failed = 0;
  for (const sub of due) {
    // Claimed before sending, so that two runs at once do not both send it.
    const [claimed] = await db
      .update(pushSubscriptions)
      .set({ lastSentDay: day, lastSentSlot: slot })
      .where(
        and(
          eq(pushSubscriptions.id, sub.id),
          or(
            isNull(pushSubscriptions.lastSentDay),
            ne(pushSubscriptions.lastSentDay, day),
            isNull(pushSubscriptions.lastSentSlot),
            lt(pushSubscriptions.lastSentSlot, slot),
          ),
        ),
      )
      .returning({ id: pushSubscriptions.id });
    if (!claimed) continue;
    let status: number | null = null;
    try {
      status = await deliver(sub, payload, keys, ttl);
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
    // Not sent: the next run tries again, if it is still in this slot. Only while the row still
    // holds this run's claim: a later slot's run may have claimed and sent it meanwhile (this
    // send can take up to SEND_TIMEOUT_MS), and putting the row back would send that one again.
    await db
      .update(pushSubscriptions)
      .set({ lastSentDay: sub.lastSentDay, lastSentSlot: sub.lastSentSlot })
      .where(
        and(
          eq(pushSubscriptions.id, sub.id),
          eq(pushSubscriptions.lastSentDay, day),
          eq(pushSubscriptions.lastSentSlot, slot),
        ),
      );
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
