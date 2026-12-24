/**
 * A small MCP server over Streamable HTTP, on 127.0.0.1 only, that serves
 * Ask's tools to the local Claude Code for one question. Each server has its
 * own random bearer token and stops when the question is answered. It answers
 * JSON, not SSE, which Streamable HTTP permits, so it needs no MCP library.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type McpCall = (
  name: string,
  input: Record<string, unknown>,
) => Promise<{ content: string; isError: boolean }>;

export interface McpServer {
  url: string;
  token: string;
  close(): Promise<void>;
}

interface Request {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const LATEST = "2025-06-18";
/** Largest request body; tool calls are small. */
const MAX_BODY = 1_000_000;

export async function startMcpServer(tools: McpTool[], call: McpCall): Promise<McpServer> {
  const token = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const auth = Buffer.from(req.headers.authorization ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return json(res, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    const batch = Array.isArray(body);
    const requests = (batch ? body : [body]) as Request[];
    const replies = (await Promise.all(requests.map(answer))).filter((r) => r !== null);
    if (replies.length === 0) {
      res.writeHead(202).end();
      return;
    }
    json(res, batch ? replies : replies[0]);
  }

  async function answer(request: Request): Promise<unknown> {
    // A notification has no id and gets no answer.
    if (request.id === undefined || request.id === null) return null;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: request.id, result });
    switch (request.method) {
      case "initialize": {
        const asked = request.params?.protocolVersion;
        return ok({
          protocolVersion: typeof asked === "string" ? asked : LATEST,
          capabilities: { tools: {} },
          serverInfo: { name: "strata", version: "1.0.0" },
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools });
      case "tools/call": {
        const name = request.params?.name;
        const input = request.params?.arguments;
        if (typeof name !== "string") {
          return {
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32602, message: "Give the tool name." },
          };
        }
        const done = await call(
          name,
          typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {},
        );
        return ok({ content: [{ type: "text", text: done.content }], isError: done.isError });
      }
      default:
        return {
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32601, message: `Unknown method ${String(request.method)}` },
        };
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      parts.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, value: unknown) {
  const text = JSON.stringify(value);
  res.writeHead(200, { "content-type": "application/json" }).end(text);
}
