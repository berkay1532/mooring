import { authHandlers } from "@/lib/auth/defaults";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = (req: Request) => authHandlers().challenge(req);
