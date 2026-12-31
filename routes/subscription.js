const express = require("express");
const { getDb } = require("../db");
const { getStripe } = require("../stripe");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();

router.use(verifyToken, requireRole("vendor"));

function premiumActive(user) {
  if (user.subscriptionPlan !== "premium") return false;
  if (!user.subscriptionExpiresAt) return true;
  return new Date(user.subscriptionExpiresAt) > new Date();
}

async function findSubscriptionId(db, vendorId) {
  const transaction = await db
    .collection("transactions")
    .findOne({ vendorId, status: "paid", stripeSubscriptionId: { $ne: null } }, { sort: { createdAt: -1 } });
  return transaction?.stripeSubscriptionId || null;
}

router.post("/checkout", async (req, res) => {
  try {
    if (premiumActive(req.user)) {
      return res.status(400).json({ message: "You already have an active Premium plan" });
    }

    const session = await getStripe().checkout.sessions.create({
      mode: "subscription",
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: { name: "PizzaHub Premium (monthly)" },
            unit_amount: 999,
            recurring: { interval: "month" },
          },
          quantity: 1,
        },
      ],
      customer_email: req.user.email,
      client_reference_id: req.user.id,
      metadata: { vendorId: req.user.id },
      subscription_data: { metadata: { vendorId: req.user.id } },
      success_url: `${(process.env.CLIENT_URL || "").split(",")[0].trim().replace(/\/+$/, "")}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${(process.env.CLIENT_URL || "").split(",")[0].trim().replace(/\/+$/, "")}/payment/cancel`,
    });

    res.json({ url: session.url });
  } catch (error) {
    res.status(500).json({ message: "Could not start checkout" });
  }
});

router.get("/status", async (req, res) => {
  try {
    const active = premiumActive(req.user);
    let cancelAtPeriodEnd = false;

    if (active) {
      const db = await getDb();
      const subscriptionId = await findSubscriptionId(db, req.user.id);
      if (subscriptionId) {
        try {
          const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
          cancelAtPeriodEnd = Boolean(subscription.cancel_at_period_end);
        } catch (error) {
          cancelAtPeriodEnd = false;
        }
      }
    }

    res.json({
      plan: active ? "premium" : "free",
      premiumActive: active,
      expiresAt: active ? req.user.subscriptionExpiresAt : null,
      cancelAtPeriodEnd,
    });
  } catch (error) {
    res.status(500).json({ message: "Could not load subscription" });
  }
});

async function setCancel(req, res, value) {
  try {
    const db = await getDb();
    const subscriptionId = await findSubscriptionId(db, req.user.id);
    if (!subscriptionId) return res.status(404).json({ message: "No active subscription found" });

    await getStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: value });
    res.json({
      message: value
        ? "Your subscription will end when the current period finishes"
        : "Your subscription will continue",
    });
  } catch (error) {
    res.status(500).json({ message: "Could not update subscription" });
  }
}

router.post("/cancel", (req, res) => setCancel(req, res, true));
router.post("/resume", (req, res) => setCancel(req, res, false));

module.exports = router;