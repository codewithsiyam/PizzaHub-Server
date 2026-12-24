import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import {
  menuItemsCol,
  ordersCol,
  usersCol,
  normalizeUserId,
  PIZZA_CATEGORIES,
  type MenuItemDoc,
  type MenuItemReview,
  type MenuOptionGroup,
  type UserDoc,
  type VendorOffer,
} from "../config/db.js";
import { env } from "../config/env.js";
import {
  authenticateUser,
  checkBlockedUser,
  requireAdmin,
  requireCustomer,
  requireVendor,
  verifyResourceOwnership,
} from "../middleware/auth.js";

const router = Router();

const IMGBB_URL_REGEX = /^https:\/\/(i\.ibb\.co|ibb\.co)\/.+/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

const optionChoiceSchema = z.object({
  id: z.string().trim().max(60).optional(),
  label: z.string().trim().min(1).max(40),
  priceDelta: z.coerce.number().min(-100).max(500).optional().default(0),
});

const optionGroupSchema = z.object({
  id: z.string().trim().max(60).optional(),
  name: z.string().trim().min(1).max(40),
  required: z.boolean().optional().default(false),
  maxSelections: z.coerce.number().int().min(1).max(10).optional(),
  choices: z.array(optionChoiceSchema).min(1).max(12),
});

function normalizeOptions(groups: z.infer<typeof optionGroupSchema>[] | undefined): MenuOptionGroup[] | undefined {
  if (!groups) return undefined;
  const seen = new Set<string>();
  return groups.map((g) => {
    let gid = g.id || `optg_${crypto.randomBytes(4).toString("hex")}`;
    while (seen.has(gid)) gid = `optg_${crypto.randomBytes(4).toString("hex")}`;
    seen.add(gid);
    return {
      id: gid,
      name: g.name,
      required: Boolean(g.required),
      ...(g.maxSelections ? { maxSelections: g.maxSelections } : {}),
      choices: g.choices.map((c) => {
        let cid = c.id || `optc_${crypto.randomBytes(4).toString("hex")}`;
        while (seen.has(cid)) cid = `optc_${crypto.randomBytes(4).toString("hex")}`;
        seen.add(cid);
        return { id: cid, label: c.label, priceDelta: Number(c.priceDelta || 0) };
      }),
    };
  });
}

const itemExtrasSchema = {
  options: z.array(optionGroupSchema).max(4).optional(),
  calories: z.coerce.number().int().min(0).max(5000).optional(),
  allergens: z.array(z.string().trim().min(1).max(30)).max(12).optional(),
  ingredients: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  soldOutDates: z.array(z.string().regex(DATE_REGEX, "Sold-out dates must be YYYY-MM-DD.")).max(45).optional(),
};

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
  ...itemExtrasSchema,
});

const updateMenuSchema = z.object({
  itemName: z.string().trim().min(2).max(120).optional(),
  category: z.enum(PIZZA_CATEGORIES).optional(),
  description: z.string().trim().min(10).max(1200).optional(),
  price: z.coerce.number().positive().max(1000).optional(),
  location: z.string().trim().min(2).max(120).optional(),
  images: z
    .array(z.string().url().refine((u) => IMGBB_URL_REGEX.test(u), "Images must be hosted on ImgBB."))
    .min(1, "At least one ImgBB-hosted image is required.")
    .max(5)
    .optional(),
  prepTimeMinutes: z.coerce.number().int().min(5).max(180).optional(),
  isVegetarian: z.boolean().optional(),
  isSpicy: z.boolean().optional(),
  availabilityAction: z.enum(["activate", "deactivate"]).optional(),
  ...itemExtrasSchema,
});

const reviewSchema = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  comment: z.string().trim().max(600).optional().default(""),
});

const vendorReplySchema = z.object({
  text: z.string().trim().min(2, "Reply must be at least 2 characters.").max(400),
});

function findVendorById(vendorId: string): Promise<UserDoc | null> {
  return usersCol()
    .find({ role: "vendor" })
    .toArray()
    .then((list) => list.find((v) => normalizeUserId(v) === vendorId || v.id === vendorId) || null);
}

function publicOffers(vendor: UserDoc | null): VendorOffer[] {
  if (!vendor?.offers) return [];
  return vendor.offers
    .filter((o) => o.active && (!o.expiresAt || new Date(o.expiresAt).getTime() >= Date.now()))
    .map((o) => ({
      id: o.id,
      code: o.code,
      title: o.title,
      description: o.description || "",
      kind: o.kind,
      value: o.value,
      minSubtotal: o.minSubtotal || 0,
      active: true,
      expiresAt: o.expiresAt || null,
    }));
}

