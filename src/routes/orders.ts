import { Router } from "express";
import crypto from "crypto";
import { ObjectId } from "mongodb";
import Stripe from "stripe";
import { z } from "zod";
import { env } from "../config/env.js";
import {
  menuItemsCol,
  ordersCol,
  usersCol,
  normalizeUserId,
  PREP_STAGES,
  type MenuItemDoc,
  type OrderDoc,
  type OrderItemSnapshot,
  type OrderMessage,
  type OrderSelectedOption,
  type PrepStage,
  type UserDoc,
  type VendorOffer,
} from "../config/db.js";
import {
  authenticateUser,
  checkBlockedUser,
  requireCustomer,
  requireVendor,
  verifyBetterAuthJwt,
  verifyResourceOwnership,
} from "../middleware/auth.js";

const router = Router();

/** 100 Slice Points = $1.00 discount. Customers earn 1 point per $1 of accepted order value. */
const POINTS_PER_DOLLAR = 100;
const POINT_VALUE = 0.01;
const MAX_REDEEM_FRACTION = 0.5;

const giftSchema = z
  .object({
    recipientName: z.string().trim().max(80).optional().default(""),
    recipientPhone: z.string().trim().max(30).optional().default(""),
    note: z.string().trim().max(240).optional().default(""),
    hidePrices: z.boolean().optional().default(false),
  })
  .optional();

const createOrderSchema = z.object({
  itemId: z.string().min(1),
  quantity: z.coerce.number().int().min(1).max(20).default(1),
  optionChoiceIds: z.array(z.string().min(1).max(80)).max(20).optional().default([]),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be YYYY-MM-DD."),
  deliverySlot: z.string().trim().max(40).optional().default(""),
  deliveryAddress: z.string().trim().min(5).max(300),
  message: z.string().trim().max(500).optional().default(""),
  paymentMethod: z.enum(["cod", "stripe"]).optional().default("cod"),
  offerCode: z.string().trim().max(24).optional().default(""),
  redeemPoints: z.coerce.number().int().min(0).max(1000000).optional().default(0),
  gift: giftSchema,
});

const cartOrderSchema = z.object({
  items: z
    .array(
      z.object({
        itemId: z.string().min(1),
        quantity: z.coerce.number().int().min(1).max(20),
        optionChoiceIds: z.array(z.string().min(1).max(80)).max(20).optional().default([]),
      })
    )
    .min(1, "Cart must contain at least one item.")
    .max(25),
  deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Delivery date must be YYYY-MM-DD."),
  deliverySlot: z.string().trim().max(40).optional().default(""),
  deliveryAddress: z.string().trim().min(5).max(300),
  message: z.string().trim().max(500).optional().default(""),
  paymentMethod: z.enum(["cod", "stripe"]).optional().default("cod"),
  offerCode: z.string().trim().max(24).optional().default(""),
  offerCodes: z.array(z.string().trim().min(1).max(24)).max(5).optional().default([]),
  redeemPoints: z.coerce.number().int().min(0).max(1000000).optional().default(0),
  gift: giftSchema,
});

const vendorDecisionSchema = z.object({
  status: z.enum(["accepted", "rejected"]),
  note: z.string().trim().max(300).optional(),
});

const prepStageSchema = z.object({
  stage: z.enum(PREP_STAGES as [PrepStage, ...PrepStage[]]),
});

const messageSchema = z.object({
  text: z.string().trim().min(1, "Message cannot be empty.").max(500),
});

function orderRevenue(order: OrderDoc): number {
  if (typeof order.subtotal === "number") return order.subtotal;
  return Number(((order.unitPrice || 0) * (order.quantity || 1)).toFixed(2));
}

function userFilter(userId: string): Record<string, unknown> {
  const or: Record<string, unknown>[] = [{ id: userId }];
  if (ObjectId.isValid(userId)) or.push({ _id: new ObjectId(userId) });
  return { $or: or };
}

async function findUserDoc(userId: string, email?: string): Promise<UserDoc | null> {
  const or: Record<string, unknown>[] = [{ id: userId }];
  if (ObjectId.isValid(userId)) or.push({ _id: new ObjectId(userId) });
  if (email) or.push({ email: email.toLowerCase() });
  return usersCol().findOne({ $or: or });
}

function isOfferActive(offer: VendorOffer): boolean {
  if (!offer.active) return false;
  if (offer.expiresAt) {
    const t = new Date(offer.expiresAt).getTime();
    if (Number.isFinite(t) && t < Date.now()) return false;
  }
  return true;
}

