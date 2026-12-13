import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { OcrRepository } from "./repository.js";
import { OcrSearchError, type OcrSearch } from "ocr-search";
import { ClientSafeError } from "../../shared/errors.js";
import { guarded, textResult } from "../../shared/tool-result.js";
import {
  MAX_QUERY_CHILDREN,
  MAX_QUERY_DEPTH,
  MAX_QUERY_NODES,
  MAX_QUERY_TERM_CODE_POINTS,
  SearchQuerySchema,
} from "./query.js";

export interface OcrToolOptions {
  defaultLimit: number;
  maxLimit: number;
  snippetLength: number;
}

const searchQueryDescription = `検索条件。文字列を指定すると単一 term の検索です。各 term は標準 OCR trigram index と必須の Vaporetto 日本語 index を統合して評価されます。日本語 index と tokenizer が利用不能な場合は検索エラーになり、標準検索だけへのフォールバックはしません。AND/OR/NOT を組み合わせる場合は構造化クエリを指定します。構造は {"type":"term","value":"語"}、{"type":"and"|"or","nodes":[条件,...]}、{"type":"not","node":条件} です。入れ子にできます。例: {"type":"or","nodes":[{"type":"and","nodes":[{"type":"term","value":"宮崎"},{"type":"term","value":"監督"}]},{"type":"and","nodes":[{"type":"term","value":"ラピュタ"},{"type":"not","node":{"type":"term","value":"劇場版"}}]}]}。各 term は1〜${MAX_QUERY_TERM_CODE_POINTS} Unicodeコードポイントです。最大${MAX_QUERY_NODES}ノード、最大${MAX_QUERY_DEPTH}階層、各AND/ORは2〜${MAX_QUERY_CHILDREN}個の子条件です。NOTだけの検索はできません。検索語はSQL/FTS構文として解釈せず、文字列として扱います。`;

/**
 * Zod remains the runtime validator, but the public MCP schema must describe the
 * recursive query tree. A Standard Schema wrapper lets the SDK use the custom JSON
 * Schema for tools/list while still delegating tools/call validation to the shallow Zod schema.
 * The MCP SDK consumes Standard Schema's jsonSchema hook here; tools.test.ts guards the public tools/list shape.
 */
function withJsonSchema<S extends z.ZodType>(schema: S, jsonSchema: Record<string, unknown>): Pick<S, "~standard"> {
  return {
    "~standard": {
      ...schema["~standard"],
      jsonSchema: {
        input: () => jsonSchema,
        output: () => jsonSchema,
      },
    },
  } as Pick<S, "~standard">;
}

// The advertised search_ocr schema depends only on (schema, maxLimit); build the wrapper once
// instead of for every per-request McpServer.
const searchOcrInputSchemaCache = new WeakMap<object, Map<number, unknown>>();

function searchOcrInputSchema<S extends z.ZodType>(schema: S, maxLimit: number): Pick<S, "~standard"> {
  let byLimit = searchOcrInputSchemaCache.get(schema);
  if (!byLimit) {
    byLimit = new Map();
    searchOcrInputSchemaCache.set(schema, byLimit);
  }
  let wrapper = byLimit.get(maxLimit);
  if (!wrapper) {
    wrapper = withJsonSchema(schema, createSearchOcrJsonSchema(maxLimit));
    byLimit.set(maxLimit, wrapper);
  }
  return wrapper as Pick<S, "~standard">;
}

function createSearchOcrJsonSchema(maxLimit: number): Record<string, unknown> {
  const queryNodeRef = { $ref: "#/$defs/QueryNode" };
  const termValue = {
    type: "string",
    minLength: 1,
    maxLength: MAX_QUERY_TERM_CODE_POINTS,
    pattern: "\\S",
    description: `1〜${MAX_QUERY_TERM_CODE_POINTS} Unicodeコードポイントの検索語。空白だけの値は不可。`,
  };

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      query: {
        description: searchQueryDescription,
        oneOf: [
          {
            type: "string",
            minLength: 1,
            maxLength: MAX_QUERY_TERM_CODE_POINTS,
            pattern: "\\S",
            description: "単一の検索語。",
          },
          queryNodeRef,
        ],
      },
      label: { type: "string", description: "file_path に保存された source label と完全一致する条件。" },
      reviewed: {
        type: "boolean",
        description: "true はレビュー済み／保護対象、false は reviewed=0 の行だけに一致。",
      },
      limit: { type: "integer", minimum: 1, maximum: maxLimit },
      offset: { type: "integer", minimum: 0, maximum: 1_000_000 },
      afterId: {
        type: "integer",
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description: "旧互換の ID フィルター。関連度順ページングの cursor ではありません。関連度順のページングには offset を使用してください。",
      },
      includeTotalCount: {
        type: "boolean",
        description: "検索条件全体に一致する総件数を取得する。省略時は true。false で COUNT クエリを省略。",
      },
    },
    required: ["query"],
    $defs: {
      QueryNode: {
        description: `term / and / or / not の再帰 AST。全体で最大${MAX_QUERY_NODES}ノード、最大${MAX_QUERY_DEPTH}階層。`,
        oneOf: [
          { $ref: "#/$defs/QueryTerm" },
          { $ref: "#/$defs/QueryAnd" },
          { $ref: "#/$defs/QueryOr" },
          { $ref: "#/$defs/QueryNot" },
        ],
      },
      QueryTerm: {
        type: "object",
        properties: {
          type: { const: "term" },
          value: termValue,
        },
        required: ["type", "value"],
      },
      QueryAnd: {
        type: "object",
        properties: {
          type: { const: "and" },
          nodes: { type: "array", minItems: 2, maxItems: MAX_QUERY_CHILDREN, items: queryNodeRef },
        },
        required: ["type", "nodes"],
      },
      QueryOr: {
        type: "object",
        properties: {
          type: { const: "or" },
          nodes: { type: "array", minItems: 2, maxItems: MAX_QUERY_CHILDREN, items: queryNodeRef },
        },
        required: ["type", "nodes"],
      },
      QueryNot: {
        type: "object",
        properties: {
          type: { const: "not" },
          node: queryNodeRef,
        },
        required: ["type", "node"],
      },
    },
  };
}

