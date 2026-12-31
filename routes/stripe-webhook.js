const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { getStripe } = require("../stripe");

const router = express.Router();

function idVariants(id) {
  return ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
}

function periodEnd(subscription) {
  const seconds = subscription.current_period_end || subscription.items?.data?.[0]?.current_period_end;
  return seconds ? new Date(seconds * 1000) : new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
}

function invoiceSubscriptionId(invoice) {
  const raw = invoice.subscription || invoice.parent?.subscription_details?.subscription;
  return typeof raw === "string" ? raw : raw?.id || null;
}

async function downgradeVendor(db, vendorId) {
  await db
    .collection("users")
    .updateOne({ _id: { $in: idVariants(vendorId) } }, { $set: { subscriptionPlan: "free", subscriptionExpiresAt: null } });

  const active = await db
    .collection("menuItems")
    .find({ vendorId, status: { $in: ["pending", "approved"] } })
    .sort({ createdAt: 1 })
    .toArray();

  const extra = active.slice(3).map((item) => item._id);
  if (extra.length > 0) {
    await db.collection("menuItems").updateMany({ _id: { $in: extra } }, { $set: { status: "inactive" } });
  }
}

async function handleCheckoutCompleted(db, session) {
  if (session.mode !== "subscription" || session.payment_status !== "paid") return;

  const vendorId = session.client_reference_id || session.metadata?.vendorId;
  if (!vendorId) return;

  const subscription = await getStripe().subscriptions.retrieve(session.subscription);

  await db
    .collection("users")
    .updateOne(
      { _id: { $in: idVariants(vendorId) } },
      { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: periodEnd(subscription) } }
    );

  await db.collection("transactions").updateOne(
    { stripeSessionId: session.id },
    {
      $setOnInsert: {
        vendorId,
        plan: "premium",
        amount: (session.amount_total || 0) / 100,
        currency: session.currency,
        stripeSessionId: session.id,
        stripeSubscriptionId: session.subscription,
        status: "paid",
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );
}

async function handleInvoicePaid(db, invoice) {
  if (invoice.billing_reason !== "subscription_cycle") return;

  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return;

  const original = await db.collection("transactions").findOne({ stripeSubscriptionId: subscriptionId });
  if (!original) return;

  const subscription = await getStripe().subscriptions.retrieve(subscriptionId);

  await db
    .collection("users")
    .updateOne(
      { _id: { $in: idVariants(original.vendorId) } },
      { $set: { subscriptionPlan: "premium", subscriptionExpiresAt: periodEnd(subscription) } }
    );

  await db.collection("transactions").updateOne(
    { stripeSessionId: invoice.id },
    {
      $setOnInsert: {
        vendorId: original.vendorId,
        plan: "premium",
        amount: (invoice.amount_paid || 0) / 100,
        currency: invoice.currency,
        stripeSessionId: invoice.id,
        stripeSubscriptionId: subscriptionId,
        status: "paid",
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );
}

async function handleSubscriptionDeleted(db, subscription) {
  let vendorId = subscription.metadata?.vendorId;

  if (!vendorId) {
    const original = await db.collection("transactions").findOne({ stripeSubscriptionId: subscription.id });
    vendorId = original?.vendorId;
  }

  if (vendorId) await downgradeVendor(db, vendorId);
}

router.post("/", async (req, res) => {
  let event;

  try {
    event = getStripe().webhooks.constructEvent(
      req.rawBody,
      req.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (error) {
    return res.status(400).send("Webhook signature verification failed");
  }

  try {
    const db = await getDb();

    if (event.type === "checkout.session.completed") {
      await handleCheckoutCompleted(db, event.data.object);
    } else if (event.type === "invoice.paid") {
      await handleInvoicePaid(db, event.data.object);
    } else if (event.type === "customer.subscription.deleted") {
      await handleSubscriptionDeleted(db, event.data.object);
    }

    res.json({ received: true });
  } catch (error) {
    console.error("Webhook handler failed:", error.message);
    res.status(500).json({ message: "Webhook handler failed" });
  }
});

module.exports = router;