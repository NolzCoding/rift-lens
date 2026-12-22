import os from "node:os";

// The app listens on this computer without a login, so every API route first checks who is asking. Two things are refused:
//  - a page of another site calling the API (a browser sends such a POST with a text/plain body, and an <img> GET, without
//    asking first): it could start AI calls on the user's subscription, change the provider or overwrite the pool;
//  - a request that reached this computer under a foreign host name (DNS rebinding: evil.example resolving to 127.0.0.1),
//    which the browser treats as that site's own server, so its page could also read the answers.
// The app's own pages, the address bar, programs without a browser and the phone on the same Wi-Fi (http://<PC's IP>:3000,
// see SETUP.md) keep working.

const hostName = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "").replace(/\.$/, "");

/** localhost, an IP address, or this computer's own name: names no outside site can point here. */
function ownHost(host: string) {
  const name = hostName(host);
  const machine = os.hostname().toLowerCase();
  return name === "localhost" || name.endsWith(".localhost") || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.includes(":") || name === machine || name === `${machine}.local`;
}

/** Reached this computer under a name an outside site can point here. */
export const foreignHost = (headers: Headers) => { const host = headers.get("host"); return Boolean(host && !ownHost(host)); };

/** Why the request is refused, or null when it may go on. */
export function foreignReason(headers: Headers): string | null {
  const host = headers.get("host") || "";
  if (foreignHost(headers)) return "Open Rift Lens at http://localhost:3000.";
  // Browsers state where a request comes from: "same-origin", "none" (address bar), or another site or port.
  const from = headers.get("sec-fetch-site");
  if (from) return from === "same-origin" || from === "none" ? null : "Requests from other sites are not allowed.";
  // Not sent on plain-http LAN addresses: there the Origin of a POST has to be this server.
  const origin = headers.get("origin");
  if (!origin) return null;
  try { if (new URL(origin).host.toLowerCase() === host.toLowerCase()) return null; } catch { /* "null": a sandboxed page. */ }
  return "Requests from other sites are not allowed.";
}

/** First line of every route: a 403 answer for a foreign request, else null. */
export function refuseForeign(request: Request): Response | null {
  const reason = foreignReason(request.headers);
  return reason ? Response.json({ error: reason }, { status: 403, headers: { "Cache-Control": "no-store" } }) : null;
}
