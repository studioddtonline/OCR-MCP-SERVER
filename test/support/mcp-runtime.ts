import type { OcrRepository } from "../../src/features/ocr/repository.js";
import { OriginalImageRepository } from "../../src/features/original-images/repository.js";
import type { McpRuntimeDependencies } from "../../src/mcp/dependencies.js";

/** Build a small Runtime-shaped dependency object for HTTP/MCP integration tests. */
export function createTestMcpRuntime(
  repo: OcrRepository,
  options: {
    ocrWrite?: McpRuntimeDependencies["ocrWrite"];
    search?: McpRuntimeDependencies["search"];
  } = {},
): McpRuntimeDependencies {
  const search: McpRuntimeDependencies["search"] = options.search ?? {};
  return {
    repo,
    search: {
      ...search,
    },
    ocrWrite: options.ocrWrite ?? {},
    originalImages: new OriginalImageRepository(undefined),
  };
}
