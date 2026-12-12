import "dotenv/config";
import { connectMongo, usersCol } from "../src/config/db.js";

async function promoteAdmin() {
  const email = (process.env.ADMIN_EMAIL || process.argv[2] || "").trim().toLowerCase();
  if (!email) {
    console.error("Usage: ADMIN_EMAIL=admin@example.com npm run create-admin");
    process.exit(1);
  }

  await connectMongo();
  const user = await usersCol().findOne({ email });
  if (!user) {
    console.error(
      `No Better Auth user found for ${email}. Sign up via Better Auth first, then run this CLI script to securely promote the account to admin.`
    );
    process.exit(1);
  }

  await usersCol().updateOne(
    { email },
    { $set: { role: "admin", isBlocked: false, updatedAt: new Date().toISOString() } }
  );
  console.log(`[create-admin] Promoted ${email} to role="admin".`);
  process.exit(0);
}

promoteAdmin().catch((err) => {
  console.error("[create-admin] Failed:", err);
  process.exit(1);
});
