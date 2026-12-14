import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { usersCol } from "../config/db.js";
import { authenticateUser, checkBlockedUser } from "../middleware/auth.js";

const router = Router();

const profileUpdateSchema = z.object({
  name: z.string().trim().min(2).max(100),
  image: z.string().trim().url().or(z.literal("")).optional(),
  businessName: z.string().trim().min(2).max(120).optional(),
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

    const userFilter = ObjectId.isValid(req.authUser!.id)
      ? { $or: [{ id: req.authUser!.id }, { _id: new ObjectId(req.authUser!.id) }] }
      : { id: req.authUser!.id };
    await usersCol().updateOne(userFilter, { $set: updates });
    res.json({
      user: {
        ...req.authUser!,
        name: parsed.data.name,
        image: parsed.data.image || undefined,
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