function computeOfferDiscount(
  vendor: UserDoc | null,
  itemsSubtotal: number,
  codes: string[]
): { discount: number; code: string; title: string } {
  const offers = vendor?.offers || [];
  const normalized = codes.map((c) => c.trim().toUpperCase()).filter(Boolean);
  if (!normalized.length || !offers.length) return { discount: 0, code: "", title: "" };
  const offer = offers.find(
    (o) =>
      isOfferActive(o) &&
      normalized.includes(String(o.code || "").toUpperCase()) &&
      itemsSubtotal >= Number(o.minSubtotal || 0)
  );
  if (!offer) return { discount: 0, code: "", title: "" };
  const raw = offer.kind === "percent" ? itemsSubtotal * (Number(offer.value) / 100) : Number(offer.value);
  const discount = Number(Math.min(itemsSubtotal, Math.max(0, raw)).toFixed(2));
  return { discount, code: offer.code.toUpperCase(), title: offer.title || "Vendor offer" };
}

function allocatePoints(
  itemsSubtotal: number,
  afterOffer: number,
  budgetValue: number
): { points: number; discount: number } {
  const allowed = Math.min(budgetValue, itemsSubtotal * MAX_REDEEM_FRACTION, afterOffer);
  if (!Number.isFinite(allowed) || allowed <= 0) return { points: 0, discount: 0 };
  const points = Math.floor(allowed / POINT_VALUE);
  return { points, discount: Number((points * POINT_VALUE).toFixed(2)) };
}

function resolveLine(
  item: MenuItemDoc,
  quantity: number,
  optionChoiceIds: string[]
): { error: string } | { unitPrice: number; lineSubtotal: number; selectedOptions: OrderSelectedOption[] } {
  const groups = item.options || [];
  const allChoiceIds = new Set(groups.flatMap((g) => g.choices.map((c) => c.id)));
  if (optionChoiceIds.some((id) => !allChoiceIds.has(id))) {
    return { error: "One or more selected options are no longer available for this dish." };
  }
  const selected: OrderSelectedOption[] = [];
  let delta = 0;
  for (const group of groups) {
    const picked = group.choices.filter((c) => optionChoiceIds.includes(c.id));
    const max = group.maxSelections
      ? Math.max(1, Math.min(group.maxSelections, group.choices.length))
      : group.required
      ? 1
      : group.choices.length;
    if (group.required && picked.length === 0) {
      return { error: `Please choose an option for "${group.name}".` };
    }
    if (picked.length > max) {
      return { error: `Too many selections for "${group.name}".` };
    }
    for (const choice of picked) {
      const priceDelta = Number(choice.priceDelta) || 0;
      delta += priceDelta;
      selected.push({ groupName: group.name, choiceLabel: choice.label, priceDelta });
    }
  }
  const unitPrice = Number(Math.max(0.01, Number(item.price) + delta).toFixed(2));
  const lineSubtotal = Number((unitPrice * quantity).toFixed(2));
  return { unitPrice, lineSubtotal, selectedOptions: selected };
}

async function awardLoyalty(order: OrderDoc): Promise<void> {
  if (order.loyaltyAwarded) return;
  const total = orderRevenue(order);
  const points = Math.max(0, Math.floor(total));
  const customer = await findUserDoc(order.customerId);
  if (points > 0 && customer) {
    await usersCol().updateOne(userFilter(order.customerId), { $inc: { loyaltyPoints: points } });
  }
  await ordersCol().updateOne(
    { id: order.id },
    { $set: { pointsEarned: points, loyaltyAwarded: true, updatedAt: new Date().toISOString() } }
  );
}

async function refundRedeemedPoints(order: OrderDoc): Promise<void> {
  const pts = Number(order.pointsRedeemed || 0);
  if (pts <= 0 || order.pointsRefunded) return;
  await usersCol().updateOne(userFilter(order.customerId), { $inc: { loyaltyPoints: pts } });
  await ordersCol().updateOne({ id: order.id }, { $set: { pointsRefunded: true } });
}

async function deductPoints(customerId: string, points: number): Promise<boolean> {
  if (points <= 0) return true;
  const customer = await findUserDoc(customerId);
  if (!customer) return false;
  if (Number(customer.loyaltyPoints || 0) < points) return false;
  const result = await usersCol().updateOne(
    { _id: customer._id, loyaltyPoints: { $gte: points } } as Record<string, unknown>,
    { $inc: { loyaltyPoints: -points } }
  );
  return result.modifiedCount > 0;
}

