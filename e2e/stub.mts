// A local stand-in for the outside world, so the E2E tests never reach the network.
// - Seeded feeds point here and are always empty but healthy: 「今すぐ取得」 must not leave them
//   with a fetch error, or they would all move to 「止まっているフィード」 on the Board.
// - FAVICON_SERVICE points here too, and answers by host the way DuckDuckGo does. Any other host
//   has no icon, so its badge falls back to the initial. redirect.example is answered with a
//   redirect; GET /favicons/redirected/count tells how many requests reached where it points.
// - Push services (e2e/push.spec.ts): `POST /push/<status>/<name>` answers with that status and
//   keeps the request; `GET /push/received/<name>` gives the ones kept for <name>, oldest first,
//   with the headers and the body in base64. `POST /push/hold/<name>` keeps the request too but
//   holds its answer until `POST /push/release/<name>/<i>/<status>` answers the i-th (from 0) with
//   that status, so a test can choose the order sends end in.
import { createServer, type ServerResponse } from "node:http";

const port = Number(process.env.E2E_STUB_PORT);
if (!port) throw new Error("E2E_STUB_PORT is required");

// A 1×1 PNG.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

// Requests that reached where redirect.example's redirect points: the app must never follow it.
let redirected = 0;

type Pushed = { headers: Record<string, string | string[] | undefined>; body: string };
const pushed = new Map<string, Pushed[]>();
/** The held answers of `/push/hold/<name>`, by name, in the order the requests came. */
const held = new Map<string, ServerResponse[]>();

createServer((req, res) => {
  const push = /^\/push\/(\d{3}|hold)\/([\w-]+)$/.exec(req.url ?? "");
  if (req.method === "POST" && push) {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const [, status, name] = push;
      pushed.set(name, [...(pushed.get(name) ?? []), { headers: req.headers, body: Buffer.concat(chunks).toString("base64") }]);
      if (status === "hold") held.set(name, [...(held.get(name) ?? []), res]);
      else res.writeHead(Number(status)).end();
    });
    return;
  }
  const release = /^\/push\/release\/([\w-]+)\/(\d+)\/(\d{3})$/.exec(req.url ?? "");
  if (req.method === "POST" && release) {
    const [, name, i, status] = release;
    const answer = held.get(name)?.[Number(i)];
    if (!answer || answer.headersSent) {
      res.writeHead(404).end();
      return;
    }
    answer.writeHead(Number(status)).end();
    res.writeHead(204).end();
    return;
  }
  const received = /^\/push\/received\/([\w-]+)$/.exec(req.url ?? "");
  if (received) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(pushed.get(received[1]) ?? []));
    return;
  }
  if (req.url?.startsWith("/e2e/feeds/")) {
    res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8" });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>E2E</title><link>http://localhost:${port}/</link></channel></rss>`);
  } else if (req.url === "/favicons/good.example.ico") {
    res.writeHead(200, { "content-type": "image/png" }).end(png);
  } else if (req.url === "/favicons/notfound.example.ico") {
    // A host DuckDuckGo has nothing for: a 404 with a placeholder image as its body.
    res.writeHead(404, { "content-type": "image/png" }).end(png);
  } else if (req.url === "/favicons/empty.example.ico") {
    res.writeHead(200, { "content-type": "text/plain" }).end();
  } else if (req.url === "/favicons/redirect.example.ico") {
    res.writeHead(302, { location: `http://localhost:${port}/favicons/redirected.png` }).end();
  } else if (req.url === "/favicons/redirected.png") {
    redirected++;
    res.writeHead(200, { "content-type": "image/png" }).end(png);
  } else if (req.url === "/favicons/redirected/count") {
    res.writeHead(200, { "content-type": "text/plain" }).end(String(redirected));
  } else if (req.url !== "/favicons/hang.example.ico") {
    res.writeHead(404).end();
  }
  // hang.example never gets an answer.
}).listen(port, "127.0.0.1");
