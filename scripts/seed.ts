import "dotenv/config";
import crypto from "crypto";
import { connectMongo, menuItemsCol, usersCol, normalizeUserId } from "../src/config/db.js";
import { getAuth } from "../src/config/auth.js";

/**
 * Idempotent Development / Demo Seed Script.
 * - Uses an existing valid Vendor account or creates ONE genuine demo Vendor via Better Auth (never a ghost MongoDB doc).
 * - Demo vendor strictly remains on the Free plan (never hardcoded Premium).
 * - Seeds exactly 6 approved active demo items covering all 6 required PizzaHub categories.
 * - Preserves all existing real users and menu items.
 * - Never runs automatically during production server startup.
 */
async function runSeed() {
  await connectMongo();
  const now = new Date().toISOString();

  // 1. Reuse existing valid vendor or create one genuine Better Auth demo vendor (Free plan)
  const demoEmail = "demo-kitchen@pizzahub.example";
  let vendor = await usersCol().findOne({ email: demoEmail });

  if (!vendor) {
    const existingVendor = await usersCol().findOne({ role: "vendor", isBlocked: { $ne: true } });
    if (existingVendor) {
      vendor = existingVendor;
      console.log(`[seed] Reusing existing vendor account: ${vendor.email}`);
    } else {
      const auth = getAuth();
      const randomDemoPassword = `Demo${crypto.randomBytes(8).toString("hex")}a1`;
      await auth.api.signUpEmail({
        body: {
          name: "Demo Kitchen Chef",
          email: demoEmail,
          password: randomDemoPassword,
          role: "vendor",
          businessName: "PizzaHub Demo Kitchen",
        } as never,
      });
      vendor = await usersCol().findOne({ email: demoEmail });
      if (!vendor) {
        throw new Error("Better Auth created demo vendor but user document was not found.");
      }
      await usersCol().updateOne(
        { email: demoEmail },
        {
          $set: {
            role: "vendor",
            businessName: "PizzaHub Demo Kitchen",
            subscriptionPlan: "free",
            subscriptionExpiresAt: null,
            isBlocked: false,
            updatedAt: now,
          },
        }
      );
      vendor = await usersCol().findOne({ email: demoEmail });
      console.log(`[seed] Created genuine Better Auth demo vendor (${demoEmail}) on Free plan.`);
    }
  }

  const vendorId = normalizeUserId(vendor!);

  // 2. Seed exactly 6 approved active demo items covering all 6 required PizzaHub categories
  const demoItems = [
    {
      id: "demo_menu_margherita",
      vendorId,
      itemName: "Margherita di Bufala",
      category: "Classic Pizzas" as const,
      description: "Crushed tomatoes, fresh mozzarella, extra-virgin olive oil, and sweet basil leaves.",
      price: 16.5,
      location: "Downtown Brooklyn",
      images: ["/images/pizza_classic_margherita_1796964882188.webp"],
      status: "approved" as const,
      prepTimeMinutes: 18,
      isVegetarian: true,
      isSpicy: false,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_menu_veggie",
      vendorId,
      itemName: "Mediterranean Artichoke & Pesto",
      category: "Vegetarian Pizzas" as const,
      description: "Charred artichokes, Kalamata olives, cherry tomatoes, and fresh basil pesto.",
      price: 18.75,
      location: "Midtown Manhattan",
      images: ["/images/pizza_veggie_garden_1796964881479.webp"],
      status: "approved" as const,
      prepTimeMinutes: 18,
      isVegetarian: true,
      isSpicy: false,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_menu_pepperoni",
      vendorId,
      itemName: "Cupped Pepperoni & Chili Pie",
      category: "Meat Lovers" as const,
      description: "Crisp pepperoni cups, aged provolone, Sicilian oregano, and crushed red chili.",
      price: 21.0,
      location: "Downtown Brooklyn",
      images: ["/images/pizza_pepperoni_meat_1796964881618.webp"],
      status: "approved" as const,
      prepTimeMinutes: 20,
      isVegetarian: false,
      isSpicy: true,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_menu_truffle",
      vendorId,
      itemName: "Wild Mushroom & Ricotta Bianca",
      category: "Specialty / Gourmet Pizzas" as const,
      description: "Roasted cremini mushrooms, caramelized shallots, whipped ricotta, and fresh thyme.",
      price: 24.5,
      location: "SoHo Manhattan",
      images: ["/images/pizza_truffle_mushroom_1796964880679.webp"],
      status: "approved" as const,
      prepTimeMinutes: 22,
      isVegetarian: true,
      isSpicy: false,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_menu_knots",
      vendorId,
      itemName: "Rosemary Garlic Knots",
      category: "Sides & Appetizers" as const,
      description: "Six hand-tied dough knots brushed with garlic butter, flaky sea salt, and marinara.",
      price: 9.5,
      location: "Midtown Manhattan",
      images: ["/images/sides_garlic_knots_1796964883810.webp"],
      status: "approved" as const,
      prepTimeMinutes: 12,
      isVegetarian: true,
      isSpicy: false,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_menu_tiramisu",
      vendorId,
      itemName: "Espresso Tiramisu & Citrus Spritz",
      category: "Beverages & Desserts" as const,
      description: "House-layered mascarpone espresso tiramisu paired with a sparkling citrus spritz.",
      price: 13.0,
      location: "Upper West Side",
      images: ["/images/hero_artisan_pizza_1796964880318.webp"],
      status: "approved" as const,
      prepTimeMinutes: 10,
      isVegetarian: true,
      isSpicy: false,
      isDemoData: true,
      createdAt: now,
      updatedAt: now,
    },
  ];

  let inserted = 0;
  for (const item of demoItems) {
    const res = await menuItemsCol().updateOne(
      { id: item.id },
      { $setOnInsert: item },
      { upsert: true }
    );
    if (res.upsertedCount > 0) inserted++;
  }

  console.log(`[seed] Complete. Inserted ${inserted} new demo items (6 total demo items ensured).`);
  process.exit(0);
}

runSeed().catch((err) => {
  console.error("[seed] Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
