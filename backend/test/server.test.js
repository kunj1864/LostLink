import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createServer } from "node:http";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { ObjectId } from "mongodb";
import { createApp } from "../server.js";

const secret = "test-only-secret-that-is-long-enough-123456";

function clone(value) {
  if (value instanceof ObjectId) return new ObjectId(value.toHexString());
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  }
  return value;
}

function equal(left, right) {
  if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  return left === right;
}

function matches(document, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((part) => matches(document, part));
    if (key === "$and") return expected.every((part) => matches(document, part));
    const actual = document[key];
    if (expected && typeof expected === "object"
        && !(expected instanceof ObjectId) && !(expected instanceof Date)
        && !Array.isArray(expected)) {
      return Object.entries(expected).every(([operator, value]) => {
        if (operator === "$in") return value.some((entry) => equal(actual, entry));
        if (operator === "$ne") return !equal(actual, value);
        if (operator === "$exists") return (actual !== undefined) === value;
        if (operator === "$eq") return equal(actual, value);
        return false;
      });
    }
    return equal(actual, expected);
  });
}

class MemoryCollection {
  constructor(name, seed = []) {
    this.name = name;
    this.documents = seed.map(clone);
  }

  async findOne(filter) {
    const result = this.documents.find((document) => matches(document, filter));
    return result ? clone(result) : null;
  }

  find(filter = {}, options = {}) {
    let rows = this.documents.filter((document) => matches(document, filter)).map(clone);
    if (options.projection) {
      rows = rows.map((row) => Object.fromEntries(
        Object.keys(options.projection).filter((key) => options.projection[key] && key in row)
          .map((key) => [key, row[key]]),
      ));
    }
    return {
      sort(specification) {
        const [field, direction] = Object.entries(specification)[0];
        rows.sort((a, b) => {
          const left = a[field] instanceof Date ? a[field].getTime() : a[field];
          const right = b[field] instanceof Date ? b[field].getTime() : b[field];
          return left < right ? -direction : left > right ? direction : 0;
        });
        return this;
      },
      limit(count) {
        rows = rows.slice(0, count);
        return this;
      },
      async toArray() {
        return clone(rows);
      },
    };
  }

  async insertOne(document) {
    const saved = clone(document);
    saved._id ||= new ObjectId();
    if (this.name === "claims" && ["Pending", "Approved"].includes(saved.status)
        && this.documents.some((entry) => entry.itemId?.equals(saved.itemId)
          && entry.claimantEmail === saved.claimantEmail
          && ["Pending", "Approved"].includes(entry.status))) {
      const duplicate = new Error("duplicate active claim");
      duplicate.code = 11000;
      throw duplicate;
    }
    if (this.name === "claims" && saved.status === "Approved"
        && this.documents.some((entry) => entry.itemId?.equals(saved.itemId)
          && entry.status === "Approved")) {
      const duplicate = new Error("another approved claim exists");
      duplicate.code = 11000;
      throw duplicate;
    }
    if (this.name === "items" && saved.clientId
        && this.documents.some((entry) => entry.reporterEmail === saved.reporterEmail
          && entry.clientId === saved.clientId)) {
      const duplicate = new Error("duplicate item client id");
      duplicate.code = 11000;
      throw duplicate;
    }
    this.documents.push(saved);
    return { insertedId: saved._id };
  }

  async updateOne(filter, update) {
    const document = this.documents.find((row) => matches(row, filter));
    if (!document) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(document, clone(update.$set || {}));
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async updateMany(filter, update) {
    const documents = this.documents.filter((row) => matches(row, filter));
    for (const document of documents) Object.assign(document, clone(update.$set || {}));
    return { matchedCount: documents.length, modifiedCount: documents.length };
  }

  async deleteMany(filter) {
    const remaining = this.documents.filter((row) => !matches(row, filter));
    const deletedCount = this.documents.length - remaining.length;
    this.documents = remaining;
    return { deletedCount };
  }

  async findOneAndUpdate(filter, update) {
    const result = await this.updateOne(filter, update);
    return result.matchedCount ? this.findOne(filter) : null;
  }
}

class MemoryDatabase {
  constructor() {
    this.collections = new Map();
    this.client = {
      startSession: () => ({
        withTransaction: async (operation) => operation(),
        endSession: async () => {},
      }),
    };
  }

