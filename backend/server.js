import bcrypt from "bcryptjs";
import { createHash } from "node:crypto";
import dotenv from "dotenv";
import express from "express";
import jwt from "jsonwebtoken";
import { GridFSBucket, MongoClient, ObjectId } from "mongodb";
import { pathToFileURL } from "node:url";

const port = Number(process.env.PORT || 3000);

function respondError(response, status, message) {
  response.status(status).json({ error: message });
}

function isEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function validText(value, minLength = 1, maxLength = 2000) {
  return typeof value === "string"
    && value.trim().length >= minLength
    && value.trim().length <= maxLength;
}

function validClientId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

function objectId(value) {
  return typeof value === "string" && ObjectId.isValid(value)
    ? new ObjectId(value) : null;
}

function mediaReference(value) {
  if (typeof value !== "string") return { isMedia: false, id: null };
  let pathname = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      pathname = new URL(value).pathname;
    } catch {
      return { isMedia: false, id: null };
    }
  }
  const match = pathname.match(/^\/api\/v1\/media\/([^/]+)$/);
  return match
    ? { isMedia: true, id: objectId(match[1]) }
    : { isMedia: false, id: null };
}

function isoDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeItem(item) {
  return {
  ...item,
    _id: item._id.toString(),
    createdAt: isoDate(item.createdAt),
    ...(item.updatedAt ? { updatedAt: isoDate(item.updatedAt) } : {}),
  };
}

function publicItem(item) {
  const safeItem = { ...item };
  delete safeItem.reporterEmail;
  delete safeItem.contactPhone;
  delete safeItem.ownershipProof;
  delete safeItem.findingEvidence;
  delete safeItem.clientId;
  safeItem.reporterName = "LostLink member";
  return serializeItem(safeItem);
}

function sharedItem(item) {
  const safeItem = { ...item };
  delete safeItem.ownershipProof;
  delete safeItem.findingEvidence;
  delete safeItem.clientId;
  return serializeItem(safeItem);
}

function privateItem(item) {
  const safeItem = { ...item };
  delete safeItem.clientId;
  return serializeItem(safeItem);
}

function publicClaim(claim) {
  return {
    _id: claim._id.toString(),
    itemId: claim.itemId?.toString() || null,
    claimantEmail: claim.claimantEmail,
    message: claim.message,
    adminNote: claim.adminNote ?? null,
    status: claim.status,
    createdAt: isoDate(claim.createdAt),
  };
}

function publicMessage(message) {
  return {
    _id: message._id.toString(),
    itemId: message.itemId?.toString() || null,
    senderEmail: message.senderEmail,
    recipientEmail: message.recipientEmail,
    message: message.message,
    createdAt: isoDate(message.createdAt),
  };
}

function publicNotification(notification) {
  return {
    _id: notification._id.toString(),
    userEmail: notification.userEmail,
    title: notification.title,
    message: notification.message,
    itemId: notification.itemId?.toString() || null,
    isRead: notification.isRead === true,
    createdAt: isoDate(notification.createdAt),
  };
}

function publicFeedback(feedback) {
  return {
    _id: feedback._id.toString(),
    userEmail: feedback.userEmail,
    name: feedback.name,
    email: feedback.email,
    message: feedback.message,
    adminReply: feedback.adminReply ?? null,
    createdAt: isoDate(feedback.createdAt),
  };
}

export function createApp(database, jwtSecret) {
  if (!database || typeof database.collection !== "function") {
    throw new TypeError("A MongoDB database is required.");
  }
  if (typeof jwtSecret !== "string" || jwtSecret.length < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 characters.");
  }
  const users = database.collection("users");
  const items = database.collection("items");
  const claimsCollection = database.collection("claims");
  const messagesCollection = database.collection("messages");
  const notificationsCollection = database.collection("notifications");
  const feedbackCollection = database.collection("feedback");
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  function issueToken(user) {
    return jwt.sign({ sub: user._id.toString() }, jwtSecret, { expiresIn: "12h" });
}

  async function authenticate(request, response, next) {
    const header = request.get("authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return respondError(response, 401, "Authentication required.");
    try {
      const tokenClaims = jwt.verify(match[1], jwtSecret);
      const userId = objectId(tokenClaims.sub);
      if (!userId) return respondError(response, 401, "Session is invalid or expired.");
      const user = await users.findOne({ _id: userId });
      if (!user) return respondError(response, 401, "Account is unavailable.");
      request.user = user;
      next();
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError || error instanceof TypeError) {
        return respondError(response, 401, "Session is invalid or expired.");
      }
      next(error);
    }
  }

  async function optionalUser(request) {
    const header = request.get("authorization") || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    try {
      const tokenClaims = jwt.verify(match[1], jwtSecret);
      const userId = objectId(tokenClaims.sub);
      return userId ? await users.findOne({ _id: userId }) : null;
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError || error instanceof TypeError) return null;
      throw error;
    }
  }

async function softDeleteItem(id, reporterEmail) {
  const filter = { _id: id, deletedAt: { $exists: false } };
  if (reporterEmail) filter.reporterEmail = reporterEmail;

  const item = await items.findOne(filter);
  if (!item) return { status: "not_found" };

  const deletedAt = new Date();
  const deleted = await withTransaction(database, async (session) => {
    const options = session ? { session } : {};
    await claimsCollection.deleteMany({ itemId: id }, options);
    await messagesCollection.updateMany(
      { itemId: id }, { $set: { itemId: null } }, options,
    );
    await notificationsCollection.updateMany(
      { itemId: id }, { $set: { itemId: null } }, options,
    );
    return items.updateOne(filter, {
      $set: { deletedAt, reviewStatus: "Rejected", updatedAt: deletedAt },
    }, options);
  });
  if (deleted.matchedCount !== 1) return { status: "conflict" };

  return {
    status: "deleted",
    item: await items.findOne({ _id: id }),
  };
}

function publicUser(user) {
  return {
    email: user.email,
    name: user.name,
    username: user.username,
    mobile: user.mobile,
    address: user.address,
    role: user.role,
  };
}

function configuredAdminEmails() {
  return new Set((process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean));
}