function buildVendorAnalytics(orders: OrderDoc[], rangeDays = 7) {
  const daysCount = Math.min(90, Math.max(1, Math.floor(rangeDays) || 7));
  const accepted = orders.filter((o) => o.status === "accepted");
  const rejected = orders.filter((o) => o.status === "rejected");
  const cancelled = orders.filter((o) => o.status === "cancelled");
  const decided = accepted.length + rejected.length;
  const acceptedRevenue = Number(accepted.reduce((s, o) => s + orderRevenue(o), 0).toFixed(2));
  const codCollected = Number(
    accepted
      .filter((o) => o.paymentStatus === "collected")
      .reduce((s, o) => s + orderRevenue(o), 0)
      .toFixed(2)
  );
  const codPending = Number(
    accepted
      .filter((o) => o.paymentStatus !== "collected")
      .reduce((s, o) => s + orderRevenue(o), 0)
      .toFixed(2)
  );

  const days: { date: string; label: string; orders: number; revenue: number }[] = [];
  for (let i = daysCount - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const iso = d.toISOString().slice(0, 10);
    const dayOrders = orders.filter((o) => String(o.createdAt).slice(0, 10) === iso);
    const dayAccepted = dayOrders.filter((o) => o.status === "accepted");
    days.push({
      date: iso,
      label:
        daysCount <= 7
          ? d.toLocaleDateString("en-US", { weekday: "short" })
          : d.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
      orders: dayOrders.length,
      revenue: Number(dayAccepted.reduce((s, o) => s + orderRevenue(o), 0).toFixed(2)),
    });
  }

  const itemCounts = new Map<string, { name: string; quantity: number; revenue: number }>();
  for (const o of orders) {
    const lines =
      o.items && o.items.length
        ? o.items
        : [
            {
              itemId: o.itemId,
              itemName: "Menu Item",
              quantity: o.quantity || 1,
              lineSubtotal: orderRevenue(o),
            },
          ];
    for (const line of lines) {
      const cur = itemCounts.get(line.itemId) || { name: line.itemName, quantity: 0, revenue: 0 };
      cur.quantity += line.quantity;
      cur.revenue += line.lineSubtotal;
      cur.name = line.itemName;
      itemCounts.set(line.itemId, cur);
    }
  }
  const topItems = Array.from(itemCounts.entries())
    .map(([itemId, v]) => ({
      itemId,
      name: v.name,
      quantity: v.quantity,
      revenue: Number(v.revenue.toFixed(2)),
    }))
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 5);

  // Peak ordering hours (0-23) based on order creation time
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    label: `${((hour + 11) % 12) + 1}${hour < 12 ? "a" : "p"}`,
    orders: orders.filter((o) => new Date(o.createdAt).getHours() === hour).length,
  }));
  const peakHours = [...hourly].sort((a, b) => b.orders - a.orders || a.hour - b.hour).slice(0, 6);

  const customerCounts = new Map<string, number>();
  for (const o of orders) {
    customerCounts.set(o.customerId, (customerCounts.get(o.customerId) || 0) + 1);
  }
  const uniqueCustomers = customerCounts.size;
  const repeatCustomers = Array.from(customerCounts.values()).filter((n) => n > 1).length;

  return {
    acceptedRevenue,
    codCollected,
    codPending,
    acceptanceRate: decided ? Math.round((accepted.length / decided) * 100) : 0,
    cancellationRate: orders.length ? Math.round((cancelled.length / orders.length) * 100) : 0,
    repeatCustomerRate: uniqueCustomers ? Math.round((repeatCustomers / uniqueCustomers) * 100) : 0,
    uniqueCustomers,
    repeatCustomers,
    avgOrderValue: accepted.length ? Number((acceptedRevenue / accepted.length).toFixed(2)) : 0,
    range: daysCount,
    daily: days,
    topItems,
    hourly,
    peakHours,
  };
}

async function hydrateOrders(orders: OrderDoc[]) {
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
          } as Record<string, unknown>)
          .toArray()
      : [],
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

