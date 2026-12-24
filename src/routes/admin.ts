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

router.get("/overview", async (req, res, next) => {
  try {
    const rangeRaw = Number(req.query.range || 7);
    const range = [7, 30, 90].includes(rangeRaw) ? rangeRaw : 7;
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

    const ordersTrend = Array.from({ length: range }, (_, idx) => {
      const d = new Date();
      d.setDate(d.getDate() - (range - 1 - idx));
      const iso = d.toISOString().slice(0, 10);
      const dayOrders = orders.filter((o) => String(o.createdAt).slice(0, 10) === iso);
      const dayAccepted = dayOrders.filter((o) => o.status === "accepted");
      return {
        date: iso,
        label:
          range <= 7
            ? d.toLocaleDateString("en-US", { weekday: "short" })
            : d.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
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
        totalReviews: items.reduce((sum, i) => sum + (i.reviews?.length || 0), 0),
        totalPremiumVendors: users.filter((u) => u.role === "vendor" && u.subscriptionPlan === "premium").length,
        range,
      },
      charts: { menuByCategory, ordersByStatus, ordersTrend, usersByRole },
    });
  } catch (err) {
    next(err);
  }
});

// Admin: Review moderation queue across all dishes
router.get("/reviews", async (req, res, next) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    const maxRating = req.query.maxRating ? Number(req.query.maxRating) : undefined;
    const items = await menuItemsCol().find({ "reviews.0": { $exists: true } }).toArray();
    const vendorIds = Array.from(new Set(items.map((i) => i.vendorId)));
    const vendors = vendorIds.length ? await usersCol().find({ id: { $in: vendorIds } }).toArray() : [];
    const vendorMap = new Map(vendors.map((v) => [normalizeUserId(v), v]));
    const rows = [];
    for (const item of items) {
      const vendor = vendorMap.get(item.vendorId);
      for (const review of item.reviews || []) {
        if (Number.isFinite(maxRating) && review.rating > (maxRating as number)) continue;
        const haystack = `${item.itemName} ${review.customerName || ""} ${review.comment || ""} ${vendor?.businessName || ""}`.toLowerCase();
        if (search && !haystack.includes(search)) continue;
        rows.push({
          reviewId: review.id,
          itemId: item.id,
          itemName: item.itemName,
          itemStatus: item.status,
          vendorId: item.vendorId,
          vendorName: vendor?.businessName || vendor?.name || "Partner Kitchen",
          customerId: review.customerId,
          customerName: review.customerName || "PizzaHub Guest",
          rating: review.rating,
          comment: review.comment || "",
          verified: Boolean(review.verified),
          vendorReply: review.vendorReply || null,
          createdAt: review.createdAt,
        });
      }
    }
    rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    res.json({ reviews: rows, total: rows.length });
  } catch (err) {
    next(err);
  }
});

// Admin: Vendor compliance overview (menu status counts, plan, reviews, orders)
router.get("/vendors/compliance", async (_req, res, next) => {
  try {
    const [vendors, items, orders] = await Promise.all([
      usersCol().find({ role: "vendor" }).toArray(),
      menuItemsCol().find().toArray(),
      ordersCol().find({}, { projection: { vendorId: 1, status: 1, subtotal: 1, unitPrice: 1, quantity: 1 } }).toArray(),
    ]);
    const rows = vendors.map((v) => {
      const id = normalizeUserId(v);
      const mine = items.filter((i) => i.vendorId === id);
      const ordersForVendor = orders.filter((o) => o.vendorId === id);
      const accepted = ordersForVendor.filter((o) => o.status === "accepted");
      const revenue = accepted.reduce(
        (sum, o) => sum + (typeof o.subtotal === "number" ? o.subtotal : (o.unitPrice || 0) * (o.quantity || 1)),
        0
      );
      const reviews = mine.reduce(
        (acc, i) => {
          for (const r of i.reviews || []) {
            acc.count += 1;
            acc.sum += r.rating;
            if (r.vendorReply) acc.replied += 1;
          }
          return acc;
        },
        { count: 0, sum: 0, replied: 0 }
      );
      return {
        id,
        name: v.name,
        email: v.email,
        businessName: v.businessName || v.name,
        image: v.image || undefined,
        isBlocked: Boolean(v.isBlocked),
        subscriptionPlan: v.subscriptionPlan === "premium" ? "premium" : "free",
        subscriptionExpiresAt: v.subscriptionExpiresAt || null,
        joinedAt: v.createdAt || null,
        menu: {
          total: mine.length,
          approved: mine.filter((i) => i.status === "approved").length,
          pending: mine.filter((i) => i.status === "pending").length,
          rejected: mine.filter((i) => i.status === "rejected").length,
          inactive: mine.filter((i) => i.status === "inactive").length,
          limit: v.subscriptionPlan === "premium" ? null : 3,
        },
        orders: {
          total: ordersForVendor.length,
          accepted: accepted.length,
          pending: ordersForVendor.filter((o) => o.status === "pending").length,
          revenue: Number(revenue.toFixed(2)),
        },
        reviews: {
          count: reviews.count,
          avg: reviews.count ? Number((reviews.sum / reviews.count).toFixed(2)) : 0,
          replied: reviews.replied,
        },
        autoAcceptOrders: Boolean(v.autoAcceptOrders),
        isOpenHoursConfigured: Boolean(v.storefront?.openTime && v.storefront?.closeTime),
      };
    });
    rows.sort((a, b) => b.orders.revenue - a.orders.revenue);
    res.json({ vendors: rows });
  } catch (err) {
    next(err);
  }
});

