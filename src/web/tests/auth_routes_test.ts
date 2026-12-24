import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@^1.0.19";
import {
  type AuthDeps,
  baseUrlFrom,
  handleAuthApi,
  isAuthPath,
  requestUser,
  resolveIdentity,
  sourceOf,
} from "../auth/routes.ts";
import { handleUserLookup } from "../api.ts";
import {
  type AuthIds,
  consumeLineLinkCode,
  findUserByApiToken,
  findUserByEmail,
  findUserByIcsSecret,
  findUserByLineUserId,
  findUserByMailSecret,
  findUserByUid,
  getOrCreateUserByEmail,
  getUser,
  LINE_CODE_TTL_MS,
  linkLineUser,
} from "../users.ts";
import { createReservation, listReservations } from "../store.ts";
import { makeAuthIds } from "./users_test.ts";

function b64url(s: string): string {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Fake Google token endpoint issuing one person's sub/email id_token. */
function fakeGoogleFetch(
  opts: { refreshToken?: string | null; sub?: string; email?: string } = {},
): typeof fetch {
  return ((input: URL | RequestInfo) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      const claims = { sub: opts.sub ?? "g-sub-1", email: opts.email ?? "g@example.com" };
      const idToken = `h.${b64url(JSON.stringify(claims))}.s`;
      return Promise.resolve(
        new Response(JSON.stringify({
          access_token: "at-1",
          id_token: idToken,
          ...(opts.refreshToken === null ? {} : { refresh_token: opts.refreshToken ?? "rt-1" }),
        })),
      );
    }
    return Promise.resolve(new Response("{}", { status: 500 }));
  }) as typeof fetch;
}

function makeDeps(kv: Deno.Kv, over: Partial<AuthDeps> = {}): AuthDeps {
  return {
    kv,
    ids: makeAuthIds(),
    fetchFn: fakeGoogleFetch(),
    google: { clientId: "cid", clientSecret: "sec" },
    sendMagicLink: null,
    kek: undefined,
    ...over,
  };
}

async function withKv(fn: (kv: Deno.Kv) => Promise<void>) {
  const kv = await Deno.openKv(":memory:");
  try {
    await fn(kv);
  } finally {
    kv.close();
  }
}

const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(new URL(path, "https://app.test"), {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

function cookieOf(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

/** The whole trip to Google and back in one browser, which holds `cookie` when it starts. */
async function viaGoogle(deps: AuthDeps, path = "/auth/google", cookie = ""): Promise<Response> {
  const start = await handleAuthApi(req("GET", path, undefined, { cookie }), deps);
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  return await handleAuthApi(
    req("GET", `/auth/callback?code=c&state=${state}`, undefined, {
      cookie: `${cookie}; ${cookieOf(start)}`,
    }),
    deps,
  );
}

const emailOf = async (deps: AuthDeps, res: Response) =>
  (await (await handleAuthApi(req("GET", "/auth/me", undefined, { cookie: cookieOf(res) }), deps))
    .json()).email;

Deno.test("isAuthPath", () => {
  assertEquals(isAuthPath("/auth/google"), true);
  assertEquals(isAuthPath("/api/reservations"), false);
});

Deno.test("google login: start redirects with PKCE, callback creates user + session", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const start = await handleAuthApi(req("GET", "/auth/google"), deps);
    assertEquals(start.status, 302);
    const loc = new URL(start.headers.get("location") ?? "");
    assertEquals(loc.searchParams.get("client_id"), "cid");
    assertEquals(loc.searchParams.get("code_challenge_method"), "S256");
    assertStringIncludes(loc.searchParams.get("scope") ?? "", "calendar.app.created");
    const state = loc.searchParams.get("state") ?? "";

    const cb = await handleAuthApi(
      req("GET", `/auth/callback?code=abc&state=${state}`, undefined, { cookie: cookieOf(start) }),
      deps,
    );
    assertEquals(cb.status, 302);
    assertEquals(cb.headers.get("location"), "/");
    const cookie = cookieOf(cb);
    assertStringIncludes(cookie, "plancel_session=");

    const me = await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps);
    assertEquals(me.status, 200);
    const body = await me.json();
    assertEquals(body.email, "g@example.com");
    assertEquals(body.google, true);
    assertStringIncludes(body.icsPath, "/calendar/");
    assertEquals(body.mailOn, false); // these deps send no mail
  });
});

Deno.test("google callback without a refresh token marks the link reauth", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, { fetchFn: fakeGoogleFetch({ refreshToken: null }) });
    const cb = await viaGoogle(deps);
    const me = await handleAuthApi(
      req("GET", "/auth/me", undefined, { cookie: cookieOf(cb) }),
      deps,
    );
    const body = await me.json();
    assertEquals(body.google, false);
    assertEquals(body.googleError, "reauth");
  });
});

Deno.test("callback with a stale state redirects to an auth_error", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const cb = await handleAuthApi(req("GET", "/auth/callback?code=c&state=unknown"), deps);
    assertEquals(cb.status, 302);
    assertStringIncludes(cb.headers.get("location") ?? "", "auth_error=state_expired");
  });
});

Deno.test("magic link: send -> verify -> me -> logout", async () => {
  await withKv(async (kv) => {
    const sent: string[] = [];
    const deps = makeDeps(kv, {
      sendMagicLink: (_email, url) => {
        sent.push(url);
        return Promise.resolve();
      },
    });
    const send = await handleAuthApi(
      req("POST", "/auth/email", { email: "fam@example.com" }),
      deps,
    );
    assertEquals(send.status, 200);
    const token = new URL(sent[0] ?? "").searchParams.get("token") ?? "";
    assertEquals(token.length > 0, true);

    const verify = await handleAuthApi(req("GET", `/auth/verify?token=${token}`), deps);
    assertEquals(verify.status, 302);
    const cookie = cookieOf(verify);

    const me = await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps);
    assertEquals((await me.json()).email, "fam@example.com");

    const out = await handleAuthApi(req("POST", "/auth/logout", undefined, { cookie }), deps);
    assertEquals(out.status, 200);
    const me2 = await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps);
    assertEquals(me2.status, 401);
  });
});

Deno.test("magic link send is 503 when email login is not configured", async () => {
  await withKv(async (kv) => {
    const res = await handleAuthApi(
      req("POST", "/auth/email", { email: "a@b.jp" }),
      makeDeps(kv),
    );
    assertEquals(res.status, 503);
  });
});

