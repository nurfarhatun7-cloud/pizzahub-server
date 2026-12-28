const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();

function toObjectId(id) {
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

function idVariants(id) {
  return ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
}

function isPremiumNow(user) {
  if (user.subscriptionPlan !== "premium") return false;
  if (!user.subscriptionExpiresAt) return true;
  return new Date(user.subscriptionExpiresAt) > new Date();
}

async function attachItems(db, orders) {
  const ids = [...new Set(orders.map((order) => order.itemId))]
    .filter((id) => ObjectId.isValid(id))
    .map((id) => new ObjectId(id));
  const items = await db.collection("menuItems").find({ _id: { $in: ids } }).toArray();
  const map = new Map(items.map((item) => [item._id.toString(), item]));

  return orders.map((order) => {
    const item = map.get(order.itemId);
    return {
      ...order,
      item: item
        ? { itemName: item.itemName, images: item.images, price: item.price, category: item.category }
        : null,
    };
  });
}

async function attachUsers(db, orders, field, label) {
  const ids = [...new Set(orders.map((order) => order[field]))];
  const users = await db
    .collection("users")
    .find({ _id: { $in: ids.flatMap(idVariants) } })
    .toArray();
  const map = new Map(users.map((user) => [user._id.toString(), user]));

  return orders.map((order) => {
    const user = map.get(order[field]);
    return {
      ...order,
      [label]: user
        ? {
            name: label === "vendor" ? user.businessName || user.name : user.name,
            email: user.email,
            image: user.image || null,
          }
        : null,
    };
  });
}

function countBy(rows, status) {
  return rows.find((row) => row._id === status)?.count || 0;
}

// Customer: place an order
router.post("/", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const itemObjectId = toObjectId(req.body.itemId);
    if (!itemObjectId) return res.status(400).json({ message: "Invalid item id" });

    const deliveryDate = String(req.body.deliveryDate || "");
    const deliveryAddress = String(req.body.deliveryAddress || "").trim();
    const message = String(req.body.message || "").trim().slice(0, 500);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate) || Number.isNaN(Date.parse(deliveryDate))) {
      return res.status(400).json({ message: "Please choose a valid delivery date" });
    }
    if (deliveryDate < new Date().toISOString().slice(0, 10)) {
      return res.status(400).json({ message: "Delivery date cannot be in the past" });
    }
    if (deliveryAddress.length < 5) {
      return res.status(400).json({ message: "Please enter your full delivery address" });
    }

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id: itemObjectId, status: "approved" });

    if (!item) return res.status(404).json({ message: "This item is not available for ordering" });
    if (item.vendorId === req.user.id) {
      return res.status(403).json({ message: "You cannot order your own item" });
    }

    const itemId = item._id.toString();
    const duplicate = await db.collection("orders").findOne({
      itemId,
      customerId: req.user.id,
      deliveryDate,
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) {
      return res.status(409).json({ message: "You already have an active order for this item on that date" });
    }

    const result = await db.collection("orders").insertOne({
      itemId,
      vendorId: item.vendorId,
      customerId: req.user.id,
      deliveryDate,
      deliveryAddress,
      message,
      status: "pending",
      createdAt: new Date(),
    });

    res.status(201).json({ message: "Order placed successfully", id: result.insertedId });
  } catch (error) {
    res.status(500).json({ message: "Failed to place order" });
  }
});

// Customer: my orders
router.get("/mine", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const db = await getDb();
    const orders = await db
      .collection("orders")
      .find({ customerId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();

    const withItems = await attachItems(db, orders);
    res.json({ orders: await attachUsers(db, withItems, "vendorId", "vendor") });
  } catch (error) {
    res.status(500).json({ message: "Failed to load your orders" });
  }
});

// Vendor: orders for my items
router.get("/vendor", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const db = await getDb();
    const orders = await db
      .collection("orders")
      .find({ vendorId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();

    const withItems = await attachItems(db, orders);
    res.json({ orders: await attachUsers(db, withItems, "customerId", "customer") });
  } catch (error) {
    res.status(500).json({ message: "Failed to load orders" });
  }
});

router.get("/stats/customer", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const db = await getDb();
    const rows = await db
      .collection("orders")
      .aggregate([{ $match: { customerId: req.user.id } }, { $group: { _id: "$status", count: { $sum: 1 } } }])
      .toArray();

    res.json({
      total: rows.reduce((sum, row) => sum + row.count, 0),
      pending: countBy(rows, "pending"),
      accepted: countBy(rows, "accepted"),
      rejected: countBy(rows, "rejected"),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load stats" });
  }
});

router.get("/stats/vendor", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const db = await getDb();
    const [totalItems, activeItems, rows] = await Promise.all([
      db.collection("menuItems").countDocuments({ vendorId: req.user.id }),
      db.collection("menuItems").countDocuments({ vendorId: req.user.id, status: "approved" }),
      db
        .collection("orders")
        .aggregate([{ $match: { vendorId: req.user.id } }, { $group: { _id: "$status", count: { $sum: 1 } } }])
        .toArray(),
    ]);

    res.json({
      totalItems,
      activeItems,
      pendingOrders: countBy(rows, "pending"),
      acceptedOrders: countBy(rows, "accepted"),
      plan: isPremiumNow(req.user) ? "premium" : "free",
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load stats" });
  }
});

// Vendor: accept or reject a pending order (only once)
router.patch("/:id/status", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid order id" });

    const status = String(req.body.status || "");
    if (!["accepted", "rejected"].includes(status)) {
      return res.status(400).json({ message: "Status must be accepted or rejected" });
    }

    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id });
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (order.vendorId !== req.user.id) {
      return res.status(403).json({ message: "This order does not belong to you" });
    }

    const result = await db
      .collection("orders")
      .updateOne({ _id, vendorId: req.user.id, status: "pending" }, { $set: { status } });

    if (!result.matchedCount) {
      return res.status(400).json({ message: "Only pending orders can be accepted or rejected" });
    }

    res.json({ message: `Order ${status}` });
  } catch (error) {
    res.status(500).json({ message: "Failed to update order" });
  }
});

// Customer: cancel my pending order
router.patch("/:id/cancel", verifyToken, requireRole("customer"), async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid order id" });

    const db = await getDb();
    const order = await db.collection("orders").findOne({ _id });
    if (!order) return res.status(404).json({ message: "Order not found" });
    if (order.customerId !== req.user.id) {
      return res.status(403).json({ message: "This order does not belong to you" });
    }

    const result = await db
      .collection("orders")
      .updateOne({ _id, customerId: req.user.id, status: "pending" }, { $set: { status: "cancelled" } });

    if (!result.matchedCount) {
      return res.status(400).json({ message: "Only pending orders can be cancelled" });
    }

    res.json({ message: "Order cancelled" });
  } catch (error) {
    res.status(500).json({ message: "Failed to cancel order" });
  }
});

module.exports = router;