// The `test` every spec uses: Playwright's, plus putting the database back to the seed after a
// test fails, so the retry (and whatever runs next) does not start from rows the failure left
// changed. A green run never resets; each reset costs about as long as starting the app.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { test as base } from "@playwright/test";
import { CRASHED_FILE, DIRTY_FILE, RESET_SOCKET } from "./env";

export * from "@playwright/test";

/**
 * Asks e2e/server.mts to put the database back to the seed, and waits until the app is up again.
 * `push` also turns the test VAPID keys on or off; left out, they stay as they were.
 */
function reset(push?: "on" | "off") {
  return new Promise<void>((resolve, reject) => {
    const path = push ? `/reset?push=${push}` : "/reset";
    const req = request({ socketPath: RESET_SOCKET, path, method: "POST" }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () =>
        res.statusCode === 204 ? resolve() : reject(new Error(`could not reset the database: ${res.statusCode} ${body}`)),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * For a test that leaves rows changed which other tests read, and cannot give each test rows of
 * its own (one set of 「今朝の 5 本」 a day): the next test starts from the seed again, as after a
 * failure. Call it at the end of the test; it costs a restart of the app.
 */
export function resetAfterThis(title: string) {
  writeFileSync(DIRTY_FILE, title);
}

/**
 * Restarts the app from the seed with the test VAPID keys (PUSH_KEYS in e2e/env.ts), or without
 * them, as the rest of the suite runs. For e2e/push.spec.ts: on in beforeAll, off in afterAll. A
 * reset after a failure keeps the keys as they are.
 */
export async function setPushKeys(on: boolean) {
  await reset(on ? "on" : "off");
  rmSync(DIRTY_FILE, { force: true });
}

export const test = base.extend<{ cleanSeed: void }>({
  cleanSeed: [
    async ({}, use, testInfo) => {
      if (existsSync(CRASHED_FILE)) throw new Error(`e2e/server.mts: ${readFileSync(CRASHED_FILE, "utf8")}`);
      // Playwright starts a new worker after a failure, so the note is kept in a file.
      if (existsSync(DIRTY_FILE)) {
        await reset();
        rmSync(DIRTY_FILE);
      }
      await use();
      if (testInfo.status !== testInfo.expectedStatus) writeFileSync(DIRTY_FILE, testInfo.titlePath.join(" > "));
    },
    // The reset is not the test's time; it restarts the app, which a slow runner takes seconds for.
    { auto: true, timeout: 60_000 },
  ],
});