  collection(name) {
    if (!this.collections.has(name)) this.collections.set(name, new MemoryCollection(name));
    return this.collections.get(name);
  }
}

const userDocs = [
  { _id: new ObjectId(), email: "owner@example.edu", name: "Owner", username: "owner1", mobile: "1111111111", address: "Owner address", role: "student" },
  { _id: new ObjectId(), email: "claimant@example.edu", name: "Claimant", username: "claimant1", mobile: "2222222222", address: "Claimant address", role: "student" },
  { _id: new ObjectId(), email: "outsider@example.edu", name: "Outsider", username: "outsider1", mobile: "3333333333", address: "Outsider address", role: "student" },
  { _id: new ObjectId(), email: "admin@example.edu", name: "Admin", username: "admin1", mobile: "4444444444", address: "Admin address", role: "admin" },
];

let server;
let db;
let baseUrl;
let itemId;

function authToken(email) {
  const user = userDocs.find((entry) => entry.email === email);
  return jwt.sign({ sub: user._id.toString() }, secret, { expiresIn: "1h" });
}

async function call(path, { email, method = "GET", body, authenticated = true } = {}) {
  const headers = {};
  if (authenticated) headers.authorization = `Bearer ${authToken(email || "claimant@example.edu")}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

async function callRaw(path, { email, contentType, body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${authToken(email || "claimant@example.edu")}`,
      "content-type": contentType,
    },
    body,
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  userDocs.find((entry) => entry.email === "claimant@example.edu").passwordHash =
    await bcrypt.hash("CurrentPass123!", 4);
  db = new MemoryDatabase();
  db.collection("users").documents = userDocs.map(clone);
  itemId = new ObjectId();
  db.collection("items").documents = [{
    _id: itemId,
    type: "FOUND",
    name: "Blue notebook",
    category: "Stationery",
    description: "Notebook found near the library.",
    reportDate: "2026-12-01",
    location: "Library",
    reporterEmail: "owner@example.edu",
    reporterName: "Owner",
    contactPhone: "1111111111",
    ownershipProof: "Private ownership detail",
    findingEvidence: "Private finding detail",
    photoUri: "",
    videoUri: "",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date("2026-12-01T10:00:00.000Z"),
  }];
  const app = createApp(db, secret);
  server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("public browsing and shared sync enforce report privacy and approval visibility", async () => {
  const pendingId = new ObjectId();
  const mediaId = new ObjectId();
  db.collection("items").documents.push({
    ...clone(db.collection("items").documents[0]),
    _id: pendingId,
    name: "Pending private item",
    reviewStatus: "Pending",
    photoUri: `/api/v1/media/${mediaId.toString()}`,
  });
  db.collection("media.files").documents.push({
    _id: mediaId,
    length: 4,
    contentType: "image/png",
  });
  try {
    const publicItems = await call("/api/v1/items", { authenticated: false });
    assert.equal(publicItems.status, 200);
    assert.equal(publicItems.body.items.length, 1);
    const publicReport = publicItems.body.items[0];
    assert.equal(publicReport._id, itemId.toHexString());
    assert.equal(publicReport.reporterName, "LostLink member");
    for (const field of ["reporterEmail", "contactPhone", "ownershipProof",
      "findingEvidence", "clientId"]) {
      assert.equal(Object.hasOwn(publicReport, field), false);
    }

    const sharedSync = await call("/api/v1/sync", { email: "claimant@example.edu" });
    const sharedReport = sharedSync.body.items.find((item) => item._id === itemId.toHexString());
    assert.equal(sharedReport.reporterEmail, "owner@example.edu");
    assert.equal(sharedReport.contactPhone, "1111111111");
    assert.equal(Object.hasOwn(sharedReport, "ownershipProof"), false);
    assert.equal(Object.hasOwn(sharedReport, "findingEvidence"), false);

    const ownerSync = await call("/api/v1/sync", { email: "owner@example.edu" });
    const ownerReport = ownerSync.body.items.find((item) => item._id === itemId.toHexString());
    assert.equal(ownerReport.ownershipProof, "Private ownership detail");
    assert.equal(ownerReport.findingEvidence, "Private finding detail");

    const unauthorizedMedia = await call(
      `/api/v1/media/${mediaId.toHexString()}`, { email: "claimant@example.edu" },
    );
    assert.equal(unauthorizedMedia.status, 404);
  } finally {
    db.collection("items").documents =
      db.collection("items").documents.filter((item) => !item._id.equals(pendingId));
    db.collection("media.files").documents =
      db.collection("media.files").documents.filter((media) => !media._id.equals(mediaId));
  }
});

test("media upload rejects unsupported content and videos above 10 MB", async () => {
  const unsupported = await callRaw("/api/v1/media", {
    contentType: "text/plain",
    body: Buffer.from("not media"),
  });
  assert.equal(unsupported.status, 400);

  const oversizedVideo = await callRaw("/api/v1/media", {
    contentType: "video/mp4",
    body: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  assert.equal(oversizedVideo.status, 413);
});

test("requires bearer auth and protects profile role", async () => {
  const noAuth = await call("/api/v1/profile", { authenticated: false });
  assert.equal(noAuth.status, 401);

  const forgedRole = await call("/api/v1/profile", {
    email: "claimant@example.edu",
    method: "PATCH",
    body: { name: "Updated Name", role: "admin" },
  });
  assert.equal(forgedRole.status, 400);
  const profile = await call("/api/v1/profile", { email: "claimant@example.edu" });
  assert.equal(profile.body.user.role, "student");
});

test("only server-allowlisted registrations receive the administrator role", async () => {
  const previous = process.env.ADMIN_EMAILS;
  process.env.ADMIN_EMAILS = "CLOUD-ADMIN@example.edu";
  try {
    const admin = await call("/api/v1/auth/register", {
      authenticated: false,
      method: "POST",
      body: {
        name: "Cloud Admin",
        email: "cloud-admin@example.edu",
        password: "StrongPass123!",
        username: "cloudadmin",
        mobile: "5555555555",
        address: "Admin campus",
        role: "student",
      },
    });
    assert.equal(admin.status, 201);
    assert.equal(admin.body.user.role, "admin");

    const student = await call("/api/v1/auth/register", {
      authenticated: false,
      method: "POST",
      body: {
        name: "Regular Student",
        email: "regular@example.edu",
        password: "StrongPass123!",
        username: "regularstudent",
        mobile: "6666666666",
        address: "Student campus",
        role: "admin",
      },
    });
    assert.equal(student.status, 201);
    assert.equal(student.body.user.role, "student");
  } finally {
    if (previous === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = previous;
  }
});

test("cloud password changes verify the existing password and store a new hash", async () => {
  const wrongPassword = await call("/api/v1/profile/password", {
    email: "claimant@example.edu",
    method: "POST",
    body: { currentPassword: "wrong", newPassword: "NewStrongPass123!" },
  });
  assert.equal(wrongPassword.status, 401);

  const weakPassword = await call("/api/v1/profile/password", {
    email: "claimant@example.edu",
    method: "POST",
    body: { currentPassword: "CurrentPass123!", newPassword: "weak" },
  });
  assert.equal(weakPassword.status, 400);

  const changed = await call("/api/v1/profile/password", {
    email: "claimant@example.edu",
    method: "POST",
    body: { currentPassword: "CurrentPass123!", newPassword: "NewStrongPass123!" },
  });
  assert.equal(changed.status, 200);
  const savedUser = await db.collection("users").findOne({
    email: "claimant@example.edu",
  });
  assert.equal(await bcrypt.compare("NewStrongPass123!", savedUser.passwordHash), true);
});

test("item imports are idempotent for a signed-in owner", async () => {
  const body = {
    type: "FOUND",
    name: "Legacy keys",
    category: "Accessories",
    description: "Imported from the old local database.",
    reportDate: "2026-12-01",
    location: "Library",
    clientId: "item_legacy_keys_123",
  };
  const first = await call("/api/v1/items", {
    email: "claimant@example.edu",
    method: "POST",
    body,
  });
  assert.equal(first.status, 201);

  const retry = await call("/api/v1/items", {
    email: "claimant@example.edu",
    method: "POST",
    body,
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.item._id, first.body.item._id);
  assert.equal(db.collection("items").documents.filter((item) =>
    item.clientId === body.clientId).length, 1);
});

test("report create and update reject media owned by a different account", async () => {
  const mediaId = new ObjectId();
  const temporaryItemId = new ObjectId();
  db.collection("media.files").documents.push({
    _id: mediaId,
    length: 4,
    contentType: "image/png",
    metadata: { ownerEmail: "owner@example.edu" },
  });
  try {
    const body = {
      type: "FOUND",
      name: "Borrowed media",
      category: "Other",
      description: "Testing media ownership checks.",
      reportDate: "2026-12-01",
      location: "Library",
      photoUri: `/api/v1/media/${mediaId.toHexString()}`,
    };
    const create = await call("/api/v1/items", {
      email: "claimant@example.edu",
      method: "POST",
      body,
    });
    assert.equal(create.status, 400);

    db.collection("items").documents.push({
      _id: temporaryItemId,
      type: "FOUND",
      name: "Editable report",
      category: "Other",
      description: "Testing owned media updates.",
      reportDate: "2026-12-01",
      location: "Library",
      reporterEmail: "owner@example.edu",
      reporterName: "Owner",
      status: "Pending",
      reviewStatus: "Approved",
      createdAt: new Date(),
    });
    const ownedUpdate = await call(`/api/v1/items/${temporaryItemId.toHexString()}`, {
      email: "owner@example.edu",
      method: "PUT",
      body: { ...body, name: "Editable report", photoUri: `/api/v1/media/${mediaId.toHexString()}` },
    });
    assert.equal(ownedUpdate.status, 200);
    assert.equal(ownedUpdate.body.item.photoUri, `/api/v1/media/${mediaId.toHexString()}`);

    const update = await call(`/api/v1/items/${itemId.toHexString()}`, {
      email: "owner@example.edu",
      method: "PUT",
      body: { ...body, photoUri: `/api/v1/media/${new ObjectId().toHexString()}` },
    });
    assert.equal(update.status, 400);
  } finally {
    db.collection("media.files").documents =
      db.collection("media.files").documents.filter((media) => !media._id.equals(mediaId));
    db.collection("items").documents =
      db.collection("items").documents.filter((item) => !item._id.equals(temporaryItemId));
  }
});

test("creates unique claims and resolves the item only after a participant resolves", async () => {
  const created = await call("/api/v1/claims", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      itemId: itemId.toHexString(),
      message: "I can identify this notebook.",
      clientId: "claim_1_1000",
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.claim.itemId, itemId.toHexString());
  assert.match(created.body.claim.createdAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(created.body.claim.claimantEmail, "claimant@example.edu");
  assert.equal(db.collection("notifications").documents[0].userEmail, "owner@example.edu");

  const retriedClaim = await call("/api/v1/claims", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      itemId: itemId.toHexString(),
      message: "I can identify this notebook.",
      clientId: "claim_1_1000",
    },
  });
  assert.equal(retriedClaim.status, 200);
  assert.equal(retriedClaim.body.claim._id, created.body.claim._id);

  const duplicate = await call("/api/v1/claims", {
    email: "claimant@example.edu",
    method: "POST",
    body: { itemId: itemId.toHexString(), message: "This is another claim." },
  });
  assert.equal(duplicate.status, 409);

  const selfClaim = await call("/api/v1/claims", {
    email: "owner@example.edu",
    method: "POST",
    body: { itemId: itemId.toHexString(), message: "This should not be allowed." },
  });
  assert.equal(selfClaim.status, 403);

  const approved = await call(`/api/v1/claims/${created.body.claim._id}/status`, {
    email: "owner@example.edu",
    method: "PATCH",
    body: { status: "Approved" },
  });
  assert.equal(approved.status, 200);
  const resolved = await call(`/api/v1/claims/${created.body.claim._id}/status`, {
    email: "claimant@example.edu",
    method: "PATCH",
    body: { status: "Resolved" },
  });
  assert.equal(resolved.status, 200);
  assert.equal(db.collection("items").documents[0].status, "Resolved");

  const editResolved = await call(`/api/v1/items/${itemId.toHexString()}`, {
    email: "owner@example.edu",
    method: "PUT",
    body: {
      type: "FOUND",
      name: "Changed title",
      category: "Stationery",
      description: "Updated details",
      reportDate: "2026-12-01",
      location: "Library",
    },
  });
  assert.equal(editResolved.status, 409);
});

test("restricts item and system messages to their required participants", async () => {
  const itemMessage = await call("/api/v1/messages", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      itemId: itemId.toHexString(),
      recipientEmail: "owner@example.edu",
      message: "Following up.",
      clientId: "message_1_1000",
    },
  });
  assert.equal(itemMessage.status, 201);
  assert.equal(itemMessage.body.message.itemId, itemId.toHexString());
  const retriedMessage = await call("/api/v1/messages", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      itemId: itemId.toHexString(),
      recipientEmail: "owner@example.edu",
      message: "Following up.",
      clientId: "message_1_1000",
    },
  });
  assert.equal(retriedMessage.status, 200);
  assert.equal(retriedMessage.body.message._id, itemMessage.body.message._id);

  const unrelated = await call("/api/v1/messages", {
    email: "outsider@example.edu",
    method: "POST",
    body: { itemId: itemId.toHexString(), recipientEmail: "claimant@example.edu", message: "Not allowed." },
  });
  assert.equal(unrelated.status, 403);

  const systemMessage = await call("/api/v1/messages", {
    email: "claimant@example.edu",
    method: "POST",
    body: { recipientEmail: "admin@example.edu", message: "Please help." },
  });
  assert.equal(systemMessage.status, 201);
  assert.equal(systemMessage.body.message.itemId, null);

  const forgedSystem = await call("/api/v1/messages", {
    email: "claimant@example.edu",
    method: "POST",
    body: { recipientEmail: "owner@example.edu", message: "Pretend this is admin.", role: "admin" },
  });
  assert.equal(forgedSystem.status, 403);
});

