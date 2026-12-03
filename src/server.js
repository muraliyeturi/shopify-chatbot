import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import { randomUUID, timingSafeEqual } from "node:crypto";
import * as store from "./db.js";
import { chatTurn } from "./chatbot.js";
import { DEMO_MODE } from "./shopify.js";

const PORT = Number(process.env.PORT || 3000);
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const MAX_MESSAGE_CHARS = 2000;

if (!ADMIN_PASSWORD) {
  console.error("ADMIN_PASSWORD is not set - refusing to start with an open admin dashboard.");
  process.exit(1);
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));

// ---------------- customer chat API (called by the widget on the storefront) ----------------

// The widget runs on the Shopify storefront domain, so allow it cross-origin.
app.use("/api/chat", (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin))) {
    res.set("Access-Control-Allow-Origin", origin);
    res.set("Vary", "Origin");
    res.set("Access-Control-Allow-Headers", "Content-Type");
    res.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Simple in-memory rate limit per visitor: protects the Claude bill from abuse.
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX = Number(process.env.RATE_LIMIT_PER_5MIN || 20);
const hits = new Map();
function rateLimited(key) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(key, list);
  return list.length > RATE_MAX;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, list] of hits) if (list.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(k);
}, RATE_WINDOW_MS).unref();

const isVisitorId = (v) => typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v);
const clean = (v, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const validEmail = (v) => (v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : null);

// Start or resume a chat session. Returns the visitor id (kept in the browser's
// localStorage) and the customer's past conversations.
app.post("/api/chat/session", (req, res) => {
  const visitorId = isVisitorId(req.body.visitorId) ? req.body.visitorId : randomUUID();
  const customer = store.upsertCustomer({
    visitorId,
    name: clean(req.body.name, 100),
    email: validEmail(clean(req.body.email, 200)),
    shopifyCustomerId: clean(req.body.shopifyCustomerId, 50),
  });
  res.json({
    visitorId,
    customer: { name: customer.name, email: customer.email },
    conversations: store.listCustomerConversations(customer.id),
  });
});

app.get("/api/chat/conversations/:id/messages", (req, res) => {
  const customer = isVisitorId(req.query.visitorId) && store.getCustomerByVisitor(req.query.visitorId);
  if (!customer) return res.status(401).json({ error: "Unknown visitor" });
  const conv = store.getCustomerConversation(Number(req.params.id), customer.id);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  res.json({ conversation: { id: conv.id, status: conv.status }, messages: store.getMessages(conv.id) });
});

app.post("/api/chat/conversations/:id/close", (req, res) => {
  const customer = isVisitorId(req.body.visitorId) && store.getCustomerByVisitor(req.body.visitorId);
  if (!customer) return res.status(401).json({ error: "Unknown visitor" });
  const conv = store.getCustomerConversation(Number(req.params.id), customer.id);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  store.setConversationStatus(conv.id, "closed");
  res.json({ ok: true });
});

const busy = new Set();

app.post("/api/chat/message", async (req, res) => {
  const { visitorId } = req.body;
  const text = clean(req.body.text, MAX_MESSAGE_CHARS);
  const customer = isVisitorId(visitorId) && store.getCustomerByVisitor(visitorId);
  if (!customer) return res.status(401).json({ error: "Start a session first" });
  if (!text) return res.status(400).json({ error: "Message is empty" });
  if (rateLimited(visitorId) || rateLimited(`ip:${req.ip}`)) {
    return res.status(429).json({ error: "You're sending messages too quickly. Please wait a minute." });
  }

  let conv = req.body.conversationId
    ? store.getCustomerConversation(Number(req.body.conversationId), customer.id)
    : null;
  if (conv?.status === "closed") conv = null; // a closed chat continues in a new conversation
  // One turn at a time per conversation (or per visitor, for a not-yet-created one).
  const lockKey = conv ? `c:${conv.id}` : `v:${visitorId}`;
  if (busy.has(lockKey)) return res.status(409).json({ error: "Still answering your previous message." });

  busy.add(lockKey);
  try {
    const result = await chatTurn(conv ? JSON.parse(conv.transcript) : [], text, customer);
    // Created only after a successful reply, so failed attempts leave no empty chats.
    if (!conv) conv = store.createConversation(customer.id);
    store.saveTurn(conv.id, { ...result, userText: text });
    res.json({ conversationId: conv.id, reply: result.reply });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      console.error("Claude rate limit:", err.message);
    } else if (err instanceof Anthropic.AuthenticationError) {
      console.error("Claude authentication failed - check ANTHROPIC_API_KEY:", err.message);
    } else if (err instanceof Anthropic.APIError) {
      console.error(`Claude API error ${err.status}:`, err.message);
    } else {
      console.error("Chat error:", err);
    }
    res.status(503).json({
      conversationId: conv?.id ?? null,
      error: "Sorry, I'm having trouble right now. Please try again in a moment.",
    });
  } finally {
    busy.delete(lockKey);
  }
});

// ---------------- admin dashboard (HTTP Basic auth) ----------------

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function requireAdmin(req, res, next) {
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme === "Basic" && encoded) {
    const decoded = Buffer.from(encoded, "base64").toString();
    const i = decoded.indexOf(":");
    if (i > 0 && safeEqual(decoded.slice(0, i), ADMIN_USER) && safeEqual(decoded.slice(i + 1), ADMIN_PASSWORD)) {
      return next();
    }
  }
  res.set("WWW-Authenticate", 'Basic realm="Chatbot admin"').status(401).send("Authentication required");
}

app.use("/admin", requireAdmin);
app.get("/admin", (req, res) => res.sendFile("admin.html", { root: "admin-ui" }));
app.get("/admin/admin.js", (req, res) => res.sendFile("admin.js", { root: "admin-ui" }));
app.get("/admin/api/stats", (req, res) => res.json(store.getStats()));
app.get("/admin/api/conversations", (req, res) => {
  res.json(
    store.listConversations({
      search: clean(req.query.search, 100) || "",
      topic: clean(req.query.topic, 20) || "",
      limit: Math.min(Number(req.query.limit) || 50, 200),
      offset: Math.max(Number(req.query.offset) || 0, 0),
    }),
  );
});
app.get("/admin/api/conversations/:id", (req, res) => {
  const detail = store.getConversationDetail(Number(req.params.id));
  if (!detail) return res.status(404).json({ error: "Not found" });
  res.json(detail);
});

// ---------------- static files: widget.js + demo storefront page ----------------

app.use(express.static("public", { index: "index.html" }));

app.listen(PORT, () => {
  console.log(`Chatbot running on http://localhost:${PORT}`);
  console.log(`  Demo storefront: http://localhost:${PORT}/`);
  console.log(`  Admin dashboard: http://localhost:${PORT}/admin  (user: ${ADMIN_USER})`);
  if (DEMO_MODE) console.log("  Shopify credentials not set - using the built-in demo catalog and orders.");
});
