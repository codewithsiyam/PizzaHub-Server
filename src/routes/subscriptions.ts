import { Router, type Request, type Response } from "express";
import crypto from "crypto";
import { ObjectId } from "mongodb";
import Stripe from "stripe";
import { env } from "../config/env.js";
import { menuItemsCol, ordersCol, transactionsCol, usersCol } from "../config/db.js";
import { authenticateUser, checkBlockedUser, requireVendor } from "../middleware/auth.js";

const router = Router();

function getStripe(): Stripe | null {
  if (!env.stripeSecretKey) return null;
  return new Stripe(env.stripeSecretKey);
}

// Vendor-only: Subscription status & billing history
router.get("/status", authenticateUser, checkBlockedUser, requireVendor, async (req, res, next) => {
  try {
    const vendorId = req.authUser!.id;
    const [activeMenuItems, transactions] = await Promise.all([
      menuItemsCol().countDocuments({ vendorId, status: "approved" }),
      transactionsCol().find({ vendorId }).sort({ createdAt: -1 }).toArray(),
    ]);

    const plan = req.authUser!.subscriptionPlan;
    res.json({
      subscriptionPlan: plan,
      subscriptionExpiresAt: req.authUser!.subscriptionExpiresAt || null,
      cancelAtPeriodEnd: Boolean(req.authUser!.subscriptionCancelAtPeriodEnd),
      activeMenuItems,
      maxActiveMenuItems: plan === "premium" ? null : 3,
      stripeConfigured: Boolean(env.stripeSecretKey && env.stripePremiumPriceId),
      transactions,
    });
  } catch (err) {
    next(err);
  }
});

