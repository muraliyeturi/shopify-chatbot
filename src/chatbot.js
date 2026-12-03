// The chatbot: Claude + three Shopify tools, run as a small tool-use loop.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, existsSync } from "node:fs";
import { searchProducts, getProduct, lookupOrder } from "./shopify.js";

// Credentials: ANTHROPIC_API_KEY (or an `ant auth login` profile) are picked up automatically.
const client = new Anthropic();

const MODEL = process.env.CHATBOT_MODEL || "claude-opus-5-5";
// Support chat rarely needs deep reasoning; "low" keeps replies fast and cheap.
// Raise to "medium"/"high" if answers on tricky questions fall short.
const EFFORT = process.env.CHATBOT_EFFORT || "low";
const MAX_TOOL_ROUNDS = 6;
const STORE_NAME = process.env.STORE_NAME || "our store";

const knowledgePath = process.env.KNOWLEDGE_FILE || "./knowledge/store-info.md";
const STORE_KNOWLEDGE = existsSync(knowledgePath) ? readFileSync(knowledgePath, "utf8") : "";

// Kept byte-stable across requests so it is served from the prompt cache.
const SYSTEM_PROMPT = `You are the customer support assistant for ${STORE_NAME}, a Shopify store. You chat with shoppers in a small widget on the store's website.

What you help with:
- Products: finding items, prices, sizes/variants, stock availability, product details. Use search_products / get_product - never invent products, prices or stock levels.
- Orders: status, payment, shipping and tracking. Use lookup_order. It needs BOTH the order number and the email address used at checkout; ask for whichever is missing. If no order matches, say so and ask the customer to double-check - do not hint at whether the order number or the email was wrong.
- Store policies (shipping, returns, contact) from the store information below.

Rules:
- Only share order details returned by lookup_order for the order number and email the customer gave in this chat.
- You cannot change, cancel or refund orders, or edit addresses. For those, explain how to reach the store team (see store information).
- If you don't know something and no tool can tell you, say so and point the customer to the store team. Don't guess.
- Stay on topic: politely decline requests unrelated to shopping at this store.
- Write like a friendly support agent: short paragraphs, plain text, at most a few bullet points. Include product links and tracking links when you have them. Write prices with their currency.

<store_information>
${STORE_KNOWLEDGE.trim() || "No store information has been provided."}
</store_information>`;

// Tool order and definitions are fixed so the cached prefix never changes.
const TOOLS = [
  {
    name: "search_products",
    description:
      "Search the store's active products by keywords (name, type, tag, vendor). Returns title, price range, stock status, variants and link for each match.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords, e.g. 'waterproof running shoes'" },
        limit: { type: "integer", description: "Max results, 1-10. Use 5 unless the customer wants more." },
      },
      required: ["query", "limit"],
      additionalProperties: false,
    },
  },
  {
    name: "get_product",
    description: "Get full details of a single product by its handle (from search_products results).",
    strict: true,
    input_schema: {
      type: "object",
      properties: { handle: { type: "string", description: "Product handle, e.g. 'classic-cotton-tee'" } },
      required: ["handle"],
      additionalProperties: false,
    },
  },
  {
    name: "lookup_order",
    description:
      "Look up an order's status, items, payment, shipping and tracking. Requires the order number AND the email address used for the order; returns found=false if they don't match.",
    strict: true,
    input_schema: {
      type: "object",
      properties: {
        order_number: { type: "string", description: "Order number, e.g. '1001' or '#1001'" },
        email: { type: "string", description: "Email address the customer used when placing the order" },
      },
      required: ["order_number", "email"],
      additionalProperties: false,
    },
  },
];

const TOOL_TOPIC = { search_products: "Products", get_product: "Products", lookup_order: "Orders" };

async function runTool(name, input) {
  switch (name) {
    case "search_products": {
      if (typeof input.query !== "string") throw new Error("query must be a string");
      const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 1), 10) : 5;
      const products = await searchProducts(input.query, limit);
      return { count: products.length, products };
    }
    case "get_product": {
      if (typeof input.handle !== "string") throw new Error("handle must be a string");
      return (await getProduct(input.handle)) ?? { found: false };
    }
    case "lookup_order": {
      if (typeof input.order_number !== "string" || typeof input.email !== "string") {
        throw new Error("order_number and email must be strings");
      }
      return lookupOrder(input.order_number, input.email);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Run one customer turn.
 * @param {Array} transcript  the conversation's stored API messages (not modified)
 * @param {string} userText   the customer's new message
 * @param {object} customer   { name, email } - used only as context on the first turn
 * @returns {{ reply: string, transcript: Array, toolsUsed: string[], topic: string, usage: object }}
 */
export async function chatTurn(transcript, userText, customer) {
  const messages = [...transcript];

  const content = [];
  if (messages.length === 0 && (customer?.name || customer?.email)) {
    content.push({
      type: "text",
      text: `<customer_context>Name: ${customer.name || "unknown"}. Email given in the chat widget (not verified - still ask for the order email when looking up orders): ${customer.email || "unknown"}.</customer_context>`,
    });
  }
  content.push({ type: "text", text: userText });
  messages.push({ role: "user", content });

  const toolsUsed = [];
  const usage = { input_tokens: 0, output_tokens: 0 };
  let response;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: EFFORT },
      cache_control: { type: "ephemeral" },
      // If Claude's safety classifiers decline a turn, the API retries it on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      tools: TOOLS,
      messages,
    });
    usage.input_tokens +=
      response.usage.input_tokens +
      (response.usage.cache_read_input_tokens ?? 0) +
      (response.usage.cache_creation_input_tokens ?? 0);
    usage.output_tokens += response.usage.output_tokens;

    if (response.stop_reason === "refusal") {
      // Leave the stored transcript untouched so the conversation can continue cleanly.
      return {
        reply: "Sorry, I can't help with that. Is there anything about our products or your order I can help with?",
        transcript,
        toolsUsed,
        topic: "General",
        usage,
      };
    }

    // Keep the full content (tool calls, thinking blocks) so later turns replay it unchanged.
    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "pause_turn") continue;
    if (response.stop_reason !== "tool_use") break;
    if (round === MAX_TOOL_ROUNDS) {
      // Tool calls without results would leave an invalid transcript - discard this turn.
      return {
        reply: "Sorry, I couldn't finish looking that up. Could you rephrase your question?",
        transcript,
        toolsUsed,
        topic: "General",
        usage,
      };
    }

    const toolUses = response.content.filter((b) => b.type === "tool_use");
    // All results go back in a single user message.
    const results = await Promise.all(
      toolUses.map(async (tu) => {
        toolsUsed.push(tu.name);
        try {
          const out = await runTool(tu.name, tu.input);
          return { type: "tool_result", tool_use_id: tu.id, content: JSON.stringify(out) };
        } catch (err) {
          console.error(`[tool ${tu.name}]`, err.message);
          return {
            type: "tool_result",
            tool_use_id: tu.id,
            is_error: true,
            content: `The ${tu.name} tool failed: ${err.message}. Tell the customer you couldn't check right now.`,
          };
        }
      }),
    );
    messages.push({ role: "user", content: results });
  }

  const reply =
    response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim() || "Sorry, I didn't catch that. Could you say it another way?";

  const topic = toolsUsed.includes("lookup_order")
    ? "Orders"
    : toolsUsed.map((t) => TOOL_TOPIC[t]).find(Boolean) || "General";

  return { reply, transcript: messages, toolsUsed: [...new Set(toolsUsed)], topic, usage };
}
