import "dotenv/config";

const betterAuthBase = (process.env.BETTER_AUTH_URL || "http://localhost:5000").replace(/\/+$/, "");

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT || 5000),
  clientOrigin: (process.env.CLIENT_ORIGIN || "http://localhost:3000").replace(/\/+$/, ""),
  mongodbUri: (process.env.MONGODB_URI || "").trim(),
  mongodbDbName: (process.env.MONGODB_DB_NAME || "pizzahub").trim(),
  betterAuthUrl: betterAuthBase,
  betterAuthSecret: (process.env.BETTER_AUTH_SECRET || "").trim(),
  betterAuthJwksUrl: (
    process.env.BETTER_AUTH_JWKS_URL || `${betterAuthBase}/api/auth/jwks`
  ).trim(),
  googleClientId: (process.env.GOOGLE_CLIENT_ID || "").trim(),
  googleClientSecret: (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
  stripeSecretKey: (process.env.STRIPE_SECRET_KEY || "").trim(),
  stripeWebhookSecret: (process.env.STRIPE_WEBHOOK_SECRET || "").trim(),
  stripePremiumPriceId: (process.env.STRIPE_PREMIUM_PRICE_ID || "").trim(),
  imgbbApiKey: (process.env.IMGBB_API_KEY || "").trim(),
  geminiApiKey: (process.env.GEMINI_API_KEY || "").trim(),
};

export function assertRequiredEnv(): void {
  if (!env.mongodbUri) {
    throw new Error(
      "MONGODB_URI is required. PizzaHub-Server does not silently fall back to local JSON storage."
    );
  }
  if (env.nodeEnv === "production" && env.betterAuthSecret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET (at least 32 characters) is required in production."
    );
  }
}
