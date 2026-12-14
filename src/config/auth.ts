import { betterAuth } from "better-auth";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { jwt } from "better-auth/plugins";
import { env } from "./env.js";
import { getDb } from "./db.js";

function createAuthInstance() {
  const db = getDb();
  return betterAuth({
    baseURL: env.betterAuthUrl,
    secret: env.betterAuthSecret || "local-dev-only-change-in-production-32chars",
    trustedOrigins: [env.clientOrigin, env.betterAuthUrl],
    advanced: {
      defaultCookieAttributes: {
        sameSite: env.nodeEnv === "production" ? "none" : "lax",
        secure: env.nodeEnv === "production",
      },
    },
    database: mongodbAdapter(db),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
    },
    socialProviders:
      env.googleClientId && env.googleClientSecret
        ? {
            google: {
              clientId: env.googleClientId,
              clientSecret: env.googleClientSecret,
            },
          }
        : undefined,
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "customer",
          input: true,
        },
        isBlocked: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        businessName: {
          type: "string",
          required: false,
          input: true,
        },
        subscriptionPlan: {
          type: "string",
          required: false,
          defaultValue: "free",
          input: false,
        },
        subscriptionExpiresAt: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            // Strictly forbid public self-registration as admin
            const requested = (user as Record<string, unknown>).role;
            const safeRole = requested === "vendor" ? "vendor" : "customer";
            return {
              data: {
                ...user,
                role: safeRole,
                isBlocked: false,
                subscriptionPlan: "free",
                subscriptionExpiresAt: null,
              },
            };
          },
        },
        update: {
          before: async (data) => {
            // Prevent client-side privilege or subscription tampering via Better Auth update endpoints
            const sanitized = { ...(data as Record<string, unknown>) };
            delete sanitized.role;
            delete sanitized.isBlocked;
            delete sanitized.subscriptionPlan;
            delete sanitized.subscriptionExpiresAt;
            return { data: sanitized };
          },
        },
      },
    },
    plugins: [
      jwt({
        jwt: {
          issuer: env.betterAuthUrl,
          audience: env.betterAuthUrl,
          expirationTime: "15m",
        },
      }),
    ],
  });
}

let authInstance: ReturnType<typeof createAuthInstance> | null = null;

export function getAuth() {
  if (!authInstance) {
    authInstance = createAuthInstance();
  }
  return authInstance;
}
