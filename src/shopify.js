// Shopify Admin GraphQL client, used by the chatbot's tools.
// If SHOPIFY_STORE_DOMAIN / SHOPIFY_ADMIN_TOKEN are not set, a small built-in
// demo catalog is used so the bot can be tried locally without a store.

const DOMAIN = process.env.SHOPIFY_STORE_DOMAIN; // e.g. my-shop.myshopify.com
const TOKEN = process.env.SHOPIFY_ADMIN_TOKEN; // Admin API access token (shpat_...)
const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-10";

export const DEMO_MODE = !(DOMAIN && TOKEN);

async function shopifyGraphQL(query, variables) {
  const res = await fetch(`https://${DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify API HTTP ${res.status}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(`Shopify API: ${body.errors.map((e) => e.message).join("; ")}`);
  return body.data;
}

// Strip characters that have meaning in Shopify's search syntax.
const cleanSearch = (s) => String(s).replace(/[():"\\]/g, " ").trim().slice(0, 100);

// ---------------- products ----------------

const PRODUCT_FIELDS = `
  id title handle vendor productType tags status
  description(truncateAt: 400)
  onlineStoreUrl
  totalInventory
  priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
  variants(first: 20) { nodes { title sku price availableForSale inventoryQuantity } }
`;

function shapeProduct(p) {
  return {
    title: p.title,
    handle: p.handle,
    vendor: p.vendor,
    type: p.productType,
    tags: p.tags,
    description: p.description,
    url: p.onlineStoreUrl,
    price_range: {
      min: `${p.priceRangeV2.minVariantPrice.amount} ${p.priceRangeV2.minVariantPrice.currencyCode}`,
      max: `${p.priceRangeV2.maxVariantPrice.amount} ${p.priceRangeV2.maxVariantPrice.currencyCode}`,
    },
    in_stock: p.totalInventory > 0 || p.variants.nodes.some((v) => v.availableForSale),
    variants: p.variants.nodes.map((v) => ({
      title: v.title,
      sku: v.sku,
      price: v.price,
      available: v.availableForSale,
    })),
  };
}

export async function searchProducts(query, limit = 5) {
  const q = cleanSearch(query);
  if (DEMO_MODE) return demoSearch(q, limit);
  const data = await shopifyGraphQL(
    `query($q: String!, $n: Int!) { products(first: $n, query: $q) { nodes { ${PRODUCT_FIELDS} } } }`,
    { q: `${q} status:active`, n: Math.min(Math.max(limit, 1), 10) },
  );
  return data.products.nodes.map(shapeProduct);
}

export async function getProduct(handle) {
  if (DEMO_MODE) return DEMO_PRODUCTS.find((p) => p.handle === handle) || null;
  const data = await shopifyGraphQL(
    `query($h: String!) { productByHandle(handle: $h) { ${PRODUCT_FIELDS} } }`,
    { h: String(handle).slice(0, 200) },
  );
  const p = data.productByHandle;
  return p && p.status === "ACTIVE" ? shapeProduct(p) : null;
}

// ---------------- orders ----------------

function shapeOrder(o) {
  return {
    order_number: o.name,
    placed_at: o.createdAt,
    payment_status: o.displayFinancialStatus,
    fulfillment_status: o.displayFulfillmentStatus,
    cancelled_at: o.cancelledAt,
    cancel_reason: o.cancelReason,
    total: `${o.totalPriceSet.shopMoney.amount} ${o.totalPriceSet.shopMoney.currencyCode}`,
    items: o.lineItems.nodes.map((li) => ({ title: li.title, variant: li.variantTitle, quantity: li.quantity })),
    ship_to: o.shippingAddress
      ? { city: o.shippingAddress.city, province: o.shippingAddress.province, country: o.shippingAddress.country }
      : null,
    shipments: o.fulfillments.map((f) => ({
      status: f.displayStatus,
      estimated_delivery: f.estimatedDeliveryAt,
      delivered_at: f.deliveredAt,
      tracking: f.trackingInfo.map((t) => ({ carrier: t.company, number: t.number, url: t.url })),
    })),
  };
}

/**
 * Look up one order. The caller must supply the email on the order: this is the
 * same "order number + email" check Shopify's own guest order lookup uses, so the
 * bot can never reveal someone else's order from an order number alone.
 */
export async function lookupOrder(orderNumber, email) {
  const num = String(orderNumber).replace(/[^0-9A-Za-z-]/g, "");
  const wantEmail = String(email).trim().toLowerCase();
  if (!num || !wantEmail) return { found: false, reason: "Order number and email are both required." };

  let order;
  if (DEMO_MODE) {
    order = DEMO_ORDERS.find((o) => o.name.replace("#", "") === num.replace(/^#/, ""));
  } else {
    const data = await shopifyGraphQL(
      `query($q: String!) {
        orders(first: 1, query: $q) { nodes {
          name email createdAt cancelledAt cancelReason
          displayFinancialStatus displayFulfillmentStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          lineItems(first: 30) { nodes { title variantTitle quantity } }
          shippingAddress { city province country }
          fulfillments(first: 10) { displayStatus estimatedDeliveryAt deliveredAt
            trackingInfo(first: 5) { company number url } }
        } }
      }`,
      { q: `name:#${num}` },
    );
    order = data.orders.nodes[0];
  }

  // Same answer whether the order is missing or the email is wrong - no enumeration.
  if (!order || (order.email || "").toLowerCase() !== wantEmail) {
    return {
      found: false,
      reason: "No order matches that order number and email. Ask the customer to double-check both.",
    };
  }
  return { found: true, order: shapeOrder(order) };
}

