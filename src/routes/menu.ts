import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import {
  menuItemsCol,
  usersCol,
  normalizeUserId,
  PIZZA_CATEGORIES,
  type MenuItemDoc,
  type UserDoc,
} from "../config/db.js";
import { env } from "../config/env.js";
import {
  authenticateUser,
  checkBlockedUser,
  requireVendor,
  verifyResourceOwnership,
} from "../middleware/auth.js";

const router = Router();

const IMGBB_URL_REGEX = /^https:\/\/(i\.ibb\.co|ibb\.co)\/.+/i;

const createMenuSchema = z.object({
  itemName: z.string().trim().min(2).max(120),
  category: z.enum(PIZZA_CATEGORIES),
  description: z.string().trim().min(10).max(1200),
  price: z.coerce.number().positive().max(1000),
  location: z.string().trim().min(2).max(120),
  images: z
    .array(z.string().url().refine((u) => IMGBB_URL_REGEX.test(u), "Images must be hosted on ImgBB."))
    .min(1, "At least one ImgBB-hosted image is required.")
    .max(5),
  prepTimeMinutes: z.coerce.number().int().min(5).max(180).optional(),
  isVegetarian: z.boolean().optional(),
  isSpicy: z.boolean().optional(),
});

const updateMenuSchema = z.object({
  itemName: z.string().trim().min(2).max(120).optional(),
  category: z.enum(PIZZA_CATEGORIES).optional(),
  description: z.string().trim().min(10).max(1200).optional(),
  price: z.coerce.number().positive().max(1000).optional(),
  location: z.string().trim().min(2).max(120).optional(),
  availabilityAction: z.enum(["activate", "deactivate"]).optional(),
});

async function enrichWithVendors(items: MenuItemDoc[]) {
  const vendorIds = Array.from(new Set(items.map((i) => i.vendorId)));
  const vendors = vendorIds.length
    ? await usersCol().find({ $or: [{ id: { $in: vendorIds } }] }).toArray()
    : [];
  const vendorMap = new Map<string, UserDoc>();
  for (const v of vendors) {
    vendorMap.set(normalizeUserId(v), v);
  }
  return items.map((item) => {
    const v = vendorMap.get(item.vendorId);
    return {
      ...item,
      vendor: v
        ? {
            id: normalizeUserId(v),
            name: v.name,
            businessName: v.businessName || v.name,
            subscriptionPlan: v.subscriptionPlan === "premium" ? "premium" : "free",
            image: v.image || undefined,
          }
        : undefined,
    };
  });
}

// Public: Server-side search, filter, sort & pagination
router.get("/", async (req, res, next) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    const location = typeof req.query.location === "string" ? req.query.location.trim() : "";
    const dietary = typeof req.query.dietary === "string" ? req.query.dietary.trim() : "";
    const featuredOnly = req.query.featuredOnly === "true";
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : undefined;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : undefined;
    const sort = typeof req.query.sort === "string" ? req.query.sort : "featured";
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(24, Math.max(1, Number(req.query.limit || 9)));

    const filter: Record<string, unknown> = { status: "approved" };
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ itemName: rx }, { description: rx }, { location: rx }, { category: rx }];
    }
    if (category && category !== "all") filter.category = category;
    if (location && location !== "all") filter.location = location;
    if (dietary === "vegetarian") filter.isVegetarian = true;
    if (dietary === "spicy") filter.isSpicy = true;
    if (Number.isFinite(minPrice) || Number.isFinite(maxPrice)) {
      const priceRange: Record<string, number> = {};
      if (Number.isFinite(minPrice)) priceRange.$gte = minPrice!;
      if (Number.isFinite(maxPrice)) priceRange.$lte = maxPrice!;
      filter.price = priceRange;
    }

    const allApproved = await menuItemsCol().find(filter).toArray();
    let enriched = await enrichWithVendors(allApproved);

    if (featuredOnly) {
      enriched = enriched.filter((i) => i.vendor?.subscriptionPlan === "premium");
    }

    if (sort === "price_asc") {
      enriched.sort((a, b) => a.price - b.price);
    } else if (sort === "price_desc") {
      enriched.sort((a, b) => b.price - a.price);
    } else if (sort === "newest") {
      enriched.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } else {
      // Featured: Premium vendors first, then newest
      enriched.sort((a, b) => {
        const aPrem = a.vendor?.subscriptionPlan === "premium" ? 1 : 0;
        const bPrem = b.vendor?.subscriptionPlan === "premium" ? 1 : 0;
        if (bPrem !== aPrem) return bPrem - aPrem;
        return b.createdAt.localeCompare(a.createdAt);
      });
    }

    const total = enriched.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const start = (page - 1) * limit;
    const paged = enriched.slice(start, start + limit);

    const locations = await menuItemsCol().distinct("location", { status: "approved" });

    res.json({
      items: paged,
      pagination: { page, limit, total, totalPages },
      locations: (locations as string[]).sort(),
    });
  } catch (err) {
    next(err);
  }
});