Deno.test("signup cap: new accounts refused at maxUsers, existing users still log in", async () => {
  await withKv(async (kv) => {
    const sent: string[] = [];
    const deps = makeDeps(kv, {
      maxUsers: 1,
      sendMagicLink: (_email, url) => {
        sent.push(url);
        return Promise.resolve();
      },
    });
    // first user fills the cap
    await handleAuthApi(req("POST", "/auth/email", { email: "first@example.com" }), deps);
    const t1 = new URL(sent[0] ?? "").searchParams.get("token") ?? "";
    assertEquals((await handleAuthApi(req("GET", `/auth/verify?token=${t1}`), deps)).status, 302);

    // second address: refused at send time
    const second = await handleAuthApi(
      req("POST", "/auth/email", { email: "second@example.com" }),
      deps,
    );
    assertEquals(second.status, 403);
    assertEquals((await second.json()).error, "capacity");

    // Google login for a NEW identity: redirected to the capacity error
    const cb = await viaGoogle(deps);
    assertStringIncludes(cb.headers.get("location") ?? "", "auth_error=capacity");

    // the EXISTING user still gets a fresh magic link + login
    const again = await handleAuthApi(
      req("POST", "/auth/email", { email: "first@example.com" }),
      deps,
    );
    assertEquals(again.status, 200);

    // guaranteed member: allowed past a FULL cap (家族の保険)
    const withAllow = makeDeps(kv, {
      maxUsers: 1,
      allowedEmails: new Set(["family@example.com"]),
      sendMagicLink: (_email, url) => {
        sent.push(url);
        return Promise.resolve();
      },
    });
    assertEquals(
      (await handleAuthApi(req("POST", "/auth/email", { email: "Family@Example.com" }), withAllow))
        .status,
      200,
    );

    // cap disabled (0) lets new users in again
    const open = makeDeps(kv, {
      maxUsers: 0,
      sendMagicLink: (_email, url) => {
        sent.push(url);
        return Promise.resolve();
      },
    });
    assertEquals(
      (await handleAuthApi(req("POST", "/auth/email", { email: "second@example.com" }), open))
        .status,
      200,
    );
  });
});

Deno.test("adopt takes over a pre-login token ledger once, while empty", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    const deps = makeDeps(kv, {
      ids,
      sendMagicLink: () => Promise.resolve(),
      devUserEmail: "me@example.com",
    });
    // old browser-token ledger with one reservation
    await createReservation(kv, "old-token", {
      plan: null,
      service: "宿",
      startsAt: "2026-08-01T15:00:00+09:00",
      endsAt: null,
      amount: null,
      location: null,
      policy: "unknown",
      confirmed: false,
    }, ids);

    const ok = await handleAuthApi(req("POST", "/auth/adopt", { token: "old-token" }), deps);
    assertEquals((await ok.json()).adopted, true);
    const user = await findUserByEmail(kv, "me@example.com");
    assertEquals(user?.ledgerId, "old-token");

    // second adopt attempt: ledger no longer empty -> refused
    const again = await handleAuthApi(req("POST", "/auth/adopt", { token: "other" }), deps);
    assertEquals((await again.json()).adopted, false);
  });
});

Deno.test("password auth: register -> login (wrong pw rejected) -> me", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "IC@icloud.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(reg.status, 302);
    const cookie = cookieOf(reg);

    const me = await (await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps))
      .json();
    assertEquals(me.email, "ic@icloud.com");
    assertEquals(me.hasPassword, true);
    assertEquals(me.emailVerified, false); // password signup = unverified

    // duplicate register refused
    const dup = await handleAuthApi(
      req("POST", "/auth/register", { email: "ic@icloud.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(dup.status, 409);

    const bad = await handleAuthApi(
      req("POST", "/auth/login", { email: "ic@icloud.com", password: "wrongwrong1" }),
      deps,
    );
    assertEquals(bad.status, 401);
    const good = await handleAuthApi(
      req("POST", "/auth/login", { email: "ic@icloud.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(good.status, 302);
  });
});

Deno.test("google login with an UNVERIFIED same-address account is refused (no auto-merge)", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, {
      fetchFn: fakeGoogleFetch(), // claims g@example.com
    });
    await handleAuthApi(
      req("POST", "/auth/register", { email: "g@example.com", password: "hunter2secret" }),
      deps,
    );
    const cb = await viaGoogle(deps);
    assertStringIncludes(cb.headers.get("location") ?? "", "auth_error=email_taken");
  });
});

Deno.test("link mode attaches Google to the logged-in account and verifies it", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "g@example.com", password: "hunter2secret" }),
      deps,
    );
    const cb = await viaGoogle(deps, "/auth/google?link=1", cookieOf(reg));
    assertEquals(cb.headers.get("location"), "/");
    const me = await (await handleAuthApi(
      req("GET", "/auth/me", undefined, { cookie: cookieOf(cb) }),
      deps,
    )).json();
    assertEquals(me.google, true);
    assertEquals(me.emailVerified, true); // link verified the account
  });
});

