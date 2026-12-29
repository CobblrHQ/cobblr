// JWT helpers via jose. We use HS256 with the JWT_SECRET — the same
// process signs and verifies, so symmetric is fine. For future
// stateless multi-instance, we'd switch to a JWKS-backed RSA key.
//
// Payload is intentionally small: subject (user id) + a server-side
// version we can rev to invalidate everything at once (e.g. on a
// password reset). User profile + memberships are looked up fresh per
// request from cobblr_meta — we don't trust stale data in the token.

import { SignJWT, jwtVerify } from "jose";
import { env } from "../env.js";

const ALG = "HS256";
const ISSUER = "cobblr";

function secretKey(): Uint8Array {
  return new TextEncoder().encode(env.JWT_SECRET);
}

export interface SessionClaims {
  sub: string;       // user id
  iat: number;
  exp: number;
  /** Audience. For a capability-scoped app token (H1 Tier B) this is
   *  `app:<slug>`; for a normal session it's undefined. Used by
   *  requireAuth to clamp app tokens to the Tier-B allowlist server-side
   *  (defense-in-depth — not just the client-side mediator). */
  aud?: string;
  /** An app token's record kinds its app declares it edits (`edits`). */
  edits?: string[];
  /** The instance that minted a relay grant (instanceOfGrants), when it says. */
  ins?: string;
  /** The nonce of the sign-in that proved an address and may answer its question. */
  aq?: string;
  /** When the person signed in (seconds). A re-minted session keeps it, so
   *  "signed in recently" is asked of this and never of iat. */
  sat?: number;
  /** A session the server made for itself on somebody's behalf. */
  obo?: true;
}

/** The nonce a bearer session carries to answer its address question, or null. */
export async function sessionAddressNonce(authorization: string | undefined): Promise<string | null> {
  if (!authorization?.startsWith("Bearer ") || authorization.startsWith("Bearer cbt_")) return null;
  try {
    return (await verifySession(authorization.slice(7))).aq ?? null;
  } catch {
    return null;
  }
}

/** A session the server makes for itself, to call its own routes as somebody.
 *  It is not their sign-in: no account action, and never "recent". */
export async function signSession(userId: string): Promise<string> {
  return session(userId, { obo: true });
}

/** The session a person is handed for signing in. `signedInAt` is now for a
 *  sign-in; a re-mint passes the one it had, or null when it had none. */
export async function signSignInSession(userId: string, signedInAt: number | null = Date.now() / 1000, extra: { aq?: string } = {}): Promise<string> {
  return session(userId, { ...(signedInAt === null ? {} : { sat: signedInAt }), ...(extra.aq ? { aq: extra.aq } : {}) });
}

async function session(userId: string, claims: { sat?: number; obo?: true; aq?: string }): Promise<string> {
  const now = Date.now() / 1000;
  const exp = now + env.SESSION_TTL_DAYS * 24 * 60 * 60;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secretKey());
}

// Capability-scoped app token (H1 Tier B). A SHORT-LIVED token carrying
// the member's own identity (sub = userId) + an `app:<slug>` audience.
// It verifies as a normal session (verifySession accepts this audience), so every
// call it makes runs as the member — bounded by their capabilities +
// field-read-scope (H2). It can NEVER exceed the member; the short TTL
// and audience just limit blast radius + make it auditable. Minted for
// a sandboxed custom-app frontend to read through (mediated by the App
// Player), never the long-lived session.
const APP_TOKEN_TTL_SECONDS = 30 * 60; // 30 minutes

export async function signAppToken(
  userId: string,
  appSlug: string,
  editKinds: readonly string[],
): Promise<{ token: string; expires_in: number }> {
  const now = Date.now() / 1000;
  const exp = now + APP_TOKEN_TTL_SECONDS;
  const token = await new SignJWT({ edits: [...editKinds] })
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience(`app:${appSlug}`)
    .setIssuedAt(now)
    .setExpirationTime(exp)
    .sign(secretKey());
  return { token, expires_in: APP_TOKEN_TTL_SECONDS };
}

// MCP read-grant (Ask Cobb over the subscription bridge). A SHORT-LIVED token
// carrying the member's own identity (sub = userId) + an `mcp-read:<slug>`
// audience. It verifies as a normal session (verifySession accepts this audience), so
// every call runs AS the member — bounded by their capabilities + field-read
// scope. requireAuth clamps it HARD to GET-only workspace reads pinned to
// <slug> (mcpReadPathAllowed), so a write (POST /actions/invoke) or a different
// workspace is 403 even though the token carries the member's full identity.
// Minted per chat turn by core-ai when the workspace's chat provider is a
// Claude-subscription bridge, and handed to that bridge so `claude -p` can read
// the workspace over MCP. See docs/design-decisions/ask-cobb-bridge-mcp-tools.md.
const MCP_READ_TTL_SECONDS = 15 * 60; // 15 minutes — one chat turn's worth

/** Which instance this is, as a relay grant records it: two instances can
 *  share a database and a signing secret (a canary beside its release), and a
 *  grant minted by one must not be answered by the other's older code. */
export function instanceOfGrants(): string {
  return (process.env.COBBLR_ENV || "").trim();
}

/** View as, through a share (share-spaces.md §14): the share space's own
 *  person's identity, with an audience naming the grant row. requireAuth
 *  holds a request carrying it to GETs in that one workspace and refuses it
 *  once the row is ended or expired, so it is read-only and revocable. */
export async function signShareView(userId: string, sessionId: string, expiresAt: Date): Promise<string> {
  const now = Date.now() / 1000;
  return new SignJWT({})
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience(`share-view:${sessionId}`)
    .setIssuedAt(now)
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(secretKey());
}

