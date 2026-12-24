/**
 * `/auth/*` routes + request identity resolution (spec §3, §6).
 *
 * Login is the only way in for real users (owner 2026-07-21): Google
 * OAuth or an emailed magic link. Both resolve to the same WebUser by
 * email. Dev/verification bypasses (env-gated, resolveIdentity):
 *   - `PLANCEL_DEV_USER=<email>` — every request acts as that user
 *   - `x-plancel-admin: <PLANCEL_ADMIN_TOKEN>` — the raw
 *     `x-plancel-token` header is used as the ledger (prod smoke tests)
 *
 * Routes — all 19 this file serves (kept complete on purpose: the docs and the
 * next agent are told to trust this list as ground truth):
 *   GET  /auth/google            start OAuth (302 to Google)
 *   GET  /auth/callback          OAuth return → session cookie → /
 *   POST /auth/email {email}     send magic link (rate limited)
 *   GET  /auth/verify?token=     magic link landing → session cookie → /, or a second address proven
 *   GET  /auth/me                session info (401 when logged out)
 *   POST /auth/register {email,password}  create an account with a password
 *   POST /auth/login {email,password}     password login → session cookie
 *   POST /auth/password {current?,next}   set or change the password
 *   POST /auth/profile {displayName?,uid?,altEmail?}  プロフィール edit (altEmail mails a link first)
 *   POST /auth/token             issue a named MCP API token (returns it once; others untouched)
 *   GET /auth/tokens             list this user's API tokens (names, dates — never the secret)
 *   POST /auth/device/code       (no auth) a PC asks for a pairing code      — RFC 8628, ./device.ts
 *   POST /auth/device/token      (no auth) the PC polls for its token
 *   GET /auth/device/pending     (session) what the phone shows before deciding
 *   POST /auth/device/approve    (session) approve → a device token is issued
 *   POST /auth/device/deny       (session)
 *   DELETE /auth/tokens/:id      revoke one token by id
 *   POST /auth/logout            drop session
 *   DELETE /auth/account {confirm} 退会 — delete the account and all its data
 *   POST /auth/adopt {token}     adopt a pre-login browser-token ledger
 *   POST /auth/ics/rotate        rotate the iCal feed secret
 *   POST /auth/mail/rotate       rotate the mail-intake (転送先) address
 *   POST /auth/line/code         issue a one-time LINE link code (10min)
 *   DELETE /auth/line            unlink this account's LINE
 *   POST /auth/google/unlink     clear a broken Google link (no UI caller yet)
 */
import { z } from "zod";
import { listReservations } from "../store.ts";
import {
  adoptLedger,
  allowMagicSend,
  ApiTokenLimitError,
  type AuthIds,
  claimAccount,
  clearAltEmail,
  consumeMagicLink,
  countUsers,
  createMagicLink,
  createSession,
  createUserByEmail,
  deleteAccount,
  deleteSession,
  ensureMailSecret,
  findUserByApiToken,
  findUserByEmail,
  findUserByGoogleSub,
  findUserByUid,
  getOrCreateUserByEmail,
  getSession,
  getSessionUser,
  getUser,
  issueApiToken,
  issueLineLinkCode,
  issueViewCode,
  LINE_CODE_TTL_MS,
  linkGoogle,
  listApiTokens,
  mailAddressFor,
  MIN_PUBLIC_UID_LEN,
  normalizeEmail,
  OAUTH_STATE_TTL_MS,
  openViewSession,
  RESERVED_UIDS,
  resolveDeviceToken,
  revokeApiTokenById,
  rotateIcsSecret,
  rotateMailSecret,
  saveOauthState,
  SESSION_TTL_MS,
  setAltEmail,
  setUid,
  takeOauthState,
  uidSchema,
  unlinkLineUser,
  updateUser,
  VIEW_LINK_TTL_MS,
  VIEW_SESSION_TTL_MS,
  type WebUser,
} from "../users.ts";
import { seal, unseal } from "../../lib/seal.ts";
import { hashPassword, verifyPassword } from "../../lib/password.ts";
import {
  exchangeCode,
  googleAuthUrl,
  type GoogleOauthApp,
  makePkce,
  refreshAccessToken,
} from "./google.ts";
import { deleteCalendar } from "../calendar/gcal.ts";
import {
  getCookie,
  OAUTH_COOKIE,
  oauthSetCookie,
  SESSION_COOKIE,
  sessionClearCookie,
  sessionSetCookie,
} from "./session.ts";
import { logger } from "../../lib/log.ts";
import {
  accountLabelOf,
  approveDevice,
  createDeviceCode,
  denyDevice,
  lookupPending,
  pollDeviceToken,
} from "./device.ts";

const log = logger("web.auth");

/**
 * Capacity design (owner 2026-07-23): 50 open-signup slots + ~20 allowlisted
 * 知り合い = 70 planned in total. Growth past that is tolerated but logged
 * (the free tier is validated to ~100); at 100 the ADMIN sees a UI warning
 * via /auth/me so the pools get revisited before quota trouble.
 */
const DESIGN_TOTAL_USERS = 70;
const ADMIN_WARN_USERS = 100;