Deno.test("profile: display name free-form, uid unique, alt email becomes a login id", async () => {
  await withKv(async (kv) => {
    const sent: string[] = [];
    const deps = makeDeps(kv, {
      devUserEmail: "me@example.com",
      sendMagicLink: (_email, url) => {
        sent.push(url);
        return Promise.resolve();
      },
    });
    const ok = await handleAuthApi(
      req("POST", "/auth/profile", { displayName: "あきと", uid: "akitosan" }),
      deps,
    );
    assertEquals(ok.status, 200);

    // lowercase letters only, 6+ for ordinary users
    const badFormat = await handleAuthApi(req("POST", "/auth/profile", { uid: "akito_1" }), deps);
    assertEquals(badFormat.status, 400);
    const tooShort = await handleAuthApi(req("POST", "/auth/profile", { uid: "akito" }), deps);
    assertEquals((await tooShort.json()).error, "uid_too_short");

    // another user cannot take the same uid, but may share the display name
    const other = makeDeps(kv, { devUserEmail: "other@example.com" });
    const clash = await handleAuthApi(req("POST", "/auth/profile", { uid: "akitosan" }), other);
    assertEquals(clash.status, 409);

    // reserved uids: refused for ordinary users, claimable by admin accounts
    const reserved = await handleAuthApi(req("POST", "/auth/profile", { uid: "torifo" }), other);
    assertEquals(reserved.status, 403);
    assertEquals((await reserved.json()).error, "uid_reserved");
    const adminDeps = makeDeps(kv, {
      devUserEmail: "boss@example.com",
      adminEmails: new Set(["boss@example.com"]),
    });
    // reserved AND shorter than 6 — allowed only because the claimer is admin
    const claimed = await handleAuthApi(req("POST", "/auth/profile", { uid: "admin" }), adminDeps);
    assertEquals(claimed.status, 200);
    const sameName = await handleAuthApi(
      req("POST", "/auth/profile", { displayName: "あきと" }),
      other,
    );
    assertEquals(sameName.status, 200);

    // uid + password also logs in (owner 2026-07-23: uid OR email)
    await handleAuthApi(req("POST", "/auth/password", { password: "hunter2secret" }), deps);
    const uidLogin = await handleAuthApi(
      req("POST", "/auth/login", { email: "akitosan", password: "hunter2secret" }),
      makeDeps(kv),
    );
    assertEquals(uidLogin.status, 302);
    const unknownUid = await handleAuthApi(
      req("POST", "/auth/login", { email: "nobodyx", password: "hunter2secret" }),
      makeDeps(kv),
    );
    assertEquals(unknownUid.status, 401);

    // alt email (once its mailbox is proven) + password -> can log in with the icloud address
    await handleAuthApi(req("POST", "/auth/profile", { altEmail: "Me@icloud.com" }), deps);
    await handleAuthApi(req("GET", sent[0] ?? ""), deps);
    await handleAuthApi(req("POST", "/auth/password", { password: "hunter2secret" }), deps);
    const login = await handleAuthApi(
      req("POST", "/auth/login", { email: "me@icloud.com", password: "hunter2secret" }),
      makeDeps(kv),
    );
    assertEquals(login.status, 302);

    // Clearing the field removes the address: it no longer signs in.
    const cleared = await handleAuthApi(req("POST", "/auth/profile", { altEmail: null }), deps);
    assertEquals(cleared.status, 200);
    const after = await handleAuthApi(
      req("POST", "/auth/login", { email: "me@icloud.com", password: "hunter2secret" }),
      makeDeps(kv),
    );
    assertEquals(after.status === 302, false);
  });
});

Deno.test("personal API token: issue -> act as user -> a second issue keeps the first -> revoke by id", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, { devUserEmail: "me@example.com" });
    const first = await (await handleAuthApi(req("POST", "/auth/token"), deps)).json();

    // the token resolves to the user's ledger WITHOUT any session/dev context
    const plain = makeDeps(kv); // no devUserEmail
    const who = await resolveIdentity(
      req("GET", "/api/reservations", undefined, { "x-plancel-token": first.token }),
      plain,
    );
    assertEquals(who.user?.email, "me@example.com");
    assertEquals(who.ledger, who.user?.ledgerId);

    // Issuing again is a SECOND device, not a rotation (issue #1): the first keeps working.
    const second = await (await handleAuthApi(req("POST", "/auth/token"), deps)).json();
    for (const t of [first.token, second.token]) {
      const id = await resolveIdentity(
        req("GET", "/api/reservations", undefined, { "x-plancel-token": t }),
        plain,
      );
      assertEquals(id.user?.email, "me@example.com");
    }

    // revoking one by id kills only that one; /auth/me reflects the count
    await handleAuthApi(req("DELETE", `/auth/tokens/${second.id}`), deps);
    const gone = await resolveIdentity(
      req("GET", "/api/reservations", undefined, { "x-plancel-token": second.token }),
      plain,
    );
    assertEquals(gone.ledger, null);
    const still = await resolveIdentity(
      req("GET", "/api/reservations", undefined, { "x-plancel-token": first.token }),
      plain,
    );
    assertEquals(still.user?.email, "me@example.com");
    const me = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(me.hasApiToken, true);
    assertEquals(me.apiTokens.length, 1);
  });
});

// ---- mail intake address (メール転送, owner 2026-07-27) ----

Deno.test("転送先アドレス: /auth/me shows it only with a receiving domain, rotate replaces it", async () => {
  await withKv(async (kv) => {
    // One generator for both deps: two would hand out the same "random" token.
    const ids = makeAuthIds();
    // No PLANCEL_INBOUND_DOMAIN → the feature is simply not offered.
    const off = makeDeps(kv, { ids, devUserEmail: "me@example.com" });
    const noDomain = await (await handleAuthApi(req("GET", "/auth/me"), off)).json();
    assertEquals(noDomain.mailAddress, null);

    const deps = makeDeps(kv, {
      ids,
      devUserEmail: "me@example.com",
      inboundDomain: "ferouhelee.resend.app",
    });
    const me = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertStringIncludes(me.mailAddress, "@ferouhelee.resend.app");
    assertStringIncludes(me.mailAddress, "p-");
    const user = await findUserByEmail(kv, "me@example.com");
    assertEquals((await findUserByMailSecret(kv, user?.mailSecret ?? ""))?.id, user?.id);

    // Rotation: the leaked address stops resolving, the new one is returned.
    assertEquals((await handleAuthApi(req("POST", "/auth/mail/rotate"), makeDeps(kv))).status, 401);
    const rotated = await (await handleAuthApi(req("POST", "/auth/mail/rotate"), deps)).json();
    assertNotEquals(rotated.mailAddress, me.mailAddress);
    assertEquals(await findUserByMailSecret(kv, user?.mailSecret ?? ""), null);
    const after = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(after.mailAddress, rotated.mailAddress);
  });
});

// ---- per-user LINE linking (owner 2026-07-27) ----

const CODE_CREATED_MS = Temporal.Instant.from("2026-07-21T00:00:00.000Z").epochMilliseconds;

