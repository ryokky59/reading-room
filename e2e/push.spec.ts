import { createDecipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { pickDay } from "../src/lib/format";
import { CRON_SECRET, PUSH_KEYS, STUB_PORT } from "./env";
import { expect, resetAfterThis, setPushKeys, test, type Page, type Request } from "./test";

// The morning's 「今朝の N 本」 notifications, one pick each in five slots a day (#274, #286,
// src/lib/push.ts). The app runs without VAPID keys everywhere else, as Preview does; the tests that
// need keys restart it with the test pair (PUSH_KEYS in e2e/env.ts) and from the seed, whose picks
// are the 5 「今朝の N 本目」 of the pick day it was made in, and 3 of them on 2000-06-02
// (e2e/seed.mts). The push service is e2e/stub.mts: `/push/<status>/<name>` answers with that
// status and keeps what it was sent.

const TITLES = ["今朝の 1 本目", "今朝の 2 本目", "今朝の 3 本目", "今朝の 4 本目", "今朝の 5 本目"];
const auth = { authorization: `Bearer ${CRON_SECRET}` };
/** The slots of a day: which pick each sends, and the first and last minute it is sent in (JST). */
const SLOTS = [
  { n: 1, from: "09:00", to: "11:59" },
  { n: 2, from: "12:00", to: "14:59" },
  { n: 3, from: "15:00", to: "17:59" },
  { n: 4, from: "18:00", to: "20:59" },
  { n: 5, from: "21:00", to: "22:59" },
];
/** The title of slot `n` on a day of `total` picks. */
const titleOf = (n: number, total = 5) => `今朝の ${total} 本（${n}/${total}）`;
/** Where a notification opens: its article. */
const ARTICLE_URL = /^\/articles\/(\d+)\?from=push$/;
const idOf = (url: string) => Number(ARTICLE_URL.exec(url)![1]);
/** The article id in the page's URL. */
const openId = (page: Page) => Number(/\/articles\/(\d+)/.exec(page.url())![1]);

const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const pushSection = (page: Page) => page.getByRole("region", { name: "通知", exact: true });
const toggle = (page: Page) => pushSection(page).getByRole("switch", { name: "今朝の 5 本を通知する" });
const failed = (page: Page) => pushSection(page).getByRole("alert").filter({ hasText: "保存できませんでした" });
const overflowsX = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

/** The pick day now, and a time on it in JST. */
const today = () => pickDay(new Date());
const jst = (day: string, time: string) => `${day}T${time}:00+09:00`;

/** Runs the notification once, as the hourly cron would at `at`. */
async function runPush(page: Page, at: string, dry = true) {
  const res = await page.request.get(`/api/cron?only=push&at=${encodeURIComponent(at)}${dry ? "&dry=1" : ""}`, {
    headers: auth,
  });
  expect(res.status()).toBe(200);
  return res.json();
}

/**
 * A browser's push subscription to the stub, with keys the test can decrypt with. The stub answers
 * its sends with `status`, or with "hold" only when the test releases each (release below).
 */
function subscription(status: number | "hold", name = `${status}-${randomBytes(6).toString("hex")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const secret = randomBytes(16);
  return {
    name,
    ecdh,
    secret,
    json: {
      endpoint: `http://127.0.0.1:${STUB_PORT}/push/${status}/${name}`,
      expirationTime: null,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: secret.toString("base64url") },
    },
  };
}
type Subscription = ReturnType<typeof subscription>;

/** What the stub was sent for `sub`, oldest first. */
async function received(page: Page, sub: Subscription) {
  const res = await page.request.get(`http://127.0.0.1:${STUB_PORT}/push/received/${sub.name}`);
  return (await res.json()) as { headers: Record<string, string>; body: string }[];
}

/** Answers the `i`-th send (from 0) to a "hold" subscription with `status`. */
async function release(page: Page, sub: Subscription, i: number, status: number) {
  const res = await page.request.post(`http://127.0.0.1:${STUB_PORT}/push/release/${sub.name}/${i}/${status}`);
  expect(res.status()).toBe(204);
}

const hmac = (key: Buffer, ...data: Buffer[]) => {
  const h = createHmac("sha256", key);
  for (const d of data) h.update(d);
  return h.digest();
};

/** Decrypts an aes128gcm push message (RFC 8291) the way the browser holding `sub` would. */
function decrypt(sub: Subscription, base64: string) {
  const body = Buffer.from(base64, "base64");
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const serverKey = body.subarray(21, 21 + idlen);
  const cipher = body.subarray(21 + idlen);
  const shared = sub.ecdh.computeSecret(serverKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), sub.ecdh.getPublicKey(), serverKey]);
  const ikm = hmac(hmac(sub.secret, shared), info, Buffer.from([1]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(cipher.subarray(cipher.length - 16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, cipher.length - 16)), decipher.final()]);
  // The last record ends with the delimiter 2, then padding.
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString("utf8"));
}

const device = { sessionId: "e2e-push", device: "phone", layout: "single", vw: 390, vh: 844, standalone: true };
/** A `visit` as /api/activity takes it, from a person unless `automated`. */
const visit = (automated: boolean) => ({
  ...device,
  type: "visit",
  screen: "board",
  props: automated ? { via: "load", nav: "navigate", automated: true } : { via: "load", nav: "navigate" },
});
/** An `open` of article `articleId` as /api/activity takes it, from a person (no props) unless `automated`. */
const open = (articleId: number, automated: boolean) => ({
  ...device,
  type: "open",
  screen: "article",
  articleId,
  source: "direct",
  viewId: "e2e-push-view",
  ...(automated && { props: { automated: true } }),
});
const isActivity = (r: Request, type: string) =>
  r.method() === "POST" && new URL(r.url()).pathname === "/api/activity" && JSON.parse(r.postData() ?? "{}").type === type;
