import "dotenv/config";

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT || 5000),
  clientOrigin: process.env.CLIENT_ORIGIN || "http://localhost:3000",
  mongodbUri: (process.env.MONGODB_URI || "").trim(),
  mongodbDbName: (process.env.MONGODB_DB_NAME || "pizzahub").trim(),
  betterAuthUrl: (process.env.BETTER_AUTH_URL || "http://localhost:3000").replace(/\/+$/, ""),
  betterAuthJwksUrl: (
    process.env.BETTER_AUTH_JWKS_URL ||
    `${(process.env.BETTER_AUTH_URL || "http://localhost:3000").replace(/\/+$/, "")}/api/auth/jwks`
  ).trim(),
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
}