Deno.test("LINE 連携: code issuance is logged-in only, re-issue invalidates, unlink clears", async () => {
  await withKv(async (kv) => {
    // logged out
    assertEquals((await handleAuthApi(req("POST", "/auth/line/code"), makeDeps(kv))).status, 401);

    const deps = makeDeps(kv, { devUserEmail: "me@example.com" });
    const before = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(before.line, { linked: false });

    const first = await handleAuthApi(req("POST", "/auth/line/code"), deps);
    assertEquals(first.status, 200);
    const firstBody = await first.json();
    assertEquals(firstBody.code.length, 8);
    assertEquals(firstBody.expiresInSec, LINE_CODE_TTL_MS / 1000);

    // re-issuing kills the previous code; only the newest one links
    const second = (await (await handleAuthApi(req("POST", "/auth/line/code"), deps)).json()).code;
    assertEquals(await consumeLineLinkCode(kv, firstBody.code, CODE_CREATED_MS), null);
    const user = await findUserByEmail(kv, "me@example.com");
    assertEquals(await consumeLineLinkCode(kv, second, CODE_CREATED_MS), user?.id);

    // /auth/me reflects a link but never exposes the LINE userId itself
    await linkLineUser(kv, user?.id ?? "", "U-me", deps.ids);
    const linked = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(linked.line, { linked: true });
    assertEquals(JSON.stringify(linked).includes("U-me"), false);

    // DELETE /auth/line unlinks (401 without a session)
    assertEquals((await handleAuthApi(req("DELETE", "/auth/line"), makeDeps(kv))).status, 401);
    const del = await handleAuthApi(req("DELETE", "/auth/line"), deps);
    assertEquals(del.status, 200);
    assertEquals(await findUserByLineUserId(kv, "U-me"), null);
    const after = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(after.line, { linked: false });
  });
});

Deno.test("LINE 連携: code issuance is rate limited (10 / 15min)", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, { devUserEmail: "me@example.com" });
    for (let i = 0; i < 10; i++) {
      assertEquals((await handleAuthApi(req("POST", "/auth/line/code"), deps)).status, 200);
    }
    const blocked = await handleAuthApi(req("POST", "/auth/line/code"), deps);
    assertEquals(blocked.status, 429);
    // The password-login limiter has its own bucket — logins are unaffected.
    await handleAuthApi(req("POST", "/auth/password", { password: "hunter2secret" }), deps);
    const login = await handleAuthApi(
      req("POST", "/auth/login", { email: "me@example.com", password: "hunter2secret" }),
      makeDeps(kv),
    );
    assertEquals(login.status, 302);
  });
});

Deno.test("admin /auth/me carries userCount and warns at 100 users", async () => {
  await withKv(async (kv) => {
    const ids = makeAuthIds();
    for (let i = 0; i < 99; i++) {
      await getOrCreateUserByEmail(kv, `u${i}@example.com`, ids);
    }
    const deps = makeDeps(kv, {
      ids,
      maxUsers: 0,
      devUserEmail: "admin@example.com", // becomes the 100th user
      adminEmails: new Set(["admin@example.com"]),
    });
    const body = await (await handleAuthApi(req("GET", "/auth/me"), deps)).json();
    assertEquals(body.admin, true);
    assertEquals(body.userCount, 100);
    assertEquals(body.capacityWarning, true);

    // non-admin users never see the counters
    const plain = makeDeps(kv, { ids, maxUsers: 0, devUserEmail: "u1@example.com" });
    const p = await (await handleAuthApi(req("GET", "/auth/me"), plain)).json();
    assertEquals("userCount" in p, false);
    assertEquals("capacityWarning" in p, false);
  });
});

Deno.test("退会: deletes the account + indexes + reservations, and frees a capacity slot", async () => {
  await withKv(async (kv) => {
    // maxUsers=1 so the freed slot is observable. A real session (cookie) is
    // used, NOT devUserEmail — dev auto-login would re-create the user on the
    // next /auth/me and defeat the "session no longer resolves" assertion.
    const deps = makeDeps(kv, { maxUsers: 1 });
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "gone@example.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(reg.status, 302);
    const cookie = cookieOf(reg);

    // give the account a uid, an API token, a LINE link, and two reservations
    await handleAuthApi(req("POST", "/auth/profile", { uid: "goneuser" }, { cookie }), deps);
    const apiToken =
      (await (await handleAuthApi(req("POST", "/auth/token", undefined, { cookie }), deps)).json())
        .token;
    const user = await findUserByEmail(kv, "gone@example.com");
    if (user === null) throw new Error("expected the registered user to exist");
    const userId = user.id;
    const ledger = user.ledgerId;
    await linkLineUser(kv, userId, "U-gone", deps.ids);
    for (const service of ["宿A", "宿B"]) {
      await createReservation(kv, ledger, {
        plan: null,
        service,
        startsAt: "2026-08-01T15:00:00+09:00",
        endsAt: null,
        amount: null,
        location: null,
        policy: "unknown",
        confirmed: false,
      }, deps.ids);
    }
    assertEquals((await listReservations(kv, ledger)).length, 2);

    // cap is full: a brand-new signup is refused
    const full = await handleAuthApi(
      req("POST", "/auth/register", { email: "new@example.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(full.status, 403);

    // confirm mismatch -> 400 and nothing is deleted
    const mismatch = await handleAuthApi(
      req("DELETE", "/auth/account", { confirm: "typo@example.com" }, { cookie }),
      deps,
    );
    assertEquals(mismatch.status, 400);
    assertEquals((await mismatch.json()).error, "confirm_mismatch");
    assertEquals(await findUserByEmail(kv, "gone@example.com") !== null, true);

    // real 退会 (confirm echoes the account email; casing is normalized)
    const del = await handleAuthApi(
      req("DELETE", "/auth/account", { confirm: "Gone@Example.com" }, { cookie }),
      deps,
    );
    assertEquals(del.status, 200);

    // the session no longer resolves
    const me = await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps);
    assertEquals(me.status, 401);

    // every index that pointed at the user is gone
    assertEquals(await getUser(kv, userId), null);
    assertEquals(await findUserByEmail(kv, "gone@example.com"), null);
    assertEquals(await findUserByUid(kv, "goneuser"), null);
    assertEquals(await findUserByApiToken(kv, apiToken), null);
    // the LINE sender must not resolve to a deleted account
    assertEquals(await findUserByLineUserId(kv, "U-gone"), null);

    // reservations are gone
    assertEquals((await listReservations(kv, ledger)).length, 0);

    // capacity freed: a brand-new signup now succeeds
    const fresh = await handleAuthApi(
      req("POST", "/auth/register", { email: "new@example.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(fresh.status, 302);
  });
});

Deno.test("退会: requires a session (401 when logged out)", async () => {
  await withKv(async (kv) => {
    const res = await handleAuthApi(
      req("DELETE", "/auth/account", { confirm: "x@y.jp" }),
      makeDeps(kv),
    );
    assertEquals(res.status, 401);
  });
});

Deno.test("resolveIdentity: session ledger, demo suffix, admin header, anonymous", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, { devUserEmail: "dev@local", adminToken: "adm1n" });
    const who = await resolveIdentity(req("GET", "/api/reservations"), deps);
    assertEquals(who.user?.email, "dev@local");
    assertEquals(who.ledger, who.user?.ledgerId);

    const demo = await resolveIdentity(
      req("GET", "/api/reservations", undefined, { "x-plancel-token": "whatever::demo" }),
      deps,
    );
    assertEquals(demo.ledger, `${who.user?.ledgerId}::demo`);

    const noDev = makeDeps(kv, { adminToken: "adm1n" });
    const admin = await resolveIdentity(
      req("GET", "/api/reservations", undefined, {
        "x-plancel-admin": "adm1n",
        "x-plancel-token": "raw-ledger",
      }),
      noDev,
    );
    assertEquals(admin.user, null);
    assertEquals(admin.ledger, "raw-ledger");

    const anon = await resolveIdentity(
      req("GET", "/api/reservations", undefined, { "x-plancel-token": "raw-ledger" }),
      noDev,
    );
    assertEquals(anon.ledger, null);
  });
});

// ---- per-device API tokens (issue #1, 2026-10-13) ----

Deno.test("API tokens: issuing a second one does not revoke the first", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "two@example.com", password: "hunter2secret" }),
      deps,
    );
    const cookie = cookieOf(reg);
    const a = await (await handleAuthApi(
      req("POST", "/auth/token", { name: "MacBook" }, { cookie }),
      deps,
    )).json();
    const b = await (await handleAuthApi(
      req("POST", "/auth/token", { name: "iMac" }, { cookie }),
      deps,
    )).json();
    assertEquals(typeof a.token, "string");
    assertEquals(a.token !== b.token, true);
    // both resolve
    assertEquals((await findUserByApiToken(kv, a.token))?.email, "two@example.com");
    assertEquals((await findUserByApiToken(kv, b.token))?.email, "two@example.com");

    const list =
      await (await handleAuthApi(req("GET", "/auth/tokens", undefined, { cookie }), deps))
        .json();
    assertEquals(list.tokens.map((t: { name: string }) => t.name), ["MacBook", "iMac"]);
    assertEquals(list.tokens.every((t: { kind: string }) => t.kind === "manual"), true);
    // the secret never appears in the list
    assertEquals(JSON.stringify(list).includes(a.token), false);

    // revoke ONE: the other keeps working
    const del = await handleAuthApi(
      req("DELETE", `/auth/tokens/${a.id}`, undefined, { cookie }),
      deps,
    );
    assertEquals(del.status, 200);
    assertEquals(await findUserByApiToken(kv, a.token), null);
    assertEquals((await findUserByApiToken(kv, b.token))?.email, "two@example.com");

    const me = await (await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps))
      .json();
    assertEquals(me.hasApiToken, true);
    assertEquals(me.apiTokens.length, 1);
    assertEquals(me.apiTokens[0].name, "iMac");
  });
});

