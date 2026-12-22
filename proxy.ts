import { NextResponse, type NextRequest } from "next/server";

import { foreignHost } from "@/lib/local-request";

// The pages hold the player's own data (/profile is rendered with it), so like the API they are not served under a foreign
// host name (DNS rebinding, lib/local-request.ts). Links from other sites to them are fine. Only the pages: a request that
// passes a proxy has its body cut at 10 MB, which would break replay uploads; the API routes check for themselves.
export function proxy(request: NextRequest) {
  return foreignHost(request.headers) ? new NextResponse("Open Rift Lens at http://localhost:3000.", { status: 403 }) : NextResponse.next();
}

export const config = { matcher: ["/", "/live", "/profile"] };
