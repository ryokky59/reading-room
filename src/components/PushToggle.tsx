"use client";

import { useEffect, useState } from "react";

// 「通知」 on /feeds: turns the morning's 「今朝の N 本」 notifications (lib/push.ts) on and off for this
// browser. What it shows follows the browser: on while it holds a push subscription made with the
// server's key. One made with another key (the keys were replaced, README 「通知」) is "stale": the
// push service refuses it, so it shows off and asks to be turned on again.

type State = "checking" | "no-keys" | "unsupported" | "denied" | "off" | "on" | "stale";

const NOTE: Partial<Record<State, string>> = {
  "no-keys": "サーバーに通知の鍵がありません",
  unsupported: "ホーム画面に追加したアプリで開くと使えます",
  denied: "設定アプリで通知を許可してください",
  stale: "サーバーの通知の鍵が変わりました。オンにし直してください",
};

/** Whether this browser can take push messages: not Safari on iOS outside a home-screen app. */
function supported() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** The base64url public key as bytes, the form every browser takes for applicationServerKey. */
function keyBytes(base64url: string) {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/**
 * Whether `subscription` was made with `publicKey`. A browser that does not tell its key
 * (no `options.applicationServerKey`) is taken to have the right one.
 */
function sameKey(subscription: PushSubscription, publicKey: string) {
  const held = subscription.options?.applicationServerKey;
  if (!held) return true;
  const a = new Uint8Array(held);
  const b = keyBytes(publicKey);
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function currentState(publicKey: string): Promise<State> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return "off";
  return sameKey(subscription, publicKey) ? "on" : "stale";
}

async function send(method: "POST" | "DELETE", body: unknown) {
  const res = await fetch("/api/push", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`/api/push ${res.status}`);
}

/** `publicKey`: the server's VAPID public key, or null while it has none. */
export function PushToggle({ publicKey }: { publicKey: string | null }) {
  const [state, setState] = useState<State>(publicKey ? "checking" : "no-keys");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!publicKey) return;
    let live = true;
    currentState(publicKey).then(
      (next) => live && setState(next),
      () => live && setState("off"),
    );
    return () => {
      live = false;
    };
  }, [publicKey]);

  async function turnOn(key: string) {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      setState(permission === "denied" ? "denied" : "off");
      return;
    }
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes(key),
    });
    try {
      await send("POST", subscription.toJSON());
    } catch (err) {
      // Not saved, so nothing would be sent to it: the browser lets it go too, and stays off.
      await subscription.unsubscribe().catch(() => {});
      throw err;
    }
    setState("on");
  }

  async function turnOff() {
    const registration = await navigator.serviceWorker.ready;
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      // The row goes first: if that fails, the subscription is kept and it stays on.
      await send("DELETE", { endpoint: subscription.endpoint });
      await subscription.unsubscribe();
    }
    setState("off");
  }

  /**
   * From "stale": the old subscription's row and the subscription go first, since the browser will
   * not subscribe with a new key while one with another key is held (InvalidStateError). If the row
   * cannot be deleted, both are kept and it stays stale.
   */
  async function renew(key: string) {
    const registration = await navigator.serviceWorker.ready;
    const old = await registration.pushManager.getSubscription();
    if (old) {
      await send("DELETE", { endpoint: old.endpoint });
      await old.unsubscribe();
    }
    setState("off");
    await turnOn(key);
  }

  async function toggle() {
    if (!publicKey || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await (state === "on" ? turnOff() : state === "stale" ? renew(publicKey) : turnOn(publicKey));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const on = state === "on";
  const usable = state === "on" || state === "off" || state === "stale";
  const note = NOTE[state];
  return (
    <section aria-label="通知" className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4">
      <h2 className="text-sm font-medium">通知</h2>
      <div className="flex items-center gap-3">
        <p id="push-label" className="min-w-0 flex-1 text-sm">
          今朝の 5 本を通知する
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby="push-label"
          disabled={!usable || busy}
          onClick={() => void toggle()}
          className={`pressable shrink-0 rounded-full border px-4 py-1.5 text-sm disabled:opacity-50 ${
            on ? "border-accent bg-accent text-white" : "border-line"
          }`}
        >
          {on ? "オン" : "オフ"}
        </button>
      </div>
      {failed && (
        <p role="alert" className="text-sm text-accent">
          保存できませんでした。もう一度押してください
        </p>
      )}
      <p className="text-xs text-muted">
        {note ?? "9 時・12 時・15 時・18 時・21 時ごろに 1 本ずつ、1 日 5 回届きます。すでに開いた記事の回は届きません。"}
      </p>
    </section>
  );
}
