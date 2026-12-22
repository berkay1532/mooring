import { alertSettingsHandlers } from "@/lib/alerts/defaults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (req: Request, ctx: { params: Promise<{ card: string }> }) => alertSettingsHandlers().test(req, ctx);