test("message contacts expose admins to students and student accounts only to admins", async () => {
  const studentContacts = await call("/api/v1/messages/contacts", {
    email: "claimant@example.edu",
  });
  const adminEmails = studentContacts.body.contacts.map((contact) => contact.email);
  assert.ok(adminEmails.includes("admin@example.edu"));
  assert.ok(adminEmails.includes("cloud-admin@example.edu"));
  assert.ok(!adminEmails.includes("claimant@example.edu"));

  const adminContacts = await call("/api/v1/messages/contacts", {
    email: "admin@example.edu",
  });
  assert.ok(adminContacts.body.contacts.some((contact) =>
    contact.email === "claimant@example.edu"));
  assert.ok(adminContacts.body.contacts.every((contact) =>
    contact.email !== "admin@example.edu"));
});

test("scopes feedback, enforces server-side admin replies, and marks only own notifications read", async () => {
  const submitted = await call("/api/v1/feedback", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      name: "Claimant",
      email: "claimant@example.edu",
      message: "Thank you for the LostLink service.",
      userEmail: "owner@example.edu",
      clientId: "feedback_1_1000",
    },
  });
  assert.equal(submitted.status, 201);
  assert.equal(submitted.body.feedback.userEmail, "claimant@example.edu");
  const retried = await call("/api/v1/feedback", {
    email: "claimant@example.edu",
    method: "POST",
    body: {
      name: "Claimant",
      email: "claimant@example.edu",
      message: "Thank you for the LostLink service.",
      clientId: "feedback_1_1000",
    },
  });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.feedback._id, submitted.body.feedback._id);

  const forbiddenReply = await call(`/api/v1/feedback/${submitted.body.feedback._id}/reply`, {
    email: "claimant@example.edu",
    method: "PATCH",
    body: { adminReply: "Spoofed.", role: "admin" },
  });
  assert.equal(forbiddenReply.status, 403);

  const reply = await call(`/api/v1/feedback/${submitted.body.feedback._id}/reply`, {
    email: "admin@example.edu",
    method: "PATCH",
    body: { adminReply: "Thank you for your feedback." },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.feedback.adminReply, "Thank you for your feedback.");

  const notifications = await call("/api/v1/notifications", { email: "claimant@example.edu" });
  const replyNotification = notifications.body.notifications.find((entry) => entry.title === "Feedback response");
  assert.ok(replyNotification);
  const marked = await call(`/api/v1/notifications/${replyNotification._id}/read`, {
    email: "claimant@example.edu",
    method: "PATCH",
    body: {},
  });
  assert.equal(marked.status, 200);
  const forbiddenMark = await call(`/api/v1/notifications/${replyNotification._id}/read`, {
    email: "owner@example.edu",
    method: "PATCH",
    body: {},
  });
  assert.equal(forbiddenMark.status, 404);
});