const isVisit = (r: Request) => isActivity(r, "visit");

// Headless Chromium cannot press a notification: public/sw.js runs in a vm with a fake `self`, and
// the test waits for what its notificationclick handler gave event.waitUntil (#276).
const ORIGIN = "https://reading-room.test";
const SW = readFileSync(resolve(__dirname, "../public/sw.js"), "utf8");

type Window = { navigate?: (url: string) => Promise<unknown>; focus: () => Promise<unknown> };

/** Loads sw.js with `windows` open and returns a function that presses a notification. */
function worker(windows: Window[]) {
  const listeners = new Map<string, (event: unknown) => void>();
  const opened: string[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => {
        opened.push(url);
        return null;
      },
      claim: async () => {},
    },
    registration: {},
    skipWaiting: () => {},
  };
  runInContext(SW, createContext({ self, URL, console }));
  const click = async (data: unknown) => {
    let done: Promise<unknown> = Promise.resolve();
    let closed = 0;
    listeners.get("notificationclick")!({
      notification: { data, close: () => closed++ },
      waitUntil: (p: Promise<unknown>) => (done = p),
    });
    await done;
    expect(closed).toBe(1);
  };
  return { click, opened };
}

/** A window that counts its navigate and focus, and keeps the URLs it was navigated to; `navigate` gives what `answer` says. */
function window(answer: "self" | "null" | "reject" | "none") {
  const calls = { navigate: 0, focus: 0 };
  const urls: string[] = [];
  const win: Window = {
    focus: async () => {
      calls.focus++;
      return win;
    },
  };
  if (answer !== "none") {
    win.navigate = async (url) => {
      calls.navigate++;
      urls.push(url);
      if (answer === "reject") throw new TypeError("not controlled");
      return answer === "self" ? win : null;
    };
  }
  return { win, calls, urls };
}

