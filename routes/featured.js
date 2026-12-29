const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");

const router = express.Router();

function isPremium(user) {
  if (user.subscriptionPlan !== "premium") return false;
  if (!user.subscriptionExpiresAt) return true;
  return new Date(user.subscriptionExpiresAt) > new Date();
}

// Home page: 6 approved items, Premium vendors first
router.get("/", async (req, res) => {
  try {
    const db = await getDb();
    const items = await db
      .collection("menuItems")
      .find({ status: "approved" })
      .sort({ createdAt: -1 })
      .limit(60)
      .toArray();

    const ids = [...new Set(items.map((item) => item.vendorId))];
    const variants = ids.flatMap((id) => (ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id]));
    const users = await db.collection("users").find({ _id: { $in: variants } }).toArray();
    const map = new Map(users.map((user) => [user._id.toString(), user]));

    const withVendors = items.map((item) => {
      const vendor = map.get(item.vendorId);
      return {
        ...item,
        vendor: vendor
          ? { name: vendor.businessName || vendor.name, image: vendor.image || null, isPremium: isPremium(vendor) }
          : null,
      };
    });

    const premium = withVendors.filter((item) => item.vendor?.isPremium);
    const others = withVendors.filter((item) => !item.vendor?.isPremium);

    res.json({ items: [...premium, ...others].slice(0, 6) });
  } catch (error) {
    res.status(500).json({ message: "Failed to load featured items" });
  }
});

// Home page: how many approved items each category has
router.get("/categories", async (req, res) => {
  try {
    const db = await getDb();
    const rows = await db
      .collection("menuItems")
      .aggregate([{ $match: { status: "approved" } }, { $group: { _id: "$category", count: { $sum: 1 } } }])
      .toArray();

    const counts = {};
    rows.forEach((row) => {
      counts[row._id] = row.count;
    });

    res.json({ counts });
  } catch (error) {
    res.status(500).json({ message: "Failed to load categories" });
  }
});

module.exports = router;