/** Configuration-driven input schemas owned by the OCR feature. */
export function createOcrToolSchemas(options: Pick<OcrToolOptions, "maxLimit">) {
  return {
    searchOcr: z.object({
      query: SearchQuerySchema.describe(searchQueryDescription),
      label: z.string().optional().describe("Exact source label stored in file_path."),
      reviewed: z.boolean().optional().describe("true matches reviewed/protected rows (any non-zero value or NULL); false matches only reviewed=0 rows."),
      limit: z.number().int().min(1).max(options.maxLimit).optional(),
      offset: z.number().int().min(0).max(1000000).optional(),
      afterId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("Legacy ID-based filter; not a cursor for relevance-ranked pagination. Use offset for ranked pages."),
      includeTotalCount: z.boolean().optional().describe("Include the total number of matching records; defaults to true. Set false to skip the COUNT query.")
    }),
    getOcrRecord: z.object({
      id: z.number().int().positive(),
      maxTextLength: z.number().int().min(100).max(20000).optional()
    }),
    listSourceLabels: z.object({
      limit: z.number().int().min(1).max(500).optional()
    }),
    getOcrStats: z.object({})
  };
}

export type OcrToolSchemas = ReturnType<typeof createOcrToolSchemas>;

/** Registers only OCR-related tools; HTTP/authentication details stay outside the feature. */
export function registerOcrTools(
  server: McpServer,
  repo: OcrRepository,
  search: OcrSearch | undefined,
  searchUnavailableReason: string | undefined,
  searchUnavailableMessage: string | undefined,
  options: OcrToolOptions,
  schemas: OcrToolSchemas
): void {
  const fallback = "OCR database operation failed";

  server.registerTool("search_ocr", {
    description: `Search OCR text with either a plain string or a nested AND/OR/NOT query. Each term is evaluated using the standard OCR index and the required Japanese FTS index. Both the Japanese index and tokenizer must be available; if Japanese search is disabled or unavailable, the tool returns an error rather than standard-only results. Both indexes participate in the same Boolean AST expression. Structured queries support arbitrary nested {type:'and'|'or', nodes:[...]} and {type:'not', node:...} expressions, with up to ${MAX_QUERY_NODES} nodes and ${MAX_QUERY_DEPTH} levels. Each term may contain at most ${MAX_QUERY_TERM_CODE_POINTS} Unicode code points, and AND/OR nodes may have at most ${MAX_QUERY_CHILDREN} children. A query must contain at least one positive term; NOT-only queries are rejected. Terms are treated as literal values, never as raw SQL or FTS5 syntax. Optional label and reviewed filters apply to the whole expression. Results are ordered by relevance score descending, reviewed preference, and record ID ascending. Use offset for relevance-ranked pagination. afterId is a legacy ID-based filter, not a ranked cursor, and cannot be combined with a non-zero offset; nextAfterId is deprecated. The totalCount field reports the total number of matches across all pages (independent of offset/afterId); includeTotalCount defaults to true and can be set to false to skip the COUNT query. Use get_ocr_record for full OCR text.`,
    inputSchema: searchOcrInputSchema(schemas.searchOcr, options.maxLimit)
  }, async ({ query, label, reviewed, limit, offset, afterId, includeTotalCount }, ctx) => guarded("ocr/search_ocr", fallback, async () => {
    if (!search) throw new ClientSafeError(searchUnavailableMessage ?? "Japanese OCR search is unavailable", { cause: new Error(searchUnavailableReason ?? "search was not initialized") });
    try {
      const result = await search.search({
        query, label, reviewed,
        limit: limit ?? options.defaultLimit,
        offset: offset ?? 0,
        afterId,
        includeTotalCount: includeTotalCount ?? true,
      }, ctx.mcpReq.signal);
      // Preserve the MCP tool's established snake_case result contract while OCR-SEARCH
      // exposes a shared camelCase hit type for all consumers.
      return textResult({
        ...result,
        results: result.results.map((hit) => ({
          id: hit.id,
          file_path: hit.label,
          file_name: hit.fileName,
          reviewed: hit.reviewed,
          snippet: hit.snippet,
        })),
      });
    } catch (error) {
      if (error instanceof OcrSearchError) throw new ClientSafeError(error.message);
      throw error;
    }
  }));

  server.registerTool("get_ocr_record", {
    description: "Get OCR metadata and text for a single source_images record by ID.",
    inputSchema: schemas.getOcrRecord
  }, async ({ id, maxTextLength }) => guarded("ocr/get_ocr_record", fallback, () => {
    const record = repo.getById(id, maxTextLength ?? 8000);
    if (!record) return { ...textResult({ error: "Record not found", id }), isError: true as const };
    return textResult(record);
  }));

  server.registerTool("list_source_labels", {
    description: "List up to the requested number of distinct non-empty source labels and record counts (default 100).",
    inputSchema: schemas.listSourceLabels
  }, async ({ limit }) => guarded("ocr/list_source_labels", fallback, () =>
    textResult(repo.listLabels(limit ?? 100))));

  server.registerTool("get_ocr_stats", {
    description: "Return counts of OCR records, human-reviewed records, unreviewed records, and labels.",
    inputSchema: schemas.getOcrStats
  }, async () => guarded("ocr/get_ocr_stats", fallback, () => textResult(repo.getStats())));
}
