import "dotenv/config";
import { connectMongo, menuItemsCol, usersCol } from "../src/config/db.js";

/**
 * Development / Demonstration Seed Script.
 * - Clearly marked as demonstration data (`isDemoData: true`).
 * - All seeded demo vendors start on the `free` plan (never hardcoded `premium`).
 * - Seeds 6 approved active demo items across all 6 required categories.
 */
async function runSeed() {
  await connectMongo();
  const now = new Date().toISOString();

  const demoVendors = [
    {
      id: "demo_vendor_napoli",
      name: "Demo Chef Marco",
      email: "demo-napoli@pizzahub.example",
      role: "vendor" as const,
      isBlocked: false,
      businessName: "Napoli Demo Kitchen",
      subscriptionPlan: "free" as const,
      subscriptionExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "demo_vendor_roma",
      name: "Demo Chef Elena",
      email: "demo-roma@pizzahub.example",
      role: "vendor" as const,
      isBlocked: false,
      businessName: "Roma Demo Slice House",
      subscriptionPlan: "free" as const,
      subscriptionExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  for (const v of demoVendors) {
    await usersCol().updateOne({ id: v.id }, { $setOnInsert: v }, { upsert: true });
  }

  const demoItems = [
    {
      id: "demo_menu_margherita",
      vendorId: "demo_vendor_napoli",
      itemName: "Margherita di Bufala",
      category: "Classic Pizzas" as const,
      description: "Crushed tomatoes, fresh mozzarella, olive oil, and sweet basil leaves.",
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
      id: "demo_menu_pepperoni",
      vendorId: "demo_vendor_napoli",
      itemName: "Cupped Pepperoni & Chili Pie",
      category: "Meat Lovers" as const,
      description: "Crisp pepperoni cups, aged provolone, oregano, and crushed red chili.",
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
      vendorId: "demo_vendor_napoli",
      itemName: "Wild Mushroom & Ricotta Bianca",
      category: "Specialty / Gourmet Pizzas" as const,
      description: "Roasted cremini mushrooms, caramelized shallots, whipped ricotta, and thyme.",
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
      id: "demo_menu_veggie",
      vendorId: "demo_vendor_roma",
      itemName: "Mediterranean Artichoke & Pesto",
      category: "Vegetarian Pizzas" as const,
      description: "Charred artichokes, Kalamata olives, cherry tomatoes, and basil pesto.",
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
      id: "demo_menu_knots",
      vendorId: "demo_vendor_roma",
      itemName: "Rosemary Garlic Knots",
      category: "Sides & Appetizers" as const,
      description: "Six hand-tied dough knots brushed with garlic butter, sea salt, and marinara.",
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
      vendorId: "demo_vendor_roma",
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

  for (const item of demoItems) {
    await menuItemsCol().updateOne({ id: item.id }, { $setOnInsert: item }, { upsert: true });
  }

  console.log("[seed] Demo vendors (all Free plan) and 6 approved demo menu items seeded.");
  process.exit(0);
}

runSeed().catch((err) => {
  console.error("[seed] Failed:", err);
  process.exit(1);
});
