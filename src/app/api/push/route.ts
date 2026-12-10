import { eq } from "drizzle-orm";
import { getDb, pushSubscriptions } from "@/lib/db";
import { isPushEndpoint, parseSubscription, vapidKeys } from "@/lib/push";

/** The longest body read; a subscription is a few hundred bytes. */
const MAX_BYTES = 4096;

/** The body as JSON, or undefined when it is too long or not JSON. */
async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// POST a browser's PushSubscription (its toJSON()) from 「通知」 on /feeds: saved, or its keys
// renewed and sent to again if it was there already. 204 once saved, 400 for anything that is not a
// subscription, 503 while the server has no VAPID keys (nothing would be sent to it).
export async function POST(request: Request) {
  if (!vapidKeys()) return Response.json({ error: "no-keys" }, { status: 503 });
  const sub = parseSubscription(await readJson(request));
  if (!sub) return Response.json({ error: "bad subscription" }, { status: 400 });
  const db = await getDb();
  await db
    .insert(pushSubscriptions)
    .values(sub)
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { p256dh: sub.p256dh, auth: sub.auth, failedAt: null },
    });
  return new Response(null, { status: 204 });
}

// DELETE `{ endpoint }` when 「通知」 is turned off: the row goes. 204 also when there was none.
export async function DELETE(request: Request) {
  const body = await readJson(request);
  const endpoint = typeof body === "object" && body !== null ? (body as { endpoint?: unknown }).endpoint : undefined;
  if (!isPushEndpoint(endpoint)) return Response.json({ error: "bad endpoint" }, { status: 400 });
  const db = await getDb();
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
  return new Response(null, { status: 204 });
}