export async function signMcpReadGrant(userId: string, orgSlug: string): Promise<string> {
  const now = Date.now() / 1000;
  return new SignJWT({ ins: instanceOfGrants() })
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience(`mcp-read:${orgSlug}`)
    .setIssuedAt(now)
    .setExpirationTime(now + MCP_READ_TTL_SECONDS)
    .sign(secretKey());
}

// MCP WRITE grant — the record-CRUD counterpart, and deliberately NOT the token
// the bridge holds. The relay hands `claude -p` a READ grant; when a tool call
// comes back asking to create/update/delete a record, the hosted MCP endpoint
// checks the user's own chat consent (write_mode: auto) and only then mints one
// of these, in-process, for that single call. It never crosses the wire to the
// bridge, which is why a longer reach is acceptable here and would not be on
// the relayed token.
//
// Clamped by mcpWritePathAllowed to record routes (/modules/<m>/… and
// /instances/<i>/…) — the shapes the entity-kind registry resolves writes to.
// Actions (/actions/invoke) are NOT reachable: they are irreversible and the
// consent model says they always confirm, and a relayed chat has no way to ask.
const MCP_WRITE_TTL_SECONDS = 60; // one tool call's worth

export async function signMcpWriteGrant(userId: string, orgSlug: string): Promise<string> {
  const now = Date.now() / 1000;
  return new SignJWT({})
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(userId)
    .setAudience(`mcp-write:${orgSlug}`)
    .setIssuedAt(now)
    .setExpirationTime(now + MCP_WRITE_TTL_SECONDS)
    .sign(secretKey());
}

// Operator impersonation ("View as"). A SHORT-LIVED token distinct from a
// session: it carries BOTH identities — `sub` is the operator (never replaced,
// so attribution can't be forged), `act` the target member, `org` the scope,
// `sid` the server-side session row it points at. Sent in the `X-Impersonation`
// header alongside the operator's real Bearer session; verified + matched in
// withTenant. See docs/modules/operator-impersonation.md.
export interface ImpersonationClaims {
  typ: "impersonation";
  sub: string; // operator user id
  act: string; // target user id
  org: string; // org id
  sid: string; // impersonation_sessions.id
  iat: number;
  exp: number;
}

export async function signImpersonation(
  operatorId: string,
  targetId: string,
  orgId: string,
  sessionId: string,
  ttlSeconds: number,
): Promise<string> {
  const now = Date.now() / 1000;
  return new SignJWT({ typ: "impersonation", act: targetId, org: orgId, sid: sessionId })
    .setProtectedHeader({ alg: ALG })
    .setIssuer(ISSUER)
    .setSubject(operatorId)
    .setIssuedAt(now)
    .setExpirationTime(now + ttlSeconds)
    .sign(secretKey());
}

/** A token that verifies but is the wrong kind for where it was presented:
 *  a refusal, answered 401 like any token that does not verify. A plain Error
 *  here read as "the session could not be checked" and answered 503, so a
 *  walk that sent a View-as token as a login saw the server as down (#5875). */
export class TokenRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenRefused";
  }
}

export async function verifyImpersonation(token: string): Promise<ImpersonationClaims> {
  const { payload } = await jwtVerify(token, secretKey(), { issuer: ISSUER, algorithms: [ALG] });
  if (payload.typ !== "impersonation") throw new TokenRefused("Not an impersonation token");
  const { sub, act, org, sid } = payload as Record<string, unknown>;
  if (typeof sub !== "string" || typeof act !== "string" || typeof org !== "string" || typeof sid !== "string") {
    throw new TokenRefused("Invalid impersonation token claims");
  }
  return { typ: "impersonation", sub, act, org, sid, iat: payload.iat as number, exp: payload.exp as number };
}

/** The audiences a token may carry and still be a login: none (a session), or
 *  one of the kinds requireAuth clamps. Every other token signed with this key
 *  (a stream ticket, an OAuth state, a backup state) names its own door and is
 *  refused here, so a short-lived grant can never be presented as an account. */
export const SESSION_AUDIENCE_PREFIXES = ["app:", "mcp-read:", "mcp-write:", "share-view:"] as const;

export async function verifySession(token: string): Promise<SessionClaims> {
  // Pin the algorithm allowlist explicitly — don't rely solely on the
  // symmetric key type to reject RS256/none confusion.
  const { payload } = await jwtVerify(token, secretKey(), { issuer: ISSUER, algorithms: [ALG] });
  if (typeof payload.sub !== "string") {
    throw new TokenRefused("Invalid token: missing sub");
  }
  // An impersonation token must NEVER authenticate as a full session — it's a
  // scoped grant carried in X-Impersonation, not a login. Reject it as Bearer.
  if (payload.typ === "impersonation") {
    throw new TokenRefused("Impersonation token cannot be used as a session");
  }
  if (payload.aud !== undefined && !(typeof payload.aud === "string" && SESSION_AUDIENCE_PREFIXES.some((p) => (payload.aud as string).startsWith(p)))) {
    throw new TokenRefused("This token is for something other than signing in");
  }
  return {
    sub: payload.sub,
    iat: payload.iat as number,
    exp: payload.exp as number,
    aud: typeof payload.aud === "string" ? payload.aud : undefined,
    ...(typeof payload.ins === "string" ? { ins: payload.ins } : {}),
    ...(typeof payload.aq === "string" ? { aq: payload.aq } : {}),
    ...(typeof payload.sat === "number" ? { sat: payload.sat } : {}),
    ...(payload.obo === true ? { obo: true as const } : {}),
    ...(Array.isArray(payload.edits) ? { edits: payload.edits.filter((k): k is string => typeof k === "string") } : {}),
  };
}
