import { Router } from "express";
import crypto from "crypto";
import { z } from "zod";
import {
  menuItemsCol,
  ordersCol,
  usersCol,
  normalizeUserId,
  type OrderDoc,
} from "../config/db.js";
import {
  authenticateUser,
  checkBlockedUser,
  requireCustomer,
  requireVendor,
  verifyResourceOwnership,
} from "../middleware/auth.js";

const router = Router();

const createOrderSchema = z.object({
  itemId: z.string().min(1),
  quantity: z.coerce.number().int().min(1).max(20).default(1),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be YYYY-MM-DD."),
  deliveryAddress: z.string().trim().min(5).max(300),
  message: z.string().trim().max(500).optional().default(""),
});

const vendorDecisionSchema = z.object({
  status: z.enum(["accepted", "rejected"]),
});

async function hydrateOrders(orders: OrderDoc[]) {
  const itemIds = Array.from(new Set(orders.map((o) => o.itemId)));
  const userIds = Array.from(new Set(orders.flatMap((o) => [o.vendorId, o.customerId])));

  const [items, users] = await Promise.all([
    itemIds.length ? menuItemsCol().find({ id: { $in: itemIds } }).toArray() : [],
    userIds.length ? usersCol().find({ id: { $in: userIds } }).toArray() : [],
  ]);

  const itemMap = new Map(items.map((i) => [i.id, i]));
  const userMap = new Map(users.map((u) => [normalizeUserId(u), u]));

  return orders.map((order) => {
    const item = itemMap.get(order.itemId);
    const vendor = userMap.get(order.vendorId);
    const customer = userMap.get(order.customerId);
    return {
      ...order,
      item: item
        ? {
            id: item.id,
            itemName: item.itemName,
            price: item.price,
            category: item.category,
            images: item.images,
            location: item.location,
          }
        : null,
      vendor: vendor
        ? {
            id: normalizeUserId(vendor),
            name: vendor.name,
            businessName: vendor.businessName || vendor.name,
            subscriptionPlan: vendor.subscriptionPlan === "premium" ? "premium" : "free",
          }
        : null,
      customer: customer
        ? {
            id: normalizeUserId(customer),
            name: customer.name,
            email: customer.email,
            image: customer.image || undefined,
          }
        : null,
    };
  });
}

const cartOrderSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        quantity: z.coerce.number().int().min(1).max(20),
      })
    )
    .min(1, "Cart must contain at least one item.")
    .max(25),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be YYYY-MM-DD."),
  deliveryAddress: z.string().trim().min(5).max(300),
  message: z.string().trim().max(500).optional().default(""),
});

// Customer-only: Multi-product Cart Checkout (Cash on Delivery only, grouped by Vendor)
router.post("/cart", authenticateUser, checkBlockedUser, requireCustomer, async (req, res, next) => {
  try {
    const parsed = cartOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid cart order details.",
      });
      return;
    }

    const itemIds = Array.from(new Set(parsed.data.items.map((i) => i.itemId)));
    const dbItems = await menuItemsCol().find({ id: { $in: itemIds } }).toArray();
    const itemMap = new Map(dbItems.map((i) => [i.id, i]));

    // Validate availability, ownership, and group by vendorId
    const byVendor = new Map<
      string,
      Array<{
        itemId: string;
        itemName: string;
        image?: string;
        quantity: number;
        unitPrice: number;
        lineSubtotal: number;
      }>
    >();

    for (const entry of parsed.data.items) {
      const dbItem = itemMap.get(entry.itemId);
      if (!dbItem || dbItem.status !== "approved") {
        res.status(400).json({
          error: "Unavailable Item",
          message: "One or more items in your cart are unavailable or awaiting Admin approval.",
        });
        return;
      }
      if (dbItem.vendorId === req.authUser!.id) {
        res.status(403).json({
          error: "Forbidden",
          message: "You cannot order your own menu item.",
        });
        return;
      }
      const unitPrice = Number(dbItem.price);
      const lineSubtotal = Number((unitPrice * entry.quantity).toFixed(2));
      const list = byVendor.get(dbItem.vendorId) || [];
      list.push({
        itemId: dbItem.id,
        itemName: dbItem.itemName,
        image: dbItem.images[0],
        quantity: entry.quantity,
        unitPrice,
        lineSubtotal,
      });
      byVendor.set(dbItem.vendorId, list);
    }

    const now = new Date().toISOString();
    const createdOrders: OrderDoc[] = [];

    for (const [vendorId, vendorItems] of byVendor.entries()) {
      const totalQty = vendorItems.reduce((s, i) => s + i.quantity, 0);
      const subtotal = Number(vendorItems.reduce((s, i) => s + i.lineSubtotal, 0).toFixed(2));
      const primary = vendorItems[0];
      const order: OrderDoc = {
        id: `ord_${crypto.randomBytes(6).toString("hex")}`,
        itemId: primary.itemId,
        vendorId,
        customerId: req.authUser!.id,
        items: vendorItems,
        quantity: totalQty,
        unitPrice: primary.unitPrice,
        subtotal,
        paymentMethod: "cod",
        paymentStatus: "unpaid",
        deliveryDate: parsed.data.deliveryDate,
        deliveryAddress: parsed.data.deliveryAddress,
        message: parsed.data.message,
        status: "pending",
        statusHistory: [
          {
            status: "pending",
            timestamp: now,
            actorRole: "customer",
            note: "Cash on Delivery cart order submitted to kitchen.",
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await ordersCol().insertOne(order);
      createdOrders.push(order);
    }

    res.status(201).json({ orders: createdOrders });
  } catch (err) {
    next(err);
  }
});