// Vendor: List own items
router.get("/vendor/mine", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const vendorId = req.authUser!.id;
    const items = await menuItemsCol().find({ vendorId }).sort({ createdAt: -1 }).toArray();
    const activeItems = items.filter((i) => i.status === "approved").length;
    const pendingItems = items.filter((i) => i.status === "pending").length;
    const rejectedItems = items.filter((i) => i.status === "rejected").length;
    const inactiveItems = items.filter((i) => i.status === "inactive").length;
    const plan = req.authUser!.subscriptionPlan;

    res.json({
      items,
      stats: {
        totalItems: items.length,
        activeItems,
        pendingItems,
        rejectedItems,
        inactiveItems,
        subscriptionPlan: plan,
        maxActiveItems: plan === "premium" ? null : 3,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Vendor-only: ImgBB server-side upload (IMGBB_API_KEY never exposed to client)
router.post("/upload/imgbb", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    if (!env.imgbbApiKey) {
      res.status(503).json({
        error: "ImgBB Not Configured",
        message: "IMGBB_API_KEY is not configured on the server.",
      });
      return;
    }

    const { imageBase64 } = req.body as { imageBase64?: string };
    if (!imageBase64 || typeof imageBase64 !== "string") {
      res.status(400).json({ error: "Bad Request", message: "imageBase64 is required." });
      return;
    }

    const mimeMatch = imageBase64.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,(.+)$/i);
    if (!mimeMatch) {
      res.status(400).json({
        error: "Invalid Image",
        message: "Only JPEG, PNG, WEBP, or GIF base64 images are allowed.",
      });
      return;
    }

    const rawBase64 = mimeMatch[2];
    const approxBytes = Math.ceil((rawBase64.length * 3) / 4);
    if (approxBytes > 5 * 1024 * 1024) {
      res.status(400).json({ error: "File Too Large", message: "Image must be 5 MB or smaller." });
      return;
    }

    const form = new URLSearchParams();
    form.set("image", rawBase64);

    const imgbbRes = await fetch(
      `https://api.imgbb.com/1/upload?key=${encodeURIComponent(env.imgbbApiKey)}`,
      { method: "POST", body: form }
    );
    const data = (await imgbbRes.json()) as {
      success?: boolean;
      data?: { display_url?: string; url?: string };
      error?: { message?: string };
    };

    if (!imgbbRes.ok || !data.success || !(data.data?.display_url || data.data?.url)) {
      res.status(502).json({
        error: "ImgBB Upload Failed",
        message: data.error?.message || "ImgBB rejected the image upload.",
      });
      return;
    }

    res.json({ url: data.data.display_url || data.data.url });
  } catch (err) {
    next(err);
  }
});

// Vendor: Create Menu Item (always starts Pending)
router.post("/vendor", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const parsed = createMenuSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid menu item data.",
      });
      return;
    }

    const now = new Date().toISOString();
    const doc: MenuItemDoc = {
      id: `menu_${crypto.randomBytes(6).toString("hex")}`,
      vendorId: req.authUser!.id,
      ...parsed.data,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };

    await menuItemsCol().insertOne(doc);
    res.status(201).json({ item: doc });
  } catch (err) {
    next(err);
  }
});

// Vendor: Update own menu item or toggle active/inactive (enforces Free plan max 3 active)
router.patch("/vendor/:id", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const existing = await menuItemsCol().findOne({ id: req.params.id });
    if (!existing) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }
    if (!verifyResourceOwnership(existing.vendorId, req, res)) return;

    const parsed = updateMenuSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid update payload.",
      });
      return;
    }

    const updates: Partial<MenuItemDoc> = { updatedAt: new Date().toISOString() };
    const contentChanged =
      (parsed.data.itemName && parsed.data.itemName !== existing.itemName) ||
      (parsed.data.category && parsed.data.category !== existing.category) ||
      (parsed.data.description && parsed.data.description !== existing.description) ||
      (parsed.data.price !== undefined && parsed.data.price !== existing.price);

    if (parsed.data.itemName) updates.itemName = parsed.data.itemName;
    if (parsed.data.category) updates.category = parsed.data.category;
    if (parsed.data.description) updates.description = parsed.data.description;
    if (parsed.data.price !== undefined) updates.price = parsed.data.price;
    if (parsed.data.location) updates.location = parsed.data.location;

    if (contentChanged && existing.status === "approved" && !parsed.data.availabilityAction) {
      updates.status = "pending";
    }

    if (parsed.data.availabilityAction === "deactivate" && existing.status === "approved") {
      updates.status = "inactive";
    } else if (parsed.data.availabilityAction === "activate" && existing.status === "inactive") {
      if (req.authUser!.subscriptionPlan !== "premium") {
        const activeCount = await menuItemsCol().countDocuments({
          vendorId: existing.vendorId,
          status: "approved",
        });
        if (activeCount >= 3) {
          res.status(403).json({
            error: "Plan Limit Reached",
            message: "Free vendors may have at most 3 active menu items. Upgrade to Premium for unlimited items.",
          });
          return;
        }
      }
      updates.status = "approved";
    }

    await menuItemsCol().updateOne({ id: existing.id }, { $set: updates });
    const updated = await menuItemsCol().findOne({ id: existing.id });
    res.json({ item: updated });
  } catch (err) {
    next(err);
  }
});

// Vendor: Delete own menu item
router.delete("/vendor/:id", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const existing = await menuItemsCol().findOne({ id: req.params.id });
    if (!existing) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }
    if (!verifyResourceOwnership(existing.vendorId, req, res)) return;
    await menuItemsCol().deleteOne({ id: existing.id });
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// Private: Item Details (authenticated users only)
router.get("/:id", authenticateUser, checkBlockedUser, async (req, res, next) => {
  try {
    const item = await menuItemsCol().findOne({ id: req.params.id });
    if (!item) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }
    const isOwnerOrAdmin =
      req.authUser!.role === "admin" || req.authUser!.id === item.vendorId;
    if (item.status !== "approved" && !isOwnerOrAdmin) {
      res.status(404).json({ error: "Not Found", message: "Menu item is not publicly available." });
      return;
    }
    const [enriched] = await enrichWithVendors([item]);
    res.json({ item: enriched });
  } catch (err) {
    next(err);
  }
});

export default router;