test("admin claim review is role-checked and competing owner decisions cannot both win", async () => {
  const duplicateItemId = new ObjectId();
  db.collection("items").documents.push({
    _id: duplicateItemId,
    name: "Yellow folder",
    reporterEmail: "owner@example.edu",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });
  const duplicateAttempts = await Promise.all([
    call("/api/v1/claims", {
      email: "claimant@example.edu",
      method: "POST",
      body: { itemId: duplicateItemId.toHexString(), message: "I recognize the folder." },
    }),
    call("/api/v1/claims", {
      email: "claimant@example.edu",
      method: "POST",
      body: { itemId: duplicateItemId.toHexString(), message: "I can describe the folder." },
    }),
  ]);
  assert.equal(duplicateAttempts.filter((attempt) => attempt.status === 201).length, 1);
  assert.equal(duplicateAttempts.filter((attempt) => attempt.status === 409).length, 1);

  const adminItemId = new ObjectId();
  db.collection("items").documents.push({
    _id: adminItemId,
    name: "Green bottle",
    reporterEmail: "owner@example.edu",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });
  const created = await call("/api/v1/claims", {
    email: "claimant@example.edu",
    method: "POST",
    body: { itemId: adminItemId.toHexString(), message: "I can identify it." },
  });
  const forgedAdmin = await call(`/api/v1/admin/claims/${created.body.claim._id}`, {
    email: "claimant@example.edu",
    method: "PATCH",
    body: { status: "Approved", adminNote: "Spoofed.", role: "admin" },
  });
  assert.equal(forgedAdmin.status, 403);

  const reviewed = await call(`/api/v1/admin/claims/${created.body.claim._id}`, {
    email: "admin@example.edu",
    method: "PATCH",
    body: { status: "Approved", adminNote: "Verified." },
  });
  assert.equal(reviewed.status, 200);
  assert.equal(reviewed.body.claim.adminNote, "Verified.");

  const raceItemId = new ObjectId();
  db.collection("items").documents.push({
    _id: raceItemId,
    name: "Red umbrella",
    reporterEmail: "owner@example.edu",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });
  const raceClaim = await call("/api/v1/claims", {
    email: "outsider@example.edu",
    method: "POST",
    body: { itemId: raceItemId.toHexString(), message: "This umbrella is mine." },
  });
  const outcomes = await Promise.all([
    call(`/api/v1/claims/${raceClaim.body.claim._id}/status`, {
      email: "owner@example.edu",
      method: "PATCH",
      body: { status: "Approved" },
    }),
    call(`/api/v1/claims/${raceClaim.body.claim._id}/status`, {
      email: "owner@example.edu",
      method: "PATCH",
      body: { status: "Rejected" },
    }),
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 200).length, 1);
  assert.ok(outcomes.every((outcome) => [200, 403, 409].includes(outcome.status)));
});

