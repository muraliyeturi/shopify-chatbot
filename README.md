# Shopify customer chatbot

A support chatbot for a Shopify store. It answers shopper questions about **products** (search, prices, variants, stock) and **orders** (status, payment, shipping, tracking), using Claude and the Shopify Admin API. Every chat is stored in SQLite and linked to the customer. The **admin dashboard** shows how many discussions are happening, what customers ask, and the full history of each conversation.

```
Storefront (widget.js) ──► /api/chat/*  ──► Claude (claude-opus-5-5)
                                │              │ tools: search_products, get_product, lookup_order
                                │              ▼
                                │         Shopify Admin GraphQL API
                                ▼
                         SQLite: customers, conversations, messages
                                ▲
Admin (/admin, basic auth) ─────┘  stats, topics, latest questions, transcripts
```

## Run it locally

Requires Node 22.13+ (uses the built-in `node:sqlite`, so there's no native build).

```bash
cd shopify-chatbot
npm install
cp .env.example .env        # set ADMIN_PASSWORD at minimum
ant auth login              # or put ANTHROPIC_API_KEY in .env
npm start
```

- Demo storefront with the widget: http://localhost:3000/
- Admin dashboard: http://localhost:3000/admin (user `admin`, password from `ADMIN_PASSWORD`)

Without Shopify credentials the bot uses built-in demo data. Try "Where is order 1001? my email is jane@example.com" or "Do you have waterproof running shoes?".

## Connect your Shopify store

1. Shopify admin → **Settings → Apps and sales channels → Develop apps → Create an app**.
2. Admin API scopes: `read_products`, `read_orders`. Add `read_all_orders` if customers ask about orders older than 60 days.
3. Install the app, then copy the **Admin API access token** (`shpat_…`) into `.env` as `SHOPIFY_ADMIN_TOKEN`. Set `SHOPIFY_STORE_DOMAIN=your-store.myshopify.com`.
4. Put your real shipping, returns and contact policies in `knowledge/store-info.md`. The bot answers policy questions only from this file.
5. Deploy the server somewhere with HTTPS (Render, Railway, Fly.io, a VPS…) and keep `data/` on a persistent disk.
6. Set `ALLOWED_ORIGINS` to your storefront URLs.
7. Add the widget to your theme: **Online Store → Themes → Edit code → `layout/theme.liquid`**, just before `</body>`:

```liquid
<script src="https://YOUR-CHATBOT-HOST/widget.js" defer
  data-store-name="{{ shop.name | escape }}"
  {% if customer %}
    data-customer-id="{{ customer.id }}"
    data-customer-name="{{ customer.first_name | escape }}"
    data-customer-email="{{ customer.email | escape }}"
  {% endif %}></script>
```

Optional: `data-color="#000000"` sets the widget colour.

## How chats are linked to customers

- The widget generates a random visitor id on first use and keeps it in the browser's `localStorage`. All of that browser's conversations attach to one `customers` row.
- Logged-in Shopify customers are tagged with their Shopify customer id, name and email from the theme. Guests are asked for an optional name and email the first time they open the widget.
- Customers can open past conversations from the widget's **History** button. **New** closes the current chat and starts another.

## Admin dashboard

- **Tiles:** active now (a message in the last 15 minutes), conversations today, total conversations, customers, questions asked, average questions per conversation.
- **Charts:** new conversations per day over the last 14 days, and conversations by topic.
- **Topics** come from what the bot looked up: an order lookup makes it *Orders*, a product search makes it *Products*, anything else is *General*. This costs no extra API calls.
- **Latest customer questions:** click one to open its conversation.
- **Conversations:** search by customer or message text, filter by topic, then click a row to read the full transcript. The transcript shows which tools the bot used, plus links to the customer's other conversations.
- Stats and the list refresh every 15 seconds.

## Security notes

- **Order privacy:** `lookup_order` returns an order only when the order number **and** the email on that order both match. This is the same check as Shopify's guest order lookup. A wrong email and a missing order get the same answer, so nobody can probe for order numbers. The email typed into the widget is never treated as proof of identity.
- The Shopify token stays on the server. The bot has read-only scopes and cannot change, cancel or refund orders.
- Each visitor can read only their own conversations. Chat requests are rate-limited per visitor and per IP (`RATE_LIMIT_PER_5MIN`), and each message is capped at 2,000 characters.
- The admin pages use HTTP basic auth and must be served over HTTPS. The server won't start without `ADMIN_PASSWORD`.
- Logged-in customer details come from the theme, and anyone can spoof them. If you need verified identity (for example, "list *my* orders" without an order number), serve the widget through a [Shopify App Proxy](https://shopify.dev/docs/apps/build/online-store/app-proxies) and verify its signed `logged_in_customer_id`.

## Configuration (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Claude API key (or use `ant auth login`) |
| `CHATBOT_MODEL` | `claude-opus-5-5` | Claude model |
| `CHATBOT_EFFORT` | `low` | `low` / `medium` / `high`: higher is more thorough but slower and costlier |
| `SHOPIFY_STORE_DOMAIN`, `SHOPIFY_ADMIN_TOKEN` | — | Store connection. Leave blank for demo data |
| `SHOPIFY_API_VERSION` | `2026-10` | Shopify Admin API version |
| `STORE_NAME` | `our store` | Name the bot uses for the store |
| `KNOWLEDGE_FILE` | `./knowledge/store-info.md` | Store policies and FAQ |
| `ALLOWED_ORIGINS` | any | Storefront origins allowed to call the chat API |
| `ADMIN_USER`, `ADMIN_PASSWORD` | `admin`, — | Dashboard login |
| `DATABASE_PATH` | `./data/chatbot.db` | SQLite file |
| `PORT` | `3000` | HTTP port |

## Files

- `src/server.js`: Express app with the chat API, admin API, auth and rate limiting
- `src/chatbot.js`: Claude system prompt, tools and the tool-use loop
- `src/shopify.js`: Shopify GraphQL queries and demo data
- `src/db.js`: SQLite schema, chat history and dashboard queries
- `public/widget.js`: the embeddable chat widget. `public/index.html` is a demo page that hosts it
- `admin-ui/`: the dashboard, served only behind admin auth
- `knowledge/store-info.md`: your store policies

## Notes on the Claude integration

- Each conversation stores the exact API transcript, including tool calls and results, so later turns pick up with full context. A readable copy goes in the `messages` table for the dashboard.
- The system prompt and tools don't change between requests, so they're served from the prompt cache.
- Server-side refusal fallback (`fallbacks: "default"`) is on: if Claude's safety filters decline a message, the API retries it on a fallback model. Remove `betas` and `fallbacks` in `src/chatbot.js` to turn this off.
- Conversations never expire, so a very long chat will eventually hit the model's context limit. If that becomes a problem, add server-side compaction or start a new conversation after N messages.