function computeIsOpen(storefront: UserDoc["storefront"]): boolean {
  if (!storefront?.openTime || !storefront?.closeTime) return true;
  const [oh, om] = storefront.openTime.split(":").map(Number);
  const [ch, cm] = storefront.closeTime.split(":").map(Number);
  if (![oh, om, ch, cm].every((n) => Number.isFinite(n))) return true;
  const dhaka = new Date(Date.now() + 6 * 60 * 60 * 1000);
  const day = dhaka.getUTCDay();
  if ((storefront.closedDays || []).includes(day)) return false;
  const open = oh * 60 + om;
  const close = ch * 60 + cm;
  const current = dhaka.getUTCHours() * 60 + dhaka.getUTCMinutes();
  if (open === close) return true;
  if (close < open) return current >= open || current < close;
  return current >= open && current < close;
}

function publicItemView(item: MenuItemDoc & { vendor?: unknown }) {
  const { reviews: _reviews, ...rest } = item;
  return rest;
}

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
    const ids =
      typeof req.query.ids === "string"
        ? req.query.ids
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean)
            .slice(0, 60)
        : [];
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : undefined;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : undefined;
    const sort = typeof req.query.sort === "string" ? req.query.sort : "featured";
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(24, Math.max(1, Number(req.query.limit || 9)));

    const filter: Record<string, unknown> = { status: "approved" };
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const matchingVendors = await usersCol()
        .find({ $or: [{ businessName: rx }, { name: rx }] })
        .project<{ id?: string; _id?: unknown }>({ id: 1, _id: 1 })
        .toArray();
      const vendorIds = matchingVendors.map((v) => normalizeUserId(v as UserDoc)).filter(Boolean);
      filter.$or = [
        { itemName: rx },
        { description: rx },
        { location: rx },
        { category: rx },
        ...(vendorIds.length ? [{ vendorId: { $in: vendorIds } }] : []),
      ];
    }
    if (category && category !== "all") filter.category = category;
    if (location && location !== "all") filter.location = location;
    if (ids.length) filter.id = { $in: ids };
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
    } else if (sort === "rating") {
      enriched.sort((a, b) => {
        const diff = (b.rating || 0) - (a.rating || 0);
        if (diff !== 0) return diff;
        return (b.ratingCount || 0) - (a.ratingCount || 0);
      });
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
      items: paged.map(publicItemView),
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
    const { options, ...rest } = parsed.data;
    const doc: MenuItemDoc = {
      id: `menu_${crypto.randomBytes(6).toString("hex")}`,
      vendorId: req.authUser!.id,
      ...rest,
      options: normalizeOptions(options),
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

// Vendor: Bulk menu actions (activate / deactivate / delete own items)
router.post("/vendor/bulk-action", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const bulkSchema = z.object({
      ids: z.array(z.string().min(1)).min(1).max(50),
      action: z.enum(["activate", "deactivate", "delete"]),
    });
    const parsed = bulkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid bulk action payload.",
      });
      return;
    }
    const vendorId = req.authUser!.id;
    const isPremium = req.authUser!.subscriptionPlan === "premium";
    const items = await menuItemsCol().find({ id: { $in: parsed.data.ids }, vendorId }).toArray();
    const itemMap = new Map(items.map((i) => [i.id, i]));
    const now = new Date().toISOString();
    const skipped: { id: string; reason: string }[] = [];
    let updated = 0;
    let activeCount = await menuItemsCol().countDocuments({ vendorId, status: "approved" });

    for (const id of parsed.data.ids) {
      const item = itemMap.get(id);
      if (!item) {
        skipped.push({ id, reason: "Item not found or not owned by your kitchen." });
        continue;
      }
      if (parsed.data.action === "delete") {
        await menuItemsCol().deleteOne({ id: item.id });
        if (item.status === "approved") activeCount = Math.max(0, activeCount - 1);
        updated++;
      } else if (parsed.data.action === "deactivate") {
        if (item.status !== "approved") {
          skipped.push({ id, reason: "Only approved (active) dishes can be deactivated." });
          continue;
        }
        await menuItemsCol().updateOne({ id: item.id }, { $set: { status: "inactive", updatedAt: now } });
        activeCount = Math.max(0, activeCount - 1);
        updated++;
      } else {
        if (item.status !== "inactive") {
          skipped.push({ id, reason: "Only inactive dishes can be activated." });
          continue;
        }
        if (!isPremium && activeCount >= 3) {
          skipped.push({
            id,
            reason: "Free vendors may have at most 3 active menu items. Upgrade to Premium for unlimited items.",
          });
          continue;
        }
        await menuItemsCol().updateOne({ id: item.id }, { $set: { status: "approved", updatedAt: now } });
        activeCount++;
        updated++;
      }
    }
    res.json({ updated, skipped });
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
    const normalizedOptions = parsed.data.options !== undefined ? normalizeOptions(parsed.data.options) : undefined;
    const optionsChanged =
      normalizedOptions !== undefined &&
      JSON.stringify(normalizedOptions) !== JSON.stringify(existing.options || []);
    const contentChanged =
      (parsed.data.itemName && parsed.data.itemName !== existing.itemName) ||
      (parsed.data.category && parsed.data.category !== existing.category) ||
      (parsed.data.description && parsed.data.description !== existing.description) ||
      (parsed.data.price !== undefined && parsed.data.price !== existing.price) ||
      optionsChanged;

    if (parsed.data.itemName) updates.itemName = parsed.data.itemName;
    if (parsed.data.category) updates.category = parsed.data.category;
    if (parsed.data.description) updates.description = parsed.data.description;
    if (parsed.data.price !== undefined) updates.price = parsed.data.price;
    if (parsed.data.location) updates.location = parsed.data.location;
    if (parsed.data.images) updates.images = parsed.data.images;
    if (parsed.data.prepTimeMinutes !== undefined) updates.prepTimeMinutes = parsed.data.prepTimeMinutes;
    if (parsed.data.isVegetarian !== undefined) updates.isVegetarian = parsed.data.isVegetarian;
    if (parsed.data.isSpicy !== undefined) updates.isSpicy = parsed.data.isSpicy;
    if (normalizedOptions !== undefined) updates.options = normalizedOptions;
    if (parsed.data.calories !== undefined) updates.calories = parsed.data.calories;
    if (parsed.data.allergens !== undefined) updates.allergens = parsed.data.allergens;
    if (parsed.data.ingredients !== undefined) updates.ingredients = parsed.data.ingredients;
    if (parsed.data.soldOutDates !== undefined) {
      updates.soldOutDates = Array.from(new Set(parsed.data.soldOutDates)).sort().slice(-45);
    }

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

