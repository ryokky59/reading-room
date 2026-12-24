"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { listScreenOf } from "@/components/InboxShell";
import { articleIdOf, noteScreen, screenOf, watchVisits } from "@/lib/track";

/**
 * Follows the screen for the activity log (lib/track.ts) and sends `open` for each article
 * opened, and `visit` on loading the page and on coming back to it (watchVisits). In the root
 * layout, so it also sees the 読了 and フィード screens an article may be opened from. Keyed on
 * the article id, not the URL: a chip or 「もっと見る」 beside the article changes only the URL.
 */
export function ActivityLog() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const screen = screenOf(pathname, params);
  const list = listScreenOf(params);
  const articleId = articleIdOf(pathname);
  // Before noteScreen, so a page loaded on an article sends `visit` before its `open`, and a load
  // from the notification (`from=push`) marks that `open` as `push`.
  useEffect(() => watchVisits(), []);
  useEffect(() => noteScreen(screen, articleId, list), [screen, articleId, list]);
  // `from` (`from=push` from the morning's notification) is said once, by the load's visit above
  // (and its article's open); the URL then drops it, so a reload or a shared URL does not say it
  // again.
  const from = params.get("from");
  useEffect(() => {
    if (from === null) return;
    const rest = new URLSearchParams(params);
    rest.delete("from");
    router.replace(`${pathname}${rest.size ? `?${rest}` : ""}`, { scroll: false });
  }, [from, params, pathname, router]);
  return null;
}
