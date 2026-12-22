import { after } from "next/server";

import { denialsHandler } from "@/lib/indexer/defaults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (req: Request, ctx: { params: Promise<{ card: string }> }) => denialsHandler((fn) => after(fn))(req, ctx);