// Customer-only: Create Order (NO Stripe checkout)
router.post("/", authenticateUser, checkBlockedUser, requireCustomer, async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Invalid order details.",
      });
      return;
    }

    const item = await menuItemsCol().findOne({ id: parsed.data.itemId });
    if (!item || item.status !== "approved") {
      res.status(400).json({
        error: "Unavailable Item",
        message: "Only approved and active menu items can be ordered.",
      });
      return;
    }

    if (item.vendorId === req.authUser!.id) {
      res.status(403).json({
        error: "Forbidden",
        message: "You cannot order your own menu item.",
      });
      return;
    }

    const duplicate = await ordersCol().findOne({
      customerId: req.authUser!.id,
      itemId: item.id,
      deliveryDate: parsed.data.deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });

    if (duplicate) {
      res.status(409).json({
        error: "Duplicate Order",
        message: "You already have an active order for this dish on the selected delivery date.",
      });
      return;
    }

    const now = new Date().toISOString();
    const quantity = parsed.data.quantity;
    const unitPrice = Number(item.price);
    const subtotal = Number((unitPrice * quantity).toFixed(2));
    const order: OrderDoc = {
      id: `ord_${crypto.randomBytes(6).toString("hex")}`,
      itemId: item.id,
      vendorId: item.vendorId,
      customerId: req.authUser!.id,
      quantity,
      unitPrice,
      subtotal,
      items: [
        {
          itemId: item.id,
          itemName: item.itemName,
          image: item.images[0],
          quantity,
          unitPrice,
          lineSubtotal: subtotal,
        },
      ],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      deliveryDate: parsed.data.deliveryDate,
      deliveryAddress: parsed.data.deliveryAddress,
      message: parsed.data.message,
      status: "pending",
      statusHistory: [
        {
          status: "pending",
          timestamp: now,
          actorRole: "customer",
          note: "Order submitted to kitchen for confirmation.",
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    await ordersCol().insertOne(order);
    res.status(201).json({ order });
  } catch (err) {
    next(err);
  }
});