/** Called after creating a user: leaves a developer-facing log past design. */
async function warnIfAboveDesign(deps: AuthDeps): Promise<void> {
  const count = await countUsers(deps.kv);
  if (count > DESIGN_TOTAL_USERS) {
    log.warn("user count above design capacity", {
      count,
      designTotal: DESIGN_TOTAL_USERS,
      adminWarnAt: ADMIN_WARN_USERS,
    });
  }
}

export interface AuthDeps {
  kv: Deno.Kv;
  ids: AuthIds;
  fetchFn: typeof fetch;
  /** null → Google login disabled (route answers 503). */
  google: GoogleOauthApp | null;
  /** null → email login disabled (route answers 503). `alt`: the link proves a second login address. */
  sendMagicLink: ((email: string, url: string, alt: boolean) => Promise<void>) | null;
  /** The redirect/link origin (baseUrlFrom); defaults to the request origin. */
  baseUrl?: string;
  kek: string | undefined;
  devUserEmail?: string;
  adminToken?: string;
  /**
   * Signup cap (owner 2026-07-23): the Google side stays open to anyone,
   * so the app itself limits how many accounts may EXIST. Existing users
   * always get in; only new-account creation is refused at the cap.
   * undefined / <= 0 disables the cap.
   */
  maxUsers?: number;
  /**
   * Guaranteed members (owner 2026-07-23, runs in PARALLEL with the cap):
   * normalized addresses that may always create an account, even when the
   * cap is already filled by strangers. 家族を確実に入れるための保険。
   */
  allowedEmails?: Set<string>;
  /** Admin addresses: /auth/me gives them userCount + the 100-user warning. */
  adminEmails?: Set<string>;
  /**
   * PLANCEL_INBOUND_DOMAIN — the receiving domain of the mail-intake address
   * (メール転送インテーク, see ../email-intake.ts). Unset (local/tests) means the
   * feature is not deployed, so /auth/me reports no address at all.
   */
  inboundDomain?: string;
}

/** `p-<secret>@<domain>`, or null while no receiving domain is configured. */
function mailAddressOf(secret: string | null, deps: AuthDeps): string | null {
  const domain = deps.inboundDomain;
  if (secret === null || domain === undefined || domain === "") return null;
  return mailAddressFor(secret, domain);
}

/** True when signing in this identity would create a user past the cap. */
async function atCapacity(
  deps: AuthDeps,
  email: string,
  opts: { sub?: string; unverified?: boolean } = {},
): Promise<boolean> {
  if (deps.maxUsers === undefined || deps.maxUsers <= 0) return false;
  if (deps.allowedEmails?.has(normalizeEmail(email))) return false;
  const existing = (opts.sub !== undefined ? await findUserByGoogleSub(deps.kv, opts.sub) : null) ??
    await findUserByEmail(deps.kv, email);
  if (existing !== null) return false;
  if ((await countUsers(deps.kv)) >= deps.maxUsers) return true;
  // Anyone can sign up with addresses that are not theirs, so those get half the slots at most.
  return opts.unverified === true && (await countUsers(deps.kv, true)) >= deps.maxUsers / 2;
}

/**
 * Best-effort teardown of the user's dedicated Google calendar on 退会. Runs
 * while the record still holds the sealed refresh token; any failure (revoked
 * grant, network, no calendar yet) is logged and swallowed so the account
 * deletion always proceeds.
 */
