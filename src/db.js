// SQLite storage (Node's built-in node:sqlite - no native build step).
// Tables:
//   customers      - one row per shopper (anonymous visitor id, optionally email/name)
//   conversations  - one chat session, linked to a customer
//   messages       - readable chat log (what the admin dashboard shows)
// conversations.transcript holds the exact API message list (tool calls,
// tool results, thinking blocks) so a conversation can be resumed faithfully.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const DB_PATH = process.env.DATABASE_PATH || "./data/chatbot.db";
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS customers (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_id          TEXT NOT NULL UNIQUE,
    email               TEXT,
    name                TEXT,
    shopify_customer_id TEXT,
    created_at          TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);

  CREATE TABLE IF NOT EXISTS conversations (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id     INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
    topic           TEXT NOT NULL DEFAULT 'General',
    status          TEXT NOT NULL DEFAULT 'open',
    transcript      TEXT NOT NULL DEFAULT '[]',
    message_count   INTEGER NOT NULL DEFAULT 0,
    started_at      TEXT NOT NULL DEFAULT (datetime('now')),
    last_message_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_conv_customer ON conversations(customer_id);
  CREATE INDEX IF NOT EXISTS idx_conv_last ON conversations(last_message_at);

  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL CHECK (role IN ('user','assistant')),
    content         TEXT NOT NULL,
    tools_used      TEXT NOT NULL DEFAULT '[]',
    input_tokens    INTEGER,
    output_tokens   INTEGER,
    created_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_msg_conv ON messages(conversation_id);
  CREATE INDEX IF NOT EXISTS idx_msg_created ON messages(created_at);
`);

// ---------- customers ----------

export function upsertCustomer({ visitorId, email, name, shopifyCustomerId }) {
  const existing = db.prepare("SELECT * FROM customers WHERE visitor_id = ?").get(visitorId);
  if (!existing) {
    db.prepare(
      "INSERT INTO customers (visitor_id, email, name, shopify_customer_id) VALUES (?, ?, ?, ?)",
    ).run(visitorId, email || null, name || null, shopifyCustomerId || null);
  } else {
    db.prepare(
      `UPDATE customers SET
         email = COALESCE(?, email),
         name = COALESCE(?, name),
         shopify_customer_id = COALESCE(?, shopify_customer_id),
         last_seen_at = datetime('now')
       WHERE id = ?`,
    ).run(email || null, name || null, shopifyCustomerId || null, existing.id);
  }
  return db.prepare("SELECT * FROM customers WHERE visitor_id = ?").get(visitorId);
}

export function getCustomerByVisitor(visitorId) {
  return db.prepare("SELECT * FROM customers WHERE visitor_id = ?").get(visitorId);
}

// ---------- conversations ----------

export function createConversation(customerId) {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO conversations (customer_id) VALUES (?)")
    .run(customerId);
  return getConversation(Number(lastInsertRowid));
}

export function getConversation(id) {
  return db.prepare("SELECT * FROM conversations WHERE id = ?").get(id);
}

export function getCustomerConversation(id, customerId) {
  return db
    .prepare("SELECT * FROM conversations WHERE id = ? AND customer_id = ?")
    .get(id, customerId);
}

export function listCustomerConversations(customerId) {
  return db
    .prepare(
      `SELECT id, topic, status, message_count, started_at, last_message_at
       FROM conversations WHERE customer_id = ? ORDER BY last_message_at DESC`,
    )
    .all(customerId);
}

export function saveTurn(conversationId, { transcript, userText, reply, toolsUsed, topic, usage }) {
  db.exec("BEGIN");
  try {
    const ins = db.prepare(
      `INSERT INTO messages (conversation_id, role, content, tools_used, input_tokens, output_tokens)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    ins.run(conversationId, "user", userText, "[]", null, null);
    ins.run(
      conversationId,
      "assistant",
      reply,
      JSON.stringify(toolsUsed),
      usage?.input_tokens ?? null,
      usage?.output_tokens ?? null,
    );
    // Topic is "sticky": once a conversation is about Orders it stays Orders.
    db.prepare(
      `UPDATE conversations SET
         transcript = ?,
         message_count = message_count + 2,
         topic = CASE WHEN topic = 'General' THEN ? ELSE topic END,
         last_message_at = datetime('now')
       WHERE id = ?`,
    ).run(JSON.stringify(transcript), topic, conversationId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function setConversationStatus(id, status) {
  db.prepare("UPDATE conversations SET status = ? WHERE id = ?").run(status, id);
}

export function getMessages(conversationId) {
  return db
    .prepare(
      `SELECT id, role, content, tools_used, created_at
       FROM messages WHERE conversation_id = ? ORDER BY id`,
    )
    .all(conversationId)
    .map((m) => ({ ...m, tools_used: JSON.parse(m.tools_used) }));
}

// ---------- admin analytics ----------

export function getStats() {
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  return {
    totalConversations: one("SELECT COUNT(*) n FROM conversations").n,
    conversationsToday: one(
      "SELECT COUNT(*) n FROM conversations WHERE started_at >= datetime('now','start of day')",
    ).n,
    activeNow: one(
      "SELECT COUNT(*) n FROM conversations WHERE last_message_at >= datetime('now','-15 minutes')",
    ).n,
    totalCustomers: one("SELECT COUNT(*) n FROM customers").n,
    customerQuestions: one("SELECT COUNT(*) n FROM messages WHERE role = 'user'").n,
    avgMessagesPerConversation:
      one("SELECT ROUND(AVG(message_count) / 2.0, 1) n FROM conversations WHERE message_count > 0").n ?? 0,
    perDay: db
      .prepare(
        `SELECT date(started_at) day, COUNT(*) conversations
         FROM conversations WHERE started_at >= date('now','-13 days')
         GROUP BY day ORDER BY day`,
      )
      .all(),
    topics: db
      .prepare("SELECT topic, COUNT(*) conversations FROM conversations GROUP BY topic ORDER BY conversations DESC")
      .all(),
    recentQuestions: db
      .prepare(
        `SELECT m.content, m.created_at, m.conversation_id, c.topic,
                COALESCE(cu.name, cu.email, 'Guest #' || cu.id) customer
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         JOIN customers cu ON cu.id = c.customer_id
         WHERE m.role = 'user' ORDER BY m.id DESC LIMIT 25`,
      )
      .all(),
  };
}

export function listConversations({ search = "", topic = "", limit = 50, offset = 0 }) {
  const where = [];
  const params = [];
  if (topic) {
    where.push("c.topic = ?");
    params.push(topic);
  }
  if (search) {
    where.push(
      `(cu.email LIKE ? OR cu.name LIKE ? OR EXISTS (
          SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.content LIKE ?))`,
    );
    const like = `%${search}%`;
    params.push(like, like, like);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT c.id, c.topic, c.status, c.message_count, c.started_at, c.last_message_at,
              cu.id customer_id, cu.email, cu.name,
              (SELECT content FROM messages WHERE conversation_id = c.id AND role = 'user'
               ORDER BY id LIMIT 1) first_question
       FROM conversations c JOIN customers cu ON cu.id = c.customer_id
       ${whereSql}
       ORDER BY c.last_message_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  const { n } = db
    .prepare(`SELECT COUNT(*) n FROM conversations c JOIN customers cu ON cu.id = c.customer_id ${whereSql}`)
    .get(...params);
  return { total: n, rows };
}

export function getConversationDetail(id) {
  const conv = db
    .prepare(
      `SELECT c.id, c.topic, c.status, c.message_count, c.started_at, c.last_message_at,
              cu.id customer_id, cu.email, cu.name, cu.visitor_id, cu.shopify_customer_id
       FROM conversations c JOIN customers cu ON cu.id = c.customer_id WHERE c.id = ?`,
    )
    .get(id);
  if (!conv) return null;
  const otherConversations = db
    .prepare(
      "SELECT id, topic, started_at FROM conversations WHERE customer_id = ? AND id != ? ORDER BY id DESC",
    )
    .all(conv.customer_id, id);
  return { ...conv, messages: getMessages(id), otherConversations };
}
