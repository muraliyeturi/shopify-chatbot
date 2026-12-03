/*
 * Storefront chat widget. Embed in your Shopify theme (theme.liquid, before </body>):
 *
 *   <script src="https://YOUR-CHATBOT-HOST/widget.js" defer
 *     data-store-name="{{ shop.name | escape }}"
 *     {% if customer %}
 *       data-customer-id="{{ customer.id }}"
 *       data-customer-name="{{ customer.first_name | escape }}"
 *       data-customer-email="{{ customer.email | escape }}"
 *     {% endif %}></script>
 */
(function () {
  "use strict";
  const script = document.currentScript;
  const cfg = {
    api: script.dataset.api || new URL(script.src).origin,
    storeName: script.dataset.storeName || "Support",
    color: script.dataset.color || "#1f6feb",
    customerId: script.dataset.customerId || null,
    customerName: script.dataset.customerName || null,
    customerEmail: script.dataset.customerEmail || null,
  };
  const LS_VISITOR = "scb_visitor_id";
  const LS_CONV = "scb_conversation_id";
  const LS_INTRO = "scb_intro_done";

  const state = {
    visitorId: localStorage.getItem(LS_VISITOR),
    conversationId: Number(localStorage.getItem(LS_CONV)) || null,
    customer: null,
    conversations: [],
    sending: false,
    view: "chat", // chat | history | intro
  };

  // ---------- DOM (shadow root keeps theme CSS out) ----------
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;z-index:2147483000;bottom:20px;right:20px;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .fab { width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;background:${cfg.color};color:#fff;
      box-shadow:0 4px 14px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center; }
    .fab svg { width:26px;height:26px; }
    .panel { display:none;position:absolute;bottom:70px;right:0;width:370px;max-width:calc(100vw - 40px);
      height:560px;max-height:calc(100vh - 110px);background:#fff;border-radius:14px;overflow:hidden;
      box-shadow:0 10px 40px rgba(0,0,0,.25);flex-direction:column;color:#1d1d1f;font-size:14px; }
    .panel.open { display:flex; }
    header { background:${cfg.color};color:#fff;padding:12px 14px;display:flex;align-items:center;gap:8px; }
    header .title { flex:1;font-weight:600;font-size:15px; }
    header .sub { font-size:12px;opacity:.85;font-weight:400; }
    header button { background:rgba(255,255,255,.18);border:0;color:#fff;border-radius:6px;padding:5px 8px;
      cursor:pointer;font-size:12px; }
    .body { flex:1;overflow-y:auto;padding:14px;background:#f6f7f9; }
    .msg { max-width:85%;padding:9px 12px;border-radius:12px;margin:0 0 8px;line-height:1.45;
      white-space:pre-wrap;word-wrap:break-word; }
    .msg.user { background:${cfg.color};color:#fff;margin-left:auto;border-bottom-right-radius:4px; }
    .msg.assistant { background:#fff;border:1px solid #e3e5e8;border-bottom-left-radius:4px; }
    .msg.error { background:#fff4f4;border:1px solid #f3c2c2;color:#8a1f1f; }
    .msg a { color:inherit;text-decoration:underline; }
    .typing { display:inline-flex;gap:4px;padding:12px; }
    .typing span { width:6px;height:6px;border-radius:50%;background:#9aa0a6;animation:b 1s infinite; }
    .typing span:nth-child(2){animation-delay:.15s} .typing span:nth-child(3){animation-delay:.3s}
    @keyframes b { 0%,60%,100%{transform:translateY(0)} 30%{transform:translateY(-4px)} }
    form.composer { display:flex;gap:8px;padding:10px;border-top:1px solid #e3e5e8;background:#fff; }
    textarea { flex:1;resize:none;border:1px solid #d0d4d9;border-radius:10px;padding:9px 10px;font-size:14px;
      height:40px;max-height:110px;outline:none; }
    textarea:focus { border-color:${cfg.color}; }
    .send { border:0;border-radius:10px;background:${cfg.color};color:#fff;padding:0 14px;cursor:pointer;font-weight:600; }
    .send:disabled { opacity:.5;cursor:default; }
    .chips { display:flex;flex-wrap:wrap;gap:6px;margin-top:4px; }
    .chip { border:1px solid ${cfg.color};color:${cfg.color};background:#fff;border-radius:16px;padding:5px 10px;
      font-size:13px;cursor:pointer; }
    .hist-item { background:#fff;border:1px solid #e3e5e8;border-radius:10px;padding:10px 12px;margin-bottom:8px;
      cursor:pointer; }
    .hist-item:hover { border-color:${cfg.color}; }
    .hist-item .meta { font-size:12px;color:#6b7075;margin-top:2px; }
    .intro label { display:block;font-size:13px;margin:10px 0 4px;color:#444; }
    .intro input { width:100%;padding:9px 10px;border:1px solid #d0d4d9;border-radius:8px;font-size:14px; }
    .intro .row { display:flex;gap:8px;margin-top:14px; }
    .intro .row button { flex:1;padding:9px;border-radius:8px;cursor:pointer;font-size:14px; }
    .btn-primary { border:0;background:${cfg.color};color:#fff; }
    .btn-ghost { border:1px solid #d0d4d9;background:#fff;color:#333; }
    .muted { color:#6b7075;font-size:13px; }
  </style>
  <div class="panel" role="dialog" aria-label="Chat with ${escapeHtml(cfg.storeName)}">
    <header>
      <div class="title">${escapeHtml(cfg.storeName)}<div class="sub">Ask about products or your order</div></div>
      <button type="button" data-act="history" title="Past conversations">History</button>
      <button type="button" data-act="new" title="Start a new conversation">New</button>
      <button type="button" data-act="close" aria-label="Close chat">✕</button>
    </header>
    <div class="body" aria-live="polite"></div>
    <form class="composer">
      <textarea placeholder="Type your question…" aria-label="Message" maxlength="2000"></textarea>
      <button class="send" type="submit">Send</button>
    </form>
  </div>
  <button class="fab" type="button" aria-label="Open chat">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg>
  </button>`;
  document.body.appendChild(host);

  const $ = (s) => root.querySelector(s);
  const panel = $(".panel");
  const body = $(".body");
  const form = $("form.composer");
  const input = $("textarea");
  const sendBtn = $(".send");

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }
  // Escape first, then turn URLs and **bold** into markup.
  function format(text) {
    return escapeHtml(text)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  }

  async function api(path, opts = {}) {
    const res = await fetch(cfg.api + path, {
      method: opts.body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || "Request failed"), { data });
    return data;
  }

  async function startSession(extra = {}) {
    const data = await api("/api/chat/session", {
      body: {
        visitorId: state.visitorId,
        shopifyCustomerId: cfg.customerId,
        name: extra.name || cfg.customerName,
        email: extra.email || cfg.customerEmail,
      },
    });
    state.visitorId = data.visitorId;
    state.customer = data.customer;
    state.conversations = data.conversations;
    localStorage.setItem(LS_VISITOR, data.visitorId);
  }

  // ---------- views ----------
  function addMessage(role, text) {
    const el = document.createElement("div");
    el.className = `msg ${role}`;
    el.innerHTML = format(text);
    body.appendChild(el);
    body.scrollTop = body.scrollHeight;
    return el;
  }

  function greet() {
    const name = state.customer?.name ? `, ${state.customer.name}` : "";
    addMessage("assistant", `Hi${name}! 👋 I can help you find products or check on an order. What can I do for you?`);
    const chips = document.createElement("div");
    chips.className = "chips";
    ["Where is my order?", "What's in stock?", "What's your return policy?"].forEach((q) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip";
      b.textContent = q;
      b.onclick = () => { chips.remove(); send(q); };
      chips.appendChild(b);
    });
    body.appendChild(chips);
  }

  async function showChat() {
    state.view = "chat";
    form.style.display = "flex";
    body.innerHTML = "";
    if (state.conversationId) {
      try {
        const data = await api(`/api/chat/conversations/${state.conversationId}/messages?visitorId=${state.visitorId}`);
        if (data.conversation.status === "closed") throw new Error("closed");
        if (data.messages.length === 0) greet();
        data.messages.forEach((m) => addMessage(m.role, m.content));
        return;
      } catch {
        state.conversationId = null;
        localStorage.removeItem(LS_CONV);
      }
    }
    greet();
  }

  async function showHistory() {
    state.view = "history";
    form.style.display = "none";
    body.innerHTML = '<div class="muted">Loading…</div>';
    await startSession();
    body.innerHTML = "";
    if (!state.conversations.length) {
      body.innerHTML = '<p class="muted">No past conversations yet.</p>';
      return;
    }
    state.conversations.forEach((c) => {
      const el = document.createElement("div");
      el.className = "hist-item";
      const when = new Date(c.last_message_at.replace(" ", "T") + "Z").toLocaleString();
      el.innerHTML = `<strong>${escapeHtml(c.topic)} conversation</strong>
        <div class="meta">${when} · ${c.message_count} messages · ${c.status}</div>`;
      el.onclick = async () => {
        state.conversationId = c.id;
        localStorage.setItem(LS_CONV, c.id);
        await showChat();
        if (c.status === "closed") {
          // Closed chats are shown read-only; sending starts a new one.
          const data = await api(`/api/chat/conversations/${c.id}/messages?visitorId=${state.visitorId}`);
          body.innerHTML = "";
          data.messages.forEach((m) => addMessage(m.role, m.content));
          const note = document.createElement("p");
          note.className = "muted";
          note.textContent = "This conversation is closed. Send a message to start a new one.";
          body.appendChild(note);
          form.style.display = "flex";
        }
      };
      body.appendChild(el);
    });
  }

  function showIntro() {
    state.view = "intro";
    form.style.display = "none";
    body.innerHTML = `
      <div class="intro">
        <p>Hi! Before we start, tell us who you are so we can keep your chat history. <span class="muted">(optional)</span></p>
        <label>Name<input name="name" autocomplete="given-name" maxlength="100"></label>
        <label>Email<input name="email" type="email" autocomplete="email" maxlength="200"></label>
        <div class="row">
          <button type="button" class="btn-ghost" data-act="skip">Skip</button>
          <button type="button" class="btn-primary" data-act="save">Start chat</button>
        </div>
      </div>`;
    const finish = async (save) => {
      const name = save ? body.querySelector('[name="name"]').value.trim() : "";
      const email = save ? body.querySelector('[name="email"]').value.trim() : "";
      localStorage.setItem(LS_INTRO, "1");
      await startSession({ name, email });
      showChat();
    };
    body.querySelector('[data-act="skip"]').onclick = () => finish(false);
    body.querySelector('[data-act="save"]').onclick = () => finish(true);
  }

  async function send(text) {
    text = text.trim();
    if (!text || state.sending) return;
    state.sending = true;
    sendBtn.disabled = true;
    root.querySelectorAll(".chips").forEach((c) => c.remove());
    if (body.querySelector(".muted")) {
      // Sending from a closed conversation starts a fresh one.
      state.conversationId = null;
      body.innerHTML = "";
    }
    addMessage("user", text);
    const typing = document.createElement("div");
    typing.className = "msg assistant typing";
    typing.innerHTML = "<span></span><span></span><span></span>";
    body.appendChild(typing);
    body.scrollTop = body.scrollHeight;
    try {
      const data = await api("/api/chat/message", {
        body: { visitorId: state.visitorId, conversationId: state.conversationId, text },
      });
      state.conversationId = data.conversationId;
      localStorage.setItem(LS_CONV, data.conversationId);
      typing.remove();
      addMessage("assistant", data.reply);
    } catch (err) {
      typing.remove();
      if (err.data?.conversationId) {
        state.conversationId = err.data.conversationId;
        localStorage.setItem(LS_CONV, err.data.conversationId);
      }
      addMessage("error", err.message);
    } finally {
      state.sending = false;
      sendBtn.disabled = false;
      input.focus();
    }
  }

  // ---------- events ----------
  let initialised = false;
  $(".fab").onclick = async () => {
    panel.classList.toggle("open");
    if (!panel.classList.contains("open") || initialised) return;
    initialised = true;
    try {
      await startSession();
      const known = state.customer?.email || cfg.customerEmail;
      if (!known && !localStorage.getItem(LS_INTRO)) showIntro();
      else await showChat();
    } catch {
      body.innerHTML = "";
      addMessage("error", "Chat is unavailable right now. Please try again later.");
      initialised = false;
    }
    input.focus();
  };

  root.querySelector("header").onclick = async (e) => {
    const act = e.target.closest("button")?.dataset.act;
    if (act === "close") panel.classList.remove("open");
    if (act === "history") showHistory();
    if (act === "new") {
      if (state.conversationId) {
        api(`/api/chat/conversations/${state.conversationId}/close`, { body: { visitorId: state.visitorId } }).catch(() => {});
      }
      state.conversationId = null;
      localStorage.removeItem(LS_CONV);
      showChat();
    }
  };

  form.onsubmit = (e) => {
    e.preventDefault();
    const text = input.value;
    input.value = "";
    send(text);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
  });
})();
