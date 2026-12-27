require("dotenv").config();
const { getDb } = require("../db");

async function main() {
  const email = process.argv[2];

  if (!email) {
    console.log("Usage: node scripts/make-admin.js your-email@example.com");
    process.exit(1);
  }

  const db = await getDb();
  const result = await db.collection("users").updateOne({ email }, { $set: { role: "admin" } });

  console.log(result.matchedCount ? `${email} is now an admin` : "No user found with that email");
  process.exit(0);
}

main();s