async function deleteGoogleCalendar(deps: AuthDeps, user: WebUser): Promise<void> {
  if (deps.google === null || user.google === null || user.google.calendarId === null) return;
  try {
    const refreshToken = await unseal(user.google.refreshTokenSealed, deps.kek);
    if (refreshToken === "") return;
    const accessToken = await refreshAccessToken(deps.google, refreshToken, deps.fetchFn);
    await deleteCalendar({ fetchFn: deps.fetchFn, accessToken }, user.google.calendarId);
  } catch (err) {
    log.warn("退会: Google calendar delete skipped", { userId: user.id, err: String(err) });
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

const redirect = (to: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers: { location: to, ...headers } });

export function isAuthPath(pathname: string): boolean {
  return pathname === "/auth" || pathname.startsWith("/auth/");
}

/** Where links point. Unset they follow the request's Host, which the caller writes, so production will not start without it. */
export function baseUrlFrom(env: { get(key: string): string | undefined }): string | undefined {
  const url = env.get("PLANCEL_BASE_URL");
  if (url !== undefined && url !== "") return new URL(url).origin;
  if (env.get("DENO_TIMELINE") !== "production") return undefined;
  throw new Error("PLANCEL_BASE_URL is required in production");
}

function origin(req: Request, deps: AuthDeps): string {
  return deps.baseUrl ?? new URL(req.url).origin;
}

/** Whether cookies go out `Secure`: by the public origin, as a proxy may hand the request on over http. */
const secure = (req: Request, deps: AuthDeps) => origin(req, deps).startsWith("https:");

async function sessionResponse(
  deps: AuthDeps,
  req: Request,
  userId: string,
  to: string,
): Promise<Response> {
  const sid = await createSession(deps.kv, userId, deps.ids);
  return redirect(to, {
    "set-cookie": sessionSetCookie(sid, SESSION_TTL_MS / 1000, secure(req, deps)),
  });
}

/**
 * The gate for a VIEW-ONLY session (owner 2026-11-12). Returns the refusal, or
 * null when the request may go on — which includes every request that is not
 * from a view-only session at all.
 *
 * A view session comes from a device token, and the rule is that it can never
 * do more than that token: the token reads and writes reservations and nothing
 * else, so the browser it opens may READ reservations and nothing else. It is
 * an allowlist on purpose. Every route added later — a new write, a new
 * identity operation — is refused until someone decides otherwise, instead of
 * being open until someone remembers to close it. The server calls this once,
 * before any routing.
 */
export async function viewOnlyGate(req: Request, deps: AuthDeps): Promise<Response | null> {
  const sid = getCookie(req, SESSION_COOKIE);
  if (sid === null) return null;
  const session = await getSession(deps.kv, sid, deps.ids.nowMs());
  if (session === null || session.view === null) return null;
  const path = new URL(req.url).pathname;
  const read = req.method === "GET" || req.method === "HEAD";
  const auth = path === "/auth" || path.startsWith("/auth/");
  const allowed =
    // Leaving, and the page's own boot beacon (it reports a page that died).
    (req.method === "POST" && (path === "/auth/logout" || path === "/api/beacon")) ||
    // The page and its static files; of the account routes, only "who am I".
    (read && !path.startsWith("/api/") && (!auth || path === "/auth/me")) ||
    // The ledger, read.
    (read &&
      (path === "/api/reservations" || path.startsWith("/api/reservations/") ||
        path === "/api/policy-templates" || path.startsWith("/api/policy-templates/") ||
        // The fares' rules, shown beside a fare's cancellation fees.
        path === "/api/fare-presets"));
  if (allowed) return null;
  return json({ error: "view_only", message: "閲覧専用の表示です。変更はできません。" }, 403);
}

/** The logged-in user for a request (session cookie or dev bypass). */
export async function requestUser(req: Request, deps: AuthDeps): Promise<WebUser | null> {
  const sid = getCookie(req, SESSION_COOKIE);
  if (sid !== null) {
    const user = await getSessionUser(deps.kv, sid, deps.ids.nowMs());
    if (user !== null) return user;
  }
  if (deps.devUserEmail !== undefined && deps.devUserEmail !== "") {
    return await getOrCreateUserByEmail(deps.kv, deps.devUserEmail, deps.ids);
  }
  return null;
}

export interface Identity {
  user: WebUser | null;
  /** Ledger the reservation API should read/write, null = unauthenticated. */
  ledger: string | null;
}

/**
 * Resolves who a request acts as. Session (or dev user) wins; the demo
 * namespace (`…::demo` header, see web/index.html) maps onto the user's
 * OWN ledger + "::demo". The admin header keeps raw-token access for
 * production smoke tests.
 */
export async function resolveIdentity(req: Request, deps: AuthDeps): Promise<Identity> {
  const user = await requestUser(req, deps);
  const headerToken = req.headers.get("x-plancel-token")?.trim();
  if (user !== null) {
    const demo = headerToken !== undefined && headerToken.endsWith("::demo");
    return { user, ledger: demo ? `${user.ledgerId}::demo` : user.ledgerId };
  }
  // Personal API token (MCP 連携): the header token acts as that user.
  if (headerToken !== undefined && headerToken !== "") {
    const tokenUser = await findUserByApiToken(deps.kv, headerToken, deps.ids.nowIso());
    if (tokenUser !== null) return { user: tokenUser, ledger: tokenUser.ledgerId };
  }
  const admin = req.headers.get("x-plancel-admin")?.trim();
  if (
    deps.adminToken !== undefined && deps.adminToken !== "" && admin === deps.adminToken &&
    headerToken !== undefined && headerToken !== ""
  ) {
    return { user: null, ledger: headerToken };
  }
  return { user: null, ledger: null };
}

const emailReqSchema = z.object({ email: z.string().email() });
// A device name as typed on マイページ; control characters never reach a list.
const tokenNameSchema = z.object({
  name: z.string().transform((v) => v.replaceAll(/[\p{Cc}]/gu, "").trim().slice(0, 60)).optional(),
});
const adoptReqSchema = z.object({ token: z.string().min(1) });
// 退会: confirm must echo the account's own email (typo guard, owner 2026-07-25).
const deleteAccountSchema = z.object({ confirm: z.string() });
const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(200),
});
// Login accepts EITHER an email address or a uid in the same field
// (owner 2026-07-23); registration stays strictly email-only.
const loginSchema = z.object({
  email: z.string().min(3).max(200),
  password: z.string().min(8).max(200),
});
const passwordSchema = z.object({ password: z.string().min(8).max(200) });
const profileSchema = z.object({
  displayName: z.string().min(1).max(50).nullable().optional(),
  uid: uidSchema.optional(),
  altEmail: z.string().email().nullable().optional(), // null は外す
  // 期限のお知らせ: 何日前に知らせるか（前日・3日前・7日前の組み合わせ）。
  notifyLeadDays: z.array(z.union([z.literal(1), z.literal(3), z.literal(7)])).min(1).max(3)
    .optional(),
  notifyShared: z.boolean().optional(),
});