Deno.test("API tokens: the cap answers 403 token_limit; a header token cannot list or revoke", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "cap@example.com", password: "hunter2secret" }),
      deps,
    );
    const cookie = cookieOf(reg);
    let last = "";
    for (let i = 0; i < 5; i++) {
      const r = await handleAuthApi(
        req("POST", "/auth/token", { name: `pc${i}` }, { cookie }),
        deps,
      );
      assertEquals(r.status, 200);
      last = (await r.json()).token;
    }
    const over = await handleAuthApi(req("POST", "/auth/token", { name: "pc6" }, { cookie }), deps);
    assertEquals(over.status, 403);
    assertEquals((await over.json()).error, "token_limit");

    // Identity by header token is enough for the ledger API, never for the token GUI.
    const listed = await handleAuthApi(
      req("GET", "/auth/tokens", undefined, { "x-plancel-token": last }),
      deps,
    );
    assertEquals(listed.status, 401);
    const revoked = await handleAuthApi(
      req("DELETE", "/auth/tokens/ID1", undefined, { "x-plancel-token": last }),
      deps,
    );
    assertEquals(revoked.status, 401);
  });
});

Deno.test("user lookup: a signed-in browser may ask, an API token may not", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const cookie = cookieOf(
      await handleAuthApi(
        req("POST", "/auth/register", { email: "me@example.com", password: "hunter2secret" }),
        deps,
      ),
    );
    const token = (await (await handleAuthApi(
      req("POST", "/auth/token", undefined, { cookie }),
      deps,
    )).json()).token;
    // As the entrypoint does it.
    const lookup = async (headers: Record<string, string>) => {
      const r = req("GET", "/api/users/lookup?q=me@example.com", undefined, headers);
      return (await handleUserLookup(kv, r, await requestUser(r, deps))).status;
    };
    assertEquals(await lookup({ cookie }), 200);
    assertEquals(await lookup({ "x-plancel-token": token }), 401);
  });
});

Deno.test("API tokens: a legacy single token is folded into the list once and keeps working", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "old@example.com", password: "hunter2secret" }),
      deps,
    );
    const cookie = cookieOf(reg);
    const user = await findUserByEmail(kv, "old@example.com");
    if (user === null) throw new Error("user");
    // What the single-token era wrote.
    await kv.atomic()
      .set(["apitoken", "legacy-secret"], user.id)
      .set(["webuser", user.id], { ...user, apiToken: "legacy-secret" })
      .commit();

    assertEquals((await findUserByApiToken(kv, "legacy-secret"))?.id, user.id);
    const list =
      await (await handleAuthApi(req("GET", "/auth/tokens", undefined, { cookie }), deps))
        .json();
    assertEquals(list.tokens.length, 1);
    assertEquals(list.tokens[0].kind, "manual");
    // migrated: the legacy field is cleared, the token still resolves, and it is revocable
    assertEquals((await getUser(kv, user.id))?.apiToken, null);
    assertEquals((await findUserByApiToken(kv, "legacy-secret"))?.id, user.id);
    const del = await handleAuthApi(
      req("DELETE", `/auth/tokens/${list.tokens[0].id}`, undefined, { cookie }),
      deps,
    );
    assertEquals(del.status, 200);
    assertEquals(await findUserByApiToken(kv, "legacy-secret"), null);
  });
});