// Vendor-only: Create Stripe Checkout Session using server-side Price ID & verified vendorId
router.post(
  "/create-checkout-session",
  authenticateUser,
  checkBlockedUser,
  requireVendor,
  async (req, res, next) => {
    try {
      const stripe = getStripe();
      if (!stripe || !env.stripePremiumPriceId) {
        res.status(503).json({
          error: "Stripe Not Configured",
          message: "STRIPE_SECRET_KEY and STRIPE_PREMIUM_PRICE_ID must be configured on the server.",
        });
        return;
      }

      if (req.authUser!.subscriptionPlan === "premium") {
        res.status(400).json({
          error: "Already Premium",
          message: "Your kitchen already has an active Premium subscription.",
        });
        return;
      }

      // Validate that STRIPE_PREMIUM_PRICE_ID is an active recurring Price before creating Checkout
      const configuredPrice = await stripe.prices.retrieve(env.stripePremiumPriceId);
      if (!configuredPrice.active || configuredPrice.type !== "recurring") {
        res.status(400).json({
          error: "Invalid Subscription Price",
          message: `STRIPE_PREMIUM_PRICE_ID (${configuredPrice.id}) is type "${configuredPrice.type}". Vendor Premium requires an active recurring Stripe Price ID.`,
        });
        return;
      }

      const vendorId = req.authUser!.id;
      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        line_items: [{ price: env.stripePremiumPriceId, quantity: 1 }],
        customer_email: req.authUser!.email,
        metadata: { vendorId, plan: "premium" },
        subscription_data: { metadata: { vendorId, plan: "premium" } },
        success_url: `${env.clientOrigin}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${env.clientOrigin}/payment-cancel`,
      });

      const now = new Date().toISOString();
      await transactionsCol().updateOne(
        { stripeSessionId: session.id },
        {
          $setOnInsert: {
            id: `tx_${crypto.randomBytes(6).toString("hex")}`,
            vendorId,
            plan: "premium",
            amount: (session.amount_total || 0) / 100,
            currency: (session.currency || "usd").toUpperCase(),
            stripeSessionId: session.id,
            stripeSubscriptionId: null,
            processedEventIds: [],
            status: "pending",
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true }
      );

      res.json({ url: session.url });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Raw-body signed Stripe webhook handler.
 * Mounted BEFORE express.json() in app.ts.
 */
export async function handleStripeWebhook(req: Request, res: Response): Promise<void> {
  const stripe = getStripe();
  if (!stripe || !env.stripeWebhookSecret) {
    res.status(503).json({ error: "Stripe webhook is not configured." });
    return;
  }

  const sig = req.headers["stripe-signature"];
  if (!sig || typeof sig !== "string") {
    res.status(400).json({ error: "Missing stripe-signature header." });
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body as Buffer, sig, env.stripeWebhookSecret);
  } catch {
    res.status(400).json({ error: "Invalid Stripe webhook signature." });
    return;
  }

  const now = new Date().toISOString();

  try {
    // Idempotency check across transaction records
    const alreadyProcessed = await transactionsCol().findOne({
      processedEventIds: event.id,
    });
    if (alreadyProcessed) {
      res.json({ received: true, duplicate: true });
      return;
    }

    if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      const isPaid = session.payment_status === "paid";

      // Customer one-time order payment (optional Stripe mode: "payment")
      if (session.metadata?.type === "customer_order" && isPaid) {
        await ordersCol().updateMany(
          { stripeSessionId: session.id },
          {
            $set: { paymentStatus: "paid", updatedAt: now },
            $push: {
              statusHistory: {
                status: "pending",
                timestamp: now,
                actorRole: "system",
                note: "Online Stripe payment confirmed via webhook.",
              },
            },
          }
        );
        res.json({ received: true });
        return;
      }

      const vendorId = session.metadata?.vendorId;

      if (vendorId && isPaid) {
        const subId = typeof session.subscription === "string" ? session.subscription : null;
        await transactionsCol().updateOne(
          { stripeSessionId: session.id },
          {
            $set: {
              amount: (session.amount_total || 0) / 100,
              currency: (session.currency || "usd").toUpperCase(),
              stripeSubscriptionId: subId,
              status: "paid",
              updatedAt: now,
            },
            $addToSet: { processedEventIds: event.id },
          },
          { upsert: true }
        );

        const userFilter = ObjectId.isValid(vendorId)
          ? { $or: [{ id: vendorId }, { _id: new ObjectId(vendorId) }] }
          : { id: vendorId };

        await usersCol().updateOne(
          userFilter,
          {
            $set: {
              subscriptionPlan: "premium",
              stripeSubscriptionId: subId,
              subscriptionCancelAtPeriodEnd: false,
              updatedAt: now,
            },
          }
        );
      }
    } else if (event.type === "invoice.paid") {
      const invoice = event.data.object as Stripe.Invoice & { subscription?: string | null };
      const subId = typeof invoice.subscription === "string" ? invoice.subscription : null;
      if (subId && invoice.status === "paid") {
        await transactionsCol().updateOne(
          { stripeSubscriptionId: subId },
          {
            $set: { status: "paid", updatedAt: now },
            $addToSet: { processedEventIds: event.id },
          }
        );
        await usersCol().updateOne(
          { stripeSubscriptionId: subId },
          { $set: { subscriptionPlan: "premium", updatedAt: now } }
        );
      }
    } else if (event.type === "invoice.payment_failed") {
      const invoice = event.data.object as Stripe.Invoice & { subscription?: string | null };
      const subId = typeof invoice.subscription === "string" ? invoice.subscription : null;
      if (subId) {
        await transactionsCol().updateOne(
          { stripeSubscriptionId: subId },
          {
            $set: { status: "failed", updatedAt: now },
            $addToSet: { processedEventIds: event.id },
          }
        );
      }
    } else if (event.type === "customer.subscription.updated") {
      const sub = event.data.object as Stripe.Subscription & { current_period_end?: number };
      const expiresAt = sub.current_period_end
        ? new Date(sub.current_period_end * 1000).toISOString()
        : null;
      // Never grant premium on trialing alone; only active maintains premium
      const keepPremium = sub.status === "active";
      await usersCol().updateOne(
        { stripeSubscriptionId: sub.id },
        {
          $set: {
            subscriptionPlan: keepPremium ? "premium" : "free",
            subscriptionExpiresAt: expiresAt,
            subscriptionCancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
            updatedAt: now,
          },
        }
      );
      await transactionsCol().updateOne(
        { stripeSubscriptionId: sub.id },
        { $addToSet: { processedEventIds: event.id }, $set: { updatedAt: now } }
      );
    } else if (event.type === "customer.subscription.deleted") {
      const sub = event.data.object as Stripe.Subscription;
      await usersCol().updateOne(
        { stripeSubscriptionId: sub.id },
        {
          $set: {
            subscriptionPlan: "free",
            subscriptionExpiresAt: null,
            subscriptionCancelAtPeriodEnd: false,
            updatedAt: now,
          },
        }
      );
      await transactionsCol().updateOne(
        { stripeSubscriptionId: sub.id },
        {
          $set: { status: "cancelled", updatedAt: now },
          $addToSet: { processedEventIds: event.id },
        }
      );
    }

    res.json({ received: true });
  } catch (err) {
    console.error("[Stripe Webhook Error]", err);
    res.status(500).json({ error: "Webhook processing failed." });
  }
}

export default router;