function requireAdmin(request, response, next) {
  if (request.user.role !== "admin") {
    return respondError(response, 403, "Administrator access is required.");
  }
  next();
}

async function createNotification(collection, userEmail, title, message, itemId = null) {
  const notification = {
    userEmail,
    title,
    message,
    itemId: itemId || null,
    isRead: false,
    createdAt: new Date(),
  };
  const result = await collection.insertOne(notification);
  return { ...notification, _id: result.insertedId };
}

async function mediaBelongsToUser(database, uri, userEmail) {
  const reference = mediaReference(uri);
  if (!reference.isMedia) return true;
  if (!reference.id) return false;
  const mediaFile = await database.collection("media.files").findOne({
    _id: reference.id,
  });
  return mediaFile?.metadata?.ownerEmail === userEmail;
}

async function withTransaction(database, work) {
  const session = database.client?.startSession?.();
  if (!session) return work(undefined);
  try {
    return await session.withTransaction(() => work(session));
  } finally {
    await session.endSession();
  }
}

app.get("/health", async (request, response, next) => {
  try {
    await database.command({ ping: 1 });
    response.json({ status: "ok", database: "connected" });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/auth/register", async (request, response, next) => {
  try {
    const { name, email, password, username, mobile, address } = request.body || {};
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (typeof name !== "string" || name.trim().length < 2
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)
        || typeof password !== "string" || password.length < 8
        || !/[A-Z]/.test(password) || !/[a-z]/.test(password)
        || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)
        || typeof username !== "string" || !/^[A-Za-z0-9_]{3,30}$/.test(username.trim())
        || typeof mobile !== "string" || !/^[0-9]{10}$/.test(mobile.trim())
        || typeof address !== "string" || !address.trim()) {
      return respondError(response, 400, "Registration details are invalid.");
    }
    if (await users.findOne({ username: username.trim() })) {
      return respondError(response, 409, "An account already uses this username.");
    }
    const user = {
      email: normalizedEmail,
      name: name.trim(),
      username: username.trim(),
      mobile: mobile.trim(),
      address: address.trim(),
      passwordHash: await bcrypt.hash(password, 12),
      role: configuredAdminEmails().has(normalizedEmail) ? "admin" : "student",
      createdAt: new Date(),
    };
    const savedUser = await users.insertOne(user);
    user._id = savedUser.insertedId;
    response.status(201).json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    if (error && error.code === 11000) {
      return respondError(response, 409, "An account already uses this email.");
    }
    next(error);
  }
});