function normalizeGift(gift: z.infer<typeof giftSchema>) {
  if (!gift) return undefined;
  const clean = {
    recipientName: gift.recipientName || "",
    recipientPhone: gift.recipientPhone || "",
    note: gift.note || "",
    hidePrices: Boolean(gift.hidePrices),
  };
  if (!clean.recipientName && !clean.recipientPhone && !clean.note && !clean.hidePrices) return undefined;
  return clean;
}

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

    if (parsed.data.redeemPoints % POINTS_PER_DOLLAR !== 0) {
      res.status(400).json({
        error: "Validation Error",
        message: "Slice Points can only be redeemed in multiples of 100.",
      });
      return;
    }

    const itemIds = Array.from(new Set(parsed.data.items.map((i) => i.itemId)));
    const dbItems = await menuItemsCol().find({ id: { $in: itemIds } }).toArray();
    const itemMap = new Map(dbItems.map((i) => [i.id, i]));

    // Validate availability, ownership, options, sold-out dates, and group by vendorId
    const byVendor = new Map<
      string,
      Array<{
        itemId: string;
        itemName: string;
        image?: string;
        quantity: number;
        unitPrice: number;
        lineSubtotal: number;
        selectedOptions?: OrderSelectedOption[];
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
      if (Array.isArray(dbItem.soldOutDates) && dbItem.soldOutDates.includes(parsed.data.deliveryDate)) {
        res.status(400).json({
          error: "Sold Out",
          message: `"${dbItem.itemName}" is sold out for the selected delivery date.`,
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
      const resolved = resolveLine(dbItem, entry.quantity, entry.optionChoiceIds || []);
      if ("error" in resolved) {
        res.status(400).json({ error: "Invalid Options", message: resolved.error });
        return;
      }
      const list = byVendor.get(dbItem.vendorId) || [];
      list.push({
        itemId: dbItem.id,
        itemName: dbItem.itemName,
        image: dbItem.images[0],
        quantity: entry.quantity,
        unitPrice: resolved.unitPrice,
        lineSubtotal: resolved.lineSubtotal,
        selectedOptions: resolved.selectedOptions.length ? resolved.selectedOptions : undefined,
      });
      byVendor.set(dbItem.vendorId, list);
    }

    const customer = await findUserDoc(req.authUser!.id);
    const availablePoints = Number(customer?.loyaltyPoints || 0);
    if (parsed.data.redeemPoints > availablePoints) {
      res.status(400).json({
        error: "Insufficient Points",
        message: `You only have ${availablePoints} Slice Points available.`,
      });
      return;
    }

    const requestedCodes = [...(parsed.data.offerCodes || []), parsed.data.offerCode || ""].filter(Boolean);
    const vendorIds = Array.from(byVendor.keys());
    const vendorDocs = vendorIds.length
      ? await usersCol()
          .find({
            $or: [
              { id: { $in: vendorIds } },
              ...(vendorIds.filter((id) => ObjectId.isValid(id)).length
                ? [{ _id: { $in: vendorIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id)) } }]
                : []),
            ],
          } as Record<string, unknown>)
          .toArray()
      : [];
    const vendorMap = new Map(vendorDocs.map((v) => [normalizeUserId(v), v]));

    let remainingPointsValue = (parsed.data.redeemPoints || 0) * POINT_VALUE;
    let totalPointsUsed = 0;
    const now = new Date().toISOString();
    const createdOrders: OrderDoc[] = [];

    for (const [vendorId, vendorItems] of byVendor.entries()) {
      const vendorDoc = vendorMap.get(vendorId) || null;
      const totalQty = vendorItems.reduce((s, i) => s + i.quantity, 0);
      const itemsSubtotal = Number(vendorItems.reduce((s, i) => s + i.lineSubtotal, 0).toFixed(2));
      const offer = computeOfferDiscount(vendorDoc, itemsSubtotal, requestedCodes);
      const afterOffer = Number(Math.max(0, itemsSubtotal - offer.discount).toFixed(2));
      const pts = allocatePoints(itemsSubtotal, afterOffer, remainingPointsValue);
      remainingPointsValue = Number(Math.max(0, remainingPointsValue - pts.discount).toFixed(2));
      totalPointsUsed += pts.points;
      const total = Number(Math.max(0, afterOffer - pts.discount).toFixed(2));
      const primary = vendorItems[0];
      const autoAccept = Boolean(vendorDoc?.autoAcceptOrders);
      const statusHistory: OrderDoc["statusHistory"] = [
        {
          status: "pending",
          timestamp: now,
          actorRole: "customer",
          note: "Cash on Delivery cart order submitted to kitchen.",
        },
      ];
      if (autoAccept) {
        statusHistory.push({
          status: "accepted",
          timestamp: now,
          actorRole: "system",
          note: "Auto-accepted by kitchen (auto-accept enabled).",
        });
      }
      const order: OrderDoc = {
        id: `ord_${crypto.randomBytes(6).toString("hex")}`,
        itemId: primary.itemId,
        vendorId,
        customerId: req.authUser!.id,
        items: vendorItems,
        quantity: totalQty,
        unitPrice: primary.unitPrice,
        itemsSubtotal,
        offerDiscount: offer.discount,
        ...(offer.code ? { offerCode: offer.code, offerTitle: offer.title } : {}),
        pointsRedeemed: pts.points,
        pointsDiscount: pts.discount,
        discount: Number((offer.discount + pts.discount).toFixed(2)),
        subtotal: total,
        total,
        paymentMethod: parsed.data.paymentMethod,
        paymentStatus: "unpaid",
        stripeSessionId: null,
        deliveryDate: parsed.data.deliveryDate,
        deliverySlot: parsed.data.deliverySlot || "",
        deliveryAddress: parsed.data.deliveryAddress,
        message: parsed.data.message,
        gift: normalizeGift(parsed.data.gift),
        status: autoAccept ? "accepted" : "pending",
        ...(autoAccept
          ? {
              prepStage: "queued" as PrepStage,
              prepStageHistory: [{ stage: "queued" as PrepStage, timestamp: now, actorRole: "system" as const }],
            }
          : {}),
        messages: [],
        statusHistory,
        createdAt: now,
        updatedAt: now,
      };
      createdOrders.push(order);
    }

    const actualRedeemed = totalPointsUsed;
    if (actualRedeemed > 0) {
      const deducted = await deductPoints(req.authUser!.id, actualRedeemed);
      if (!deducted) {
        res.status(400).json({
          error: "Insufficient Points",
          message: "Your Slice Points balance changed. Please review your redemption and try again.",
        });
        return;
      }
    }
    for (const order of createdOrders) {
      await ordersCol().insertOne(order);
      if (order.status === "accepted") await awardLoyalty(order);
    }

    let checkoutUrl: string | undefined;
    if (parsed.data.paymentMethod === "stripe" && env.stripeSecretKey) {
      const stripe = new Stripe(env.stripeSecretKey);
      const grandTotal = Number(createdOrders.reduce((s, o) => s + (o.total ?? o.subtotal ?? 0), 0).toFixed(2));
      if (grandTotal > 0) {
        const session = await stripe.checkout.sessions.create({
          mode: "payment",
          customer_email: req.authUser!.email,
          line_items: [
            {
              price_data: {
                currency: "usd",
                product_data: { name: `PizzaHub Order (${createdOrders.length} kitchen${createdOrders.length > 1 ? "s" : ""})` },
                unit_amount: Math.round(grandTotal * 100),
              },
              quantity: 1,
            },
          ],
          metadata: {
            type: "customer_order",
            customerId: req.authUser!.id,
            orderIds: createdOrders.map((o) => o.id).join(","),
          },
          success_url: `${env.clientOrigin}/dashboard/customer?payment=success&session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${env.clientOrigin}/dashboard/customer?payment=cancelled`,
        });
        checkoutUrl = session.url || undefined;
        if (session.id) {
          await ordersCol().updateMany(
            { id: { $in: createdOrders.map((o) => o.id) } },
            { $set: { stripeSessionId: session.id } }
          );
        }
      }
    }

    res.status(201).json({ orders: createdOrders, ...(checkoutUrl ? { checkoutUrl } : {}) });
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

    if (parsed.data.redeemPoints % POINTS_PER_DOLLAR !== 0) {
      res.status(400).json({
        error: "Validation Error",
        message: "Slice Points can only be redeemed in multiples of 100.",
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

    if (Array.isArray(item.soldOutDates) && item.soldOutDates.includes(parsed.data.deliveryDate)) {
      res.status(400).json({
        error: "Sold Out",
        message: `"${item.itemName}" is sold out for the selected delivery date.`,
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

    const resolved = resolveLine(item, parsed.data.quantity, parsed.data.optionChoiceIds || []);
    if ("error" in resolved) {
      res.status(400).json({ error: "Invalid Options", message: resolved.error });
      return;
    }
    // Legacy single-option endpoint never changes base price unless options are selected.
    const unitPrice = resolved.unitPrice;
    const lineSubtotal = resolved.lineSubtotal;
    const itemsSubtotal = lineSubtotal;

    const customer = await findUserDoc(req.authUser!.id);
    const availablePoints = Number(customer?.loyaltyPoints || 0);
    if (parsed.data.redeemPoints > availablePoints) {
      res.status(400).json({
        error: "Insufficient Points",
        message: `You only have ${availablePoints} Slice Points available.`,
      });
      return;
    }

    const vendorDoc = await findUserDoc(item.vendorId);
    const offer = computeOfferDiscount(
      vendorDoc,
      itemsSubtotal,
      parsed.data.offerCode ? [parsed.data.offerCode] : []
    );
    const afterOffer = Number(Math.max(0, itemsSubtotal - offer.discount).toFixed(2));
    const pts = allocatePoints(itemsSubtotal, afterOffer, parsed.data.redeemPoints * POINT_VALUE);
    const total = Number(Math.max(0, afterOffer - pts.discount).toFixed(2));

    const now = new Date().toISOString();
    const autoAccept = Boolean(vendorDoc?.autoAcceptOrders);
    const statusHistory: OrderDoc["statusHistory"] = [
      {
        status: "pending",
        timestamp: now,
        actorRole: "customer",
        note: "Order submitted to kitchen for confirmation.",
      },
    ];
    if (autoAccept) {
      statusHistory.push({
        status: "accepted",
        timestamp: now,
        actorRole: "system",
        note: "Auto-accepted by kitchen (auto-accept enabled).",
      });
    }
    const order: OrderDoc = {
      id: `ord_${crypto.randomBytes(6).toString("hex")}`,
      itemId: item.id,
      vendorId: item.vendorId,
      customerId: req.authUser!.id,
      quantity: parsed.data.quantity,
      unitPrice,
      itemsSubtotal,
      offerDiscount: offer.discount,
      ...(offer.code ? { offerCode: offer.code, offerTitle: offer.title } : {}),
      pointsRedeemed: pts.points,
      pointsDiscount: pts.discount,
      discount: Number((offer.discount + pts.discount).toFixed(2)),
      subtotal: total,
      total,
      items: [
        {
          itemId: item.id,
          itemName: item.itemName,
          image: item.images[0],
          quantity: parsed.data.quantity,
          unitPrice,
          lineSubtotal,
          selectedOptions: resolved.selectedOptions.length ? resolved.selectedOptions : undefined,
        },
      ],
      paymentMethod: "cod",
      paymentStatus: "unpaid",
      deliveryDate: parsed.data.deliveryDate,
      deliverySlot: parsed.data.deliverySlot || "",
      deliveryAddress: parsed.data.deliveryAddress,
      message: parsed.data.message,
      gift: normalizeGift(parsed.data.gift),
      status: autoAccept ? "accepted" : "pending",
      ...(autoAccept
        ? {
            prepStage: "queued" as PrepStage,
            prepStageHistory: [{ stage: "queued" as PrepStage, timestamp: now, actorRole: "system" as const }],
          }
        : {}),
      messages: [],
      statusHistory,
      createdAt: now,
      updatedAt: now,
    };

    if (pts.points > 0) {
      const deducted = await deductPoints(req.authUser!.id, pts.points);
      if (!deducted) {
        res.status(400).json({
          error: "Insufficient Points",
          message: "Your Slice Points balance changed. Please review your redemption and try again.",
        });
        return;
      }
    }

    await ordersCol().insertOne(order);
    if (autoAccept) await awardLoyalty(order);
    res.status(201).json({ order: await ordersCol().findOne({ id: order.id }) });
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
    const customerDoc = await findUserDoc(req.authUser!.id);
    const loyaltyPoints = Number(customerDoc?.loyaltyPoints || 0);

    res.json({
      orders: hydrated,
      loyaltyPoints,
      stats: {
        totalOrders: orders.length,
        pendingOrders: orders.filter((o) => o.status === "pending").length,
        acceptedOrders: orders.filter((o) => o.status === "accepted").length,
        rejectedOrders: orders.filter((o) => o.status === "rejected").length,
        cancelledOrders: orders.filter((o) => o.status === "cancelled").length,
        loyaltyPoints,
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

    await refundRedeemedPoints(order);
    res.json({ order: result });
  } catch (err) {
    next(err);
  }
});

// Vendor: List incoming orders
router.get("/vendor", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const rangeRaw = Number(req.query.range || 7);
    const range = [7, 30, 90].includes(rangeRaw) ? rangeRaw : 7;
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
        cancelledOrders: orders.filter((o) => o.status === "cancelled").length,
      },
      analytics: buildVendorAnalytics(orders, range),
    });
  } catch (err) {
    next(err);
  }
});

// Private: Server-Sent Events stream for live order/message notifications (role-scoped)
router.get("/stream", async (req, res) => {
  try {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    if (!token) {
      res.status(401).json({ error: "Unauthorized", message: "Missing stream token." });
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = (await verifyBetterAuthJwt(token)) as Record<string, unknown>;
    } catch {
      res.status(401).json({ error: "Unauthorized", message: "Invalid or expired stream token." });
      return;
    }
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    const email = typeof payload.email === "string" ? payload.email : undefined;
    if (!sub) {
      res.status(401).json({ error: "Unauthorized", message: "Stream token missing subject." });
      return;
    }
    const dbUser = await findUserDoc(sub, email);
    if (!dbUser) {
      res.status(401).json({ error: "Unauthorized", message: "Authenticated user not found." });
      return;
    }
    if (dbUser.isBlocked) {
      res.status(403).json({ error: "Forbidden", message: "Blocked accounts cannot open live streams." });
      return;
    }

    const role = dbUser.role || "customer";
    const uid = normalizeUserId(dbUser);
    const scope: Record<string, unknown> =
      role === "admin" ? {} : role === "vendor" ? { vendorId: uid } : { customerId: uid };

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    let lastSignature = "";
    let interval: NodeJS.Timeout | null = null;
    let timeout: NodeJS.Timeout | null = null;
    const cleanup = () => {
      closed = true;
      if (interval) clearInterval(interval);
      if (timeout) clearTimeout(timeout);
    };

    const push = async () => {
      if (closed) return;
      try {
        const orders = await ordersCol()
          .find(scope, {
            projection: {
              status: 1,
              updatedAt: 1,
              prepStage: 1,
              messages: 1,
              customerId: 1,
              vendorId: 1,
              itemId: 1,
            },
          })
          .toArray();
        let lastMessageAt = "";
        let lastMessageCount = 0;
        for (const o of orders) {
          const msgs = o.messages || [];
          lastMessageCount += msgs.length;
          const last = msgs[msgs.length - 1];
          if (last && last.createdAt > lastMessageAt) lastMessageAt = last.createdAt;
        }
        const latest = orders.reduce(
          (acc, o) => (String(o.updatedAt) > acc ? String(o.updatedAt) : acc),
          ""
        );
        const snapshot = {
          role,
          total: orders.length,
          pending: orders.filter((o) => o.status === "pending").length,
          accepted: orders.filter((o) => o.status === "accepted").length,
          rejected: orders.filter((o) => o.status === "rejected").length,
          cancelled: orders.filter((o) => o.status === "cancelled").length,
          lastMessageAt,
          lastMessageCount,
          latestUpdatedAt: latest,
          orders: orders.slice(-40).map((o) => ({
            id: o.id,
            status: o.status,
            updatedAt: o.updatedAt,
            prepStage: o.prepStage || null,
          })),
        };
        const signature = JSON.stringify(snapshot);
        if (signature !== lastSignature) {
          lastSignature = signature;
          res.write(`data: ${signature}\n\n`);
        } else {
          res.write(": ping\n\n");
        }
      } catch {
        // Ignore transient stream errors; next tick will retry
      }
    };

    res.write("retry: 5000\n\n");
    await push();
    interval = setInterval(push, 5000);
    timeout = setTimeout(() => {
      cleanup();
      res.end();
    }, 10 * 60 * 1000);
    req.on("close", cleanup);
    req.on("error", cleanup);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: "Stream Error", message: err instanceof Error ? err.message : "Stream failed." });
    } else {
      res.end();
    }
  }
});

