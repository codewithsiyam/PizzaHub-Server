import type { Request, Response, NextFunction } from "express";
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { getAuth } from "../config/auth.js";
import { usersCol, normalizeUserId, type UserDoc, type UserRole } from "../config/db.js";

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  image?: string;
  role: UserRole;
  isBlocked: boolean;
  businessName?: string;
  phone?: string;
  subscriptionPlan: "free" | "premium";
  subscriptionExpiresAt?: string | null;
  subscriptionCancelAtPeriodEnd?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

let cachedLocalJwks: ReturnType<typeof createLocalJWKSet> | null = null;
let remoteJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

async function getLocalJwks(forceRefresh = false) {
  if (!cachedLocalJwks || forceRefresh) {
    const jwks = (await getAuth().api.getJwks()) as JSONWebKeySet;
    cachedLocalJwks = createLocalJWKSet(jwks);
  }
  return cachedLocalJwks;
}

function getRemoteJwks() {
  if (!remoteJwks) {
    remoteJwks = createRemoteJWKSet(new URL(env.betterAuthJwksUrl));
  }
  return remoteJwks;
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token || null;
}

async function findAuthoritativeUser(userId: string, email?: string): Promise<UserDoc | null> {
  const col = usersCol();
  const orFilters: Record<string, unknown>[] = [{ id: userId }];
  if (ObjectId.isValid(userId)) {
    orFilters.push({ _id: new ObjectId(userId) });
  }
  if (email) {
    orFilters.push({ email: email.toLowerCase() });
  }
  return col.findOne({ $or: orFilters });
}

export async function verifyBetterAuthJwt(token: string) {
  const verifyOpts = {
    issuer: env.betterAuthUrl,
    audience: env.betterAuthUrl,
  };
  try {
    const jwks = await getLocalJwks(false);
    const { payload } = await jwtVerify(token, jwks, verifyOpts);
    return payload;
  } catch {
    try {
      const refreshedJwks = await getLocalJwks(true);
      const { payload } = await jwtVerify(token, refreshedJwks, verifyOpts);
      return payload;
    } catch {
      const { payload } = await jwtVerify(token, getRemoteJwks(), verifyOpts);
      return payload;
    }
  }
}

export async function authenticateUser(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: "Unauthorized", message: "Missing Bearer JWT token." });
    return;
  }

  try {
    const payload = await verifyBetterAuthJwt(token);
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    const email = typeof payload.email === "string" ? payload.email : undefined;
    if (!sub) {
      res.status(401).json({ error: "Unauthorized", message: "JWT missing subject claim." });
      return;
    }

    const dbUser = await findAuthoritativeUser(sub, email);
    if (!dbUser) {
      res.status(401).json({ error: "Unauthorized", message: "Authenticated user not found." });
      return;
    }

    req.authUser = {
      id: normalizeUserId(dbUser),
      name: dbUser.name,
      email: dbUser.email,
      image: dbUser.image || undefined,
      role: (dbUser.role || "customer") as UserRole,
      isBlocked: Boolean(dbUser.isBlocked),
      businessName: dbUser.businessName || undefined,
      phone: dbUser.phone || undefined,
      subscriptionPlan: dbUser.subscriptionPlan === "premium" ? "premium" : "free",
      subscriptionExpiresAt: dbUser.subscriptionExpiresAt || null,
      subscriptionCancelAtPeriodEnd: Boolean(dbUser.subscriptionCancelAtPeriodEnd),
    };
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized", message: "Invalid or expired JWT token." });
  }
}

export function checkBlockedUser(req: Request, res: Response, next: NextFunction): void {
  if (!req.authUser) {
    res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
    return;
  }
  if (req.authUser.isBlocked) {
    res.status(403).json({
      error: "Forbidden",
      message: "Your account is blocked and cannot access protected features.",
    });
    return;
  }
  next();
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.authUser) {
      res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
      return;
    }
    if (!roles.includes(req.authUser.role)) {
      res.status(403).json({
        error: "Forbidden",
        message: `Access requires one of roles: ${roles.join(", ")}.`,
      });
      return;
    }
    next();
  };
}

export const requireAdmin = requireRole("admin");
export const requireVendor = requireRole("vendor");
export const requireCustomer = requireRole("customer");

export function verifyResourceOwnership(
  ownerId: string,
  req: Request,
  res: Response
): boolean {
  if (!req.authUser) {
    res.status(401).json({ error: "Unauthorized", message: "Authentication required." });
    return false;
  }
  if (req.authUser.role === "admin") return true;
  if (req.authUser.id !== ownerId) {
    res.status(403).json({
      error: "Forbidden",
      message: "You do not have permission to access or modify this resource.",
    });
    return false;
  }
  return true;
}