app.post("/api/v1/auth/login", async (request, response, next) => {
  try {
    const email = typeof request.body?.email === "string"
      ? request.body.email.trim().toLowerCase() : "";
    const password = typeof request.body?.password === "string" ? request.body.password : "";
    const user = await users.findOne({ email });
    if (!user || !await bcrypt.compare(password, user.passwordHash)) {
      return respondError(response, 401, "Email or password is incorrect.");
    }
    response.json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/profile", authenticate, (request, response) => {
  response.json({ user: publicUser(request.user) });
});

app.patch("/api/v1/profile", authenticate, async (request, response, next) => {
  try {
    const body = request.body || {};
    const allowed = new Set(["name", "username", "mobile", "address"]);
    const keys = Object.keys(body);
    if (!keys.length || keys.some((key) => !allowed.has(key))) {
      return respondError(response, 400, "Profile fields are invalid.");
    }
    const fields = {};
    if ("name" in body) {
      if (!validText(body.name, 2, 100)) return respondError(response, 400, "Profile fields are invalid.");
      fields.name = body.name.trim();
    }
    if ("username" in body) {
      if (typeof body.username !== "string" || !/^[A-Za-z0-9_]{3,30}$/.test(body.username.trim())) {
        return respondError(response, 400, "Profile fields are invalid.");
      }
      const existingUsername = await users.findOne({
        username: body.username.trim(),
        _id: { $ne: request.user._id },
      });
      if (existingUsername) {
        return respondError(response, 409, "An account already uses this username.");
      }
      fields.username = body.username.trim();
    }
    if ("mobile" in body) {
      if (typeof body.mobile !== "string" || !/^[0-9]{10}$/.test(body.mobile.trim())) {
        return respondError(response, 400, "Profile fields are invalid.");
      }
      fields.mobile = body.mobile.trim();
    }
    if ("address" in body) {
      if (!validText(body.address, 1, 300)) return respondError(response, 400, "Profile fields are invalid.");
      fields.address = body.address.trim();
    }
    const updated = await users.findOneAndUpdate(
      { _id: request.user._id },
      { $set: { ...fields, updatedAt: new Date() } },
      { returnDocument: "after" },
    );
    const user = updated?.value || updated;
    if (!user) return respondError(response, 404, "Account is unavailable.");
    response.json({ user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/profile/password", authenticate, async (request, response, next) => {
  try {
    const { currentPassword, newPassword } = request.body || {};
    if (typeof currentPassword !== "string" || typeof newPassword !== "string"
        || newPassword.length < 8 || !/[A-Z]/.test(newPassword)
        || !/[a-z]/.test(newPassword) || !/[0-9]/.test(newPassword)
        || !/[^A-Za-z0-9]/.test(newPassword)) {
      return respondError(response, 400, "Password details are invalid.");
    }
    if (!await bcrypt.compare(currentPassword, request.user.passwordHash)) {
      return respondError(response, 401, "Current password is incorrect.");
    }
    const passwordHash = await bcrypt.hash(newPassword, 12);
    await users.updateOne(
      { _id: request.user._id },
      { $set: { passwordHash, updatedAt: new Date() } },
    );
    response.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/sync", authenticate, async (request, response, next) => {
  try {
    const email = request.user.email;
    const isAdmin = request.user.role === "admin";
    const ownItems = isAdmin ? [] : await items.find(
      { reporterEmail: email }, { projection: { _id: 1 } },
    ).toArray();
    const itemIds = ownItems.map((item) => item._id);
    const [sharedItems, claims, messages, notifications, feedback, deletedItems] = await Promise.all([
      items.find(isAdmin ? { deletedAt: { $exists: false } } : {
        $and: [
          { deletedAt: { $exists: false } },
          { $or: [{ reviewStatus: "Approved" }, { reporterEmail: email }] },
        ],
      }).sort({ createdAt: -1 }).limit(500).toArray(),
      claimsCollection.find(isAdmin ? {} : {
        $or: [{ claimantEmail: email }, { itemId: { $in: itemIds } }],
      }).sort({ createdAt: -1 }).limit(1000).toArray(),
      messagesCollection.find(isAdmin ? {} : {
        $or: [{ senderEmail: email }, { recipientEmail: email }],
      }).sort({ createdAt: 1 }).limit(1000).toArray(),
      notificationsCollection.find(isAdmin ? {} : { userEmail: email })
        .sort({ createdAt: -1 }).limit(500).toArray(),
      feedbackCollection.find(isAdmin ? {} : { userEmail: email })
        .sort({ createdAt: -1 }).limit(200).toArray(),
      items.find({ deletedAt: { $exists: true } }, { projection: { _id: 1 } }).toArray(),
    ]);
    response.json({
      user: publicUser(request.user),
      items: sharedItems.map((item) => {
        if (isAdmin || item.reporterEmail === email) return privateItem(item);
        return sharedItem(item);
      }),
      claims: claims.map(publicClaim),
      messages: messages.map(publicMessage),
      notifications: notifications.map(publicNotification),
      feedback: feedback.map(publicFeedback),
      deletedItemIds: deletedItems.map((item) => item._id.toString()),
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/claims", authenticate, async (request, response, next) => {
  try {
    let filter = {};
    if (request.user.role !== "admin") {
      const ownedItems = await items.find(
        { reporterEmail: request.user.email }, { projection: { _id: 1 } },
      ).toArray();
      filter = {
        $or: [
          { claimantEmail: request.user.email },
          { itemId: { $in: ownedItems.map((item) => item._id) } },
        ],
      };
    }
    const records = await claimsCollection.find(filter)
      .sort({ createdAt: -1 }).limit(1000).toArray();
    response.json({ claims: records.map(publicClaim) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/claims", authenticate, async (request, response, next) => {
  try {
    const body = request.body || {};
    const itemObjectId = objectId(body.itemId);
    if (!itemObjectId || !validText(body.message, 8, 2000)
        || (body.clientId !== undefined && !validClientId(body.clientId))) {
      return respondError(response, 400, "Claim details are invalid.");
    }
    if (body.clientId) {
      const previous = await claimsCollection.findOne({
        claimantEmail: request.user.email,
        clientId: body.clientId,
      });
      if (previous) return response.json({ claim: publicClaim(previous) });
    }
    const item = await items.findOne({ _id: itemObjectId });
    if (!item || item.reviewStatus !== "Approved") {
      return respondError(response, 404, "The item is not available for claims.");
    }
    if (item.reporterEmail === request.user.email) {
      return respondError(response, 403, "You cannot claim your own item.");
    }
    if (item.status === "Resolved") {
      return respondError(response, 409, "The item has already been resolved.");
    }
    const activeClaim = await claimsCollection.findOne({
      itemId: itemObjectId,
      claimantEmail: request.user.email,
      status: { $in: ["Pending", "Approved"] },
    });
    if (activeClaim) return respondError(response, 409, "An active claim already exists for this item.");
    const claim = {
      itemId: itemObjectId,
      claimantEmail: request.user.email,
      message: body.message.trim(),
      adminNote: null,
      status: "Pending",
      createdAt: new Date(),
      ...(body.clientId ? { clientId: body.clientId } : {}),
    };
    try {
      await claimsCollection.insertOne(claim);
    } catch (error) {
      if (error?.code === 11000) {
        if (body.clientId) {
          const previous = await claimsCollection.findOne({
            claimantEmail: request.user.email,
            clientId: body.clientId,
          });
          if (previous) return response.json({ claim: publicClaim(previous) });
        }
        return respondError(response, 409, "An active claim already exists for this item.");
      }
      throw error;
    }
    await createNotification(
      notificationsCollection,
      item.reporterEmail,
      "New claim request",
      `${request.user.name} is interested in "${item.name}".`,
      itemObjectId,
    );
    const saved = await claimsCollection.findOne(claim);
    response.status(201).json({ claim: publicClaim(saved) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/v1/claims/:id/status", authenticate, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    const { status } = request.body || {};
    if (!id || !["Approved", "Rejected", "Resolved"].includes(status)) {
      return respondError(response, 400, "Claim update is invalid.");
    }
    const claim = await claimsCollection.findOne({ _id: id });
    if (!claim) return respondError(response, 404, "Claim was not found.");
    const item = await items.findOne({ _id: claim.itemId });
    if (!item) return respondError(response, 404, "The claimed item was not found.");
    if (status === "Approved" && item.status === "Resolved") {
      return respondError(response, 409, "Resolved items cannot receive another approved claim.");
    }
    const isOwner = item.reporterEmail === request.user.email;
    const isClaimant = claim.claimantEmail === request.user.email;
    const canApproveOrReject = isOwner && claim.status === "Pending"
      && (status === "Approved" || status === "Rejected");
    const canResolve = (isOwner || isClaimant)
      && claim.status === "Approved" && status === "Resolved";
    if (!canApproveOrReject && !canResolve) {
      return respondError(response, 403, "You cannot make this claim update.");
    }
    if (status === "Approved") {
      const otherApproved = await claimsCollection.findOne({
        itemId: claim.itemId,
        status: "Approved",
        _id: { $ne: claim._id },
      });
      if (otherApproved) return respondError(response, 409, "Another claim is already approved.");
    }
    let changed;
    if (status === "Resolved" || status === "Approved") {
      try {
        await withTransaction(database, async (session) => {
          const itemUpdate = await items.updateOne(
            status === "Approved"
              ? { _id: claim.itemId, status: { $ne: "Resolved" } }
              : { _id: claim.itemId },
            { $set: { ...(status === "Resolved" ? { status: "Resolved" } : {}), updatedAt: new Date() } },
            session ? { session } : undefined,
          );
          if (itemUpdate.matchedCount !== 1) {
            const itemState = new Error("Claim item is unavailable or resolved.");
            itemState.code = status === "Approved" ? "CLAIM_ITEM_RESOLVED" : "CLAIM_ITEM_MISSING";
            throw itemState;
          }
          if (status === "Approved" && await claimsCollection.findOne({
            itemId: claim.itemId,
            status: "Approved",
            _id: { $ne: claim._id },
          }, session ? { session } : undefined)) {
            const existingApproval = new Error("Another claim is already approved.");
            existingApproval.code = "CLAIM_ALREADY_APPROVED";
            throw existingApproval;
          }
          changed = await claimsCollection.updateOne(
            { _id: claim._id, status: claim.status },
            { $set: { status, updatedAt: new Date() } },
            session ? { session } : undefined,
          );
          if (changed.matchedCount !== 1) {
            const conflict = new Error("Claim status changed.");
            conflict.code = "CLAIM_CONFLICT";
            throw conflict;
          }
        });
      } catch (error) {
        if (error?.code === "CLAIM_ALREADY_APPROVED") {
          return respondError(response, 409, "Another claim is already approved.");
        }
        if (error?.code === "CLAIM_ITEM_RESOLVED") {
          return respondError(response, 409, "Resolved items cannot receive another approved claim.");
        }
        if (error?.code === "CLAIM_CONFLICT") {
          return respondError(response, 409, "The claim changed; refresh and try again.");
        }
        if (error?.code === "CLAIM_ITEM_MISSING") {
          return respondError(response, 404, "The claimed item was not found.");
        }
        throw error;
      }
    } else {
      changed = await claimsCollection.updateOne(
        { _id: claim._id, status: claim.status },
        { $set: { status, updatedAt: new Date() } },
      );
    }
    if (changed.matchedCount !== 1) {
      return respondError(response, 409, "The claim changed; refresh and try again.");
    }
    if (status === "Approved") {
      const pending = await claimsCollection.find({
        itemId: claim.itemId,
        status: "Pending",
        _id: { $ne: claim._id },
      }).toArray();
      await claimsCollection.updateMany(
        { itemId: claim.itemId, status: "Pending", _id: { $ne: claim._id } },
        { $set: { status: "Rejected", updatedAt: new Date() } },
      );
      await Promise.all(pending.map((other) => createNotification(
        notificationsCollection,
        other.claimantEmail,
        "Claim update",
        `Another request was approved for "${item.name}".`,
        claim.itemId,
      )));
    }
    const otherEmail = isOwner ? claim.claimantEmail : item.reporterEmail;
    await createNotification(
      notificationsCollection,
      otherEmail,
      status === "Resolved" ? "Item marked resolved" : "Claim update",
      `Update for "${item.name}": ${status}.`,
      claim.itemId,
    );
    const updatedClaim = await claimsCollection.findOne({ _id: claim._id });
    response.json({ claim: publicClaim(updatedClaim) });
  } catch (error) {
    if (error?.code === 11000) return respondError(response, 409, "Another claim is already approved.");
    next(error);
  }
});

app.patch("/api/v1/admin/claims/:id", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    const { status, adminNote = "" } = request.body || {};
    if (!id || !["Approved", "Rejected"].includes(status)
        || typeof adminNote !== "string" || adminNote.trim().length > 1000) {
      return respondError(response, 400, "Claim review is invalid.");
    }
    const claim = await claimsCollection.findOne({ _id: id, status: "Pending" });
    if (!claim) return respondError(response, 404, "Pending claim was not found.");
    const item = await items.findOne({ _id: claim.itemId });
    if (!item) return respondError(response, 404, "The claimed item was not found.");
    if (status === "Approved" && item.status === "Resolved") {
      return respondError(response, 409, "Resolved items cannot receive another approved claim.");
    }
    if (status === "Approved" && await claimsCollection.findOne({
      itemId: claim.itemId,
      status: "Approved",
      _id: { $ne: claim._id },
    })) {
      return respondError(response, 409, "Another claim is already approved.");
    }
    let changed;
    if (status === "Approved") {
      try {
        await withTransaction(database, async (session) => {
          const itemUpdate = await items.updateOne(
            { _id: claim.itemId, status: { $ne: "Resolved" } },
            { $set: { updatedAt: new Date() } },
            session ? { session } : undefined,
          );
          if (itemUpdate.matchedCount !== 1) {
            const itemState = new Error("Claim item is unavailable or resolved.");
            itemState.code = "CLAIM_ITEM_RESOLVED";
            throw itemState;
          }
          if (await claimsCollection.findOne({
            itemId: claim.itemId,
            status: "Approved",
            _id: { $ne: claim._id },
          }, session ? { session } : undefined)) {
            const existingApproval = new Error("Another claim is already approved.");
            existingApproval.code = "CLAIM_ALREADY_APPROVED";
            throw existingApproval;
          }
          changed = await claimsCollection.updateOne(
            { _id: claim._id, status: "Pending" },
            { $set: { status, adminNote: adminNote.trim() || null, updatedAt: new Date() } },
            session ? { session } : undefined,
          );
          if (changed.matchedCount !== 1) {
            const conflict = new Error("Claim status changed.");
            conflict.code = "CLAIM_CONFLICT";
            throw conflict;
          }
        });
      } catch (error) {
        if (error?.code === "CLAIM_ALREADY_APPROVED") {
          return respondError(response, 409, "Another claim is already approved.");
        }
        if (error?.code === "CLAIM_ITEM_RESOLVED") {
          return respondError(response, 409, "Resolved items cannot receive another approved claim.");
        }
        if (error?.code === "CLAIM_CONFLICT") {
          return respondError(response, 409, "The claim changed; refresh and try again.");
        }
        throw error;
      }
    } else {
      changed = await claimsCollection.updateOne(
        { _id: claim._id, status: "Pending" },
        { $set: { status, adminNote: adminNote.trim() || null, updatedAt: new Date() } },
      );
    }
    if (changed.matchedCount !== 1) {
      return respondError(response, 409, "The claim changed; refresh and try again.");
    }
    if (status === "Approved") {
      const pending = await claimsCollection.find({
        itemId: claim.itemId,
        status: "Pending",
        _id: { $ne: claim._id },
      }).toArray();
      await claimsCollection.updateMany(
        { itemId: claim.itemId, status: "Pending", _id: { $ne: claim._id } },
        { $set: { status: "Rejected", updatedAt: new Date() } },
      );
      await Promise.all(pending.map((other) => createNotification(
        notificationsCollection,
        other.claimantEmail,
        "Claim update",
        `Another request was approved for "${item.name}".`,
        claim.itemId,
      )));
    }
    const detail = `Admin reviewed your claim for "${item.name}": ${status}`
      + (adminNote.trim() ? `. Note: ${adminNote.trim()}` : ".");
    await Promise.all([claim.claimantEmail, item.reporterEmail].map((email) =>
      createNotification(notificationsCollection, email, "Claim reviewed", detail, claim.itemId)));
    response.json({ claim: publicClaim(await claimsCollection.findOne({ _id: claim._id })) });
  } catch (error) {
    if (error?.code === 11000) return respondError(response, 409, "Another claim is already approved.");
    next(error);
  }
});

app.patch("/api/v1/admin/items/:id/review", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    const { reviewStatus } = request.body || {};
    if (!id || !["Approved", "Rejected"].includes(reviewStatus)) {
      return respondError(response, 400, "Report review is invalid.");
    }
    const item = await items.findOne({ _id: id });
    if (!item) return respondError(response, 404, "Report was not found.");
    if (item.reviewStatus !== "Pending") {
      return respondError(response, 409, "This report has already been reviewed.");
    }
    const changed = await items.updateOne(
      { _id: id, reviewStatus: "Pending" },
      { $set: { reviewStatus, updatedAt: new Date() } },
    );
    if (changed.matchedCount !== 1) {
      return respondError(response, 409, "This report has already been reviewed.");
    }
    await createNotification(
      notificationsCollection,
      item.reporterEmail,
      reviewStatus === "Approved" ? "Report approved" : "Report needs changes",
      `Your report "${item.name}" was ${reviewStatus.toLowerCase()} by a campus administrator.`,
      id,
    );
    response.json({
      item: privateItem(await items.findOne({ _id: id })),
    });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/v1/admin/items/:id/status", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    const { status } = request.body || {};
    if (!id || !["Pending", "Resolved"].includes(status)) {
      return respondError(response, 400, "Report status is invalid.");
    }
    const changed = await items.updateOne({
      _id: id,
      reviewStatus: "Approved",
      deletedAt: { $exists: false },
    }, { $set: { status, updatedAt: new Date() } });
    if (changed.matchedCount !== 1) {
      const existing = await items.findOne({ _id: id, deletedAt: { $exists: false } });
      return respondError(response, existing ? 409 : 404,
        existing ? "Only approved reports can be resolved." : "Report was not found.");
    }
    response.json({ item: privateItem(await items.findOne({ _id: id })) });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/v1/admin/items/:id", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    if (!id) return respondError(response, 400, "Report identifier is invalid.");
    const result = await softDeleteItem(id);
    if (result.status === "not_found") {
      return respondError(response, 404, "Report was not found.");
    }
    if (result.status === "conflict") {
      return respondError(response, 409, "The report changed; refresh and try again.");
    }
    response.json({ item: privateItem(result.item) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/messages", authenticate, async (request, response, next) => {
  try {
    const filter = request.user.role === "admin" ? {} : {
      $or: [
        { senderEmail: request.user.email },
        { recipientEmail: request.user.email },
      ],
    };
    const records = await messagesCollection.find(filter)
      .sort({ createdAt: 1 }).limit(2000).toArray();
    response.json({ messages: records.map(publicMessage) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/messages/contacts", authenticate, async (request, response, next) => {
  try {
    const role = request.user.role === "admin" ? "student" : "admin";
    const contacts = await users.find(
      { role },
      { projection: { email: 1, name: 1 } },
    ).sort({ name: 1 }).limit(500).toArray();
    response.json({
      contacts: contacts.map(({ email, name }) => ({ email, name })),
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/messages", authenticate, async (request, response, next) => {
  try {
    const body = request.body || {};
    const recipientEmail = typeof body.recipientEmail === "string"
      ? body.recipientEmail.trim().toLowerCase() : "";
    if (!isEmail(recipientEmail) || recipientEmail === request.user.email
        || !validText(body.message, 1, 2000)
        || (body.clientId !== undefined && !validClientId(body.clientId))) {
      return respondError(response, 400, "Message details are invalid.");
    }
    if (body.clientId) {
      const previous = await messagesCollection.findOne({
        senderEmail: request.user.email,
        clientId: body.clientId,
      });
      if (previous) return response.json({ message: publicMessage(previous) });
    }
    const recipient = await users.findOne({ email: recipientEmail });
    if (!recipient) return respondError(response, 404, "Recipient account was not found.");
    let itemId = null;
    if (body.itemId !== undefined && body.itemId !== null) {
      itemId = objectId(body.itemId);
      if (!itemId) return respondError(response, 400, "Item identifier is invalid.");
      const item = await items.findOne({ _id: itemId });
      if (!item) return respondError(response, 404, "Item was not found.");
      const senderIsOwner = item.reporterEmail === request.user.email;
      const recipientIsOwner = item.reporterEmail === recipientEmail;
      if (!senderIsOwner && !recipientIsOwner) {
        return respondError(response, 403, "Messages must involve the item owner.");
      }
    } else {
      const senderIsAdmin = request.user.role === "admin";
      const recipientIsAdmin = recipient.role === "admin";
      if (senderIsAdmin === recipientIsAdmin) {
        return respondError(response, 403, "System messages must involve an administrator and another account.");
      }
    }
    const record = {
      itemId,
      senderEmail: request.user.email,
      recipientEmail,
      message: body.message.trim(),
      createdAt: new Date(),
      ...(body.clientId ? { clientId: body.clientId } : {}),
    };
    let result;
    try {
      result = await messagesCollection.insertOne(record);
    } catch (error) {
      if (error?.code === 11000 && body.clientId) {
        const previous = await messagesCollection.findOne({
          senderEmail: request.user.email,
          clientId: body.clientId,
        });
        if (previous) return response.json({ message: publicMessage(previous) });
      }
      throw error;
    }
    const message = { ...record, _id: result.insertedId };
    await createNotification(
      notificationsCollection,
      recipientEmail,
      itemId ? "New message" : "Message from LostLink",
      itemId ? "You have a new message about an item." : "You have a new account message.",
      itemId,
    );
    response.status(201).json({ message: publicMessage(message) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/notifications", authenticate, async (request, response, next) => {
  try {
    const filter = request.user.role === "admin" ? {} : { userEmail: request.user.email };
    const records = await notificationsCollection.find(filter)
      .sort({ createdAt: -1 }).limit(1000).toArray();
    response.json({ notifications: records.map(publicNotification) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/v1/notifications/:id/read", authenticate, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    if (!id) return respondError(response, 400, "Notification identifier is invalid.");
    const result = await notificationsCollection.updateOne(
      { _id: id, userEmail: request.user.email },
      { $set: { isRead: true, updatedAt: new Date() } },
    );
    if (result.matchedCount !== 1) {
      return respondError(response, 404, "Notification was not found for this account.");
    }
    response.json({ success: true });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/notifications/read", authenticate, async (request, response, next) => {
  try {
    const result = await notificationsCollection.updateMany(
      { userEmail: request.user.email, isRead: { $ne: true } },
      { $set: { isRead: true, updatedAt: new Date() } },
    );
    response.json({ updatedCount: result.modifiedCount });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/feedback", authenticate, async (request, response, next) => {
  try {
    const filter = request.user.role === "admin" ? {} : { userEmail: request.user.email };
    const records = await feedbackCollection.find(filter)
      .sort({ createdAt: -1 }).limit(1000).toArray();
    response.json({ feedback: records.map(publicFeedback) });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/feedback", authenticate, async (request, response, next) => {
  try {
    if (request.user.role !== "student") {
      return respondError(response, 403, "Only student accounts can submit feedback.");
    }
    const body = request.body || {};
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!validText(name, 2, 100) || !isEmail(email) || !validText(body.message, 1, 2000)
        || (body.clientId !== undefined && !validClientId(body.clientId))) {
      return respondError(response, 400, "Feedback details are invalid.");
    }
    if (body.clientId) {
      const previous = await feedbackCollection.findOne({
        userEmail: request.user.email,
        clientId: body.clientId,
      });
      if (previous) return response.json({ feedback: publicFeedback(previous) });
    }
    const record = {
      userEmail: request.user.email,
      name,
      email,
      message: body.message.trim(),
      adminReply: null,
      createdAt: new Date(),
      ...(body.clientId ? { clientId: body.clientId } : {}),
    };
    let result;
    try {
      result = await feedbackCollection.insertOne(record);
    } catch (error) {
      if (error?.code === 11000 && body.clientId) {
        const previous = await feedbackCollection.findOne({
          userEmail: request.user.email,
          clientId: body.clientId,
        });
        if (previous) return response.json({ feedback: publicFeedback(previous) });
      }
      throw error;
    }
    response.status(201).json({ feedback: publicFeedback({ ...record, _id: result.insertedId }) });
  } catch (error) {
    next(error);
  }
});

app.patch("/api/v1/feedback/:id/reply", authenticate, requireAdmin, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    const reply = request.body?.adminReply;
    if (!id || !validText(reply, 1, 2000)) {
      return respondError(response, 400, "Feedback reply is invalid.");
    }
    const feedback = await feedbackCollection.findOne({ _id: id });
    if (!feedback) return respondError(response, 404, "Feedback was not found.");
    const changed = await feedbackCollection.updateOne(
      { _id: id },
      { $set: { adminReply: reply.trim(), updatedAt: new Date() } },
    );
    if (changed.matchedCount !== 1) return respondError(response, 404, "Feedback was not found.");
    await createNotification(
      notificationsCollection,
      feedback.userEmail,
      "Feedback response",
      "An administrator replied to your feedback.",
    );
    response.json({
      feedback: publicFeedback(await feedbackCollection.findOne({ _id: id })),
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/v1/items", async (request, response, next) => {
  try {
    const filter = { reviewStatus: "Approved", deletedAt: { $exists: false } };
    const type = request.query.type;
    if (type === "LOST" || type === "FOUND") filter.type = type;
    const query = typeof request.query.q === "string" ? request.query.q.trim() : "";
    if (query) {
      const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { name: { $regex: escaped, $options: "i" } },
        { description: { $regex: escaped, $options: "i" } },
        { location: { $regex: escaped, $options: "i" } },
      ];
    }
    const [results, deletedItems] = await Promise.all([
      items.find(filter).sort({ createdAt: -1 }).limit(200).toArray(),
      items.find({ deletedAt: { $exists: true } }, { projection: { _id: 1 } }).toArray(),
    ]);
    response.json({
      items: results.map(publicItem),
      deletedItemIds: deletedItems.map((item) => item._id.toString()),
    });
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/media", authenticate,
  express.raw({ type: () => true, limit: "10mb" }),
  async (request, response, next) => {
    try {
      const contentType = (request.get("content-type") || "")
        .split(";")[0].trim().toLowerCase();
      const isImage = ["image/jpeg", "image/png", "image/webp"].includes(contentType);
      const isVideo = contentType.startsWith("video/");
      const media = request.body;
      if (!Buffer.isBuffer(media) || media.length === 0 || (!isImage && !isVideo)) {
        return respondError(response, 400, "Media type or file content is invalid.");
      }
      if (isImage && media.length > 2 * 1024 * 1024) {
        return respondError(response, 413, "Images must be 2 MB or smaller.");
      }
      if (isVideo && media.length > 10 * 1024 * 1024) {
        return respondError(response, 413, "Videos must be 10 MB or smaller.");
      }

      const digest = createHash("sha256")
        .update(contentType)
        .update(media)
        .digest("hex");
      const mediaFiles = database.collection("media.files");
      const existing = await mediaFiles.findOne({
        "metadata.ownerEmail": request.user.email,
        "metadata.digest": digest,
      });
      if (existing) {
        return response.json({
          media: { uri: `/api/v1/media/${existing._id}`, contentType, size: existing.length },
        });
      }

      const id = new ObjectId();
      const bucket = new GridFSBucket(database, { bucketName: "media" });
      const stream = bucket.openUploadStreamWithId(id, `media-${digest}`, {
        contentType,
        metadata: { ownerEmail: request.user.email, digest },
      });
      await new Promise((resolve, reject) => {
        stream.once("error", reject);
        stream.once("finish", resolve);
        stream.end(media);
      });
      response.status(201).json({
        media: { uri: `/api/v1/media/${id.toString()}`, contentType, size: media.length },
      });
    } catch (error) {
      if (error?.code === 11000) {
        try {
          const digest = createHash("sha256")
            .update((request.get("content-type") || "").split(";")[0].trim().toLowerCase())
            .update(request.body)
            .digest("hex");
          const existing = await database.collection("media.files").findOne({
            "metadata.ownerEmail": request.user.email,
            "metadata.digest": digest,
          });
          if (existing) {
            return response.json({
              media: {
                uri: `/api/v1/media/${existing._id}`,
                contentType: existing.contentType,
                size: existing.length,
              },
            });
          }
        } catch (lookupError) {
          return next(lookupError);
        }
      }
      next(error);
    }
  });

app.get("/api/v1/media/:id", async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    if (!id) return respondError(response, 400, "Media identifier is invalid.");
    const mediaFile = await database.collection("media.files").findOne({ _id: id });
    if (!mediaFile) return respondError(response, 404, "Media was not found.");
    const uri = `/api/v1/media/${id.toString()}`;
    const item = await items.findOne({
      $or: [{ photoUri: uri }, { videoUri: uri }],
    });
    if (!item || item.deletedAt) {
      return respondError(response, 404, "Media is not attached to an available report.");
    }

    const user = await optionalUser(request);
    const isPublic = item.reviewStatus === "Approved";
    const isOwnerOrAdmin = user
      && (user.role === "admin" || user.email === item.reporterEmail);
    if (!isPublic && !isOwnerOrAdmin) {
      return respondError(response, 404, "Media was not found.");
    }

    response.set("Content-Type", mediaFile.contentType || "application/octet-stream");
    response.set("X-Content-Type-Options", "nosniff");
    response.set("Content-Length", String(mediaFile.length));
    response.set("Cache-Control", isPublic ? "public, max-age=3600" : "private, no-store");
    new GridFSBucket(database, { bucketName: "media" })
      .openDownloadStream(id)
      .on("error", next)
      .pipe(response);
  } catch (error) {
    next(error);
  }
});

app.post("/api/v1/items", authenticate, async (request, response, next) => {
  try {
    const body = request.body || {};
    if (!["LOST", "FOUND"].includes(body.type)
        || typeof body.name !== "string" || !body.name.trim()
        || typeof body.category !== "string" || !body.category.trim()
        || typeof body.description !== "string" || !body.description.trim()
        || typeof body.reportDate !== "string" || !body.reportDate.trim()
        || typeof body.location !== "string" || !body.location.trim()
        || (body.clientId !== undefined && !validClientId(body.clientId))) {
      return respondError(response, 400, "Required item details are missing.");
    }
    if (!await mediaBelongsToUser(database, body.photoUri, request.user.email)
        || !await mediaBelongsToUser(database, body.videoUri, request.user.email)) {
      return respondError(response, 400, "Report media must belong to this account.");
    }
    if (body.clientId) {
      const previous = await items.findOne({
        reporterEmail: request.user.email,
        clientId: body.clientId,
      });
      if (previous) return response.json({ item: privateItem(previous) });
    }
    const item = {
      type: body.type,
      name: body.name.trim(),
      category: body.category.trim(),
      description: body.description.trim(),
      reportDate: body.reportDate.trim(),
      location: body.location.trim(),
      area: typeof body.area === "string" ? body.area.trim() : "",
      district: typeof body.district === "string" ? body.district.trim() : "",
      taluka: typeof body.taluka === "string" ? body.taluka.trim() : "",
      ownershipProof: typeof body.ownershipProof === "string" ? body.ownershipProof.trim() : "",
      findingEvidence: typeof body.findingEvidence === "string" ? body.findingEvidence.trim() : "",
      contactPhone: typeof body.contactPhone === "string" ? body.contactPhone.trim() : "",
      photoUri: typeof body.photoUri === "string" ? body.photoUri : "",
      videoUri: typeof body.videoUri === "string" ? body.videoUri : "",
      reporterEmail: request.user.email,
      reporterName: request.user.name,
      status: "Pending",
      reviewStatus: "Pending",
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(body.clientId ? { clientId: body.clientId } : {}),
    };
    let result;
    try {
      result = await items.insertOne(item);
    } catch (error) {
      if (error?.code === 11000 && body.clientId) {
        const previous = await items.findOne({
          reporterEmail: request.user.email,
          clientId: body.clientId,
        });
        if (previous) return response.json({ item: privateItem(previous) });
      }
      throw error;
    }
    response.status(201).json({ item: privateItem({ ...item, _id: result.insertedId }) });
  } catch (error) {
    next(error);
  }
});

app.put("/api/v1/items/:id", authenticate, async (request, response, next) => {
  try {
    const reportId = objectId(request.params.id);
    if (!reportId) {
      return respondError(response, 400, "Report identifier is invalid.");
    }
    const existing = await items.findOne({
      _id: reportId,
      reporterEmail: request.user.email,
    });
    if (!existing) return respondError(response, 404, "Report was not found for this account.");
    if (existing.status === "Resolved") {
      return respondError(response, 409, "Resolved reports cannot be edited.");
    }
    const body = request.body || {};
    if (!["LOST", "FOUND"].includes(body.type)
        || typeof body.name !== "string" || !body.name.trim()
        || typeof body.category !== "string" || !body.category.trim()
        || typeof body.description !== "string" || !body.description.trim()
        || typeof body.reportDate !== "string" || !body.reportDate.trim()
        || typeof body.location !== "string" || !body.location.trim()) {
      return respondError(response, 400, "Required item details are missing.");
    }
    if (!await mediaBelongsToUser(database, body.photoUri, request.user.email)
        || !await mediaBelongsToUser(database, body.videoUri, request.user.email)) {
      return respondError(response, 400, "Report media must belong to this account.");
    }
    const fields = {
      type: body.type,
      name: body.name.trim(),
      category: body.category.trim(),
      description: body.description.trim(),
      reportDate: body.reportDate.trim(),
      location: body.location.trim(),
      area: typeof body.area === "string" ? body.area.trim() : "",
      district: typeof body.district === "string" ? body.district.trim() : "",
      taluka: typeof body.taluka === "string" ? body.taluka.trim() : "",
      ownershipProof: typeof body.ownershipProof === "string" ? body.ownershipProof.trim() : "",
      findingEvidence: typeof body.findingEvidence === "string" ? body.findingEvidence.trim() : "",
      contactPhone: typeof body.contactPhone === "string" ? body.contactPhone.trim() : "",
      status: "Pending",
      reviewStatus: "Pending",
      updatedAt: new Date(),
    };
    for (const key of ["photoUri", "videoUri"]) {
      const value = body[key];
      if (typeof value === "string"
          && (mediaReference(value).isMedia || /^https?:\/\//i.test(value))) fields[key] = value;
    }
    const result = await items.updateOne({
      _id: reportId,
      reporterEmail: request.user.email,
      status: { $ne: "Resolved" },
    }, { $set: fields });
    if (result.matchedCount !== 1) {
      return respondError(response, 409, "The report changed; refresh and try again.");
    }
    const item = await items.findOne({ _id: reportId });
    response.json({ item });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/v1/items/:id", authenticate, async (request, response, next) => {
  try {
    const id = objectId(request.params.id);
    if (!id) return respondError(response, 400, "Report identifier is invalid.");
    const result = await softDeleteItem(id, request.user.email);
    if (result.status === "not_found") {
      return respondError(response, 404, "Report was not found for this account.");
    }
    if (result.status === "conflict") {
      return respondError(response, 409, "The report changed; refresh and try again.");
    }
    response.json({ item: privateItem(result.item) });
  } catch (error) {
    next(error);
  }
});

app.use((error, request, response, next) => {
  console.error(`API request failed (${error.name || "Error"}).`);
  if (response.headersSent) return next(error);
  if (error?.type === "entity.parse.failed") {
    return respondError(response, 400, "Request body must be valid JSON.");
  }
  if (error?.type === "entity.too.large") {
    return respondError(response, 413, "Request body is too large.");
  }
  response.status(500).json({ error: "The request could not be completed." });
});

  return app;
}

export async function startServer() {
  const uri = process.env.MONGODB_URI;
  const jwtSecret = process.env.JWT_SECRET;
  if (!uri) throw new Error("MONGODB_URI is not configured.");
  if (!jwtSecret || jwtSecret.length < 32) {
    throw new Error("JWT_SECRET must be configured with at least 32 characters.");
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const database = client.db();
  await database.command({ ping: 1 });
  await Promise.all([
    database.collection("users").createIndex({ email: 1 }, { unique: true }),
    database.collection("users").createIndex(
      { username: 1 },
      {
        unique: true,
        partialFilterExpression: { username: { $type: "string" } },
      },
    ),
    database.collection("items").createIndex({ createdAt: -1 }),
    database.collection("items").createIndex({ reviewStatus: 1, status: 1 }),
    database.collection("items").createIndex({ reporterEmail: 1 }),
    database.collection("items").createIndex(
      { reporterEmail: 1, clientId: 1 },
      {
        unique: true,
        name: "unique_item_client_id",
        partialFilterExpression: { clientId: { $type: "string" } },
      },
    ),
    database.collection("media.files").createIndex(
      { "metadata.ownerEmail": 1, "metadata.digest": 1 },
      { unique: true, name: "unique_media_owner_digest" },
    ),
    database.collection("claims").createIndex(
      { itemId: 1, claimantEmail: 1 },
      {
        unique: true,
        name: "unique_active_claim_per_user_item",
        partialFilterExpression: {
          $or: [{ status: "Pending" }, { status: "Approved" }],
        },
      },
    ),
    database.collection("claims").createIndex(
      { itemId: 1 },
      {
        unique: true,
        name: "unique_approved_claim_per_item",
        partialFilterExpression: { status: "Approved" },
      },
    ),
    database.collection("claims").createIndex({ claimantEmail: 1, createdAt: -1 }),
    database.collection("claims").createIndex(
      { claimantEmail: 1, clientId: 1 },
      {
        unique: true,
        name: "unique_claim_client_id",
        partialFilterExpression: { clientId: { $type: "string" } },
      },
    ),
    database.collection("claims").createIndex({ itemId: 1, status: 1 }),
    database.collection("messages").createIndex({ senderEmail: 1, createdAt: 1 }),
    database.collection("messages").createIndex({ recipientEmail: 1, createdAt: 1 }),
    database.collection("messages").createIndex(
      { senderEmail: 1, clientId: 1 },
      {
        unique: true,
        name: "unique_message_client_id",
        partialFilterExpression: { clientId: { $type: "string" } },
      },
    ),
    database.collection("notifications").createIndex({ userEmail: 1, createdAt: -1 }),
    database.collection("feedback").createIndex({ userEmail: 1, createdAt: -1 }),
    database.collection("feedback").createIndex(
      { userEmail: 1, clientId: 1 },
      {
        unique: true,
        name: "unique_feedback_client_id",
        partialFilterExpression: { clientId: { $type: "string" } },
      },
    ),
  ]);
  const app = createApp(database, jwtSecret);
  const server = app.listen(port, "0.0.0.0", () => {
    console.log(`LostLink API listening on port ${port}.`);
  });
  const shutdown = () => {
    server.close(async () => {
      await client.close();
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return { app, server, client };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  dotenv.config();
  startServer().catch((error) => {
    const jwtSecret = process.env.JWT_SECRET;
    const errorName = error instanceof Error ? error.name : "UnknownError";
    const errorCode =
      error instanceof Error && "code" in error ? String(error.code) : "unavailable";
    console.error(
      `LostLink API could not start (${errorName}; ` +
        `MONGODB_URI=${process.env.MONGODB_URI ? "set" : "missing"}; ` +
        `JWT_SECRET=${jwtSecret && jwtSecret.length >= 32 ? "valid" : "missing/too-short"}; ` +
        `code=${errorCode}).`,
    );
    process.exitCode = 1;
  });
}