Deno.test("profile: notification lead days and the shared switch are saved and reported", async () => {
  const kv = await Deno.openKv(":memory:");
  try {
    const ids = makeAuthIds();
    const deps = {
      kv,
      ids,
      fetchFn: fetch,
      google: null,
      sendMagicLink: null,
      kek: undefined,
    } as Parameters<typeof handleAuthApi>[1];
    const post = (path: string, body: unknown, cookie = "") =>
      handleAuthApi(
        new Request(`https://app.test${path}`, {
          method: "POST",
          headers: cookie ? { cookie } : {},
          body: JSON.stringify(body),
        }),
        deps,
      );
    const reg = await post("/auth/register", { email: "n@b.jp", password: "hunter2secret" });
    const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0]!;
    const me = async () =>
      await (await handleAuthApi(
        new Request("https://app.test/auth/me", { headers: { cookie } }),
        deps,
      )).json();
    assertEquals([(await me()).notifyLeadDays, (await me()).notifyShared], [[1], true]);
    const saved = await post(
      "/auth/profile",
      { notifyLeadDays: [7, 1, 7], notifyShared: false },
      cookie,
    );
    assertEquals(saved.status, 200);
    assertEquals([(await me()).notifyLeadDays, (await me()).notifyShared], [[1, 7], false]);
    // Only the offered leads, and at least one.
    assertEquals((await post("/auth/profile", { notifyLeadDays: [2] }, cookie)).status, 400);
    assertEquals((await post("/auth/profile", { notifyLeadDays: [] }, cookie)).status, 400);
  } finally {
    kv.close();
  }
});

Deno.test("profile: a taken uid saves neither the uid nor the display name", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv, { devUserEmail: "me@example.com" });
    await handleAuthApi(req("POST", "/auth/profile", { uid: "akitosan" }), deps);
    const other = makeDeps(kv, { devUserEmail: "other@example.com" });
    const clash = await handleAuthApi(
      req("POST", "/auth/profile", { displayName: "上書き", uid: "akitosan" }),
      other,
    );
    assertEquals(clash.status, 409);
    const me = await (await handleAuthApi(req("GET", "/auth/me"), other)).json();
    assertEquals(me.displayName !== "上書き", true);
  });
});

// ---- finishing a Google login, and what it may be attached to ----

Deno.test("google callback: only the browser that started the login can finish it", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const start = await handleAuthApi(req("GET", "/auth/google"), deps);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const setCookie = start.headers.get("set-cookie") ?? "";
    for (const attr of ["HttpOnly", "Secure", "SameSite=Lax"]) {
      assertStringIncludes(setCookie, attr);
    }

    const back = (cookie: string) =>
      handleAuthApi(
        req("GET", `/auth/callback?code=c&state=${state}`, undefined, { cookie }),
        deps,
      );
    // A link carrying someone else's state, opened elsewhere: nobody is signed in by it.
    for (const cookie of ["", "plancel_oauth=other"]) {
      const res = await back(cookie);
      assertStringIncludes(res.headers.get("location") ?? "", "auth_error=state_expired");
      assertEquals(res.headers.get("set-cookie"), null);
    }
    assertEquals((await back(cookieOf(start))).headers.get("location"), "/");
  });
});

Deno.test("google link: finished only while the person who started it is still signed in", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const register = async (email: string) =>
      cookieOf(
        await handleAuthApi(
          req("POST", "/auth/register", { email, password: "hunter2secret" }),
          deps,
        ),
      );
    const mine = await register("me@example.com");
    const theirs = await register("other@example.com");
    const start = await handleAuthApi(
      req("GET", "/auth/google?link=1", undefined, { cookie: mine }),
      deps,
    );
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const res = await handleAuthApi(
      req("GET", `/auth/callback?code=c&state=${state}`, undefined, {
        cookie: `${theirs}; ${cookieOf(start)}`,
      }),
      deps,
    );
    assertStringIncludes(res.headers.get("location") ?? "", "auth_error=state_expired");
    assertEquals((await findUserByEmail(kv, "me@example.com"))?.google, null);
    assertEquals((await findUserByEmail(kv, "other@example.com"))?.google, null);
  });
});

Deno.test("google link: another address than the account's own does not prove the account's", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv); // Google says g@example.com
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "someone@example.com", password: "hunter2secret" }),
      deps,
    );
    await viaGoogle(deps, "/auth/google?link=1", cookieOf(reg));
    const user = await findUserByEmail(kv, "someone@example.com");
    assertEquals([user?.google?.sub, user?.emailVerified], ["g-sub-1", false]);
  });
});

Deno.test("google link: the Google account linked before no longer signs in, swapped or unlinked", async () => {
  await withKv(async (kv) => {
    const base = makeDeps(kv);
    const as = (sub: string) => ({
      ...base,
      fetchFn: fakeGoogleFetch({ sub, email: `${sub}@gmail.example` }),
    });
    const reg = await handleAuthApi(
      req("POST", "/auth/register", { email: "me@example.com", password: "hunter2secret" }),
      base,
    );
    const cookie = cookieOf(reg);
    await viaGoogle(as("old"), "/auth/google?link=1", cookie);
    assertEquals(await emailOf(base, await viaGoogle(as("old"))), "me@example.com");

    await viaGoogle(as("new"), "/auth/google?link=1", cookie);
    assertEquals((await kv.get(["webuser_google", "old"])).value, null);
    assertEquals(await emailOf(base, await viaGoogle(as("old"))), "old@gmail.example");
    assertEquals(await emailOf(base, await viaGoogle(as("new"))), "me@example.com");

    await handleAuthApi(req("POST", "/auth/google/unlink", undefined, { cookie }), base);
    assertEquals((await kv.get(["webuser_google", "new"])).value, null);
    assertEquals(await emailOf(base, await viaGoogle(as("new"))), "new@gmail.example");
  });
});

// ---- an account made with a password, before anyone proved the address ----

/** Deps that keep the links they mail, and the address each went to. */
function mailingDeps(kv: Deno.Kv, over: Partial<AuthDeps> = {}) {
  const sent: { to: string; url: string }[] = [];
  const deps = makeDeps(kv, {
    sendMagicLink: (to, url) => {
      sent.push({ to, url });
      return Promise.resolve();
    },
    ...over,
  });
  return { deps, sent };
}

