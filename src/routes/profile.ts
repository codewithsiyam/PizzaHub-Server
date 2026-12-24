import { Router } from "express";
import crypto from "crypto";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { usersCol, type AddressEntry } from "../config/db.js";
import { authenticateUser, checkBlockedUser } from "../middleware/auth.js";

const router = Router();

const addressSchema = z.object({
  id: z.string().trim().min(1).max(60).optional(),
  label: z.string().trim().min(1).max(40),
  line: z.string().trim().min(5).max(300),
  phone: z.string().trim().max(30).optional(),
  isDefault: z.boolean().optional(),
});

const storefrontSchema = z.object({
  tagline: z.string().trim().max(120).optional().default(""),
  story: z.string().trim().max(1000).optional().default(""),
  coverImage: z.string().trim().url().or(z.literal("")).optional().default(""),
  openTime: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Open time must be HH:MM.")
    .or(z.literal(""))
    .optional()
    .default(""),
  closeTime: z
    .string()
    .trim()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Close time must be HH:MM.")
    .or(z.literal(""))
    .optional()
    .default(""),
  closedDays: z.array(z.number().int().min(0).max(6)).max(7).optional().default([]),
  deliveryZones: z.array(z.string().trim().min(2).max(60)).max(10).optional().default([]),
  instagram: z.string().trim().url().or(z.literal("")).optional().default(""),
});

const offerSchema = z
  .object({
    id: z.string().trim().max(60).optional(),
    code: z
      .string()
      .trim()
      .min(3, "Offer code must be at least 3 characters.")
      .max(20)
      .regex(/^[A-Za-z0-9]+$/, "Offer code must contain letters and numbers only."),
    title: z.string().trim().min(2).max(80),
    description: z.string().trim().max(160).optional().default(""),
    kind: z.enum(["percent", "flat"]),
    value: z.coerce.number().positive(),
    minSubtotal: z.coerce.number().min(0).max(10000).optional().default(0),
    active: z.boolean().optional().default(true),
    expiresAt: z.string().trim().max(40).optional().nullable(),
  })
  .refine((o) => (o.kind === "percent" ? o.value <= 90 : o.value <= 500), {
    message: "Percent offers must be 90 or less; flat offers must be $500 or less.",
  });

const profileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  image: z.string().trim().url().or(z.literal("")).optional(),
  businessName: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  addresses: z.array(addressSchema).max(5).optional(),
  storefront: storefrontSchema.optional(),
  offers: z.array(offerSchema).max(5).optional(),
  autoAcceptOrders: z.boolean().optional(),
});

function sanitizeStorefront(sf: z.infer<typeof storefrontSchema>) {
  return {
    tagline: sf.tagline,
    story: sf.story,
    coverImage: sf.coverImage,
    openTime: sf.openTime,
    closeTime: sf.closeTime,
    closedDays: Array.from(new Set(sf.closedDays)).sort(),
    deliveryZones: Array.from(new Set(sf.deliveryZones.map((z) => z.trim()).filter(Boolean))),
    instagram: sf.instagram,
  };
}

function sanitizeOffers(offers: z.infer<typeof offerSchema>[]) {
  const seen = new Set<string>();
  const result = [];
  for (const o of offers) {
    const code = o.code.toUpperCase();
    if (seen.has(code)) continue;
    seen.add(code);
    result.push({
      id: o.id || `off_${crypto.randomBytes(5).toString("hex")}`,
      code,
      title: o.title,
      description: o.description || "",
      kind: o.kind,
      value: Number(o.value),
      minSubtotal: Number(o.minSubtotal || 0),
      active: o.active !== false,
      expiresAt: o.expiresAt ? o.expiresAt : null,
    });
  }
  return result;
}

function sanitizeAddresses(addresses: z.infer<typeof addressSchema>[]): AddressEntry[] {
  let defaultAssigned = false;
  return addresses.map((a, idx) => {
    const isDefault = Boolean(a.isDefault) && !defaultAssigned;
    if (isDefault) defaultAssigned = true;
    return {
      id: a.id || `addr_${crypto.randomBytes(5).toString("hex")}`,
      label: a.label,
      line: a.line,
      ...(a.phone ? { phone: a.phone } : {}),
      isDefault: idx === 0 ? true : isDefault,
    };
  }).map((a, idx) => (idx === 0 ? { ...a, isDefault: true } : a));
}

// Private: Current user's editable profile (including saved addresses)
router.get("/", authenticateUser, checkBlockedUser, async (req, res, next) => {
  try {
    const userFilter = ObjectId.isValid(req.authUser!.id)
      ? { $or: [{ id: req.authUser!.id }, { _id: new ObjectId(req.authUser!.id) }] }
      : { id: req.authUser!.id };
    const doc = await usersCol().findOne(userFilter);
    res.json({
      user: {
        ...req.authUser!,
        phone: doc?.phone || "",
        addresses: doc?.addresses || [],
        loyaltyPoints: Number(doc?.loyaltyPoints || 0),
        storefront: doc?.storefront || {},
        offers: doc?.offers || [],
        autoAcceptOrders: Boolean(doc?.autoAcceptOrders),
        createdAt: doc?.createdAt || null,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Users can update ONLY editable profile fields — never role, isBlocked, or subscriptionPlan
router.patch("/", authenticateUser, checkBlockedUser, async (req, res, next) => {
  try {
    const parsed = profileUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid profile update.",
      });
      return;
    }

    const updates: Record<string, unknown> = {
      name: parsed.data.name,
      image: parsed.data.image ?? "",
      updatedAt: new Date().toISOString(),
    };
    if (req.authUser!.role === "vendor" && parsed.data.businessName) {
      updates.businessName = parsed.data.businessName;
    }
    if (parsed.data.phone !== undefined) {
      updates.phone = parsed.data.phone;
    }
    const addresses = parsed.data.addresses
      ? sanitizeAddresses(parsed.data.addresses)
      : undefined;
    if (addresses) {
      updates.addresses = addresses;
    }
    const isVendor = req.authUser!.role === "vendor";
    const storefront = isVendor && parsed.data.storefront ? sanitizeStorefront(parsed.data.storefront) : undefined;
    const offers = isVendor && parsed.data.offers ? sanitizeOffers(parsed.data.offers) : undefined;
    if (storefront) updates.storefront = storefront;
    if (offers) updates.offers = offers;
    if (isVendor && parsed.data.autoAcceptOrders !== undefined) {
      updates.autoAcceptOrders = parsed.data.autoAcceptOrders;
    }

    const userFilter = ObjectId.isValid(req.authUser!.id)
      ? { $or: [{ id: req.authUser!.id }, { _id: new ObjectId(req.authUser!.id) }] }
      : { id: req.authUser!.id };
    await usersCol().updateOne(userFilter, { $set: updates });
    const fresh = await usersCol().findOne(userFilter);
    res.json({
      user: {
        ...req.authUser!,
        name: parsed.data.name,
        image: parsed.data.image || undefined,
        phone: parsed.data.phone ?? req.authUser!.phone ?? "",
        addresses: addresses ?? fresh?.addresses ?? [],
        businessName: isVendor
          ? parsed.data.businessName || req.authUser!.businessName
          : undefined,
        loyaltyPoints: Number(fresh?.loyaltyPoints || 0),
        storefront: fresh?.storefront || {},
        offers: fresh?.offers || [],
        autoAcceptOrders: Boolean(fresh?.autoAcceptOrders),
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