// Public: Partner kitchen storefront profile + its approved dishes
router.get("/vendor/:vendorId/profile", async (req, res, next) => {
  try {
    const direct =
      (await usersCol().findOne({ id: req.params.vendorId })) ||
      (await usersCol().findOne({ "accounts.accountId": req.params.vendorId }).catch(() => null));
    const vendorDoc =
      direct ||
      (await usersCol()
        .find({ role: "vendor" })
        .toArray()
        .then((list) => list.find((v) => normalizeUserId(v) === req.params.vendorId) || null));
    if (!vendorDoc || vendorDoc.role !== "vendor") {
      res.status(404).json({ error: "Not Found", message: "Partner kitchen not found." });
      return;
    }
    if (vendorDoc.isBlocked) {
      res.status(404).json({ error: "Not Found", message: "Partner kitchen is unavailable." });
      return;
    }
    const vendorId = normalizeUserId(vendorDoc);
    const items = await menuItemsCol()
      .find({ vendorId, status: "approved" })
      .sort({ createdAt: -1 })
      .toArray();
    const enriched = await enrichWithVendors(items);
    const rated = items.filter((i) => (i.ratingCount || 0) > 0);
    const avgRating = rated.length
      ? Number((rated.reduce((s, i) => s + (i.rating || 0), 0) / rated.length).toFixed(2))
      : 0;
    const locations = Array.from(new Set(items.map((i) => i.location)));
    const storefront = vendorDoc.storefront || {};
    res.json({
      vendor: {
        id: vendorId,
        name: vendorDoc.name,
        businessName: vendorDoc.businessName || vendorDoc.name,
        image: vendorDoc.image || undefined,
        subscriptionPlan: vendorDoc.subscriptionPlan === "premium" ? "premium" : "free",
        locations,
        avgRating,
        totalItems: items.length,
        isOpen: computeIsOpen(vendorDoc.storefront),
        storefront: {
          tagline: storefront.tagline || "",
          story: storefront.story || "",
          coverImage: storefront.coverImage || "",
          openTime: storefront.openTime || "",
          closeTime: storefront.closeTime || "",
          closedDays: storefront.closedDays || [],
          deliveryZones: storefront.deliveryZones || [],
          instagram: storefront.instagram || "",
        },
        offers: publicOffers(vendorDoc),
        autoAcceptOrders: Boolean(vendorDoc.autoAcceptOrders),
      },
      items: enriched.map(publicItemView),
    });
  } catch (err) {
    next(err);
  }
});

