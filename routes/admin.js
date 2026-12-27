const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();

router.use(verifyToken, requireRole("admin"));

const STATUSES = ["pending", "approved", "rejected", "inactive"];

function toObjectId(id) {
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

function idVariants(id) {
  return ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function userMap(db, ids) {
  const variants = [...new Set(ids)].flatMap(idVariants);
  const users = await db.collection("users").find({ _id: { $in: variants } }).toArray();
  return new Map(users.map((user) => [user._id.toString(), user]));
}

router.get("/stats", async (req, res) => {
  try {
    const db = await getDb();
    const users = db.collection("users");
    const items = db.collection("menuItems");

    const [totalUsers, totalVendors, totalCustomers, totalItems, pendingItems, totalTransactions, byStatus] =
      await Promise.all([
        users.countDocuments({}),
        users.countDocuments({ role: "vendor" }),
        users.countDocuments({ role: "customer" }),
        items.countDocuments({}),
        items.countDocuments({ status: "pending" }),
        db.collection("transactions").countDocuments({}),
        items.aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
      ]);

    res.json({
      totalUsers,
      totalVendors,
      totalCustomers,
      totalItems,
      pendingItems,
      totalTransactions,
      itemsByStatus: byStatus.map((row) => ({ status: row._id, count: row.count })),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load stats" });
  }
});

router.get("/users", async (req, res) => {
  try {
    const db = await getDb();
    const { q, role } = req.query;
    const filter = {};

    if (role && ["vendor", "customer", "admin"].includes(String(role))) filter.role = String(role);
    if (q) {
      const regex = { $regex: escapeRegex(String(q)), $options: "i" };
      filter.$or = [{ name: regex }, { email: regex }];
    }

    const users = await db
      .collection("users")
      .find(filter, {
        projection: { name: 1, email: 1, image: 1, role: 1, isBlocked: 1, businessName: 1, subscriptionPlan: 1, createdAt: 1 },
      })
      .sort({ createdAt: -1 })
      .limit(200)
      .toArray();

    res.json({ users });
  } catch (error) {
    res.status(500).json({ message: "Failed to load users" });
  }
});

router.patch("/users/:id/block", async (req, res) => {
  try {
    const db = await getDb();
    const user = await db.collection("users").findOne({ _id: { $in: idVariants(req.params.id) } });

    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.role === "admin") return res.status(400).json({ message: "Admins cannot be blocked" });

    const isBlocked = Boolean(req.body.blocked);
    await db.collection("users").updateOne({ _id: user._id }, { $set: { isBlocked } });

    res.json({ message: isBlocked ? "User blocked" : "User unblocked" });
  } catch (error) {
    res.status(500).json({ message: "Failed to update user" });
  }
});

router.get("/items", async (req, res) => {
  try {
    const db = await getDb();
    const { q, status } = req.query;
    const filter = {};

    if (status && STATUSES.includes(String(status))) filter.status = String(status);
    if (q) filter.itemName = { $regex: escapeRegex(String(q)), $options: "i" };

    const items = await db.collection("menuItems").find(filter).sort({ createdAt: -1 }).limit(200).toArray();
    const vendors = await userMap(db, items.map((item) => item.vendorId));

    res.json({
      items: items.map((item) => {
        const vendor = vendors.get(item.vendorId);
        return {
          ...item,
          vendor: vendor ? { name: vendor.businessName || vendor.name, email: vendor.email } : null,
        };
      }),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load items" });
  }
});

router.patch("/items/:id/status", async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid item id" });

    const status = String(req.body.status || "");
    if (!STATUSES.includes(status)) return res.status(400).json({ message: "Invalid status" });

    const db = await getDb();
    const result = await db.collection("menuItems").updateOne({ _id }, { $set: { status } });

    if (!result.matchedCount) return res.status(404).json({ message: "Item not found" });
    res.json({ message: `Item is now ${status}` });
  } catch (error) {
    res.status(500).json({ message: "Failed to update item status" });
  }
});

router.get("/transactions", async (req, res) => {
  try {
    const db = await getDb();
    const transactions = await db.collection("transactions").find({}).sort({ createdAt: -1 }).limit(200).toArray();
    const vendors = await userMap(db, transactions.map((tx) => tx.vendorId));

    res.json({
      transactions: transactions.map((tx) => {
        const vendor = vendors.get(tx.vendorId);
        return { ...tx, vendor: vendor ? { name: vendor.businessName || vendor.name, email: vendor.email } : null };
      }),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load transactions" });
  }
});

module.exports = router;