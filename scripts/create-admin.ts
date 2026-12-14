import "dotenv/config";
import { connectMongo, usersCol } from "../src/config/db.js";
import { getAuth } from "../src/config/auth.js";

/**
 * Idempotent secure CLI Admin bootstrap.
 * - Creates the Admin account via Better Auth's server-side API (real password hashing) if missing.
 * - Promotes the verified target email to role="admin" in MongoDB.
 * - Never exposes an HTTP endpoint and never stores plaintext passwords.
 */
async function bootstrapAdmin() {
  const name = (process.env.ADMIN_NAME || "PizzaHub Admin").trim();
  const email = (process.env.ADMIN_EMAIL || process.argv[2] || "").trim().toLowerCase();
  const password = (process.env.ADMIN_PASSWORD || "").trim();

  if (!email) {
    console.error("Usage: Set ADMIN_EMAIL (and ADMIN_PASSWORD for first-time creation) in .env, then run: npm run create-admin");
    process.exit(1);
  }

  await connectMongo();
  let user = await usersCol().findOne({ email });

  if (!user) {
    if (password.length < 6 || !/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
      console.error(
        `User ${email} does not exist yet. Provide a valid ADMIN_PASSWORD (min 6 chars, 1 uppercase, 1 lowercase) in .env to create the Admin account automatically.`
      );
      process.exit(1);
    }

    const auth = getAuth();
    await auth.api.signUpEmail({
      body: { name, email, password },
    });
    user = await usersCol().findOne({ email });
    if (!user) {
      throw new Error("Better Auth created user but document could not be located in MongoDB.");
    }
    console.log(`[create-admin] Created Better Auth account for ${email}.`);
  }

  await usersCol().updateOne(
    { email },
    {
      $set: {
        role: "admin",
        isBlocked: false,
        updatedAt: new Date().toISOString(),
      },
    }
  );

  console.log(`[create-admin] Verified idempotent Admin role for ${email}.`);
  process.exit(0);
}

bootstrapAdmin().catch((err) => {
  console.error("[create-admin] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
