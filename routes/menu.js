const express = require("express");
const { ObjectId } = require("mongodb");
const { getDb } = require("../db");
const { verifyToken, requireRole } = require("../middleware/auth");

const router = express.Router();

const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

function isPremium(user) {
  if (user.subscriptionPlan !== "premium") return false;
  if (!user.subscriptionExpiresAt) return true;
  return new Date(user.subscriptionExpiresAt) > new Date();
}

function toObjectId(id) {
  return ObjectId.isValid(id) ? new ObjectId(id) : null;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateItem(body) {
  const itemName = String(body.itemName || "").trim();
  const category = String(body.category || "").trim();
  const description = String(body.description || "").trim();
  const location = String(body.location || "").trim();
  const price = Number(body.price);
  const images = Array.isArray(body.images)
    ? body.images.filter((url) => typeof url === "string" && url.startsWith("http"))
    : [];

  if (itemName.length < 3) return { error: "Item name must be at least 3 characters" };
  if (!CATEGORIES.includes(category)) return { error: "Invalid category" };
  if (description.length < 10) return { error: "Description must be at least 10 characters" };
  if (!location) return { error: "Location is required" };
  if (!Number.isFinite(price) || price <= 0) return { error: "Price must be a positive number" };
  if (images.length === 0) return { error: "At least one image is required" };

  return { data: { itemName, category, description, location, price, images: images.slice(0, 3) } };
}

async function attachVendors(db, items) {
  const ids = [...new Set(items.map((item) => item.vendorId))];
  const variants = ids.flatMap((id) => (ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id]));
  const users = await db.collection("users").find({ _id: { $in: variants } }).toArray();
  const map = new Map(users.map((user) => [user._id.toString(), user]));

  return items.map((item) => {
    const vendor = map.get(item.vendorId);
    return {
      ...item,
      vendor: vendor
        ? { name: vendor.businessName || vendor.name, image: vendor.image || null, isPremium: isPremium(vendor) }
        : null,
    };
  });
}

// Public: approved items with search, filter, sort and pagination
router.get("/", async (req, res) => {
  try {
    const db = await getDb();
    const { q, category, location, sort } = req.query;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 12, 1), 50);

    const filter = { status: "approved" };
    if (q) filter.itemName = { $regex: escapeRegex(String(q)), $options: "i" };
    if (category) filter.category = String(category);
    if (location) filter.location = { $regex: escapeRegex(String(location)), $options: "i" };

    const sortMap = {
      price_asc: { price: 1 },
      price_desc: { price: -1 },
      newest: { createdAt: -1 },
    };
    const sortBy = sortMap[sort] || sortMap.newest;

    const total = await db.collection("menuItems").countDocuments(filter);
    const items = await db
      .collection("menuItems")
      .find(filter)
      .sort(sortBy)
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray();

    res.json({
      items: await attachVendors(db, items),
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (error) {
    res.status(500).json({ message: "Failed to load menu items" });
  }
});

// Vendor: only my own items
router.get("/mine", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const db = await getDb();
    const items = await db
      .collection("menuItems")
      .find({ vendorId: req.user.id })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ items });
  } catch (error) {
    res.status(500).json({ message: "Failed to load your items" });
  }
});

// Public: one approved item
router.get("/:id", async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid item id" });

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id, status: "approved" });
    if (!item) return res.status(404).json({ message: "Item not found" });

    const [withVendor] = await attachVendors(db, [item]);
    res.json({ item: withVendor });
  } catch (error) {
    res.status(500).json({ message: "Failed to load item" });
  }
});

// Vendor: create an item (status starts as pending)
router.post("/", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const { data, error } = validateItem(req.body);
    if (error) return res.status(400).json({ message: error });

    const db = await getDb();

    if (!isPremium(req.user)) {
      const active = await db.collection("menuItems").countDocuments({
        vendorId: req.user.id,
        status: { $in: ["pending", "approved"] },
      });
      if (active >= 3) {
        return res
          .status(403)
          .json({ message: "Free plan allows only 3 active items. Upgrade to Premium to add more." });
      }
    }

    const result = await db.collection("menuItems").insertOne({
      vendorId: req.user.id,
      ...data,
      status: "pending",
      createdAt: new Date(),
    });

    res.status(201).json({ message: "Item submitted for approval", id: result.insertedId });
  } catch (error) {
    res.status(500).json({ message: "Failed to create item" });
  }
});

// Vendor: update my own item
router.patch("/:id", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid item id" });

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id });
    if (!item) return res.status(404).json({ message: "Item not found" });
    if (item.vendorId !== req.user.id) return res.status(403).json({ message: "This is not your item" });

    const { data, error } = validateItem(req.body);
    if (error) return res.status(400).json({ message: error });

    await db.collection("menuItems").updateOne({ _id }, { $set: data });
    res.json({ message: "Item updated" });
  } catch (error) {
    res.status(500).json({ message: "Failed to update item" });
  }
});

// Vendor: switch an approved item on or off
router.patch("/:id/availability", verifyToken, requireRole("vendor"), async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid item id" });

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id });
    if (!item) return res.status(404).json({ message: "Item not found" });
    if (item.vendorId !== req.user.id) return res.status(403).json({ message: "This is not your item" });

    if (!["approved", "inactive"].includes(item.status)) {
      return res.status(400).json({ message: "Only approved items can be switched on or off" });
    }

    const status = item.status === "approved" ? "inactive" : "approved";

    if (status === "approved" && !isPremium(req.user)) {
      const active = await db.collection("menuItems").countDocuments({
        vendorId: req.user.id,
        status: { $in: ["pending", "approved"] },
      });
      if (active >= 3) {
        return res.status(403).json({ message: "Free plan allows only 3 active items. Upgrade to Premium." });
      }
    }

    await db.collection("menuItems").updateOne({ _id }, { $set: { status } });
    res.json({ message: `Item is now ${status}`, status });
  } catch (error) {
    res.status(500).json({ message: "Failed to change availability" });
  }
});

// Vendor (own item) or admin (any item): delete
router.delete("/:id", verifyToken, requireRole("vendor", "admin"), async (req, res) => {
  try {
    const _id = toObjectId(req.params.id);
    if (!_id) return res.status(400).json({ message: "Invalid item id" });

    const db = await getDb();
    const item = await db.collection("menuItems").findOne({ _id });
    if (!item) return res.status(404).json({ message: "Item not found" });

    if (req.user.role === "vendor" && item.vendorId !== req.user.id) {
      return res.status(403).json({ message: "This is not your item" });
    }

    await db.collection("menuItems").deleteOne({ _id });
    res.json({ message: "Item deleted" });
  } catch (error) {
    res.status(500).json({ message: "Failed to delete item" });
  }
});

module.exports = router; 