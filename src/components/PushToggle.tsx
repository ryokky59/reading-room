"use client";

import { useEffect, useState } from "react";

// 「通知」 on /feeds: turns the morning's 「今朝の N 本」 notification (lib/push.ts) on and off for this
// browser. What it shows follows the browser: on while it holds a push subscription.

type State = "checking" | "no-keys" | "unsupported" | "denied" | "off" | "on";

const NOTE: Partial<Record<State, string>> = {
  "no-keys": "サーバーに通知の鍵がありません",
  unsupported: "ホーム画面に追加したアプリで開くと使えます",
  denied: "設定アプリで通知を許可してください",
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

async function currentState(): Promise<State> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const registration = await navigator.serviceWorker.ready;
  return (await registration.pushManager.getSubscription()) ? "on" : "off";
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
    currentState().then(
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

  async function toggle() {
    if (!publicKey || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await (state === "on" ? turnOff() : turnOn(publicKey));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const on = state === "on";
  const usable = state === "on" || state === "off";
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
        {note ?? "その日まだアプリを開いていなければ、12 時から 22 時のあいだに 1 日 1 回届きます。"}
      </p>
    </section>
  );
}
