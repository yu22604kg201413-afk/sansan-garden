const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const esbuild = require("esbuild");
const createLiveOps = require("./liveops");
let liveOps = null;

const INQUIRY_WEBHOOK_URL = process.env.INQUIRY_WEBHOOK_URL || "";
const INQUIRY_CATEGORY_LABELS = {
  bug: "不具合・エラー報告",
  billing: "メダル・チケットについて",
  account: "アカウント・データ連携",
  feedback: "ご意見・ご要望",
  other: "その他",
};
const inquiryCooldowns = new Map();
const recentInquiries = [];

async function notifyInquiryWebhook(entry) {
  if (!INQUIRY_WEBHOOK_URL) return;
  try {
    await fetch(INQUIRY_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        embeds: [{
          title: `📩 新規お問い合わせ [${entry.id}]`,
          color: 0xf6c453,
          fields: [
            { name: "種別", value: INQUIRY_CATEGORY_LABELS[entry.category] || entry.category, inline: true },
            { name: "プレイヤー", value: `${entry.playerName} (${entry.userId})`, inline: true },
            { name: "環境", value: `Ver.${entry.appVersion} / ${entry.screen}`, inline: true },
            { name: "返信先連絡先", value: entry.contact || "未記入", inline: false },
            { name: "お問い合わせ内容", value: entry.body.slice(0, 1000), inline: false },
          ],
          timestamp: entry.createdAt,
        }],
      }),
    });
  } catch (err) {
    console.error("[INQUIRY WEBHOOK ERROR]", err && err.message ? err.message : err);
  }
}

const PORT = process.env.PORT || 3000;
const CONFIG_PATH = path.join(__dirname, "config.json");
const DATA_PATH = path.join(__dirname, "players_data.json");
const STATS_PATH = path.join(__dirname, "server_stats.json");
const ACTIVE_ROUND_PATH = path.join(__dirname, "active_round.json");
const INQUIRIES_PATH = path.join(__dirname, "inquiries.json");
const BGM_DIR = path.join(__dirname, "bgm");
const ASSETS_DIR = path.join(__dirname, "assets");
const UPSTASH_PLAYERS_KEY = "sansan_garden_players_net_v1";
const UPSTASH_STATS_KEY = "sansan_garden_server_v3";
const UPSTASH_ACTIVE_ROUND_KEY = "sansan_garden_active_round_v1";
const UPSTASH_INQUIRIES_KEY = "sansan_garden_inquiries_v1";

function restoreInquiriesFromArray(raw) {
  if (!Array.isArray(raw)) return;
  const cleaned = [];
  for (const it of raw) {
    if (!it || typeof it !== "object" || !it.id) continue;
    cleaned.push({
      id: String(it.id),
      category: INQUIRY_CATEGORY_LABELS[it.category] ? it.category : "other",
      contact: String(it.contact || "").slice(0, 80),
      body: String(it.body || "").slice(0, 1000),
      userId: String(it.userId || "未取得"),
      playerName: String(it.playerName || "未設定"),
      appVersion: String(it.appVersion || "-").slice(0, 20),
      screen: String(it.screen || "-").slice(0, 20),
      createdAt: String(it.createdAt || new Date().toISOString()),
      resolved: Boolean(it.resolved),
    });
  }
  recentInquiries.splice(0, recentInquiries.length, ...cleaned.slice(0, 100));
}

async function saveInquiriesNow() {
  const payload = JSON.stringify(recentInquiries.slice(0, 100));
  if (useUpstash) {
    try {
      await upstashCommand(["SET", UPSTASH_INQUIRIES_KEY, payload]);
    } catch (e) {
      console.error("Upstash問い合わせ保存エラー:", e.message || e);
    }
  } else {
    try {
      const tmpPath = `${INQUIRIES_PATH}.tmp`;
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, INQUIRIES_PATH);
    } catch (e) {
      console.error("ローカル問い合わせ保存エラー:", e.message || e);
    }
  }
}

const cleanEnv = (v) => String(v || "").trim().replace(/^["']|["']$/g, "");
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

let localConfig = {};
if (fs.existsSync(CONFIG_PATH)) {
  try { localConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")); } catch (e) {}
}
const discordConfig = {
  DISCORD_CLIENT_ID: cleanEnv(process.env.DISCORD_CLIENT_ID || localConfig.DISCORD_CLIENT_ID),
  DISCORD_CLIENT_SECRET: cleanEnv(process.env.DISCORD_CLIENT_SECRET || localConfig.DISCORD_CLIENT_SECRET),
};
const upstashConfig = {
  url: cleanEnv(process.env.UPSTASH_REDIS_REST_URL || localConfig.UPSTASH_REDIS_REST_URL).replace(/\/+$/, ""),
  token: cleanEnv(process.env.UPSTASH_REDIS_REST_TOKEN || localConfig.UPSTASH_REDIS_REST_TOKEN),
};
const useUpstash = Boolean(upstashConfig.url && upstashConfig.token);
const NAME_CHANGE_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;
const INBOX_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;

const ITEM_DEFS = {
  happy_clover: {
    id: "happy_clover",
    name: "幸せのクローバー",
    category: "boost",
    image: "/assets/happy_clover.png",
    bgMode: "dark",
    desc: "通常ゲームの配当が2倍になります（効果は1ゲームのみ、追加付与上限合計200枚）。",
    effectUses: 1,
    bonusCap: 200,
    defaultExpireDays: 30,
    usable: true,
    effect: { cloverBuff: true },
  },
  medal_pouch_100: {
    id: "medal_pouch_100",
    name: "メダル袋(100)",
    category: "other",
    image: "",
    bgMode: "none",
    desc: "使用するとメダルを100枚獲得します。",
    effectUses: 1,
    bonusCap: 100,
    defaultExpireDays: 0,
    usable: true,
    effect: { medals: 100 },
  },
  medal_pouch_500: {
    id: "medal_pouch_500",
    name: "メダル袋(500)",
    category: "other",
    image: "",
    bgMode: "none",
    desc: "使用するとメダルを500枚獲得します。",
    effectUses: 1,
    bonusCap: 500,
    defaultExpireDays: 0,
    usable: true,
    effect: { medals: 500 },
  },
  medal_pouch_1000: {
    id: "medal_pouch_1000",
    name: "メダル袋(1,000)",
    category: "other",
    image: "",
    bgMode: "none",
    desc: "使用するとメダルを1,000枚獲得します。",
    effectUses: 1,
    bonusCap: 1000,
    defaultExpireDays: 0,
    usable: true,
    effect: { medals: 1000 },
  },
  medal_pouch_100k: {
    id: "medal_pouch_100k",
    name: "メダル袋（100k）",
    category: "other",
    image: "",
    bgMode: "none",
    desc: "使用するとメダルを100,000枚獲得します。",
    effectUses: 1,
    bonusCap: 100000,
    defaultExpireDays: 0,
    usable: true,
    effect: { medals: 100000 },
  },
  free_ticket_box_10: {
    id: "free_ticket_box_10",
    name: "無償チケット引換券(10)",
    category: "ticket",
    image: "",
    bgMode: "none",
    desc: "使用すると無償さんさんチケットを10枚獲得します。",
    effectUses: 1,
    bonusCap: 10,
    defaultExpireDays: 0,
    usable: true,
    effect: { ticketsFree: 10 },
  },
  garden_clover: {
    id: "garden_clover",
    name: "幸運のクローバー",
    category: "other",
    image: "/assets/happy_clover.png",
    bgMode: "dark",
    desc: "記念コレクションアイテム。今後の機能で使用予定です。",
    effectUses: 0,
    bonusCap: 0,
    defaultExpireDays: 0,
    usable: false,
    effect: null,
  },
};

const MISSION_DEFS = [
  {
    id: "daily_payout_1500",
    category: "daily",
    title: "ワンダフルガーデンで配当を合計1500枚以上獲得する。",
    metric: "payout",
    target: 1500,
    rewards: {
      exp: 30,
      items: [{ itemId: "happy_clover", amount: 1 }],
    },
  },
  {
    id: "main_first_login",
    category: "main",
    title: "初めてログインする。",
    metric: "login",
    target: 1,
    rewards: {
      exp: 100,
      items: [{ itemId: "medal_pouch_100k", amount: 1 }],
    },
  },
];

function getJstMissionDayKey(ms = Date.now()) {
  return getJstDateString(ms - 5 * 60 * 60 * 1000);
}
function getExpRequiredForLevel(level) {
  const lv = Math.max(1, Math.floor(Number(level) || 1));
  return 100 + (lv - 1) * 50;
}
function addPlayerExp(p, amount) {
  const gain = Math.max(0, Math.floor(Number(amount) || 0));
  if (!p || gain <= 0) return { gainedExp: 0, leveledUp: 0, level: p ? (p.level || 1) : 1 };
  p.level = Math.max(1, Math.floor(Number(p.level) || 1));
  p.exp = Math.max(0, Math.floor(Number(p.exp) || 0)) + gain;
  p.totalExp = Math.max(0, Math.floor(Number(p.totalExp) || 0)) + gain;
  let leveledUp = 0;
  while (p.exp >= getExpRequiredForLevel(p.level)) {
    p.exp -= getExpRequiredForLevel(p.level);
    p.level += 1;
    leveledUp += 1;
  }
  if (leveledUp > 0) {
    for (const c of wss.clients) {
      if (c.readyState === 1 && c.playerId === p.id) {
        c.send(JSON.stringify({ type: "notice", text: `LEVEL UP！ Lv.${p.level} になりました！` }));
        c.send(JSON.stringify({ type: "sfx", name: "special" }));
      }
    }
  }
  return { gainedExp: gain, leveledUp, level: p.level };
}
function getEffectiveItemDef(itemId) {
  return (liveOps && liveOps.getItemDef(itemId)) || ITEM_DEFS[itemId] || null;
}
function getEffectiveMissionDefs() {
  return liveOps ? liveOps.getAllMissionDefs() : MISSION_DEFS;
}
function getActiveMissionDefs(p) {
  return liveOps ? liveOps.getActiveMissionDefsForPlayer(p) : MISSION_DEFS;
}
function normalizePlayerMissions(raw, nowMs = Date.now()) {
  const todayKey = getJstMissionDayKey(nowMs);
  const base = { dailyDayKey: todayKey, progress: {}, claimed: {} };
  if (!raw || typeof raw !== "object") return base;
  const isSameDaily = raw.dailyDayKey === todayKey;
  const rawProg = (raw.progress && typeof raw.progress === "object") ? raw.progress : {};
  const rawClaim = (raw.claimed && typeof raw.claimed === "object") ? raw.claimed : {};
  const defs = getEffectiveMissionDefs();
  const dailyIds = new Set(defs.filter((d) => d.category === "daily").map((d) => d.id));
  for (const [id, val] of Object.entries(rawProg)) {
    if (dailyIds.has(id) && !isSameDaily) continue;
    const v = Math.max(0, Math.floor(Number(val) || 0));
    if (v > 0) base.progress[id] = v;
  }
  for (const [id, flag] of Object.entries(rawClaim)) {
    if (dailyIds.has(id) && !isSameDaily) continue;
    if (flag) base.claimed[id] = true;
  }
  return base;
}
function ensurePlayerMissions(p, nowMs = Date.now()) {
  if (!p) return false;
  const todayKey = getJstMissionDayKey(nowMs);
  if (!p.missions || typeof p.missions !== "object") {
    p.missions = normalizePlayerMissions(null, nowMs);
    return true;
  }
  if (p.missions.dailyDayKey !== todayKey) {
    p.missions.dailyDayKey = todayKey;
    if (!p.missions.progress || typeof p.missions.progress !== "object") p.missions.progress = {};
    if (!p.missions.claimed || typeof p.missions.claimed !== "object") p.missions.claimed = {};
    for (const def of getEffectiveMissionDefs()) {
      if (def.category === "daily") {
        delete p.missions.progress[def.id];
        delete p.missions.claimed[def.id];
      }
    }
    return true;
  }
  return false;
}
function addMissionProgress(p, metric, delta) {
  const add = Math.max(0, Math.floor(Number(delta) || 0));
  if (!p || add <= 0) return;
  ensurePlayerMissions(p);
  for (const def of getActiveMissionDefs(p)) {
    if (def.metric !== metric) continue;
    if (p.missions.claimed[def.id]) continue;
    const prev = Math.max(0, Math.floor(Number(p.missions.progress[def.id]) || 0));
    const next = Math.min(def.target, prev + add);
    p.missions.progress[def.id] = next;
    if (prev < def.target && next >= def.target) {
      for (const c of wss.clients) {
        if (c.readyState === 1 && c.playerId === p.id) {
          c.send(JSON.stringify({ type: "notice", text: `ミッション達成！メニューの「ミッション」から報酬を受け取れます` }));
        }
      }
    }
  }
}
function getNextDailyMissionResetMs(nowMs = Date.now()) {
  const dayKey = getJstMissionDayKey(nowMs);
  return Date.parse(`${dayKey}T05:00:00+09:00`) + 24 * 60 * 60 * 1000;
}
function buildClientMissionsList(p) {
  ensurePlayerMissions(p);
  const dailyResetAt = getNextDailyMissionResetMs();
  return getActiveMissionDefs(p).map((def) => {
    const progress = Math.min(def.target, Math.max(0, Math.floor(Number(p.missions.progress[def.id]) || 0)));
    const claimed = Boolean(p.missions.claimed[def.id]);
    const rewardLabels = [];
    const rewardsList = [];
    if (def.rewards && def.rewards.exp) {
      rewardLabels.push(`${def.rewards.exp} EXP`);
      rewardsList.push({ kind: "exp", itemId: "exp", name: "EXP", image: "/assets/exp.jpg", bgMode: "light", amount: def.rewards.exp });
    }
    if (def.rewards && Array.isArray(def.rewards.items)) {
      for (const it of def.rewards.items) {
        const idef = getEffectiveItemDef(it.itemId);
        rewardLabels.push(`${idef ? idef.name : it.itemId} ×${it.amount}`);
        rewardsList.push({
          kind: "item",
          itemId: it.itemId,
          name: idef ? idef.name : it.itemId,
          image: idef ? (idef.image || "") : "",
          bgMode: idef ? (idef.bgMode || "none") : "none",
          amount: it.amount,
        });
      }
    }
    const expiresAt = def.category === "daily" ? dailyResetAt : (Number(def.endAt || def.expiresAt) || 0);
    return {
      id: def.id,
      category: def.category,
      title: def.title,
      progress,
      target: def.target,
      completed: progress >= def.target,
      claimed,
      expiresAt,
      testOnly: Boolean(def.testOnly),
      rewardText: rewardLabels.join(" ＆ "),
      rewardsList,
    };
  });
}
function normalizePlayerItems(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const qty = Math.max(0, Math.floor(Number(v) || 0));
    if (qty > 0 && typeof k === "string" && k.trim()) out[k.trim()] = qty;
  }
  return out;
}
function getDefaultItemExpiresAt(itemId, nowMs = Date.now()) {
  const def = getEffectiveItemDef(itemId);
  if (def && def.defaultExpireDays > 0) return nowMs + def.defaultExpireDays * 24 * 60 * 60 * 1000;
  return 0;
}
function normalizePlayerItemLots(rawLots, legacyItems, nowMs = Date.now()) {
  const lots = {};
  if (rawLots && typeof rawLots === "object") {
    for (const [itemId, arr] of Object.entries(rawLots)) {
      if (!Array.isArray(arr) || !itemId.trim()) continue;
      const clean = [];
      for (const entry of arr) {
        if (!entry || typeof entry !== "object") continue;
        const count = Math.max(0, Math.floor(Number(entry.count) || 0));
        const expiresAt = Math.max(0, Math.floor(Number(entry.expiresAt) || 0));
        if (count <= 0) continue;
        if (expiresAt > 0 && expiresAt <= nowMs) continue;
        clean.push({ count, expiresAt });
      }
      if (clean.length > 0) lots[itemId.trim()] = clean;
    }
  }
  const legacy = normalizePlayerItems(legacyItems);
  for (const [itemId, qty] of Object.entries(legacy)) {
    if (!lots[itemId]) {
      lots[itemId] = [{ count: qty, expiresAt: getDefaultItemExpiresAt(itemId, nowMs) }];
    }
  }
  return lots;
}
function syncItemsCountFromLots(p) {
  const bag = {};
  if (p && p.itemLots && typeof p.itemLots === "object") {
    for (const [itemId, arr] of Object.entries(p.itemLots)) {
      if (!Array.isArray(arr)) continue;
      const sum = arr.reduce((acc, e) => acc + Math.max(0, Math.floor(Number(e && e.count) || 0)), 0);
      if (sum > 0) bag[itemId] = sum;
    }
  }
  p.items = bag;
}
function prunePlayerItems(p, nowMs = Date.now()) {
  if (!p) return false;
  if (!p.itemLots || typeof p.itemLots !== "object") {
    p.itemLots = normalizePlayerItemLots(null, p.items, nowMs);
    syncItemsCountFromLots(p);
    return false;
  }
  let changed = false;
  for (const itemId of Object.keys(p.itemLots)) {
    const arr = Array.isArray(p.itemLots[itemId]) ? p.itemLots[itemId] : [];
    const next = arr.filter((e) => e && Number(e.count) > 0 && (Number(e.expiresAt) === 0 || Number(e.expiresAt) > nowMs));
    if (next.length !== arr.length) changed = true;
    if (next.length > 0) p.itemLots[itemId] = next;
    else delete p.itemLots[itemId];
  }
  syncItemsCountFromLots(p);
  return changed;
}
function addPlayerItem(p, itemId, amount = 1, customExpiresAt = null, nowMs = Date.now()) {
  const qty = Math.max(1, Math.floor(Number(amount) || 1));
  if (!p || !itemId) return;
  prunePlayerItems(p, nowMs);
  const expAt = customExpiresAt !== null ? Math.max(0, Math.floor(Number(customExpiresAt) || 0)) : getDefaultItemExpiresAt(itemId, nowMs);
  if (!Array.isArray(p.itemLots[itemId])) p.itemLots[itemId] = [];
  const expDay = expAt > 0 ? getJstDateString(expAt) : "none";
  const same = p.itemLots[itemId].find((e) => (e.expiresAt > 0 ? getJstDateString(e.expiresAt) : "none") === expDay);
  if (same) { same.count += qty; if (expAt > same.expiresAt) same.expiresAt = expAt; }
  else p.itemLots[itemId].push({ count: qty, expiresAt: expAt });
  syncItemsCountFromLots(p);
}
function consumePlayerItem(p, itemId, amount = 1, nowMs = Date.now()) {
  prunePlayerItems(p, nowMs);
  const arr = p.itemLots && p.itemLots[itemId];
  if (!Array.isArray(arr) || arr.length === 0) return false;
  const total = arr.reduce((a, e) => a + e.count, 0);
  if (total < amount) return false;
  arr.sort((a, b) => (a.expiresAt || Number.MAX_SAFE_INTEGER) - (b.expiresAt || Number.MAX_SAFE_INTEGER));
  let rem = amount;
  for (let i = 0; i < arr.length && rem > 0; i++) {
    const take = Math.min(arr[i].count, rem);
    arr[i].count -= take;
    rem -= take;
  }
  p.itemLots[itemId] = arr.filter((e) => e.count > 0);
  if (p.itemLots[itemId].length === 0) delete p.itemLots[itemId];
  syncItemsCountFromLots(p);
  return true;
}
function normalizePlayerInbox(raw, nowMs = Date.now()) {
  if (!Array.isArray(raw)) return [];
  const list = [];
  for (const it of raw) {
    if (!it || typeof it !== "object" || !it.id) continue;
    const createdAt = Math.max(0, Math.floor(Number(it.createdAt) || nowMs));
    const expiresAt = Math.max(createdAt, Math.floor(Number(it.expiresAt) || (createdAt + INBOX_EXPIRE_MS)));
    if (expiresAt <= nowMs) continue;
    const amount = Math.max(1, Math.floor(Number(it.amount) || 1));
    list.push({
      id: String(it.id),
      title: String(it.title || "プレゼント").slice(0, 40),
      message: String(it.message || "").slice(0, 120),
      kind: ["medals", "ticketsFree", "ticketsPaid", "item", "exp"].includes(it.kind) ? it.kind : "medals",
      itemId: it.itemId ? String(it.itemId) : "",
      amount,
      createdAt,
      expiresAt,
    });
  }
  return list.slice(-100);
}
function prunePlayerInbox(p, nowMs = Date.now()) {
  if (!p) return false;
  if (!Array.isArray(p.inbox)) { p.inbox = []; return false; }
  const before = p.inbox.length;
  p.inbox = p.inbox.filter((it) => it && Number(it.expiresAt) > nowMs);
  return p.inbox.length !== before;
}
function addInboxReward(p, { title, message = "", kind = "medals", itemId = "", amount = 1 }, nowMs = Date.now()) {
  if (!p) return null;
  prunePlayerInbox(p, nowMs);
  const entry = {
    id: `inb_${nowMs}_${crypto.randomBytes(4).toString("hex")}`,
    title: String(title || "プレゼント").slice(0, 40),
    message: String(message || "").slice(0, 120),
    kind: ["medals", "ticketsFree", "ticketsPaid", "item", "exp"].includes(kind) ? kind : "medals",
    itemId: itemId ? String(itemId) : "",
    amount: Math.max(1, Math.floor(Number(amount) || 1)),
    createdAt: nowMs,
    expiresAt: nowMs + INBOX_EXPIRE_MS,
  };
  p.inbox.push(entry);
  if (p.inbox.length > 100) p.inbox.shift();
  return entry;
}
function applyInboxRewardToPlayer(p, entry) {
  if (!p || !entry) return "";
  const amt = Math.max(1, Math.floor(Number(entry.amount) || 1));
  if (entry.kind === "exp") {
    addPlayerExp(p, amt);
    return `EXP +${amt.toLocaleString()}`;
  }
  if (entry.kind === "medals") {
    p.medals += amt;
    return `メダル +${amt.toLocaleString()}`;
  }
  if (entry.kind === "ticketsFree") {
    p.ticketsFree = Math.max(0, Math.floor(Number(p.ticketsFree) || 0)) + amt;
    p.ticketsPaid = Math.max(0, Math.floor(Number(p.ticketsPaid ?? p.tickets) || 0));
    p.tickets = p.ticketsFree + p.ticketsPaid;
    return `無償チケット +${amt.toLocaleString()}`;
  }
  if (entry.kind === "ticketsPaid") {
    p.ticketsPaid = Math.max(0, Math.floor(Number(p.ticketsPaid ?? p.tickets) || 0)) + amt;
    p.ticketsFree = Math.max(0, Math.floor(Number(p.ticketsFree) || 0));
    p.tickets = p.ticketsFree + p.ticketsPaid;
    return `有償チケット +${amt.toLocaleString()}`;
  }
  if (entry.kind === "item" && entry.itemId) {
    addPlayerItem(p, entry.itemId, amt);
    const def = getEffectiveItemDef(entry.itemId);
    return `${def ? def.name : entry.itemId} ×${amt}`;
  }
  return "";
}
function buildClientItemsList(p) {
  prunePlayerItems(p);
  const lotsMap = (p && p.itemLots && typeof p.itemLots === "object") ? p.itemLots : {};
  const list = [];
  for (const [itemId, arr] of Object.entries(lotsMap)) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    const sorted = arr.slice().sort((a, b) => (a.expiresAt || Number.MAX_SAFE_INTEGER) - (b.expiresAt || Number.MAX_SAFE_INTEGER));
    const count = sorted.reduce((acc, e) => acc + e.count, 0);
    if (count <= 0) continue;
    const def = getEffectiveItemDef(itemId) || { id: itemId, name: itemId, category: "other", image: "", bgMode: "none", desc: "所持アイテム", effectUses: 0, bonusCap: 0, usable: false, usableTitles: ["all"] };
    const nearest = sorted.find((e) => e.expiresAt > 0);
    list.push({
      id: itemId,
      name: def.name,
      category: def.category || "other",
      image: def.image || "",
      bgMode: def.bgMode || "none",
      desc: def.desc || "",
      effectUses: Number(def.effectUses) || 0,
      bonusCap: Number(def.bonusCap) || 0,
      usable: Boolean(def.usable),
      usableTitles: Array.isArray(def.usableTitles) ? def.usableTitles : ["all"],
      usableTitlesText: liveOps ? liveOps.formatUsableTitlesText(def.usableTitles) : "全タイトル共通",
      count,
      nearestExpiresAt: nearest ? nearest.expiresAt : 0,
      expiries: sorted.map((e) => ({ count: e.count, expiresAt: e.expiresAt })),
    });
  }
  return list;
}
const stripeConfig = {
  secretKey: cleanEnv(process.env.STRIPE_SECRET_KEY || localConfig.STRIPE_SECRET_KEY),
  webhookSecret: cleanEnv(process.env.STRIPE_WEBHOOK_SECRET || localConfig.STRIPE_WEBHOOK_SECRET),
  publicBaseUrl: cleanEnv(process.env.PUBLIC_BASE_URL || localConfig.PUBLIC_BASE_URL).replace(/\/+$/, ""),
};
const TICKET_SHOP_PACKS = [
  { id: "ticket_100", tickets: 10, priceYen: 100, label: "ミニ" },
  { id: "ticket_500", tickets: 60, priceYen: 500, label: "ライト" },
  { id: "ticket_1000", tickets: 130, priceYen: 1000, label: "スタンダード" },
  { id: "ticket_3000", tickets: 400, priceYen: 3000, label: "お得" },
  { id: "ticket_5000", tickets: 700, priceYen: 5000, label: "バリュー" },
  { id: "ticket_10000", tickets: 1500, priceYen: 10000, label: "プレミアム" },
  { id: "ticket_15000", tickets: 2300, priceYen: 15000, label: "ロイヤル" },
];

async function upstashCommand(cmd) {
  const resp = await fetch(upstashConfig.url, {
    method: "POST",
    headers: { Authorization: `Bearer ${upstashConfig.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(cmd),
  });
  const data = await resp.json();
  if (!resp.ok || data.error) throw new Error(data.error || `HTTP ${resp.status}`);
  return data.result;
}

function getNetworkPlayerId(req) {
  const xff = req && req.headers ? req.headers["x-forwarded-for"] : "";
  let ip = Array.isArray(xff) ? xff[0] : (xff ? String(xff).split(",")[0] : "");
  ip = (ip || (req && req.socket && req.socket.remoteAddress) || "local").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  const hash = crypto.createHash("sha256").update(`sansan_net_v1:${ip}`).digest("hex").slice(0, 16);
  return `net_${hash}`;
}

function getJstTimeString() {
  try {
    return new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  } catch (e) {
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  }
}

const app = express();

function verifyStripeSignature(rawBuf, sigHeader, secret, toleranceSec = 300) {
  if (!rawBuf || !sigHeader || !secret) return false;
  let timestamp = "";
  const v1Sigs = [];
  for (const part of String(sigHeader).split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t") timestamp = v;
    else if (k === "v1" && v) v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > toleranceSec) return false;
  const payload = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBuf]);
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  for (const sig of v1Sigs) {
    const sigBuf = Buffer.from(sig, "utf8");
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) return true;
  }
  return false;
}

app.post(["/api/stripe/webhook", "/.proxy/api/stripe/webhook"], express.raw({ type: "application/json", limit: "1mb" }), (req, res) => {
  if (!stripeConfig.webhookSecret) return res.status(503).send("Webhook not configured");
  if (!Buffer.isBuffer(req.body)) return res.status(400).send("Expected raw body");
  if (!verifyStripeSignature(req.body, req.headers["stripe-signature"], stripeConfig.webhookSecret)) {
    return res.status(400).send("Invalid signature");
  }
  let ev;
  try { ev = JSON.parse(req.body.toString("utf8")); } catch (e) { return res.status(400).send("Invalid JSON"); }
  if (ev.type === "checkout.session.completed" || ev.type === "checkout.session.async_payment_succeeded") {
    const session = ev.data && ev.data.object;
    const isPaid = ev.type === "checkout.session.async_payment_succeeded" || (session && session.payment_status === "paid");
    if (session && isPaid && session.id) {
      if (!Array.isArray(serverStats.processedPayments)) serverStats.processedPayments = [];
      if (!serverStats.processedPayments.includes(session.id)) {
        const meta = session.metadata || {};
        const pack = TICKET_SHOP_PACKS.find((pk) => pk.id === meta.packId);
        const pl = players.get(meta.playerId) || findPlayerByUserId(meta.userId);
        if (pack && pl) {
          pl.ticketsPaid = Math.max(0, Math.floor(Number(pl.ticketsPaid ?? pl.tickets) || 0)) + pack.tickets;
          pl.ticketsFree = Math.max(0, Math.floor(Number(pl.ticketsFree) || 0));
          pl.tickets = pl.ticketsPaid + pl.ticketsFree;
          serverStats.processedPayments.push(session.id);
          if (serverStats.processedPayments.length > 2000) serverStats.processedPayments.splice(0, serverStats.processedPayments.length - 2000);
          scheduleSaveAll();
          syncPlayerClients(pl.id);
          for (const c of wss.clients) {
            if (c.readyState === 1 && c.playerId === pl.id) {
              c.send(JSON.stringify({ type: "notice", text: `購入完了：さんさんチケット +${pack.tickets.toLocaleString()} を追加しました！` }));
              c.send(JSON.stringify({ type: "sfx", name: "special" }));
            }
          }
        }
      }
    }
  }
  res.json({ received: true });
});

app.use(express.json());
const BGM_SEARCH_DIRS = [
  BGM_DIR,
  path.join(__dirname, "public", "bgm"),
  __dirname,
];
const BGM_B_SUBDIRS = ["b", "B", "pattern_b", "patternB", "pattern_B"];
const AUDIO_EXTS = new Set([".mp3", ".wav", ".ogg", ".m4a", ".aac", ".webm"]);

function normalizeBgmKey(name) {
  return String(name || "")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (s) => String.fromCharCode(s.charCodeAt(0) - 0xfee0))
    .replace(/(\.(mp3|wav|ogg|m4a|aac|webm))+$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}
function findBgmFile(reqName) {
  const safeBase = path.basename(String(reqName || "")).trim();
  if (!safeBase || safeBase.includes("..")) return null;
  const targetKey = normalizeBgmKey(safeBase);
  const bMatch = targetKey.match(/^ball([1-4])b$/);
  const candidateKeys = new Set([targetKey]);
  if (bMatch) {
    const n = bMatch[1];
    [`ballb${n}`, `bball${n}`, `ball${n}patternb`, `patternbball${n}`, `ball${n}ver2`, `ball${n}v2`, `ball${n}2`].forEach((k) => candidateKeys.add(k));
  }
  for (const dir of BGM_SEARCH_DIRS) {
    if (!fs.existsSync(dir)) continue;
    const exact = path.join(dir, safeBase);
    if (fs.existsSync(exact) && fs.statSync(exact).isFile()) return exact;
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        const ext = path.extname(f).toLowerCase();
        if (!AUDIO_EXTS.has(ext)) continue;
        if (candidateKeys.has(normalizeBgmKey(f))) {
          const full = path.join(dir, f);
          if (fs.statSync(full).isFile()) return full;
        }
      }
    } catch (e) {}
    if (bMatch) {
      const subKey = `ball${bMatch[1]}`;
      for (const sub of BGM_B_SUBDIRS) {
        const subDir = path.join(dir, sub);
        if (!fs.existsSync(subDir)) continue;
        try {
          for (const f of fs.readdirSync(subDir)) {
            if (!AUDIO_EXTS.has(path.extname(f).toLowerCase())) continue;
            if (normalizeBgmKey(f) === subKey || candidateKeys.has(normalizeBgmKey(f))) {
              const full = path.join(subDir, f);
              if (fs.statSync(full).isFile()) return full;
            }
          }
        } catch (e) {}
      }
    }
  }
  return null;
}
let cachedBgmBStatus = null;
function getBgmBStatus() {
  if (!cachedBgmBStatus) {
    cachedBgmBStatus = {
      b1: Boolean(findBgmFile("ball_1_b.mp3")),
      b2: Boolean(findBgmFile("ball_2_b.mp3")),
      b3: Boolean(findBgmFile("ball_3_b.mp3")),
      b4: Boolean(findBgmFile("ball_4_b.mp3")),
      dirFiles: fs.existsSync(BGM_DIR) ? fs.readdirSync(BGM_DIR).slice(0, 40) : [],
    };
  }
  return cachedBgmBStatus;
}
app.get(["/bgm/:file", "/.proxy/bgm/:file"], (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const found = findBgmFile(req.params.file);
  if (found) return res.sendFile(found);
  return res.status(404).send("BGM not found");
});
app.use("/bgm", express.static(BGM_DIR));
app.use("/.proxy/bgm", express.static(BGM_DIR));

const ASSET_SEARCH_DIRS = [
  ASSETS_DIR,
  path.join(__dirname, "public", "assets"),
  path.join(__dirname, "images"),
  path.join(__dirname, "img"),
  __dirname,
];
const ASSET_ALIASES = {
  happy_clover: ["happy_clover", "clover", "幸せのクローバー", "しあわせのクローバー"],
  exp: ["exp"],
};
function findAssetFile(reqName) {
  const safeBase = path.basename(String(reqName || "")).trim();
  if (!safeBase || safeBase.includes("..")) return null;
  const stem = safeBase.replace(/\.[^.]+$/, "").toLowerCase();
  const stems = ASSET_ALIASES[stem] ? ASSET_ALIASES[stem].map((s) => s.toLowerCase()) : [stem];
  const imgExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
  for (const dir of ASSET_SEARCH_DIRS) {
    if (!fs.existsSync(dir)) continue;
    const exact = path.join(dir, safeBase);
    if (fs.existsSync(exact) && fs.statSync(exact).isFile()) return exact;
    try {
      const files = fs.readdirSync(dir);
      for (const f of files) {
        const ext = path.extname(f).toLowerCase();
        if (!imgExts.has(ext)) continue;
        const fStem = path.basename(f, path.extname(f)).toLowerCase();
        if (stems.includes(fStem)) {
          const full = path.join(dir, f);
          if (fs.statSync(full).isFile()) return full;
        }
      }
    } catch (e) {}
  }
  return null;
}
app.get(["/assets/:file", "/.proxy/assets/:file"], (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const found = findAssetFile(req.params.file);
  if (found) return res.sendFile(found);
  return res.status(404).send("Asset not found");
});
app.use("/assets", express.static(ASSETS_DIR));
app.use("/.proxy/assets", express.static(ASSETS_DIR));

app.get(["/api/shop/packs", "/.proxy/api/shop/packs"], (req, res) => {
  res.json({
    enabled: Boolean(stripeConfig.secretKey && stripeConfig.webhookSecret),
    packs: TICKET_SHOP_PACKS,
  });
});

app.post(["/api/shop/checkout", "/.proxy/api/shop/checkout"], async (req, res) => {
  if (!stripeConfig.secretKey || !stripeConfig.webhookSecret) {
    return res.status(503).json({ error: "決済設定が未完了です（STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET を設定してください）" });
  }
  const packId = String((req.body && req.body.packId) || "");
  const userId = String((req.body && req.body.userId) || "");
  const pack = TICKET_SHOP_PACKS.find((pk) => pk.id === packId);
  const pl = findPlayerByUserId(userId);
  if (!pack) return res.status(400).json({ error: "無効なパックです" });
  if (!pl) return res.status(404).json({ error: "ユーザーIDが見つかりません" });
  const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.get("host") || "").split(",")[0].trim();
  const baseUrl = stripeConfig.publicBaseUrl || `${proto}://${host}`;
  try {
    const params = new URLSearchParams({
      mode: "payment",
      "line_items[0][price_data][currency]": "jpy",
      "line_items[0][price_data][unit_amount]": String(pack.priceYen),
      "line_items[0][price_data][product_data][name]": `さんさんチケット ${pack.tickets.toLocaleString()} (${pack.label})`,
      "line_items[0][quantity]": "1",
      success_url: `${baseUrl}/?purchase=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseUrl}/?purchase=cancel`,
      "metadata[playerId]": pl.id,
      "metadata[userId]": pl.userId,
      "metadata[packId]": pack.id,
    });
    const resp = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeConfig.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: params,
    });
    const data = await resp.json();
    if (!resp.ok || !data.url) return res.status(502).json({ error: (data.error && data.error.message) || "決済ページの作成に失敗しました" });
    res.json({ url: data.url });
  } catch (e) {
    res.status(500).json({ error: "決済サーバーとの通信に失敗しました" });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let discordSdkBundle = "";
try {
  const built = esbuild.buildSync({
    stdin: { contents: 'export { DiscordSDK } from "@discord/embedded-app-sdk";', resolveDir: __dirname, loader: "js" },
    bundle: true, format: "iife", globalName: "DiscordAppSdk", write: false,
  });
  discordSdkBundle = built.outputFiles[0].text;
} catch (e) {}

let threeBundle = "";
try {
  const builtThree = esbuild.buildSync({
    stdin: { contents: 'export * from "three";', resolveDir: __dirname, loader: "js" },
    bundle: true, format: "iife", globalName: "THREE", minify: true, target: ["es2020"], write: false,
  });
  threeBundle = builtThree.outputFiles[0].text;
} catch (e) {}

app.get(["/", "/.proxy", "/.proxy/"], (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get(["/discord-sdk.js", "/.proxy/discord-sdk.js"], (req, res) => res.type("application/javascript").send(discordSdkBundle));
app.get(["/three.js", "/.proxy/three.js"], (req, res) => res.type("application/javascript").send(threeBundle));
app.get(["/wheel3d.js", "/.proxy/wheel3d.js"], (req, res) => res.sendFile(path.join(__dirname, "wheel3d.js")));
app.get(["/liveops-ui.js", "/.proxy/liveops-ui.js"], (req, res) => res.sendFile(path.join(__dirname, "liveops-ui.js")));

const pendingAuth = new Map();
app.post(["/api/token", "/.proxy/api/token"], async (req, res) => {
  const code = req.body && req.body.code;
  if (!code) return res.status(400).json({ error: "認証コードがありません" });
  const { DISCORD_CLIENT_ID: clientId, DISCORD_CLIENT_SECRET: clientSecret } = discordConfig;
  if (!clientId || !clientSecret || clientSecret.includes("ここに")) return res.status(500).json({ error: "DISCORD_CLIENT_ID / SECRET が未設定です" });
  try {
    const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code: String(code) }),
    });
    const tokenData = await tokenResp.json();
    if (!tokenResp.ok || !tokenData.access_token) return res.status(400).json({ error: tokenData.error_description || "トークン交換失敗" });
    const userResp = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: `Bearer ${tokenData.access_token}` } });
    const userData = await userResp.json();
    if (!userResp.ok || !userData.id) return res.status(400).json({ error: "ユーザー情報取得失敗" });
    const displayName = String(userData.global_name || userData.username || "Discordユーザー").trim().slice(0, 12);
    const authToken = crypto.randomBytes(24).toString("hex");
    pendingAuth.set(authToken, { name: displayName, expiresAt: Date.now() + 300000 });
    res.json({ access_token: tokenData.access_token, authToken, user: { name: displayName } });
  } catch (err) { res.status(500).json({ error: "Discord通信エラー" }); }
});

const BETTING_SEC = 26.0, JPC_PREP_SEC = 33.0, JPC_RESULT_SEC = 25.0, PERFECT_HOLD_SEC = 30.0, RESULT_SEC = 11.5;
const HIT_FLASH_SEC = 3.0, INNER_DELAY_SEC = 5.0, OUTER_DELAY_SEC = 5.0, ZOOM_OUT_SEC = 0.9, REVIVAL_SILENCE_SEC = 5.0, LAUNCH_PAUSE_SEC = 0.65;
const MAX_BALLS = 50, INITIAL_MEDALS = 1000, MIN_BET = 10, MAX_BET = 1000, ALLOWED_ADD_BETS = [10, 100, 1000];
const RECOVERY_THRESHOLD = 100, RECOVERY_AMOUNT = 10, RECOVERY_INTERVAL_MS = 30000;
const MAX_JP_STEPS = 10, JPC_ENTRY_STEPS = 5, BINGO_DOUBLE_OPEN_RATE = 0, PO_WINDOW_CAP = 30000, MAX_CHAT_HISTORY = 50;
const ALLOWED_REACTIONS = ["good", "hot", "laugh", "crown"];

const SANSAN_JP_START = 1000, SANSAN_JP_MAX = 99999, SANSAN_JP_REELS = 5, SANSAN_JP_WINNER_HOLD_SEC = 12.0;
let sansanJpAudioOffset = 0.80;
let devOutDisabled = false;
const SANSAN_JP_TIMELINE = [
  { spin: 1,  start: 6.20,  stops: [7.68,  8.42,  9.08,  9.51,  9.88] },
  { spin: 2,  start: 12.13, stops: [13.61, 14.35, 15.01, 15.44, 15.81] },
  { spin: 3,  start: 18.06, stops: [19.54, 20.28, 20.94, 21.37, 21.74] },
  { spin: 4,  start: 23.99, stops: [25.47, 26.21, 26.87, 27.30, 27.67] },
  { spin: 5,  start: 29.92, stops: [31.40, 32.14, 32.80, 33.23, 33.60] },
  { spin: 6,  start: 35.85, stops: [37.33, 38.07, 38.73, 39.16, 39.53] },
  { spin: 7,  start: 41.78, stops: [43.26, 44.00, 44.66, 45.09, 45.46] },
  { spin: 8,  start: 47.71, stops: [49.19, 49.93, 50.59, 51.02, 51.39] },
  { spin: 9,  start: 53.64, stops: [55.12, 55.86, 56.52, 56.95, 57.32] },
  { spin: 10, start: 59.57, stops: [61.05, 61.79, 62.45, 62.88, 63.25] },
  { spin: 11, start: 68.46, stops: [69.94, 70.68, 71.34, 71.77, 72.14] },
  { spin: 12, start: 74.39, stops: [75.87, 76.61, 77.27, 77.70, 78.07] },
  { spin: 13, start: 80.32, stops: [81.80, 82.54, 83.20, 83.63, 84.00] },
  { spin: 14, start: 86.25, stops: [87.73, 88.47, 89.13, 89.56, 89.93] },
  { spin: 15, start: 92.18, stops: [93.66, 94.40, 95.06, 95.49, 95.86] },
];
const SANSAN_JP_TOTAL_SPINS = SANSAN_JP_TIMELINE.length;

const SANSAN_JP_TIERS = [
  { tier: 1, weight: 0.450, probs: [{ v: 1, p: 0.85 }, { v: 5, p: 0.13 }, { v: 10, p: 0.02 }, { v: 50, p: 0.00 }, { v: 100, p: 0.00 }] },
  { tier: 2, weight: 0.250, probs: [{ v: 1, p: 0.65 }, { v: 5, p: 0.27 }, { v: 10, p: 0.08 }, { v: 50, p: 0.00 }, { v: 100, p: 0.00 }] },
  { tier: 3, weight: 0.140, probs: [{ v: 1, p: 0.45 }, { v: 5, p: 0.35 }, { v: 10, p: 0.18 }, { v: 50, p: 0.02 }, { v: 100, p: 0.00 }] },
  { tier: 4, weight: 0.080, probs: [{ v: 1, p: 0.25 }, { v: 5, p: 0.35 }, { v: 10, p: 0.30 }, { v: 50, p: 0.09 }, { v: 100, p: 0.01 }] },
  { tier: 5, weight: 0.045, probs: [{ v: 1, p: 0.10 }, { v: 5, p: 0.20 }, { v: 10, p: 0.40 }, { v: 50, p: 0.24 }, { v: 100, p: 0.06 }] },
  { tier: 6, weight: 0.025, probs: [{ v: 1, p: 0.00 }, { v: 5, p: 0.10 }, { v: 10, p: 0.30 }, { v: 50, p: 0.40 }, { v: 100, p: 0.20 }] },
  { tier: 7, weight: 0.010, probs: [{ v: 1, p: 0.00 }, { v: 5, p: 0.00 }, { v: 10, p: 0.00 }, { v: 50, p: 0.00 }, { v: 100, p: 1.00 }] },
];

function pickSansanJpTier() { const r = Math.random(); let acc = 0; for (const t of SANSAN_JP_TIERS) { acc += t.weight; if (r < acc) return t.tier; } return 1; }
function rollSansanJpMedal(tierNum) { const t = SANSAN_JP_TIERS.find((x) => x.tier === tierNum) || SANSAN_JP_TIERS[0]; const r = Math.random(); let acc = 0; for (const item of t.probs) { acc += item.p; if (r < acc) return item.v; } return t.probs[t.probs.length - 1].v; }

const BALLOON_JP_COL_RATE = 0.06, BALLOON_PAIR_COL_RATE = 0.14;
const STEP_TARGETS = { balloonStockStage: 7, bingoStockCellsA: 19, bingoStockCellsB: 22, bingoLuckLinesA: 1, bingoLuckLinesB: 2, towerSingleStock: 8, towerSingleLuckCombo: 3, towerPairStockSum: 13, shatterStockA: 180, shatterStockB: 6, shatterChainA: 24, shatterCeilingMultiB: 4 };
const JP_STEP_CONDITIONS = {
  balloon:  "【方法1】St.7到達で+1 ／ 【方法2】A:SLOTでJP STEP / B:JPバルーン破壊で+1（各1回/R）",
  bingo:    "【方法1】19(A)/22(B)マス開放で+1 ／ 【方法2】STAR2個開放＆1(A)/2(B)LINEで+1（各1回/R）",
  tower:    "【方法1】8段(ペア合算13段)で+1 ／ 【方法2】外周3連続(ペア1段)で+1（各1回/R）",
  baccarat: "【方法1】A:累計180個粉砕 / B:天井到達6回で+1 ／ 【方法2】A:1球24個連鎖or全消し2回 / B:天井4列同時到達or全消しで+1（各1回/R）",
};
const JP_STEP_DETAIL = {
  balloon:  { method1: "ステージ7到達で +1", method2: "A:SLOTでJP STEP / B:JPバルーン破壊で +1" },
  bingo:    { method1: "FREE含み19(A)/22(B)マス開放で +1", method2: "STAR2個両方開放＆1(A)/2(B)LINE以上で +1" },
  tower:    { method1: "1色:8段到達 / ペア:2色合計13段で +1", method2: "1色:外周単色3連続 / ペア:直撃1段で +1" },
  baccarat: { method1: "A:累計180個粉砕 / B:天井到達6回で +1", method2: "A:1球24個連鎖or全消し2回 / B:天井4列同時到達or全消しで +1" },
};

const SUITS = ["sun", "drop", "leaf", "flower"];
const SUIT_INFO = { sun: { name: "太陽", emoji: "sun" }, drop: { name: "しずく", emoji: "drop" }, leaf: { name: "わかば", emoji: "leaf" }, flower: { name: "はなびら", emoji: "flower" }, special: { name: "スペシャルタイム", emoji: "SP" }, out: { name: "枯れ葉OUT", emoji: "OUT" } };
const TWO_SUIT_PAIRS = [
  { id: "sun_drop", suits: ["sun", "drop"], emoji: "sun_drop", label: "太陽＆しずく 同時HIT！", color: "#2980b9" },
  { id: "sun_leaf", suits: ["sun", "leaf"], emoji: "sun_leaf", label: "太陽＆わかば 同時HIT！", color: "#27ae60" },
  { id: "sun_flower", suits: ["sun", "flower"], emoji: "sun_flower", label: "太陽＆はなびら 同時HIT！", color: "#c0392b" },
  { id: "drop_leaf", suits: ["drop", "leaf"], emoji: "drop_leaf", label: "しずく＆わかば 同時HIT！", color: "#16a085" },
  { id: "drop_flower", suits: ["drop", "flower"], emoji: "drop_flower", label: "しずく＆はなびら 同時HIT！", color: "#8e44ad" },
  { id: "leaf_flower", suits: ["leaf", "flower"], emoji: "leaf_flower", label: "わかば＆はなびら 同時HIT！", color: "#e84393" },
];
const PAIR_IDS = TWO_SUIT_PAIRS.map((p) => p.id), PAIR_BY_ID = Object.fromEntries(TWO_SUIT_PAIRS.map((p) => [p.id, p]));
const SP_VARIANTS = {
  hidden: { id: "sp_hidden", emoji: "SP", label: "SP枠", color: "#d4a64a" },
  mult10: { id: "sp_m10", multAdd: 0.1, emoji: "+10%", label: "配当 +10% UP！", color: "#d35400" },
  mult50: { id: "sp_m50", multAdd: 0.5, emoji: "+50%", label: "配当 +50% 大UP！", color: "#f39c12" },
  jpc: { id: "sp_jpc", isJpc: true, emoji: "JPC", label: "JP Chance 突入！", color: "#ff5e57" },
  sansan: { id: "sp_sansan", isSansan: true, emoji: "SANSAN", label: "SANSAN TIME 突入！", color: "#f7b731" },
};
const OUTER_PATTERNS = [
  { name: "配列A", pockets: ["sun","drop","leaf","flower","special","sun","drop","leaf","flower","out","sun","drop","leaf","flower","special","sun","drop","leaf","flower","out"] },
  { name: "配列B", pockets: ["sun","sun","drop","drop","special","leaf","leaf","flower","flower","out","sun","drop","leaf","flower","special","flower","leaf","drop","sun","out"] },
  { name: "配列C", pockets: ["out","special","sun","leaf","drop","flower","sun","flower","drop","leaf","special","out","flower","sun","leaf","drop","flower","drop","sun","leaf"] },
];
const REVIVAL_OUTER_POCKETS = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "rev_ok" : "rev_ng"));
const JPC_OUTER_POCKETS = [1,2,3,4,5,6,7,8,9,10,1,2,3,4,5,6,7,8,9,10].map((n) => `st_${n}`);
const JPC_MAX_ENTRIES = 6;
const WC_BURST_COUNT = 7, WC_BURST_INTERVAL_SEC = 3.0;
const JPC_STATION_COLORS = [
  "#e74c3c", "#e67e22", "#d4ac0d", "#27ae60", "#16a085",
  "#2980b9", "#6c5ce7", "#a55eea", "#e84393", "#00a8ff",
];
function calcWonderfulChallengeRate(hits) {
  const h = Math.max(0, Math.floor(Number(hits) || 0));
  if (h >= 3) return 0.4;
  if (h === 2) return 0.2;
  if (h === 1) return 0.1;
  return 0;
}
function buildJpcInnerPockets(jpcState) {
  const entries = (jpcState && Array.isArray(jpcState.innerEntries)) ? jpcState.innerEntries : [];
  const pockets = [];
  for (let i = 0; i < JPC_MAX_ENTRIES; i++) {
    const stNum = Number(entries[i]) || 0;
    if (stNum >= 1 && stNum <= 10) {
      pockets.push({
        id: `jpc_st_${i}_${stNum}`,
        isJpUp: false,
        stationNum: stNum,
        emoji: String(stNum),
        color: JPC_STATION_COLORS[(stNum - 1) % JPC_STATION_COLORS.length],
      });
    } else {
      pockets.push({
        id: `jpc_empty_${i}`,
        isJpUp: false,
        stationNum: null,
        emoji: i === JPC_MAX_ENTRIES - 1 ? "LAST" : `枠${i + 1}`,
        color: "#334155",
      });
    }
  }
  const nextMult = Math.max(1, Math.floor(Number(jpcState && jpcState.jpMult) || 1)) + 1;
  pockets.push({
    id: "jpc_up",
    isJpUp: true,
    stationNum: null,
    emoji: `JP×${nextMult}`,
    color: "#f59e0b",
  });
  return pockets;
}

const RC_ITEM = { p100: { multAdd: 1.0, emoji: "+100%", label: "復活＆配当 +100% 大UP！！", color: "#f1c40f" }, p50: { multAdd: 0.5, emoji: "+50%", label: "復活＆配当 +50% UP！", color: "#e67e22" }, p10: { multAdd: 0.1, emoji: "+10%", label: "復活＆配当 +10% UP！", color: "#16a085" }, miss: { multAdd: 0.0, emoji: "MISS", label: "上乗せなし（復活再開！）", color: "#576574" } };

function pickWeightedIndex(weights) {
  let total = 0;
  for (let i = 0; i < weights.length; i++) total += Math.max(0, Number(weights[i]) || 0);
  if (total <= 0) return 0;
  let r = Math.random() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(0, Number(weights[i]) || 0);
    if (r <= 0) return i;
  }
  return weights.length - 1;
}
function clampPoLevel(lv) {
  return Math.max(1, Math.min(9, Math.floor(Number(lv) || 5)));
}

const REVIVAL_TRIGGER_RATES = [0.40, 0.45, 0.51, 0.58, 0.66, 0.74, 0.83, 0.92, 1.00];

const REVIVAL_INNER_WEIGHTS_BY_PO = [
  [0.44, 0.30, 0.15, 0.07, 0.028, 0.010, 0.002],
  [0.34, 0.28, 0.19, 0.11, 0.052, 0.022, 0.006],
  [0.24, 0.26, 0.22, 0.15, 0.080, 0.038, 0.012],
  [0.18, 0.22, 0.24, 0.18, 0.105, 0.055, 0.020],
  [0.12, 0.19, 0.24, 0.21, 0.130, 0.075, 0.035],
  [0.07, 0.13, 0.20, 0.23, 0.190, 0.120, 0.060],
  [0.04, 0.08, 0.14, 0.22, 0.240, 0.180, 0.100],
  [0.02, 0.04, 0.08, 0.16, 0.250, 0.260, 0.190],
  [0.01, 0.02, 0.05, 0.10, 0.200, 0.300, 0.320],
];
function pickRevivalPatternIdx(poLevel = rollPoLevel()) {
  return pickWeightedIndex(REVIVAL_INNER_WEIGHTS_BY_PO[clampPoLevel(poLevel) - 1]);
}

const BALLOON_A_SLOT_WEIGHTS = [
  [0.76, 0.11, 0.09, 0.025, 0.015],
  [0.71, 0.13, 0.11, 0.030, 0.020],
  [0.66, 0.15, 0.13, 0.035, 0.025],
  [0.61, 0.18, 0.14, 0.045, 0.025],
  [0.56, 0.20, 0.16, 0.050, 0.030],
  [0.49, 0.23, 0.18, 0.065, 0.035],
  [0.42, 0.26, 0.20, 0.080, 0.040],
  [0.34, 0.29, 0.22, 0.100, 0.050],
  [0.25, 0.33, 0.24, 0.120, 0.060],
];

const BALLOON_B_BOOST_VALUES = [0.35, 0.55, 0.75, 1.00, 1.35, 1.80, 2.40];
const BALLOON_B_BOOST_WEIGHTS = [
  [0.44, 0.32, 0.15, 0.06, 0.02, 0.008, 0.002],
  [0.32, 0.32, 0.20, 0.10, 0.04, 0.015, 0.005],
  [0.20, 0.28, 0.26, 0.16, 0.07, 0.022, 0.008],
  [0.12, 0.22, 0.27, 0.23, 0.11, 0.038, 0.012],
  [0.06, 0.14, 0.24, 0.30, 0.17, 0.065, 0.025],
  [0.03, 0.09, 0.17, 0.28, 0.24, 0.130, 0.060],
  [0.015, 0.05, 0.11, 0.22, 0.27, 0.215, 0.120],
  [0.008, 0.025, 0.065, 0.15, 0.25, 0.282, 0.220],
  [0.003, 0.012, 0.035, 0.09, 0.20, 0.310, 0.350],
];
function rollBalloonBLevelUpBoost(poLevel = rollPoLevel()) {
  return BALLOON_B_BOOST_VALUES[pickWeightedIndex(BALLOON_B_BOOST_WEIGHTS[clampPoLevel(poLevel) - 1])];
}

const BINGO_FREE_WEIGHTS = [
  [0.440, 0.340, 0.140, 0.050, 0.020, 0.007, 0.002, 0.0007, 0.0002, 0.0001],
  [0.260, 0.340, 0.230, 0.100, 0.045, 0.015, 0.006, 0.0025, 0.0010, 0.0005],
  [0.140, 0.250, 0.280, 0.180, 0.090, 0.038, 0.014, 0.0050, 0.0020, 0.0010],
  [0.080, 0.180, 0.260, 0.240, 0.130, 0.065, 0.028, 0.0110, 0.0040, 0.0020],
  [0.040, 0.120, 0.220, 0.280, 0.180, 0.090, 0.040, 0.0200, 0.0070, 0.0030],
  [0.020, 0.060, 0.140, 0.230, 0.240, 0.150, 0.090, 0.0450, 0.0180, 0.0070],
  [0.008, 0.025, 0.070, 0.140, 0.210, 0.230, 0.160, 0.0950, 0.0420, 0.0200],
  [0.003, 0.010, 0.030, 0.070, 0.120, 0.180, 0.220, 0.1800, 0.1170, 0.0700],
  [0.001, 0.004, 0.012, 0.030, 0.060, 0.100, 0.160, 0.2200, 0.2330, 0.1800],
];
function rollBingoFreeCount(poLevel = rollPoLevel()) {
  return pickWeightedIndex(BINGO_FREE_WEIGHTS[clampPoLevel(poLevel) - 1]);
}

// タワー：3連ODDSアップ時の上昇量（+5%〜+1000%・PO内部調整の主軸）
const TOWER_ODDS_UP_VALUES = [0.05, 0.10, 0.20, 0.50, 1.00, 2.00, 5.00, 10.00];
const TOWER_ODDS_UP_WEIGHTS = [
  [0.520, 0.310, 0.110, 0.042, 0.013, 0.004, 0.0008, 0.0002],
  [0.400, 0.320, 0.160, 0.078, 0.028, 0.010, 0.0030, 0.0010],
  [0.280, 0.300, 0.210, 0.125, 0.055, 0.021, 0.0065, 0.0025],
  [0.180, 0.250, 0.230, 0.175, 0.098, 0.045, 0.0160, 0.0060],
  [0.100, 0.180, 0.220, 0.210, 0.145, 0.085, 0.0420, 0.0180],
  [0.050, 0.110, 0.160, 0.200, 0.200, 0.150, 0.0900, 0.0400],
  [0.020, 0.055, 0.100, 0.160, 0.215, 0.205, 0.1550, 0.0900],
  [0.008, 0.022, 0.050, 0.100, 0.170, 0.230, 0.2400, 0.1800],
  [0.002, 0.008, 0.020, 0.050, 0.110, 0.210, 0.3000, 0.3000],
];
function rollTowerOddsUp(poLevel = rollPoLevel()) {
  return TOWER_ODDS_UP_VALUES[pickWeightedIndex(TOWER_ODDS_UP_WEIGHTS[clampPoLevel(poLevel) - 1])];
}

// ステンドグラス・シャッター（9×8・最下段作動・色別固定方向）
// A: はなびら＆レインボー数でPO制御 ／ B: HP1ブロック数でPO制御（標準Lv.5で72マス中36個がHP1・36個がHP2）
const SHATTER_SUIT_DIR = { sun: "h", drop: "v", leaf: "v", flower: "cross", rainbow: "rainbow" };
const SHATTER_A_PO_TABLE = [
  { flowers: 9,  rainbows: 1, stage1Hp1: 0  }, // Lv.1
  { flowers: 11, rainbows: 2, stage1Hp1: 1  }, // Lv.2
  { flowers: 13, rainbows: 2, stage1Hp1: 2  }, // Lv.3
  { flowers: 15, rainbows: 3, stage1Hp1: 3  }, // Lv.4
  { flowers: 18, rainbows: 4, stage1Hp1: 4  }, // Lv.5（標準）
  { flowers: 21, rainbows: 5, stage1Hp1: 6  }, // Lv.6
  { flowers: 24, rainbows: 6, stage1Hp1: 8  }, // Lv.7
  { flowers: 27, rainbows: 7, stage1Hp1: 10 }, // Lv.8
  { flowers: 30, rainbows: 8, stage1Hp1: 12 }, // Lv.9
];
const SHATTER_B_PO_TABLE = [
  { hp1Total: 22, flowers: 17, rainbows: 4 }, // Lv.1（HP1少・HP2多）
  { hp1Total: 26, flowers: 17, rainbows: 4 }, // Lv.2
  { hp1Total: 30, flowers: 17, rainbows: 4 }, // Lv.3
  { hp1Total: 33, flowers: 17, rainbows: 4 }, // Lv.4
  { hp1Total: 36, flowers: 17, rainbows: 4 }, // Lv.5（標準：HP1とHP2が半分ずつ）
  { hp1Total: 40, flowers: 17, rainbows: 4 }, // Lv.6
  { hp1Total: 45, flowers: 17, rainbows: 4 }, // Lv.7
  { hp1Total: 51, flowers: 17, rainbows: 4 }, // Lv.8
  { hp1Total: 58, flowers: 17, rainbows: 4 }, // Lv.9（HP1多・HP2少）
];
// シャッターB：5連鎖以上の天井ODDSアップ加算量（初期0.04倍を抑え、UPに大きく軍配を張る9段階PO抽選）
const SHATTER_B_ODDS_UP_VALUES = [0.08, 0.14, 0.22, 0.35, 0.55, 0.85, 1.30, 2.00];
const SHATTER_B_ODDS_UP_WEIGHTS = [
  [0.48, 0.30, 0.13, 0.06, 0.020, 0.007, 0.002, 0.001], // Lv.1
  [0.36, 0.31, 0.18, 0.09, 0.040, 0.014, 0.004, 0.002], // Lv.2
  [0.24, 0.28, 0.23, 0.14, 0.070, 0.028, 0.009, 0.003], // Lv.3
  [0.15, 0.23, 0.24, 0.19, 0.110, 0.052, 0.020, 0.008], // Lv.4
  [0.08, 0.16, 0.22, 0.22, 0.160, 0.095, 0.045, 0.020], // Lv.5（標準）
  [0.04, 0.10, 0.16, 0.21, 0.210, 0.150, 0.085, 0.045], // Lv.6
  [0.02, 0.05, 0.10, 0.16, 0.220, 0.210, 0.150, 0.090], // Lv.7
  [0.01, 0.02, 0.05, 0.10, 0.170, 0.230, 0.240, 0.180], // Lv.8
  [0.00, 0.01, 0.02, 0.05, 0.110, 0.210, 0.300, 0.300], // Lv.9
];
function getShatterAPoCfg(poLevel = rollPoLevel()) {
  return SHATTER_A_PO_TABLE[clampPoLevel(poLevel) - 1];
}
function getShatterBPoCfg(poLevel = rollPoLevel()) {
  return SHATTER_B_PO_TABLE[clampPoLevel(poLevel) - 1];
}
function rollShatterBOddsUp(poLevel = rollPoLevel()) {
  return SHATTER_B_ODDS_UP_VALUES[pickWeightedIndex(SHATTER_B_ODDS_UP_WEIGHTS[clampPoLevel(poLevel) - 1])];
}
const SP_NON_JPC_WEIGHTS = [
  [0.84, 0.13, 0.03],
  [0.76, 0.19, 0.05],
  [0.68, 0.24, 0.08],
  [0.60, 0.29, 0.11],
  [0.52, 0.34, 0.14],
  [0.42, 0.39, 0.19],
  [0.32, 0.43, 0.25],
  [0.22, 0.46, 0.32],
  [0.12, 0.48, 0.40],
];

const REVIVAL_CONTINUE_PATTERNS = [
  ["p10",  "miss", "miss", "miss", "miss", "miss", "miss"],
  ["p10",  "miss", "miss", "p10",  "miss", "miss", "miss"],
  ["p50",  "miss", "miss", "p10",  "miss", "miss", "miss"],
  ["p50",  "miss", "p10",  "miss", "p10",  "miss", "miss"],
  ["p50",  "miss", "p10",  "p50",  "miss", "p10",  "miss"],
  ["p100", "miss", "p10",  "p50",  "miss", "p10",  "miss"],
  ["p100", "p10",  "p50",  "p100", "p10",  "p50",  "p100"],
].map((arr, pIdx) => arr.map((k, i) => ({ id: `rc_${pIdx}_${i}`, ...RC_ITEM[k] })));
const RR_ITEM = { r20: { retMult: 2.0, emoji: "×2.0", label: "BETの2.0倍 返還！！", color: "#f1c40f" }, r10: { retMult: 1.0, emoji: "×1.0", label: "BETの1.0倍 返還！", color: "#2ecc71" }, r05: { retMult: 0.5, emoji: "×0.5", label: "BETの0.5倍 返還！", color: "#3498db" }, miss: { retMult: 0.0, emoji: "MISS", label: "返還なし（MISS）", color: "#576574" } };
const REVIVAL_RETURN_PATTERNS = [
  ["r05", "miss", "miss", "miss", "miss", "miss", "miss"],
  ["r05", "miss", "miss", "r05",  "miss", "miss", "miss"],
  ["r10", "miss", "miss", "r05",  "miss", "miss", "miss"],
  ["r10", "miss", "r05",  "miss", "r05",  "miss", "miss"],
  ["r10", "miss", "r05",  "r10",  "miss", "r05",  "miss"],
  ["r20", "miss", "r05",  "r10",  "miss", "r05",  "miss"],
  ["r20", "r05",  "r10",  "r20",  "r05",  "r10",  "r20"],
].map((arr, pIdx) => arr.map((k, i) => ({ id: `rr_${pIdx}_${i}`, ...RR_ITEM[k] })));

function calcTowerSingleRate(steps) { const t = [0,0.02,0.06,0.14,0.25,0.40,0.58,0.80,1.05,1.35,1.70]; return steps < t.length ? t[steps] : round2(1.70 + (steps - 10) * 0.35); }
function calcTowerPairRate(steps) { const t = [0,1.2,4.5,12.0,28.0]; return steps < t.length ? t[steps] : round2(28.0 + (steps - 4) * 18.0); }
const BINGO_MAX_NUM = 25;
const BINGO_B_SLOT_MAX = 6;
const BINGO_RATE_TABLE_A = [0,0.5,1.0,2.0,3.0,5.0,8.0,12.0,18.0,25.0,35.0,50.0,80.0];
const BINGO_RATE_TABLE_B = [0,0.5,0.8,1.2,1.8,2.5,3.5,5.0,7.0,10.0,14.0,20.0,30.0];
const calcBingoLineRate = (lines, type = "A") => (type === "B" ? BINGO_RATE_TABLE_B : BINGO_RATE_TABLE_A)[Math.max(0, Math.min(12, lines))];
const BINGO_SUIT_RANGES = { sun: { min: 1, max: 7 }, drop: { min: 8, max: 13 }, leaf: { min: 14, max: 19 }, flower: { min: 20, max: 25 } };
const getBingoNumSuit = (n) => (n <= 7 ? "sun" : n <= 13 ? "drop" : n <= 19 ? "leaf" : "flower");
const BINGO_LINES = [[0,1,2,3,4],[5,6,7,8,9],[10,11,12,13,14],[15,16,17,18,19],[20,21,22,23,24],[0,5,10,15,20],[1,6,11,16,21],[2,7,12,17,22],[3,8,13,18,23],[4,9,14,19,24],[0,6,12,18,24],[4,8,12,16,20]];

const CX = 240, CY = 240, R_OUTER_WALL = 224, R_OUTER_POCKET_RING = 152, OUTER_POCKET_R = 16.5, R_MID_WALL = 114, R_INNER_WALL = 104, R_INNER_POCKET_RING = 58, INNER_POCKET_R = 15.0, R_HUB = 22, BALL_R = 9;
const OUTER_OMEGA = 0.013, INNER_OMEGA = -0.020, COLLECTION_ANGLE = Math.PI / 2;

function pickBallStickDuration() {
  const r = Math.random();
  return r < 0.58 ? 6.0 + Math.random() * 2.5
       : r < 0.86 ? 8.5 + Math.random() * 4.5
       : r < 0.96 ? 13.0 + Math.random() * 7.0
       :            20.0 + Math.random() * 10.0;
}

const players = new Map(), stationSeats = new Map(), chatHistory = [];
const serverStats = { recentIn: 0, recentOut: 0, ballsSinceLastJpc: 0, sansanJpPool: SANSAN_JP_START, sansanJpCarry: 0, sansanJpDayKey: "", sansanJpTriggerAt: 0, sansanJpDoneDay: "", nextBgmPattern: "A", processedPayments: [] };

function getJstDateString(ms = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === "year").value;
    const m = parts.find((p) => p.type === "month").value;
    const d = parts.find((p) => p.type === "day").value;
    return `${y}-${m}-${d}`;
  } catch (e) {
    const d = new Date(ms + 9 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
}
function getJstDayBoundsMs(dateStr) {
  const startMs = Date.parse(`${dateStr}T00:00:00+09:00`);
  return { startMs, endMs: startMs + 24 * 60 * 60 * 1000 - 1 };
}
function ensureDailySansanJpSchedule(nowMs = Date.now()) {
  const today = getJstDateString(nowMs);
  if (serverStats.sansanJpDayKey !== today) {
    serverStats.sansanJpDayKey = today;
    serverStats.sansanJpDoneDay = "";
    const { startMs, endMs } = getJstDayBoundsMs(today);
    const fromMs = Math.max(startMs, nowMs);
    const toMs = Math.max(fromMs, endMs);
    serverStats.sansanJpTriggerAt = fromMs + Math.floor(Math.random() * (toMs - fromMs + 1));
    scheduleSaveAll();
  } else if (!serverStats.sansanJpTriggerAt && serverStats.sansanJpDoneDay !== today) {
    const { startMs, endMs } = getJstDayBoundsMs(today);
    const fromMs = Math.max(startMs, nowMs);
    const toMs = Math.max(fromMs, endMs);
    serverStats.sansanJpTriggerAt = fromMs + Math.floor(Math.random() * (toMs - fromMs + 1));
    scheduleSaveAll();
  }
}

function createEmptyStats() {
  return {
    roundsPlayed: 0, totalBet: 0, totalWin: 0, maxRoundWin: 0,
    jpcEntries: 0, jpcWins: 0, jpcTotalWin: 0,
    sansanJpWins: 0, sansanJpTotalWin: 0, perfectGames: 0,
    maxBalloonStage: 1, maxBingoLines: 0, maxTowerSteps: 0,
    gameBets: { balloon: 0, bingo: 0, tower: 0, baccarat: 0 },
    gameWins: { balloon: 0, bingo: 0, tower: 0, baccarat: 0 },
    lastActiveAt: Date.now(),
  };
}
function normalizePlayerStats(raw) {
  const base = createEmptyStats();
  if (!raw || typeof raw !== "object") return base;
  const int0 = (v) => Math.max(0, Math.floor(Number(v) || 0));
  base.roundsPlayed = int0(raw.roundsPlayed);
  base.totalBet = int0(raw.totalBet);
  base.totalWin = int0(raw.totalWin);
  base.maxRoundWin = int0(raw.maxRoundWin);
  base.jpcEntries = int0(raw.jpcEntries);
  base.jpcWins = int0(raw.jpcWins);
  base.jpcTotalWin = int0(raw.jpcTotalWin);
  base.sansanJpWins = int0(raw.sansanJpWins);
  base.sansanJpTotalWin = int0(raw.sansanJpTotalWin);
  base.perfectGames = int0(raw.perfectGames);
  base.maxBalloonStage = Math.max(1, int0(raw.maxBalloonStage));
  base.maxBingoLines = int0(raw.maxBingoLines);
  base.maxTowerSteps = int0(raw.maxTowerSteps);
  for (const g of ["balloon", "bingo", "tower", "baccarat"]) {
    base.gameBets[g] = int0(raw.gameBets && raw.gameBets[g]);
    base.gameWins[g] = int0(raw.gameWins && raw.gameWins[g]);
  }
  base.lastActiveAt = int0(raw.lastActiveAt) || Date.now();
  return base;
}
function ensurePlayerStats(p) {
  if (!p.stats || typeof p.stats !== "object") p.stats = createEmptyStats();
  return p.stats;
}
function getPublicPlayerId(pid) {
  return crypto.createHash("sha256").update(`sansan_pub_v1:${pid}`).digest("hex").slice(0, 16);
}
function findPlayerByPublicId(pubId) {
  const target = String(pubId || "").trim();
  if (!target) return null;
  for (const p of players.values()) {
    if (getPublicPlayerId(p.id) === target) return p;
  }
  return null;
}
function getOnlinePlayerIdSet() {
  const set = new Set();
  for (const c of wss.clients) if (c.readyState === 1 && c.playerId) set.add(c.playerId);
  return set;
}
const UID_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function generateUniqueUserId() {
  for (let tries = 0; tries < 60; tries++) {
    const bytes = crypto.randomBytes(8);
    let code = "";
    for (let i = 0; i < 8; i++) code += UID_CHARS[bytes[i] % UID_CHARS.length];
    const uid = `SS-${code.slice(0, 4)}-${code.slice(4, 8)}`;
    let dup = false;
    for (const p of players.values()) { if (p.userId === uid) { dup = true; break; } }
    if (!dup) return uid;
  }
  return `SS-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
}
function findPlayerByUserId(rawUid) {
  const norm = String(rawUid || "").trim().toUpperCase().replace(/\s+/g, "");
  if (!norm) return null;
  for (const p of players.values()) if (String(p.userId || "").toUpperCase() === norm) return p;
  return null;
}
let nextSansanJpAt = Date.now() + (6 + Math.random() * 8) * 60 * 1000, guestCounter = 1, saveTimer = null, isSaving = false, savePending = false, currentSavePromise = null, roundRestored = false;

const sceneStartedAtMap = new Map();
const sceneElapsedMsMap = new Map();
const JPC_BGM_SCENES = new Set(["jpc_start", "jpc_outer", "jpc_inner", "jpc_win"]);
let activeBgmScene = "betting";
let activeBgmStartedAt = Date.now();
let activeBgmEpoch = 1;
let lastBgmTickMs = Date.now();
let bgmClockWasActive = false;
let wasInJpcBgm = false;

function isNormalRoundBgmScene(scene) {
  return Boolean(scene) && scene !== "silence" && scene !== "betting" && scene !== "result" && scene !== "perfect" && scene !== "sansan_jp" && !JPC_BGM_SCENES.has(scene);
}
function advanceActiveBgmClock(nowMs = Date.now(), nextScene = activeBgmScene) {
  const dt = Math.max(0, nowMs - lastBgmTickMs);
  lastBgmTickMs = nowMs;
  const hasActiveListener = Array.from(wss.clients).some((c) => c.readyState === 1 && c.playerId);
  const shouldAdvance = bgmClockWasActive && hasActiveListener && activeBgmScene && activeBgmScene !== "silence" && dt > 0 && (!nextScene || nextScene === activeBgmScene);
  bgmClockWasActive = Boolean(hasActiveListener && activeBgmScene && activeBgmScene !== "silence");
  if (!shouldAdvance) return;
  const cur = sceneElapsedMsMap.get(activeBgmScene) || 0;
  sceneElapsedMsMap.set(activeBgmScene, cur + Math.min(dt, 2000));
}
function syncServerBgmScene(scene, nowMs = Date.now()) {
  advanceActiveBgmClock(nowMs, scene);
  if (!scene) return;
  const isJpcNow = JPC_BGM_SCENES.has(scene);
  if (scene !== activeBgmScene) {
    if (scene === "jpc_inner") {
      sceneElapsedMsMap.set("jpc_inner", 0);
      sceneStartedAtMap.set("jpc_inner", nowMs);
    } else if (isNormalRoundBgmScene(scene)) {
      const savedElapsed = sceneElapsedMsMap.get(scene) || 0;
      sceneStartedAtMap.set(scene, nowMs - savedElapsed);
    } else if (!sceneStartedAtMap.has(scene)) {
      sceneStartedAtMap.set(scene, nowMs);
    }
    activeBgmScene = scene;
    activeBgmStartedAt = (scene === "sansan_jp" && game.sansanJp && game.sansanJp.active)
      ? game.sansanJp.startedAt
      : sceneStartedAtMap.get(scene);
    activeBgmEpoch += 1;
    bgmClockWasActive = Boolean(scene !== "silence" && Array.from(wss.clients).some((c) => c.readyState === 1 && c.playerId));
  } else {
    if (scene === "sansan_jp" && game.sansanJp && game.sansanJp.active) {
      activeBgmStartedAt = game.sansanJp.startedAt;
    } else {
      const savedElapsed = sceneElapsedMsMap.get(scene) || 0;
      activeBgmStartedAt = nowMs - savedElapsed;
    }
  }
  wasInJpcBgm = isJpcNow;
}

function pushSystemChat(text) {
  const entry = { id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, playerId: "system", stationNo: "★", name: "システム", text, time: getJstTimeString(), reactions: {} };
  chatHistory.push(entry); if (chatHistory.length > MAX_CHAT_HISTORY) chatHistory.shift();
  broadcast({ type: "chatMessage", message: entry, isSystem: true });
}
function addSansanJpContribution(medalsBet) {
  const amt = Math.max(0, Math.floor(Number(medalsBet) || 0)); if (amt <= 0) return 0;
  const raw = Math.random() * (amt * 0.10);
  const base = Math.floor(raw);
  const add = base + (Math.random() < (raw - base) ? 1 : 0);
  if (add > 0) serverStats.sansanJpPool = Math.min(SANSAN_JP_MAX, (serverStats.sansanJpPool || SANSAN_JP_START) + add);
  return add;
}
function recordPoStat(inDelta, outDelta) {
  if (inDelta > 0) serverStats.recentIn += inDelta; if (outDelta > 0) serverStats.recentOut += outDelta;
  if (serverStats.recentIn > PO_WINDOW_CAP) { const ratio = PO_WINDOW_CAP / serverStats.recentIn; serverStats.recentIn = Math.round(serverStats.recentIn * ratio); serverStats.recentOut = Math.round(serverStats.recentOut * ratio); }
}
function assignStationToPlayer(playerId) {
  for (const [stNo, pid] of stationSeats.entries()) if (pid === playerId) return stNo;
  const freeSeats = []; for (let i = 1; i <= 10; i++) if (!stationSeats.has(i)) freeSeats.push(i);
  if (freeSeats.length > 0) { const picked = freeSeats[Math.floor(Math.random() * freeSeats.length)]; stationSeats.set(picked, playerId); return picked; }
  return Math.floor(Math.random() * 10) + 1;
}
function hasActiveRoundSeat(pid) {
  if (!pid) return false;
  const rec = game.bets.get(pid);
  if (rec && (rec.balloon || rec.bingo || rec.tower || rec.baccarat)) return true;
  if (game.jpc && game.jpc.active) {
    if (game.jpc.miniBets.has(pid)) return true;
    if (game.jpc.stations.some((s) => s.ownerId === pid)) return true;
  }
  if (game.sansanJp && game.sansanJp.active && game.sansanJp.playersState && game.sansanJp.playersState[pid]) return true;
  return false;
}
function releaseStationIfDisconnected(playerId) {
  for (const c of wss.clients) if (c.readyState === 1 && c.playerId === playerId) return;
  if (hasActiveRoundSeat(playerId)) return;
  for (const [stNo, pid] of stationSeats.entries()) if (pid === playerId) stationSeats.delete(stNo);
}
function restorePlayersFromObject(raw) {
  let count = 0, needSave = false;
  if (raw && typeof raw === "object") {
    for (const [id, d] of Object.entries(raw)) {
      if (d && typeof d.medals === "number") {
        const steps = Math.max(0, Math.min(MAX_JP_STEPS, Math.floor(Number(d.jpSteps) || 0)));
        const uid = (typeof d.userId === "string" && d.userId.trim()) ? d.userId.trim().toUpperCase() : (needSave = true, generateUniqueUserId());
        players.set(id, { id, userId: uid, nameChangedAt: Math.max(0, Math.floor(Number(d.nameChangedAt) || 0)), name: String(d.name || "プレイヤー").slice(0, 12), medals: Math.max(0, Math.floor(d.medals)), tickets: Math.max(0, Math.floor(Number(d.tickets) || 0)), ticketsFree: Math.max(0, Math.floor(Number(d.ticketsFree) || 0)), ticketsPaid: Math.max(0, Math.floor(Number(d.ticketsPaid ?? d.tickets) || 0)), isDiscord: Boolean(d.isDiscord), jpSteps: steps, jpValue: steps > 0 ? Math.max(0, Math.floor(Number(d.jpValue) || 0)) : 0, pendingCompensation: Math.max(0, Math.floor(Number(d.pendingCompensation) || 0)), stationNo: null, bingoType: d.bingoType === "B" ? "B" : "A", balloonType: d.balloonType === "B" ? "B" : "A", shatterType: d.shatterType === "B" ? "B" : "A", lastRoundBets: d.lastRoundBets && typeof d.lastRoundBets === "object" ? d.lastRoundBets : null, jpcEnteredThisRound: false, level: Math.max(1, Math.floor(Number(d.level) || 1)), exp: Math.max(0, Math.floor(Number(d.exp) || 0)), totalExp: Math.max(0, Math.floor(Number(d.totalExp) || 0)), activeCloverBuff: Boolean(d.activeCloverBuff), missions: normalizePlayerMissions(d.missions), items: normalizePlayerItems(d.items), itemLots: normalizePlayerItemLots(d.itemLots, d.items), inbox: normalizePlayerInbox(d.inbox), stats: normalizePlayerStats(d.stats) });
        count++;
      }
    }
  }
  if (needSave) scheduleSaveAll();
  guestCounter = count + 1; return count;
}
function restoreStatsFromObject(raw) {
  if (!raw || typeof raw !== "object") return;
  if (typeof raw.recentIn === "number") serverStats.recentIn = Math.max(0, Math.min(PO_WINDOW_CAP, raw.recentIn));
  if (typeof raw.recentOut === "number") serverStats.recentOut = Math.max(0, raw.recentOut);
  if (typeof raw.ballsSinceLastJpc === "number") serverStats.ballsSinceLastJpc = Math.max(0, Math.floor(raw.ballsSinceLastJpc));
  if (typeof raw.sansanJpPool === "number") serverStats.sansanJpPool = Math.max(SANSAN_JP_START, Math.min(SANSAN_JP_MAX, Math.floor(raw.sansanJpPool)));
  if (typeof raw.sansanJpCarry === "number") serverStats.sansanJpCarry = Math.max(0, Math.floor(raw.sansanJpCarry) % 10);
  if (typeof raw.sansanJpDayKey === "string") serverStats.sansanJpDayKey = raw.sansanJpDayKey;
  if (typeof raw.sansanJpTriggerAt === "number") serverStats.sansanJpTriggerAt = Math.max(0, Math.floor(raw.sansanJpTriggerAt));
  if (typeof raw.sansanJpDoneDay === "string") serverStats.sansanJpDoneDay = raw.sansanJpDoneDay;
  if (raw.nextBgmPattern === "A" || raw.nextBgmPattern === "B") serverStats.nextBgmPattern = raw.nextBgmPattern;
  if (Array.isArray(raw.processedPayments)) serverStats.processedPayments = raw.processedPayments.filter((x) => typeof x === "string").slice(-2000);
}
function hasActiveRoundState() {
  if (game.betsLocked || game.phase !== "BETTING" || game.jpc.active || game.sansanJp.active) return true;
  for (const rec of game.bets.values()) {
    if (rec && (rec.balloon || rec.bingo || rec.tower || rec.baccarat)) return true;
  }
  return false;
}

function serializeActiveRound() {
  if (!hasActiveRoundState()) return null;
  syncServerBgmScene(getBgmScene(), Date.now());
  const betsObj = {}; for (const [pid, rec] of game.bets.entries()) betsObj[pid] = rec;
  const cardsObj = {}; for (const [pid, card] of game.bingoCards.entries()) cardsObj[pid] = card;
  const freeCountsObj = {}; for (const [k, fc] of game.bingoFreeCounts.entries()) freeCountsObj[k] = fc;
  const balloonAObj = {}; for (const [pid, ba] of game.balloonACards.entries()) balloonAObj[pid] = { ...ba, slotTimeline: [], slotPhase: "idle" };
  const stepTrackObj = {}; for (const [pid, tr] of game.roundStepTrack.entries()) stepTrackObj[pid] = tr;
  const miniTotalObj = {}; for (const [pid, amt] of game.roundMiniTotalBets.entries()) miniTotalObj[pid] = amt;
  const miniBetsObj = {}; for (const [pid, mb] of game.jpc.miniBets.entries()) miniBetsObj[pid] = mb;
  const jpcEnteredIds = [];
  for (const p of players.values()) if (p.jpcEnteredThisRound) jpcEnteredIds.push(p.id);
  return {
    savedAt: Date.now(),
    phase: game.phase,
    countdown: Math.max(0, Number(game.countdown) || 0),
    betsLocked: Boolean(game.betsLocked),
    ballCount: game.ballCount,
    firstThreeOuts: game.firstThreeOuts,
    patternIndex: game.patternIndex,
    bgmPattern: game.bgmPattern === "B" ? "B" : "A",
    outerMode: game.outerMode,
    innerMode: game.innerMode,
    sansanActive: game.sansanActive,
    sansanOuterPockets: game.sansanOuterPockets,
    sansanInnerSlots: game.sansanInnerSlots,
    revivalContPatternIdx: game.revivalContPatternIdx,
    revivalRetPatternIdx: game.revivalRetPatternIdx,
    spVariant: game.spVariant,
    spRevealed: game.spRevealed,
    spTeasing: Boolean(game.spTeasing),
    revivalUsed: game.revivalUsed,
    bonusMult: game.bonusMult,
    towerOddsMult: game.towerOddsMult,
    towerOddsUpSeq: game.towerOddsUpSeq,
    lastTowerOddsUp: game.lastTowerOddsUp,
    suitHits: game.suitHits,
    suitCombos: game.suitCombos,
    towerSuitStreaks: game.towerSuitStreaks,
    pairHits: game.pairHits,
    balloon: game.balloon,
    bingoCalledA: game.bingoCalledA,
    bingoCalledB: game.bingoCalledB,
    bingoQueueB: game.bingoQueueB,
    bingoNextNumsA: game.bingoNextNumsA,
    bingoNextNumsB: game.bingoNextNumsB,
    isPerfectRound: Boolean(game.isPerfectRound),
    shatter: game.shatter,
    history: game.history,
    roundJpcLogs: game.roundJpcLogs,
    pendingHit: game.pendingHit ? { ...game.pendingHit } : null,
    nextAction: game.nextAction || null,
    pendingEndText: game.pendingEndText || "",
    pendingReturnMult: Number(game.pendingReturnMult) || 0,
    lastReturnMult: Number(game.lastReturnMult) || 0,
    lastResults: Array.isArray(game.lastResults) ? game.lastResults : [],
    statusMessage: game.statusMessage,
    outerAngle,
    innerAngle,
    ball: {
      active: Boolean(ball.active),
      mode: ball.mode,
      x: ball.x,
      y: ball.y,
      vx: ball.vx,
      vy: ball.vy,
      age: ball.age,
      stickDuration: ball.stickDuration,
      stickScale: Number(ball.stickScale) || 1.0,
      lockedIndex: ball.lockedIndex,
      lockAge: ball.lockAge,
    },
    jpc: {
      active: game.jpc.active,
      stations: game.jpc.stations,
      innerEntries: Array.isArray(game.jpc.innerEntries) ? game.jpc.innerEntries.slice(0, JPC_MAX_ENTRIES) : [],
      isLastBall: Boolean(game.jpc.isLastBall),
      jpMult: Math.max(1, Math.floor(Number(game.jpc.jpMult) || 1)),
      wcRound: Math.max(1, Math.floor(Number(game.jpc.wcRound) || 1)),
      wcBurstTarget: Math.max(1, Math.floor(Number(game.jpc.wcBurstTarget) || WC_BURST_COUNT)),
      wcLaunchedCount: Math.max(0, Math.floor(Number(game.jpc.wcLaunchedCount) || 0)),
      wcBurstTimer: Math.max(0, Number(game.jpc.wcBurstTimer) || 0),
      wcMultiActive: Boolean(game.jpc.wcMultiActive),
      wcBalls: wcBalls.map((b) => ({ id: b.id, x: b.x, y: b.y, vx: b.vx, vy: b.vy, age: b.age, stickDuration: b.stickDuration, lockedIndex: b.lockedIndex, lockAge: b.lockAge })),
      challengerNum: game.jpc.challengerNum,
      miniBets: miniBetsObj,
      miniWinners: game.jpc.miniWinners,
      stationPayouts: game.jpc.stationPayouts || {},
      winnerStation: game.jpc.winnerStation,
      winnerName: game.jpc.winnerName,
      winnerJpMult: game.jpc.winnerJpMult,
    },
    sansanJp: game.sansanJp && game.sansanJp.active ? game.sansanJp : null,
    jpcEnteredIds,
    stationSeats: Array.from(stationSeats.entries()),
    bgm: {
      activeScene: activeBgmScene,
      elapsedEntries: Array.from(sceneElapsedMsMap.entries()),
    },
    poLevel: clampPoLevel(game.poLevel),
    bets: betsObj,
    bingoCards: cardsObj,
    bingoFreeCounts: freeCountsObj,
    balloonACards: balloonAObj,
    roundStepTrack: stepTrackObj,
    roundMiniTotalBets: miniTotalObj,
  };
}

function restoreBingoNextNumsFromSave(saved) {
  game.bingoNextNumsA = { sun: null, drop: null, leaf: null, flower: null, ...(saved.bingoNextNumsA || {}) };
  for (const s of SUITS) {
    const v = Number(game.bingoNextNumsA[s]);
    if (!Number.isInteger(v) || v < BINGO_SUIT_RANGES[s].min || v > BINGO_SUIT_RANGES[s].max) {
      game.bingoNextNumsA[s] = pickNextBingoNumberForSuitA(s);
    }
  }
  game.bingoNextNumsB = { sun: null, drop: null, leaf: null, flower: null, ...(saved.bingoNextNumsB || {}) };
  if (!Array.isArray(game.bingoQueueB) || (game.bingoQueueB.length === 0 && game.bingoCalledB.length === 0)) {
    const calledSet = new Set(game.bingoCalledB || []);
    const rem = [];
    for (let n = 1; n <= BINGO_MAX_NUM; n++) if (!calledSet.has(n)) rem.push(n);
    game.bingoQueueB = shuffleArray(rem);
  }
  syncBingoBState();
}

function restoreActiveRound(saved) {
  if (!saved || typeof saved !== "object") return false;
  const savedAt = Number(saved.savedAt) || Date.now();
  const downtimeMs = Math.max(0, Date.now() - savedAt);
  const VALID_PHASES = new Set([
    "BETTING", "OUTER_DELAY", "INNER_DELAY", "ZOOM_OUT_DELAY", "LAUNCH_PAUSE",
    "ROLLING_OUTER", "ROLLING_SPECIAL", "ROLLING_SANSAN_INNER",
    "ROLLING_REVIVAL_OUTER", "ROLLING_REVIVAL_INNER",
    "ROLLING_JPC_OUTER", "ROLLING_JPC_INNER",
    "COLLECTING", "REVIVAL_SILENCE", "JPC_PREP", "JPC_RESULT",
    "PERFECT_HOLD", "RESULT", "SANSAN_JP",
  ]);

  const savedPhase = VALID_PHASES.has(saved.phase) ? saved.phase : (saved.betsLocked === false ? "BETTING" : "OUTER_DELAY");
  game.phase = savedPhase;
  game.betsLocked = saved.betsLocked !== undefined ? Boolean(saved.betsLocked) : (savedPhase !== "BETTING");
  game.ballCount = Math.max(0, Math.floor(Number(saved.ballCount) || 0));
  game.firstThreeOuts = Math.max(0, Math.floor(Number(saved.firstThreeOuts) || 0));
  game.patternIndex = Number.isInteger(saved.patternIndex) ? saved.patternIndex : 0;
  game.bgmPattern = saved.bgmPattern === "B" ? "B" : "A";
  serverStats.nextBgmPattern = game.bgmPattern === "A" ? "B" : "A";
  game.outerMode = saved.outerMode || "normal";
  game.innerMode = saved.innerMode || "special";
  game.sansanActive = Boolean(saved.sansanActive);
  game.sansanOuterPockets = Array.isArray(saved.sansanOuterPockets) ? saved.sansanOuterPockets : [];
  game.sansanInnerSlots = Array.isArray(saved.sansanInnerSlots) ? saved.sansanInnerSlots : [];
  game.revivalContPatternIdx = Number.isInteger(saved.revivalContPatternIdx) ? saved.revivalContPatternIdx : 0;
  game.revivalRetPatternIdx = Number.isInteger(saved.revivalRetPatternIdx) ? saved.revivalRetPatternIdx : 0;
  game.spVariant = saved.spVariant || "hidden";
  game.spRevealed = Boolean(saved.spRevealed);
  game.spTeasing = Boolean(saved.spTeasing);
  game.revivalUsed = Boolean(saved.revivalUsed);
  game.bonusMult = Number(saved.bonusMult) || 1.0;
  game.towerOddsMult = Number(saved.towerOddsMult) || 1.0;
  game.towerOddsUpSeq = Number(saved.towerOddsUpSeq) || 0;
  game.lastTowerOddsUp = saved.lastTowerOddsUp || null;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0, ...(saved.suitHits || {}) };
  game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0, ...(saved.suitCombos || {}) };
  game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0, ...(saved.towerSuitStreaks || {}) };
  game.pairHits = Object.fromEntries(PAIR_IDS.map((id) => [id, 0]));
  Object.assign(game.pairHits, saved.pairHits || {});

  if (saved.balloon) {
    const restoredA = saved.balloon.modeA ? { ...createInitialBalloonAState(), ...saved.balloon.modeA, slotTimeline: [], slotPhase: "idle" } : createInitialBalloonAState();
    if (!PAIR_IDS.includes(restoredA.spPairId)) restoredA.spPairId = PAIR_IDS[Math.floor(Math.random() * PAIR_IDS.length)];
    restoredA.chanceTimeLeft = Math.max(0, Math.floor(Number(restoredA.chanceTimeLeft) || 0));
    game.balloon = {
      ...game.balloon,
      ...saved.balloon,
      current: saved.balloon.current || createBalloonLayer(saved.balloon.stage || 1),
      next: saved.balloon.next || createBalloonLayer((saved.balloon.stage || 1) + 1),
      lastPopEvents: Array.isArray(saved.balloon.lastPopEvents) ? saved.balloon.lastPopEvents : [],
      modeA: restoredA,
    };
  } else {
    game.balloon = { stage: 1, levelUpSeq: 0, popSeq: 0, lastPopEvents: [], totalRateA: 0, totalRateB: 0, poppedCount: 0, current: createBalloonLayer(1), next: createBalloonLayer(2), modeA: createInitialBalloonAState() };
  }

  game.isPerfectRound = Boolean(saved.isPerfectRound || savedPhase === "PERFECT_HOLD");
  game.bingoCalledA = Array.isArray(saved.bingoCalledA) ? saved.bingoCalledA.slice() : [];
  game.bingoCalledB = Array.isArray(saved.bingoCalledB) ? saved.bingoCalledB.slice() : [];
  game.bingoQueueB = Array.isArray(saved.bingoQueueB) ? saved.bingoQueueB.slice() : [];
  game.shatter = (saved.shatter && saved.shatter.modeA && saved.shatter.modeB && (saved.shatter.modeA.cells || []).length === SHATTER_TOTAL) ? saved.shatter : createInitialShatterState();
  game.history = Array.isArray(saved.history) ? saved.history.slice(-60) : [];
  game.roundJpcLogs = Array.isArray(saved.roundJpcLogs) ? saved.roundJpcLogs.slice() : [];

  game.bets.clear();
  for (const [pid, rec] of Object.entries(saved.bets || {})) game.bets.set(pid, rec);
  game.poLevel = clampPoLevel(saved.poLevel || 5);
  game.lastPoLevels = {};
  game.bingoCards.clear();
  for (const [pid, card] of Object.entries(saved.bingoCards || {})) game.bingoCards.set(pid, card);
  game.bingoFreeCounts.clear();
  for (const [k, fc] of Object.entries(saved.bingoFreeCounts || {})) game.bingoFreeCounts.set(k, Math.max(0, Math.min(9, Math.floor(Number(fc) || 0))));
  game.balloonACards.clear();
  for (const [pid, ba] of Object.entries(saved.balloonACards || {})) {
    const mergedA = { ...createInitialBalloonAState(), ...(ba || {}), slotTimeline: [], slotPhase: "idle" };
    if (!PAIR_IDS.includes(mergedA.spPairId)) mergedA.spPairId = PAIR_IDS[Math.floor(Math.random() * PAIR_IDS.length)];
    mergedA.chanceTimeLeft = Math.max(0, Math.floor(Number(mergedA.chanceTimeLeft) || 0));
    game.balloonACards.set(pid, mergedA);
  }
  restoreBingoNextNumsFromSave(saved);
  game.roundStepTrack.clear();
  for (const [pid, tr] of Object.entries(saved.roundStepTrack || {})) game.roundStepTrack.set(pid, tr);
  game.roundMiniTotalBets.clear();
  for (const [pid, amt] of Object.entries(saved.roundMiniTotalBets || {})) game.roundMiniTotalBets.set(pid, Number(amt) || 0);

  for (const p of players.values()) p.jpcEnteredThisRound = false;
  if (Array.isArray(saved.jpcEnteredIds)) {
    for (const pid of saved.jpcEnteredIds) {
      const p = players.get(pid);
      if (p) p.jpcEnteredThisRound = true;
    }
  }

  stationSeats.clear();
  if (Array.isArray(saved.stationSeats)) {
    for (const entry of saved.stationSeats) {
      if (Array.isArray(entry) && entry.length === 2) {
        const stNo = Math.floor(Number(entry[0]) || 0);
        const pid = String(entry[1] || "");
        if (stNo >= 1 && stNo <= 10 && pid) stationSeats.set(stNo, pid);
      }
    }
  }

  const savedJpc = saved.jpc || {};
  const miniBetsMap = new Map();
  for (const [pid, mb] of Object.entries(savedJpc.miniBets || {})) miniBetsMap.set(pid, mb);
  game.jpc = {
    active: Boolean(savedJpc.active),
    stations: Array.isArray(savedJpc.stations) ? savedJpc.stations : [],
    innerEntries: Array.isArray(savedJpc.innerEntries) ? savedJpc.innerEntries.slice(0, JPC_MAX_ENTRIES) : [],
    isLastBall: Boolean(savedJpc.isLastBall),
    jpMult: Math.max(1, Math.floor(Number(savedJpc.jpMult) || 1)),
    wcRound: Math.max(1, Math.floor(Number(savedJpc.wcRound) || 1)),
    wcBurstTarget: Math.max(1, Math.floor(Number(savedJpc.wcBurstTarget) || WC_BURST_COUNT)),
    wcLaunchedCount: Math.max(0, Math.floor(Number(savedJpc.wcLaunchedCount) || 0)),
    wcBurstTimer: Math.max(0, Number(savedJpc.wcBurstTimer) || 0),
    wcMultiActive: Boolean(savedJpc.wcMultiActive),
    challengerNum: savedJpc.challengerNum ?? null,
    miniBets: miniBetsMap,
    miniWinners: Array.isArray(savedJpc.miniWinners) ? savedJpc.miniWinners : [],
    stationPayouts: (savedJpc.stationPayouts && typeof savedJpc.stationPayouts === "object") ? savedJpc.stationPayouts : {},
    winnerStation: savedJpc.winnerStation ?? null,
    winnerName: savedJpc.winnerName || "",
    winnerJpMult: Number(savedJpc.winnerJpMult) || 1,
  };

  if (saved.sansanJp && saved.sansanJp.active && saved.sansanJp.playersState) {
    const sj = saved.sansanJp;
    const prev = sj.prevState ? { ...sj.prevState, pausedAt: (Number(sj.prevState.pausedAt) || savedAt) + downtimeMs } : null;
    game.sansanJp = {
      ...sj,
      active: true,
      startedAt: (Number(sj.startedAt) || Date.now()) + downtimeMs,
      winnerReadyAt: sj.winnerReadyAt ? Number(sj.winnerReadyAt) + downtimeMs : 0,
      winnerEndAt: sj.winnerEndAt ? Number(sj.winnerEndAt) + downtimeMs : 0,
      prevState: prev,
    };
  } else {
    game.sansanJp.active = false;
  }

  if (Number.isFinite(Number(saved.outerAngle))) outerAngle = Number(saved.outerAngle);
  if (Number.isFinite(Number(saved.innerAngle))) innerAngle = Number(saved.innerAngle);

  if (saved.ball && typeof saved.ball === "object") {
    ball.active = Boolean(saved.ball.active);
    ball.mode = saved.ball.mode === "inner" ? "inner" : "outer";
    ball.x = Number.isFinite(Number(saved.ball.x)) ? Number(saved.ball.x) : CX;
    ball.y = Number.isFinite(Number(saved.ball.y)) ? Number(saved.ball.y) : CY;
    ball.vx = Number.isFinite(Number(saved.ball.vx)) ? Number(saved.ball.vx) : 0;
    ball.vy = Number.isFinite(Number(saved.ball.vy)) ? Number(saved.ball.vy) : 0;
    ball.age = Math.max(0, Number(saved.ball.age) || 0);
    ball.stickDuration = Math.max(0.5, Number(saved.ball.stickDuration) || 13.0);
    ball.stickScale = Math.max(1.0, Number(saved.ball.stickScale) || 1.0);
    ball.lockedIndex = Number.isInteger(saved.ball.lockedIndex) ? saved.ball.lockedIndex : null;
    ball.lockAge = Math.max(0, Number(saved.ball.lockAge) || 0);
    ball.lastRimSound = 0;
  } else {
    ball.active = false;
    ball.lockedIndex = null;
  }
  wcBalls = Array.isArray(savedJpc.wcBalls) ? savedJpc.wcBalls.map((b, idx) => ({
    id: Number(b.id) || (++wcBallSeq + idx),
    active: true, mode: "outer",
    x: Number.isFinite(Number(b.x)) ? Number(b.x) : CX,
    y: Number.isFinite(Number(b.y)) ? Number(b.y) : CY,
    vx: Number.isFinite(Number(b.vx)) ? Number(b.vx) : 0,
    vy: Number.isFinite(Number(b.vy)) ? Number(b.vy) : 0,
    age: Math.max(0, Number(b.age) || 0),
    stickDuration: Math.max(0.5, Number(b.stickDuration) || 10.0),
    stickScale: 1.0,
    lockedIndex: Number.isInteger(b.lockedIndex) ? b.lockedIndex : null,
    lockAge: Math.max(0, Number(b.lockAge) || 0),
    lastRimSound: 0,
  })) : [];

  game.pendingHit = (saved.pendingHit && typeof saved.pendingHit === "object")
    ? { isOuter: Boolean(saved.pendingHit.isOuter), idx: Math.max(0, Math.floor(Number(saved.pendingHit.idx) || 0)) }
    : null;
  game.nextAction = saved.nextAction ?? null;
  game.pendingEndText = typeof saved.pendingEndText === "string" ? saved.pendingEndText : "";
  game.pendingReturnMult = Number.isFinite(Number(saved.pendingReturnMult)) ? Number(saved.pendingReturnMult) : 0;
  game.lastReturnMult = Number.isFinite(Number(saved.lastReturnMult)) ? Number(saved.lastReturnMult) : 0;
  game.lastResults = Array.isArray(saved.lastResults) ? saved.lastResults.slice() : [];
  if (typeof saved.statusMessage === "string" && saved.statusMessage) game.statusMessage = saved.statusMessage;

  if (Number.isFinite(Number(saved.countdown))) {
    game.countdown = Math.max(0, Number(saved.countdown));
  } else {
    game.countdown =
      savedPhase === "BETTING" ? BETTING_SEC :
      savedPhase === "JPC_PREP" ? JPC_PREP_SEC :
      savedPhase === "JPC_RESULT" ? JPC_RESULT_SEC :
      savedPhase === "PERFECT_HOLD" ? PERFECT_HOLD_SEC :
      savedPhase === "RESULT" ? RESULT_SEC :
      savedPhase === "INNER_DELAY" ? INNER_DELAY_SEC :
      savedPhase === "ZOOM_OUT_DELAY" ? ZOOM_OUT_SEC :
      savedPhase === "LAUNCH_PAUSE" ? LAUNCH_PAUSE_SEC :
      savedPhase === "REVIVAL_SILENCE" ? REVIVAL_SILENCE_SEC :
      OUTER_DELAY_SEC;
  }

  if (game.phase.startsWith("ROLLING_") && !ball.active && wcBalls.length === 0) {
    if (game.phase === "ROLLING_REVIVAL_OUTER") { game.phase = "OUTER_DELAY"; game.nextAction = "revival_outer"; game.countdown = OUTER_DELAY_SEC; }
    else if (game.phase === "ROLLING_JPC_OUTER") { game.phase = "OUTER_DELAY"; game.nextAction = "jpc_outer"; game.countdown = OUTER_DELAY_SEC; }
    else if (game.phase === "ROLLING_SPECIAL") { game.phase = "INNER_DELAY"; game.nextAction = "special"; game.countdown = INNER_DELAY_SEC; }
    else if (game.phase === "ROLLING_SANSAN_INNER") { game.phase = "INNER_DELAY"; game.nextAction = "sansan_inner"; game.countdown = INNER_DELAY_SEC; }
    else if (game.phase === "ROLLING_REVIVAL_INNER") { game.phase = "INNER_DELAY"; game.nextAction = "revival_inner"; game.countdown = INNER_DELAY_SEC; }
    else if (game.phase === "ROLLING_JPC_INNER") { game.phase = "INNER_DELAY"; game.nextAction = "jpc_inner"; game.countdown = INNER_DELAY_SEC; }
    else { game.phase = "OUTER_DELAY"; game.nextAction = "outer"; game.countdown = OUTER_DELAY_SEC; }
  } else if (game.phase === "COLLECTING" && (!game.pendingHit || ball.lockedIndex === null)) {
    game.phase = "OUTER_DELAY";
    game.nextAction = game.outerMode === "jpc" ? "jpc_outer" : game.outerMode === "revival" ? "revival_outer" : "outer";
    game.countdown = OUTER_DELAY_SEC;
    ball.active = false;
    ball.lockedIndex = null;
  } else if (game.phase === "SANSAN_JP" && !game.sansanJp.active) {
    game.phase = "OUTER_DELAY";
    game.nextAction = "outer";
    game.countdown = OUTER_DELAY_SEC;
  }
  if (!game.nextAction) {
    if (game.phase === "OUTER_DELAY" || game.phase === "LAUNCH_PAUSE" || game.phase === "ZOOM_OUT_DELAY") {
      game.nextAction = game.outerMode === "jpc" ? "jpc_outer" : game.outerMode === "revival" ? "revival_outer" : "outer";
    } else if (game.phase === "INNER_DELAY") {
      game.nextAction = game.innerMode === "jpc" ? "jpc_inner" : game.innerMode === "sansan_continue" ? "sansan_inner" : (game.innerMode === "revival_continue" || game.innerMode === "revival_return") ? "revival_inner" : "special";
    } else if (game.phase === "JPC_PREP") {
      game.nextAction = "jpc_outer";
    }
  }

  sceneStartedAtMap.clear();
  sceneElapsedMsMap.clear();
  const bgmNowMs = Date.now();
  if (saved.bgm && Array.isArray(saved.bgm.elapsedEntries)) {
    for (const entry of saved.bgm.elapsedEntries) {
      if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string") {
        const ms = Math.max(0, Number(entry[1]) || 0);
        sceneElapsedMsMap.set(entry[0], ms);
        sceneStartedAtMap.set(entry[0], bgmNowMs - ms);
      }
    }
  }
  const restoredScene = getBgmScene();
  activeBgmScene = (saved.bgm && typeof saved.bgm.activeScene === "string" && saved.bgm.activeScene) ? saved.bgm.activeScene : restoredScene;
  if (activeBgmScene !== restoredScene) {
    if (restoredScene === "jpc_inner") sceneElapsedMsMap.set("jpc_inner", 0);
    activeBgmScene = restoredScene;
  }
  const restoredElapsed = sceneElapsedMsMap.get(activeBgmScene) || 0;
  sceneStartedAtMap.set(activeBgmScene, bgmNowMs - restoredElapsed);
  activeBgmStartedAt = (activeBgmScene === "sansan_jp" && game.sansanJp && game.sansanJp.active)
    ? game.sansanJp.startedAt
    : (bgmNowMs - restoredElapsed);
  activeBgmEpoch += 1;
  lastBgmTickMs = bgmNowMs;
  bgmClockWasActive = false;
  return true;
}

async function persistActiveRound(snapshotObj) {
  if (useUpstash) {
    try { await upstashCommand(["SET", UPSTASH_ACTIVE_ROUND_KEY, JSON.stringify(snapshotObj)]); } catch (e) { console.error("Upstashラウンド保存エラー:", e.message || e); }
  } else {
    try {
      if (snapshotObj) {
        const tmpPath = `${ACTIVE_ROUND_PATH}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(snapshotObj), "utf8");
        fs.renameSync(tmpPath, ACTIVE_ROUND_PATH);
      } else if (fs.existsSync(ACTIVE_ROUND_PATH)) fs.unlinkSync(ACTIVE_ROUND_PATH);
    } catch (e) { console.error("ローカルラウンド保存エラー:", e.message || e); }
  }
}

async function loadAllData() {
  let savedRound = null;
  if (useUpstash) {
    try {
      const [pRes, sRes, rRes, iRes] = await upstashCommand(["MGET", UPSTASH_PLAYERS_KEY, UPSTASH_STATS_KEY, UPSTASH_ACTIVE_ROUND_KEY, UPSTASH_INQUIRIES_KEY]);
      if (pRes) restorePlayersFromObject(typeof pRes === "string" ? JSON.parse(pRes) : pRes);
      if (sRes) restoreStatsFromObject(typeof sRes === "string" ? JSON.parse(sRes) : sRes);
      if (rRes) {
        const parsed = typeof rRes === "string" ? JSON.parse(rRes) : rRes;
        if (parsed && typeof parsed === "object") savedRound = parsed;
      }
      if (iRes) restoreInquiriesFromArray(typeof iRes === "string" ? JSON.parse(iRes) : iRes);
    } catch (e) { console.error("Upstash読込エラー:", e.message || e); }
  } else {
    if (fs.existsSync(DATA_PATH)) try { restorePlayersFromObject(JSON.parse(fs.readFileSync(DATA_PATH, "utf8"))); } catch (e) { console.error("players読込エラー:", e.message || e); }
    if (fs.existsSync(STATS_PATH)) try { restoreStatsFromObject(JSON.parse(fs.readFileSync(STATS_PATH, "utf8"))); } catch (e) { console.error("stats読込エラー:", e.message || e); }
    if (fs.existsSync(ACTIVE_ROUND_PATH)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(ACTIVE_ROUND_PATH, "utf8"));
        if (parsed && typeof parsed === "object") savedRound = parsed;
      } catch (e) { console.error("active_round読込エラー:", e.message || e); }
    }
    if (fs.existsSync(INQUIRIES_PATH)) {
      try { restoreInquiriesFromArray(JSON.parse(fs.readFileSync(INQUIRIES_PATH, "utf8"))); } catch (e) { console.error("inquiries読込エラー:", e.message || e); }
    }
  }
  if (savedRound && restoreActiveRound(savedRound)) {
    roundRestored = true;
    console.log(`停止時点の状態を完全復元（phase: ${game.phase} / 第 ${game.ballCount} 球 / BET記録: ${game.bets.size}名）`);
  }
}

function saveAllDataNow() {
  if (isSaving) {
    savePending = true;
    return currentSavePromise || Promise.resolve();
  }
  isSaving = true;
  currentSavePromise = (async () => {
    try {
      do {
        savePending = false;
        const pObj = {};
        for (const [id, p] of players.entries()) {
          if (!p.userId) p.userId = generateUniqueUserId();
          pObj[id] = { userId: p.userId, nameChangedAt: p.nameChangedAt || 0, name: p.name, medals: p.medals, tickets: Math.max(0, Math.floor(Number(p.tickets) || 0)), ticketsFree: Math.max(0, Math.floor(Number(p.ticketsFree) || 0)), ticketsPaid: Math.max(0, Math.floor(Number(p.ticketsPaid ?? p.tickets) || 0)), isDiscord: Boolean(p.isDiscord), jpSteps: p.jpSteps || 0, jpValue: (p.jpSteps || 0) > 0 ? Math.max(0, Math.floor(p.jpValue || 0)) : 0, pendingCompensation: Math.max(0, Math.floor(p.pendingCompensation || 0)), bingoType: p.bingoType || "A", balloonType: p.balloonType || "A", shatterType: p.shatterType || "A", lastRoundBets: p.lastRoundBets || null, level: Math.max(1, Math.floor(Number(p.level) || 1)), exp: Math.max(0, Math.floor(Number(p.exp) || 0)), totalExp: Math.max(0, Math.floor(Number(p.totalExp) || 0)), activeCloverBuff: Boolean(p.activeCloverBuff), missions: normalizePlayerMissions(p.missions), items: normalizePlayerItems(p.items), itemLots: normalizePlayerItemLots(p.itemLots, p.items), inbox: normalizePlayerInbox(p.inbox), stats: ensurePlayerStats(p) };
        }
        const pStr = JSON.stringify(pObj);
        const sStr = JSON.stringify({ recentIn: serverStats.recentIn, recentOut: serverStats.recentOut, ballsSinceLastJpc: serverStats.ballsSinceLastJpc, sansanJpPool: serverStats.sansanJpPool, sansanJpCarry: serverStats.sansanJpCarry, sansanJpDayKey: serverStats.sansanJpDayKey || "", sansanJpTriggerAt: serverStats.sansanJpTriggerAt || 0, sansanJpDoneDay: serverStats.sansanJpDoneDay || "", nextBgmPattern: serverStats.nextBgmPattern === "B" ? "B" : "A", processedPayments: (serverStats.processedPayments || []).slice(-2000) });
        const snap = serializeActiveRound();
        const rStr = JSON.stringify(snap);
        if (useUpstash) {
          try {
            await upstashCommand(["MSET", UPSTASH_PLAYERS_KEY, pStr, UPSTASH_STATS_KEY, sStr, UPSTASH_ACTIVE_ROUND_KEY, rStr]);
          } catch (e) { console.error("Upstash保存エラー:", e.message || e); }
        } else {
          try {
            const writeAtomic = (filePath, content) => {
              const tmpPath = `${filePath}.tmp`;
              fs.writeFileSync(tmpPath, content, "utf8");
              fs.renameSync(tmpPath, filePath);
            };
            writeAtomic(DATA_PATH, JSON.stringify(pObj, null, 2));
            writeAtomic(STATS_PATH, sStr);
            if (snap) writeAtomic(ACTIVE_ROUND_PATH, rStr);
            else if (fs.existsSync(ACTIVE_ROUND_PATH)) fs.unlinkSync(ACTIVE_ROUND_PATH);
          } catch (e) { console.error("ローカル保存エラー:", e.message || e); }
        }
      } while (savePending);
    } finally {
      isSaving = false;
      currentSavePromise = null;
    }
  })();
  return currentSavePromise;
}
const scheduleSaveAll = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveAllDataNow(), 300); };

setInterval(() => {
  let recoveredAny = false; const seen = new Set();
  for (const c of wss.clients) { if (c.readyState !== 1 || !c.playerId || seen.has(c.playerId)) continue; seen.add(c.playerId); const p = players.get(c.playerId); if (!p) continue; let changed = false; if (ensurePlayerMissions(p)) changed = true; if (p.medals < RECOVERY_THRESHOLD) { p.medals = Math.min(RECOVERY_THRESHOLD, p.medals + RECOVERY_AMOUNT); changed = true; } if (changed) { recoveredAny = true; syncPlayerClients(p.id); } }
  if (recoveredAny) scheduleSaveAll();
}, RECOVERY_INTERVAL_MS);

const TARGET_PO = 0.96;
const getServerActualPo = () => (7680 + serverStats.recentOut) / (8000 + serverStats.recentIn);

function rollPoLevel() {
  const po = getServerActualPo();
  const diff = TARGET_PO - po;
  const mu = Math.max(1.0, Math.min(9.0, 5.0 + diff * 68.0));
  const absDiff = Math.abs(diff);
  const sigma = absDiff >= 0.06 ? 0.85 : absDiff >= 0.03 ? 1.25 : 1.65;
  const weights = [];
  for (let lv = 1; lv <= 9; lv++) {
    const z = (lv - mu) / sigma;
    weights.push(Math.exp(-0.5 * z * z));
  }
  return pickWeightedIndex(weights) + 1;
}

function rollPoLevelFor(itemKey, pid = null) {
  const lv = rollPoLevel();
  if (game && game.lastPoLevels) {
    const k = pid ? `${itemKey}:${pid}` : String(itemKey || "unknown");
    game.lastPoLevels[k] = lv;
  }
  return lv;
}

const getDynamicRevivalTriggerRate = (poLevel = rollPoLevelFor("revival_trigger")) => REVIVAL_TRIGGER_RATES[clampPoLevel(poLevel) - 1];

function rollDynamicSpVariant(poLevel = rollPoLevelFor("special")) {
  const b = serverStats.ballsSinceLastJpc;
  if (b >= 180) return "jpc";
  const jpcP = b < 30 ? 0.05 : b < 70 ? 0.24 : b < 120 ? 0.46 : 0.68;
  if (Math.random() < jpcP) return "jpc";
  const idx = pickWeightedIndex(SP_NON_JPC_WEIGHTS[clampPoLevel(poLevel) - 1]);
  return idx === 0 ? "mult10" : idx === 1 ? "mult50" : "sansan";
}

const shuffleArray = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const randomSuit = () => SUITS[Math.floor(Math.random() * 4)];
const SANSAN_INNER_POCKETS = [
  { id: "ss_in_r0",  kind: "reset", multAdd: 0,   emoji: "復活",  label: "2色スート復活！", color: "#10b981" },
  { id: "ss_in_100", kind: "mult",  multAdd: 1.0, emoji: "+100%", label: "配当 +100% 大UP！", color: "#f1c40f" },
  { id: "ss_in_r1",  kind: "reset", multAdd: 0,   emoji: "復活",  label: "2色スート復活！", color: "#10b981" },
  { id: "ss_in_50",  kind: "mult",  multAdd: 0.5, emoji: "+50%",  label: "配当 +50% UP！", color: "#e67e22" },
  { id: "ss_in_r2",  kind: "reset", multAdd: 0,   emoji: "復活",  label: "2色スート復活！", color: "#10b981" },
  { id: "ss_in_10",  kind: "mult",  multAdd: 0.1, emoji: "+10%",  label: "配当 +10% UP！", color: "#3498db" },
  { id: "ss_in_r3",  kind: "reset", multAdd: 0,   emoji: "復活",  label: "2色スート復活！", color: "#10b981" },
];

function createSansanOuterPockets() {
  const pairs18 = shuffleArray([...PAIR_IDS, ...PAIR_IDS, ...PAIR_IDS]);
  const pockets = [];
  let pIdx = 0;
  for (let i = 0; i < 20; i++) {
    pockets.push((i === 4 || i === 14) ? "special" : pairs18[pIdx++]);
  }
  return pockets;
}
function resetSansanOutPockets() {
  if (!Array.isArray(game.sansanOuterPockets) || game.sansanOuterPockets.length !== 20) {
    game.sansanOuterPockets = createSansanOuterPockets();
    return 0;
  }
  const counts = Object.fromEntries(PAIR_IDS.map((id) => [id, 0]));
  for (const k of game.sansanOuterPockets) if (counts[k] !== undefined) counts[k] += 1;
  const missing = [];
  for (const id of PAIR_IDS) {
    const need = Math.max(0, 3 - counts[id]);
    for (let i = 0; i < need; i++) missing.push(id);
  }
  const pool = shuffleArray(missing);
  let restored = 0;
  for (let i = 0; i < 20; i++) {
    if (game.sansanOuterPockets[i] === "out") {
      game.sansanOuterPockets[i] = pool.pop() || PAIR_IDS[Math.floor(Math.random() * PAIR_IDS.length)];
      restored += 1;
    }
  }
  return restored;
}
function enterSansanTime(subText = "18枠2色スート＆BALL消費なし！") {
  game.sansanActive = true;
  game.sansanOuterPockets = createSansanOuterPockets();
  game.sansanInnerSlots = [];
  game.outerMode = "sansan";
  game.innerMode = "sansan_continue";
  game.spVariant = "hidden";
  game.spRevealed = false;
  game.spTeasing = false;
  game.history.push("SS");
  sendSfx("special");
  sendBanner("SANSAN TIME", subText, "sansan", 3800);
  game.statusMessage = `SANSAN TIME 突入！！（${subText}）`;
  scheduleSaveAll();
}

// ===== ステンドグラス・シャッター（縦9×横8＝72マス・最下段作動・色別固定方向・レインボーHP1＆到達獲得） =====
const SHATTER_ROWS = 9, SHATTER_COLS = 8, SHATTER_TOTAL = SHATTER_ROWS * SHATTER_COLS;

function buildShatterColumnSuits(flowerCount = 18, rainbowCount = 4) {
  const grid = new Array(SHATTER_TOTAL);
  const baseOthers = ["sun", "drop", "leaf"];
  const extraFlowers = Math.max(0, Math.min(28, Math.floor(flowerCount) - SHATTER_COLS));
  const targetRainbows = Math.max(0, Math.min(12, Math.floor(rainbowCount)));
  const remTotal = (SHATTER_ROWS - 4) * SHATTER_COLS; // 40マス
  const extraPool = [];
  for (let i = 0; i < extraFlowers; i++) extraPool.push("flower");
  for (let i = 0; i < targetRainbows; i++) extraPool.push("rainbow");
  while (extraPool.length < remTotal) extraPool.push(baseOthers[extraPool.length % 3]);
  const shuffledExtra = shuffleArray(extraPool);

  let cursor = 0;
  for (let c = 0; c < SHATTER_COLS; c++) {
    // 各縦列（9マス）に必ず太陽・しずく・わかば・はなびらの4色を1個以上配置
    const colArr = [...SUITS];
    for (let k = 0; k < SHATTER_ROWS - 4; k++) colArr.push(shuffledExtra[cursor++]);
    const colShuffled = shuffleArray(colArr);
    // 初期配置の最下段(row=8)にレインボーが来た場合は上段の通常色と入れ替え
    if (colShuffled[SHATTER_ROWS - 1] === "rainbow") {
      const swapR = colShuffled.findIndex((s, r) => r < SHATTER_ROWS - 1 && s !== "rainbow");
      if (swapR >= 0) {
        colShuffled[SHATTER_ROWS - 1] = colShuffled[swapR];
        colShuffled[swapR] = "rainbow";
      }
    }
    for (let r = 0; r < SHATTER_ROWS; r++) {
      grid[r * SHATTER_COLS + c] = colShuffled[r];
    }
  }
  return grid;
}

function calcShatterAClearBonus(stage) {
  const s = Math.max(1, Math.floor(Number(stage) || 1));
  const table = [0, 1.00, 1.80, 2.80, 4.00, 5.50];
  return s < table.length ? table[s] : round2(5.50 + (s - 5) * 1.50);
}

// 累計200個以降、2個ごとに加速的に伸びるブロック配当（tickNo: 1=200個目, 2=202個目...）
function calcShatterABlockTickRate(tickNo) {
  const k = Math.max(1, Math.floor(Number(tickNo) || 1));
  return round2(0.02 + (k - 1) * 0.005 + Math.pow(Math.max(0, k - 10), 1.35) * 0.002);
}

const SHATTER_B_CEILING_BASE = [0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04, 0.04];

function buildShatterBCeilingRates(existingRates = null) {
  if (Array.isArray(existingRates) && existingRates.length === SHATTER_COLS) {
    return existingRates.map((v) => round2(Math.max(0.01, Number(v) || 0.04)));
  }
  return SHATTER_B_CEILING_BASE.slice();
}

function createShatterBoardA(stage = 1, carryHp1Bonus = 0, poLevel = null) {
  const cfg = getShatterAPoCfg(poLevel === null ? rollPoLevelFor("shatter_a") : poLevel);
  const suits72 = buildShatterColumnSuits(cfg.flowers, cfg.rainbows);
  const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
  const upperNormal = [];
  for (let i = 0; i < bottomStart; i++) {
    if (suits72[i] !== "rainbow") upperNormal.push(i);
  }
  // ステージ1のみリアルタイムPOに応じたHP1ブロックを追加（St.2以降はNOHIT持ち越し分のみ）
  const stage1PoHp1 = stage === 1 ? (cfg.stage1Hp1 || 0) : 0;
  const bonusHp1 = Math.max(0, Math.min(upperNormal.length, Math.floor(Number(carryHp1Bonus) || 0) + stage1PoHp1));
  const hp1Set = new Set(shuffleArray(upperNormal).slice(0, bonusHp1));
  const cells = suits72.map((suit, idx) => {
    const isRainbow = suit === "rainbow";
    const isBottom = idx >= bottomStart;
    const dir = SHATTER_SUIT_DIR[suit] || "h";
    const hp = (isRainbow || isBottom || hp1Set.has(idx)) ? 1 : 2;
    return { idx, suit, hp, maxHp: (isRainbow || isBottom) ? 1 : 2, kind: isRainbow ? "rainbow" : "normal", dir, broken: false };
  });
  return {
    stage,
    rows: SHATTER_ROWS,
    cols: SHATTER_COLS,
    clearBonusRate: calcShatterAClearBonus(stage),
    appliedHp1Bonus: bonusHp1,
    cells,
  };
}

function createShatterBoardB(ceilingLevels = null, ceilingRates = null, poLevel = null) {
  const cfg = getShatterBPoCfg(poLevel === null ? rollPoLevelFor("shatter_b") : poLevel);
  const suits72 = buildShatterColumnSuits(cfg.flowers, cfg.rainbows);
  const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
  const upperNormal = [];
  let fixedHp1Count = 0;
  for (let i = 0; i < SHATTER_TOTAL; i++) {
    if (suits72[i] === "rainbow" || i >= bottomStart) fixedHp1Count += 1;
    else upperNormal.push(i);
  }
  const targetHp1 = Math.max(fixedHp1Count, Math.min(SHATTER_TOTAL, Math.floor(Number(cfg.hp1Total) || 36)));
  const extraHp1Count = Math.max(0, Math.min(upperNormal.length, targetHp1 - fixedHp1Count));
  const hp1Set = new Set(shuffleArray(upperNormal).slice(0, extraHp1Count));
  const cells = suits72.map((suit, idx) => {
    const isRainbow = suit === "rainbow";
    const isBottom = idx >= bottomStart;
    const dir = SHATTER_SUIT_DIR[suit] || "h";
    const hp = (isRainbow || isBottom || hp1Set.has(idx)) ? 1 : 2;
    return { idx, suit, hp, maxHp: isRainbow ? 1 : 2, kind: isRainbow ? "rainbow" : "normal", dir, broken: false };
  });
  const lvArr = (Array.isArray(ceilingLevels) && ceilingLevels.length === SHATTER_COLS)
    ? ceilingLevels.slice()
    : new Array(SHATTER_COLS).fill(1);
  return {
    rows: SHATTER_ROWS,
    cols: SHATTER_COLS,
    ceilingLevels: lvArr,
    ceilingRates: buildShatterBCeilingRates(ceilingRates),
    hp1Count: fixedHp1Count + extraHp1Count,
    cells,
  };
}

function createInitialShatterState() {
  const bA = createShatterBoardA(1, 0);
  const bB = createShatterBoardB(null, null);
  return {
    modeA: {
      stage: 1, rows: SHATTER_ROWS, cols: SHATTER_COLS,
      totalRate: 0, brokenTotal: 0, maxChain: 0, allShatterCount: 0,
      nextStageHp1Bonus: 0, nextBlockBonusRate: calcShatterABlockTickRate(1),
      fxSeq: 0, clearBonusRate: bA.clearBonusRate, cells: bA.cells,
    },
    modeB: {
      stage: 1, grade: 1, rows: SHATTER_ROWS, cols: SHATTER_COLS,
      totalRate: 0, brokenTotal: 0, ceilingHitsTotal: 0, maxCeilingColsInOne: 0, allShatterCount: 0,
      ceilingUpTotal: 0, ceilingLevels: bB.ceilingLevels, ceilingRates: bB.ceilingRates,
      hp1Count: bB.hp1Count, fxSeq: 0, cells: bB.cells,
    },
  };
}

function getShatterNeighbors(idx, dirMode = "h") {
  const r = Math.floor(idx / SHATTER_COLS), c = idx % SHATTER_COLS, out = [];
  const dirs =
    dirMode === "bomb"  ? [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[1,-1],[-1,1],[1,1]] :
    dirMode === "h"     ? [[0,-1],[0,1]] :
    dirMode === "v"     ? [[-1,0],[1,0]] :
    dirMode === "cross" ? [[-1,0],[1,0],[0,-1],[0,1]] :
    [];
  for (const [dr, dc] of dirs) {
    const nr = r + dr, nc = c + dc;
    if (nr >= 0 && nr < SHATTER_ROWS && nc >= 0 && nc < SHATTER_COLS) out.push(nr * SHATTER_COLS + nc);
  }
  return out;
}

function applyShatterGravity(cells) {
  const drops = [];
  const next = Array.from({ length: SHATTER_TOTAL }, (_, idx) => ({
    idx, suit: "sun", hp: 0, maxHp: 2, kind: "normal", dir: "h", broken: true,
  }));
  for (let c = 0; c < SHATTER_COLS; c++) {
    let writeR = SHATTER_ROWS - 1;
    for (let r = SHATTER_ROWS - 1; r >= 0; r--) {
      const oldIdx = r * SHATTER_COLS + c;
      const cell = cells[oldIdx];
      if (!cell || cell.broken) continue;
      const newIdx = writeR * SHATTER_COLS + c;
      next[newIdx] = { ...cell, idx: newIdx };
      if (writeR !== r) drops.push({ fromIdx: oldIdx, toIdx: newIdx, dist: writeR - r });
      writeR -= 1;
    }
  }
  for (let i = 0; i < SHATTER_TOTAL; i++) cells[i] = next[i];
  return drops;
}

function cloneShatterCells(cells) {
  return (cells || []).map((c) => ({ ...c }));
}

function triggerRainbowEffect(cells, srcIdx, dmgMap, isModeB = false, forceColClear = false) {
  const r = Math.floor(srcIdx / SHATTER_COLS), c = srcIdx % SHATTER_COLS;
  // シャッターB特例：虹ブロックが最下段まで落下した場合は縦1列消去
  if (forceColClear) {
    for (let rr = 0; rr < SHATTER_ROWS; rr++) {
      const ti = rr * SHATTER_COLS + c;
      if (ti !== srcIdx) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
    }
    return { effect: "col_clear", label: "特例RAINBOW：縦1列レーザー！" };
  }
  const roll = Math.random();
  if (isModeB) {
    // シャッターB通常連鎖：縦1列消しなし（横1列・周囲8方向・同色共鳴の3種）
    if (roll < 0.36) {
      for (let cc = 0; cc < SHATTER_COLS; cc++) {
        const ti = r * SHATTER_COLS + cc;
        if (ti !== srcIdx) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
      }
      return { effect: "row_clear", label: "RAINBOW：横1列レーザー！" };
    }
    if (roll < 0.72) {
      for (const ti of getShatterNeighbors(srcIdx, "bomb")) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
      return { effect: "bomb_8", label: "RAINBOW：周囲8方向大爆発！" };
    }
    const pickSuit = SUITS[Math.floor(Math.random() * 4)];
    const same = shuffleArray(cells.filter((x) => !x.broken && x.suit === pickSuit)).slice(0, 8);
    for (const x of same) dmgMap.set(x.idx, (dmgMap.get(x.idx) || 0) + 1);
    return { effect: "color_burst", label: `RAINBOW：${(SUIT_INFO[pickSuit] && SUIT_INFO[pickSuit].name) || pickSuit}一斉共鳴！` };
  }
  // シャッターA：横1列・縦1列・周囲8方向・同色共鳴の4種
  if (roll < 0.28) {
    for (let cc = 0; cc < SHATTER_COLS; cc++) {
      const ti = r * SHATTER_COLS + cc;
      if (ti !== srcIdx) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
    }
    return { effect: "row_clear", label: "RAINBOW：横1列レーザー！" };
  }
  if (roll < 0.56) {
    for (let rr = 0; rr < SHATTER_ROWS; rr++) {
      const ti = rr * SHATTER_COLS + c;
      if (ti !== srcIdx) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
    }
    return { effect: "col_clear", label: "RAINBOW：縦1列レーザー！" };
  }
  if (roll < 0.82) {
    for (const ti of getShatterNeighbors(srcIdx, "bomb")) dmgMap.set(ti, (dmgMap.get(ti) || 0) + 2);
    return { effect: "bomb_8", label: "RAINBOW：周囲8方向大爆発！" };
  }
  const pickSuit = SUITS[Math.floor(Math.random() * 4)];
  const same = shuffleArray(cells.filter((x) => !x.broken && x.suit === pickSuit)).slice(0, 8);
  for (const x of same) dmgMap.set(x.idx, (dmgMap.get(x.idx) || 0) + 1);
  return { effect: "color_burst", label: `RAINBOW：${(SUIT_INFO[pickSuit] && SUIT_INFO[pickSuit].name) || pickSuit}一斉共鳴！` };
}

function refillShatterBoardB(cells, poLevel = null) {
  const cfg = getShatterBPoCfg(poLevel === null ? rollPoLevelFor("shatter_b") : poLevel);
  const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
  const emptyByCol = Array.from({ length: SHATTER_COLS }, () => []);
  const emptyAll = [];
  let existingHp1 = 0, existingFlowers = 0, existingRainbows = 0;

  for (let i = 0; i < SHATTER_TOTAL; i++) {
    const c = cells[i];
    if (!c || c.broken) {
      emptyByCol[i % SHATTER_COLS].push(i);
      emptyAll.push(i);
    } else {
      if (c.hp === 1) existingHp1 += 1;
      if (c.suit === "flower") existingFlowers += 1;
      if (c.suit === "rainbow") existingRainbows += 1;
    }
  }
  if (emptyAll.length === 0) {
    return { drops: [], hp1Count: existingHp1 };
  }

  const needFlowers = Math.max(0, Math.min(emptyAll.length, cfg.flowers - existingFlowers));
  const upperEmptyCount = emptyAll.filter((idx) => idx < bottomStart).length;
  const needRainbows = Math.max(0, Math.min(upperEmptyCount, cfg.rainbows - existingRainbows));
  const others = ["sun", "drop", "leaf"];
  const suitPool = [];
  for (let i = 0; i < needFlowers; i++) suitPool.push("flower");
  for (let i = 0; i < needRainbows; i++) suitPool.push("rainbow");
  while (suitPool.length < emptyAll.length) suitPool.push(others[suitPool.length % 3]);
  const shuffledSuits = shuffleArray(suitPool);

  // 新規補充セルのスート割り当て（補充直後に最下段へ虹が直接出現しないよう上段へ調整）
  const assignedSuit = new Map();
  for (let k = 0; k < emptyAll.length; k++) assignedSuit.set(emptyAll[k], shuffledSuits[k]);
  for (const idx of emptyAll) {
    if (idx >= bottomStart && assignedSuit.get(idx) === "rainbow") {
      const swapIdx = emptyAll.find((j) => j < bottomStart && assignedSuit.get(j) !== "rainbow");
      if (swapIdx !== undefined) {
        assignedSuit.set(idx, assignedSuit.get(swapIdx));
        assignedSuit.set(swapIdx, "rainbow");
      } else {
        assignedSuit.set(idx, others[idx % 3]);
      }
    }
  }

  // POレベルに応じて補充セルのHP1/HP2比率を調整
  let newFixedHp1 = 0;
  const upperNewNormal = [];
  for (const idx of emptyAll) {
    const suit = assignedSuit.get(idx);
    if (suit === "rainbow" || idx >= bottomStart) newFixedHp1 += 1;
    else upperNewNormal.push(idx);
  }
  const targetHp1 = Math.max(existingHp1 + newFixedHp1, Math.min(SHATTER_TOTAL, Math.floor(Number(cfg.hp1Total) || 36)));
  const extraHp1 = Math.max(0, Math.min(upperNewNormal.length, targetHp1 - existingHp1 - newFixedHp1));
  const hp1Set = new Set(shuffleArray(upperNewNormal).slice(0, extraHp1));

  const drops = [];
  for (let c = 0; c < SHATTER_COLS; c++) {
    const colEmpty = emptyByCol[c];
    if (colEmpty.length === 0) continue;
    const dist = colEmpty.length;
    for (const idx of colEmpty) {
      const suit = assignedSuit.get(idx);
      const isRainbow = suit === "rainbow";
      const isBottom = idx >= bottomStart;
      const dir = SHATTER_SUIT_DIR[suit] || "h";
      const hp = (isRainbow || isBottom || hp1Set.has(idx)) ? 1 : 2;
      cells[idx] = { idx, suit, hp, maxHp: isRainbow ? 1 : 2, kind: isRainbow ? "rainbow" : "normal", dir, broken: false };
      drops.push({ fromIdx: -1, toIdx: idx, dist });
    }
  }
  const finalHp1 = cells.filter((x) => x && !x.broken && x.hp === 1).length;
  return { drops, hp1Count: finalHp1 };
}

function findShatterCeilingPaths(cells, startIndices) {
  const visited = new Set();
  const parent = new Map();
  const queue = [];
  for (const sIdx of startIndices) {
    if (cells[sIdx] && cells[sIdx].broken && !visited.has(sIdx)) {
      visited.add(sIdx);
      parent.set(sIdx, -1);
      queue.push(sIdx);
    }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    for (const nIdx of getShatterNeighbors(cur, "cross")) {
      if (!visited.has(nIdx) && cells[nIdx] && cells[nIdx].broken) {
        visited.add(nIdx);
        parent.set(nIdx, cur);
        queue.push(nIdx);
      }
    }
  }
  const paths = [];
  for (let col = 0; col < SHATTER_COLS; col++) {
    if (!visited.has(col)) continue;
    const seq = [];
    let cur = col;
    while (cur !== -1 && cur !== undefined) {
      seq.push(cur);
      cur = parent.get(cur);
    }
    seq.reverse();
    paths.push({ col, cells: seq });
  }
  return paths;
}

function upgradeOneShatterBCeilingCol(modeObj) {
  if (!Array.isArray(modeObj.ceilingLevels) || modeObj.ceilingLevels.length !== SHATTER_COLS) {
    modeObj.ceilingLevels = new Array(SHATTER_COLS).fill(1);
  }
  if (!Array.isArray(modeObj.ceilingRates) || modeObj.ceilingRates.length !== SHATTER_COLS) {
    modeObj.ceilingRates = SHATTER_B_CEILING_BASE.slice();
  }
  const col = Math.floor(Math.random() * SHATTER_COLS);
  const addRate = rollShatterBOddsUp(rollPoLevelFor("shatter_b_odds"));
  modeObj.ceilingLevels[col] = (Number(modeObj.ceilingLevels[col]) || 1) + 1;
  modeObj.ceilingRates[col] = round2((Number(modeObj.ceilingRates[col]) || 0.04) + addRate);
  modeObj.ceilingUpTotal = (modeObj.ceilingUpTotal || 0) + 1;
  modeObj.grade = 1 + modeObj.ceilingUpTotal;
  modeObj.stage = modeObj.grade;
  return { col, addRate };
}

function runShatterWaveChain(modeObj, initialBroken, steps, waveState, isModeB = false) {
  let justBroken = initialBroken.slice();
  let brokenAdded = 0;
  while (justBroken.length > 0 && waveState.wave < 18) {
    waveState.wave += 1;
    const nextBroken = [], dmgMap = new Map(), waveSources = [];
    let rainbowLabel = "";
    for (const src of justBroken) {
      if (src.suit === "rainbow" || src.kind === "rainbow") {
        const rb = triggerRainbowEffect(modeObj.cells, src.idx, dmgMap, isModeB, Boolean(src.forceColClear));
        waveSources.push({ idx: src.idx, dir: rb.effect });
        if (!rainbowLabel) rainbowLabel = rb.label;
      } else {
        const dMode = SHATTER_SUIT_DIR[src.suit] || src.dir || "h";
        waveSources.push({ idx: src.idx, dir: dMode });
        for (const nIdx of getShatterNeighbors(src.idx, dMode)) {
          dmgMap.set(nIdx, (dmgMap.get(nIdx) || 0) + 1);
        }
      }
    }
    const wCracked = [], wBroken = [];
    for (const [nIdx, dmg] of dmgMap.entries()) {
      const target = modeObj.cells[nIdx];
      if (!target || target.broken) continue;
      target.hp -= dmg;
      if (target.hp <= 0) {
        target.hp = 0; target.broken = true;
        nextBroken.push(target);
        wBroken.push({ idx: target.idx, suit: target.suit, kind: target.kind });
      } else {
        wCracked.push(nIdx);
      }
    }
    if (wBroken.length > 0 || wCracked.length > 0 || rainbowLabel) {
      let curChain = 0;
      let ceilingUpCol = -1;
      let ceilingUpAdd = 0;
      if (wBroken.length > 0) {
        waveState.chain += 1;
        curChain = waveState.chain;
        if (isModeB && curChain >= 5) {
          const up = upgradeOneShatterBCeilingCol(modeObj);
          ceilingUpCol = up.col;
          ceilingUpAdd = up.addRate;
        }
      }
      const wLabel = wBroken.length > 0
        ? (ceilingUpCol >= 0 ? `${curChain}れんさ！ 天井+${Math.round(ceilingUpAdd * 100)}%！` : `${curChain}れんさ！`)
        : (rainbowLabel || "ヒビが波及！");
      const stepObj = {
        kind: wBroken.length > 0 ? "break" : "crack",
        wave: waveState.wave,
        chain: curChain,
        ceilingUpCol,
        ceilingUpAdd,
        label: wLabel,
        cracked: wCracked,
        broken: wBroken,
        sources: waveSources,
        cells: cloneShatterCells(modeObj.cells),
      };
      if (isModeB) {
        stepObj.ceilingRates = (modeObj.ceilingRates || []).slice();
        stepObj.ceilingLevels = (modeObj.ceilingLevels || []).slice();
      }
      steps.push(stepObj);
      brokenAdded += wBroken.length;
    }
    justBroken = nextBroken;
  }
  return brokenAdded;
}

function runShatterChainSteps(modeObj, suits, isModeB) {
  const steps = [];
  const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
  let justBroken = [];
  const cracked0 = [], broken0 = [];
  let totalBroken = 0;
  const startBrokenIndices = [];
  const waveState = { wave: 0, chain: 0 };

  for (let idx = bottomStart; idx < SHATTER_TOTAL; idx++) {
    const c = modeObj.cells[idx];
    if (!c || c.broken) continue;
    if (c.suit === "rainbow") {
      c.hp = 0; c.broken = true;
      justBroken.push(isModeB ? { ...c, forceColClear: true } : c);
      startBrokenIndices.push(c.idx);
      broken0.push({ idx: c.idx, suit: c.suit, kind: c.kind });
      continue;
    }
    if (!suits.includes(c.suit)) continue;
    c.hp -= 1;
    if (c.hp <= 0) {
      c.hp = 0; c.broken = true;
      justBroken.push(c);
      startBrokenIndices.push(c.idx);
      broken0.push({ idx: c.idx, suit: c.suit, kind: c.kind });
    } else {
      cracked0.push(c.idx);
    }
  }

  if (broken0.length === 0 && cracked0.length === 0) {
    if (!isModeB) {
      modeObj.nextStageHp1Bonus = Math.min(64, (modeObj.nextStageHp1Bonus || 0) + 3);
      steps.push({
        kind: "nohit",
        wave: 0,
        chain: 0,
        label: `NO HIT：NEXTステージHP1ブロック +3（計${modeObj.nextStageHp1Bonus}個）`,
        cracked: [],
        broken: [],
        sources: [],
        cells: cloneShatterCells(modeObj.cells),
      });
    }
    return { steps, totalBroken: 0, startBrokenIndices, waveState };
  }

  if (broken0.length > 0) waveState.chain = 1;
  const step0 = {
    kind: broken0.length > 0 ? "break" : "crack",
    wave: 0,
    chain: waveState.chain,
    ceilingUpCol: -1,
    ceilingUpAdd: 0,
    label: broken0.length > 0 ? "1れんさ！" : "最下段ヒット！",
    cracked: cracked0,
    broken: broken0,
    sources: [],
    cells: cloneShatterCells(modeObj.cells),
  };
  if (isModeB) {
    step0.ceilingRates = (modeObj.ceilingRates || []).slice();
    step0.ceilingLevels = (modeObj.ceilingLevels || []).slice();
  }
  steps.push(step0);
  totalBroken += broken0.length;
  totalBroken += runShatterWaveChain(modeObj, justBroken, steps, waveState, isModeB);

  return { steps, totalBroken, startBrokenIndices, waveState };
}

function countShatterABlockTicks(totalBroken) {
  return totalBroken < 200 ? 0 : Math.floor((totalBroken - 200) / 2) + 1;
}

function applyShatterHits(suits) {
  if (!game.shatter || !game.shatter.modeA || !game.shatter.modeB || (game.shatter.modeA.cells || []).length !== SHATTER_TOTAL) {
    game.shatter = createInitialShatterState();
  }

  // --- Type A：全消しボーナス（St.1=1.0倍〜上昇）＋200個以降2個ごと加速配当＋最下段到達レインボー獲得 ---
  const mA = game.shatter.modeA;
  const resA = runShatterChainSteps(mA, suits, false);
  const stepsA = resA.steps;
  let totalBrokenA = resA.totalBroken;

  if (totalBrokenA > 0) {
    const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
    for (let gLoop = 0; gLoop < 6; gLoop++) {
      const dropsA = applyShatterGravity(mA.cells);
      if (dropsA.length > 0) {
        stepsA.push({ kind: "gravity", chain: 0, label: "重力落下：新しい最下段がセット！", drops: dropsA, cells: cloneShatterCells(mA.cells) });
      }
      const bottomRainbows = [];
      const rbBrokenEv = [];
      for (let idx = bottomStart; idx < SHATTER_TOTAL; idx++) {
        const c = mA.cells[idx];
        if (c && !c.broken && c.suit === "rainbow") {
          c.hp = 0; c.broken = true;
          bottomRainbows.push(c);
          rbBrokenEv.push({ idx: c.idx, suit: c.suit, kind: c.kind });
        }
      }
      if (bottomRainbows.length === 0) break;
      totalBrokenA += bottomRainbows.length;
      resA.waveState.chain += 1;
      stepsA.push({
        kind: "rainbow_active",
        wave: resA.waveState.wave,
        chain: resA.waveState.chain,
        label: `${resA.waveState.chain}れんさ！ RAINBOW獲得！`,
        cracked: [],
        broken: rbBrokenEv,
        sources: [],
        cells: cloneShatterCells(mA.cells),
      });
      totalBrokenA += runShatterWaveChain(mA, bottomRainbows, stepsA, resA.waveState, false);
    }
  }

  let allShatterA = false;
  if (totalBrokenA > 0) {
    const prevBrokenA = mA.brokenTotal || 0;
    const nextBrokenA = prevBrokenA + totalBrokenA;
    const prevTicks = countShatterABlockTicks(prevBrokenA);
    const nextTicks = countShatterABlockTicks(nextBrokenA);
    let gainA = 0;
    for (let t = prevTicks + 1; t <= nextTicks; t++) {
      gainA = round2(gainA + calcShatterABlockTickRate(t));
    }
    mA.nextBlockBonusRate = calcShatterABlockTickRate(nextTicks + 1);
    mA.brokenTotal = nextBrokenA;
    mA.maxChain = Math.max(mA.maxChain || 0, resA.waveState.chain || 0);

    if (mA.cells.every((c) => c.broken)) {
      allShatterA = true;
      mA.allShatterCount = (mA.allShatterCount || 0) + 1;
      const clrRate = Number(mA.clearBonusRate) || calcShatterAClearBonus(mA.stage);
      gainA = round2(gainA + clrRate);
      mA.stage += 1;
      const carryHp1 = mA.nextStageHp1Bonus || 0;
      mA.nextStageHp1Bonus = 0;
      const nextB = createShatterBoardA(mA.stage, carryHp1);
      mA.clearBonusRate = nextB.clearBonusRate;
      mA.cells = nextB.cells;
      stepsA.push({
        kind: "reset",
        chain: 0,
        label: carryHp1 > 0
          ? `全消しクリア！！STAGE ${mA.stage}（HP1ブロック+${nextB.appliedHp1Bonus}追加）`
          : `全消しクリア！！STAGE ${mA.stage}`,
        cells: cloneShatterCells(mA.cells),
      });
    }
    mA.totalRate = round2((mA.totalRate || 0) + gainA);
    for (const rec of game.bets.values()) {
      if (!rec.baccarat || (rec.baccarat.type || "A") !== "A") continue;
      if (mA.brokenTotal >= STEP_TARGETS.shatterStockA) grantGameJpStep(rec.id, "baccarat", "method1", rec.baccarat.bet, 1.0, "シャッター累計180個粉砕");
      if (totalBrokenA >= STEP_TARGETS.shatterChainA || mA.allShatterCount >= 2) grantGameJpStep(rec.id, "baccarat", "method2", rec.baccarat.bet, 1.0, mA.allShatterCount >= 2 ? "シャッター全消し2回達成" : `シャッター${resA.waveState.chain}れんさ達成`);
    }
  }
  if (stepsA.length > 0) {
    mA.fxSeq = (mA.fxSeq || 0) + 1;
    broadcast({ type: "shatterFx", mode: "A", seq: mA.fxSeq, steps: stepsA, allShatter: allShatterA, chainCount: resA.waveState.chain || 0 });
  }

  // --- Type B：全列初期0.04倍・5連鎖〜PO連動大幅ODDSアップ・重力落下→虹最下段特例縦消し→上から不足分補充 ---
  const mB = game.shatter.modeB;
  if (!Array.isArray(mB.ceilingLevels) || mB.ceilingLevels.length !== SHATTER_COLS) {
    mB.ceilingLevels = new Array(SHATTER_COLS).fill(1);
  }
  if (!Array.isArray(mB.ceilingRates) || mB.ceilingRates.length !== SHATTER_COLS) {
    mB.ceilingRates = SHATTER_B_CEILING_BASE.slice();
  }
  const resB = runShatterChainSteps(mB, suits, true);
  const stepsB = resB.steps;
  let totalBrokenB = resB.totalBroken;

  let allShatterB = false;
  let reachedColsCount = 0;

  const awardShatterBCeilingPaths = (startIndices) => {
    const paths = findShatterCeilingPaths(mB.cells, startIndices);
    if (paths.length === 0) return;
    let pathGain = 0;
    const reachedCols = [];
    for (const p of paths) {
      const colRate = Number(mB.ceilingRates[p.col]) || 0.04;
      p.rate = colRate;
      pathGain = round2(pathGain + colRate);
      reachedCols.push(p.col);
    }
    reachedColsCount += paths.length;
    mB.totalRate = round2((mB.totalRate || 0) + pathGain);
    mB.ceilingHitsTotal = (mB.ceilingHitsTotal || 0) + paths.length;
    mB.maxCeilingColsInOne = Math.max(mB.maxCeilingColsInOne || 0, reachedColsCount);
    stepsB.push({
      kind: "path",
      chain: 0,
      ceilingUpCol: -1,
      ceilingUpAdd: 0,
      label: `天井到達！！${paths.length}列の配当を獲得！`,
      paths,
      reachedCols,
      ceilingRates: mB.ceilingRates.slice(),
      ceilingLevels: mB.ceilingLevels.slice(),
      cells: cloneShatterCells(mB.cells),
    });
  };

  if (totalBrokenB > 0) {
    const bottomStart = (SHATTER_ROWS - 1) * SHATTER_COLS;
    awardShatterBCeilingPaths(resB.startBrokenIndices);
    if (mB.cells.every((c) => c.broken)) {
      allShatterB = true;
      mB.allShatterCount = (mB.allShatterCount || 0) + 1;
    }

    // 重力落下 → 虹ブロックが最下段まで落下した場合は特例で縦1列消去＆連鎖
    for (let gLoop = 0; gLoop < 6; gLoop++) {
      const dropsB = applyShatterGravity(mB.cells);
      if (dropsB.length > 0) {
        stepsB.push({
          kind: "gravity",
          chain: 0,
          ceilingUpCol: -1,
          ceilingUpAdd: 0,
          label: "重力落下！",
          drops: dropsB,
          ceilingRates: mB.ceilingRates.slice(),
          ceilingLevels: mB.ceilingLevels.slice(),
          cells: cloneShatterCells(mB.cells),
        });
      }
      const bottomRainbows = [];
      const rbBrokenEv = [];
      for (let idx = bottomStart; idx < SHATTER_TOTAL; idx++) {
        const c = mB.cells[idx];
        if (c && !c.broken && c.suit === "rainbow") {
          c.hp = 0; c.broken = true;
          bottomRainbows.push({ ...c, forceColClear: true });
          rbBrokenEv.push({ idx: c.idx, suit: c.suit, kind: c.kind });
        }
      }
      if (bottomRainbows.length === 0) break;

      totalBrokenB += bottomRainbows.length;
      resB.waveState.chain += 1;
      let rbUpCol = -1, rbUpAdd = 0;
      if (resB.waveState.chain >= 5) {
        const up = upgradeOneShatterBCeilingCol(mB);
        rbUpCol = up.col;
        rbUpAdd = up.addRate;
      }
      stepsB.push({
        kind: "rainbow_active",
        wave: resB.waveState.wave,
        chain: resB.waveState.chain,
        ceilingUpCol: rbUpCol,
        ceilingUpAdd: rbUpAdd,
        label: rbUpCol >= 0
          ? `${resB.waveState.chain}れんさ！ 虹落下・縦ライン消去＆天井+${Math.round(rbUpAdd * 100)}%！`
          : `${resB.waveState.chain}れんさ！ 特例・虹縦ライン消去！`,
        cracked: [],
        broken: rbBrokenEv,
        sources: [],
        ceilingRates: mB.ceilingRates.slice(),
        ceilingLevels: mB.ceilingLevels.slice(),
        cells: cloneShatterCells(mB.cells),
      });
      totalBrokenB += runShatterWaveChain(mB, bottomRainbows, stepsB, resB.waveState, true);
      awardShatterBCeilingPaths(bottomRainbows.map((x) => x.idx));
      if (!allShatterB && mB.cells.every((c) => c.broken)) {
        allShatterB = true;
        mB.allShatterCount = (mB.allShatterCount || 0) + 1;
      }
    }

    mB.brokenTotal = (mB.brokenTotal || 0) + totalBrokenB;

    // 落下後、不足分だけ上から降ってくる補充（残存ブロックと天井配当はそのまま維持）
    const refilled = refillShatterBoardB(mB.cells);
    mB.hp1Count = refilled.hp1Count;
    if (refilled.drops.length > 0) {
      stepsB.push({
        kind: "refill",
        chain: 0,
        ceilingUpCol: -1,
        ceilingUpAdd: 0,
        label: "上からブロック補充！",
        drops: refilled.drops,
        ceilingRates: mB.ceilingRates.slice(),
        ceilingLevels: mB.ceilingLevels.slice(),
        cells: cloneShatterCells(mB.cells),
      });
    }

    for (const rec of game.bets.values()) {
      if (!rec.baccarat || rec.baccarat.type !== "B") continue;
      if ((mB.ceilingHitsTotal || 0) >= STEP_TARGETS.shatterStockB) grantGameJpStep(rec.id, "baccarat", "method1", rec.baccarat.bet, 1.0, "シャッター天井到達6回");
      if (reachedColsCount >= STEP_TARGETS.shatterCeilingMultiB || allShatterB) grantGameJpStep(rec.id, "baccarat", "method2", rec.baccarat.bet, 1.0, allShatterB ? "シャッターB全消し達成" : `シャッター天井${reachedColsCount}列同時到達`);
    }
  }

  if (stepsB.length > 0) {
    mB.fxSeq = (mB.fxSeq || 0) + 1;
    broadcast({ type: "shatterFx", mode: "B", seq: mB.fxSeq, steps: stepsB, allShatter: allShatterB, reachedColsCount, chainCount: resB.waveState.chain || 0 });
  }
}

function calcBalloonSlotValues(role, initHp, stage, levelUps) {
  const stageMult = 1 + (stage - 1) * 0.06, lvMultA = 1 + levelUps * 0.28 + levelUps * levelUps * 0.015, lvMultB = 1 + levelUps * 0.95 + levelUps * levelUps * 0.26;
  if (role === "prize") { const baseA = initHp === 1 ? 0.15 : initHp === 2 ? 0.24 : 0.34, baseB = initHp === 1 ? 0.03 : initHp === 2 ? 0.05 : 0.08; return { rateA: round2(baseA * stageMult * lvMultA), rateB: round2(baseB * stageMult * lvMultB), jpMult: 0 }; }
  if (role === "pair") return { rateA: round2(0.85 * stageMult * (1 + levelUps * 0.30)), rateB: round2(0.55 * stageMult * (1 + levelUps * 0.85 + levelUps * levelUps * 0.14)), jpMult: 0 };
  if (role === "jp") return { rateA: 0, rateB: 0, jpMult: round2(1.8 + (stage - 1) * 0.15 + levelUps * 0.85) };
  return { rateA: 0, rateB: 0, jpMult: 0 };
}
function recalcLayerMeta(layer) { const s = new Set(); let m = 1; for (const sl of layer.slots) { if (sl.maxHp > m) m = sl.maxHp; if ((sl.role === "prize" || sl.role === "jp") && sl.suit) s.add(sl.suit); } layer.prizeColorCount = s.size; layer.isColorUnified = s.size <= 1; layer.isHpUnified = m <= 1; }
function createBalloonLayer(stage) {
  const order = shuffleArray(SUITS), nextSuit = order[0], prizeSuits = order.slice(1), primarySuit = prizeSuits[0], colSuits = shuffleArray([primarySuit, primarySuit, prizeSuits[1], prizeSuits[2]]), nextHp = stage === 1 ? 1 : (Math.random() < 0.5 ? 1 : 2);
  const slots = [{ col: 0, role: "next", suit: nextSuit, pairId: null, hp: nextHp, maxHp: nextHp, initHp: nextHp, rateA: 0, rateB: 0, jpMult: 0, popped: false }];
  const hpPool = stage === 1 ? shuffleArray([1, 2, 2, 3]) : shuffleArray([2, 2, 3, 3]);
  for (let i = 0; i < 4; i++) { const hp = hpPool[i], vals = calcBalloonSlotValues("prize", hp, stage, 0); slots.push({ col: i + 1, role: "prize", suit: colSuits[i], pairId: null, hp, maxHp: hp, initHp: hp, rateA: vals.rateA, rateB: vals.rateB, jpMult: 0, popped: false }); }
  let jpSlotIdx = -1;
  if (Math.random() < BALLOON_JP_COL_RATE) { jpSlotIdx = 1 + Math.floor(Math.random() * 4); const sl = slots[jpSlotIdx], hp = Math.random() < 0.5 ? 2 : 3, vals = calcBalloonSlotValues("jp", hp, stage, 0); sl.role = "jp"; sl.hp = hp; sl.maxHp = hp; sl.initHp = hp; sl.jpMult = vals.jpMult; }
  if (Math.random() < BALLOON_PAIR_COL_RATE) { const cands = [1,2,3,4].filter((idx) => idx !== jpSlotIdx); const sl = slots[cands[Math.floor(Math.random() * cands.length)]], pickedPair = TWO_SUIT_PAIRS[Math.floor(Math.random() * TWO_SUIT_PAIRS.length)], vals = calcBalloonSlotValues("pair", 1, stage, 0); sl.role = "pair"; sl.suit = null; sl.pairId = pickedPair.id; sl.hp = 1; sl.maxHp = 1; sl.initHp = 1; sl.rateA = vals.rateA; sl.rateB = vals.rateB; }
  let tasks = 0; for (const sl of slots) { if ((sl.role === "prize" || sl.role === "jp") && sl.suit !== primarySuit) tasks += 1; if (sl.hp > 1) tasks += sl.hp - 1; }
  const layer = { stage, levelUps: 0, oddsPower: 0, nextSuit, primarySuit, taskProb: Math.min(0.95, Math.max(0.25, tasks / 12.0)), prizeColorCount: 3, isColorUnified: false, isHpUnified: false, slots };
  recalcLayerMeta(layer); return layer;
}
function upgradeBalloonNextLayer(layer, poLevel = null) {
  const lv = poLevel === null || poLevel === undefined ? rollPoLevelFor("balloon_b") : poLevel;
  const boost = rollBalloonBLevelUpBoost(lv);
  layer.levelUps += 1;
  layer.oddsPower = round2((Number(layer.oddsPower) || 0) + boost);
  const tasks = [];
  for (const sl of layer.slots) { if ((sl.role === "prize" || sl.role === "jp") && sl.suit !== layer.primarySuit) tasks.push({ type: "color", sl }); if (sl.hp > 1) tasks.push({ type: "hp", sl }); }
  if (tasks.length > 0 && (Math.random() < (layer.taskProb || 0.67) || layer.levelUps >= 18)) { const p = tasks[Math.floor(Math.random() * tasks.length)]; if (p.type === "color") p.sl.suit = layer.primarySuit; else if (p.type === "hp" && p.sl.hp > 1) { p.sl.hp -= 1; p.sl.maxHp = p.sl.hp; } }
  for (const sl of layer.slots) if (sl.role === "prize" || sl.role === "pair" || sl.role === "jp") { const vals = calcBalloonSlotValues(sl.role, sl.initHp, layer.stage, layer.oddsPower); sl.rateA = vals.rateA; sl.rateB = vals.rateB; sl.jpMult = vals.jpMult; }
  recalcLayerMeta(layer);
}

// ===== バルーン Type A 専用（プレイヤー個別＋サーバー時刻同期スロット） =====
const BALLOON_A_PARTIAL_RATE = { 1: 0.04, 2: 0.08, 3: 0.15, 4: 0.25 };
const BALLOON_A_ODDS_UP_ADD = 0.05;
const BALLOON_A_CHANCE_ADD = 3;
const BALLOON_A_CLEAR_BONUS_MAX = 5.00;
function calcBalloonAClearBonus(stage) {
  const table = [0, 0.10, 0.20, 0.35, 0.50, 0.65, 0.80, BALLOON_A_CLEAR_BONUS_MAX];
  if (stage <= 0) return 0;
  return stage < table.length ? table[stage] : BALLOON_A_CLEAR_BONUS_MAX;
}
function createBalloonALayer(stage) {
  const hpPool =
    stage <= 1 ? shuffleArray([1, 1, 1, 2]) :
    stage <= 3 ? shuffleArray([1, 1, 2, 2]) :
    stage <= 5 ? shuffleArray([1, 2, 2, 2]) :
                 shuffleArray([2, 2, 2, 2]);
  return SUITS.map((suit, col) => {
    const hp = hpPool[col];
    return {
      col, role: "prize", suit, hp, maxHp: hp, initHp: hp,
      rate: BALLOON_A_PARTIAL_RATE[hp] || 0.08,
      oddsUpCount: 0, popped: false,
    };
  });
}
function createInitialBalloonAState() {
  const spPairId = PAIR_IDS[Math.floor(Math.random() * PAIR_IDS.length)];
  return {
    stage: 1, totalRate: 0, clearBonusRate: calcBalloonAClearBonus(1),
    slots: createBalloonALayer(1),
    spPairId,
    chanceTimeLeft: 0, chanceTimeSeq: 0, lastChanceAdd: 0, lastChanceSource: "",
    slotSeq: 0, lastSlot: null, lastSlotEvents: [],
    slotPhase: "idle", slotTimeline: [],
    clearSeq: 0, lastClearBonus: 0,
    popSeq: 0, lastPopCols: [],
    oddsUpSeq: 0, lastOddsUpCol: -1,
  };
}
function captureBalloonASnapshot(modeA) {
  return {
    stage: modeA.stage,
    totalRate: modeA.totalRate,
    clearBonusRate: modeA.clearBonusRate,
    slots: (modeA.slots || []).map((sl) => ({ ...sl })),
    spPairId: modeA.spPairId,
    chanceTimeLeft: modeA.chanceTimeLeft || 0,
    clearSeq: modeA.clearSeq || 0,
    lastClearBonus: modeA.lastClearBonus || 0,
    oddsUpSeq: modeA.oddsUpSeq || 0,
    lastOddsUpCol: modeA.lastOddsUpCol ?? -1,
    popSeq: modeA.popSeq || 0,
  };
}
function getDisplayedBalloonAState(modeA) {
  if (!modeA) return createInitialBalloonAState();
  const tl = Array.isArray(modeA.slotTimeline) ? modeA.slotTimeline : [];
  if (tl.length > 0 && game.phase !== "RESULT" && game.phase !== "BETTING") {
    const cur = tl[0];
    const snap = cur.revealed ? cur.postSnapshot : cur.preSnapshot;
    return {
      ...snap,
      slotPhase: cur.revealed ? "result" : "spinning",
      slotSeq: (cur.slotRes && cur.slotRes.seq) || modeA.slotSeq || 0,
      lastSlot: cur.slotRes || modeA.lastSlot || null,
      slotRevealAt: cur.revealAt || 0,
    };
  }
  return {
    ...captureBalloonASnapshot(modeA),
    slotPhase: "idle",
    slotSeq: modeA.slotSeq || 0,
    lastSlot: modeA.lastSlot || null,
    slotRevealAt: 0,
  };
}
function flushAllBalloonASlotTimelines() {
  for (const modeA of game.balloonACards.values()) {
    modeA.slotTimeline = [];
    modeA.slotPhase = "idle";
  }
}
function stepBalloonASlotTimelines(nowMs) {
  if (game.phase === "BETTING" || game.phase === "RESULT") return;
  for (const [pid, modeA] of game.balloonACards.entries()) {
    const tl = Array.isArray(modeA.slotTimeline) ? modeA.slotTimeline : [];
    if (tl.length === 0) continue;
    const cur = tl[0];
    const sendToPid = (obj) => {
      const s = JSON.stringify(obj);
      for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) c.send(s);
    };
    if (!cur.revealed && nowMs >= cur.revealAt) {
      cur.revealed = true;
      modeA.slotPhase = "result";
      const kind = cur.slotRes && cur.slotRes.kind;
      if (kind === "jp_step" || kind === "odds_up" || kind === "chance_time") sendToPid({ type: "sfx", name: "special" });
      else if (kind === "hit") sendToPid({ type: "sfx", name: "balloon_pop" });
      if (cur.popCols && cur.popCols.length > 0) {
        sendToPid({ type: "balloonAPop", popSeq: cur.postSnapshot.popSeq || modeA.popSeq, cols: cur.popCols, stage: cur.postSnapshot.stage });
      }
      if (cur.chanceAdded > 0) {
        sendToPid({ type: "balloonAChance", seq: modeA.chanceTimeSeq, add: cur.chanceAdded, totalLeft: cur.postSnapshot.chanceTimeLeft, source: "slot" });
      }
      syncPlayerClients(pid);
    } else if (cur.revealed && nowMs >= cur.holdUntil) {
      tl.shift();
      if (tl.length > 0) {
        modeA.slotPhase = "spinning";
        sendToPid({ type: "sfx", name: "rim" });
      } else {
        modeA.slotPhase = "idle";
      }
      syncPlayerClients(pid);
    }
  }
}
function applyBalloonAHitSlot(modeA, targetSl, popColsOut, clearEventsOut) {
  if (!targetSl || targetSl.popped || targetSl.hp <= 0) return false;
  targetSl.hp -= 1;
  if (popColsOut) popColsOut.push(targetSl.col);
  if (targetSl.hp <= 0) {
    targetSl.popped = true;
    modeA.totalRate = round2(modeA.totalRate + targetSl.rate);
    const allCleared = modeA.slots.every((s) => s.popped || s.hp <= 0);
    if (allCleared) {
      const bonus = modeA.clearBonusRate;
      modeA.totalRate = round2(modeA.totalRate + bonus);
      modeA.clearSeq += 1;
      modeA.lastClearBonus = bonus;
      if (clearEventsOut) clearEventsOut.push({ clearedStage: modeA.stage, bonus });
      modeA.stage += 1;
      modeA.clearBonusRate = calcBalloonAClearBonus(modeA.stage);
      modeA.slots = createBalloonALayer(modeA.stage);
    }
  }
  return true;
}
function spinBalloonASansanSlot(modeA, popColsOut, clearEventsOut, poLevel = null) {
  const lv = poLevel === null || poLevel === undefined ? rollPoLevelFor("balloon_a") : poLevel;
  const alive = modeA.slots.filter((s) => !s.popped && s.hp > 0);
  const slotKinds = ["miss", "hit", "odds_up", "chance_time", "jp_step"];
  let kind = slotKinds[pickWeightedIndex(BALLOON_A_SLOT_WEIGHTS[clampPoLevel(lv) - 1])] || "miss";
  if ((kind === "hit" || kind === "odds_up") && alive.length === 0) kind = "miss";

  let result;
  if (kind === "hit") {
    const target = alive[Math.floor(Math.random() * alive.length)];
    const sName = (SUIT_INFO[target.suit] && SUIT_INFO[target.suit].name) || target.suit;
    applyBalloonAHitSlot(modeA, target, popColsOut, clearEventsOut);
    result = { kind: "hit", suit: target.suit, col: target.col, label: `${sName}1個HIT！`, detail: `${sName}の風船を1個割った！` };
  } else if (kind === "odds_up") {
    const target = alive[Math.floor(Math.random() * alive.length)];
    const sName = (SUIT_INFO[target.suit] && SUIT_INFO[target.suit].name) || target.suit;
    target.rate = round2(target.rate + BALLOON_A_ODDS_UP_ADD);
    target.oddsUpCount = (target.oddsUpCount || 0) + 1;
    modeA.oddsUpSeq += 1;
    modeA.lastOddsUpCol = target.col;
    result = { kind: "odds_up", suit: target.suit, col: target.col, label: "ODDS UP！", detail: `${sName}の配当がUP！` };
  } else if (kind === "chance_time") {
    result = { kind: "chance_time", suit: null, col: -1, label: "チャンスタイム +3！", detail: "3回の間、HIT2倍！" };
  } else if (kind === "jp_step") {
    result = { kind: "jp_step", suit: null, col: -1, label: "JP STEP GET!", detail: "JACKPOTステップ獲得！" };
  } else {
    result = { kind: "miss", suit: null, col: -1, label: "ハズレ", detail: "NO HIT…" };
  }
  modeA.slotSeq += 1;
  modeA.lastSlot = { seq: modeA.slotSeq, ...result };
  return modeA.lastSlot;
}
function createBingoCard(type = "A", freeCount = null, pid = null) {
  const fc = Math.max(0, Math.min(9, freeCount === null || freeCount === undefined ? rollBingoFreeCount(rollPoLevelFor(type === "B" ? "bingo_b" : "bingo_a", pid)) : Math.floor(Number(freeCount) || 0)));
  const freeSet = new Set();
  if (fc >= 1) {
    freeSet.add(12);
    const others = [];
    for (let i = 0; i < 25; i++) if (i !== 12) others.push(i);
    for (const idx of shuffleArray(others).slice(0, fc - 1)) freeSet.add(idx);
  }
  const nonFree = [];
  for (let i = 0; i < 25; i++) if (!freeSet.has(i)) nonFree.push(i);
  const nums = shuffleArray(Array.from({ length: BINGO_MAX_NUM }, (_, i) => i + 1)).slice(0, nonFree.length);
  const stars = new Set(shuffleArray(nonFree).slice(0, Math.min(2, nonFree.length)));
  const cells = [];
  let nIdx = 0;
  for (let i = 0; i < 25; i++) {
    if (freeSet.has(i)) cells.push({ num: 0, suit: "free", star: false, opened: true });
    else {
      const n = nums[nIdx++];
      cells.push({ num: n, suit: getBingoNumSuit(n), star: stars.has(i), opened: false });
    }
  }
  const winLines = getWinningBingoLines(cells);
  return { type, freeCount: fc, cells, lines: winLines.length, winningLines: winLines };
}
function getWinningBingoLines(cells) { const r = []; BINGO_LINES.forEach((ln, idx) => { if (ln.every((cIdx) => cells[cIdx].opened)) r.push(idx); }); return r; }
function rollJpStepIncrease(betAmount, bonusMult = 1.0) {
  const bet = Math.max(MIN_BET, Math.floor(Number(betAmount) || 0));
  const base = bet * bonusMult;
  const r = Math.random();
  const [minM, maxM] =
    r < 0.845 ? [1.0, 1.4] :
    r < 0.94  ? [1.4, 2.2] :
    r < 0.99  ? [2.2, 5.0] :
                [5.0, 10.0];
  const lo = Math.max(1, Math.round(base * minM));
  const hi = Math.max(lo, Math.round(base * maxM));
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}
function addJpStep(player, amount = 1, betAmount = 0, jpBonusMult = 1.0, sourceLabel = "") {
  if (!player || amount <= 0) return 0; let addedSteps = 0, addedValue = 0;
  const evBonus = liveOps ? liveOps.getActiveEventBonusForPlayer(player, "wonderful_garden") : { jpStepMult: 1 };
  const effMult = jpBonusMult * (evBonus.jpStepMult || 1);
  for (let i = 0; i < amount; i++) { if ((player.jpSteps || 0) >= MAX_JP_STEPS) break; player.jpSteps = (player.jpSteps || 0) + 1; addedSteps += 1; if (betAmount > 0) { const inc = rollJpStepIncrease(betAmount, effMult); player.jpValue = Math.max(0, Math.floor((player.jpValue || 0) + inc)); addedValue += inc; } }
if (addedSteps > 0) for (const c of wss.clients) if (c.readyState === 1 && c.playerId === player.id) c.send(JSON.stringify({ type: "jpGain", addedSteps, addedValue, jpSteps: player.jpSteps, jpValue: player.jpValue, sourceLabel }));
  return addedValue;
}

const game = {
  phase: "BETTING", countdown: BETTING_SEC, ballCount: 0, firstThreeOuts: 0, patternIndex: 0, bgmPattern: "A", outerMode: "normal", innerMode: "special",
  sansanActive: false, sansanOuterPockets: [], sansanInnerSlots: [], revivalContPatternIdx: 0, revivalRetPatternIdx: 0,
  spVariant: "hidden", spRevealed: false, spTeasing: false, revivalUsed: false, betsLocked: false, bonusMult: 1.0,
  suitHits: { sun: 0, drop: 0, leaf: 0, flower: 0 }, suitCombos: { sun: 0, drop: 0, leaf: 0, flower: 0 }, towerSuitStreaks: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  towerOddsMult: 1.0, towerOddsUpSeq: 0, lastTowerOddsUp: null, pairHits: {},
  balloon: { stage: 1, levelUpSeq: 0, popSeq: 0, lastPopEvents: [], totalRateA: 0, totalRateB: 0, poppedCount: 0, current: null, next: null, modeA: createInitialBalloonAState() },
  bingoCalledA: [], bingoCalledB: [], bingoQueueB: [],
  bingoNextNumsA: { sun: null, drop: null, leaf: null, flower: null },
  bingoNextNumsB: { sun: null, drop: null, leaf: null, flower: null },
  bingoCountsB: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  poLevel: 5,
  lastPoLevels: {},
  bingoFreeCounts: new Map(),
  balloonACards: new Map(),
  bingoCards: new Map(),
  isPerfectRound: false,
  shatter: null,
  jpc: { active: false, stations: [], innerEntries: [], isLastBall: false, jpMult: 1, wcRound: 1, wcBurstTarget: WC_BURST_COUNT, wcLaunchedCount: 0, wcBurstTimer: 0, wcMultiActive: false, challengerNum: null, miniBets: new Map(), miniWinners: [], stationPayouts: {}, winnerStation: null, winnerName: "", winnerJpMult: 1 },
  sansanJp: { active: false, subPhase: "INTRO", startedAt: 0, winnerReadyAt: 0, winnerEndAt: 0, spinCount: 0, paidReels: [false,false,false,false,false], payoutReelIdx: -1, stoppedCount: 0, poolAtStart: SANSAN_JP_START, predeterminedWinnerId: null, winnerId: null, winnerName: "", winnerStation: null, winnerPrize: 0, pendingSpinDrops: null, playersState: {} },
  history: [], bets: new Map(), roundStepTrack: new Map(), roundMiniTotalBets: new Map(), roundJpcLogs: [],
  lastReturnMult: 0, lastResults: [], pendingHit: null, nextAction: null, pendingEndText: "", pendingReturnMult: 0,
  statusMessage: "ベット受付中（10 / 100 / 1000 加算式・最大1,000）",
};

function getOrCreateStepTrack(pid) { if (!game.roundStepTrack.has(pid)) game.roundStepTrack.set(pid, { balloon: { method1: false, method2: false }, bingo: { method1: false, method2: false }, tower: { method1: false, method2: false }, baccarat: { method1: false, method2: false } }); return game.roundStepTrack.get(pid); }
function grantGameJpStep(pid, gKey, category, betAmount, jpBonusMult = 1.0, sourceLabel = "") { if (!pid || betAmount <= 0) return 0; const pl = players.get(pid); if (!pl) return 0; const track = getOrCreateStepTrack(pid); if (!track[gKey] || track[gKey][category]) return 0; track[gKey][category] = true; return addJpStep(pl, 1, betAmount, jpBonusMult, `${sourceLabel}（${category === "method1" ? "方法1" : "方法2"}）`); }

let outerAngle = 0, innerAngle = 0; const rimFlashes = []; let collectFlash = 0;
const ball = { active: false, mode: "outer", x: CX, y: CY, vx: 0, vy: 0, age: 0, stickDuration: 13.0, stickScale: 1.0, lockedIndex: null, lockAge: 0, lastRimSound: 0 };
let wcBalls = [], wcBallSeq = 0;

function pickRandomPattern(exclude = -1) { const c = OUTER_PATTERNS.map((_, i) => i).filter((i) => i !== exclude); return c[Math.floor(Math.random() * c.length)]; }
function getCurrentOuterPockets() { if (game.outerMode === "revival") return REVIVAL_OUTER_POCKETS; if (game.outerMode === "jpc") return JPC_OUTER_POCKETS; if (game.outerMode === "sansan" && game.sansanOuterPockets.length === 20) return game.sansanOuterPockets; return OUTER_PATTERNS[game.patternIndex].pockets; }
function getCurrentInnerPockets() {
  if (game.innerMode === "revival_continue") return REVIVAL_CONTINUE_PATTERNS[game.revivalContPatternIdx];
  if (game.innerMode === "revival_return") return REVIVAL_RETURN_PATTERNS[game.revivalRetPatternIdx];
  if (game.innerMode === "jpc") return buildJpcInnerPockets(game.jpc);
  if (game.innerMode === "sansan_continue") return SANSAN_INNER_POCKETS;
  return [...TWO_SUIT_PAIRS, SP_VARIANTS[game.spRevealed ? game.spVariant : "hidden"] || SP_VARIANTS.hidden];
}
function getOuterPocketPos(idx) { const a = outerAngle + (idx / 20) * Math.PI * 2; return { x: CX + Math.cos(a) * R_OUTER_POCKET_RING, y: CY + Math.sin(a) * R_OUTER_POCKET_RING, angle: a }; }
function getInnerPocketPos(idx) { const n = getCurrentInnerPockets().length || 7, a = innerAngle + (idx / n) * Math.PI * 2; return { x: CX + Math.cos(a) * R_INNER_POCKET_RING, y: CY + Math.sin(a) * R_INNER_POCKET_RING, angle: a }; }
function normalizeAngleDiff(a, b) { let d = (a - b) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return Math.abs(d); }

function pickNextBingoNumberForSuitA(suit) {
  const { min, max } = BINGO_SUIT_RANGES[suit];
  return min + Math.floor(Math.random() * (max - min + 1));
}
function getBingoBSuitMap() {
  const map = new Map();
  const q = Array.isArray(game.bingoQueueB) ? game.bingoQueueB : [];
  for (let i = 0; i < q.length; i++) {
    const bucketIdx = Math.min(3, Math.floor(i / BINGO_B_SLOT_MAX));
    map.set(q[i], SUITS[bucketIdx]);
  }
  return map;
}
function syncBingoBCardSuits(card) {
  if (!card || card.type !== "B" || !Array.isArray(card.cells)) return;
  const map = getBingoBSuitMap();
  for (const c of card.cells) {
    if (c.num > 0 && !c.opened && map.has(c.num)) c.suit = map.get(c.num);
  }
}
function syncBingoBState() {
  const q = Array.isArray(game.bingoQueueB) ? game.bingoQueueB : [];
  game.bingoNextNumsB = { sun: null, drop: null, leaf: null, flower: null };
  game.bingoCountsB = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  SUITS.forEach((s, idx) => {
    const start = idx * BINGO_B_SLOT_MAX;
    game.bingoNextNumsB[s] = start < q.length ? q[start] : null;
    game.bingoCountsB[s] = Math.min(BINGO_B_SLOT_MAX, Math.max(0, q.length - start));
  });
  for (const card of game.bingoCards.values()) syncBingoBCardSuits(card);
}
function initBingoNextNums(resetQueueB = false) {
  game.bingoNextNumsA = { sun: null, drop: null, leaf: null, flower: null };
  for (const s of SUITS) game.bingoNextNumsA[s] = pickNextBingoNumberForSuitA(s);
  if (resetQueueB || !Array.isArray(game.bingoQueueB) || (game.bingoQueueB.length === 0 && game.bingoCalledB.length === 0)) {
    const calledSet = new Set(game.bingoCalledB || []);
    const rem = [];
    for (let n = 1; n <= BINGO_MAX_NUM; n++) if (!calledSet.has(n)) rem.push(n);
    game.bingoQueueB = shuffleArray(rem);
  }
  syncBingoBState();
}
function consumeBingoNumberForSuit(suit, type = "A") {
  if (type === "B") {
    const sIdx = SUITS.indexOf(suit);
    if (sIdx < 0) return null;
    const start = sIdx * BINGO_B_SLOT_MAX;
    if (!Array.isArray(game.bingoQueueB) || start >= game.bingoQueueB.length) return null;
    const [picked] = game.bingoQueueB.splice(start, 1);
    game.bingoCalledB.push(picked);
    syncBingoBState();
    return picked;
  }
  let picked = game.bingoNextNumsA[suit];
  if (picked === null) picked = pickNextBingoNumberForSuitA(suit);
  if (!game.bingoCalledA.includes(picked)) game.bingoCalledA.push(picked);
  game.bingoNextNumsA[suit] = pickNextBingoNumberForSuitA(suit);
  return picked;
}

function getBgmScene() {
  if (game.phase === "SANSAN_JP") return game.sansanJp.subPhase === "WINNER" ? "jpc_win" : "sansan_jp";
  if (game.phase === "REVIVAL_SILENCE") return "silence";
  if (game.phase === "BETTING") return "betting";
  if (game.phase === "RESULT") return game.isPerfectRound ? "perfect" : "result";
  if (game.phase === "PERFECT_HOLD") return "perfect";
  if (game.phase === "JPC_PREP") return "jpc_start";
  if (game.phase === "JPC_RESULT") return "jpc_win";
  if (game.phase === "ROLLING_JPC_INNER" || (game.phase === "INNER_DELAY" && game.nextAction === "jpc_inner") || (game.phase === "COLLECTING" && game.innerMode === "jpc" && ball.mode === "inner")) return "jpc_inner";
  if (game.phase === "ROLLING_JPC_OUTER" || (game.phase === "OUTER_DELAY" && game.nextAction === "jpc_outer") || (game.phase === "ZOOM_OUT_DELAY" && game.nextAction === "jpc_outer") || (game.phase === "LAUNCH_PAUSE" && game.nextAction === "jpc_outer") || (game.phase === "COLLECTING" && game.outerMode === "jpc" && ball.mode === "outer")) return "jpc_outer";
  if (game.sansanActive) return "sansan";
  if (game.phase === "ROLLING_REVIVAL_INNER" || (game.phase === "INNER_DELAY" && game.nextAction === "revival_inner") || (game.phase === "COLLECTING" && (game.innerMode === "revival_continue" || game.innerMode === "revival_return") && ball.mode === "inner")) return "revival_inner";
  if (game.phase === "ROLLING_REVIVAL_OUTER" || (game.phase === "OUTER_DELAY" && game.nextAction === "revival_outer") || (game.phase === "COLLECTING" && game.outerMode === "revival" && ball.mode === "outer")) return "revival_outer";
  if (game.phase === "ROLLING_SPECIAL" || (game.phase === "INNER_DELAY" && game.nextAction === "special") || (game.phase === "COLLECTING" && ball.mode === "inner" && game.innerMode === "special")) return "special";
  const suf = game.bgmPattern === "B" ? "_b" : "";
  if (game.ballCount >= 41) return "ball_5"; if (game.ballCount >= 31) return `ball_4${suf}`; if (game.ballCount >= 21) return `ball_3${suf}`; if (game.ballCount >= 11) return `ball_2${suf}`; return `ball_1${suf}`;
}

function ensureShatterState() { if (!game.shatter || !game.shatter.modeA || !game.shatter.modeB || (game.shatter.modeA.cells || []).length !== SHATTER_TOTAL) game.shatter = createInitialShatterState(); return game.shatter; }
function getOrCreateBalloonA(pid) {
  if (!pid) return createInitialBalloonAState();
  if (!game.balloonACards.has(pid)) game.balloonACards.set(pid, createInitialBalloonAState());
  return game.balloonACards.get(pid);
}
function getOrCreateBingoCard(pid, preferredType = null) {
  const pl = players.get(pid), targetType = preferredType || (pl && pl.bingoType) || "A", existing = game.bingoCards.get(pid);
  if (!existing || (preferredType && existing.type !== targetType && game.phase === "BETTING")) {
    const freeKey = `${pid}:${targetType}`;
    if (!game.bingoFreeCounts.has(freeKey)) {
      const lv = rollPoLevelFor(targetType === "B" ? "bingo_b" : "bingo_a", pid);
      game.bingoFreeCounts.set(freeKey, rollBingoFreeCount(lv));
    }
    const card = createBingoCard(targetType, game.bingoFreeCounts.get(freeKey), pid);
    const calledList = targetType === "B" ? game.bingoCalledB : game.bingoCalledA;
    if (calledList.length > 0) { const set = new Set(calledList); for (const c of card.cells) if (c.num > 0 && set.has(c.num)) c.opened = true; card.winningLines = getWinningBingoLines(card.cells); card.lines = card.winningLines.length; }
    if (targetType === "B") syncBingoBCardSuits(card);
    game.bingoCards.set(pid, card);
  }
  return game.bingoCards.get(pid);
}
function calcPlayerBetsSummary(pid) {
  const rec = game.bets.get(pid), pl = players.get(pid), track = getOrCreateStepTrack(pid), mb = game.jpc.miniBets.get(pid) || null;
  let myMiniResult = null; if (mb && game.jpc.winnerStation !== null) { const won = Number(mb.station) === Number(game.jpc.winnerStation); myMiniResult = { won, station: mb.station, bet: mb.bet, win: won ? mb.bet * 10 : 0 }; }
  const card = game.bingoCards.get(pid), myModeA = getDisplayedBalloonAState(getOrCreateBalloonA(pid)), openedCount = card ? card.cells.filter((c) => c.opened).length : 0, starOpenedCount = card ? card.cells.filter((c) => c.star && c.opened).length : 0;
  const towerCh = rec && rec.tower ? rec.tower.choice : null, towerIsPair = towerCh ? PAIR_IDS.includes(towerCh) : false;
  const towerPairSum = towerIsPair && PAIR_BY_ID[towerCh] ? (game.suitHits[PAIR_BY_ID[towerCh].suits[0]] || 0) + (game.suitHits[PAIR_BY_ID[towerCh].suits[1]] || 0) : 0;
  const sh = ensureShatterState();
  const shType = (rec && rec.baccarat && rec.baccarat.type === "B") ? "B" : (rec && rec.baccarat ? "A" : ((pl && pl.shatterType) || "A"));
  const stepProgress = {
    balloon: { method1Done: track.balloon.method1, method2Done: track.balloon.method2, method1Cur: (rec && rec.balloon && rec.balloon.type === "B") ? game.balloon.stage : (myModeA.stage || 1), method1Target: STEP_TARGETS.balloonStockStage },
    bingo: { method1Done: track.bingo.method1, method2Done: track.bingo.method2, method1Cur: openedCount, method1Target: card && card.type === "B" ? STEP_TARGETS.bingoStockCellsB : STEP_TARGETS.bingoStockCellsA, method2Stars: starOpenedCount, method2LineTarget: card && card.type === "B" ? STEP_TARGETS.bingoLuckLinesB : STEP_TARGETS.bingoLuckLinesA },
    tower: { method1Done: track.tower.method1, method2Done: track.tower.method2, method1Cur: towerCh ? (towerIsPair ? towerPairSum : (game.suitHits[towerCh] || 0)) : 0, method1Target: towerIsPair ? STEP_TARGETS.towerPairStockSum : STEP_TARGETS.towerSingleStock, method2Cur: towerCh ? (towerIsPair ? (game.pairHits[towerCh] || 0) : (game.suitCombos[towerCh] || 0)) : 0, method2Target: towerIsPair ? 1 : STEP_TARGETS.towerSingleLuckCombo },
    baccarat: { method1Done: track.baccarat.method1, method2Done: track.baccarat.method2, method1Cur: shType === "B" ? (sh.modeB.ceilingHitsTotal || 0) : (sh.modeA.brokenTotal || 0), method1Target: shType === "B" ? STEP_TARGETS.shatterStockB : STEP_TARGETS.shatterStockA },
  };
  const myJpcPayoutInfo = (game.jpc.stationPayouts && game.jpc.stationPayouts[pid]) ? game.jpc.stationPayouts[pid] : null;
  const res = { totalBet: 0, totalPayout: 0, returnBonus: 0, jpcPayout: 0, miniJpPayout: 0, miniJpTotalBet: game.roundMiniTotalBets.get(pid) || 0, hasLastBets: Boolean(pl && pl.lastRoundBets), balloon: { bet: 0, type: (pl && pl.balloonType) || "A", payout: 0 }, bingo: { bet: 0, type: (pl && pl.bingoType) || "A", payout: 0, lines: 0 }, tower: { bet: 0, choice: null, steps: 0, payout: 0 }, baccarat: { bet: 0, type: (pl && pl.shatterType) || "A", stage: 1, broken: 0, payout: 0 }, myMiniBet: mb, myMiniResult, myJpcPayoutInfo, stepProgress };
  if (card) { res.bingo.lines = card.lines; res.bingo.type = card.type; }
  for (const l of game.roundJpcLogs) {
    if (l.stationPayouts && l.stationPayouts[pid]) res.jpcPayout += Math.max(0, Math.floor(Number(l.stationPayouts[pid].prize) || 0));
    else if (l.winnerId === pid) res.jpcPayout += l.jpPrize || 0;
    if (l.miniWins && l.miniWins[pid]) res.miniJpPayout += l.miniWins[pid];
  }
  if (!rec) return res;
  if (rec.balloon) { const bType = rec.balloon.type || "A", rate = bType === "B" ? game.balloon.totalRateB : (myModeA.totalRate || 0), pay = Math.floor(rec.balloon.bet * rate * game.bonusMult); res.balloon = { bet: rec.balloon.bet, type: bType, payout: pay }; res.totalBet += rec.balloon.bet; res.totalPayout += pay; }
  if (rec.bingo) { const gType = rec.bingo.type || (card ? card.type : "A"), lines = card ? card.lines : 0, pay = Math.floor(rec.bingo.bet * calcBingoLineRate(lines, gType) * game.bonusMult); res.bingo = { bet: rec.bingo.bet, type: gType, payout: pay, lines }; res.totalBet += rec.bingo.bet; res.totalPayout += pay; }
  if (rec.tower) { const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch), steps = isPair ? (game.pairHits[ch] || 0) : (game.suitHits[ch] || 0), pay = Math.floor(rec.tower.bet * (isPair ? calcTowerPairRate(steps) : calcTowerSingleRate(steps)) * game.towerOddsMult * game.bonusMult); res.tower = { bet: rec.tower.bet, choice: ch, steps, payout: pay }; res.totalBet += rec.tower.bet; res.totalPayout += pay; }
  if (rec.baccarat) { const sType = rec.baccarat.type === "B" ? "B" : "A", m = sType === "B" ? sh.modeB : sh.modeA, rate = Number(m.totalRate) || 0, pay = Math.floor(rec.baccarat.bet * rate * game.bonusMult); res.baccarat = { bet: rec.baccarat.bet, type: sType, stage: m.stage || 1, broken: m.brokenTotal || 0, payout: pay }; res.totalBet += rec.baccarat.bet; res.totalPayout += pay; }
  if (game.lastReturnMult > 0 && res.totalBet > 0) res.returnBonus = Math.floor(res.totalBet * game.lastReturnMult * game.bonusMult);
  return res;
}
function broadcast(obj) { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === 1) c.send(s); }
const sendSfx = (name) => broadcast({ type: "sfx", name });
const sendBanner = (text, sub = "", theme = "gold", durationMs = 2800) => broadcast({ type: "banner", text, sub, theme, durationMs });

function sendPlayerUpdate(ws, p) {
  if (!p.userId) { p.userId = generateUniqueUserId(); scheduleSaveAll(); }
  let dirty = false;
  if (prunePlayerInbox(p)) dirty = true;
  if (prunePlayerItems(p)) dirty = true;
  if (ensurePlayerMissions(p)) dirty = true;
  if (dirty) scheduleSaveAll();
  const level = Math.max(1, Math.floor(Number(p.level) || 1));
  const exp = Math.max(0, Math.floor(Number(p.exp) || 0));
  const nextLevelExp = getExpRequiredForLevel(level);
  const remainExp = Math.max(0, nextLevelExp - exp);
  const totalExp = Math.max(0, Math.floor(Number(p.totalExp) || 0));
  const nextNameChangeAt = (p.nameChangedAt || 0) > 0 ? (p.nameChangedAt + NAME_CHANGE_COOLDOWN_MS) : 0;
  if (ws.readyState === 1) ws.send(JSON.stringify({ type: "me", player: { id: p.id, publicId: getPublicPlayerId(p.id), userId: p.userId, nameChangedAt: p.nameChangedAt || 0, nextNameChangeAt, name: p.name, medals: p.medals, tickets: Math.max(0, Math.floor(Number(p.tickets) || 0)), ticketsFree: Math.max(0, Math.floor(Number(p.ticketsFree) || 0)), ticketsPaid: Math.max(0, Math.floor(Number(p.ticketsPaid ?? p.tickets) || 0)), level, exp, nextLevelExp, remainExp, totalExp, activeCloverBuff: Boolean(p.activeCloverBuff), isDiscord: p.isDiscord, jpSteps: p.jpSteps || 0, jpValue: (p.jpSteps || 0) > 0 ? Math.max(0, Math.floor(p.jpValue || 0)) : 0, stationNo: p.stationNo || 1, bingoType: p.bingoType || "A", balloonType: p.balloonType || "A", shatterType: p.shatterType || "A", hasLastBets: Boolean(p.lastRoundBets), items: buildClientItemsList(p), inbox: Array.isArray(p.inbox) ? p.inbox : [], missions: buildClientMissionsList(p) } }));
}
function sendMyRoundState(ws) { if (ws.readyState !== 1 || !ws.playerId) return; ws.send(JSON.stringify({ type: "myRound", bingoCard: getOrCreateBingoCard(ws.playerId), balloonA: getDisplayedBalloonAState(getOrCreateBalloonA(ws.playerId)), summary: calcPlayerBetsSummary(ws.playerId) })); }
function syncPlayerClients(pid) { const p = players.get(pid); if (!p) return; for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) { sendPlayerUpdate(c, p); sendMyRoundState(c); } }
function syncAllPlayers() { for (const c of wss.clients) if (c.playerId && players.has(c.playerId)) { sendPlayerUpdate(c, players.get(c.playerId)); sendMyRoundState(c); } }
function getActiveParticipantsCount() { let count = 0; for (const rec of game.bets.values()) if (calcPlayerBetsSummary(rec.id).totalBet > 0) count++; return count; }

function buildSansanJpSchedule(isWinner) {
  const reelsOrder = shuffleArray([0,1,2,3,4]), schedule = {};
  if (isWinner) {
    const first4 = shuffleArray([1,2,3,4,5,6,7,8,9,10,11,12,13,14]).slice(0, 4);
    for (let i = 0; i < 4; i++) { const sp = first4[i]; if (!schedule[sp]) schedule[sp] = []; schedule[sp].push(reelsOrder[i]); }
    schedule[SANSAN_JP_TOTAL_SPINS] = [reelsOrder[4]];
  } else {
    const hitCount = 2 + Math.floor(Math.random() * 3), spins = shuffleArray([1,2,3,4,5,6,7,8,9,10,11,12,13,14,15]).slice(0, hitCount);
    for (let i = 0; i < hitCount; i++) { const sp = spins[i]; if (!schedule[sp]) schedule[sp] = []; schedule[sp].push(reelsOrder[i]); }
  }
  return schedule;
}
function startSansanJackpotGame(nowMs = Date.now()) {
  const onlineIds = [];
  for (const c of wss.clients) if (c.readyState === 1 && c.playerId && players.has(c.playerId) && !onlineIds.includes(c.playerId)) onlineIds.push(c.playerId);
  if (onlineIds.length === 0) return false;
  const prevState = game.phase !== "SANSAN_JP" ? {
    phase: game.phase, countdown: game.countdown, nextAction: game.nextAction, statusMessage: game.statusMessage,
    outerMode: game.outerMode, innerMode: game.innerMode,
    pendingHit: game.pendingHit ? { ...game.pendingHit } : null,
    pendingEndText: game.pendingEndText, pendingReturnMult: game.pendingReturnMult,
    ball: { ...ball }, wcBalls: wcBalls.map((b) => ({ ...b })), prevSceneMap: Array.from(sceneStartedAtMap.entries()), pausedAt: nowMs,
  } : null;
  serverStats.sansanJpDayKey = getJstDateString(nowMs);
  serverStats.sansanJpDoneDay = serverStats.sansanJpDayKey;
  sceneStartedAtMap.delete("sansan_jp");
  const chosenWinnerId = onlineIds[Math.floor(Math.random() * onlineIds.length)], pState = {};
  for (const pid of onlineIds) { const p = players.get(pid); pState[pid] = { id: pid, name: p.name, stationNo: p.stationNo || 1, tier: pickSansanJpTier(), schedule: buildSansanJpSchedule(pid === chosenWinnerId), locked: [false,false,false,false,false], spinResults: ["blank","blank","blank","blank","blank"], medalDrops: [0,0,0,0,0], totalMedals: 0 }; }
  game.phase = "SANSAN_JP";
  game.sansanJp = { active: true, subPhase: "INTRO", startedAt: nowMs, winnerEndAt: 0, spinCount: 0, paidReels: [false,false,false,false,false], payoutReelIdx: -1, stoppedCount: 0, poolAtStart: serverStats.sansanJpPool, predeterminedWinnerId: chosenWinnerId, winnerId: null, winnerName: "", winnerStation: null, winnerPrize: 0, playersState: pState, prevState };
  sendSfx("special"); sendBanner("SANSAN JACKPOT!!", "全プレイヤー参加", "jpc", 3200);
  game.statusMessage = "SANSAN JACKPOT 発動";
  scheduleSaveAll(); return true;
}
function prepareSansanJpSpin() {
  const sj = game.sansanJp; sj.spinCount += 1; sj.stoppedCount = 0; sj.payoutReelIdx = -1; sj.paidReels = [false,false,false,false,false];
  const nextDrops = {};
  for (const ps of Object.values(sj.playersState)) {
    const spinRes = [], drops = [], sched = (ps.schedule && ps.schedule[sj.spinCount]) || [], prevDrops = (sj.pendingSpinDrops && sj.pendingSpinDrops[ps.id]) || [0,0,0,0,0];
    for (let i = 0; i < SANSAN_JP_REELS; i++) { if (ps.locked[i]) { spinRes.push("locked"); drops.push(prevDrops[i] > 0 ? prevDrops[i] : rollSansanJpMedal(ps.tier)); } else { drops.push(0); spinRes.push(sched.includes(i) ? "jp" : "blank"); } }
    ps.spinResults = spinRes; ps.medalDrops = [0,0,0,0,0]; nextDrops[ps.id] = drops;
  }
  sj.pendingSpinDrops = nextDrops; sj.subPhase = "SPINNING"; sendSfx("launch");
}
function applySansanJpReelStopMedal(reelIdx) {
  const sj = game.sansanJp; let anyPaid = false;
  for (const ps of Object.values(sj.playersState)) { const reserved = sj.pendingSpinDrops && sj.pendingSpinDrops[ps.id] ? sj.pendingSpinDrops[ps.id][reelIdx] : 0; if (ps.locked[reelIdx] && reserved > 0) { ps.medalDrops[reelIdx] = reserved; ps.totalMedals += reserved; recordPoStat(0, reserved); const pl = players.get(ps.id); if (pl) { pl.medals += reserved; const pst = ensurePlayerStats(pl); pst.totalWin += reserved; pst.sansanJpTotalWin += reserved; pst.lastActiveAt = Date.now(); } anyPaid = true; } }
  if (anyPaid) { sj.payoutReelIdx = reelIdx; sendSfx("hit"); syncAllPlayers(); scheduleSaveAll(); }
}
function finalizeSansanJpWinner(nowMs) {
  const sj = game.sansanJp, winPid = sj.predeterminedWinnerId || Object.keys(sj.playersState)[0], winPs = sj.playersState[winPid], winPl = players.get(winPid), prize = serverStats.sansanJpPool;
  if (winPl) { winPl.medals += prize; const wst = ensurePlayerStats(winPl); wst.sansanJpWins += 1; wst.sansanJpTotalWin += prize; wst.totalWin += prize; wst.maxRoundWin = Math.max(wst.maxRoundWin, prize + (winPs ? winPs.totalMedals : 0)); wst.lastActiveAt = nowMs; }
  serverStats.sansanJpPool = SANSAN_JP_START; serverStats.sansanJpCarry = 0;
  sj.winnerId = winPid; sj.winnerName = winPs ? winPs.name : "プレイヤー"; sj.winnerStation = winPs ? winPs.stationNo : 1; sj.winnerPrize = prize; sj.subPhase = "WINNER"; sj.winnerEndAt = nowMs + SANSAN_JP_WINNER_HOLD_SEC * 1000;
  sendSfx("special"); sendBanner("SANSAN JACKPOT!!", `ST.${sj.winnerStation} ${sj.winnerName} が ${prize.toLocaleString()} 獲得！！`, "jpc", 6000);
  pushSystemChat(`【SANSAN JACKPOT】 ST.${sj.winnerStation} ${sj.winnerName} さんが ${prize.toLocaleString()} を獲得しました！！`);
  syncAllPlayers(); scheduleSaveAll();
}
function stepSansanJp() {
  const sj = game.sansanJp, nowMs = Date.now(), elapsedSec = Math.max(0, (nowMs - sj.startedAt) / 1000 - sansanJpAudioOffset);
  if (sj.subPhase === "INTRO") { if (elapsedSec >= SANSAN_JP_TIMELINE[0].start) prepareSansanJpSpin(); return; }
  if (sj.subPhase === "WINNER_DELAY") { game.statusMessage = "SANSAN JACKPOT 集計中"; if (nowMs >= sj.winnerReadyAt) finalizeSansanJpWinner(nowMs); return; }
  if (sj.subPhase === "WINNER") {
    game.statusMessage = "SANSAN JACKPOT 当選発表";
    if (nowMs >= sj.winnerEndAt) {
      const prev = sj.prevState;
      sj.active = false; sj.prevState = null;
      ensureDailySansanJpSchedule(nowMs);
      if (prev && prev.phase && prev.phase !== "SANSAN_JP" && prev.phase !== "RESULT") {
        const pausedDelta = Math.max(0, nowMs - (prev.pausedAt || nowMs));
        sceneStartedAtMap.clear();
        for (const [k, v] of (prev.prevSceneMap || [])) sceneStartedAtMap.set(k, v + pausedDelta);
        game.phase = prev.phase; game.countdown = prev.countdown; game.nextAction = prev.nextAction;
        game.statusMessage = prev.statusMessage; game.outerMode = prev.outerMode; game.innerMode = prev.innerMode;
        game.pendingHit = prev.pendingHit; game.pendingEndText = prev.pendingEndText; game.pendingReturnMult = prev.pendingReturnMult;
        Object.assign(ball, prev.ball); ball.lastRimSound = 0;
        wcBalls = Array.isArray(prev.wcBalls) ? prev.wcBalls.map((b) => ({ ...b, lastRimSound: 0 })) : [];
        activeBgmScene = "";
        syncAllPlayers();
      } else {
        resetForNextRound();
      }
    }
    return;
  }
  const tl = SANSAN_JP_TIMELINE[sj.spinCount - 1]; if (!tl) return;
  if (sj.subPhase === "SPINNING") { game.statusMessage = "SANSAN JACKPOT 抽選中"; if (elapsedSec >= tl.stops[0]) { sj.subPhase = "STOPPING"; sj.stoppedCount = 1; sendSfx("pocket_lock"); applySansanJpReelStopMedal(0); } return; }
  if (sj.subPhase === "STOPPING") {
    while (sj.stoppedCount < SANSAN_JP_REELS && elapsedSec >= tl.stops[sj.stoppedCount]) { const idx = sj.stoppedCount; sj.stoppedCount += 1; sendSfx("pocket_lock"); applySansanJpReelStopMedal(idx); }
    if (sj.stoppedCount >= SANSAN_JP_REELS) {
      for (const ps of Object.values(sj.playersState)) for (let i = 0; i < SANSAN_JP_REELS; i++) if (!ps.locked[i] && ps.spinResults[i] === "jp") ps.locked[i] = true;
      if (sj.spinCount >= SANSAN_JP_TOTAL_SPINS) { sj.subPhase = "WINNER_DELAY"; sj.winnerReadyAt = nowMs + 7000; game.statusMessage = "SANSAN JACKPOT 集計中"; syncAllPlayers(); scheduleSaveAll(); }
      else { sj.subPhase = "SPIN_RESULT"; syncAllPlayers(); scheduleSaveAll(); }
    }
    return;
  }
  if (sj.subPhase === "SPIN_RESULT") { const nextTl = SANSAN_JP_TIMELINE[sj.spinCount]; if (nextTl && elapsedSec >= nextTl.start) prepareSansanJpSpin(); }
}

function buildSnapshot() {
  const betsList = [];
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet <= 0) continue;
    const g = [rec.balloon && "BL", rec.bingo && "BG", rec.tower && "TW", rec.baccarat && "SH"].filter(Boolean).join("/");
    betsList.push({ id: rec.id, name: rec.name, gamesText: g, totalBet: sum.totalBet, payout: sum.totalPayout });
  }

  const onlinePlayersMap = new Map();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.playerId || onlinePlayersMap.has(c.playerId)) continue;
    const pl = players.get(c.playerId);
    if (!pl) continue;
    const sum = calcPlayerBetsSummary(pl.id);
    const rec = game.bets.get(pl.id);
    const gamesText = rec ? [rec.balloon && "BL", rec.bingo && "BG", rec.tower && "TW", rec.baccarat && "SH"].filter(Boolean).join("/") : "";
    onlinePlayersMap.set(pl.id, {
      id: pl.id, name: pl.name, stationNo: pl.stationNo || 1,
      totalBet: sum.totalBet, gamesText,
    });
  }
  const onlinePlayers = Array.from(onlinePlayersMap.values()).sort((a, b) => a.stationNo - b.stationNo);
  const hitFlashing = Boolean(game.phase === "COLLECTING" && ball.lockedIndex !== null && ball.lockAge < HIT_FLASH_SEC);
  const hitFlashes = [];
  if (hitFlashing) hitFlashes.push({ mode: ball.mode, index: ball.lockedIndex });
  for (const wb of wcBalls) {
    if (wb.lockedIndex !== null && wb.lockAge < HIT_FLASH_SEC) hitFlashes.push({ mode: wb.mode, index: wb.lockedIndex });
  }
  const activeBallsSnap = wcBalls.length > 0
    ? wcBalls.map((wb) => ({ id: wb.id, active: true, mode: wb.mode, x: Number(wb.x.toFixed(2)), y: Number(wb.y.toFixed(2)), locked: wb.lockedIndex !== null }))
    : (ball.active ? [{ id: 0, active: true, mode: ball.mode, x: Number(ball.x.toFixed(2)), y: Number(ball.y.toFixed(2)), locked: ball.lockedIndex !== null }] : []);
  const miniByStation = {}; for (const mb of game.jpc.miniBets.values()) miniByStation[mb.station] = (miniByStation[mb.station] || 0) + mb.bet;
  const bgmScene = getBgmScene();
  syncServerBgmScene(bgmScene);

  return {
    type: "state",
    onlineCount: onlinePlayers.length || wss.clients.size,
    onlinePlayers,
    phase: game.phase,
    bgmScene, bgmPattern: game.bgmPattern === "B" ? "B" : "A", bgmNextPattern: serverStats.nextBgmPattern === "B" ? "B" : "A", bgmBStatus: getBgmBStatus(), bgmStartedAt: activeBgmStartedAt, bgmEpoch: activeBgmEpoch, bgmServerNow: Date.now(),
    numSyncBucket: Math.floor(Date.now() / 7000),
    ballCount: game.ballCount, outActive: !devOutDisabled && game.ballCount >= 4, devOutDisabled: Boolean(devOutDisabled), sansanJpPool: serverStats.sansanJpPool, sansanJpAudioOffset: round2(sansanJpAudioOffset),
    sansanJp: game.sansanJp.active ? { active: true, subPhase: game.sansanJp.subPhase, spinCount: game.sansanJp.spinCount, totalSpins: SANSAN_JP_TOTAL_SPINS, payoutReelIdx: game.sansanJp.payoutReelIdx, stoppedCount: game.sansanJp.stoppedCount, poolAtStart: game.sansanJp.poolAtStart, winnerId: game.sansanJp.winnerId, winnerName: game.sansanJp.winnerName, winnerStation: game.sansanJp.winnerStation, winnerPrize: game.sansanJp.winnerPrize, players: Object.values(game.sansanJp.playersState).map((ps) => ({ id: ps.id, name: ps.name, stationNo: ps.stationNo, locked: ps.locked, spinResults: ps.spinResults, medalDrops: ps.medalDrops, totalMedals: ps.totalMedals })) } : { active: false },
    sansanActive: game.sansanActive, sansanOutCount: game.sansanOuterPockets.filter((k) => k === "out").length, sansanEndCount: game.sansanOuterPockets.filter((k) => k === "out").length, outerMode: game.outerMode, outerPockets: getCurrentOuterPockets(), innerMode: game.innerMode,
    innerPockets: getCurrentInnerPockets().map((p) => ({ emoji: p.emoji, color: p.color, suits: p.suits || null, kind: p.kind || null, stationNum: p.stationNum || null, isJpUp: Boolean(p.isJpUp) })),
    spTeasing: game.spTeasing, spRevealed: game.spRevealed, jpStepConditions: JP_STEP_CONDITIONS, jpStepDetail: JP_STEP_DETAIL, stepTargets: STEP_TARGETS,
    suitHits: game.suitHits, suitCombos: game.suitCombos, towerSuitStreaks: game.towerSuitStreaks, towerOddsMult: game.towerOddsMult, towerOddsUpSeq: game.towerOddsUpSeq, lastTowerOddsUp: game.lastTowerOddsUp, pairHits: game.pairHits,
    balloon: { stage: game.balloon.stage, levelUpSeq: game.balloon.levelUpSeq, popSeq: game.balloon.popSeq, lastPopEvents: game.balloon.lastPopEvents, totalRateA: game.balloon.totalRateA, totalRateB: game.balloon.totalRateB, poppedCount: game.balloon.poppedCount, current: game.balloon.current, next: game.balloon.next, modeA: game.balloon.modeA },
    bingoNextNums: game.bingoNextNumsA, bingoNextNumsA: game.bingoNextNumsA, bingoNextNumsB: game.bingoNextNumsB, bingoCountsB: game.bingoCountsB, shatter: ensureShatterState(),
    jpc: {
      active: game.jpc.active,
      innerEntries: Array.isArray(game.jpc.innerEntries) ? game.jpc.innerEntries : [],
      isLastBall: Boolean(game.jpc.isLastBall),
      jpMult: Math.max(1, Math.floor(Number(game.jpc.jpMult) || 1)),
      wcLaunchedCount: Math.max(0, Math.floor(Number(game.jpc.wcLaunchedCount) || 0)),
      wcBurstTotal: Math.max(1, Math.floor(Number(game.jpc.wcBurstTarget) || WC_BURST_COUNT)),
      wcMultiActive: Boolean(game.jpc.wcMultiActive),
      stations: game.jpc.stations.map((s) => ({
        num: s.num, ownerId: s.ownerId, ownerName: s.ownerName, count: s.count,
        entryCount: (game.jpc.innerEntries || []).filter((n) => Number(n) === s.num).length,
        wcRate: calcWonderfulChallengeRate(s.count),
        seated: Boolean(s.seated), eligible: Boolean(s.eligible), miniBetTotal: miniByStation[s.num] || 0,
      })),
      challengerNum: game.jpc.challengerNum, miniWinners: game.jpc.miniWinners,
      winnerStation: game.jpc.winnerStation, winnerName: game.jpc.winnerName, winnerJpMult: game.jpc.winnerJpMult,
    },
    bonusMult: game.bonusMult, history: game.history, statusMessage: game.statusMessage, bets: betsList,
    roundJpcLogs: game.roundJpcLogs.map((l) => ({ ballCount: l.ballCount, winnerStation: l.winnerStation, winnerName: l.winnerName, jpMult: l.jpMult, miniWinnerCount: Object.keys(l.miniWins || {}).length })),
    lastResults: game.lastResults, outerAngle, innerAngle, collectFlash: Number(collectFlash.toFixed(2)),
    rimFlashes: rimFlashes.map((f) => ({ x: Number(f.x.toFixed(1)), y: Number(f.y.toFixed(1)), alpha: Number(f.alpha.toFixed(2)) })),
    hitFlash: hitFlashes.length > 0 ? hitFlashes[hitFlashes.length - 1] : null,
    hitFlashes,
    ball: activeBallsSnap.length > 0 ? activeBallsSnap[0] : { active: false, mode: ball.mode, x: Number(ball.x.toFixed(2)), y: Number(ball.y.toFixed(2)), locked: false },
    balls: activeBallsSnap,
  };
}

function resetForNextRound() {
  sceneStartedAtMap.clear();
  sceneElapsedMsMap.clear();
  wasInJpcBgm = false;
  activeBgmScene = "";
  game.bgmPattern = serverStats.nextBgmPattern === "B" ? "B" : "A";
  serverStats.nextBgmPattern = game.bgmPattern === "A" ? "B" : "A";
  game.phase = "BETTING"; game.countdown = BETTING_SEC; game.ballCount = 0; game.firstThreeOuts = 0; game.patternIndex = pickRandomPattern(-1); game.outerMode = "normal"; game.innerMode = "special";
  game.sansanActive = false; game.sansanOuterPockets = []; game.sansanInnerSlots = []; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.revivalUsed = false; game.betsLocked = false; game.bonusMult = 1.0;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  game.towerOddsMult = 1.0; game.towerOddsUpSeq = 0; game.lastTowerOddsUp = null; game.pairHits = {}; for (const pid of PAIR_IDS) game.pairHits[pid] = 0;
  game.balloon = { stage: 1, levelUpSeq: 0, popSeq: 0, lastPopEvents: [], totalRateA: 0, totalRateB: 0, poppedCount: 0, current: createBalloonLayer(1), next: createBalloonLayer(2), modeA: createInitialBalloonAState() };
  game.lastPoLevels = {};
  game.isPerfectRound = false;
  game.bingoFreeCounts.clear(); game.balloonACards.clear();
  game.bingoCalledA = []; game.bingoCalledB = []; game.bingoQueueB = []; initBingoNextNums(true); game.bingoCards.clear();
  for (const c of wss.clients) if (c.playerId) { getOrCreateBingoCard(c.playerId); getOrCreateBalloonA(c.playerId); }
  console.log(`新ラウンド開始（サーバー共有実測PO=${(getServerActualPo() * 100).toFixed(1)}% / 個人・項目別独立抽選）`);
  game.shatter = createInitialShatterState();
  game.jpc = { active: false, stations: [], innerEntries: [], isLastBall: false, jpMult: 1, wcRound: 1, wcBurstTarget: WC_BURST_COUNT, wcLaunchedCount: 0, wcBurstTimer: 0, wcMultiActive: false, challengerNum: null, miniBets: new Map(), miniWinners: [], stationPayouts: {}, winnerStation: null, winnerName: "", winnerJpMult: 1 };
  game.history = []; game.bets.clear(); game.roundStepTrack.clear(); game.roundMiniTotalBets.clear(); game.roundJpcLogs = []; game.lastReturnMult = 0; game.lastResults = []; game.pendingHit = null; game.nextAction = null; ball.active = false; ball.lockedIndex = null; wcBalls = [];
  const onlineSet = getOnlinePlayerIdSet();
  for (const [stNo, pid] of Array.from(stationSeats.entries())) {
    if (!onlineSet.has(pid)) stationSeats.delete(stNo);
  }
  game.statusMessage = "ベット受付中（10 / 100 / 1000 加算式・最大1,000）"; scheduleSaveAll(); syncAllPlayers();
}
function lockBetsForRoundStart() {
  if (game.betsLocked) return; game.betsLocked = true; let totalIn = 0;
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet > 0) {
      totalIn += sum.totalBet;
      const pl = players.get(rec.id);
      if (pl) {
        pl.lastRoundBets = { balloon: rec.balloon ? { ...rec.balloon } : null, bingo: rec.bingo ? { ...rec.bingo } : null, tower: rec.tower ? { ...rec.tower } : null, baccarat: rec.baccarat ? { ...rec.baccarat } : null };
        const st = ensurePlayerStats(pl);
        st.roundsPlayed += 1; st.totalBet += sum.totalBet;
        for (const g of ["balloon", "bingo", "tower", "baccarat"]) if (rec[g]) st.gameBets[g] += rec[g].bet;
        st.lastActiveAt = Date.now();
      }
    }
  }
  if (totalIn > 0) { const sjpAdd = addSansanJpContribution(totalIn); recordPoStat(totalIn, sjpAdd); saveAllDataNow(); }
}
function onPocketLanded(isOuter, idx) {
  game.phase = "COLLECTING"; game.pendingHit = { isOuter, idx }; ball.lockAge = 0; sendSfx("pocket_lock");
  if (isOuter) { const key = getCurrentOuterPockets()[idx]; game.statusMessage = game.outerMode === "revival" ? (key === "rev_ok" ? "リバイバル【成功】ポケットに入賞！" : "リバイバル【失敗】ポケットに入賞！") : game.outerMode === "jpc" ? `WONDERFUL CHALLENGE【ST.${parseInt(key.replace("st_", ""), 10)}】に入賞！${game.jpc.isLastBall ? "（ラスト1球・3HIT扱い！）" : ""}` : game.outerMode === "sansan" ? (key === "special" ? "SANSAN TIME：スペシャル抽選ポケットに入賞！" : key === "out" ? "SANSAN TIME：OUTに入賞！通常ゲームへ戻ります！" : `SANSAN TIME：${(PAIR_BY_ID[key] && PAIR_BY_ID[key].label) || "2色スート"}に入賞！（OUTへ変化）`) : `第 ${game.ballCount} 球：${(SUIT_INFO[key] || SUIT_INFO.sun).name} に入賞！`; }
  else { const res = getCurrentInnerPockets()[idx]; const label = res && res.stationNum ? `ST.${res.stationNum}` : (res ? res.emoji : ""); game.statusMessage = `${game.innerMode === "jpc" ? "JACKPOT CHANCE" : game.innerMode === "sansan_continue" ? "SANSANスペシャル" : game.innerMode === "special" ? "スペシャル" : "リバイバル"}【${label}】に入賞！`; }
}

function onBallCollected() { ball.active = false; ball.lockedIndex = null; collectFlash = 0.35; sendSfx("collect"); const hit = game.pendingHit; game.pendingHit = null; if (!hit) return; if (hit.isOuter) resolveOuterHit(hit.idx); else resolveInnerHit(hit.idx); }
function launchOuterBall(mode = "normal") {
  if (mode === "normal") {
    if (!game.betsLocked) lockBetsForRoundStart();
    if (game.sansanActive) {
      game.outerMode = "sansan";
      game.innerMode = "sansan_continue";
      const outCnt = game.sansanOuterPockets.filter((k) => k === "out").length;
      game.statusMessage = `SANSAN TIME 抽選中！（残り2色枠 ${18 - outCnt}/18・BALL消費なし）`;
    } else {
      if (game.ballCount > 0 && game.ballCount % 10 === 0 && game.ballCount < MAX_BALLS) sendBanner(`${game.ballCount}ラウンド突破！`, "STAGE UP", "milestone", 3000);
      game.ballCount += 1; serverStats.ballsSinceLastJpc += 1;
      game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
      if (game.ballCount === 4) game.patternIndex = pickRandomPattern(game.patternIndex);
      game.statusMessage = `第 ${game.ballCount} 球：外周フィールド抽選中…`;
    }
    game.phase = "ROLLING_OUTER";
  } else if (mode === "revival") { game.outerMode = "revival"; game.phase = "ROLLING_REVIVAL_OUTER"; game.statusMessage = "リバイバル外周抽選！"; }
  else if (mode === "jpc") {
    game.outerMode = "jpc"; game.phase = "ROLLING_JPC_OUTER";
    const curFilled = (game.jpc.innerEntries || []).length;
    if (curFilled >= JPC_MAX_ENTRIES - 1) game.jpc.isLastBall = true;
    const wcRound = Number(game.jpc.wcRound) || 1;
    if (!game.jpc.isLastBall && (wcRound === 1 || wcRound === 2)) {
      let targetCount = WC_BURST_COUNT;
      if (wcRound === 2) {
        const needSlots = Math.max(1, (JPC_MAX_ENTRIES - 1) - curFilled);
        const stList = Array.isArray(game.jpc.stations) ? game.jpc.stations : [];
        const hasQualified = stList.some((s) => (Number(s.count) || 0) >= 3);
        if (hasQualified) {
          targetCount = needSlots;
        } else {
          const diffs = stList.map((s) => Math.max(1, 3 - (Number(s.count) || 0)));
          const minToQualify = diffs.length > 0 ? Math.min(...diffs) : 3;
          targetCount = Math.max(1, minToQualify + Math.max(0, needSlots - 1));
        }
      }
      ball.active = false; ball.lockedIndex = null;
      wcBalls = [];
      game.jpc.wcMultiActive = true;
      game.jpc.wcBurstTarget = targetCount;
      game.jpc.wcLaunchedCount = 0;
      game.jpc.wcBurstTimer = WC_BURST_INTERVAL_SEC;
      spawnWcBurstBall();
      return;
    }
    game.jpc.wcMultiActive = false;
    wcBalls = [];
    game.statusMessage = game.jpc.isLastBall
      ? "WONDERFUL CHALLENGE ラスト1球"
      : `WONDERFUL CHALLENGE 抽選中（進出枠 ${curFilled}/${JPC_MAX_ENTRIES}）`;
  }
  ball.active = true; ball.mode = "outer"; ball.age = 0; ball.lockedIndex = null; ball.stickScale = 1.0; ball.stickDuration = pickBallStickDuration();
  // ワンダフルチャレンジ（mode === "jpc"）中は常に同じ方向へ発射
  const a0 = Math.random() * Math.PI * 2, dir = mode === "jpc" ? -1 : (Math.random() < 0.7 ? -1 : 1), speed = 11.4 + Math.random() * 2.6;
  ball.x = CX + Math.cos(a0) * 211; ball.y = CY + Math.sin(a0) * 211;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.15 + Math.random() * 0.25); ball.vy = Math.cos(a0) * speed * dir - Math.sin(a0) * (0.15 + Math.random() * 0.25);
  sendSfx("launch");
}
function launchInnerBall(kind) {
  ball.active = true; ball.mode = "inner"; ball.age = 0; ball.lockedIndex = null;
  ball.stickScale = (kind === "special" || kind === "jpc") ? 2.0 : 1.0;
  ball.stickDuration = pickBallStickDuration() * ball.stickScale;
  const a0 = Math.random() * Math.PI * 2, dir = Math.random() < 0.7 ? 1 : -1, speed = 8.0 + Math.random() * 2.0;
  ball.x = CX + Math.cos(a0) * 91; ball.y = CY + Math.sin(a0) * 91;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.12 + Math.random() * 0.2); ball.vy = Math.cos(a0) * speed * dir - Math.sin(a0) * (0.12 + Math.random() * 0.2);
  if (kind === "special") { game.spRevealed = true; game.spTeasing = false; game.phase = "ROLLING_SPECIAL"; }
  else if (kind === "sansan_inner") { game.innerMode = "sansan_continue"; game.phase = "ROLLING_SANSAN_INNER"; }
  else if (kind === "revival") game.phase = "ROLLING_REVIVAL_INNER";
  else if (kind === "jpc") {
    game.innerMode = "jpc"; game.phase = "ROLLING_JPC_INNER";
    game.statusMessage = `JACKPOT CHANCE 1球勝負！（当選時JP配当 ×${game.jpc.jpMult || 1}）`;
  }
  sendSfx("launch");
}
function startJpcPrep() {
  ["jpc_start", "jpc_outer", "jpc_inner", "jpc_win"].forEach((s) => sceneStartedAtMap.delete(s));
  game.jpc.active = true;
  game.jpc.innerEntries = [];
  game.jpc.isLastBall = false;
  game.jpc.jpMult = 1;
  game.jpc.wcRound = 1;
  game.jpc.wcBurstTarget = WC_BURST_COUNT;
  game.jpc.wcLaunchedCount = 0;
  game.jpc.wcBurstTimer = 0;
  game.jpc.wcMultiActive = false;
  wcBalls = [];
  game.jpc.stationPayouts = {};
  game.jpc.challengerNum = null; game.jpc.winnerStation = null; game.jpc.winnerName = ""; game.jpc.winnerJpMult = 1; game.jpc.miniBets.clear(); game.jpc.miniWinners = [];
  const seatedMap = new Map();
  for (const c of wss.clients) { if (c.readyState !== 1 || !c.playerId) continue; const p = players.get(c.playerId); if (p && p.stationNo && !seatedMap.has(p.stationNo)) { seatedMap.set(p.stationNo, p); if (p.jpSteps >= JPC_ENTRY_STEPS) { p.jpcEnteredThisRound = true; ensurePlayerStats(p).jpcEntries += 1; } } }
  const stations = []; for (let i = 1; i <= 10; i++) { const p = seatedMap.get(i) || null, eligible = Boolean(p && p.jpSteps >= JPC_ENTRY_STEPS); stations.push({ num: i, ownerId: eligible ? p.id : null, ownerName: p ? p.name : "未着席", seated: Boolean(p), eligible, count: 0 }); }
  game.jpc.stations = stations; game.outerMode = "jpc"; game.innerMode = "jpc"; game.phase = "JPC_PREP"; game.countdown = JPC_PREP_SEC; game.statusMessage = "WONDERFUL CHALLENGE 開幕！3HITでJACKPOT CHANCE進出！"; syncAllPlayers();
}
function resumeMainRoundAfterJpc() {
  game.jpc.active = false; game.jpc.wcMultiActive = false; wcBalls = [];
  if (game.sansanActive) { game.outerMode = "sansan"; game.innerMode = "sansan_continue"; } else { game.outerMode = "normal"; game.innerMode = "special"; }
  game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
  if (game.ballCount >= MAX_BALLS) { game.isPerfectRound = true; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); sendSfx("special"); }
  else { game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; }
  syncAllPlayers();
}

function applySuitHits(suits, pairId = null, outerSingleSuit = null) {
  const logs = []; for (const s of suits) game.suitHits[s] += 1;
  if (outerSingleSuit) for (const s of SUITS) game.suitCombos[s] = (s === outerSingleSuit) ? (game.suitCombos[s] || 0) + 1 : 0; else game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  if (pairId) game.pairHits[pairId] = (game.pairHits[pairId] || 0) + 1;
  const triggered = []; for (const s of SUITS) { if (suits.includes(s)) { game.towerSuitStreaks[s] = (game.towerSuitStreaks[s] || 0) + 1; if (game.towerSuitStreaks[s] >= 3) triggered.push(s); } else game.towerSuitStreaks[s] = 0; }
  if (triggered.length > 0) {
    let totalAdd = 0;
    for (let i = 0; i < triggered.length; i++) totalAdd = round2(totalAdd + rollTowerOddsUp(rollPoLevelFor("tower")));
    game.towerOddsMult = round2(game.towerOddsMult + totalAdd);
    game.towerOddsUpSeq += 1;
    const addPct = Math.round(totalAdd * 100), maxStreak = Math.max(...triggered.map((s) => game.towerSuitStreaks[s]));
    const ev = { seq: game.towerOddsUpSeq, suits: triggered, addPct, totalBonusPct: Math.round((game.towerOddsMult - 1.0) * 100), newMult: game.towerOddsMult, maxStreak };
    game.lastTowerOddsUp = ev; broadcast({ type: "towerOddsUp", ...ev }); sendSfx("special"); logs.push(`TOWER ODDSUP(+${addPct}%)`);
  }
  for (const rec of game.bets.values()) { if (!rec.tower) continue; const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch); if (!isPair) { if ((game.suitHits[ch] || 0) >= STEP_TARGETS.towerSingleStock) grantGameJpStep(rec.id, "tower", "method1", rec.tower.bet, 1.0, "タワー8段到達"); if (outerSingleSuit === ch && (game.suitCombos[ch] || 0) >= STEP_TARGETS.towerSingleLuckCombo) grantGameJpStep(rec.id, "tower", "method2", rec.tower.bet, 1.0, "タワー3連続HIT"); } else if (PAIR_BY_ID[ch]) { const p = PAIR_BY_ID[ch].suits; if ((game.suitHits[p[0]] || 0) + (game.suitHits[p[1]] || 0) >= STEP_TARGETS.towerPairStockSum) grantGameJpStep(rec.id, "tower", "method1", rec.tower.bet, 1.0, "タワー合算13段"); if (pairId === ch) grantGameJpStep(rec.id, "tower", "method2", rec.tower.bet, 1.0, "タワー2色直撃"); } }

  const popEvents = [];
  if (pairId && game.balloon.current) for (const sl of game.balloon.current.slots) if (sl.role === "pair" && !sl.popped && sl.pairId === pairId) { sl.hp -= 1; if (sl.hp <= 0) { sl.popped = true; game.balloon.totalRateB = round2(game.balloon.totalRateB + sl.rateB); game.balloon.poppedCount += 1; } popEvents.push({ col: sl.col, role: sl.role, suit: sl.suit, pairId: sl.pairId, poppedAll: sl.popped, remainHp: sl.hp }); }
  for (const s of suits) {
    const cur = game.balloon.current; if (!cur) continue; const matching = cur.slots.filter((sl) => !sl.popped && sl.hp > 0 && sl.suit === s);
    if (matching.length === 0) { upgradeBalloonNextLayer(game.balloon.next); game.balloon.levelUpSeq += 1; continue; }
    let nextPopped = false;
    for (const sl of matching) { sl.hp -= 1; if (sl.hp <= 0) { sl.popped = true; game.balloon.poppedCount += 1; if (sl.role === "next") nextPopped = true; else if (sl.role === "prize") { game.balloon.totalRateB = round2(game.balloon.totalRateB + sl.rateB); } else if (sl.role === "jp") for (const rec of game.bets.values()) if (rec.balloon && rec.balloon.type === "B") grantGameJpStep(rec.id, "balloon", "method2", rec.balloon.bet, sl.jpMult, "JPバルーン"); } popEvents.push({ col: sl.col, role: sl.role, suit: sl.suit, pairId: sl.pairId, poppedAll: sl.popped, remainHp: sl.hp }); }
    if (nextPopped) { game.balloon.current = game.balloon.next; game.balloon.stage = game.balloon.current.stage; game.balloon.next = createBalloonLayer(game.balloon.stage + 1); if (game.balloon.stage >= STEP_TARGETS.balloonStockStage) for (const rec of game.bets.values()) if (rec.balloon && rec.balloon.type === "B") grantGameJpStep(rec.id, "balloon", "method1", rec.balloon.bet, 1.0, "バルーンSt.7到達"); }
  }
  if (popEvents.length > 0) { game.balloon.popSeq += 1; game.balloon.lastPopEvents = popEvents; broadcast({ type: "balloonPop", popSeq: game.balloon.popSeq, events: popEvents, stage: game.balloon.stage }); }

  const balloonAPids = new Set([...game.balloonACards.keys(), ...game.bets.keys()]);
  for (const c of wss.clients) if (c.readyState === 1 && c.playerId) balloonAPids.add(c.playerId);

  const sendToPlayer = (targetPid, payload) => {
    const str = JSON.stringify(payload);
    for (const c of wss.clients) if (c.readyState === 1 && c.playerId === targetPid) c.send(str);
  };
  const slotNowMs = Date.now();

  for (const pid of balloonAPids) {
    const modeA = getOrCreateBalloonA(pid);
    modeA.slotTimeline = [];
    modeA.slotPhase = "idle";
    const rec = game.bets.get(pid);
    const myBalloonABet = (rec && rec.balloon && (rec.balloon.type || "A") === "A") ? Math.max(0, Math.floor(Number(rec.balloon.bet) || 0)) : 0;
    const wasChanceA = (modeA.chanceTimeLeft || 0) > 0;
    const hitRepeatA = wasChanceA ? 2 : 1;
    if (wasChanceA) modeA.chanceTimeLeft = Math.max(0, modeA.chanceTimeLeft - 1);

    const directPopColsA = [], directClearEventsA = [], queuedSlots = [];
    for (const s of suits) {
      for (let rep = 0; rep < hitRepeatA; rep++) {
        const slA = modeA.slots.find((sl) => sl.suit === s);
        if (slA && !slA.popped && slA.hp > 0) {
          applyBalloonAHitSlot(modeA, slA, directPopColsA, directClearEventsA);
        } else {
          const preSnapshot = captureBalloonASnapshot(modeA);
          const slotPopCols = [], slotClearEvents = [];
          const slotRes = spinBalloonASansanSlot(modeA, slotPopCols, slotClearEvents, rollPoLevelFor("balloon_a", pid));
          let chanceAdded = 0;
          if (slotRes.kind === "chance_time") {
            chanceAdded = BALLOON_A_CHANCE_ADD;
            modeA.chanceTimeLeft = (modeA.chanceTimeLeft || 0) + BALLOON_A_CHANCE_ADD;
            modeA.chanceTimeSeq = (modeA.chanceTimeSeq || 0) + 1;
            modeA.lastChanceAdd = BALLOON_A_CHANCE_ADD;
            modeA.lastChanceSource = "slot";
          } else if (slotRes.kind === "jp_step" && myBalloonABet > 0) {
            grantGameJpStep(pid, "balloon", "method2", myBalloonABet, 1.0, "SANSAN SLOT");
          }
          if (slotPopCols.length > 0) {
            modeA.popSeq += 1;
            modeA.lastPopCols = slotPopCols;
          }
          const postSnapshot = captureBalloonASnapshot(modeA);
          queuedSlots.push({ slotRes, preSnapshot, postSnapshot, popCols: slotPopCols, chanceAdded });
        }
      }
    }
    if (pairId && pairId === modeA.spPairId) {
      modeA.chanceTimeLeft = (modeA.chanceTimeLeft || 0) + BALLOON_A_CHANCE_ADD;
      modeA.chanceTimeSeq = (modeA.chanceTimeSeq || 0) + 1;
      modeA.lastChanceAdd = BALLOON_A_CHANCE_ADD;
      modeA.lastChanceSource = "sp_pair";
      if (queuedSlots.length > 0) queuedSlots[queuedSlots.length - 1].postSnapshot.chanceTimeLeft = modeA.chanceTimeLeft;
      sendToPlayer(pid, { type: "balloonAChance", seq: modeA.chanceTimeSeq, add: BALLOON_A_CHANCE_ADD, totalLeft: modeA.chanceTimeLeft, source: "sp_pair", pairId });
    }
    if (modeA.stage >= STEP_TARGETS.balloonStockStage && myBalloonABet > 0) {
      grantGameJpStep(pid, "balloon", "method1", myBalloonABet, 1.0, "バルーンSt.7到達");
    }
    if (directPopColsA.length > 0) {
      modeA.popSeq += 1;
      modeA.lastPopCols = directPopColsA;
      sendToPlayer(pid, { type: "balloonAPop", popSeq: modeA.popSeq, cols: directPopColsA, stage: modeA.stage });
    }
    if (queuedSlots.length > 0) {
      let cursor = slotNowMs;
      modeA.slotTimeline = queuedSlots.map((item, idx) => {
        const spinStartAt = cursor;
        const revealAt = spinStartAt + 1000;
        const holdUntil = revealAt + (idx < queuedSlots.length - 1 ? 1200 : 2500);
        cursor = holdUntil;
        return { ...item, spinStartAt, revealAt, holdUntil, revealed: false };
      });
      modeA.slotPhase = "spinning";
      modeA.lastSlotEvents = queuedSlots.map((q) => q.slotRes);
      sendToPlayer(pid, { type: "sfx", name: "rim" });
    }
  }

  const drawnNumsA = [], drawnNumsB = [];
  for (const s of suits) {
    const nA = consumeBingoNumberForSuit(s, "A"); if (nA !== null) drawnNumsA.push(nA);
    const nB = consumeBingoNumberForSuit(s, "B"); if (nB !== null) drawnNumsB.push(nB);
  }
  if (!pairId && suits.length === 1 && BINGO_DOUBLE_OPEN_RATE > 0 && Math.random() < BINGO_DOUBLE_OPEN_RATE) {
    const nA2 = consumeBingoNumberForSuit(suits[0], "A"); if (nA2 !== null) drawnNumsA.push(nA2);
    const nB2 = consumeBingoNumberForSuit(suits[0], "B"); if (nB2 !== null) drawnNumsB.push(nB2);
  }
  if (drawnNumsA.length > 0 || drawnNumsB.length > 0) {
    for (const [pid, card] of game.bingoCards.entries()) {
      const drawnNums = card.type === "B" ? drawnNumsB : drawnNumsA;
      if (drawnNums.length === 0) continue;
      const rec = game.bets.get(pid), bingoBet = rec && rec.bingo ? rec.bingo.bet : 0;
      for (const cell of card.cells) if (cell.num > 0 && drawnNums.includes(cell.num)) cell.opened = true;
      const prevLines = card.lines, winLines = getWinningBingoLines(card.cells), nl = winLines.length; card.lines = nl; card.winningLines = winLines;
      if (bingoBet > 0) { const openedCount = card.cells.filter((c) => c.opened).length; if (openedCount >= (card.type === "B" ? STEP_TARGETS.bingoStockCellsB : STEP_TARGETS.bingoStockCellsA)) grantGameJpStep(pid, "bingo", "method1", bingoBet, 1.0, `ビンゴ${openedCount}マス開放`); const starCells = card.cells.filter((c) => c.star); if (starCells.length > 0 && starCells.every((c) => c.opened) && nl >= (card.type === "B" ? STEP_TARGETS.bingoLuckLinesB : STEP_TARGETS.bingoLuckLinesA)) grantGameJpStep(pid, "bingo", "method2", bingoBet, 1.0, `STAR達成＆${nl}LINE`); }
      if (nl > prevLines) for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) c.send(JSON.stringify({ type: "bingoEvent", lines: nl, winningLines: winLines }));
    }
  }

  applyShatterHits(suits);
  syncAllPlayers(); scheduleSaveAll(); return logs.join(" / ");
}

function resolveOuterHit(idx) {
  const key = getCurrentOuterPockets()[idx];
  if (game.outerMode === "sansan") {
    if (key === "special") {
      game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
      game.history.push("SP");
      game.innerMode = "sansan_continue";
      sendSfx("special");
      game.nextAction = "sansan_inner";
      game.phase = "INNER_DELAY";
      game.countdown = INNER_DELAY_SEC;
      return;
    }
    if (key === "out") {
      if (devOutDisabled) {
        game.history.push("GUARD");
        sendSfx("guard");
        game.statusMessage = "OUT無効中（SANSAN TIME継続）";
        game.nextAction = "outer";
        game.phase = "LAUNCH_PAUSE";
        game.countdown = LAUNCH_PAUSE_SEC;
        scheduleSaveAll();
        return;
      }
      game.sansanActive = false;
      game.sansanOuterPockets = [];
      game.sansanInnerSlots = [];
      game.outerMode = "normal";
      game.innerMode = "special";
      game.spVariant = "hidden";
      game.spRevealed = false;
      game.spTeasing = false;
      game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
      game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
      game.history.push("END_SS");
      sendSfx("out");
      sendBanner("SANSAN TIME END", "通常ゲームを再開します！", "gold", 2800);
      game.statusMessage = "SANSAN TIME 終了！通常ゲームを再開します…";
      if (game.ballCount >= MAX_BALLS) {
        game.pendingEndText = "50球完全制覇！PERFECT GAME！！";
        game.isPerfectRound = true;
        game.phase = "PERFECT_HOLD";
        game.countdown = PERFECT_HOLD_SEC;
        sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200);
        sendSfx("special");
      } else {
        game.nextAction = "outer";
        game.phase = "OUTER_DELAY";
        game.countdown = 3.2;
      }
      syncAllPlayers();
      scheduleSaveAll();
      return;
    }
    const pair = PAIR_BY_ID[key];
    if (pair) {
      game.sansanOuterPockets[idx] = "out";
      game.history.push(pair.emoji);
      sendSfx("hit");
      applySuitHits(pair.suits, pair.id, null);
      game.nextAction = "outer";
      game.phase = "LAUNCH_PAUSE";
      game.countdown = LAUNCH_PAUSE_SEC;
    }
    return;
  }
  if (game.outerMode === "revival") {
    game.innerMode = key === "rev_ok" ? "revival_continue" : "revival_return";
    if (key === "rev_ok") game.revivalContPatternIdx = pickRevivalPatternIdx(rollPoLevelFor("revival_continue"));
    else game.revivalRetPatternIdx = pickRevivalPatternIdx(rollPoLevelFor("revival_return"));
    sendSfx(key === "rev_ok" ? "special" : "out");
    game.nextAction = "revival_inner";
    game.phase = "INNER_DELAY";
    game.countdown = INNER_DELAY_SEC;
    return;
  }
  if (game.outerMode === "jpc") {
    const stNum = parseInt(key.replace("st_", ""), 10);
    const stObj = game.jpc.stations.find((s) => s.num === stNum);
    if (!Array.isArray(game.jpc.innerEntries)) game.jpc.innerEntries = [];
    if (stObj) {
      if (game.jpc.isLastBall) {
        stObj.count += 3;
        game.jpc.innerEntries.push(stNum);
        game.jpc.isLastBall = false;
        game.jpc.challengerNum = stNum;
        sendSfx("special");
        sendBanner("JACKPOT CHANCE!!", `ラスト球 ST.${stNum} 進出確定！6枠揃い1球勝負へ！`, "jpc", 3400);
        game.statusMessage = `ラスト球 ST.${stNum} が3HIT扱いで進出！全6枠確定、JACKPOT CHANCEへ！`;
        game.nextAction = "jpc_inner";
        game.phase = "INNER_DELAY";
        game.countdown = INNER_DELAY_SEC;
        scheduleSaveAll();
        return;
      }

      stObj.count += 1;
      if (stObj.count >= 3) {
        game.jpc.innerEntries.push(stNum);
        game.jpc.challengerNum = stNum;
        const stSlots = game.jpc.innerEntries.filter((n) => Number(n) === stNum).length;
        sendSfx("special");
        game.statusMessage = stObj.count === 3
          ? `ST.${stNum} ${stObj.ownerName} が JACKPOT CHANCE 進出！（枠 ${game.jpc.innerEntries.length}/${JPC_MAX_ENTRIES}）`
          : `ST.${stNum} ${stObj.ownerName} が進出枠追加！（計${stSlots}枠 / 全体 ${game.jpc.innerEntries.length}/${JPC_MAX_ENTRIES}）`;
      } else {
        sendSfx("hit");
        game.statusMessage = `WONDERFUL CHALLENGE：ST.${stNum} ${stObj.count}HIT！（JP ${Math.round(calcWonderfulChallengeRate(stObj.count) * 100)}%確定）`;
      }

      if (game.jpc.innerEntries.length >= JPC_MAX_ENTRIES - 1) {
        game.jpc.isLastBall = true;
        sendBanner("LAST BALL!!", "最後の1球は3HIT扱い！どのSTでも進出確定！", "jpc", 3200);
        game.nextAction = "jpc_outer";
        game.phase = "OUTER_DELAY";
        game.countdown = 3.5;
      } else {
        game.nextAction = "jpc_outer";
        game.phase = "LAUNCH_PAUSE";
        game.countdown = LAUNCH_PAUSE_SEC;
      }
      scheduleSaveAll();
    }
    return;
  }
  const info = SUIT_INFO[key];
  if (key === "out") {
    game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
    game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
    if (game.ballCount <= 3) {
      game.firstThreeOuts += 1;
      game.history.push("GUARD");
      if (game.firstThreeOuts === 3) { enterSansanTime("3球連続OUT達成！さんさんタイム突入！"); game.nextAction = "outer"; game.phase = "OUTER_DELAY"; game.countdown = 3.2; }
      else { sendSfx("guard"); game.nextAction = "outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; }
      return;
    }
    if (devOutDisabled) {
      game.history.push("GUARD");
      sendSfx("guard");
      game.statusMessage = "OUT無効中（ガード）";
      if (game.ballCount >= MAX_BALLS) {
        game.pendingEndText = "50球完全制覇！PERFECT GAME！！";
        game.isPerfectRound = true;
        game.phase = "PERFECT_HOLD";
        game.countdown = PERFECT_HOLD_SEC;
        sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200);
        sendSfx("special");
      } else {
        game.nextAction = "outer";
        game.phase = "LAUNCH_PAUSE";
        game.countdown = LAUNCH_PAUSE_SEC;
      }
      scheduleSaveAll();
      return;
    }
    if (game.ballCount <= 10 && !game.revivalUsed) {
      game.history.push("OUT");
      game.pendingEndText = `第 ${game.ballCount} 球：枯れ葉OUTで終了`;
      game.pendingReturnMult = 0;
      sendSfx("out");
      game.phase = "REVIVAL_SILENCE";
      game.countdown = REVIVAL_SILENCE_SEC;
      return;
    }
    game.history.push("OUT");
    sendSfx("out");
    finishRound(`第 ${game.ballCount} 球：枯れ葉OUTで終了`, 0);
    return;
  }
  if (key === "special") {
    game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
    game.history.push("SP");
    game.innerMode = "special";
    game.spVariant = rollDynamicSpVariant(rollPoLevelFor("special"));
    game.spRevealed = false;
    game.spTeasing = false;
    sendSfx("special");
    game.nextAction = "special";
    game.phase = "INNER_DELAY";
    game.countdown = INNER_DELAY_SEC;
    return;
  }
  game.history.push(info.emoji); sendSfx("hit"); applySuitHits([key], null, key);
  if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "50球完全制覇！PERFECT GAME！！"; game.isPerfectRound = true; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); sendSfx("special"); }
  else { game.nextAction = "outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; }
}

function resolveInnerHit(idx) {
  const res = getCurrentInnerPockets()[idx];
  if (game.innerMode === "sansan_continue") {
    if (res && res.kind === "reset") {
      const restored = resetSansanOutPockets();
      game.history.push("復活");
      sendSfx("special");
      sendBanner("2色スート復活！", restored > 0 ? `OUT ${restored}枠が2色スートにリセット！` : "全18枠2色スートで継続！", "sansan", 2800);
      game.statusMessage = restored > 0 ? `2色スート復活！OUT ${restored}枠をリセットして継続！` : "2色スート復活！（全18枠2色スートのまま継続！）";
    } else if (res && res.kind === "mult") {
      game.bonusMult = round2(game.bonusMult + (res.multAdd || 0));
      game.history.push(res.emoji);
      sendSfx("special");
      game.statusMessage = `SANSAN内周：${res.label}（OUTはそのまま継続！）`;
      syncAllPlayers();
    }
    game.outerMode = "sansan";
    game.nextAction = "outer";
    game.phase = "ZOOM_OUT_DELAY";
    game.countdown = ZOOM_OUT_SEC;
    scheduleSaveAll();
    return;
  }
  if (game.innerMode === "jpc") {
    if (res && res.isJpUp) {
      game.jpc.jpMult = Math.max(1, Math.floor(Number(game.jpc.jpMult) || 1)) + 1;
      const bonusPct = (game.jpc.jpMult - 1) * 100;
      sendSfx("special");
      sendBanner("JACKPOT UP!!", `JP配当 +100%（現在 ×${game.jpc.jpMult} / +${bonusPct}%）再抽選！`, "jpc", 3200);
      game.statusMessage = `JACKPOT UP！！当選時JP配当 ×${game.jpc.jpMult}（+${bonusPct}%）で再抽選！`;
      game.nextAction = "jpc_inner";
      game.phase = "INNER_DELAY";
      game.countdown = 3.6;
      scheduleSaveAll();
      return;
    }

    const winStation = Number((res && res.stationNum) || (game.jpc.innerEntries && game.jpc.innerEntries[0]) || 1);
    const stObj = game.jpc.stations.find((s) => s.num === winStation);
    const jpMult = Math.max(1, Math.floor(Number(game.jpc.jpMult) || 1));
    const stationPayouts = {};
    let winnerPrize = 0;

    for (const stItem of game.jpc.stations) {
      if (!stItem.eligible || !stItem.ownerId) continue;
      const pl = players.get(stItem.ownerId);
      if (!pl) continue;
      const baseJp = Math.max(0, Math.floor(Number(pl.jpValue) || 0));
      const isWinner = stItem.num === winStation;
      const wcRate = calcWonderfulChallengeRate(stItem.count);
      const prize = isWinner ? Math.floor(baseJp * jpMult) : Math.floor(baseJp * wcRate);
      if (isWinner) winnerPrize = prize;
      stationPayouts[pl.id] = {
        station: stItem.num,
        count: stItem.count,
        wcRate,
        jpMult: isWinner ? jpMult : 0,
        prize,
        isWinner,
      };
      if (prize > 0) {
        pl.medals += prize;
        recordPoStat(0, prize);
        addMissionProgress(pl, "payout", prize);
        const pst = ensurePlayerStats(pl);
        pst.jpcTotalWin += prize;
        pst.totalWin += prize;
        if (isWinner) pst.jpcWins += 1;
        pst.lastActiveAt = Date.now();
      } else if (isWinner) {
        const pst = ensurePlayerStats(pl);
        pst.jpcWins += 1;
        pst.lastActiveAt = Date.now();
      }
      for (const c of wss.clients) {
        if (c.readyState !== 1 || c.playerId !== pl.id) continue;
        if (isWinner) {
          c.send(JSON.stringify({ type: "myJpWin", station: winStation, prize, jpMult }));
        } else if (prize > 0) {
          c.send(JSON.stringify({ type: "myWcPayout", station: stItem.num, hits: stItem.count, wcRate, prize }));
        }
      }
    }

    const miniWins = {}, miniWinners = [];
    for (const [pid, mb] of game.jpc.miniBets.entries()) {
      const pl = players.get(pid);
      if (!pl) continue;
      const won = Number(mb.station) === winStation;
      const win = won ? mb.bet * 10 : 0;
      if (won) {
        pl.medals += win;
        if (win > 0) addMissionProgress(pl, "payout", win);
        recordPoStat(0, win);
        miniWins[pid] = win;
        miniWinners.push({ id: pid, name: pl.name, station: mb.station, bet: mb.bet, win });
        const mst = ensurePlayerStats(pl);
        mst.totalWin += win;
        mst.lastActiveAt = Date.now();
      }
      for (const c of wss.clients) {
        if (c.readyState === 1 && c.playerId === pid) {
          c.send(JSON.stringify({ type: "miniJpResult", won, station: mb.station, winStation, bet: mb.bet, win }));
        }
      }
    }

    game.jpc.winnerStation = winStation;
    game.jpc.winnerName = stObj ? stObj.ownerName : `ST.${winStation}`;
    game.jpc.winnerJpMult = jpMult;
    game.jpc.miniWinners = miniWinners;
    game.jpc.stationPayouts = stationPayouts;
    game.roundJpcLogs.push({
      ballCount: game.ballCount,
      jpMult,
      winnerStation: winStation,
      winnerName: game.jpc.winnerName,
      winnerId: stObj ? stObj.ownerId : null,
      jpPrize: winnerPrize,
      stationPayouts,
      miniWins,
    });

    sendSfx("special");
    sendBanner(
      jpMult > 1 ? `JACKPOT ×${jpMult}!!` : "JACKPOT!!",
      `ST.${winStation} ${game.jpc.winnerName} 当選！`,
      "jpc",
      4500
    );
    game.statusMessage = `JACKPOT CHANCE 決着！ST.${winStation} ${game.jpc.winnerName} が当選（×${jpMult}）！`;
    syncAllPlayers();
    scheduleSaveAll();
    game.phase = "JPC_RESULT";
    game.countdown = JPC_RESULT_SEC;
    return;
  }
  if (game.innerMode === "special") { sendSfx("special"); if (res.suits) { applySuitHits(res.suits, res.id, null); game.history.push(res.emoji); game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; } else if (res.multAdd) { game.bonusMult = round2(game.bonusMult + res.multAdd); game.history.push(res.emoji); syncAllPlayers(); game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; } else if (res.isJpc) { serverStats.ballsSinceLastJpc = 0; game.history.push("JPC"); sendBanner("WONDERFUL CHALLENGE", "即割り込み開催！", "jpc", 3500); scheduleSaveAll(); startJpcPrep(); } else if (res.isSansan) { enterSansanTime("18枠2色スート＆BALL消費なし！"); game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; } return; }
  if (game.innerMode === "revival_continue") { sendSfx("special"); if (res.multAdd > 0) game.bonusMult = round2(game.bonusMult + res.multAdd); game.patternIndex = pickRandomPattern(game.patternIndex); game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; syncAllPlayers(); game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; return; }
  if (game.innerMode === "revival_return") { sendSfx(res.retMult > 0 ? "special" : "out"); finishRound(`リターン抽選結果：${res.label}`, res.retMult || 0); }
}

function finishRound(reasonText, returnMult = 0) {
  flushAllBalloonASlotTimelines();
  game.lastReturnMult = returnMult; game.sansanActive = false; game.sansanOuterPockets = []; game.sansanInnerSlots = []; game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
  for (const p of players.values()) if (p.jpcEnteredThisRound) { p.jpSteps = 0; p.jpValue = 0; p.jpcEnteredThisRound = false; }
  const participantIds = new Set([...game.bets.keys(), ...game.roundMiniTotalBets.keys()]);
  for (const l of game.roundJpcLogs) { if (l.winnerId) participantIds.add(l.winnerId); if (l.stationPayouts) for (const pid of Object.keys(l.stationPayouts)) participantIds.add(pid); if (l.miniWins) for (const pid of Object.keys(l.miniWins)) participantIds.add(pid); }
  const results = []; let roundOut = 0;
  for (const pid of participantIds) {
    const rec = game.bets.get(pid), sum = calcPlayerBetsSummary(pid), grandBet = sum.totalBet + sum.miniJpTotalBet, jpcAndMiniWin = sum.jpcPayout + sum.miniJpPayout;
    if (grandBet <= 0 && jpcAndMiniWin <= 0) continue;
    const pl = players.get(pid);
    let cloverBonus = 0;
    if (pl && pl.activeCloverBuff && sum.totalBet > 0) {
      cloverBonus = Math.min(200, Math.max(0, sum.totalPayout));
      pl.activeCloverBuff = false;
    }
    const evBonus = (pl && liveOps) ? liveOps.getActiveEventBonusForPlayer(pl, "wonderful_garden") : { payoutBonusPct: 0 };
    const eventPayoutBonus = (evBonus.payoutBonusPct > 0 && sum.totalPayout > 0)
      ? Math.floor(sum.totalPayout * (evBonus.payoutBonusPct / 100))
      : 0;
    const pay = sum.totalPayout + sum.returnBonus + cloverBonus + eventPayoutBonus;
    if (pl) {
      if (pay > 0) {
        pl.medals += pay;
        addMissionProgress(pl, "payout", pay);
      }
      if (sum.totalBet > 0) {
        addMissionProgress(pl, "bet", sum.totalBet);
        addMissionProgress(pl, "rounds", 1);
      }
      if (sum.bingo && sum.bingo.bet > 0 && sum.bingo.lines > 0) addMissionProgress(pl, "bingo_lines", sum.bingo.lines);
      if (sum.baccarat && sum.baccarat.bet > 0 && sum.baccarat.broken > 0) addMissionProgress(pl, "shatter_broken", sum.baccarat.broken);
      if (liveOps) {
        liveOps.recordRankingProgress(pl, {
          totalBet: grandBet,
          totalWin: pay + jpcAndMiniWin,
          roundWin: pay + jpcAndMiniWin,
          roundsPlayed: sum.totalBet > 0 ? 1 : 0,
          jpcTotalWin: jpcAndMiniWin,
        });
      }
      if (cloverBonus > 0) {
        for (const c of wss.clients) {
          if (c.readyState === 1 && c.playerId === pid) {
            c.send(JSON.stringify({ type: "notice", text: `幸せのクローバー発動！配当ボーナス +${cloverBonus.toLocaleString()}枚` }));
          }
        }
      }
      const st = ensurePlayerStats(pl);
      st.totalWin += pay;
      st.maxRoundWin = Math.max(st.maxRoundWin, pay + jpcAndMiniWin);
      if (sum.balloon.bet > 0) { const bStage = sum.balloon.type === "B" ? (game.balloon.stage || 1) : (getOrCreateBalloonA(pid).stage || 1); st.gameWins.balloon += sum.balloon.payout; st.maxBalloonStage = Math.max(st.maxBalloonStage, bStage); }
      if (sum.bingo.bet > 0) { st.gameWins.bingo += sum.bingo.payout; st.maxBingoLines = Math.max(st.maxBingoLines, sum.bingo.lines || 0); }
      if (sum.tower.bet > 0) { st.gameWins.tower += sum.tower.payout; st.maxTowerSteps = Math.max(st.maxTowerSteps, sum.tower.steps || 0); }
      if (sum.baccarat.bet > 0) st.gameWins.baccarat += sum.baccarat.payout;
      if (game.ballCount >= MAX_BALLS && sum.totalBet > 0) st.perfectGames += 1;
      st.lastActiveAt = Date.now();
    }
    roundOut += pay;
    results.push({ id: pid, name: (pl && pl.name) || (rec && rec.name) || "プレイヤー", totalBet: grandBet, payout: pay + jpcAndMiniWin, returnBonus: sum.returnBonus, jpcPayout: jpcAndMiniWin });
  }
  recordPoStat(0, roundOut); results.sort((a, b) => b.payout - a.payout); game.lastResults = results; game.phase = "RESULT"; game.countdown = RESULT_SEC; game.statusMessage = reasonText; sendSfx("finish"); syncAllPlayers(); saveAllDataNow();
}

function spawnWcBurstBall() {
  // ワンダフルチャレンジ中は常に同じ方向（dir = -1）で発射
  const a0 = Math.random() * Math.PI * 2, dir = -1, speed = 11.4 + Math.random() * 2.6;
  const nb = {
    id: ++wcBallSeq, active: true, mode: "outer",
    x: CX + Math.cos(a0) * 211, y: CY + Math.sin(a0) * 211,
    vx: -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.15 + Math.random() * 0.25),
    vy: Math.cos(a0) * speed * dir - Math.sin(a0) * (0.15 + Math.random() * 0.25),
    age: 0, stickDuration: pickBallStickDuration(), stickScale: 1.0,
    lockedIndex: null, lockAge: 0, lastRimSound: 0,
  };
  wcBalls.push(nb);
  game.jpc.wcLaunchedCount = (game.jpc.wcLaunchedCount || 0) + 1;
  game.jpc.wcBurstTimer = WC_BURST_INTERVAL_SEC;
  game.statusMessage = "WONDERFUL CHALLENGE 連続発射中";
  sendSfx("launch");
  scheduleSaveAll();
}

function resolveWcBurstHit(idx) {
  const key = getCurrentOuterPockets()[idx];
  const stNum = parseInt(String(key || "").replace("st_", ""), 10);
  const stObj = game.jpc.stations.find((s) => s.num === stNum);
  if (!Array.isArray(game.jpc.innerEntries)) game.jpc.innerEntries = [];
  if (!stObj) return;
  stObj.count += 1;
  if (stObj.count >= 3 && game.jpc.innerEntries.length < JPC_MAX_ENTRIES - 1) {
    game.jpc.innerEntries.push(stNum);
    game.jpc.challengerNum = stNum;
    const stSlots = game.jpc.innerEntries.filter((n) => Number(n) === stNum).length;
    sendSfx("special");
    game.statusMessage = stObj.count === 3
      ? `ST.${stNum} ${stObj.ownerName} が JACKPOT CHANCE 進出！（枠 ${game.jpc.innerEntries.length}/${JPC_MAX_ENTRIES}）`
      : `ST.${stNum} ${stObj.ownerName} が進出枠追加！（計${stSlots}枠 / 全体 ${game.jpc.innerEntries.length}/${JPC_MAX_ENTRIES}）`;
  } else {
    sendSfx("hit");
    game.statusMessage = `WONDERFUL CHALLENGE：ST.${stNum} ${stObj.count}HIT！（JP ${Math.round(calcWonderfulChallengeRate(stObj.count) * 100)}%確定）`;
  }
  syncAllPlayers();
  scheduleSaveAll();
}

function stepWcBurstBalls(dt) {
  if (!game.jpc.wcMultiActive || game.phase !== "ROLLING_JPC_OUTER") return;

  const burstLimit = Math.max(1, Number(game.jpc.wcBurstTarget) || WC_BURST_COUNT);
  const reachedFiveSlots = (game.jpc.innerEntries || []).length >= JPC_MAX_ENTRIES - 1;
  if (!reachedFiveSlots && (game.jpc.wcLaunchedCount || 0) < burstLimit) {
    game.jpc.wcBurstTimer = (Number(game.jpc.wcBurstTimer) || 0) - dt;
    if (game.jpc.wcBurstTimer <= 0) spawnWcBurstBall();
  }

  const substeps = 3, sdt = dt / substeps, stepScale = sdt * 60;
  const rMax = R_OUTER_WALL - BALL_R, rMin = R_MID_WALL + BALL_R, rRing = R_OUTER_POCKET_RING, pocketR = OUTER_POCKET_R, pocketCount = 20, omega = OUTER_OMEGA;
  const occupied = new Set();
  for (const b of wcBalls) if (b.lockedIndex !== null) occupied.add(b.lockedIndex);

  for (let bi = wcBalls.length - 1; bi >= 0; bi--) {
    const b = wcBalls[bi];
    if (b.lockedIndex !== null) {
      const pos = getOuterPocketPos(b.lockedIndex);
      b.x = pos.x; b.y = pos.y; b.lockAge += dt;
      if (b.lockAge >= HIT_FLASH_SEC && (normalizeAngleDiff(pos.angle, COLLECTION_ANGLE) < 0.085 || b.lockAge > HIT_FLASH_SEC + 9.5)) {
        const hitIdx = b.lockedIndex;
        occupied.delete(hitIdx);
        wcBalls.splice(bi, 1);
        collectFlash = 0.35;
        sendSfx("collect");
        resolveWcBurstHit(hitIdx);
      }
      continue;
    }

    b.age += dt;
    const stickThreshold = Math.max(2.6, b.stickDuration - 1.8);
    const inStickPhase = b.age < stickThreshold, cruiseCutoff = Math.min(4.8, stickThreshold * 0.45);
    for (let s = 0; s < substeps; s++) {
      const dx = b.x - CX, dy = b.y - CY, dist = Math.hypot(dx, dy) || 0.001, nx = dx / dist, ny = dy / dist;
      if (dist > rRing) { b.vx -= nx * 0.30 * stepScale; b.vy -= ny * 0.30 * stepScale; }
      else { b.vx += nx * (rRing - dist) * 0.011 * stepScale; b.vy += ny * (rRing - dist) * 0.011 * stepScale; }
      const drag = Math.pow(inStickPhase ? (b.age < cruiseCutoff ? 0.9988 : 0.9984) : (b.age < b.stickDuration + 1.5 ? 0.9910 : 0.9840), stepScale);
      b.vx *= drag; b.vy *= drag;

      let nearestIdx = 0, nearestDist = Infinity, nearestPos = null;
      for (let i = 0; i < pocketCount; i++) {
        const p = getOuterPocketPos(i), d = Math.hypot(b.x - p.x, b.y - p.y);
        if (d < nearestDist) { nearestDist = d; nearestIdx = i; nearestPos = p; }
      }
      const pvx = -omega * (nearestPos.y - CY), pvy = omega * (nearestPos.x - CX), relSpeed = Math.hypot(b.vx - pvx, b.vy - pvy);
      const isOccupied = occupied.has(nearestIdx);
      if (nearestDist < pocketR * 1.25) {
        const canDrop = !isOccupied && !inStickPhase && (relSpeed < 2.8 || (b.age > b.stickDuration + 0.8 && relSpeed < 4.0));
        if (!canDrop && nearestDist > pocketR * 0.35) {
          const lx = (b.x - nearestPos.x) / (nearestDist || 0.001), ly = (b.y - nearestPos.y) / (nearestDist || 0.001), kick = (0.34 + Math.random() * 0.18) * stepScale;
          b.vx += lx * kick - ly * 0.10 * stepScale; b.vy += ly * kick + lx * 0.10 * stepScale;
          const now = Date.now();
          if (now - b.lastRimSound > 150) { sendSfx("rim"); rimFlashes.push({ x: nearestPos.x, y: nearestPos.y, alpha: 0.35 }); if (rimFlashes.length > 6) rimFlashes.shift(); b.lastRimSound = now; }
        } else if (canDrop) {
          b.vx += (nearestPos.x - b.x) * 0.10 * stepScale; b.vy += (nearestPos.y - b.y) * 0.10 * stepScale;
        }
      }

      b.x += b.vx * stepScale; b.y += b.vy * stepScale;
      const d2 = Math.hypot(b.x - CX, b.y - CY) || 0.001, rx = (b.x - CX) / d2, ry = (b.y - CY) / d2;
      if (d2 > rMax) { b.x = CX + rx * rMax; b.y = CY + ry * rMax; const vn = b.vx * rx + b.vy * ry; if (vn > 0) { b.vx -= 1.55 * vn * rx; b.vy -= 1.55 * vn * ry; } }
      else if (d2 < rMin) { b.x = CX + rx * rMin; b.y = CY + ry * rMin; const vn = b.vx * rx + b.vy * ry; if (vn < 0) { b.vx -= 1.65 * vn * rx; b.vy -= 1.65 * vn * ry; } }

      if (!isOccupied && ((!inStickPhase && nearestDist < pocketR * 0.62 && relSpeed < 2.6) || (b.age > b.stickDuration + 1.2 && nearestDist < pocketR * 0.90 && relSpeed < 3.8) || b.age > b.stickDuration + 3.0)) {
        b.lockedIndex = nearestIdx; b.lockAge = 0; b.x = nearestPos.x; b.y = nearestPos.y;
        occupied.add(nearestIdx);
        sendSfx("pocket_lock");
        const key = getCurrentOuterPockets()[nearestIdx];
        game.statusMessage = `WONDERFUL CHALLENGE【ST.${parseInt(String(key || "").replace("st_", ""), 10)}】に入賞！`;
        break;
      }
    }
  }

  for (let i = 0; i < wcBalls.length; i++) {
    const a = wcBalls[i]; if (a.lockedIndex !== null) continue;
    for (let j = i + 1; j < wcBalls.length; j++) {
      const b = wcBalls[j]; if (b.lockedIndex !== null) continue;
      const dx = b.x - a.x, dy = b.y - a.y, dist = Math.hypot(dx, dy) || 0.001, minDist = BALL_R * 2.05;
      if (dist < minDist) {
        const nx = dx / dist, ny = dy / dist, overlap = (minDist - dist) * 0.5;
        a.x -= nx * overlap; a.y -= ny * overlap; b.x += nx * overlap; b.y += ny * overlap;
        const rvn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
        if (rvn < 0) { const imp = -rvn * 0.85; a.vx -= nx * imp; a.vy -= ny * imp; b.vx += nx * imp; b.vy += ny * imp; }
      }
    }
  }

  const nowReachedFive = (game.jpc.innerEntries || []).length >= JPC_MAX_ENTRIES - 1;
  if ((nowReachedFive || (game.jpc.wcLaunchedCount || 0) >= burstLimit) && wcBalls.length === 0) {
    game.jpc.wcMultiActive = false;
    game.jpc.wcRound = (Number(game.jpc.wcRound) || 1) + 1;
    if (nowReachedFive) {
      game.jpc.isLastBall = true;
      sendBanner("LAST BALL!!", "最後の1球は3HIT扱い・進出確定！", "jpc", 3200);
      game.nextAction = "jpc_outer";
      game.phase = "OUTER_DELAY";
      game.countdown = 3.5;
    } else {
      game.nextAction = "jpc_outer";
      game.phase = "OUTER_DELAY";
      game.countdown = 2.0;
    }
    scheduleSaveAll();
  }
}

function stepPhysics(dt) {
  outerAngle += OUTER_OMEGA * (dt * 60); innerAngle += INNER_OMEGA * (dt * 60);
  if (collectFlash > 0) collectFlash = Math.max(0, collectFlash - dt * 2.5);
  for (let i = rimFlashes.length - 1; i >= 0; i--) { rimFlashes[i].alpha -= dt * 3.5; if (rimFlashes[i].alpha <= 0) rimFlashes.splice(i, 1); }
  if (game.jpc.wcMultiActive) { stepWcBurstBalls(dt); return; }
  if (!ball.active) return;
  if (ball.lockedIndex !== null) { const pos = ball.mode === "outer" ? getOuterPocketPos(ball.lockedIndex) : getInnerPocketPos(ball.lockedIndex); ball.x = pos.x; ball.y = pos.y; ball.lockAge += dt; if (game.phase === "COLLECTING" && ball.lockAge >= HIT_FLASH_SEC) if (normalizeAngleDiff(pos.angle, COLLECTION_ANGLE) < 0.085 || ball.lockAge > HIT_FLASH_SEC + 9.5) onBallCollected(); return; }
  ball.age += dt;
  const isOuter = ball.mode === "outer", substeps = 3, sdt = dt / substeps, stepScale = sdt * 60, rMax = (isOuter ? R_OUTER_WALL : R_INNER_WALL) - BALL_R, rMin = (isOuter ? R_MID_WALL : R_HUB) + BALL_R, rRing = isOuter ? R_OUTER_POCKET_RING : R_INNER_POCKET_RING, pocketR = isOuter ? OUTER_POCKET_R : INNER_POCKET_R, pocketCount = isOuter ? 20 : getCurrentInnerPockets().length, omega = isOuter ? OUTER_OMEGA : INNER_OMEGA;
  const stickScale = Math.max(1.0, Number(ball.stickScale) || 1.0);
  const stickThreshold = Math.max(2.6 * stickScale, ball.stickDuration - 1.8 * stickScale);
  const inStickPhase = ball.age < stickThreshold, cruiseCutoff = Math.min(4.8 * stickScale, stickThreshold * 0.45);
  for (let s = 0; s < substeps; s++) {
    const dx = ball.x - CX, dy = ball.y - CY, dist = Math.hypot(dx, dy) || 0.001, nx = dx / dist, ny = dy / dist;
    if (dist > rRing) { ball.vx -= nx * (isOuter ? 0.30 : 0.36) * stepScale; ball.vy -= ny * (isOuter ? 0.30 : 0.36) * stepScale; } else { ball.vx += nx * (rRing - dist) * 0.011 * stepScale; ball.vy += ny * (rRing - dist) * 0.011 * stepScale; }
    const dragStep = inStickPhase ? (stepScale / stickScale) : stepScale;
    const drag = Math.pow(inStickPhase ? (ball.age < cruiseCutoff ? 0.9988 : 0.9984) : (ball.age < ball.stickDuration + 1.5 ? 0.9910 : 0.9840), dragStep);
    ball.vx *= drag; ball.vy *= drag;
    let nearestIdx = 0, nearestDist = Infinity, nearestPos = null;
    for (let i = 0; i < pocketCount; i++) { const p = isOuter ? getOuterPocketPos(i) : getInnerPocketPos(i), d = Math.hypot(ball.x - p.x, ball.y - p.y); if (d < nearestDist) { nearestDist = d; nearestIdx = i; nearestPos = p; } }
    const pvx = -omega * (nearestPos.y - CY), pvy = omega * (nearestPos.x - CX), relSpeed = Math.hypot(ball.vx - pvx, ball.vy - pvy);
    if (nearestDist < pocketR * 1.25) {
      const canDrop = !inStickPhase && (relSpeed < 2.8 || (ball.age > ball.stickDuration + 0.8 && relSpeed < 4.0));
      if (!canDrop && nearestDist > pocketR * 0.35) { const lx = (ball.x - nearestPos.x) / (nearestDist || 0.001), ly = (ball.y - nearestPos.y) / (nearestDist || 0.001), kick = (0.34 + Math.random() * 0.18) * stepScale; ball.vx += lx * kick - ly * 0.10 * stepScale; ball.vy += ly * kick + lx * 0.10 * stepScale; const now = Date.now(); if (now - ball.lastRimSound > 130) { sendSfx("rim"); rimFlashes.push({ x: nearestPos.x, y: nearestPos.y, alpha: 0.35 }); if (rimFlashes.length > 6) rimFlashes.shift(); ball.lastRimSound = now; } }
      else if (canDrop) { ball.vx += (nearestPos.x - ball.x) * 0.10 * stepScale; ball.vy += (nearestPos.y - ball.y) * 0.10 * stepScale; }
    }
    ball.x += ball.vx * stepScale; ball.y += ball.vy * stepScale;
    const d2 = Math.hypot(ball.x - CX, ball.y - CY) || 0.001, rx = (ball.x - CX) / d2, ry = (ball.y - CY) / d2;
    if (d2 > rMax) { ball.x = CX + rx * rMax; ball.y = CY + ry * rMax; const vn = ball.vx * rx + ball.vy * ry; if (vn > 0) { ball.vx -= 1.55 * vn * rx; ball.vy -= 1.55 * vn * ry; } }
    else if (d2 < rMin) { ball.x = CX + rx * rMin; ball.y = CY + ry * rMin; const vn = ball.vx * rx + ball.vy * ry; if (vn < 0) { ball.vx -= 1.65 * vn * rx; ball.vy -= 1.65 * vn * ry; } }
    if ((!inStickPhase && nearestDist < pocketR * 0.62 && relSpeed < 2.6) || (ball.age > ball.stickDuration + 1.2 && nearestDist < pocketR * 0.90 && relSpeed < 3.8) || ball.age > ball.stickDuration + 3.0) { ball.lockedIndex = nearestIdx; ball.x = nearestPos.x; ball.y = nearestPos.y; onPocketLanded(isOuter, nearestIdx); return; }
  }
}

function ensureBetRecord(player) { if (!game.bets.has(player.id)) game.bets.set(player.id, { id: player.id, name: player.name, balloon: null, bingo: null, tower: null, baccarat: null }); return game.bets.get(player.id); }
function refundAllCurrentBets(player) { const rec = game.bets.get(player.id); if (!rec) return 0; let refunded = 0; for (const gKey of ["balloon","bingo","tower","baccarat"]) if (rec[gKey]) { refunded += rec[gKey].bet; player.medals += rec[gKey].bet; rec[gKey] = null; } return refunded; }

function sendError(ws, code, text, detail = "") {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify({ type: "error", code: String(code || "E5004"), text: String(text || "処理に失敗しました"), detail: detail ? String(detail) : "" }));
  }
}

wss.on("connection", (ws, req) => {
  ws.netPlayerId = getNetworkPlayerId(req); ws.lastChatAt = 0;
  ws.on("close", () => { if (ws.playerId) releaseStationIfDisconnected(ws.playerId); });
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) {
      sendError(ws, "E5004", "リクエストデータの解析に失敗しました");
      return;
    }
    try {
      if (msg.type === "join") {
        const linkedPlayer = findPlayerByUserId(msg.userId);
        const rawCid = String(msg.clientId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
        const pid = linkedPlayer ? linkedPlayer.id : (rawCid ? `cid_${rawCid}` : `guest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
        ws.playerId = pid; const stNo = assignStationToPlayer(pid);
        let discordName = null; if (msg.authToken && pendingAuth.has(msg.authToken)) { const auth = pendingAuth.get(msg.authToken); pendingAuth.delete(msg.authToken); if (auth && auth.expiresAt > Date.now()) discordName = auth.name; }
        if (!linkedPlayer && !players.has(pid) && ws.netPlayerId && players.has(ws.netPlayerId) && ws.netPlayerId !== pid) {
          const oldP = players.get(ws.netPlayerId);
          players.delete(ws.netPlayerId);
          players.set(pid, { ...oldP, id: pid, userId: oldP.userId || generateUniqueUserId(), nameChangedAt: oldP.nameChangedAt || 0, stationNo: stNo });
          scheduleSaveAll();
        }
        if (!players.has(pid)) { players.set(pid, { id: pid, userId: generateUniqueUserId(), nameChangedAt: 0, name: discordName || String(msg.name || "").trim().slice(0, 12) || `プレイヤー${guestCounter++}`, medals: INITIAL_MEDALS, tickets: 0, ticketsFree: 0, ticketsPaid: 0, isDiscord: Boolean(discordName), jpSteps: 0, jpValue: 0, pendingCompensation: 0, stationNo: stNo, bingoType: "A", balloonType: "A", shatterType: "A", lastRoundBets: null, jpcEnteredThisRound: false, level: 1, exp: 0, totalExp: 0, activeCloverBuff: false, missions: normalizePlayerMissions(null), items: {}, itemLots: {}, inbox: [], stats: createEmptyStats() }); scheduleSaveAll(); }
        else { const p = players.get(pid); p.stationNo = stNo; ensurePlayerStats(p).lastActiveAt = Date.now(); if (!p.userId) { p.userId = generateUniqueUserId(); scheduleSaveAll(); } if (discordName) { p.name = discordName; p.isDiscord = true; scheduleSaveAll(); } }
        const p = players.get(pid); const hadLoginMission = Boolean(p.missions && p.missions.progress && p.missions.progress.main_first_login); addMissionProgress(p, "login", 1); if (!hadLoginMission && p.missions && p.missions.progress && p.missions.progress.main_first_login) scheduleSaveAll(); sendPlayerUpdate(ws, p); ws.send(JSON.stringify(buildSnapshot())); sendMyRoundState(ws); ws.send(JSON.stringify({ type: "chatHistory", messages: chatHistory })); if (liveOps) liveOps.sendInitialDataToClient(ws, p);
        if (p.pendingCompensation > 0) { const comp = p.pendingCompensation; p.pendingCompensation = 0; scheduleSaveAll(); ws.send(JSON.stringify({ type: "compensationNotice", amount: comp })); }
        return;
      }

      const player = ws.playerId ? players.get(ws.playerId) : null;
      if (!player) {
        sendError(ws, "E3001", "プレイヤー情報が未同期です。再読み込みしてください");
        return;
      }

      if (msg.type === "chat") {
        const now = Date.now();
        if (now - ws.lastChatAt < 700) {
          sendError(ws, "E3002", "チャットの連続送信はできません（少し待ってから送信してください）");
          return;
        }
        const text = String(msg.text || "").replace(/\r?\n/g, " ").trim().slice(0, 100);
        if (!text) {
          sendError(ws, "E3002", "メッセージを入力してください");
          return;
        }
        ws.lastChatAt = now;
        const entry = { id: `${now}_${Math.random().toString(36).slice(2, 7)}`, playerId: player.id, stationNo: player.stationNo || 1, name: player.name, text, time: getJstTimeString(), reactions: {} };
        chatHistory.push(entry); if (chatHistory.length > MAX_CHAT_HISTORY) chatHistory.shift();
        broadcast({ type: "chatMessage", message: entry, isSystem: false });
        return;
      }

      if (msg.type === "chatReaction") {
        const messageId = String(msg.messageId || "");
        const emoji = String(msg.emoji || "");
        if (!ALLOWED_REACTIONS.includes(emoji)) {
          sendError(ws, "E3003", "使用できないリアクションです");
          return;
        }
        const target = chatHistory.find((m) => m.id === messageId);
        if (!target) {
          sendError(ws, "E3003", "対象のチャットメッセージが見つかりません");
          return;
        }
        if (!target.reactions) target.reactions = {};
        const list = Array.isArray(target.reactions[emoji]) ? target.reactions[emoji] : [];
        const idx = list.indexOf(player.id);
        if (idx >= 0) list.splice(idx, 1);
        else list.push(player.id);
        if (list.length === 0) delete target.reactions[emoji];
        else target.reactions[emoji] = list;
        broadcast({ type: "chatReaction", messageId, reactions: target.reactions });
        return;
      }

      if (msg.type === "switchUserId") {
        const now = Date.now();
        if (ws.lastUidSwitchAt && now - ws.lastUidSwitchAt < 1500) {
          ws.send(JSON.stringify({ type: "userIdResult", ok: false, code: "E3004", error: "[E3004] 少し待ってから再試行してください" }));
          sendError(ws, "E3004", "ユーザーID切替は少し待ってから再試行してください");
          return;
        }
        ws.lastUidSwitchAt = now;
        const target = findPlayerByUserId(msg.userId);
        if (!target) {
          ws.send(JSON.stringify({ type: "userIdResult", ok: false, code: "E3004", error: "[E3004] そのユーザーIDは見つかりません（例：SS-ABCD-1234）" }));
          sendError(ws, "E3004", "そのユーザーIDは見つかりません（例：SS-ABCD-1234）");
          return;
        }
        const oldPid = ws.playerId;
        if (target.id === oldPid) {
          ws.send(JSON.stringify({ type: "userIdResult", ok: true, userId: target.userId, name: target.name, alreadySame: true }));
          return;
        }
        ws.playerId = target.id;
        if (oldPid) releaseStationIfDisconnected(oldPid);
        target.stationNo = assignStationToPlayer(target.id);
        scheduleSaveAll();
        sendPlayerUpdate(ws, target);
        sendMyRoundState(ws);
       ws.send(JSON.stringify({ type: "userIdResult", ok: true, userId: target.userId, name: target.name }));
        broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "submitInquiry") {
        const key = (player && (player.userId || player.id)) || "guest";
        const now = Date.now();
        const lastAt = inquiryCooldowns.get(key) || 0;
        if (now - lastAt < 60000) {
          const waitSec = Math.ceil((60000 - (now - lastAt)) / 1000);
          ws.send(JSON.stringify({ type: "inquiryResult", ok: false, error: `連続送信防止のため、あと${waitSec}秒お待ちください` }));
          return;
        }
        const category = INQUIRY_CATEGORY_LABELS[msg.category] ? msg.category : "other";
        const contact = String(msg.contact || "").trim().slice(0, 80);
        const body = String(msg.body || "").trim().slice(0, 1000);
        if (body.length < 10) {
          ws.send(JSON.stringify({ type: "inquiryResult", ok: false, error: "お問い合わせ内容は10文字以上で入力してください" }));
          return;
        }
        inquiryCooldowns.set(key, now);
        const inquiryId = "INQ-" + Math.random().toString(36).slice(2, 8).toUpperCase();
        const entry = {
          id: inquiryId,
          category,
          contact,
          body,
          userId: (player && player.userId) || "未取得",
          playerName: (player && player.name) || "未設定",
          appVersion: String(msg.appVersion || "-").slice(0, 20),
          screen: String(msg.screen || "-").slice(0, 20),
          createdAt: new Date(now).toISOString(),
          resolved: false,
        };
        recentInquiries.unshift(entry);
        if (recentInquiries.length > 100) recentInquiries.pop();
        console.log("[INQUIRY]", JSON.stringify(entry));
        saveInquiriesNow();
        notifyInquiryWebhook(entry);
        ws.send(JSON.stringify({ type: "inquiryResult", ok: true, inquiryId }));
        return;
      }

      if (msg.type === "submitInquiry") {
        if (liveOps) liveOps.handleSubmitInquiry(ws, player, msg);
        return;
      }

      if (msg.type === "setName") {
        if (player.isDiscord) {
          sendError(ws, "E3005", "Discord連携中は名前を変更できません");
          sendPlayerUpdate(ws, player);
          return;
        }
        const cleanName = String(msg.name || "").trim().slice(0, 12);
        if (!cleanName) {
          sendError(ws, "E3005", "名前を入力してください（12文字以内）");
          sendPlayerUpdate(ws, player);
          return;
        }
        if (cleanName === player.name) {
          sendError(ws, "E3005", "現在と同じ名前には変更できません");
          sendPlayerUpdate(ws, player);
          return;
        }
        const now = Date.now();
        const lastChanged = Number(player.nameChangedAt) || 0;
        if (lastChanged > 0 && now - lastChanged < NAME_CHANGE_COOLDOWN_MS) {
          const remainDays = Math.ceil((NAME_CHANGE_COOLDOWN_MS - (now - lastChanged)) / (24 * 60 * 60 * 1000));
          sendError(ws, "E3005", `名前はあと${remainDays}日間変更できません（90日制限）`);
          sendPlayerUpdate(ws, player);
          return;
        }
        player.name = cleanName;
        player.nameChangedAt = now;
        if (game.bets.has(player.id)) game.bets.get(player.id).name = cleanName;
        for (const st of game.jpc.stations) if (st.ownerId === player.id) st.ownerName = cleanName;
        if (game.sansanJp.active && game.sansanJp.playersState && game.sansanJp.playersState[player.id]) game.sansanJp.playersState[player.id].name = cleanName;
        const nextDate = new Date(now + NAME_CHANGE_COOLDOWN_MS).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" });
        scheduleSaveAll();
        syncPlayerClients(player.id);
        broadcast(buildSnapshot());
        ws.send(JSON.stringify({ type: "notice", text: `名前を変更しました（次回変更可能：${nextDate}以降）` }));
        return;
      }

      if (msg.type === "setGameType") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のためタイプを変更できません");
          return;
        }
        const t = msg.variant === "B" ? "B" : "A";
        if (msg.game === "bingo") { player.bingoType = t; getOrCreateBingoCard(player.id, t); const rec = game.bets.get(player.id); if (rec && rec.bingo) rec.bingo.type = t; }
        else if (msg.game === "balloon") { player.balloonType = t; const rec = game.bets.get(player.id); if (rec && rec.balloon) rec.balloon.type = t; }
        else if (msg.game === "baccarat") { player.shatterType = t; const rec = game.bets.get(player.id); if (rec && rec.baccarat) rec.baccarat.type = t; }
        else { sendError(ws, "E2004", "タイプ変更に対応していないゲームです"); return; }
        scheduleSaveAll(); syncPlayerClients(player.id); return;
      }

      if (msg.type === "changeChoice") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のため選択を変更できません");
          return;
        }
        const rec = game.bets.get(player.id);
        if (!rec) { sendError(ws, "E2006", "変更対象のベットがありません"); return; }
        if (msg.game === "tower") {
          if (!rec.tower) { sendError(ws, "E2006", "タワーにベットされていません"); return; }
          if (![...SUITS, ...PAIR_IDS].includes(msg.choice)) { sendError(ws, "E2004", "タワーの選択スートが不正です"); return; }
          rec.tower.choice = msg.choice; scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        } else {
          sendError(ws, "E2004", "選択変更に対応していないゲームです");
        }
        return;
      }

      if (msg.type === "addBet") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のためベットできません");
          return;
        }
        const gKey = msg.game;
        if (!["balloon", "bingo", "tower", "baccarat"].includes(gKey)) {
          sendError(ws, "E2004", "無効なゲームが指定されました");
          return;
        }
        const addAmt = Math.floor(Number(msg.addAmount) || 0);
        if (!ALLOWED_ADD_BETS.includes(addAmt)) {
          sendError(ws, "E2004", "無効なベット枚数です");
          return;
        }
        const rec = ensureBetRecord(player), curBet = rec[gKey] ? rec[gKey].bet : 0;
        if (curBet >= MAX_BET) {
          sendError(ws, "E2003", `最大ベット上限（${MAX_BET.toLocaleString()}枚）に達しています`);
          return;
        }
        const actualAdd = Math.min(Math.min(addAmt, MAX_BET - curBet), Math.floor(player.medals / 10) * 10);
        if (actualAdd < MIN_BET) {
          sendError(ws, "E2002", `メダルが不足しているためベットできません（最低${MIN_BET}枚必要 / 所持: ${player.medals.toLocaleString()}枚）`);
          return;
        }
        player.medals -= actualAdd; const newBet = curBet + actualAdd;
        if (gKey === "tower") rec.tower = { bet: newBet, choice: [...SUITS, ...PAIR_IDS].includes(msg.choice) ? msg.choice : ((rec.tower && rec.tower.choice) || "sun") };
        else if (gKey === "baccarat") { const v = msg.variant === "B" ? "B" : "A"; player.shatterType = v; rec.baccarat = { bet: newBet, type: v }; }
        else if (gKey === "bingo") { const v = msg.variant === "B" ? "B" : "A"; player.bingoType = v; rec.bingo = { bet: newBet, type: v }; getOrCreateBingoCard(player.id, v); }
        else if (gKey === "balloon") { const v = msg.variant === "B" ? "B" : "A"; player.balloonType = v; rec.balloon = { bet: newBet, type: v }; }
        scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "cancelAllBets") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のため取り消しできません");
          return;
        }
        if (refundAllCurrentBets(player) <= 0) {
          sendError(ws, "E2006", "取り消すベットがありません");
          return;
        }
        scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "allBet50") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のためベットできません");
          return;
        }
        const rec = ensureBetRecord(player), addPlan = {}; let totalNeeded = 0;
        for (const g of ["balloon", "bingo", "tower", "baccarat"]) { const add = Math.min(50, MAX_BET - (rec[g] ? rec[g].bet : 0)); addPlan[g] = add; totalNeeded += add; }
        if (totalNeeded <= 0) {
          sendError(ws, "E2003", `全ゲームが最大ベット上限（${MAX_BET.toLocaleString()}枚）に達しています`);
          return;
        }
        if (player.medals < totalNeeded) {
          sendError(ws, "E2002", `メダルが不足しています（All +50必要: ${totalNeeded.toLocaleString()}枚 / 所持: ${player.medals.toLocaleString()}枚）`);
          return;
        }
        player.medals -= totalNeeded;
        if (addPlan.balloon > 0) rec.balloon = { bet: (rec.balloon ? rec.balloon.bet : 0) + addPlan.balloon, type: (rec.balloon && rec.balloon.type) || player.balloonType || "A" };
        if (addPlan.bingo > 0) { const vt = (rec.bingo && rec.bingo.type) || player.bingoType || "A"; rec.bingo = { bet: (rec.bingo ? rec.bingo.bet : 0) + addPlan.bingo, type: vt }; getOrCreateBingoCard(player.id, vt); }
        if (addPlan.tower > 0) rec.tower = { bet: (rec.tower ? rec.tower.bet : 0) + addPlan.tower, choice: (rec.tower && rec.tower.choice) || "sun" };
        if (addPlan.baccarat > 0) rec.baccarat = { bet: (rec.baccarat ? rec.baccarat.bet : 0) + addPlan.baccarat, type: (rec.baccarat && rec.baccarat.type) || player.shatterType || "A" };
        scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "rebet") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のためリベットできません");
          return;
        }
        const last = player.lastRoundBets;
        if (!last) {
          sendError(ws, "E2005", "前回のベット履歴がありません");
          return;
        }
        const needed = (last.balloon ? last.balloon.bet : 0) + (last.bingo ? last.bingo.bet : 0) + (last.tower ? last.tower.bet : 0) + (last.baccarat ? last.baccarat.bet : 0);
        if (needed <= 0) {
          sendError(ws, "E2005", "前回のベット履歴がありません");
          return;
        }
        const curRec = game.bets.get(player.id);
        const curRefund = curRec ? ["balloon", "bingo", "tower", "baccarat"].reduce((acc, g) => acc + (curRec[g] ? curRec[g].bet : 0), 0) : 0;
        if (player.medals + curRefund < needed) {
          sendError(ws, "E2002", `メダルが不足しているためリベットできません（必要: ${needed.toLocaleString()}枚 / 利用可能: ${(player.medals + curRefund).toLocaleString()}枚）`);
          return;
        }
        refundAllCurrentBets(player);
        player.medals -= needed;
        game.bets.set(player.id, { id: player.id, name: player.name, balloon: last.balloon ? { ...last.balloon } : null, bingo: last.bingo ? { ...last.bingo } : null, tower: last.tower ? { ...last.tower } : null, baccarat: last.baccarat ? { bet: last.baccarat.bet, type: last.baccarat.type === "B" ? "B" : "A" } : null });
        if (last.bingo) getOrCreateBingoCard(player.id, last.bingo.type || "A");
        scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "getRanking") {
        const now = Date.now();
        if (ws.lastRankReqAt && now - ws.lastRankReqAt < 100) return;
        ws.lastRankReqAt = now;
        if (liveOps) {
          const tester = liveOps.isTesterClient(ws, player);
          ws.send(JSON.stringify(liveOps.buildRankingResponse(player, msg.periodId || "all", msg.sortBy || "medals", msg.query || "", now, tester)));
        }
        return;
      }

      if (msg.type === "getPlayerStats") {
        const reqPub = String(msg.publicId || "").trim();
        const target = reqPub ? findPlayerByPublicId(reqPub) : player;
        if (!target) {
          ws.send(JSON.stringify({ type: "playerStatsData", ok: false, code: "E3006", error: "[E3006] プレイヤーが見つかりません" }));
          sendError(ws, "E3006", "対象のプレイヤーが見つかりません");
          return;
        }
        const st = ensurePlayerStats(target);
        const onlineIds = getOnlinePlayerIdSet();
        const isOnline = onlineIds.has(target.id);
        const netProfit = st.totalWin - st.totalBet;
        const rtp = st.totalBet > 0 ? round1((st.totalWin / st.totalBet) * 100) : 0;
        ws.send(JSON.stringify({
          type: "playerStatsData", ok: true, isMe: target.id === player.id,
          player: {
            publicId: getPublicPlayerId(target.id),
            name: target.name,
            medals: target.medals,
            jpSteps: target.jpSteps || 0,
            isOnline,
            stationNo: isOnline ? (target.stationNo || null) : null,
            stats: st, netProfit, rtp,
          },
        }));
        return;
      }

      if (msg.type === "cancelMiniJpBet") {
        if (game.phase !== "JPC_PREP") {
          sendError(ws, "E2007", "ミニJP予想の受付時間外のため取り消しできません");
          return;
        }
        const prev = game.jpc.miniBets.get(player.id);
        if (!prev) {
          sendError(ws, "E2008", "取り消すミニJP予想がありません");
          return;
        }
        player.medals += prev.bet; const mst = ensurePlayerStats(player); mst.totalBet = Math.max(0, mst.totalBet - prev.bet); game.roundMiniTotalBets.set(player.id, Math.max(0, (game.roundMiniTotalBets.get(player.id) || 0) - prev.bet)); game.jpc.miniBets.delete(player.id); scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "changeMiniJpStation") {
        if (game.phase !== "JPC_PREP") {
          sendError(ws, "E2007", "ミニJP予想の受付時間外のため変更できません");
          return;
        }
        const st = Math.floor(Number(msg.station) || 0), prev = game.jpc.miniBets.get(player.id);
        if (!prev) { sendError(ws, "E2008", "ミニJP予想がまだベットされていません"); return; }
        if (st < 1 || st > 10) { sendError(ws, "E2008", "無効なステーション番号です"); return; }
        prev.station = st; scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "addMiniJpBet") {
        if (game.phase !== "JPC_PREP") {
          sendError(ws, "E2007", "ミニJP予想の受付時間外のためベットできません");
          return;
        }
        const station = Math.floor(Number(msg.station) || 0), addAmt = Math.floor(Number(msg.addAmount) || 0);
        if (station < 1 || station > 10 || !ALLOWED_ADD_BETS.includes(addAmt)) {
          sendError(ws, "E2008", "無効なステーションまたはベット枚数です");
          return;
        }
        const prev = game.jpc.miniBets.get(player.id), curBet = prev ? prev.bet : 0;
        if (curBet >= MAX_BET) {
          sendError(ws, "E2003", `ミニJP予想の最大ベット上限（${MAX_BET.toLocaleString()}枚）に達しています`);
          return;
        }
        const actualAdd = Math.min(Math.min(addAmt, MAX_BET - curBet), Math.floor(player.medals / 10) * 10);
        if (actualAdd < MIN_BET) {
          sendError(ws, "E2002", `メダルが不足しているためベットできません（最低${MIN_BET}枚必要 / 所持: ${player.medals.toLocaleString()}枚）`);
          return;
        }
        player.medals -= actualAdd; const sjpAdd = addSansanJpContribution(actualAdd); recordPoStat(actualAdd, sjpAdd); const mst = ensurePlayerStats(player); mst.totalBet += actualAdd; mst.lastActiveAt = Date.now(); game.roundMiniTotalBets.set(player.id, (game.roundMiniTotalBets.get(player.id) || 0) + actualAdd); game.jpc.miniBets.set(player.id, { station, bet: curBet + actualAdd }); scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "cancelBet") {
        if (game.phase !== "BETTING") {
          sendError(ws, "E2001", "ベット受付時間外のため取り消しできません");
          return;
        }
        const gKey = msg.game; const rec = game.bets.get(player.id);
        if (!rec || !rec[gKey]) {
          sendError(ws, "E2006", "このゲームに取り消すベットがありません");
          return;
        }
        player.medals += rec[gKey].bet; rec[gKey] = null; scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot());
        return;
      }

      if (msg.type === "claimInboxItem") {
        prunePlayerInbox(player);
        const targetId = String(msg.inboxId || "").trim();
        if (!targetId) {
          sendError(ws, "E4005", "受取対象の受信箱IDが指定されていません");
          return;
        }
        const idx = (player.inbox || []).findIndex((it) => it.id === targetId);
        if (idx < 0) {
          sendError(ws, "E4001", "受取期限切れか、すでに受取済みです");
          syncPlayerClients(player.id);
          return;
        }
        const [entry] = player.inbox.splice(idx, 1);
        const rewardText = applyInboxRewardToPlayer(player, entry);
        scheduleSaveAll(); syncPlayerClients(player.id);
        ws.send(JSON.stringify({ type: "notice", text: `受信箱から受け取りました：${rewardText || entry.title}` }));
        ws.send(JSON.stringify({ type: "sfx", name: "special" }));
        return;
      }

      if (msg.type === "claimAllInbox") {
        prunePlayerInbox(player);
        if (!player.inbox || player.inbox.length === 0) {
          sendError(ws, "E4001", "受け取れるアイテムがありません");
          return;
        }
        const list = player.inbox.splice(0, player.inbox.length);
        for (const entry of list) applyInboxRewardToPlayer(player, entry);
        scheduleSaveAll(); syncPlayerClients(player.id);
        ws.send(JSON.stringify({ type: "notice", text: `受信箱の ${list.length} 件をまとめて受け取りました` }));
        ws.send(JSON.stringify({ type: "sfx", name: "special" }));
        return;
      }

      if (msg.type === "useItem") {
        const itemId = String(msg.itemId || "").trim();
        if (!itemId) {
          sendError(ws, "E4006", "使用するアイテムが選択されていません");
          return;
        }
        const def = getEffectiveItemDef(itemId);
        if (!def) {
          sendError(ws, "E4006", "存在しないアイテムです");
          return;
        }
        if (!def.usable) {
          sendError(ws, "E4002", "このアイテムは使用できません");
          return;
        }
        if (def.effect && def.effect.cloverBuff && player.activeCloverBuff) {
          sendError(ws, "E4007", "幸せのクローバーはすでに発動中です");
          return;
        }
        if (!consumePlayerItem(player, itemId, 1)) {
          sendError(ws, "E4003", "所持数が不足しているか、有効期限が切れています");
          syncPlayerClients(player.id);
          return;
        }
        const logs = [];
        if (def.effect && def.effect.medals) { player.medals += def.effect.medals; logs.push(`メダル +${def.effect.medals.toLocaleString()}`); }
        if (def.effect && def.effect.ticketsFree) {
          player.ticketsFree = Math.max(0, Math.floor(Number(player.ticketsFree) || 0)) + def.effect.ticketsFree;
          player.ticketsPaid = Math.max(0, Math.floor(Number(player.ticketsPaid ?? player.tickets) || 0));
          player.tickets = player.ticketsFree + player.ticketsPaid;
          logs.push(`無償チケット +${def.effect.ticketsFree.toLocaleString()}`);
        }
        if (def.effect && def.effect.ticketsPaid) {
          player.ticketsPaid = Math.max(0, Math.floor(Number(player.ticketsPaid ?? player.tickets) || 0)) + def.effect.ticketsPaid;
          player.ticketsFree = Math.max(0, Math.floor(Number(player.ticketsFree) || 0));
          player.tickets = player.ticketsFree + player.ticketsPaid;
          logs.push(`有償チケット +${def.effect.ticketsPaid.toLocaleString()}`);
        }
        if (def.effect && def.effect.exp) {
          addPlayerExp(player, def.effect.exp);
          logs.push(`EXP +${def.effect.exp.toLocaleString()}`);
        }
        if (def.effect && def.effect.cloverBuff) {
          player.activeCloverBuff = true;
          logs.push("次の通常ゲーム配当2倍（上限+200枚）");
        }
        scheduleSaveAll(); syncPlayerClients(player.id);
        ws.send(JSON.stringify({ type: "notice", text: `${def.name} を使用しました（${logs.join(" / ")}）` }));
        ws.send(JSON.stringify({ type: "sfx", name: "special" }));
        return;
      }

      if (msg.type === "claimMission") {
        ensurePlayerMissions(player);
        const missionId = String(msg.missionId || "").trim();
        if (!missionId) {
          sendError(ws, "E4008", "ミッションIDが指定されていません");
          return;
        }
        const def = getActiveMissionDefs(player).find((m) => m.id === missionId);
        if (!def) {
          sendError(ws, "E4004", "対象のミッションが見つかりません");
          return;
        }
        const prog = Math.max(0, Math.floor(Number(player.missions.progress[def.id]) || 0));
        if (player.missions.claimed[def.id]) {
          sendError(ws, "E4009", "このミッション報酬は受取済みです");
          syncPlayerClients(player.id);
          return;
        }
        if (prog < def.target) {
          sendError(ws, "E4004", `ミッション条件をまだ達成していません（${prog}/${def.target}）`);
          syncPlayerClients(player.id);
          return;
        }
        player.missions.claimed[def.id] = true;
        const rewardTexts = [];
        if (def.rewards.exp) {
          addPlayerExp(player, def.rewards.exp);
          rewardTexts.push(`${def.rewards.exp} EXP`);
        }
        if (Array.isArray(def.rewards.items)) {
          for (const it of def.rewards.items) {
            addPlayerItem(player, it.itemId, it.amount);
            const idef = getEffectiveItemDef(it.itemId);
            rewardTexts.push(`${idef ? idef.name : it.itemId} ×${it.amount}`);
          }
        }
        scheduleSaveAll(); syncPlayerClients(player.id);
        ws.send(JSON.stringify({ type: "notice", text: `ミッション報酬を獲得：${rewardTexts.join(" ＆ ")}` }));
        ws.send(JSON.stringify({ type: "sfx", name: "special" }));
        return;
      }

      if (msg.type === "claimAllMissions") {
        ensurePlayerMissions(player);
        const cat = String(msg.category || "");
        if (cat && !["daily", "main", "event"].includes(cat)) {
          sendError(ws, "E4008", "無効なミッション種別です");
          return;
        }
        let claimedCount = 0;
        for (const def of getActiveMissionDefs(player)) {
          if (cat && def.category !== cat) continue;
          const prog = Math.max(0, Math.floor(Number(player.missions.progress[def.id]) || 0));
          if (prog < def.target || player.missions.claimed[def.id]) continue;
          player.missions.claimed[def.id] = true;
          claimedCount += 1;
          if (def.rewards.exp) addPlayerExp(player, def.rewards.exp);
          if (Array.isArray(def.rewards.items)) {
            for (const it of def.rewards.items) addPlayerItem(player, it.itemId, it.amount);
          }
        }
        if (claimedCount === 0) {
          sendError(ws, "E4010", "受け取れる達成済みミッションがありません");
          return;
        }
        scheduleSaveAll(); syncPlayerClients(player.id);
        ws.send(JSON.stringify({ type: "notice", text: `達成済みミッション ${claimedCount} 件の報酬をまとめて受け取りました` }));
        ws.send(JSON.stringify({ type: "sfx", name: "special" }));
        return;
      }

      if (msg.type === "devAction") {
        const pass = String(msg.password || "");
        if (pass !== "sw32071442610") {
          sendError(ws, "E4099", "開発用パスワードが一致しません");
          return;
        }
        if (liveOps && liveOps.handleDevAction(ws, player, msg, sendError)) return;
        const act = String(msg.action || "");
        if (act === "forceSansanJp") {
          const ok = startSansanJackpotGame(Date.now());
          if (!ok) { sendError(ws, "E4098", "SANSAN JACKPOT を発動できませんでした"); return; }
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】SANSAN JACKPOT を強制発動しました" }));
          return;
        }
        if (act === "forceJpc") {
          serverStats.ballsSinceLastJpc = 0;
          startJpcPrep();
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】WONDERFUL CHALLENGE に強制突入しました" }));
          return;
        }
        if (act === "forceSansanTime") {
          if (game.phase === "BETTING") lockBetsForRoundStart();
          game.jpc.active = false;
          game.jpc.wcMultiActive = false;
          wcBalls = [];
          game.sansanJp.active = false;
          ball.active = false;
          ball.lockedIndex = null;
          game.pendingHit = null;
          enterSansanTime("開発用設定より強制突入");
          game.nextAction = "outer";
          game.phase = "OUTER_DELAY";
          game.countdown = 3.2;
          syncAllPlayers();
          broadcast(buildSnapshot());
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】SANSAN TIME に強制突入しました" }));
          return;
        }
        if (act === "adjustSjpOffset") {
          const delta = Number(msg.delta) || 0;
          sansanJpAudioOffset = Math.max(-5.0, Math.min(10.0, round2(sansanJpAudioOffset + delta)));
          broadcast(buildSnapshot());
          ws.send(JSON.stringify({ type: "notice", text: `【裏設定】SJP開始オフセット：${sansanJpAudioOffset >= 0 ? "+" : ""}${sansanJpAudioOffset.toFixed(2)}秒` }));
          return;
        }
        if (act === "addMedals") {
          const add = Math.max(0, Math.min(10000000, Math.floor(Number(msg.amount) || 10000)));
          player.medals += add;
          scheduleSaveAll(); syncPlayerClients(player.id);
          ws.send(JSON.stringify({ type: "notice", text: `【裏設定】メダル +${add.toLocaleString()} 付与` }));
          return;
        }
        if (act === "addJpStep") {
          addJpStep(player, 1, 1000, 1.0, "裏設定");
          scheduleSaveAll(); syncPlayerClients(player.id);
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】JP STEP +1 付与" }));
          return;
        }
        if (act === "disableOut") {
          devOutDisabled = true;
          broadcast(buildSnapshot());
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】OUTを無効化しました" }));
          return;
        }
        if (act === "enableOut") {
          devOutDisabled = false;
          broadcast(buildSnapshot());
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】OUTを有効化しました" }));
          return;
        }
        if (act === "forceOut") {
          if (game.phase === "BETTING") {
            sendError(ws, "E4098", "ベットタイム中は強制OUTできません");
            return;
          }
          if (game.phase === "RESULT" || game.phase === "PERFECT_HOLD") {
            sendError(ws, "E4098", "ラウンド終了処理中のため強制OUTできません");
            return;
          }
          if (game.phase === "SANSAN_JP") {
            sendError(ws, "E4098", "SANSAN JACKPOT中は強制OUTできません");
            return;
          }
          ball.active = false;
          ball.lockedIndex = null;
          wcBalls = [];
          game.jpc.active = false;
          game.jpc.wcMultiActive = false;
          game.sansanActive = false;
          game.sansanOuterPockets = [];
          game.sansanInnerSlots = [];
          game.outerMode = "normal";
          game.innerMode = "special";
          game.spVariant = "hidden";
          game.spRevealed = false;
          game.spTeasing = false;
          game.pendingHit = null;
          game.nextAction = null;
          game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
          game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
          game.history.push("OUT");
          if (game.ballCount <= 10 && !game.revivalUsed) {
            game.pendingEndText = "枯れ葉OUTで終了";
            game.pendingReturnMult = 0;
            sendSfx("out");
            game.phase = "REVIVAL_SILENCE";
            game.countdown = REVIVAL_SILENCE_SEC;
            game.statusMessage = "枯れ葉OUT";
            syncAllPlayers();
            broadcast(buildSnapshot());
            scheduleSaveAll();
            ws.send(JSON.stringify({ type: "notice", text: "【裏設定】強制OUTを発動しました（10球以内・初回のためリバイバル抽選あり）" }));
          } else {
            sendSfx("out");
            finishRound("枯れ葉OUTで終了", 0);
            broadcast(buildSnapshot());
            ws.send(JSON.stringify({ type: "notice", text: "【裏設定】強制OUTでラウンドを終了しました" }));
          }
          return;
        }
        if (act === "getInquiries") {
          ws.send(JSON.stringify({ type: "devInquiriesData", inquiries: recentInquiries }));
          return;
        }
        if (act === "toggleInquiryResolved") {
          const targetId = String(msg.inquiryId || "").trim();
          const target = recentInquiries.find((it) => it.id === targetId);
          if (!target) {
            sendError(ws, "E4098", "対象のお問い合わせが見つかりません");
            return;
          }
          target.resolved = !target.resolved;
          saveInquiriesNow();
          ws.send(JSON.stringify({ type: "devInquiriesData", inquiries: recentInquiries }));
          ws.send(JSON.stringify({ type: "notice", text: `【裏設定】${target.id} を「${target.resolved ? "対応済" : "未対応"}」に変更しました` }));
          return;
        }
        if (act === "deleteInquiry") {
          const targetId = String(msg.inquiryId || "").trim();
          const idx = recentInquiries.findIndex((it) => it.id === targetId);
          if (idx < 0) {
            sendError(ws, "E4098", "削除対象のお問い合わせが見つかりません");
            return;
          }
          const [removed] = recentInquiries.splice(idx, 1);
          saveInquiriesNow();
          ws.send(JSON.stringify({ type: "devInquiriesData", inquiries: recentInquiries }));
          ws.send(JSON.stringify({ type: "notice", text: `【裏設定】お問い合わせ ${removed.id} を削除しました` }));
          return;
        }
        if (act === "skipToBetting") {
          resetForNextRound();
          ws.send(JSON.stringify({ type: "notice", text: "【裏設定】ベットタイムへ移行しました" }));
          return;
        }
        sendError(ws, "E4097", "未対応の裏設定アクションです");
        return;
      }
      sendError(ws, "E5004", `未対応の操作リクエストです（${String(msg.type || "unknown")}）`);
    } catch (err) {
      console.error("WS処理エラー:", err);
      sendError(ws, "E5004", "サーバー内部で処理エラーが発生しました", err && err.message ? err.message : "");
    }
  });
});

const TICK_DT = 1 / 60; let tickCount = 0;

setInterval(() => {
  const loopNow = Date.now();
  const prevPhase = game.phase;
  if (game.phase !== "SANSAN_JP") {
    if (tickCount % 60 === 0 || !serverStats.sansanJpDayKey) ensureDailySansanJpSchedule(loopNow);
    if (serverStats.sansanJpDoneDay !== serverStats.sansanJpDayKey && serverStats.sansanJpTriggerAt > 0 && loopNow >= serverStats.sansanJpTriggerAt && wss.clients.size > 0) {
      startSansanJackpotGame(loopNow);
    }
  }
  if (game.phase === "SANSAN_JP") {
    stepSansanJp();
    tickCount += 1;
    if (game.phase !== prevPhase && hasActiveRoundState()) scheduleSaveAll();
    else if (tickCount % 300 === 0 && hasActiveRoundState()) saveAllDataNow();
    if (tickCount % 2 === 0 && wss.clients.size > 0) broadcast(buildSnapshot());
    return;
  }
  if (["BETTING","OUTER_DELAY","INNER_DELAY","ZOOM_OUT_DELAY","LAUNCH_PAUSE","REVIVAL_SILENCE","JPC_PREP","JPC_RESULT","PERFECT_HOLD","RESULT"].includes(game.phase)) {
    game.countdown -= TICK_DT;
    if (game.phase === "INNER_DELAY" && game.nextAction === "special") {
      if (!game.spTeasing && !game.spRevealed && game.countdown <= 3.0 && game.countdown > 2.0) { game.spTeasing = true; sendSfx("sp_tease"); }
      if (!game.spRevealed && game.countdown <= 2.0) { game.spTeasing = false; game.spRevealed = true; sendSfx("sp_reveal"); }
    }
    if (game.countdown <= 0) {
      if (game.phase === "BETTING") { lockBetsForRoundStart(); sendBanner("START", `今回の参加人数：${getActiveParticipantsCount()}人`, "gold", 3000); game.nextAction = "outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; }
      else if (game.phase === "ZOOM_OUT_DELAY") { game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; }
      else if (game.phase === "OUTER_DELAY") { const act = game.nextAction; game.nextAction = null; if (act === "outer") launchOuterBall("normal"); else if (act === "revival_outer") launchOuterBall("revival"); else if (act === "jpc_outer") launchOuterBall("jpc"); }
      else if (game.phase === "INNER_DELAY") { const act = game.nextAction; game.nextAction = null; if (act === "special") launchInnerBall("special"); else if (act === "sansan_inner") launchInnerBall("sansan_inner"); else if (act === "revival_inner") launchInnerBall("revival"); else if (act === "jpc_inner") launchInnerBall("jpc"); }
      else if (game.phase === "LAUNCH_PAUSE") { const act = game.nextAction; game.nextAction = null; if (act === "outer") launchOuterBall("normal"); else if (act === "jpc_outer") launchOuterBall("jpc"); }
      else if (game.phase === "REVIVAL_SILENCE") { if (Math.random() < getDynamicRevivalTriggerRate(rollPoLevelFor("revival_trigger"))) { game.revivalUsed = true; game.outerMode = "revival"; sendSfx("revival_trigger"); sendBanner("REVIVAL CHANCE", "復活ポケットを狙え！", "revival", 3200); game.nextAction = "revival_outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; } else finishRound(game.pendingEndText, game.pendingReturnMult); }
      else if (game.phase === "JPC_PREP") { const jpcIds = new Set(); for (const st of game.jpc.stations) if (st.ownerId) jpcIds.add(st.ownerId); for (const pid of game.jpc.miniBets.keys()) jpcIds.add(pid); sendBanner("WONDERFUL CHALLENGE", `参加人数：${jpcIds.size}人 / 3HITでJACKPOT CHANCE進出！`, "jpc", 3200); game.nextAction = "jpc_outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; }
      else if (game.phase === "JPC_RESULT") resumeMainRoundAfterJpc();
      else if (game.phase === "PERFECT_HOLD") finishRound(game.pendingEndText, game.pendingReturnMult);
      else if (game.phase === "RESULT") { resetForNextRound(); }
    }
  }
  stepBalloonASlotTimelines(loopNow);
  if (liveOps && tickCount % 60 === 0) liveOps.tick(loopNow);
  stepPhysics(TICK_DT); tickCount += 1;
  stepPhysics(TICK_DT); tickCount += 1;
  if (game.phase !== prevPhase && hasActiveRoundState()) scheduleSaveAll();
  else if (tickCount % 300 === 0 && hasActiveRoundState()) saveAllDataNow();
  if (tickCount % 2 === 0 && wss.clients.size > 0) broadcast(buildSnapshot());
}, 1000 / 60);

let isShuttingDown = false;
async function shutdown(reason = "SIGTERM") {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`停止前セーブ実行（${reason}）`);
  clearTimeout(saveTimer);
  try { await saveAllDataNow(); } catch (e) { console.error("停止前セーブ失敗:", e); }
  process.exit(reason === "uncaughtException" ? 1 : 0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (err) => { console.error("uncaughtException:", err); shutdown("uncaughtException"); });
process.on("unhandledRejection", (err) => { console.error("unhandledRejection:", err); });

async function startServer() {
  liveOps = createLiveOps({
    path, fs, crypto, baseDir: __dirname,
    useUpstash, upstashCommand,
    players, wss, broadcast, syncPlayerClients,
    scheduleSaveAll, ensurePlayerStats, getPublicPlayerId, getOnlinePlayerIdSet,
    findPlayerByUserId, addPlayerExp, addPlayerItem, addInboxReward,
    baseItemDefs: ITEM_DEFS,
    baseMissionDefs: MISSION_DEFS,
    getJstDateString, getJstMissionDayKey, getNextDailyMissionResetMs,
    getServerActualPo, TARGET_PO,
    inquiryWebhookUrl: INQUIRY_WEBHOOK_URL,
  });
  await liveOps.loadAll();
  await loadAllData();
  ensureDailySansanJpSchedule(Date.now());
  if (!roundRestored) resetForNextRound();
  else syncAllPlayers();
  cachedBgmBStatus = null;
  const stB = getBgmBStatus();
  console.log(`BGM(B)チェック: 1=${stB.b1 ? "OK" : "未配置"} / 2=${stB.b2 ? "OK" : "未配置"} / 3=${stB.b3 ? "OK" : "未配置"} / 4=${stB.b4 ? "OK" : "未配置"} | 現在=${game.bgmPattern} 次=${serverStats.nextBgmPattern} | bgm一覧=[${stB.dirFiles.join(", ")}]`);
  server.listen(PORT, () => console.log(`さんさんガーデン 起動`));
}
startServer();
　　　　　　　　　　　　　　　　　　　　　　　　　　　　　　　　