/** 10 tries / 15 min per bucket. */
const PW_RATE = "pwrate";
const PW_RATE_LIMIT = 10;
const PW_RATE_WINDOW_MS = 15 * 60 * 1000;
/** What everyone together may do in the same window on the routes that need no account. */
const ALL_RATE_LIMIT = 50;
/** Login mails a day, everyone's: Resend's free 100 also carry the deadline reminders (../notify.ts). */
const ALL_MAIL_DAILY = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Counting rate limiter shared by the routes that must not be hammered:
 * password logins (bucket = the caller and the address tried), LINE link-code
 * issuance (bucket = the account id), and the routes that need no account
 * (bucket = the caller, then everyone). Each bucket names its route, so none
 * starves another.
 */
async function attemptAllowed(
  deps: AuthDeps,
  bucket: string,
  limit = PW_RATE_LIMIT,
  windowMs = PW_RATE_WINDOW_MS,
): Promise<boolean> {
  // shortcut: fixed windows, so twice the limit can pass across a boundary; slide them if that matters.
  const key = [PW_RATE, bucket, Math.floor(deps.ids.nowMs() / windowMs)];
  // Checked write: calls sent all at once would otherwise read the same count and all pass.
  for (let attempt = 0; attempt < 5; attempt++) {
    const e = await deps.kv.get<{ count: number }>(key);
    const count = e.value?.count ?? 0;
    if (count >= limit) return false;
    const done = await deps.kv.atomic().check(e)
      .set(key, { count: count + 1 }, { expireIn: windowMs }).commit();
    if (done.ok) return true;
  }
  return false;
}

/** What counts as one caller: an IPv4 address, or an IPv6 /64, as one line can use every address in it. */
export function sourceOf(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip.slice(ip.lastIndexOf(":") + 1);
  const [head = "", tail] = ip.split("::");
  const groups = head.split(":").filter(Boolean);
  if (tail !== undefined) {
    const rest = tail.split(":").filter(Boolean);
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).join(":");
}

