/**
 * The outermost layer of the server: what a request may carry, and what every
 * answer says about itself. No proxy or firewall in front of this app does
 * either for it.
 */
import { readCappedBody, refuseTooLarge } from "./limits.ts";

/**
 * The most a request to `pathname` may carry. All the page sends but a photo
 * is a form's worth of JSON. Low on purpose: zod 3 records one issue per bad
 * array element, so refusing a megabyte of them takes 250 MB of memory.
 * Null for the photo's own route: it is too much to hold before knowing who is
 * asking, so parse-api.ts limits it after the login check.
 */
function maxBodyBytes(pathname: string): number | null {
  if (pathname === "/api/parse") return null;
  if (pathname === "/webhook") return 1024 * 1024; // LINE puts many messages in one call
  return 64 * 1024;
}

/**
 * Nobody but the owner's portfolio, which shows `/#demo`, may put this app in
 * a frame. X-Frame-Options is left out on purpose: it cannot name an allowed
 * site, so it would refuse that frame too.
 */
const RESPONSE_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": [
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self' https://portorifo.riumu.net",
  ].join("; "),
};

type Handler = Deno.ServeHandler<Deno.NetAddr>;

async function answer(
  handler: Handler,
  req: Request,
  info: Deno.ServeHandlerInfo<Deno.NetAddr>,
): Promise<Response> {
  const max = maxBodyBytes(new URL(req.url).pathname);
  if (max === null || req.body === null) return await handler(req, info);
  const { body, tooLarge } = await readCappedBody(req, max);
  return tooLarge ? refuseTooLarge() : await handler(new Request(req, { body }), info);
}

export function atTheEdge(handler: Handler): Handler {
  return async (req, info) => {
    const res = await answer(handler, req, info);
    for (const [name, value] of Object.entries(RESPONSE_HEADERS)) res.headers.set(name, value);
    return res;
  };
}
