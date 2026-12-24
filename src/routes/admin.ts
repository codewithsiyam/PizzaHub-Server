import { Router } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
  menuItemsCol,
  ordersCol,
  transactionsCol,
  usersCol,
  normalizeUserId,
  PIZZA_CATEGORIES,
} from "../config/db.js";
import { authenticateUser, checkBlockedUser, requireAdmin } from "../middleware/auth.js";

const router = Router();
router.use(authenticateUser, checkBlockedUser, requireAdmin);

const blockSchema = z.object({ isBlocked: z.boolean() });
const menuStatusSchema = z.object({
  status: z.enum(["approved", "rejected", "inactive"]),
  note: z.string().trim().max(300).optional(),
});
const bulkStatusSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(50),
  status: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(300).optional(),
});

router.get("/overview", async (_req, res, next) => {
  try {
    const [users, items, orders, transactions] = await Promise.all([
      usersCol().find().toArray(),
      menuItemsCol().find().toArray(),
      ordersCol().find().toArray(),
      transactionsCol().find().toArray(),
    ]);

    const menuByCategory = PIZZA_CATEGORIES.map((name) => ({
      name,
      count: items.filter((i) => i.category === name).length,
    }));

    const statuses = ["pending", "accepted", "rejected", "cancelled"] as const;
    const ordersByStatus = statuses.map((status) => ({
      status,
      count: orders.filter((o) => o.status === status).length,
    }));

    const ordersTrend = Array.from({ length: 7 }, (_, idx) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - idx));
      const iso = d.toISOString().slice(0, 10);
      const dayOrders = orders.filter((o) => String(o.createdAt).slice(0, 10) === iso);
      const dayAccepted = dayOrders.filter((o) => o.status === "accepted");
      return {
        date: iso,
        label: d.toLocaleDateString("en-US", { weekday: "short" }),
        orders: dayOrders.length,
        revenue: Number(
          dayAccepted
            .reduce(
              (sum, o) =>
                sum +
                (typeof o.subtotal === "number"
                  ? o.subtotal
                  : (o.unitPrice || 0) * (o.quantity || 1)),
              0
            )
            .toFixed(2)
        ),
      };
    });

    const usersByRole = [
      { role: "customers", count: users.filter((u) => u.role === "customer").length },
      { role: "vendors", count: users.filter((u) => u.role === "vendor").length },
      { role: "admins", count: users.filter((u) => u.role === "admin").length },
    ];

    res.json({
      stats: {
        totalUsers: users.length,
        totalVendors: users.filter((u) => u.role === "vendor").length,
        totalCustomers: users.filter((u) => u.role === "customer").length,
        totalMenuItems: items.length,
        pendingMenuItems: items.filter((i) => i.status === "pending").length,
        approvedMenuItems: items.filter((i) => i.status === "approved").length,
        totalOrders: orders.length,
        pendingOrders: orders.filter((o) => o.status === "pending").length,
        acceptedOrders: orders.filter((o) => o.status === "accepted").length,
        totalTransactions: transactions.length,
        paidRevenue: transactions
          .filter((t) => t.status === "paid")
          .reduce((sum, t) => sum + t.amount, 0),
      },
      charts: { menuByCategory, ordersByStatus, ordersTrend, usersByRole },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/users", async (req, res, next) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const role = typeof req.query.role === "string" ? req.query.role.trim() : "";
    const filter: Record<string, unknown> = {};
    if (role && role !== "all") filter.role = role;
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ name: rx }, { email: rx }, { businessName: rx }];
    }
    const users = await usersCol().find(filter).sort({ createdAt: -1 }).toArray();
    const orderRefs = await ordersCol()
      .find({}, { projection: { customerId: 1, vendorId: 1 } })
      .toArray();
    const orderCountByUser = new Map<string, number>();
    for (const o of orderRefs) {
      orderCountByUser.set(o.customerId, (orderCountByUser.get(o.customerId) || 0) + 1);
      orderCountByUser.set(o.vendorId, (orderCountByUser.get(o.vendorId) || 0) + 1);
    }
    res.json({
      users: users.map((u) => {
        const id = normalizeUserId(u);
        return {
          id,
          name: u.name,
          email: u.email,
          image: u.image || undefined,
          role: u.role || "customer",
          isBlocked: Boolean(u.isBlocked),
          businessName: u.businessName || undefined,
          phone: u.phone || undefined,
          subscriptionPlan: u.subscriptionPlan === "premium" ? "premium" : "free",
          ordersCount: orderCountByUser.get(id) || 0,
          createdAt: u.createdAt,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/users/:id/block", async (req, res, next) => {
  try {
    const parsed = blockSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation Error", message: "isBlocked boolean is required." });
      return;
    }
    const target = await usersCol().findOne({ id: req.params.id });
    if (!target) {
      res.status(404).json({ error: "Not Found", message: "User not found." });
      return;
    }
    if (target.role === "admin") {
      res.status(403).json({ error: "Forbidden", message: "Admin accounts cannot be blocked." });
      return;
    }
    await usersCol().updateOne(
      { id: req.params.id },
      { $set: { isBlocked: parsed.data.isBlocked, updatedAt: new Date().toISOString() } }
    );
    res.json({ updated: true, isBlocked: parsed.data.isBlocked });
  } catch (err) {
    next(err);
  }
});

router.get("/menu", async (req, res, next) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const status = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const category = typeof req.query.category === "string" ? req.query.category.trim() : "";
    const filter: Record<string, unknown> = {};
    if (status && status !== "all") filter.status = status;
    if (category && category !== "all") filter.category = category;
    if (search) {
      const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [{ itemName: rx }, { location: rx }, { description: rx }];
    }
    const items = await menuItemsCol().find(filter).sort({ createdAt: -1 }).toArray();
    const vendorIds = Array.from(new Set(items.map((i) => i.vendorId)));
    const vendors = vendorIds.length
      ? await usersCol().find({ id: { $in: vendorIds } }).toArray()
      : [];
    const vendorMap = new Map(vendors.map((v) => [normalizeUserId(v), v]));

    res.json({
      items: items.map((item) => {
        const v = vendorMap.get(item.vendorId);
        return {
          ...item,
          vendor: v
            ? {
                id: normalizeUserId(v),
                name: v.name,
                businessName: v.businessName || v.name,
                subscriptionPlan: v.subscriptionPlan === "premium" ? "premium" : "free",
              }
            : undefined,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/menu/:id/status", async (req, res, next) => {
  try {
    const parsed = menuStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation Error", message: "Invalid menu item status." });
      return;
    }

    const item = await menuItemsCol().findOne({ id: req.params.id });
    if (!item) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }

    if (parsed.data.status === "approved" && item.status !== "approved") {
      const vendor = await usersCol().findOne({ id: item.vendorId });
      if (vendor && vendor.subscriptionPlan !== "premium") {
        const activeCount = await menuItemsCol().countDocuments({
          vendorId: item.vendorId,
          status: "approved",
        });
        if (activeCount >= 3) {
          res.status(403).json({
            error: "Plan Limit Reached",
            message: "Free vendor already has 3 active menu items. Upgrade required before approving more.",
          });
          return;
        }
      }
    }

    const note = parsed.data.note?.trim();
    const setFields: Record<string, unknown> = {
      status: parsed.data.status,
      updatedAt: new Date().toISOString(),
    };
    if (parsed.data.status === "approved") {
      setFields.moderationNote = "";
    } else if (note) {
      setFields.moderationNote = note;
    }
    await menuItemsCol().updateOne({ id: item.id }, { $set: setFields });
    res.json({ updated: true, status: parsed.data.status, moderationNote: setFields.moderationNote ?? item.moderationNote ?? "" });
  } catch (err) {
    next(err);
  }
});

// Admin: Bulk approve or reject menu items (Free plan 3-active-item limit still enforced)
router.patch("/menu/bulk-status", async (req, res, next) => {
  try {
    const parsed = bulkStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid bulk status payload.",
      });
      return;
    }
    const { ids, status, note } = parsed.data;
    const items = await menuItemsCol().find({ id: { $in: ids } }).toArray();
    const itemMap = new Map(items.map((i) => [i.id, i]));
    const now = new Date().toISOString();
    const skipped: { id: string; reason: string }[] = [];
    const approvedNowByVendor = new Map<string, number>();
    let updated = 0;

    for (const id of ids) {
      const item = itemMap.get(id);
      if (!item) {
        skipped.push({ id, reason: "Item not found." });
        continue;
      }
      if (status === "approved" && item.status !== "approved") {
        const vendor = await usersCol().findOne({ id: item.vendorId });
        if (vendor && vendor.subscriptionPlan !== "premium") {
          const activeCount = await menuItemsCol().countDocuments({
            vendorId: item.vendorId,
            status: "approved",
          });
          const alreadyQueued = approvedNowByVendor.get(item.vendorId) || 0;
          if (activeCount + alreadyQueued >= 3) {
            skipped.push({
              id,
              reason: "Free vendor already has 3 active items. Upgrade to Premium required.",
            });
            continue;
          }
          approvedNowByVendor.set(item.vendorId, alreadyQueued + 1);
        }
      }
      const setFields: Record<string, unknown> = { status, updatedAt: now };
      if (status === "approved") setFields.moderationNote = "";
      else if (note) setFields.moderationNote = note;
      await menuItemsCol().updateOne({ id }, { $set: setFields });
      updated++;
    }

    res.json({ updated, skipped });
  } catch (err) {
    next(err);
  }
});

// Admin: Remove an inappropriate review and recalculate rating
router.delete("/menu/:id/reviews/:reviewId", async (req, res, next) => {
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
});

router.delete("/menu/:id", async (req, res, next) => {
  try {
    const result = await menuItemsCol().deleteOne({ id: req.params.id });
    if (result.deletedCount === 0) {
      res.status(404).json({ error: "Not Found", message: "Menu item not found." });
      return;
    }
    res.json({ deleted: true });
  } catch (err) {
    next(err);
  }
});

// Strictly Read-Only Transactions Ledger (no PATCH/PUT/DELETE endpoints exist)
router.get("/transactions", async (_req, res, next) => {
  try {
    const txs = await transactionsCol().find().sort({ createdAt: -1 }).toArray();
    const vendorIds = Array.from(new Set(txs.map((t) => t.vendorId)));
    const objectIds = vendorIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
    const vendors = vendorIds.length
      ? await usersCol()
          .find({
            $or: [
              { id: { $in: vendorIds } },
              ...(objectIds.length ? [{ _id: { $in: objectIds } }] : []),
            ],
          })
          .toArray()
      : [];
    const vendorMap = new Map(vendors.map((v) => [normalizeUserId(v), v]));

    res.json({
      transactions: txs.map((tx) => {
        const v = vendorMap.get(tx.vendorId);
        return {
          ...tx,
          vendor: v
            ? {
                id: normalizeUserId(v),
                name: v.name,
                email: v.email,
                businessName: v.businessName || v.name,
              }
            : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

// Read-Only All Customer Orders for Admin monitoring
router.get("/orders", async (_req, res, next) => {
  try {
    const orders = await ordersCol().find().sort({ createdAt: -1 }).toArray();
    const itemIds = Array.from(new Set(orders.map((o) => o.itemId)));
    const userIds = Array.from(new Set(orders.flatMap((o) => [o.vendorId, o.customerId])));
    const objIds = userIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));

    const [items, users] = await Promise.all([
      itemIds.length ? menuItemsCol().find({ id: { $in: itemIds } }).toArray() : [],
      userIds.length
        ? usersCol()
            .find({
              $or: [
                { id: { $in: userIds } },
                ...(objIds.length ? [{ _id: { $in: objIds } }] : []),
              ],
            })
            .toArray()
        : [],
    ]);

    const itemMap = new Map(items.map((i) => [i.id, i]));
    const userMap = new Map(users.map((u) => [normalizeUserId(u), u]));

    res.json({
      orders: orders.map((o) => {
        const item = itemMap.get(o.itemId);
        const vendor = userMap.get(o.vendorId);
        const customer = userMap.get(o.customerId);
        return {
          ...o,
          item: item ? { id: item.id, itemName: item.itemName, price: item.price } : null,
          vendor: vendor
            ? { id: normalizeUserId(vendor), businessName: vendor.businessName || vendor.name }
            : null,
          customer: customer
            ? { id: normalizeUserId(customer), name: customer.name, email: customer.email }
            : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
