import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CardStatusOut,
  ListServicesArgs,
  ListServicesOut,
  PayArgs,
  PayOut,
  type ToolResult,
  type createMooringTools,
} from "./tools.js";

const Explanation = z.object({
  code: z.string(),
  stage: z.string().optional(),
  title: z.string(),
  cause: z.string(),
  fix: z.string(),
  fixUrl: z.string().optional(),
  retry: z.enum(["never", "after_owner_action", "later", "now"]),
});

/** What every tool returns instead of its result when it refuses. */
const Refusal = z.object({
  ok: z.literal(false),
  denial: Explanation.optional(),
  error: z.enum(["transport", "config"]).optional(),
  message: z.string().optional(),
});

/** A tool's output schema: its result flattened beside `ok: true`, or a refusal. */
function output<T extends z.ZodRawShape>(result: z.ZodObject<T>) {
  return z.discriminatedUnion("ok", [result.extend({ ok: z.literal(true) }), Refusal]);
}

function reply<T extends object>(result: ToolResult<T>) {
  const structuredContent: Record<string, unknown> = result.ok ? { ok: true, ...result.data } : result;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }],
    structuredContent,
    ...(!result.ok && { isError: true }),
  };
}

/** The MCP face of the tools: names, descriptions and schemas. */
export function createServer(tools: ReturnType<typeof createMooringTools>, meta: { version: string }): McpServer {
  const server = new McpServer({ name: "mooring", version: meta.version });

  server.registerTool(
    "list_services",
    {
      title: "List paid services",
      annotations: { readOnlyHint: true },
      description:
        "Lists services that can be paid per request from the Mooring directory, with the USDC price and " +
        "whether the merchant is on this card's allowlist (`allowed`). Entries with `payable: false` cannot be called with `pay`.",
      inputSchema: ListServicesArgs,
      outputSchema: output(ListServicesOut),
    },
    async (args) => reply(await tools.listServices(args)),
  );

  server.registerTool(
    "card_status",
    {
      title: "Card status",
      annotations: { readOnlyHint: true },
      description:
        "Reads the spending card: balance, budget left in this period, per-payment cap, allowlisted merchants, " +
        "local limits and recent receipts. Compare `expiresAt` with the current time yourself: an expired card " +
        'can still read `state: "active"`.',
      inputSchema: z.object({}),
      outputSchema: output(CardStatusOut),
    },
    async () => reply(await tools.cardStatus()),
  );

  server.registerTool(
    "pay",
    {
      title: "Pay for a request",
      annotations: { destructiveHint: true, openWorldHint: true },
      description:
        "Requests a URL and, if the seller answers 402, pays it in USDC from the card (x402 or MPP), within the " +
        "card's on-chain policy and the local limits. This spends money. Do not repeat a payment whose denial " +
        'says `retry: "never"`.',
      inputSchema: PayArgs,
      outputSchema: output(PayOut),
    },
    async (args) => reply(await tools.pay(args)),
  );

  server.registerTool(
    "explain_denial",
    {
      title: "Explain a refused payment",
      annotations: { readOnlyHint: true },
      description: "Explains why a payment was refused and what to do. Pass the denial `code`, the error `text`, or both.",
      inputSchema: z.object({ code: z.string().optional(), text: z.string().optional() }),
      outputSchema: output(Explanation),
    },
    async (args) => reply(tools.explainDenial(args)),
  );

  return server;
}