// Customer: List own orders
router.get("/customer", authenticateUser, checkBlockedUser, requireCustomer, async (req, res, next) => {
  try {
    const orders = await ordersCol()
      .find({ customerId: req.authUser!.id })
      .sort({ createdAt: -1 })
      .toArray();
    const hydrated = await hydrateOrders(orders);

    res.json({
      orders: hydrated,
      stats: {
        totalOrders: orders.length,
        pendingOrders: orders.filter((o) => o.status === "pending").length,
        acceptedOrders: orders.filter((o) => o.status === "accepted").length,
        rejectedOrders: orders.filter((o) => o.status === "rejected").length,
        cancelledOrders: orders.filter((o) => o.status === "cancelled").length,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Customer: Cancel own pending order
router.patch("/:id/cancel", authenticateUser, checkBlockedUser, requireCustomer, async (req, res, next) => {
  try {
    const order = await ordersCol().findOne({ id: req.params.id });
    if (!order) {
      res.status(404).json({ error: "Not Found", message: "Order not found." });
      return;
    }
    if (!verifyResourceOwnership(order.customerId, req, res)) return;
    if (order.status !== "pending") {
      res.status(400).json({
        error: "Invalid Transition",
        message: "Only pending orders can be cancelled.",
      });
      return;
    }

    const now = new Date().toISOString();
    const result = await ordersCol().findOneAndUpdate(
      { id: order.id, status: "pending" },
      {
        $set: { status: "cancelled", updatedAt: now },
        $push: {
          statusHistory: {
            status: "cancelled",
            timestamp: now,
            actorRole: "customer",
            note: "Cancelled by customer before kitchen confirmation.",
          },
        },
      },
      { returnDocument: "after" }
    );

    if (!result) {
      res.status(409).json({ error: "Conflict", message: "Order status was already changed." });
      return;
    }

    res.json({ order: result });
  } catch (err) {
    next(err);
  }
});

// Vendor: List incoming orders
router.get("/vendor", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const orders = await ordersCol()
      .find({ vendorId: req.authUser!.id })
      .sort({ createdAt: -1 })
      .toArray();
    const hydrated = await hydrateOrders(orders);

    res.json({
      orders: hydrated,
      stats: {
        totalOrders: orders.length,
        pendingOrders: orders.filter((o) => o.status === "pending").length,
        acceptedOrders: orders.filter((o) => o.status === "accepted").length,
        rejectedOrders: orders.filter((o) => o.status === "rejected").length,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Vendor: Accept or reject own pending order once
router.patch("/:id/status", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const parsed = vendorDecisionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation Error", message: "Status must be accepted or rejected." });
      return;
    }

    const order = await ordersCol().findOne({ id: req.params.id });
    if (!order) {
      res.status(404).json({ error: "Not Found", message: "Order not found." });
      return;
    }
    if (!verifyResourceOwnership(order.vendorId, req, res)) return;
    if (order.status !== "pending") {
      res.status(400).json({
        error: "Invalid Transition",
        message: "Only pending orders can be accepted or rejected.",
      });
      return;
    }

    const now = new Date().toISOString();
    const result = await ordersCol().findOneAndUpdate(
      { id: order.id, status: "pending" },
      {
        $set: { status: parsed.data.status, updatedAt: now },
        $push: {
          statusHistory: {
            status: parsed.data.status,
            timestamp: now,
            actorRole: "vendor",
            note:
              parsed.data.status === "accepted"
                ? "Accepted by partner kitchen."
                : "Declined by partner kitchen.",
          },
        },
      },
      { returnDocument: "after" }
    );

    if (!result) {
      res.status(409).json({ error: "Conflict", message: "Order was already processed." });
      return;
    }

    res.json({ order: result });
  } catch (err) {
    next(err);
  }
});

// Vendor-only: Mark an accepted Cash on Delivery order as collected
router.patch(
  "/:id/payment-collected",
  authenticateUser,
  checkBlockedUser,
  requireVendor,
  async (req, res, next) => {
    try {
      const order = await ordersCol().findOne({ id: req.params.id });
      if (!order) {
        res.status(404).json({ error: "Not Found", message: "Order not found." });
        return;
      }
      if (!verifyResourceOwnership(order.vendorId, req, res)) {
        return;
      }
      if (order.status !== "accepted") {
        res.status(400).json({
          error: "Invalid State",
          message: "Only accepted orders can be marked as Cash on Delivery collected.",
        });
        return;
      }
      const now = new Date().toISOString();
      await ordersCol().updateOne(
        { id: order.id },
        {
          $set: { paymentStatus: "collected", updatedAt: now },
          $push: {
            statusHistory: {
              status: order.status,
              timestamp: now,
              actorRole: "vendor",
              note: "Cash on Delivery payment collected.",
            },
          },
        }
      );
      const updated = await ordersCol().findOne({ id: order.id });
      res.json({ order: updated });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
