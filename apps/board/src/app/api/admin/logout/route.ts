import { cookies } from "next/headers";
import { isSameOrigin, SESSION_COOKIE } from "../../../admin/session";

export async function POST(request: Request) {
  if (!isSameOrigin(request.headers.get("origin"), request.headers.get("host"))) {
    return Response.json({ error: "Request refused" }, { status: 403 });
  }
  (await cookies()).delete(SESSION_COOKIE);
  return Response.json({ ok: true });
}
