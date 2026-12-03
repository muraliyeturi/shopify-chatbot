"use strict";
const $ = (id) => document.getElementById(id);
const PAGE = 25;
const state = { offset: 0, total: 0, selected: null, search: "", topic: "" };

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// SQLite timestamps are UTC "YYYY-MM-DD HH:MM:SS".
const toDate = (s) => new Date(s.replace(" ", "T") + "Z");
const fmtTime = (s) => toDate(s).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
function ago(s) {
  const sec = Math.max(0, (Date.now() - toDate(s)) / 1000);
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ago`;
  return fmtTime(s);
}
const who = (r) => r.name || r.email || `Guest #${r.customer_id}`;

async function get(url) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

// ---------- stats ----------
async function loadStats() {
  const s = await get("/admin/api/stats");
  const tiles = [
    ["Active now", s.activeNow, "conversations with a message in the last 15 min"],
    ["Conversations today", s.conversationsToday],
    ["Total conversations", s.totalConversations],
    ["Customers", s.totalCustomers],
    ["Questions asked", s.customerQuestions],
    ["Avg. questions / conversation", s.avgMessagesPerConversation],
  ];
  $("tiles").innerHTML = tiles
    .map(([label, value, title]) => `<div class="card tile" ${title ? `title="${esc(title)}"` : ""}>
      <div class="label">${esc(label)}</div><div class="value">${esc(value)}</div></div>`)
    .join("");
  drawPerDay(s.perDay);
  drawTopics(s.topics);
  $("questions").innerHTML = s.recentQuestions.length
    ? s.recentQuestions
        .map((q) => `<div class="q" data-id="${q.conversation_id}">
          <div class="q-text">${esc(q.content)}</div>
          <div class="q-meta">${esc(q.customer)} · <span class="badge">${esc(q.topic)}</span> · ${ago(q.created_at)}</div></div>`)
        .join("")
    : '<div class="empty">No questions yet.</div>';
  $("updated").textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

// Single-series bar chart, one bar per day (zero-filled), hover tooltip per bar.
function drawPerDay(rows) {
  const counts = new Map(rows.map((r) => [r.day, r.conversations]));
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - i);
    const key = d.toISOString().slice(0, 10);
    days.push({ key, n: counts.get(key) || 0 });
  }
  const W = 700, H = 200, padL = 30, padB = 22, padT = 10;
  const max = Math.max(1, ...days.map((d) => d.n));
  const niceMax = max <= 4 ? max : Math.ceil(max / 4) * 4;
  const plotW = W - padL, plotH = H - padB - padT;
  const slot = plotW / days.length;
  const barW = Math.max(4, slot - 6); // ~6px gap between bars
  const y = (v) => padT + plotH - (v / niceMax) * plotH;

  let svg = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="New conversations per day">`;
  const ticks = niceMax <= 4 ? niceMax : 4;
  for (let i = 0; i <= ticks; i++) {
    const v = Math.round((niceMax / ticks) * i);
    svg += `<line x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)" stroke-width="1"/>
      <text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  }
  days.forEach((d, i) => {
    const x = padL + i * slot + (slot - barW) / 2;
    const h = (d.n / niceMax) * plotH;
    const top = padT + plotH - h;
    // Rounded top, square base anchored on the baseline.
    const r = Math.min(4, barW / 2, h);
    if (d.n > 0) {
      svg += `<path fill="var(--series-1)" d="M${x},${padT + plotH} V${top + r} Q${x},${top} ${x + r},${top}
        H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${padT + plotH} Z"/>`;
    }
    // Invisible hit target covering the whole slot.
    svg += `<rect x="${padL + i * slot}" y="${padT}" width="${slot}" height="${plotH}" fill="transparent"
      data-tip="${esc(`${new Date(d.key + "T00:00:00Z").toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" })}: ${d.n} conversation${d.n === 1 ? "" : "s"}`)}"/>`;
    if (i % 2 === 1 || days.length <= 7) {
      svg += `<text x="${padL + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle">${d.key.slice(5).replace("-", "/")}</text>`;
    }
  });
  svg += "</svg>";
  const el = $("perDay");
  el.innerHTML = svg + '<div class="tooltip"></div>';
  const tip = el.querySelector(".tooltip");
  el.querySelectorAll("rect[data-tip]").forEach((r) => {
    r.addEventListener("mousemove", (e) => {
      const box = el.getBoundingClientRect();
      tip.textContent = r.dataset.tip;
      tip.style.display = "block";
      tip.style.left = `${Math.min(e.clientX - box.left + 12, box.width - 150)}px`;
      tip.style.top = `${e.clientY - box.top - 30}px`;
    });
    r.addEventListener("mouseleave", () => (tip.style.display = "none"));
  });
}

function drawTopics(rows) {
  if (!rows.length) {
    $("topics").innerHTML = '<div class="empty">No conversations yet.</div>';
    return;
  }
  const max = Math.max(...rows.map((r) => r.conversations));
  $("topics").innerHTML = rows
    .map((r) => `<div class="topic-row" title="${esc(r.topic)}: ${r.conversations} conversations">
      <span>${esc(r.topic)}</span>
      <div><div class="topic-bar" style="width:${(r.conversations / max) * 100}%"></div></div>
      <span class="n">${r.conversations}</span></div>`)
    .join("");
}

// ---------- conversation list ----------
async function loadConversations() {
  const q = new URLSearchParams({ limit: PAGE, offset: state.offset, search: state.search, topic: state.topic });
  const { total, rows } = await get(`/admin/api/conversations?${q}`);
  state.total = total;
  $("convRows").innerHTML = rows.length
    ? rows
        .map((r) => `<tr data-id="${r.id}" class="${r.id === state.selected ? "sel" : ""}">
          <td>${esc(who(r))}${r.email && r.name ? `<div class="muted" style="font-size:12px">${esc(r.email)}</div>` : ""}</td>
          <td><div class="ellipsis">${esc(r.first_question || "—")}</div></td>
          <td><span class="badge">${esc(r.topic)}</span></td>
          <td>${Math.ceil(r.message_count / 2)}</td>
          <td style="white-space:nowrap">${ago(r.last_message_at)}</td></tr>`)
        .join("")
    : '<tr><td colspan="5" class="empty">No conversations match.</td></tr>';
  const from = total ? state.offset + 1 : 0;
  $("pageInfo").textContent = `${from}–${Math.min(state.offset + PAGE, total)} of ${total}`;
  $("prev").disabled = state.offset === 0;
  $("next").disabled = state.offset + PAGE >= total;
}

async function openConversation(id) {
  state.selected = id;
  document.querySelectorAll("#convRows tr").forEach((tr) => tr.classList.toggle("sel", Number(tr.dataset.id) === id));
  const c = await get(`/admin/api/conversations/${id}`);
  $("detailTitle").innerHTML = `Conversation #${c.id} · ${esc(who(c))} <span class="badge">${esc(c.topic)}</span>`;
  const head = `<div class="muted" style="font-size:12px;margin-bottom:6px">
      ${c.email ? `Email: ${esc(c.email)} · ` : ""}${c.shopify_customer_id ? `Shopify customer ${esc(c.shopify_customer_id)} · ` : ""}
      Started ${fmtTime(c.started_at)} · ${esc(c.status)}
    </div>
    ${c.otherConversations.length
      ? `<div class="muted" style="font-size:12px;margin-bottom:8px">Other conversations by this customer:
          ${c.otherConversations.map((o) => `<span class="linkish" data-open="${o.id}">#${o.id} (${esc(o.topic)})</span>`).join(", ")}</div>`
      : ""}`;
  const msgs = c.messages
    .map((m) => `<div class="bubble ${m.role}">
      <div class="who">${m.role === "user" ? esc(who(c)) : "Bot"} · ${fmtTime(m.created_at)}
        ${m.tools_used.length ? ` · looked up: ${m.tools_used.map(esc).join(", ")}` : ""}</div>${esc(m.content)}</div>`)
    .join("");
  $("detail").innerHTML = head + (msgs || '<div class="empty">No messages.</div>');
}

// ---------- events ----------
$("convRows").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr) openConversation(Number(tr.dataset.id));
});
$("questions").addEventListener("click", (e) => {
  const q = e.target.closest(".q");
  if (q) openConversation(Number(q.dataset.id)).then(() => $("detail").scrollIntoView({ behavior: "smooth" }));
});
$("detail").addEventListener("click", (e) => {
  const id = e.target.dataset.open;
  if (id) openConversation(Number(id));
});
let searchTimer;
$("search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = e.target.value.trim();
    state.offset = 0;
    loadConversations();
  }, 250);
});
$("topicFilter").addEventListener("change", (e) => {
  state.topic = e.target.value;
  state.offset = 0;
  loadConversations();
});
$("prev").onclick = () => { state.offset = Math.max(0, state.offset - PAGE); loadConversations(); };
$("next").onclick = () => { state.offset += PAGE; loadConversations(); };

async function refresh(reloadDetail = true) {
  try {
    await Promise.all([loadStats(), loadConversations()]);
    if (reloadDetail && state.selected) await openConversation(state.selected);
  } catch (err) {
    $("updated").textContent = `Refresh failed: ${err.message}`;
  }
}
$("refresh").onclick = () => refresh(true);
refresh();
// Auto-refresh stats and the list; the open transcript reloads only on Refresh so it doesn't jump while you read.
setInterval(() => refresh(false), 15000);