// Admin: Global search across users, dishes, orders and transactions
router.get("/search", async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!q) {
      res.json({ users: [], items: [], orders: [], transactions: [] });
      return;
    }
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const [users, items, orders, transactions] = await Promise.all([
      usersCol()
        .find({ $or: [{ name: rx }, { email: rx }, { businessName: rx }, { phone: rx }] })
        .limit(6)
        .toArray(),
      menuItemsCol()
        .find({ $or: [{ itemName: rx }, { category: rx }, { location: rx }, { description: rx }] })
        .limit(6)
        .toArray(),
      ordersCol()
        .find({ $or: [{ id: rx }, { customerId: rx }, { vendorId: rx }, { deliveryAddress: rx }, { "items.itemName": rx }, { message: rx }] })
        .sort({ createdAt: -1 })
        .limit(6)
        .toArray(),
      transactionsCol()
        .find({ $or: [{ id: rx }, { stripeSessionId: rx }, { vendorId: rx }] })
        .sort({ createdAt: -1 })
        .limit(6)
        .toArray(),
    ]);
    res.json({
      users: users.map((u) => ({
        id: normalizeUserId(u),
        name: u.name,
        email: u.email,
        role: u.role,
        businessName: u.businessName || undefined,
        isBlocked: Boolean(u.isBlocked),
      })),
      items: items.map((i) => ({
        id: i.id,
        itemName: i.itemName,
        status: i.status,
        category: i.category,
        price: i.price,
        vendorId: i.vendorId,
      })),
      orders: orders.map((o) => ({
        id: o.id,
        status: o.status,
        subtotal: o.subtotal ?? (o.unitPrice || 0) * (o.quantity || 1),
        vendorId: o.vendorId,
        customerId: o.customerId,
        deliveryDate: o.deliveryDate,
        createdAt: o.createdAt,
      })),
      transactions: transactions.map((t) => ({
        id: t.id,
        vendorId: t.vendorId,
        plan: t.plan,
        amount: t.amount,
        currency: t.currency,
        status: t.status,
        createdAt: t.createdAt,
      })),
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
          loyaltyPoints: Number(u.loyaltyPoints || 0),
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

    const now = new Date().toISOString();
    const note = parsed.data.note?.trim();
    const setFields: Record<string, unknown> = {
      status: parsed.data.status,
      updatedAt: now,
    };
    if (parsed.data.status === "approved") {
      setFields.moderationNote = "";
    } else if (note) {
      setFields.moderationNote = note;
    }
    await menuItemsCol().updateOne(
      { id: item.id },
      {
        $set: setFields,
        $push: {
          moderationHistory: {
            $each: [
              {
                status: parsed.data.status,
                note: note || "",
                timestamp: now,
                actorRole: "admin",
              },
            ],
            $slice: -30,
          },
        },
      } as Record<string, unknown>
    );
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
      await menuItemsCol().updateOne(
        { id },
        {
          $set: setFields,
          $push: {
            moderationHistory: {
              $each: [
                { status, note: note || "", timestamp: now, actorRole: "admin" },
              ],
              $slice: -30,
            },
          },
        } as Record<string, unknown>
      );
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
