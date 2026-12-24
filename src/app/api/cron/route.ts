import { fetchAllFeeds } from "@/lib/feeds";
import { ensurePicks } from "@/lib/picks";
import { sendMorningPush } from "@/lib/push";

export const maxDuration = 300;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Called every hour by Vercel Cron (see vercel.json), which sends CRON_SECRET as a bearer token.
 * Each run first makes sure the morning picks of the day are chosen (lib/picks.ts), then sends
 * the notification of one of them if one is due in this hour (lib/push.ts), then fetches the
 * feeds. Both go first so that a run that fetches until maxDuration still does them; a failure in
 * either is logged and the run goes on.
 *
 * `?only=picks` runs just the picks and answers with them, for tests and for choosing a day again
 * by hand; `day=YYYY-MM-DD` chooses for that day instead of the current one. It sends nothing.
 *
 * `?only=push` runs just the notification and answers with what it did (PushRun), for tests and
 * for looking by hand: `at=<ISO time>` stands in for now, and `dry=1` sends and writes nothing.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const params = new URL(request.url).searchParams;
  const day = params.get("day") ?? undefined;
  if (day !== undefined && !DAY.test(day)) return Response.json({ error: "bad day" }, { status: 400 });
  if (params.get("only") === "picks") {
    try {
      return Response.json({ picks: await ensurePicks(day) });
    } catch (err) {
      console.error("picks failed", err);
      return Response.json({ error: "picks failed" }, { status: 500 });
    }
  }
  if (params.get("only") === "push") {
    const at = params.has("at") ? new Date(params.get("at")!) : new Date();
    if (Number.isNaN(at.getTime())) return Response.json({ error: "bad at" }, { status: 400 });
    try {
      return Response.json(await sendMorningPush({ at, dry: params.get("dry") === "1" }));
    } catch (err) {
      console.error("push failed", err);
      return Response.json({ error: "push failed" }, { status: 500 });
    }
  }
  try {
    await ensurePicks(day);
  } catch (err) {
    console.error("picks failed", err);
  }
  try {
    await sendMorningPush();
  } catch (err) {
    console.error("push failed", err);
  }
  return Response.json(await fetchAllFeeds());
}
