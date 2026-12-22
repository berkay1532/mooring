import { indexerHandlers } from "@/lib/indexer/defaults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Covers the read-time tick and the alert delivery that runs after the response.
export const maxDuration = 60;

export const GET = (req: Request, ctx: { params: Promise<{ card: string }> }) => indexerHandlers().activityCsv(req, ctx);