// ---------------- demo data ----------------

const DEMO_PRODUCTS = [
  {
    title: "Classic Cotton Tee", handle: "classic-cotton-tee", vendor: "Demo Co", type: "T-Shirts",
    tags: ["cotton", "basics"], description: "100% organic cotton crew-neck tee. Pre-shrunk, regular fit.",
    url: "https://example.com/products/classic-cotton-tee",
    price_range: { min: "24.00 USD", max: "24.00 USD" }, in_stock: true,
    variants: [
      { title: "S / Black", sku: "TEE-S-BLK", price: "24.00", available: true },
      { title: "M / Black", sku: "TEE-M-BLK", price: "24.00", available: true },
      { title: "L / White", sku: "TEE-L-WHT", price: "24.00", available: false },
    ],
  },
  {
    title: "Trail Running Shoes", handle: "trail-running-shoes", vendor: "Demo Co", type: "Shoes",
    tags: ["running", "outdoor", "waterproof"],
    description: "Lightweight waterproof trail shoes with a grippy Vibram outsole. True to size.",
    url: "https://example.com/products/trail-running-shoes",
    price_range: { min: "129.00 USD", max: "129.00 USD" }, in_stock: true,
    variants: [
      { title: "US 9", sku: "TRS-9", price: "129.00", available: true },
      { title: "US 10", sku: "TRS-10", price: "129.00", available: true },
      { title: "US 11", sku: "TRS-11", price: "129.00", available: false },
    ],
  },
  {
    title: "Insulated Water Bottle 750ml", handle: "insulated-bottle", vendor: "Demo Co", type: "Accessories",
    tags: ["bottle", "outdoor"], description: "Keeps drinks cold for 24h and hot for 12h. Dishwasher safe lid.",
    url: "https://example.com/products/insulated-bottle",
    price_range: { min: "32.00 USD", max: "32.00 USD" }, in_stock: false,
    variants: [{ title: "Default", sku: "BTL-750", price: "32.00", available: false }],
  },
];

function demoSearch(q, limit) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = DEMO_PRODUCTS.filter((p) => {
    const hay = `${p.title} ${p.type} ${p.tags.join(" ")} ${p.description}`.toLowerCase();
    return words.length === 0 || words.some((w) => hay.includes(w));
  });
  return hits.slice(0, limit);
}

const DEMO_ORDERS = [
  {
    name: "#1001", email: "jane@example.com", createdAt: "2026-11-25T14:02:00Z",
    cancelledAt: null, cancelReason: null,
    displayFinancialStatus: "PAID", displayFulfillmentStatus: "FULFILLED",
    totalPriceSet: { shopMoney: { amount: "153.00", currencyCode: "USD" } },
    lineItems: { nodes: [
      { title: "Trail Running Shoes", variantTitle: "US 10", quantity: 1 },
      { title: "Classic Cotton Tee", variantTitle: "M / Black", quantity: 1 },
    ] },
    shippingAddress: { city: "Austin", province: "Texas", country: "United States" },
    fulfillments: [{
      displayStatus: "IN_TRANSIT", estimatedDeliveryAt: "2026-12-05T00:00:00Z", deliveredAt: null,
      trackingInfo: [{ company: "UPS", number: "1Z999AA10123456784", url: "https://www.ups.com/track?tracknum=1Z999AA10123456784" }],
    }],
  },
  {
    name: "#1002", email: "sam@example.com", createdAt: "2026-12-01T09:30:00Z",
    cancelledAt: null, cancelReason: null,
    displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED",
    totalPriceSet: { shopMoney: { amount: "32.00", currencyCode: "USD" } },
    lineItems: { nodes: [{ title: "Insulated Water Bottle 750ml", variantTitle: "Default", quantity: 1 }] },
    shippingAddress: { city: "Denver", province: "Colorado", country: "United States" },
    fulfillments: [],
  },
];
