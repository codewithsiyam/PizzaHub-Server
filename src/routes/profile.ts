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

const profileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  image: z.string().trim().url().or(z.literal("")).optional(),
  businessName: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).optional(),
  addresses: z.array(addressSchema).max(5).optional(),
});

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

    const userFilter = ObjectId.isValid(req.authUser!.id)
      ? { $or: [{ id: req.authUser!.id }, { _id: new ObjectId(req.authUser!.id) }] }
      : { id: req.authUser!.id };
    await usersCol().updateOne(userFilter, { $set: updates });
    res.json({
      user: {
        ...req.authUser!,
        name: parsed.data.name,
        image: parsed.data.image || undefined,
        phone: parsed.data.phone ?? req.authUser!.phone ?? "",
        addresses,
        businessName:
          req.authUser!.role === "vendor"
            ? parsed.data.businessName || req.authUser!.businessName
            : undefined,
      },
    });
  } catch (err) {
    next(err);
  }
});

export default router;