test("admin report review is authorized and creates a cloud notification", async () => {
  const pendingId = new ObjectId();
  db.collection("items").documents.push({
    _id: pendingId,
    type: "FOUND",
    name: "Black wallet",
    category: "Accessories",
    description: "Found outside the hall.",
    reportDate: "2026-12-01",
    location: "Hall",
    reporterEmail: "owner@example.edu",
    reporterName: "Owner",
    status: "Pending",
    reviewStatus: "Pending",
    createdAt: new Date(),
  });
  const forbidden = await call(`/api/v1/admin/items/${pendingId.toHexString()}/review`, {
    email: "owner@example.edu",
    method: "PATCH",
    body: { reviewStatus: "Approved" },
  });
  assert.equal(forbidden.status, 403);

  const approved = await call(`/api/v1/admin/items/${pendingId.toHexString()}/review`, {
    email: "admin@example.edu",
    method: "PATCH",
    body: { reviewStatus: "Approved" },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.item.reviewStatus, "Approved");
  const savedNotifications = db.collection("notifications").documents;
  assert.equal(savedNotifications[savedNotifications.length - 1].userEmail,
    "owner@example.edu");

  const repeated = await call(`/api/v1/admin/items/${pendingId.toHexString()}/review`, {
    email: "admin@example.edu",
    method: "PATCH",
    body: { reviewStatus: "Rejected" },
  });
  assert.equal(repeated.status, 409);
});

test("admin item status and deletion update cloud state and publish deletion tombstones", async () => {
  const statusId = new ObjectId();
  db.collection("items").documents.push({
    _id: statusId,
    type: "FOUND",
    name: "Status test item",
    category: "Other",
    description: "Test resolving this report.",
    reportDate: "2026-12-01",
    location: "Hall",
    reporterEmail: "owner@example.edu",
    reporterName: "Owner",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });
  const forbiddenStatus = await call(`/api/v1/admin/items/${statusId.toHexString()}/status`, {
    email: "owner@example.edu",
    method: "PATCH",
    body: { status: "Resolved" },
  });
  assert.equal(forbiddenStatus.status, 403);
  const resolved = await call(`/api/v1/admin/items/${statusId.toHexString()}/status`, {
    email: "admin@example.edu",
    method: "PATCH",
    body: { status: "Resolved" },
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.item.status, "Resolved");

  const deleteId = new ObjectId();
  db.collection("items").documents.push({
    _id: deleteId,
    type: "FOUND",
    name: "Delete test item",
    category: "Other",
    description: "Test removing this report globally.",
    reportDate: "2026-12-01",
    location: "Hall",
    reporterEmail: "owner@example.edu",
    reporterName: "Owner",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });
  db.collection("claims").documents.push({
    _id: new ObjectId(), itemId: deleteId, claimantEmail: "claimant@example.edu",
    message: "I can identify it.", status: "Pending", createdAt: new Date(),
  });
  const linkedMessageId = new ObjectId();
  db.collection("messages").documents.push({
    _id: linkedMessageId, itemId: deleteId, senderEmail: "claimant@example.edu",
    recipientEmail: "owner@example.edu", message: "About the item.", createdAt: new Date(),
  });
  const linkedNotificationId = new ObjectId();
  db.collection("notifications").documents.push({
    _id: linkedNotificationId, itemId: deleteId, userEmail: "owner@example.edu",
    title: "Test", message: "Test notification.", isRead: false, createdAt: new Date(),
  });

  const forbiddenDelete = await call(`/api/v1/admin/items/${deleteId.toHexString()}`, {
    email: "owner@example.edu",
    method: "DELETE",
  });
  assert.equal(forbiddenDelete.status, 403);
  const deleted = await call(`/api/v1/admin/items/${deleteId.toHexString()}`, {
    email: "admin@example.edu",
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.ok(deleted.body.item.deletedAt);
  assert.equal(deleted.body.item.reviewStatus, "Rejected");
  assert.equal(db.collection("claims").documents.some((claim) =>
    claim.itemId?.equals(deleteId)), false);
  assert.equal(db.collection("messages").documents.find((message) =>
    message._id.equals(linkedMessageId))?.itemId, null);
  assert.equal(db.collection("notifications").documents.find((entry) =>
    entry._id.equals(linkedNotificationId))?.itemId, null);

  const publicFeed = await call("/api/v1/items", { authenticated: false });
  assert.equal(publicFeed.body.items.some((item) => item._id === deleteId.toHexString()), false);
  assert.ok(publicFeed.body.deletedItemIds.includes(deleteId.toHexString()));
  const synced = await call("/api/v1/sync", { email: "claimant@example.edu" });
  assert.ok(synced.body.deletedItemIds.includes(deleteId.toHexString()));
});

test("item owners can delete cloud reports and the deletion persists across sync", async () => {
  const deleteId = new ObjectId();
  db.collection("items").documents.push({
    _id: deleteId,
    type: "FOUND",
    name: "Owner delete test item",
    category: "Other",
    description: "Test owner deletion across devices.",
    reportDate: "2026-12-01",
    location: "Hall",
    reporterEmail: "owner@example.edu",
    reporterName: "Owner",
    status: "Pending",
    reviewStatus: "Approved",
    createdAt: new Date(),
  });

  const forbidden = await call(`/api/v1/items/${deleteId.toHexString()}`, {
    email: "claimant@example.edu",
    method: "DELETE",
  });
  assert.equal(forbidden.status, 404);
  assert.equal(db.collection("items").documents.find((item) =>
    item._id.equals(deleteId))?.deletedAt, undefined);

  const deleted = await call(`/api/v1/items/${deleteId.toHexString()}`, {
    email: "owner@example.edu",
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.ok(deleted.body.item.deletedAt);

  const repeated = await call(`/api/v1/items/${deleteId.toHexString()}`, {
    email: "owner@example.edu",
    method: "DELETE",
  });
  assert.equal(repeated.status, 404);

  const publicFeed = await call("/api/v1/items", { authenticated: false });
  assert.equal(publicFeed.body.items.some((item) => item._id === deleteId.toHexString()), false);
  assert.ok(publicFeed.body.deletedItemIds.includes(deleteId.toHexString()));

  const synced = await call("/api/v1/sync", { email: "owner@example.edu" });
  assert.equal(synced.body.items.some((item) => item._id === deleteId.toHexString()), false);
  assert.ok(synced.body.deletedItemIds.includes(deleteId.toHexString()));
});

test("sync emits Android-compatible ISO/ObjectId records and grants admins complete visibility", async () => {
  const studentSync = await call("/api/v1/sync", { email: "claimant@example.edu" });
  assert.equal(studentSync.status, 200);
  assert.ok(studentSync.body.items.every((item) => typeof item._id === "string"));
  assert.ok(studentSync.body.items.every((item) => typeof item.createdAt === "string"));
  assert.ok(studentSync.body.claims.every((claim) => typeof claim.itemId === "string"));
  assert.ok(studentSync.body.messages.every((message) =>
    message.itemId === null || typeof message.itemId === "string"));
  assert.ok(studentSync.body.notifications.every((notification) =>
    notification.userEmail === "claimant@example.edu"));
  assert.ok(studentSync.body.feedback.every((feedback) =>
    feedback.userEmail === "claimant@example.edu"));

  const secondSystemMessage = await call("/api/v1/messages", {
    email: "owner@example.edu",
    method: "POST",
    body: { recipientEmail: "admin@example.edu", message: "Another account request." },
  });
  assert.equal(secondSystemMessage.status, 201);
  const adminSync = await call("/api/v1/sync", { email: "admin@example.edu" });
  assert.equal(adminSync.status, 200);
  assert.equal(adminSync.body.items.length,
    db.collection("items").documents.filter((item) => !item.deletedAt).length);
  assert.equal(adminSync.body.claims.length, db.collection("claims").documents.length);
  assert.ok(adminSync.body.messages.length > studentSync.body.messages.length);
  assert.equal(adminSync.body.feedback.length, 1);
});
