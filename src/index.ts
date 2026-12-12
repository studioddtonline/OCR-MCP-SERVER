import "dotenv/config";
import type { Server } from "node:http";
import { loadConfig } from "./config/load.js";
import { bootstrap } from "./app/bootstrap.js";
import { startHttpServer } from "./http/server.js";
import { createMcpHttpHandler } from "./mcp/http-handler.js";
import { installShutdownHandlers } from "./shutdown.js";
import { describeForLog } from "./shared/errors.js";

async function main() {
  const config = loadConfig();
  const runtime = bootstrap(config);
  let server: Server | undefined;
  try {
    const mcpHandler = createMcpHttpHandler(runtime, config);
    try {
      server = await startHttpServer(config, mcpHandler, runtime.oauth);
    } catch (error) {
      runtime.close();
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
      if (code === "EADDRINUSE") {
        console.error("[startup] HTTP server failed to listen: address already in use. Another process may already be using the configured host and port.");
      } else {
        console.error("[startup] HTTP server failed to listen:", describeForLog(error));
      }
      process.exitCode = 1;
      return;
    }
    installShutdownHandlers(server, runtime);
    console.error(`OCR MCP server (auth: ${config.auth.mode}) listening on ${config.server.host}:${config.server.port}; MCP path ${config.server.mcpPath}`);
  } catch (error) {
    if (!server) runtime.close();
    throw error;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