// Private: Single order details for its customer, vendor, or admin
router.get("/:id", authenticateUser, checkBlockedUser, async (req, res, next) => {
  try {
    const order = await ordersCol().findOne({ id: req.params.id });
    if (!order) {
      res.status(404).json({ error: "Not Found", message: "Order not found." });
      return;
    }
    const viewer = req.authUser!;
    const canView =
      viewer.role === "admin" || viewer.id === order.customerId || viewer.id === order.vendorId;
    if (!canView) {
      res.status(403).json({
        error: "Forbidden",
        message: "You do not have permission to view this order.",
      });
      return;
    }
    const [hydrated] = await hydrateOrders([order]);
    res.json({ order: hydrated });
  } catch (err) {
    next(err);
  }
});

// Customer/Vendor: Send an order chat message (admin is read-only)
router.post("/:id/messages", authenticateUser, checkBlockedUser, async (req, res, next) => {
  try {
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Validation Error",
        message: parsed.error.issues[0]?.message || "Message text is required.",
      });
      return;
    }
    const order = await ordersCol().findOne({ id: req.params.id });
    if (!order) {
      res.status(404).json({ error: "Not Found", message: "Order not found." });
      return;
    }
    const viewer = req.authUser!;
    if (viewer.role === "admin") {
      res.status(403).json({
        error: "Forbidden",
        message: "Admins have read-only access to order chats.",
      });
      return;
    }
    if (viewer.id !== order.customerId && viewer.id !== order.vendorId) {
      res.status(403).json({
        error: "Forbidden",
        message: "Only the customer and kitchen of this order can send messages.",
      });
      return;
    }
    const now = new Date().toISOString();
    const message: OrderMessage = {
      id: `msg_${crypto.randomBytes(6).toString("hex")}`,
      senderRole: viewer.role,
      senderName:
        viewer.role === "vendor" ? viewer.businessName || viewer.name || "Kitchen" : viewer.name || "Customer",
      text: parsed.data.text,
      createdAt: now,
    };
    await ordersCol().updateOne(
      { id: order.id },
      {
        $push: { messages: { $each: [message], $slice: -200 } },
        $set: { updatedAt: now },
      } as Record<string, unknown>
    );
    res.status(201).json({ message });
  } catch (err) {
    next(err);
  }
});