// Private: Item Details (authenticated users only) — includes reviews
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
    const vendorDoc = await findVendorById(item.vendorId);
    const publicVendor = vendorDoc
      ? {
          ...(enriched.vendor || {}),
          isOpen: computeIsOpen(vendorDoc.storefront),
          tagline: vendorDoc.storefront?.tagline || "",
          offers: publicOffers(vendorDoc),
        }
      : enriched.vendor;
    res.json({
      item: {
        ...enriched,
        vendor: publicVendor,
        rating: item.rating || 0,
        ratingCount: item.ratingCount || 0,
        reviews: [...(item.reviews || [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      },
    });
  } catch (err) {
    next(err);
  }
});

// Customer: Create or update own review (one per customer per item)
router.post("/:id/reviews", authenticateUser, checkBlockedUser, requireCustomer, async (req, res, next) => {
  try {
    const parsed = reviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Rating must be between 1 and 5.",
      });
      return;
    }
    const item = await menuItemsCol().findOne({ id: req.params.id });
    if (!item || item.status !== "approved") {
      res.status(404).json({ error: "Not Found", message: "Menu item is not available for review." });
      return;
    }
    const customerId = req.authUser!.id;
    const existing = (item.reviews || []).find((r) => r.customerId === customerId);
    const now = new Date().toISOString();
    const purchased = await ordersCol().findOne({
      customerId,
      status: "accepted",
      $or: [{ itemId: item.id }, { "items.itemId": item.id }],
    });
    const review: MenuItemReview = {
      id: existing?.id || `rev_${crypto.randomBytes(6).toString("hex")}`,
      customerId,
      customerName: req.authUser!.name || "PizzaHub Guest",
      rating: parsed.data.rating,
      comment: parsed.data.comment,
      verified: Boolean(existing?.verified || purchased),
      createdAt: existing?.createdAt || now,
      ...(existing?.vendorReply ? { vendorReply: existing.vendorReply } : {}),
    };
    const reviews = existing
      ? (item.reviews || []).map((r) => (r.customerId === customerId ? review : r))
      : [review, ...(item.reviews || [])];
    const ratingCount = reviews.length;
    const rating = Number(
      (reviews.reduce((sum, r) => sum + r.rating, 0) / Math.max(1, ratingCount)).toFixed(2)
    );
    await menuItemsCol().updateOne(
      { id: item.id },
      { $set: { reviews, rating, ratingCount, updatedAt: now } }
    );
    res.status(201).json({
      review,
      rating,
      ratingCount,
      reviews: [...reviews].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    });
  } catch (err) {
    next(err);
  }
});

// Vendor: Reply to a review left on their own dish (one reply per review)
router.post("/:id/reviews/:reviewId/reply", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const parsed = vendorReplySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Reply text is required.",
      });
      return;
    }
    const item = await menuItemsCol().findOne({ id: req.params.id });
    if (!item) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }
    if (!verifyResourceOwnership(item.vendorId, req, res)) return;
    const reviews = item.reviews || [];
    const target = reviews.find((r) => r.id === req.params.reviewId);
    if (!target) {
      res.status(404).json({ error: "Not Found", message: "Review not found." });
      return;
    }
    const vendorReply = { text: parsed.data.text, createdAt: new Date().toISOString() };
    const updated = reviews.map((r) => (r.id === target.id ? { ...r, vendorReply } : r));
    await menuItemsCol().updateOne(
      { id: item.id },
      { $set: { reviews: updated, updatedAt: new Date().toISOString() } }
    );
    res.json({ review: { ...target, vendorReply } });
  } catch (err) {
    next(err);
  }
});

// Admin: Remove an inappropriate review
router.delete(
  "/:id/reviews/:reviewId",
  authenticateUser,
  checkBlockedUser,
  requireAdmin,
  async (req, res, next) => {
    try {
      const item = await menuItemsCol().findOne({ id: req.params.id });
      if (!item) {
        res.status(404).json({ error: "Not Found", message: "Menu item not found." });
        return;
      }
      const reviews = (item.reviews || []).filter((r) => r.id !== req.params.reviewId);
      if (reviews.length === (item.reviews || []).length) {
        res.status(404).json({ error: "Not Found", message: "Review not found." });
        return;
      }
      const ratingCount = reviews.length;
      const rating = ratingCount
        ? Number((reviews.reduce((sum, r) => sum + r.rating, 0) / ratingCount).toFixed(2))
        : 0;
      await menuItemsCol().updateOne(
        { id: item.id },
        { $set: { reviews, rating, ratingCount, updatedAt: new Date().toISOString() } }
      );
      res.json({ deleted: true, rating, ratingCount });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
