import { loadEnv } from "./env.js";
loadEnv();

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveCorridorToken } from "./config.js";
import {
  executeGuardedPayout,
  getFullStatus,
  grantScopedSession,
  previewCorridorQuote,
  revokeActiveSession,
  runPolicyBreachDemo,
} from "./agent.js";

const PORT = Number(process.env.PORT ?? 3420);
const HOST = process.env.HOST?.trim() || "127.0.0.1";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN?.trim() || "";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
if (!LOOPBACK_HOSTS.has(HOST.toLowerCase()) && !ADMIN_TOKEN) {
  throw new Error(
    `Security guard: refusing to bind public/non-loopback HOST="${HOST}" without ADMIN_TOKEN set.`,
  );
}
const INDEX_HTML_PATH = resolve(process.cwd(), "public", "index.html");
const LOGO_JPG_PATH = resolve(process.cwd(), "public", "logo.jpg");

function isAuthorized(req: IncomingMessage): boolean {
  if (!ADMIN_TOKEN) return true;
  const auth = req.headers.authorization;
  if (auth === `Bearer ${ADMIN_TOKEN}`) return true;
  if (req.headers["x-admin-token"] === ADMIN_TOKEN) return true;
  return false;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  try {
    if (req.method === "GET" && url.pathname === "/") {
      const html = readFileSync(INDEX_HTML_PATH, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/logo.jpg") {
      const img = readFileSync(LOGO_JPG_PATH);
      res.writeHead(200, { "Content-Type": "image/jpeg" });
      res.end(img);
      return;
    }

    if (url.pathname.startsWith("/api/") && !isAuthorized(req)) {
      sendJson(res, 401, { error: "Unauthorized: missing or invalid ADMIN_TOKEN" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const status = await getFullStatus();
      sendJson(res, 200, status);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/quote") {
      const body = await readJsonBody(req);
      const token = resolveCorridorToken(String(body.corridor ?? "wBRL"));
      const quote = await previewCorridorQuote(token, String(body.usdtAmount ?? "1.5"));
      sendJson(res, 200, quote);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/session/grant") {
      const body = await readJsonBody(req);
      const result = await grantScopedSession({
        spendCapUsdt: String(body.spendCapUsdt ?? "3.5"),
        period: (String(body.period ?? "week") as "day" | "week" | "month"),
        expiryHours: Number(body.expiryHours ?? 48),
      });
      sendJson(res, 200, {
        status: result.status,
        publicKey: result.publicKey,
        transactionHash: result.transactionHash,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/demo/guard") {
      const result = await runPolicyBreachDemo();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/session/revoke") {
      const result = await revokeActiveSession();
      sendJson(res, 200, {
        status: result.status,
        transactionHash: result.transactionHash,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/payout") {
      const body = await readJsonBody(req);
      const result = await executeGuardedPayout({
        corridor: String(body.corridor ?? "wBRL"),
        usdtAmount: String(body.usdtAmount ?? "1.5"),
        recipient: String(body.recipient ?? ""),
        memo: body.memo ? String(body.memo) : undefined,
      });
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`BorderlessPay Guard console running at http://${HOST}:${PORT}`);
});