test.describe("鍵なし", () => {
  test("フィードの「通知」に「サーバーに通知の鍵がありません」と出てオンにできない。スマホ縦・横と PC で横にはみ出さない", async ({ page }) => {
    for (const viewport of [
      { width: 390, height: 844 },
      { width: 844, height: 390 },
      { width: 1280, height: 800 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto("/feeds");
      await expect(pushSection(page)).toContainText("サーバーに通知の鍵がありません");
      await expect(toggle(page)).toBeVisible();
      await expect(toggle(page)).toBeDisabled();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      expect(await overflowsX(page)).toBe(false);
    }
  });

  test("/api/cron?only=push は no-keys を返し、/api/push は購読を保存しない (503)", async ({ page }) => {
    expect(await runPush(page, jst(today(), "12:30"))).toEqual({ day: today(), skipped: "no-keys", targets: 0 });
    const res = await page.request.post("/api/push", { data: subscription(201).json });
    expect(res.status()).toBe(503);
    expect((await page.request.get("/api/cron?only=push&at=x", { headers: auth })).status()).toBe(400);
    expect((await page.request.get("/api/cron?only=push")).status()).toBe(401);
  });
});

test.describe("ボードを開く (/?from=push、読めない通知の行き先)", () => {
  test("visit の props.from が push になり、URL から from が消える。再読み込み・戻る・進むで from の付いた visit は増えない", async ({ page }) => {
    const sent: Record<string, unknown>[] = [];
    page.on("request", (r) => {
      if (isVisit(r)) sent.push(JSON.parse(r.postData()!));
    });
    await page.goto("/feeds");
    await expect.poll(() => sent.length).toBe(1);

    const fromPush = page.waitForRequest(isVisit);
    await page.goto("/?from=push");
    expect(JSON.parse((await fromPush).postData()!)).toMatchObject({
      screen: "board",
      props: { via: "load", nav: "navigate", from: "push" },
    });
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("region", { name: "今朝の 5 本", exact: true })).toBeVisible();

    const reloaded = page.waitForRequest(isVisit);
    await page.reload();
    expect(JSON.parse((await reloaded).postData()!).props).toEqual({ via: "load", nav: "reload", automated: true });
    await expect(page).toHaveURL("/");

    await page.goBack();
    await expect(page).toHaveURL("/feeds");
    await page.goForward();
    await expect(page).toHaveURL("/");
    await new Promise((r) => setTimeout(r, 500));
    expect(sent.filter((e) => (e.props as Record<string, unknown>).from === "push")).toHaveLength(1);
  });

  test("読み込み直さずにボードの列の行から開いた記事の open は board で、push にならない", async ({ page }) => {
    // A row of its own (e2e/seed.mts): opening it takes it off the Board.
    const title = "E2E 通知の後の列 1";
    const visitSent = page.waitForRequest(isVisit);
    await page.goto("/?from=push");
    expect(JSON.parse((await visitSent).postData()!).props).toMatchObject({ from: "push" });
    await expect(page).toHaveURL("/");

    const opening = page.waitForRequest((r) => isActivity(r, "open"));
    await page
      .getByRole("region", { name: "E2E 通知の後の列", exact: true })
      .getByRole("link", { name: new RegExp(title) })
      .click();
    await expect(heading(page)).toHaveText(title);
    expect(JSON.parse((await opening).postData()!)).toMatchObject({ articleId: openId(page), source: "board" });
  });

  test("スマホ: ホーム画面アプリで開いてもボードの先頭に 5 本が出て、URL から from が消える @mobile", async ({ page }) => {
    const visitSent = page.waitForRequest(isVisit);
    await page.goto("/?from=push");
    expect(JSON.parse((await visitSent).postData()!).props).toMatchObject({ from: "push" });
    await expect(page).toHaveURL("/");
    await expect(page.getByRole("region", { name: "今朝の 5 本", exact: true }).getByRole("listitem")).toHaveCount(5);
  });
});

test.describe("通知を押す (public/sw.js の notificationclick)", () => {
  const PUSH_URL = { url: "/?from=push" };

  test("窓が無ければ <origin>/?from=push を新しく開く", async () => {
    const { click, opened } = worker([]);
    await click(PUSH_URL);
    expect(opened).toEqual([`${ORIGIN}/?from=push`]);
  });

  test("navigate の無い窓しか無ければ、止まらずに新しく開く", async () => {
    const { win, calls } = window("none");
    const { click, opened } = worker([win]);
    await click(PUSH_URL);
    expect(opened).toEqual([`${ORIGIN}/?from=push`]);
    expect(calls.focus).toBe(0);
  });

  for (const answer of ["reject", "null"] as const) {
    test(`navigate が ${answer === "reject" ? "失敗する" : "null を返す"}窓なら新しく開く`, async () => {
      const { win, calls } = window(answer);
      const { click, opened } = worker([win]);
      await click(PUSH_URL);
      expect(opened).toEqual([`${ORIGIN}/?from=push`]);
      expect(calls).toEqual({ navigate: 1, focus: 0 });
    });
  }

  test("navigate が窓を返せばその窓を前に出し、新しく開かない。2 回押しても同じ", async () => {
    const { win, calls } = window("self");
    const { click, opened } = worker([win]);
    await click(PUSH_URL);
    expect(calls).toEqual({ navigate: 1, focus: 1 });
    await click(PUSH_URL);
    expect(calls).toEqual({ navigate: 2, focus: 2 });
    expect(opened).toEqual([]);
  });

  test("別の origin の url は <origin>/?from=push に変える", async () => {
    const { click, opened } = worker([]);
    await click({ url: "https://example.com/" });
    expect(opened).toEqual([`${ORIGIN}/?from=push`]);
  });

  test("記事の url (/articles/<id>?from=push) は、窓が無ければ新しく、窓があればその窓でその記事を開く", async () => {
    const article = { url: "/articles/12?from=push" };
    const none = worker([]);
    await none.click(article);
    expect(none.opened).toEqual([`${ORIGIN}/articles/12?from=push`]);

    const { win, calls, urls } = window("self");
    const open = worker([win]);
    await open.click(article);
    expect(urls).toEqual([`${ORIGIN}/articles/12?from=push`]);
    expect(calls).toEqual({ navigate: 1, focus: 1 });
    expect(open.opened).toEqual([]);
  });
});

test.describe("鍵あり", () => {
  // Subscriptions a test saved, deleted after it so the next one starts with none.
  const saved: Subscription[] = [];

  async function save(page: Page, sub: Subscription) {
    const res = await page.request.post("/api/push", { data: sub.json });
    expect(res.status()).toBe(204);
    saved.push(sub);
  }

  test.beforeAll(async () => {
    await setPushKeys(true);
  });

  test.afterAll(async () => {
    await setPushKeys(false);
  });

  test.afterEach(async ({ request }) => {
    for (const sub of saved.splice(0)) {
      expect((await request.delete("/api/push", { data: { endpoint: sub.json.endpoint } })).status()).toBe(204);
    }
  });

  test("POST /api/push で保存した購読に、今日の 12:30 なら「今朝の 5 本（2/5）」と 2 本目の題名と記事の URL を送る (dry は何も変えない)", async ({ page }) => {
    await save(page, subscription(201));
    const expected = {
      day: today(),
      slot: 2,
      skipped: null,
      targets: 1,
      title: titleOf(2),
      body: TITLES[1],
      url: expect.stringMatching(ARTICLE_URL),
    };
    expect(await runPush(page, jst(today(), "12:30"))).toEqual(expected);
    // dry sends nothing and leaves last_sent_day and last_sent_slot: the same again.
    expect(await runPush(page, jst(today(), "12:30"))).toEqual(expected);
    expect(await received(page, saved[0])).toHaveLength(0);

    // The same endpoint again is the same subscription.
    await save(page, saved[0]);
    expect((await runPush(page, jst(today(), "14:59"))).targets).toBe(1);
  });

  test("POST /api/push は購読でないもの・https でも手元でもない endpoint を 400 で断る", async ({ page }) => {
    const sub = subscription(201).json;
    for (const bad of [
      {},
      { ...sub, endpoint: "not a url" },
      { ...sub, endpoint: "http://push.example.com/abc" },
      { ...sub, endpoint: "ftp://127.0.0.1/abc" },
      { ...sub, keys: { p256dh: sub.keys.p256dh } },
      { ...sub, keys: { ...sub.keys, auth: "not base64!" } },
    ]) {
      expect((await page.request.post("/api/push", { data: bad })).status()).toBe(400);
    }
    expect((await page.request.post("/api/push", { data: "not json" })).status()).toBe(400);
    expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: "no-subscriptions", targets: 0 });
  });

  test("9・12・15・18・21 時台はそれぞれ 1〜5 本目の題名と「（n/5）」、8:59 と 23:00 は outside-hours、picks の無い日は no-picks、購読が無ければ no-subscriptions", async ({ page }) => {
    expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ slot: 2, skipped: "no-subscriptions", targets: 0 });
    await save(page, subscription(201));
    const ids = new Set<number>();
    for (const { n, from, to } of SLOTS) {
      for (const time of [from, to]) {
        const run = await runPush(page, jst(today(), time));
        expect(run, `${time}`).toEqual({
          day: today(),
          slot: n,
          skipped: null,
          targets: 1,
          title: titleOf(n),
          body: TITLES[n - 1],
          url: expect.stringMatching(ARTICLE_URL),
        });
        ids.add(idOf(run.url));
      }
    }
    // Each slot opens its own article.
    expect(ids.size).toBe(5);
    expect(await runPush(page, jst(today(), "08:59"))).toEqual({ day: today(), skipped: "outside-hours", targets: 0 });
    expect(await runPush(page, jst(today(), "23:00"))).toEqual({ day: today(), skipped: "outside-hours", targets: 0 });
    expect(await runPush(page, jst("2000-06-01", "12:30"))).toEqual({ day: "2000-06-01", slot: 2, skipped: "no-picks", targets: 0 });
    expect(await received(page, saved[0])).toHaveLength(0);
  });

  test("アプリを開いた (人の visit がある) 日も送る。その回の記事を人が開いていれば opened で送らず、テストのブラウザの open は数えない。次の回は送る", async ({ page }, testInfo) => {
    const sub = subscription(201);
    await save(page, sub);
    // The env the server writes events in is the one the check reads (production in production).
    expect((await page.request.post("/api/activity", { data: JSON.stringify(visit(false)) })).status()).toBe(204);
    const run = await runPush(page, jst(today(), "12:30"));
    expect(run).toMatchObject({ slot: 2, skipped: null, targets: 1, body: TITLES[1] });
    const id = idOf(run.url);

    // This browser is a program: its open of the slot's article is marked so, and does not count.
    const opened = page.waitForRequest((r) => isActivity(r, "open"));
    const stored = page.waitForResponse((r) => isActivity(r.request(), "open"));
    await page.goto(`/articles/${id}`);
    expect(JSON.parse((await opened).postData()!)).toMatchObject({ articleId: id, props: { automated: true } });
    expect((await stored).status()).toBe(204);
    expect((await page.request.post("/api/activity", { data: JSON.stringify(open(id, true)) })).status()).toBe(204);
    expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ slot: 2, skipped: null, targets: 1 });

    // A person's open of it: this slot is not sent, not even for real, and says why.
    expect((await page.request.post("/api/activity", { data: JSON.stringify(open(id, false)) })).status()).toBe(204);
    expect(await runPush(page, jst(today(), "12:30"))).toEqual({ day: today(), slot: 2, skipped: "opened", targets: 0 });
    expect(await runPush(page, jst(today(), "14:59"), false)).toEqual({ day: today(), slot: 2, skipped: "opened", targets: 0 });
    expect(await received(page, sub)).toHaveLength(0);

    // The next slot is another article: it is sent.
    expect(await runPush(page, jst(today(), "15:30"), false)).toMatchObject({ slot: 3, skipped: null, body: TITLES[2], sent: 1 });
    const got = await received(page, sub);
    expect(got).toHaveLength(1);
    expect(decrypt(sub, got[0].body)).toMatchObject({ title: titleOf(3), body: TITLES[2] });
    // The person's events stay: the tests after this start from the seed.
    resetAfterThis(testInfo.titlePath.join(" > "));
  });

  test("送ると暗号化した題・本文・記事の URL・回ごとの tag が届き、TTL はその日の 24 時まで。同じ回にもう一度呼ぶと already-sent", async ({ page }) => {
    const sub = subscription(201);
    await save(page, sub);
    expect(await runPush(page, jst(today(), "15:30"), false)).toEqual({
      day: today(),
      slot: 3,
      skipped: null,
      targets: 1,
      title: titleOf(3),
      body: TITLES[2],
      url: expect.stringMatching(ARTICLE_URL),
      sent: 1,
      gone: 0,
      failed: 0,
    });
    const got = await received(page, sub);
    expect(got).toHaveLength(1);
    expect(got[0].headers["content-encoding"]).toBe("aes128gcm");
    expect(got[0].headers.authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${PUSH_KEYS.VAPID_PUBLIC_KEY}$`));
    // From 15:30 to 24:00.
    expect(Number(got[0].headers.ttl)).toBe(8.5 * 3600);
    expect(decrypt(sub, got[0].body)).toEqual({
      title: titleOf(3),
      body: TITLES[2],
      url: expect.stringMatching(ARTICLE_URL),
      tag: `picks-${today()}-3`,
    });

    expect(await runPush(page, jst(today(), "16:30"), false)).toEqual({ day: today(), slot: 3, skipped: "already-sent", targets: 0 });
    expect(await runPush(page, jst(today(), "17:59"))).toMatchObject({ skipped: "already-sent", targets: 0 });
    expect(await received(page, sub)).toHaveLength(1);
  });

  test("1 日通して 9・12・15・18・21 時台に 1 本ずつ 5 回送り、同じ回の 2 度目は送らない", async ({ page }) => {
    const sub = subscription(201);
    await save(page, sub);
    for (const { n, from, to } of SLOTS) {
      expect(await runPush(page, jst(today(), from), false), from).toMatchObject({ slot: n, skipped: null, sent: 1 });
      expect(await runPush(page, jst(today(), to), false), to).toMatchObject({ slot: n, skipped: "already-sent", targets: 0 });
    }
    expect(await runPush(page, jst(today(), "23:00"), false)).toMatchObject({ skipped: "outside-hours" });
    const got = await received(page, sub);
    expect(got.map((m) => decrypt(sub, m.body))).toEqual(
      SLOTS.map(({ n }) => ({
        title: titleOf(n),
        body: TITLES[n - 1],
        url: expect.stringMatching(ARTICLE_URL),
        tag: `picks-${today()}-${n}`,
      })),
    );
    // Each slot's lasts until 24:00 of the day: from 9:00 15 hours, from 21:00 3.
    expect(got.map((m) => Number(m.headers.ttl))).toEqual([15, 12, 9, 6, 3].map((h) => h * 3600));
  });

  test("前の回の送信が終わる前に次の回が送り終え、その後で前の回が失敗しても、次の回をもう一度は送らない", async ({ page }) => {
    const sub = subscription("hold");
    await save(page, sub);
    // Slot 1's send waits at the push service while slot 2's run claims the row and sends.
    const first = runPush(page, jst(today(), "09:30"), false);
    await expect.poll(async () => (await received(page, sub)).length).toBe(1);
    const second = runPush(page, jst(today(), "12:30"), false);
    await expect.poll(async () => (await received(page, sub)).length).toBe(2);
    await release(page, sub, 1, 201);
    expect(await second).toMatchObject({ slot: 2, targets: 1, sent: 1, failed: 0 });
    await release(page, sub, 0, 500);
    expect(await first).toMatchObject({ slot: 1, targets: 1, sent: 0, failed: 1 });
    // Slot 1's failure leaves slot 2's claim as it was.
    expect(await runPush(page, jst(today(), "13:30"), false)).toEqual({ day: today(), slot: 2, skipped: "already-sent", targets: 0 });
    const got = await received(page, sub);
    expect(got.map((m) => decrypt(sub, m.body).title)).toEqual([titleOf(1), titleOf(2)]);
  });

  test("12 時の回を逃して 15 時に呼ぶと 3 本目だけを送る", async ({ page }) => {
    const sub = subscription(201);
    await save(page, sub);
    expect(await runPush(page, jst(today(), "09:30"), false)).toMatchObject({ slot: 1, sent: 1 });
    // No run between 12:00 and 14:59.
    expect(await runPush(page, jst(today(), "15:10"), false)).toMatchObject({ slot: 3, body: TITLES[2], sent: 1 });
    expect(await runPush(page, jst(today(), "16:10"), false)).toMatchObject({ slot: 3, skipped: "already-sent" });
    const got = await received(page, sub);
    expect(got.map((m) => decrypt(sub, m.body).body)).toEqual([TITLES[0], TITLES[2]]);
  });

  test("3 本しか無い日は 3 回で終わり、4 回目と 5 回目は no-more-picks", async ({ page }) => {
    const sub = subscription(201);
    await save(page, sub);
    const day = "2000-06-02";
    for (const { n, from } of SLOTS.slice(0, 3)) {
      expect(await runPush(page, jst(day, from), false)).toMatchObject({ day, slot: n, title: titleOf(n, 3), body: TITLES[n - 1], sent: 1 });
    }
    for (const { n, from, to } of SLOTS.slice(3)) {
      for (const time of [from, to]) {
        expect(await runPush(page, jst(day, time), false)).toEqual({ day, slot: n, skipped: "no-more-picks", targets: 0 });
      }
    }
    const got = await received(page, sub);
    expect(got.map((m) => decrypt(sub, m.body).title)).toEqual([titleOf(1, 3), titleOf(2, 3), titleOf(3, 3)]);
  });

  test("送信が 410 を返した購読には failed_at が入り、次の cron は no-subscriptions。オンにし直すと送る先に戻る(同じ回は already-sent、次の回は送る)", async ({ page }) => {
    const sub = subscription(410);
    await save(page, sub);
    expect(await runPush(page, jst(today(), "12:30"), false)).toMatchObject({ targets: 1, sent: 0, gone: 1, failed: 0 });
    expect(await received(page, sub)).toHaveLength(1);
    expect(await runPush(page, jst(today(), "13:30"), false)).toMatchObject({ skipped: "no-subscriptions", targets: 0 });
    expect(await runPush(page, jst(today(), "15:30"), false)).toMatchObject({ skipped: "no-subscriptions", targets: 0 });
    expect(await received(page, sub)).toHaveLength(1);
    // Saved again (the owner turned it on again): it is a target again, and this slot's was sent already.
    await save(page, sub);
    expect(await runPush(page, jst(today(), "14:30"))).toMatchObject({ slot: 2, skipped: "already-sent" });
    expect(await runPush(page, jst(today(), "15:30"))).toMatchObject({ slot: 3, skipped: null, targets: 1 });
  });

  // 403 is what a push service answers for a subscription made with replaced keys, and also for a
  // bad signature of ours: tried again, so that fixing the setting brings it back (#276).
  for (const status of [500, 403]) {
    test(`送信がほかの理由で失敗した購読には、同じ回の時間内の次の cron でもう一度送り、次の回では次の 1 本を送る (${status})`, async ({ page }) => {
      const sub = subscription(status);
      await save(page, sub);
      expect(await runPush(page, jst(today(), "12:30"), false)).toMatchObject({ slot: 2, targets: 1, sent: 0, gone: 0, failed: 1 });
      expect(await runPush(page, jst(today(), "14:59"), false)).toMatchObject({ slot: 2, targets: 1, sent: 0, gone: 0, failed: 1 });
      expect(await runPush(page, jst(today(), "15:00"), false)).toMatchObject({ slot: 3, targets: 1, sent: 0, gone: 0, failed: 1 });
      const got = await received(page, sub);
      expect(got.map((m) => decrypt(sub, m.body).title)).toEqual([titleOf(2), titleOf(2), titleOf(3)]);
    });
  }

  test.describe("通知を押すと記事が開く", () => {
    const PHONE = { width: 390, height: 844 };
    for (const viewport of [PHONE, { width: 1000, height: 800 }, { width: 1280, height: 800 }]) {
      test(`その記事が出て open の source と visit の props.from が push になり、URL から from が消える。再読み込みの open は direct で、再読み込み・戻る・進むで push は増えず、次の回の通知の記事でまた push になる (${viewport.width}×${viewport.height})`, async ({ page }) => {
        const sub = subscription(201);
        await save(page, sub);
        expect(await runPush(page, jst(today(), "15:30"), false)).toMatchObject({ slot: 3, sent: 1 });
        const [message] = await received(page, sub);
        const payload = decrypt(sub, message.body);
        // The worker opens what the notification says, as a new window of the app.
        const { click, opened } = worker([]);
        await click(payload);
        expect(opened).toEqual([`${ORIGIN}${payload.url}`]);
        const id = idOf(payload.url);

        await page.setViewportSize(viewport);
        const sent: Record<string, unknown>[] = [];
        const opens: Record<string, unknown>[] = [];
        page.on("request", (r) => {
          if (isVisit(r)) sent.push(JSON.parse(r.postData()!));
          if (isActivity(r, "open")) opens.push(JSON.parse(r.postData()!));
        });
        const fromPushVisits = () => sent.filter((e) => (e.props as Record<string, unknown>).from === "push");
        const pushOpens = () => opens.filter((e) => e.source === "push");
        await page.goto("/feeds");
        await expect.poll(() => sent.length).toBe(1);

        const fromPush = page.waitForRequest(isVisit);
        const opening = page.waitForRequest((r) => isActivity(r, "open"));
        await page.goto(new URL(opened[0]).pathname + new URL(opened[0]).search);
        expect(JSON.parse((await fromPush).postData()!)).toMatchObject({
          screen: "article",
          props: { via: "load", nav: "navigate", from: "push" },
        });
        // Opened from the notification (README 「行動ログ」).
        expect(JSON.parse((await opening).postData()!)).toMatchObject({ articleId: id, source: "push" });
        await expect(heading(page)).toHaveText(TITLES[2]);
        await expect(page).toHaveURL(`/articles/${id}`);

        // A reload is opened directly, as any article URL.
        const reloaded = page.waitForRequest(isVisit);
        const reopening = page.waitForRequest((r) => isActivity(r, "open"));
        await page.reload();
        expect(JSON.parse((await reloaded).postData()!).props).toEqual({ via: "load", nav: "reload", automated: true });
        expect(JSON.parse((await reopening).postData()!)).toMatchObject({ articleId: id, source: "direct" });
        await expect(heading(page)).toHaveText(TITLES[2]);
        await expect(page).toHaveURL(`/articles/${id}`);

        // Back and forward may send an open or none (the back/forward cache): never another push.
        await page.goBack();
        await expect(page).toHaveURL("/feeds");
        await page.goForward();
        await expect(page).toHaveURL(`/articles/${id}`);
        await expect(heading(page)).toHaveText(TITLES[2]);
        await new Promise((r) => setTimeout(r, 500));
        expect(fromPushVisits()).toHaveLength(1);
        expect(pushOpens()).toHaveLength(1);
        expect(await overflowsX(page)).toBe(false);

        // The next slot's notification, another article: its open is push again, and so is its visit.
        const { url: next } = await runPush(page, jst(today(), "18:30"));
        expect(next).toMatch(ARTICLE_URL);
        const nextOpening = page.waitForRequest((r) => isActivity(r, "open"));
        await page.goto(next);
        expect(JSON.parse((await nextOpening).postData()!)).toMatchObject({ articleId: idOf(next), source: "push" });
        await expect(heading(page)).toHaveText(TITLES[3]);
        await expect(page).toHaveURL(`/articles/${idOf(next)}`);
        await expect.poll(() => fromPushVisits().length).toBe(2);
        expect(pushOpens()).toHaveLength(2);
      });
    }

    test("1000×800: 通知から開いた記事の横の一覧で別の記事を開くと、その open は push でなく、通知を経ずに開いた記事の横から開いた時と同じ", async ({ page }) => {
      await save(page, subscription(201));
      const { url } = await runPush(page, jst(today(), "15:30"));
      const id = idOf(url);
      await page.setViewportSize({ width: 1000, height: 800 });
      // The list beside the article (the article's URL has no filter: every site's unread).
      const cards = page.getByRole("list", { name: "記事", exact: true }).getByRole("listitem");

      /** Loads `path` (the article), then opens the first card beside it; returns that open. */
      async function openBeside(path: string) {
        const first = page.waitForRequest((r) => isActivity(r, "open"));
        await page.goto(path);
        await expect(heading(page)).toHaveText(TITLES[2]);
        const loaded = JSON.parse((await first).postData()!);
        const card = cards.filter({ hasNot: page.getByRole("heading", { name: TITLES[2], exact: true }) }).first();
        await expect(card).toBeVisible();
        // The list has come, and the URL is the article's again.
        await expect(page).toHaveURL(`/articles/${id}`);
        const title = (await card.getByRole("heading").textContent())!.trim();
        const opening = page.waitForRequest((r) => isActivity(r, "open"));
        await card.getByRole("link").click();
        await expect(heading(page)).toHaveText(title);
        const beside = JSON.parse((await opening).postData()!);
        expect(beside.articleId).toBe(openId(page));
        return { loaded, beside };
      }

      // Without the notification: the article's URL as typed.
      const typed = await openBeside(`/articles/${id}`);
      expect(typed.loaded).toMatchObject({ articleId: id, source: "direct" });
      // From the notification: only the article it opened is push.
      const pushed = await openBeside(url);
      expect(pushed.loaded).toMatchObject({ articleId: id, source: "push" });
      expect(pushed.beside.source).not.toBe("push");
      expect(pushed.beside.source).toBe(typed.beside.source);
    });

    test("スマホ: ホーム画面アプリで通知の記事が開き、URL から from が消える @mobile", async ({ page }) => {
      await save(page, subscription(201));
      const { url } = await runPush(page, jst(today(), "09:30"));
      const visitSent = page.waitForRequest(isVisit);
      const opening = page.waitForRequest((r) => isActivity(r, "open"));
      await page.goto(url);
      expect(JSON.parse((await visitSent).postData()!)).toMatchObject({ screen: "article", props: { from: "push" } });
      expect(JSON.parse((await opening).postData()!)).toMatchObject({ articleId: idOf(url), source: "push" });
      await expect(heading(page)).toHaveText(TITLES[0]);
      await expect(page).toHaveURL(`/articles/${idOf(url)}`);
    });
  });

  test.describe("フィードの「通知」", () => {
    /**
     * Stands in for the browser's push service and permission prompt: headless Chromium has no push
     * service to subscribe to. `subscribed` starts it on. window.__push counts what was done; it is
     * kept in sessionStorage, as the browser keeps its subscription across a reload.
     *
     * With `old`, the browser starts holding `old` made with another key than the server's (the keys
     * were replaced, #276), and `sub` is made with the server's: both tell their key
     * (`options.applicationServerKey`), and __push also counts `old`'s unsubscribe. Without `old`,
     * no subscription tells its key, as before.
     */
    async function fakePush(page: Page, sub: Subscription, subscribed = false, old?: Subscription) {
      const serverKey = [...Buffer.from(PUSH_KEYS.VAPID_PUBLIC_KEY, "base64url")];
      const oldKey = old && [...old.ecdh.getPublicKey()];
      await page.addInitScript(
        ({ json, subscribed, oldJson, serverKey, oldKey }) => {
          type State = { subscribed: boolean; unsubscribed: number; old?: boolean; oldUnsubscribed?: number };
          const kept = sessionStorage.getItem("e2e-push");
          const state: State = kept
            ? JSON.parse(kept)
            : oldJson
              ? { subscribed: true, unsubscribed: 0, old: true, oldUnsubscribed: 0 }
              : { subscribed, unsubscribed: 0 };
          const keep = () => sessionStorage.setItem("e2e-push", JSON.stringify(state));
          (window as unknown as { __push: typeof state }).__push = state;
          const options = (key: number[]) => ({ userVisibleOnly: true, applicationServerKey: new Uint8Array(key).buffer });
          const made = {
            endpoint: json.endpoint,
            ...(oldJson && { options: options(serverKey) }),
            toJSON: () => json,
            unsubscribe: async () => {
              state.subscribed = false;
              state.unsubscribed++;
              keep();
              return true;
            },
          };
          const madeOld = oldJson && {
            endpoint: oldJson.endpoint,
            options: options(oldKey!),
            toJSON: () => oldJson,
            unsubscribe: async () => {
              state.subscribed = false;
              state.old = false;
              state.oldUnsubscribed!++;
              keep();
              return true;
            },
          };
          const pushManager = {
            getSubscription: async () => (state.subscribed ? (state.old ? madeOld : made) : null),
            subscribe: async () => {
              // As the browser does while it holds a subscription made with another key.
              if (state.subscribed && state.old) throw new DOMException("another key", "InvalidStateError");
              state.subscribed = true;
              keep();
              return made;
            },
          };
          Object.defineProperty(navigator, "serviceWorker", {
            configurable: true,
            value: { ready: Promise.resolve({ pushManager }), register: async () => ({}) },
          });
          Object.defineProperty(Notification, "permission", { configurable: true, get: () => "default" });
          Notification.requestPermission = async () => "granted";
        },
        { json: sub.json, subscribed, oldJson: old?.json ?? null, serverKey, oldKey: oldKey ?? null },
      );
    }
    const pushState = (page: Page) =>
      page.evaluate(
        () =>
          (window as unknown as { __push: { subscribed: boolean; unsubscribed: number; old?: boolean; oldUnsubscribed?: number } })
            .__push,
      );
    const STALE = "サーバーの通知の鍵が変わりました。オンにし直してください";

    test("オンにすると購読が保存されて送る先になり、オフにすると消える", async ({ page }) => {
      const sub = subscription(201);
      saved.push(sub);
      await fakePush(page, sub);
      await page.goto("/feeds");
      await expect(toggle(page)).toBeEnabled();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      await expect(pushSection(page)).toContainText("9 時・12 時・15 時・18 時・21 時ごろに 1 本ずつ、1 日 5 回届きます");

      await toggle(page).click();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });

      // A load shows it as the browser has it: on.
      await page.reload();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "true");

      await toggle(page).click();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      expect(await pushState(page)).toEqual({ subscribed: false, unsubscribed: 1 });
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: "no-subscriptions" });
      await expect(failed(page)).toHaveCount(0);
    });

    for (const [name, fail] of [
      ["オフライン", "abort"],
      ["API が 500", "500"],
    ] as const) {
      test(`${name}で保存できないと「保存できませんでした」が出てオフのまま。もう一度押すとオンになる`, async ({ page }) => {
        const sub = subscription(201);
        saved.push(sub);
        await fakePush(page, sub);
        await page.route("**/api/push", (route) =>
          fail === "abort" ? route.abort("internetdisconnected") : route.fulfill({ status: 500, body: "" }),
        );
        await page.goto("/feeds");
        await toggle(page).click();
        await expect(failed(page)).toBeVisible();
        await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
        await expect(toggle(page)).toBeEnabled();
        // The browser's subscription is let go too, so the device says off as well.
        expect(await pushState(page)).toEqual({ subscribed: false, unsubscribed: 1 });
        expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: "no-subscriptions" });
        await expect(page.getByText("This page couldn't load")).toHaveCount(0);

        await page.unrouteAll();
        await toggle(page).click();
        await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
        await expect(failed(page)).toHaveCount(0);
        expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });
      });

      test(`${name}でオフにできないと「保存できませんでした」が出てオンのまま`, async ({ page }) => {
        const sub = subscription(201);
        await save(page, sub);
        await fakePush(page, sub, true);
        await page.goto("/feeds");
        await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
        await page.route("**/api/push", (route) =>
          fail === "abort" ? route.abort("internetdisconnected") : route.fulfill({ status: 500, body: "" }),
        );
        await toggle(page).click();
        await expect(failed(page)).toBeVisible();
        await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
        expect(await pushState(page)).toEqual({ subscribed: true, unsubscribed: 0 });
        expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });
      });
    }

    test("鍵が変わった後の購読は「鍵が変わりました」とオフに出て、押すと古い行と購読を消して新しい鍵でオンになる", async ({ page }) => {
      const old = subscription(201);
      await save(page, old);
      const sub = subscription(201);
      saved.push(sub);
      await fakePush(page, sub, false, old);
      await page.goto("/feeds");
      await expect(pushSection(page)).toContainText(STALE);
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      await expect(toggle(page)).toBeEnabled();
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });

      await toggle(page).click();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
      await expect(pushSection(page)).not.toContainText(STALE);
      await expect(failed(page)).toHaveCount(0);
      expect(await pushState(page)).toEqual({ subscribed: true, unsubscribed: 0, old: false, oldUnsubscribed: 1 });
      // One target, not two: the old row went and the new one was saved (it is the one turning off deletes).
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });

      await page.reload();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
      await expect(pushSection(page)).not.toContainText(STALE);

      await toggle(page).click();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      expect(await pushState(page)).toEqual({ subscribed: false, unsubscribed: 1, old: false, oldUnsubscribed: 1 });
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: "no-subscriptions" });
    });

    test("鍵が変わった後、オフラインで古い行を消せないと「保存できませんでした」が出て「鍵が変わりました」のまま。もう一度押すとオンになる", async ({ page }) => {
      const old = subscription(201);
      await save(page, old);
      const sub = subscription(201);
      saved.push(sub);
      await fakePush(page, sub, false, old);
      await page.goto("/feeds");
      await expect(pushSection(page)).toContainText(STALE);
      await page.route("**/api/push", (route) => route.abort("internetdisconnected"));
      await toggle(page).click();
      await expect(failed(page)).toBeVisible();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "false");
      await expect(toggle(page)).toBeEnabled();
      await expect(pushSection(page)).toContainText(STALE);
      expect(await pushState(page)).toEqual({ subscribed: true, unsubscribed: 0, old: true, oldUnsubscribed: 0 });
      // The old row is kept: still the one target.
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });
      await expect(page.getByText("This page couldn't load")).toHaveCount(0);

      await page.unrouteAll();
      await toggle(page).click();
      await expect(toggle(page)).toHaveAttribute("aria-checked", "true");
      await expect(failed(page)).toHaveCount(0);
      expect(await pushState(page)).toEqual({ subscribed: true, unsubscribed: 0, old: false, oldUnsubscribed: 1 });
      expect(await runPush(page, jst(today(), "12:30"))).toMatchObject({ skipped: null, targets: 1 });
    });

    test("PushManager の無いブラウザでは「ホーム画面に追加したアプリで開くと使えます」と出てオンにできない", async ({ page }) => {
      await page.addInitScript(() => {
        delete (window as { PushManager?: unknown }).PushManager;
      });
      await page.goto("/feeds");
      await expect(pushSection(page)).toContainText("ホーム画面に追加したアプリで開くと使えます");
      await expect(toggle(page)).toBeDisabled();
    });

    test("通知が拒否されていると「設定アプリで通知を許可してください」と出る", async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(Notification, "permission", { configurable: true, get: () => "denied" });
      });
      await page.goto("/feeds");
      await expect(pushSection(page)).toContainText("設定アプリで通知を許可してください");
      await expect(toggle(page)).toBeDisabled();
    });
  });
});
