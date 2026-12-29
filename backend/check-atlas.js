import "dotenv/config";
import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI;

if (!uri) {
  console.error("MONGODB_URI is not configured.");
  process.exitCode = 1;
} else {
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
  });

  try {
    await client.connect();
    await client.db().command({ ping: 1 });
    console.log("MongoDB Atlas connection successful.");
  } catch (error) {
    console.error(`MongoDB Atlas connection failed (${error.name}).`);
    process.exitCode = 1;
  } finally {
    await client.close();
  }
}