/** Mails a one-use link that signs in, or with `altFor` proves that account's second address. Null when it went out, else the refusal. */
async function mailLink(
  req: Request,
  deps: AuthDeps,
  source: string,
  email: string,
  altFor: string | null = null,
): Promise<Response | null> {
  if (deps.sendMagicLink === null) return json({ error: "email login not configured" }, 503);
  if (!await attemptAllowed(deps, `mail:${source}`)) return json({ error: "rate limited" }, 429);
  if (altFor === null && await atCapacity(deps, email)) return json({ error: "capacity" }, 403);
  if (
    !await allowMagicSend(deps.kv, email) ||
    !await attemptAllowed(deps, "mail:all", ALL_MAIL_DAILY, DAY_MS)
  ) return json({ error: "rate limited" }, 429);
  const token = await createMagicLink(deps.kv, email, deps.ids, altFor);
  await deps.sendMagicLink(
    email,
    `${origin(req, deps)}/auth/verify?token=${token}`,
    altFor !== null,
  );
  return null;
}

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/** `ip`: the caller's address (Deno.serve's `info.remoteAddr`), never a header they can write. */
export async function handleAuthApi(req: Request, deps: AuthDeps, ip = ""): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const source = sourceOf(ip);

  if (path === "/auth/google" && req.method === "GET") {
    if (deps.google === null) return json({ error: "google login not configured" }, 503);
    // ?link=1: attach Google to the CURRENT session's account (GUI-only flow —
    // account linking is deliberately human-initiated, owner 2026-07-23).
    let linkUserId: string | null = null;
    if (url.searchParams.get("link") === "1") {
      const user = await requestUser(req, deps);
      if (user === null) return json({ error: "not logged in" }, 401);
      linkUserId = user.id;
    }
    // Every start leaves a record, and nobody has signed in yet. No limit for everyone together:
    // it would let one caller shut the rest out of Google.
    if (!await attemptAllowed(deps, `google:${source}`, 60)) {
      return redirect("/?auth_error=rate_limited");
    }
    const state = deps.ids.randomToken();
    const { verifier, challenge } = await makePkce(deps.ids.randomToken);
    await saveOauthState(deps.kv, state, verifier, linkUserId);
    return redirect(
      googleAuthUrl(deps.google, `${origin(req, deps)}/auth/callback`, state, challenge),
      { "set-cookie": oauthSetCookie(state, OAUTH_STATE_TTL_MS / 1000, secure(req, deps)) },
    );
  }

  if (path === "/auth/callback" && req.method === "GET") {
    if (deps.google === null) return json({ error: "google login not configured" }, 503);
    const errParam = url.searchParams.get("error");
    if (errParam !== null) return redirect(`/?auth_error=${encodeURIComponent(errParam)}`);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (code === null || state === null) return redirect("/?auth_error=missing_code");
    // In another browser than the one that started it, this would sign a person in as a stranger.
    const st = getCookie(req, OAUTH_COOKIE) === state ? await takeOauthState(deps.kv, state) : null;
    if (st === null) return redirect("/?auth_error=state_expired");
    if (st.linkUserId !== null && (await requestUser(req, deps))?.id !== st.linkUserId) {
      return redirect("/?auth_error=state_expired");
    }
    let tokens;
    try {
      tokens = await exchangeCode(
        deps.google,
        `${origin(req, deps)}/auth/callback`,
        code,
        st.verifier,
        deps.fetchFn,
      );
    } catch (err) {
      log.error("code exchange failed", { err: String(err) });
      return redirect("/?auth_error=exchange_failed");
    }

    let user: WebUser | null;
    if (st.linkUserId !== null) {
      // Link mode: attach this Google identity to the logged-in account.
      const owner = await findUserByGoogleSub(deps.kv, tokens.claims.sub);
      if (owner !== null && owner.id !== st.linkUserId) {
        return redirect("/?auth_error=google_taken");
      }
      user = await getUser(deps.kv, st.linkUserId);
      if (user === null) return redirect("/?auth_error=state_expired");
      // Google proved an address; linking verifies the account when that address is the account's.
      if (normalizeEmail(tokens.claims.email) === user.email) {
        await updateUser(deps.kv, user.id, (u) => ({ ...u, emailVerified: true }), deps.ids);
      }
    } else {
      if (await atCapacity(deps, tokens.claims.email, { sub: tokens.claims.sub })) {
        return redirect("/?auth_error=capacity");
      }
      user = await findUserByGoogleSub(deps.kv, tokens.claims.sub);
      if (user === null) {
        const existed = await findUserByEmail(deps.kv, tokens.claims.email);
        user = existed ?? await createUserByEmail(deps.kv, tokens.claims.email, deps.ids);
        if (user === null || !user.emailVerified) {
          // Account-takeover guard: a password-signup account with this
          // address was never verified — require an explicit GUI link.
          return redirect("/?auth_error=email_taken");
        }
        if (existed === null) await warnIfAboveDesign(deps);
      }
    }
    await linkGoogle(deps.kv, user.id, {
      sub: tokens.claims.sub,
      refreshTokenSealed: await seal(tokens.refreshToken ?? "", deps.kek),
      calendarId: user.google?.calendarId ?? null,
      // No refresh token (e.g. consent skipped) → calendar sync can't run.
      error: tokens.refreshToken === null ? "reauth" : null,
    }, deps.ids);
    return await sessionResponse(deps, req, user.id, "/");
  }

  if (path === "/auth/email" && req.method === "POST") {
    if (deps.sendMagicLink === null) return json({ error: "email login not configured" }, 503);
    const parsed = emailReqSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid email" }, 400);
    return await mailLink(req, deps, source, parsed.data.email) ?? json({ ok: true });
  }

  if (path === "/auth/verify" && req.method === "GET") {
    const token = url.searchParams.get("token");
    if (token === null) return redirect("/?auth_error=missing_token");
    const viewer = await requestUser(req, deps);
    const link = await consumeMagicLink(deps.kv, token, deps.ids.nowMs(), viewer?.id);
    if (link === null) return redirect("/?auth_error=link_expired");
    const { email, altFor } = link;
    if (altFor !== null) {
      // Otherwise a stranger could ask for someone's address and get it when they open the mail.
      if (viewer?.id !== altFor) return redirect("/?auth_error=alt_email_browser");
      const added = await setAltEmail(deps.kv, altFor, email, deps.ids);
      return redirect(added ? "/?auth_error=alt_email_added" : "/?auth_error=email_taken");
    }
    // Re-check at redeem time: the cap may have filled since the link was sent.
    if (await atCapacity(deps, email)) return redirect("/?auth_error=capacity");
    const existed = await findUserByEmail(deps.kv, email);
    const user = existed ?? await getOrCreateUserByEmail(deps.kv, email, deps.ids);
    if (existed === null) await warnIfAboveDesign(deps);
    // A link to the second address proves that one, and nothing about the account's own.
    if (user.emailVerified || email !== user.email) {
      return await sessionResponse(deps, req, user.id, "/");
    }
    if (!await claimAccount(deps.kv, user.id, deps.ids)) {
      return redirect("/?auth_error=link_expired");
    }
    return await sessionResponse(deps, req, user.id, "/?auth_error=account_claimed");
  }

  // ---- view-only browser session (owner 2026-11-12) ----
  // The PC asks with its device token (header, never the URL) and gets a link
  // that works once, for a minute. The token is not in the link.
  if (path === "/auth/device/view-link" && req.method === "POST") {
    const token = req.headers.get("x-plancel-token")?.trim() ?? "";
    const owner = token === "" ? null : await resolveDeviceToken(deps.kv, token);
    if (owner === null) return json({ error: "not logged in" }, 401);
    if (!(await attemptAllowed(deps, `view:${owner.userId}`))) {
      return json({ error: "rate limited" }, 429);
    }
    const code = await issueViewCode(deps.kv, owner.userId, owner.tokenId, deps.ids);
    return json({
      url: `${origin(req, deps)}/auth/view?c=${encodeURIComponent(code)}`,
      expiresInSec: VIEW_LINK_TTL_MS / 1000,
      sessionMinutes: VIEW_SESSION_TTL_MS / 60000,
      viewOnly: true,
    });
  }
  if (path === "/auth/view" && req.method === "GET") {
    // A browser that is already signed in keeps its own session: the link must
    // not downgrade it, nor switch it to another account's ledger.
    if (await requestUser(req, deps) !== null) return redirect("/");
    const sid = await openViewSession(deps.kv, url.searchParams.get("c") ?? "", deps.ids);
    if (sid === null) return redirect("/?auth_error=view_link");
    return redirect("/", {
      "set-cookie": sessionSetCookie(sid, VIEW_SESSION_TTL_MS / 1000, secure(req, deps)),
    });
  }

  if (path === "/auth/me" && req.method === "GET") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const sid = getCookie(req, SESSION_COOKIE);
    const session = sid === null ? null : await getSession(deps.kv, sid, deps.ids.nowMs());
    if (session !== null && session.view !== null) {
      // Who, and that it is view-only — and nothing a device token could not
      // already see: no feed address, no mail address, no token list.
      return json({
        email: user.email,
        displayName: user.displayName,
        uid: user.uid,
        viewOnly: true,
        viewExpiresAt: Temporal.Instant.fromEpochMilliseconds(session.view.expiresAt).toString(),
        google: false,
        googleError: null,
        icsPath: null,
        mailAddress: null,
        hasApiToken: false,
        apiTokens: [],
        line: { linked: false },
        altEmail: null,
        hasPassword: true,
        emailVerified: true,
      });
    }
    // Admins additionally see the user count and the 100-user warning flag.
    const isAdmin = deps.adminEmails?.has(user.email) ?? false;
    const adminExtras = isAdmin
      ? await (async () => {
        const userCount = await countUsers(deps.kv);
        return { admin: true, userCount, capacityWarning: userCount >= ADMIN_WARN_USERS };
      })()
      : {};
    // Accounts predating メール転送 have no secret yet; issuing it here is the
    // one write /auth/me makes, and only once per account.
    const mailSecret = user.mailSecret ?? await ensureMailSecret(deps.kv, user.id, deps.ids);
    const apiTokens = await listApiTokens(deps.kv, user.id, deps.ids);
    return json({
      email: user.email,
      google: user.google !== null && user.google.error === null,
      googleError: user.google?.error ?? null,
      icsPath: `/calendar/${user.icsSecret}.ics`,
      // 予約確認メールの転送先。null = この環境では未提供 (domain 未設定).
      mailAddress: mailAddressOf(mailSecret, deps),
      // `hasApiToken` is kept for older clients; `apiTokens` is the real list.
      hasApiToken: apiTokens.length > 0,
      apiTokens,
      // Only whether a LINE account is linked — the raw LINE userId is an
      // identifier for the messaging platform and never leaves the server.
      line: { linked: user.lineUserId !== null },
      // False = this server sends no mail, so an account with no LINE hears of no deadline.
      mailOn: deps.sendMagicLink !== null,
      displayName: user.displayName,
      uid: user.uid,
      altEmail: user.altEmail,
      hasPassword: user.passwordHash !== null,
      emailVerified: user.emailVerified,
      notifyLeadDays: user.notifyLeadDays,
      notifyShared: user.notifyShared,
      ...adminExtras,
    });
  }

  // Email + password signup (メール所有は未確認のまま作成; owner 2026-07-23).
  if (path === "/auth/register" && req.method === "POST") {
    const parsed = credentialsSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    if (
      !await attemptAllowed(deps, `signup:${source}`) ||
      !await attemptAllowed(deps, "signup:all", ALL_RATE_LIMIT)
    ) return json({ error: "rate limited" }, 429);
    const email = normalizeEmail(parsed.data.email);
    if (await findUserByEmail(deps.kv, email) !== null) {
      return json({ error: "email_taken" }, 409);
    }
    if (await atCapacity(deps, email, { unverified: true })) {
      return json({ error: "capacity" }, 403);
    }
    const user = await createUserByEmail(deps.kv, email, deps.ids, {
      emailVerified: false,
      passwordHash: await hashPassword(parsed.data.password),
    });
    // Taken while the password was being hashed: whoever holds it now, it is not this caller's.
    if (user === null) return json({ error: "email_taken" }, 409);
    await warnIfAboveDesign(deps);
    return await sessionResponse(deps, req, user.id, "/");
  }

  if (path === "/auth/login" && req.method === "POST") {
    const parsed = loginSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid" }, 400);
    const identifier = parsed.data.email.trim().toLowerCase();
    // Per caller too: counted by the address alone, a stranger's wrong guesses lock the person out.
    if (!await attemptAllowed(deps, `login:${source}:${identifier}`)) {
      return json({ error: "rate limited" }, 429);
    }
    const user = identifier.includes("@")
      ? await findUserByEmail(deps.kv, identifier)
      : (uidSchema.safeParse(identifier).success ? await findUserByUid(deps.kv, identifier) : null);
    if (user === null || user.passwordHash === null) {
      return json({ error: "bad_credentials" }, 401);
    }
    const right = await verifyPassword(parsed.data.password, user.passwordHash);
    // Checking takes a while, and the password may have been dropped meanwhile (claimAccount).
    if (!right || (await getUser(deps.kv, user.id))?.passwordHash !== user.passwordHash) {
      return json({ error: "bad_credentials" }, 401);
    }
    return await sessionResponse(deps, req, user.id, "/");
  }

  // Set / change own password (enables password login for Google accounts).
  if (path === "/auth/password" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const parsed = passwordSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    const passwordHash = await hashPassword(parsed.data.password);
    // Only over the password it was asked against: hashing takes a while (claimAccount again).
    const done = await updateUser(
      deps.kv,
      user.id,
      (u) => u.passwordHash === user.passwordHash ? { ...u, passwordHash } : u,
      deps.ids,
    );
    if (done?.passwordHash !== passwordHash) return json({ error: "conflict" }, 409);
    return json({ ok: true });
  }

  // Profile: display name (non-unique) / unique uid / additional login email.
  if (path === "/auth/profile" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const parsed = profileSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid", issues: parsed.error.issues }, 400);
    if (parsed.data.uid !== undefined) {
      // Reserved uids are claimable only by admin accounts (owner plan:
      // developer takes `admin` / `torifo` from their own マイページ).
      const isAdmin = deps.adminEmails?.has(user.email) ?? false;
      if (RESERVED_UIDS.has(parsed.data.uid) && !isAdmin) {
        return json({ error: "uid_reserved" }, 403);
      }
      // 6+ for the public; admins claiming a reserved uid may go shorter.
      if (
        parsed.data.uid.length < MIN_PUBLIC_UID_LEN &&
        !(isAdmin && RESERVED_UIDS.has(parsed.data.uid))
      ) {
        return json({ error: "uid_too_short" }, 400);
      }
      if (!await setUid(deps.kv, user.id, parsed.data.uid, deps.ids, parsed.data.displayName)) {
        return json({ error: "uid_taken" }, 409);
      }
    } else if (parsed.data.displayName !== undefined) {
      const displayName = parsed.data.displayName;
      await updateUser(deps.kv, user.id, (u) => ({ ...u, displayName }), deps.ids);
    }
    if (parsed.data.notifyLeadDays !== undefined || parsed.data.notifyShared !== undefined) {
      const lead = parsed.data.notifyLeadDays;
      const shared = parsed.data.notifyShared;
      await updateUser(deps.kv, user.id, (u) => ({
        ...u,
        ...(lead !== undefined ? { notifyLeadDays: [...new Set(lead)].sort((a, b) => a - b) } : {}),
        ...(shared !== undefined ? { notifyShared: shared } : {}),
      }), deps.ids);
    }
    if (parsed.data.altEmail === null) {
      if (!await clearAltEmail(deps.kv, user.id, deps.ids)) return json({ error: "conflict" }, 409);
    } else if (parsed.data.altEmail !== undefined) {
      const holder = await findUserByEmail(deps.kv, parsed.data.altEmail);
      if (holder !== null && holder.id !== user.id) return json({ error: "email_taken" }, 409);
      if (holder === null) {
        return await mailLink(req, deps, source, parsed.data.altEmail, user.id) ??
          json({ ok: true, altEmailPending: true });
      }
    }
    return json({ ok: true });
  }

  // Personal API tokens for MCP (per device since 2026-10-13, issue #1).
  // Listing and revoking are GUI-only on purpose: `requestUser`, never
  // `resolveIdentity` — a leaked token must not be able to enumerate or kill
  // the other devices.
  if (path === "/auth/token" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const body = tokenNameSchema.safeParse(await readJson(req) ?? {});
    const name = body.success && body.data.name !== undefined ? body.data.name : "MCP（手動発行）";
    try {
      const issued = await issueApiToken(deps.kv, user.id, deps.ids, { name, kind: "manual" });
      if (issued === null) return json({ error: "not logged in" }, 401);
      return json({ token: issued.token, id: issued.record.id, name: issued.record.name });
    } catch (err) {
      if (err instanceof ApiTokenLimitError) return json({ error: "token_limit" }, 403);
      throw err;
    }
  }
  // ---- device pairing (issue #1): the PC side is anonymous, the phone side is session-only ----
  if (path === "/auth/device/code" && req.method === "POST") {
    if (
      !await attemptAllowed(deps, `device:${source}`) ||
      !await attemptAllowed(deps, "device:all", ALL_RATE_LIMIT)
    ) return json({ error: "rate limited" }, 429);
    const body = (await readJson(req) ?? {}) as { client_name?: unknown };
    const made = await createDeviceCode({ kv: deps.kv, ids: deps.ids }, body.client_name);
    if (!made.ok) {
      return made.error === "invalid_client_name"
        ? json({ error: "invalid" }, 400)
        : json({ error: "unavailable" }, 503);
    }
    const origin = deps.baseUrl ?? url.origin;
    return json({
      device_code: made.device_code,
      user_code: made.user_code,
      verification_uri: `${origin}/#pair`,
      expires_in: made.expires_in,
      interval: made.interval,
    });
  }
  if (path === "/auth/device/token" && req.method === "POST") {
    const body = (await readJson(req) ?? {}) as { device_code?: unknown };
    if (typeof body.device_code !== "string" || body.device_code === "") {
      return json({ error: "invalid_grant" }, 400);
    }
    const polled = await pollDeviceToken({ kv: deps.kv, ids: deps.ids }, body.device_code);
    if (!polled.ok) return json({ error: polled.error }, 400);
    return json({
      access_token: polled.access_token,
      token_id: polled.token_id,
      account: polled.account,
    });
  }
  if (path === "/auth/device/pending" && req.method === "GET") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    if (!(await attemptAllowed(deps, `pair:${user.id}`))) {
      return json({ error: "rate limited" }, 429);
    }
    const code = url.searchParams.get("code") ?? "";
    const view = await lookupPending({ kv: deps.kv, ids: deps.ids }, code);
    if (view === null) return json({ error: "not found" }, 404);
    return json({
      client_name: view.client_name,
      requestedAt: view.requested_at,
      expiresInSec: view.expires_in_sec,
      account: { label: accountLabelOf(user) },
    });
  }
  if ((path === "/auth/device/approve" || path === "/auth/device/deny") && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    if (!(await attemptAllowed(deps, `pair:${user.id}`))) {
      return json({ error: "rate limited" }, 429);
    }
    const body = (await readJson(req) ?? {}) as { code?: unknown; name?: unknown };
    const code = typeof body.code === "string" ? body.code : "";
    const name = typeof body.name === "string"
      ? body.name.replaceAll(/[\p{Cc}]/gu, "").trim().slice(0, 60)
      : undefined;
    const result = path.endsWith("/approve")
      ? await approveDevice({ kv: deps.kv, ids: deps.ids }, user, code, name)
      : await denyDevice({ kv: deps.kv, ids: deps.ids }, code);
    if (result.ok) return json({ ok: true });
    if (result.error === "not_found") return json({ error: "not found" }, 404);
    if (result.error === "already_decided") return json({ error: "already_decided" }, 409);
    return json({ error: "token_limit" }, 403);
  }

  if (path === "/auth/tokens" && req.method === "GET") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    return json({ tokens: await listApiTokens(deps.kv, user.id, deps.ids) });
  }
  if (path.startsWith("/auth/tokens/") && req.method === "DELETE") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const id = decodeURIComponent(path.slice("/auth/tokens/".length));
    if (id === "" || id.includes("/")) return json({ error: "not found" }, 404);
    const ok = await revokeApiTokenById(deps.kv, user.id, id);
    return ok ? json({ ok: true }) : json({ error: "not found" }, 404);
  }

  // LINE 連携 (per-user, owner 2026-07-27): POST issues a short code the user
  // types into the LINE chat — the webhook trusts that code, never a LINE
  // userId claimed elsewhere. DELETE drops the link. Issuing a code is a
  // GUI-only flow like uid claiming and account linking, so it is not exposed
  // over MCP.
  if (path === "/auth/line/code" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    if (!await attemptAllowed(deps, `linecode:${user.id}`)) {
      return json({ error: "rate limited" }, 429);
    }
    const code = await issueLineLinkCode(deps.kv, user.id, deps.ids);
    if (code === null) return json({ error: "not logged in" }, 401);
    return json({ code, expiresInSec: LINE_CODE_TTL_MS / 1000 });
  }
  if (path === "/auth/line" && req.method === "DELETE") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    await unlinkLineUser(deps.kv, user.id, deps.ids);
    return json({ ok: true });
  }

  if (path === "/auth/logout" && req.method === "POST") {
    const sid = getCookie(req, SESSION_COOKIE);
    if (sid !== null) await deleteSession(deps.kv, sid);
    return json({ ok: true }, 200, { "set-cookie": sessionClearCookie(secure(req, deps)) });
  }

  // 退会 (account deletion): irreversible. `confirm` must equal the account's
  // own email (typo guard); we tear down the Google calendar best-effort, wipe
  // every KV key the user owns, and expire this request's session cookie.
  if (path === "/auth/account" && req.method === "DELETE") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const parsed = deleteAccountSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid" }, 400);
    if (normalizeEmail(parsed.data.confirm) !== normalizeEmail(user.email)) {
      return json({ error: "confirm_mismatch" }, 400);
    }
    await deleteGoogleCalendar(deps, user);
    await deleteAccount(deps.kv, user.id, deps.ids);
    return json({ ok: true }, 200, { "set-cookie": sessionClearCookie(secure(req, deps)) });
  }

  if (path === "/auth/adopt" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const parsed = adoptReqSchema.safeParse(await readJson(req));
    if (!parsed.success) return json({ error: "invalid" }, 400);
    const token = parsed.data.token;
    if (token === user.ledgerId) return json({ adopted: false, reason: "same" });
    if ((await listReservations(deps.kv, user.ledgerId)).length > 0) {
      return json({ adopted: false, reason: "ledger_not_empty" });
    }
    if ((await listReservations(deps.kv, token)).length === 0) {
      return json({ adopted: false, reason: "token_empty" });
    }
    await adoptLedger(deps.kv, user.id, token, deps.ids);
    return json({ adopted: true });
  }

  if (path === "/auth/ics/rotate" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const next = await rotateIcsSecret(deps.kv, user.id, deps.ids);
    return json({ icsPath: `/calendar/${next?.icsSecret}.ics` });
  }

  // Retires a leaked 転送先アドレス: whoever holds the old one can add candidates
  // to this ledger, and the old local part stops resolving immediately.
  if (path === "/auth/mail/rotate" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    const next = await rotateMailSecret(deps.kv, user.id, deps.ids);
    return json({ mailAddress: mailAddressOf(next?.mailSecret ?? null, deps) });
  }

  // Lets the UI clear a broken Google link ("再接続" flow restarts OAuth).
  if (path === "/auth/google/unlink" && req.method === "POST") {
    const user = await requestUser(req, deps);
    if (user === null) return json({ error: "not logged in" }, 401);
    await linkGoogle(deps.kv, user.id, null, deps.ids);
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
}
