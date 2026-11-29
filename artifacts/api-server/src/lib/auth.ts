import { clerkClient, getAuth } from "@clerk/express";
import type { NextFunction, Request, Response } from "express";
import { db, usersTable } from "@workspace/db";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type UserExecutor = typeof db | Transaction;
type ClerkIdentity = {
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
};

function safeAuth(req: Request) {
  try {
    return getAuth(req);
  } catch {
    // Clerk middleware is not mounted when the server has no Clerk keys.
    return { userId: null };
  }
}

export function getCurrentUserId(req: Request): string | null {
  const userId = safeAuth(req).userId;
  return userId ?? null;
}

function stringClaim(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function identityFromClaims(auth: ReturnType<typeof safeAuth>): ClerkIdentity {
  const authWithClaims = auth as typeof auth & { claims?: Record<string, unknown> };
  const sessionClaims = "sessionClaims" in auth ? auth.sessionClaims : authWithClaims.claims;
  const claims: Record<string, unknown> = sessionClaims && typeof sessionClaims === "object"
    ? sessionClaims
    : {};
  const name = stringClaim(claims.name)
    ?? [stringClaim(claims.given_name), stringClaim(claims.family_name)].filter(Boolean).join(" ")
    ?? null;
  const email = stringClaim(claims.email);
  const avatarUrl = stringClaim(claims.picture) ?? stringClaim(claims.image_url) ?? stringClaim(claims.avatar_url);
  return {
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

/** Only verified Clerk auth state supplies identity; request bodies and headers never do. */
export async function getClerkIdentity(req: Request): Promise<ClerkIdentity | null> {
  const auth = safeAuth(req);
  const userId = auth.userId;
  if (!userId) return null;
  const fallback = identityFromClaims(auth);
  // Current Clerk signed-in auth always carries sessionClaims. Complete signed
  // claims need no backend refresh; custom auth shims without them stay local.
  if (!process.env.CLERK_SECRET_KEY || !("sessionClaims" in auth)) return fallback;
  if (fallback.name && fallback.email && fallback.avatarUrl) return fallback;

  try {
    const clerkUser = await clerkClient.users.getUser(userId);
    if (clerkUser.id !== userId) return fallback;
    return {
      name: clerkUser.fullName || clerkUser.username,
      email: clerkUser.primaryEmailAddress?.emailAddress ?? null,
      avatarUrl: clerkUser.hasImage ? clerkUser.imageUrl || null : null,
    };
  } catch {
    // A transient Clerk API failure must not prevent the authenticated local
    // user from being created. Signed session claims remain a safe fallback.
    return fallback;
  }
}

export async function ensureUser(
  req: Request,
  executor: UserExecutor = db,
  identity: ClerkIdentity | null | undefined = undefined,
) {
  const userId = getCurrentUserId(req);
  if (!userId) return null;
  const values = identity === undefined ? await getClerkIdentity(req) : identity;

  const [user] = await executor
    .insert(usersTable)
    .values({ id: userId, ...(values ?? {}) })
    .onConflictDoUpdate({
      target: usersTable.id,
      set: {
        updatedAt: new Date(),
        ...(values?.name !== undefined ? { name: values.name } : {}),
        ...(values?.email !== undefined ? { email: values.email } : {}),
        ...(values?.avatarUrl !== undefined ? { avatarUrl: values.avatarUrl } : {}),
      },
    })
    .returning();
  return user;
}

export function requireUser(req: Request, res: Response, next: NextFunction): void {
  if (!getCurrentUserId(req)) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }
  void next();
}

export function requireUserId(req: Request, res: Response): string | null {
  const userId = getCurrentUserId(req);
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return null;
  }
  return userId;
}

/** Operator access is an exact, fail-closed allowlist of verified Clerk user IDs. */
export function requireOperatorUser(req: Request, res: Response, next: NextFunction): void {
  const userId = getCurrentUserId(req);
  if (!userId) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const operatorUserIds = (process.env.OPERATOR_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!operatorUserIds.length) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!operatorUserIds.includes(userId)) {
    res.status(403).json({ error: "Operator access required" });
    return;
  }
  void next();
}