Deno.test("mail link: the address's owner takes the account over without the ways in set up before", async () => {
  await withKv(async (kv) => {
    const { deps, sent } = mailingDeps(kv);
    const register = { email: "victim@example.com", password: "hunter2secret" };
    const cookie = cookieOf(await handleAuthApi(req("POST", "/auth/register", register), deps));
    const token = (await (await handleAuthApi(
      req("POST", "/auth/token", undefined, { cookie }),
      deps,
    )).json()).token;
    await viaGoogle(deps, "/auth/google?link=1", cookie);
    const before = (await findUserByEmail(kv, "victim@example.com"))!;
    await linkLineUser(kv, before.id, "U-before", deps.ids);
    await createReservation(kv, before.ledgerId, {
      plan: null,
      service: "宿",
      startsAt: "2026-08-01T15:00:00+09:00",
      endsAt: null,
      amount: null,
      location: null,
      policy: "unknown",
      confirmed: false,
    }, deps.ids);

    await handleAuthApi(req("POST", "/auth/email", { email: "victim@example.com" }), deps);
    const opened = await handleAuthApi(req("GET", sent[0]!.url), deps);
    assertStringIncludes(opened.headers.get("location") ?? "", "auth_error=account_claimed");
    const me = await (await handleAuthApi(
      req("GET", "/auth/me", undefined, { cookie: cookieOf(opened) }),
      deps,
    )).json();
    assertEquals([me.email, me.emailVerified, me.hasPassword], ["victim@example.com", true, false]);
    assertEquals([me.google, me.apiTokens, me.line.linked], [false, [], false]);

    const old = await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps);
    assertEquals(old.status, 401);
    assertEquals((await handleAuthApi(req("POST", "/auth/login", register), deps)).status, 401);
    assertEquals(await findUserByApiToken(kv, token), null);
    assertEquals(await findUserByLineUserId(kv, "U-before"), null);
    assertEquals(await findUserByIcsSecret(kv, before.icsSecret), null);
    assertEquals(await findUserByMailSecret(kv, before.mailSecret!), null);
    assertEquals(await emailOf(deps, await viaGoogle(deps)), "g@example.com"); // its own account
    // What was entered stays.
    const now = (await findUserByEmail(kv, "victim@example.com"))!;
    assertEquals((await listReservations(kv, now.ledgerId)).map((r) => r.service), ["宿"]);
  });
});

Deno.test("mail link: a login or a new password still being hashed when the owner arrives does not count", async () => {
  await withKv(async (kv) => {
    const { deps, sent } = mailingDeps(kv);
    const register = { email: "victim@example.com", password: "hunter2secret" };
    const cookie = cookieOf(await handleAuthApi(req("POST", "/auth/register", register), deps));
    await handleAuthApi(req("POST", "/auth/email", { email: "victim@example.com" }), deps);
    const [login] = await Promise.all([
      handleAuthApi(req("POST", "/auth/login", register), deps),
      handleAuthApi(req("POST", "/auth/password", { password: "another-one" }, { cookie }), deps),
      handleAuthApi(req("GET", sent[0]!.url), deps),
    ]);
    assertEquals(login.status, 401);
    assertEquals((await findUserByEmail(kv, "victim@example.com"))?.passwordHash, null);
  });
});

Deno.test("mail link: an account whose address was already proven keeps its password and sessions", async () => {
  await withKv(async (kv) => {
    const { deps, sent } = mailingDeps(kv);
    const mail = async () => {
      await handleAuthApi(req("POST", "/auth/email", { email: "me@example.com" }), deps);
      return await handleAuthApi(req("GET", sent.at(-1)!.url), deps);
    };
    const first = await mail();
    const cookie = cookieOf(first);
    assertEquals(first.headers.get("location"), "/");
    await handleAuthApi(
      req("POST", "/auth/password", { password: "hunter2secret" }, { cookie }),
      deps,
    );
    assertEquals((await mail()).headers.get("location"), "/");
    assertEquals(
      (await handleAuthApi(req("GET", "/auth/me", undefined, { cookie }), deps)).status,
      200,
    );
    const login = await handleAuthApi(
      req("POST", "/auth/login", { email: "me@example.com", password: "hunter2secret" }),
      deps,
    );
    assertEquals(login.status, 302);
  });
});

Deno.test("second login address: not a way in until its mailbox is proven, in the account's own browser", async () => {
  await withKv(async (kv) => {
    const { deps, sent } = mailingDeps(kv);
    const password = "hunter2secret";
    const cookie = cookieOf(
      await handleAuthApi(
        req("POST", "/auth/register", { email: "me@example.com", password }),
        deps,
      ),
    );
    const login = async () =>
      (await handleAuthApi(req("POST", "/auth/login", { email: "me@icloud.com", password }), deps))
        .status;
    const add = (altEmail: string) =>
      handleAuthApi(req("POST", "/auth/profile", { altEmail }, { cookie }), deps);

    const asked = await add("Me@icloud.com");
    assertEquals([asked.status, (await asked.json()).altEmailPending], [200, true]);
    assertEquals(sent.map((m) => m.to), ["Me@icloud.com"]);
    assertEquals(await findUserByEmail(kv, "me@icloud.com"), null);
    assertEquals(await login(), 401);

    // Whoever reads that mailbox cannot be drawn into this account by opening the link.
    const elsewhere = await handleAuthApi(req("GET", sent[0]!.url), deps);
    assertStringIncludes(elsewhere.headers.get("location") ?? "", "auth_error=alt_email_browser");
    assertEquals(elsewhere.headers.get("set-cookie"), null);
    assertEquals(await login(), 401);

    await handleAuthApi(req("GET", sent[0]!.url, undefined, { cookie }), deps);
    assertEquals(await login(), 302);
    const again = await handleAuthApi(req("GET", sent[0]!.url, undefined, { cookie }), deps);
    assertStringIncludes(again.headers.get("location") ?? "", "auth_error=link_expired");

    // Signing in through it proves that mailbox, not the account's own address.
    await handleAuthApi(req("POST", "/auth/email", { email: "me@icloud.com" }), deps);
    const viaAlt = await handleAuthApi(req("GET", sent.pop()!.url), deps);
    assertEquals(viaAlt.headers.get("location"), "/");
    assertEquals((await findUserByEmail(kv, "me@example.com"))?.emailVerified, false);
    assertEquals(await login(), 302);

    // Someone's address already: refused before any mail goes out.
    await handleAuthApi(
      req("POST", "/auth/register", { email: "her@example.com", password }),
      deps,
    );
    assertEquals((await add("her@example.com")).status, 409);
    assertEquals(sent.length, 1);
    // No mail to prove it with, no second address.
    const silent = await handleAuthApi(
      req("POST", "/auth/profile", { altEmail: "x@example.com" }, { cookie }),
      { ...deps, sendMagicLink: null },
    );
    assertEquals(silent.status, 503);
  });
});