// Vendor: Update live kitchen preparation stage for an accepted order
router.patch("/:id/prep-stage", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const parsed = prepStageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation Error", message: "Invalid preparation stage." });
      return;
    }
    const order = await ordersCol().findOne({ id: req.params.id });
    if (!order) {
      res.status(404).json({ error: "Not Found", message: "Order not found." });
      return;
    }
    if (!verifyResourceOwnership(order.vendorId, req, res)) return;
    if (order.status !== "accepted") {
      res.status(400).json({
        error: "Invalid State",
        message: "Preparation stages are only available for accepted orders.",
      });
      return;
    }
    const now = new Date().toISOString();
    const result = await ordersCol().findOneAndUpdate(
      { id: order.id, status: "accepted" },
      {
        $set: { prepStage: parsed.data.stage, updatedAt: now },
        $push: {
          prepStageHistory: { stage: parsed.data.stage, timestamp: now, actorRole: "vendor" },
          statusHistory: {
            status: "accepted",
            timestamp: now,
            actorRole: "vendor",
            note:
              parsed.data.stage === "baking"
                ? "Kitchen started baking your pizza."
                : parsed.data.stage === "packed"
                ? "Order packed and ready for dispatch."
                : parsed.data.stage === "out_for_delivery"
                ? "Order is out for delivery."
                : "Order queued in the kitchen.",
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
    const decisionNote =
      parsed.data.note ||
      (parsed.data.status === "accepted"
        ? "Accepted by partner kitchen."
        : "Declined by partner kitchen.");
    const setFields: Record<string, unknown> = { status: parsed.data.status, updatedAt: now };
    const pushFields: Record<string, unknown> = {
      statusHistory: {
        status: parsed.data.status,
        timestamp: now,
        actorRole: "vendor",
        note: decisionNote,
      },
    };
    if (parsed.data.status === "accepted") {
      setFields.prepStage = "queued";
      pushFields.prepStageHistory = { stage: "queued", timestamp: now, actorRole: "vendor" };
    }
    const result = await ordersCol().findOneAndUpdate(
      { id: order.id, status: "pending" },
      { $set: setFields, $push: pushFields } as Record<string, unknown>,
      { returnDocument: "after" }
    );

    if (!result) {
      res.status(409).json({ error: "Conflict", message: "Order was already processed." });
      return;
    }

    if (parsed.data.status === "accepted") {
      await awardLoyalty(result);
    } else {
      await refundRedeemedPoints(order);
    }
    const fresh = await ordersCol().findOne({ id: order.id });
    res.json({ order: fresh || result });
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
