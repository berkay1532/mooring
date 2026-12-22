import { alertSettingsHandlers } from "@/lib/alerts/defaults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (req: Request, ctx: { params: Promise<{ card: string }> }) => alertSettingsHandlers().get(req, ctx);
export const PUT = (req: Request, ctx: { params: Promise<{ card: string }> }) => alertSettingsHandlers().put(req, ctx);