Deno.test("register: two at once for one address — one account, one session", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const both = await Promise.all(
      ["first-password", "second-password"].map((password) =>
        handleAuthApi(req("POST", "/auth/register", { email: "same@example.com", password }), deps)
      ),
    );
    assertEquals(both.map((r) => r.status).sort(), [302, 409]);
    assertEquals(both.filter((r) => r.headers.has("set-cookie")).length, 1);
  });
});

// ---- how often the routes may be called ----

Deno.test("sourceOf: an IPv4 address, or an IPv6 line's /64", () => {
  assertEquals(sourceOf("203.0.113.9"), "203.0.113.9");
  assertEquals(sourceOf("::ffff:203.0.113.9"), "203.0.113.9");
  assertEquals(sourceOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2");
  assertEquals(sourceOf("2001:db8::1"), "2001:db8:0:0");
  assertEquals(sourceOf("2001:db8::2:1:1:1:1"), "2001:db8:0:2");
});

Deno.test("signup, login mail and pairing codes: limited per caller and for everyone together", async () => {
  await withKv(async (kv) => {
    let now = 1_700_000_000_000;
    const ids: AuthIds = { ...makeAuthIds(), nowMs: () => now };
    const { deps, sent } = mailingDeps(kv, { ids });
    await getOrCreateUserByEmail(kv, "taken@example.com", ids);
    let n = 0;
    const routes: [string, () => Request, number][] = [
      [
        "signup",
        () =>
          req("POST", "/auth/register", { email: "taken@example.com", password: "hunter2secret" }),
        50,
      ],
      ["pairing", () => req("POST", "/auth/device/code", { client_name: "PC" }), 50],
      ["mail", () => req("POST", "/auth/email", { email: `a${++n}@example.com` }), 30],
    ];
    for (const [what, make, everyone] of routes) {
      const status = async (ip: string) => (await handleAuthApi(make(), deps, ip)).status;
      for (let i = 0; i < 10; i++) assertEquals(await status("2001:db8::1") === 429, false, what);
      assertEquals(await status("2001:db8::ffff"), 429, `${what}: the same line, another address`);
      for (let i = 10; i < everyone; i++) {
        assertEquals(await status(`203.0.113.${i}`) === 429, false, what);
      }
      assertEquals(await status("198.51.100.1"), 429, `${what}: everyone together`);
    }
    assertEquals(sent.length, 30);

    now += 15 * 60 * 1000;
    assertEquals((await handleAuthApi(routes[0]![1](), deps, "2001:db8::1")).status, 409);
    assertEquals((await handleAuthApi(routes[2]![1](), deps, "203.0.113.1")).status, 429); // a day
    now += 24 * 60 * 60 * 1000;
    assertEquals((await handleAuthApi(routes[2]![1](), deps, "203.0.113.1")).status, 200);
  });
});

Deno.test("google start: one caller cannot leave records without end, and never blocks another", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    const start = async (ip: string) =>
      (await handleAuthApi(req("GET", "/auth/google"), deps, ip)).headers.get("location") ?? "";
    for (let i = 0; i < 80; i++) await start("203.0.113.1");
    assertEquals(await start("203.0.113.1"), "/?auth_error=rate_limited");
    assertEquals((await start("198.51.100.1")).startsWith("https://accounts.google.com/"), true);
    let records = 0;
    for await (const _ of kv.list({ prefix: ["oauth_state"] })) records++;
    assertEquals(records, 61); // 60 of theirs, 1 of the other
  });
});

Deno.test("signup cap: password signups nobody verified leave room for the verified ones", async () => {
  await withKv(async (kv) => {
    const { deps, sent } = mailingDeps(kv, { maxUsers: 4 });
    const register = async (name: string) =>
      (await handleAuthApi(
        req("POST", "/auth/register", {
          email: `${name}@example.com`,
          password: "hunter2secret",
        }),
        deps,
      )).status;
    assertEquals([await register("a"), await register("b"), await register("c")], [302, 302, 403]);

    assertEquals((await viaGoogle(deps)).headers.get("location"), "/");
    await handleAuthApi(req("POST", "/auth/email", { email: "d@example.com" }), deps);
    assertEquals(
      (await handleAuthApi(req("GET", sent[0]!.url), deps)).headers.get("location"),
      "/",
    );
    // Four in all: now it is full for everyone.
    const full = await handleAuthApi(req("POST", "/auth/email", { email: "e@example.com" }), deps);
    assertEquals(full.status, 403);
  });
});

Deno.test("login: someone else's wrong guesses do not lock the person out; a burst is counted one by one", async () => {
  await withKv(async (kv) => {
    const deps = makeDeps(kv);
    await handleAuthApi(
      req("POST", "/auth/register", { email: "me@example.com", password: "hunter2secret" }),
      deps,
    );
    const login = async (password: string, ip: string) =>
      (await handleAuthApi(
        req("POST", "/auth/login", { email: "me@example.com", password }),
        deps,
        ip,
      )).status;
    const guesses = await Promise.all(
      Array.from({ length: 30 }, (_, i) => login(`wrong-guess-${i}`, "203.0.113.9")),
    );
    for (let i = 0; i < 10; i++) guesses.push(await login(`wrong-again-${i}`, "203.0.113.9"));
    assertEquals(guesses.filter((s) => s === 401).length, 10);
    assertEquals(await login("hunter2secret", "203.0.113.9"), 429);
    assertEquals(await login("hunter2secret", "198.51.100.7"), 302);
  });
});

Deno.test("base URL: production does not start without it; elsewhere links follow the request", () => {
  const env = (vars: Record<string, string>) => ({ get: (k: string) => vars[k] });
  assertThrows(
    () => baseUrlFrom(env({ DENO_TIMELINE: "production" })),
    Error,
    "PLANCEL_BASE_URL",
  );
  assertThrows(() => baseUrlFrom(env({ DENO_TIMELINE: "production", PLANCEL_BASE_URL: "" })));
  assertEquals(
    baseUrlFrom(env({ DENO_TIMELINE: "production", PLANCEL_BASE_URL: "https://app.test/" })),
    "https://app.test",
  );
  assertEquals(baseUrlFrom(env({ DENO_TIMELINE: "git-branch/canary" })), undefined);
  assertEquals(baseUrlFrom(env({})), undefined);
});
