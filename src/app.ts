import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import { connectMongo, isMongoConnected } from "./config/db.js";
import { getAuth } from "./config/auth.js";
import menuRoutes from "./routes/menu.js";
import orderRoutes from "./routes/orders.js";
import subscriptionRoutes, { handleStripeWebhook } from "./routes/subscriptions.js";
import adminRoutes from "./routes/admin.js";
import profileRoutes from "./routes/profile.js";
import aiRoutes from "./routes/ai.js";
import { errorHandler } from "./middleware/errorHandler.js";

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(options: { windowMs: number; max: number; keyPrefix: string }) {
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const key = `${options.keyPrefix}:${ip}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }
    bucket.count += 1;
    if (bucket.count > options.max) {
      res.status(429).json({
        error: "Too Many Requests",
        message: "Please slow down and try again in a few minutes.",
      });
      return;
    }
    next();
  };
}

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  const allowedOrigins = new Set(
    [env.clientOrigin, env.betterAuthUrl, "http://localhost:3000", "http://127.0.0.1:3000"].filter(
      Boolean
    )
  );

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error(`CORS blocked for origin: ${origin}`));
      },
      credentials: true,
    })
  );

  // Ensure shared MongoDB singleton is connected before handling any request (Vercel serverless + persistent Node)
  app.use(async (_req, res, next) => {
    try {
      await connectMongo();
      next();
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: "Database Unavailable",
        message: err instanceof Error ? err.message : "Failed to connect to MongoDB.",
      });
    }
  });

  // Better Auth handler mounted on Express BEFORE express.json()
  app.all("/api/auth/*", (req, res, next) => {
    try {
      if (req.path.startsWith("/api/auth/callback/") && env.clientOrigin) {
        const origWriteHead = res.writeHead.bind(res);
        res.writeHead = ((...args: Parameters<typeof res.writeHead>) => {
          const rawLoc = res.getHeader("location");
          const rawOtt = res.getHeader("set-ott");
          if (typeof rawLoc === "string" && rawLoc) {
            let finalLoc = rawLoc;
            if (
              finalLoc === "/" ||
              finalLoc === env.betterAuthUrl ||
              finalLoc === `${env.betterAuthUrl}/`
            ) {
              finalLoc = `${env.clientOrigin}/dashboard`;
            } else if (finalLoc.startsWith("/?")) {
              finalLoc = `${env.clientOrigin}/sign-in${finalLoc.slice(1)}`;
            } else if (finalLoc.startsWith("/")) {
              finalLoc = `${env.clientOrigin}${finalLoc}`;
            }
            if (typeof rawOtt === "string" && rawOtt && finalLoc.startsWith(env.clientOrigin)) {
              try {
                const parsed = new URL(finalLoc);
                parsed.searchParams.set("ott", rawOtt);
                finalLoc = parsed.toString();
                res.removeHeader("set-ott");
              } catch {
                // Keep finalLoc unchanged if URL parsing fails
              }
            }
            res.setHeader("location", finalLoc);
          }
          return origWriteHead(...args);
        }) as typeof res.writeHead;
      }
      const handler = toNodeHandler(getAuth());
      return handler(req, res);
    } catch (err) {
      next(err);
    }
  });

  // Stripe webhook MUST receive raw body BEFORE express.json()
  app.post(
    "/api/subscriptions/webhook",
    express.raw({ type: "application/json" }),
    handleStripeWebhook
  );

  app.use(express.json({ limit: "8mb" }));
  app.use(express.urlencoded({ extended: true, limit: "8mb" }));

  // Lightweight abuse protection for expensive endpoints
  app.use("/api/ai", rateLimit({ windowMs: 5 * 60 * 1000, max: 40, keyPrefix: "ai" }));
  app.use("/api/menu/upload", rateLimit({ windowMs: 5 * 60 * 1000, max: 30, keyPrefix: "upload" }));

  // Root & Health endpoints — reports MongoDB as active storage provider
  app.get("/", (req, res) => {
    const authError = typeof req.query.error === "string" ? req.query.error : "";
    if (authError && env.clientOrigin) {
      res.redirect(`${env.clientOrigin}/sign-in?error=${encodeURIComponent(authError)}`);
      return;
    }
    res.json({
      ok: true,
      service: "pizzahub-server",
      storage: isMongoConnected() ? "mongodb" : "disconnected",
      health: "/api/health",
    });
  });

  app.get("/api/health", (_req, res) => {
    const connected = isMongoConnected();
    res.status(connected ? 200 : 503).json({
      ok: connected,
      service: "pizzahub-server",
      storage: connected ? "mongodb" : "disconnected",
      timestamp: new Date().toISOString(),
    });
  });

  app.use("/api/menu", menuRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/subscriptions", subscriptionRoutes);
  app.use("/api/admin", adminRoutes);
  app.use("/api/profile", profileRoutes);
  app.use("/api/ai", aiRoutes);

  app.use("/api/*", (_req, res) => {
    res.status(404).json({ error: "Not Found", message: "API endpoint does not exist." });
  });

  app.use(errorHandler);
  return app;
}

const app = createApp();
export default app;
