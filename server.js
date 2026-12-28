const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const esbuild = require("esbuild");

const PORT = process.env.PORT || 3000;
const CONFIG_PATH = path.join(__dirname, "config.json");
const DATA_PATH = path.join(__dirname, "players_data.json");
const STATS_PATH = path.join(__dirname, "server_stats.json");
const ACTIVE_ROUND_PATH = path.join(__dirname, "active_round.json");
const BGM_DIR = path.join(__dirname, "bgm");
const UPSTASH_PLAYERS_KEY = "sansan_garden_players_net_v1";
const UPSTASH_STATS_KEY = "sansan_garden_server_v3";
const UPSTASH_ACTIVE_ROUND_KEY = "sansan_garden_active_round_v1";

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
    return new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date());
  } catch (e) {
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  }
}

const app = express();
app.use(express.json());
app.use("/bgm", express.static(BGM_DIR));
app.use("/.proxy/bgm", express.static(BGM_DIR));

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
  console.log("✨ Three.js 3Dバンドル準備完了");
} catch (e) {
  console.warn("⚠️ Three.js 未インストールのため2Dフォールバックで動作します:", e.message);
}

app.get(["/", "/.proxy", "/.proxy/"], (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get(["/discord-sdk.js", "/.proxy/discord-sdk.js"], (req, res) => res.type("application/javascript").send(discordSdkBundle));
app.get(["/three.js", "/.proxy/three.js"], (req, res) => res.type("application/javascript").send(threeBundle));
app.get(["/wheel3d.js", "/.proxy/wheel3d.js"], (req, res) => res.sendFile(path.join(__dirname, "wheel3d.js")));

const pendingAuth = new Map();
app.post(["/api/token", "/.proxy/api/token"], async (req, res) => {
  const code = req.body && req.body.code;
  if (!code) return res.status(400).json({ error: "認証コードがありません" });
  const { DISCORD_CLIENT_ID: clientId, DISCORD_CLIENT_SECRET: clientSecret } = discordConfig;
  if (!clientId || !clientSecret || clientSecret.includes("ここに")) {
    return res.status(500).json({ error: "DISCORD_CLIENT_ID / SECRET が未設定です" });
  }
  try {
    const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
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
  } catch (err) {
    res.status(500).json({ error: "Discord通信エラー" });
  }
});

// --- ゲーム定数 ---
const BETTING_SEC = 30.0;
const JPC_PREP_SEC = 33.0;
const JPC_RESULT_SEC = 25.0;
const PERFECT_HOLD_SEC = 30.0;
const RESULT_SEC = 13.0;
const HIT_FLASH_SEC = 5.0;
const INNER_DELAY_SEC = 5.0;
const OUTER_DELAY_SEC = 5.0;
const ZOOM_OUT_SEC = 0.9;
const REVIVAL_SILENCE_SEC = 5.0;
const LAUNCH_PAUSE_SEC = 0.65;

const MAX_BALLS = 50;
const INITIAL_MEDALS = 1000;
const MIN_BET = 10;
const MAX_BET = 1000;
const ALLOWED_ADD_BETS = [10, 100, 1000];
const RECOVERY_THRESHOLD = 100;
const RECOVERY_AMOUNT = 10;
const RECOVERY_INTERVAL_MS = 30000;

const MAX_JP_STEPS = 10;
const JPC_ENTRY_STEPS = 5;
const BINGO_DOUBLE_OPEN_RATE = 0.18;
const PO_WINDOW_CAP = 30000;
const MAX_CHAT_HISTORY = 50;

// --- SANSAN JACKPOT（動画コンマ1秒刻み完全同期タイムテーブル・全15回転固定） ---
const SANSAN_JP_START = 1000;
const SANSAN_JP_MAX = 99999;
const SANSAN_JP_REELS = 5;
const SANSAN_JP_WINNER_HOLD_SEC = 12.0;

const SANSAN_JP_TIMELINE = [
  // 前半（1〜10回目）
  { spin: 1,  start: 6.2,  stops: [7.7,  8.4,  9.0,  9.4,  9.7] },
  { spin: 2,  start: 12.1, stops: [13.6, 14.3, 14.9, 15.3, 15.6] },
  { spin: 3,  start: 18.0, stops: [19.5, 20.2, 20.9, 21.2, 21.6] },
  { spin: 4,  start: 23.9, stops: [25.4, 26.2, 26.8, 27.1, 27.5] },
  { spin: 5,  start: 29.9, stops: [31.4, 32.1, 32.7, 33.1, 33.4] },
  { spin: 6,  start: 35.8, stops: [37.3, 38.0, 38.6, 39.0, 39.3] },
  { spin: 7,  start: 41.7, stops: [43.2, 44.0, 44.6, 44.9, 45.3] },
  { spin: 8,  start: 47.7, stops: [49.1, 49.9, 50.5, 50.8, 51.2] },
  { spin: 9,  start: 53.6, stops: [55.1, 55.8, 56.4, 56.8, 57.1] },
  { spin: 10, start: 59.5, stops: [61.0, 61.7, 62.3, 62.7, 63.0] },
  // 間奏ビルドアップ（63.0〜68.3）を経て後半（11〜15回目）
  { spin: 11, start: 68.3, stops: [69.8, 70.5, 71.0, 71.4, 71.8] },
  { spin: 12, start: 74.2, stops: [75.7, 76.4, 77.0, 77.4, 77.7] },
  { spin: 13, start: 80.1, stops: [81.6, 82.3, 82.9, 83.3, 83.7] },
  { spin: 14, start: 86.1, stops: [87.5, 88.3, 88.9, 89.2, 89.6] },
  { spin: 15, start: 92.0, stops: [93.5, 94.2, 94.8, 95.2, 95.5] },
];
const SANSAN_JP_TOTAL_SPINS = SANSAN_JP_TIMELINE.length;

// 7段階のメダル抽選テーブル（最上位Tier7は100枚のみ）
const SANSAN_JP_TIERS = [
  { tier: 1, weight: 0.450, probs: [{ v: 1, p: 0.85 }, { v: 5, p: 0.13 }, { v: 10, p: 0.02 }, { v: 50, p: 0.00 }, { v: 100, p: 0.00 }] },
  { tier: 2, weight: 0.250, probs: [{ v: 1, p: 0.65 }, { v: 5, p: 0.27 }, { v: 10, p: 0.08 }, { v: 50, p: 0.00 }, { v: 100, p: 0.00 }] },
  { tier: 3, weight: 0.140, probs: [{ v: 1, p: 0.45 }, { v: 5, p: 0.35 }, { v: 10, p: 0.18 }, { v: 50, p: 0.02 }, { v: 100, p: 0.00 }] },
  { tier: 4, weight: 0.080, probs: [{ v: 1, p: 0.25 }, { v: 5, p: 0.35 }, { v: 10, p: 0.30 }, { v: 50, p: 0.09 }, { v: 100, p: 0.01 }] },
  { tier: 5, weight: 0.045, probs: [{ v: 1, p: 0.10 }, { v: 5, p: 0.20 }, { v: 10, p: 0.40 }, { v: 50, p: 0.24 }, { v: 100, p: 0.06 }] },
  { tier: 6, weight: 0.025, probs: [{ v: 1, p: 0.00 }, { v: 5, p: 0.10 }, { v: 10, p: 0.30 }, { v: 50, p: 0.40 }, { v: 100, p: 0.20 }] },
  { tier: 7, weight: 0.010, probs: [{ v: 1, p: 0.00 }, { v: 5, p: 0.00 }, { v: 10, p: 0.00 }, { v: 50, p: 0.00 }, { v: 100, p: 1.00 }] },
];

function pickSansanJpTier() {
  const r = Math.random();
  let acc = 0;
  for (const t of SANSAN_JP_TIERS) {
    acc += t.weight;
    if (r < acc) return t.tier;
  }
  return 1;
}

function rollSansanJpMedal(tierNum) {
  const t = SANSAN_JP_TIERS.find((x) => x.tier === tierNum) || SANSAN_JP_TIERS[0];
  const r = Math.random();
  let acc = 0;
  for (const item of t.probs) {
    acc += item.p;
    if (r < acc) return item.v;
  }
  return t.probs[t.probs.length - 1].v;
}

const BALLOON_JP_COL_RATE = 0.06;
const BALLOON_PAIR_COL_RATE = 0.14;

const STEP_TARGETS = {
  balloonStockStage: 7,
  bingoStockCellsA: 17,
  bingoStockCellsB: 18,
  bingoLuckLinesA: 1,
  bingoLuckLinesB: 2,
  towerSingleStock: 8,
  towerSingleLuckCombo: 3,
  towerPairStockSum: 13,
  baccaratStockUpdates: 13,
  baccaratDrawStockBall: 31,
};

const JP_STEP_CONDITIONS = {
  balloon:  "⭐【方法1】St.7到達で+1 ／ 【方法2】JPバルーン破壊で+1（各1回/R）",
  bingo:    "⭐【方法1】17(A)/18(B)マス開放で+1 ／ 【方法2】⭐2個開放＆1(A)/2(B)LINEで+1（各1回/R）",
  tower:    "⭐【方法1】8段(ペア合算13段)で+1 ／ 【方法2】外周3連続(ペア1段)で+1（各1回/R）",
  baccarat: "⭐【方法1】13回更新(D:31球)で+1 ／ 【方法2】ファイブ成立orフォー以上勝利(D:両フル以上引分)で+1（各1回/R）",
};
const JP_STEP_DETAIL = {
  balloon:  { method1: "ステージ7到達で +1", method2: "JPバルーン破壊で +1" },
  bingo:    { method1: "FREE含み17(A)/18(B)マス開放で +1", method2: "⭐2個両方開放＆1(A)/2(B)LINE以上で +1" },
  tower:    { method1: "1色:8段到達 / ペア:2色合計13段で +1", method2: "1色:外周単色3連続 / ペア:直撃1段で +1" },
  baccarat: { method1: "P/B:13回更新 / D:31球到達で +1", method2: "P/B:ファイブ成立 or フォー以上勝利 / D:ファイブ or 両フル以上DRAWで +1" },
};

const SUITS = ["sun", "drop", "leaf", "flower"];
const SUIT_INFO = {
  sun:     { name: "太陽",             emoji: "☀️" },
  drop:    { name: "しずく",           emoji: "💧" },
  leaf:    { name: "わかば",           emoji: "🌿" },
  flower:  { name: "はなびら",         emoji: "🌸" },
  special: { name: "スペシャルタイム", emoji: "🌈" },
  out:     { name: "枯れ葉OUT",        emoji: "🍂" },
};

const TWO_SUIT_PAIRS = [
  { id: "sun_drop",    suits: ["sun", "drop"],     emoji: "☀️💧", label: "太陽＆しずく 同時HIT！",   color: "#2980b9" },
  { id: "sun_leaf",    suits: ["sun", "leaf"],     emoji: "☀️🌿", label: "太陽＆わかば 同時HIT！",   color: "#27ae60" },
  { id: "sun_flower",  suits: ["sun", "flower"],   emoji: "☀️🌸", label: "太陽＆はなびら 同時HIT！", color: "#c0392b" },
  { id: "drop_leaf",   suits: ["drop", "leaf"],    emoji: "💧🌿", label: "しずく＆わかば 同時HIT！", color: "#16a085" },
  { id: "drop_flower", suits: ["drop", "flower"],  emoji: "💧🌸", label: "しずく＆はなびら 同時HIT！", color: "#8e44ad" },
  { id: "leaf_flower", suits: ["leaf", "flower"],  emoji: "🌿🌸", label: "わかば＆はなびら 同時HIT！", color: "#e84393" },
];
const PAIR_IDS = TWO_SUIT_PAIRS.map((p) => p.id);
const PAIR_BY_ID = Object.fromEntries(TWO_SUIT_PAIRS.map((p) => [p.id, p]));

const SP_VARIANTS = {
  hidden: { id: "sp_hidden", emoji: "❓SP",   label: "SP枠",                      color: "#d4a64a" },
  mult10: { id: "sp_m10",    multAdd: 0.1,   emoji: "+10%",   label: "配当 +10% UP！",            color: "#d35400" },
  mult50: { id: "sp_m50",    multAdd: 0.5,   emoji: "+50%",   label: "配当 +50% 大UP！",          color: "#f39c12" },
  jpc:    { id: "sp_jpc",    isJpc: true,    emoji: "🌟JPC",  label: "🌟 JP Chance 突入！！",     color: "#ff5e57" },
  sansan: { id: "sp_sansan", isSansan: true, emoji: "🌻SS",   label: "🌻 SANSAN TIME 突入！！",   color: "#f7b731" },
};

const OUTER_PATTERNS = [
  { name: "配列A", pockets: ["sun","drop","leaf","flower","special","sun","drop","leaf","flower","out","sun","drop","leaf","flower","special","sun","drop","leaf","flower","out"] },
  { name: "配列B", pockets: ["sun","sun","drop","drop","special","leaf","leaf","flower","flower","out","sun","drop","leaf","flower","special","flower","leaf","drop","sun","out"] },
  { name: "配列C", pockets: ["out","special","sun","leaf","drop","flower","sun","flower","drop","leaf","special","out","flower","sun","leaf","drop","flower","drop","sun","leaf"] },
];

const REVIVAL_OUTER_POCKETS = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "rev_ok" : "rev_ng"));
const JPC_OUTER_POCKETS = [1,2,3,4,5,6,7,8,9,10,1,2,3,4,5,6,7,8,9,10].map((n) => `st_${n}`);

const JPC_INNER_POCKETS = [
  { id: "jp2x", isJp: true,  jpMult: 2, emoji: "👑JP×2", color: "#ff9f43" },
  { id: "m1",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "jp1",  isJp: true,  jpMult: 1, emoji: "👑JP",   color: "#f1c40f" },
  { id: "m2",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "m3",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "jp2",  isJp: true,  jpMult: 1, emoji: "👑JP",   color: "#f1c40f" },
  { id: "m4",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
];

const RC_ITEM = {
  p100: { multAdd: 1.0, emoji: "+100%", label: "復活＆配当 +100% 大UP！！", color: "#f1c40f" },
  p50:  { multAdd: 0.5, emoji: "+50%",  label: "復活＆配当 +50% UP！",      color: "#e67e22" },
  p10:  { multAdd: 0.1, emoji: "+10%",  label: "復活＆配当 +10% UP！",      color: "#16a085" },
  miss: { multAdd: 0.0, emoji: "MISS",  label: "上乗せなし（復活再開！）",   color: "#576574" },
};
const REVIVAL_CONTINUE_PATTERNS = [
  ["p100","p10","miss","p50","p10","miss","p10","miss"],
  ["p100","p50","p10","miss","p50","p10","miss","miss"],
  ["p100","miss","p10","p50","miss","p10","p10","miss"],
  ["p50","p100","miss","p10","miss","p50","miss","p10"],
].map((arr, pIdx) => arr.map((k, i) => ({ id: `rc_${pIdx}_${i}`, ...RC_ITEM[k] })));

const RR_ITEM = {
  r20:  { retMult: 2.0, emoji: "×2.0", label: "BETの2.0倍 返還！！", color: "#f1c40f" },
  r10:  { retMult: 1.0, emoji: "×1.0", label: "BETの1.0倍 返還！",   color: "#2ecc71" },
  r05:  { retMult: 0.5, emoji: "×0.5", label: "BETの0.5倍 返還！",   color: "#3498db" },
  miss: { retMult: 0.0, emoji: "MISS", label: "返還なし（MISS）",    color: "#576574" },
};
const REVIVAL_RETURN_PATTERNS = [
  ["r20","r05","miss","r10","r05","miss","r10","r05"],
  ["r20","r10","r05","miss","r10","r05","miss","miss"],
  ["r20","miss","r10","r05","miss","r10","r05","r05"],
  ["r10","r20","miss","r05","r05","r10","miss","miss"],
].map((arr, pIdx) => arr.map((k, i) => ({ id: `rr_${pIdx}_${i}`, ...RR_ITEM[k] })));

function rollTowerOddsUp() {
  const r = Math.random();
  if (r < 0.45) return 0.10;
  if (r < 0.75) return 0.20;
  if (r < 0.90) return 0.30;
  if (r < 0.98) return 0.50;
  return 1.00;
}

function calcTowerSingleRate(steps) {
  const t = [0, 0.05, 0.15, 0.30, 0.55, 0.80, 1.10, 1.45, 1.85, 2.35, 2.90];
  return steps < t.length ? t[steps] : round2(2.90 + (steps - 10) * 0.60);
}
function calcTowerPairRate(steps) {
  const t = [0, 2.5, 9.0, 25.0, 58.0];
  return steps < t.length ? t[steps] : round2(58.0 + (steps - 4) * 38.0);
}
const BINGO_RATE_TABLE_A = [0, 1.0, 2.0, 3.5, 6.0, 9.5, 14.5, 21.0, 29.0, 39.0, 52.0, 70.0, 95.0];
const BINGO_RATE_TABLE_B = [0, 0.5, 1.0, 2.0, 3.5, 5.5, 8.0, 11.5, 16.0, 22.0, 30.0, 42.0, 60.0];
function calcBingoLineRate(lines, type = "A") {
  const tbl = type === "B" ? BINGO_RATE_TABLE_B : BINGO_RATE_TABLE_A;
  return tbl[Math.max(0, Math.min(12, lines))];
}

const BINGO_SUIT_RANGES = { sun: { min: 1, max: 14 }, drop: { min: 15, max: 28 }, leaf: { min: 29, max: 42 }, flower: { min: 43, max: 55 } };
const getBingoNumSuit = (n) => (n <= 14 ? "sun" : n <= 28 ? "drop" : n <= 42 ? "leaf" : "flower");
const BINGO_LINES = [
  [0,1,2,3,4],[5,6,7,8,9],[10,11,12,13,14],[15,16,17,18,19],[20,21,22,23,24],
  [0,5,10,15,20],[1,6,11,16,21],[2,7,12,17,22],[3,8,13,18,23],[4,9,14,19,24],
  [0,6,12,18,24],[4,8,12,16,20],
];

const CX = 240, CY = 240;
const R_OUTER_WALL = 224, R_OUTER_POCKET_RING = 152, OUTER_POCKET_R = 16.5, R_MID_WALL = 114;
const R_INNER_WALL = 104, R_INNER_POCKET_RING = 58, INNER_POCKET_R = 15.0, R_HUB = 22, BALL_R = 9;
const OUTER_OMEGA = 0.013;
const INNER_OMEGA = -0.020;
const COLLECTION_ANGLE = Math.PI / 2;

function pickBallStickDuration() {
  const r = Math.random();
  if (r < 0.28) return 5.0 + Math.random() * 4.5;
  if (r < 0.68) return 9.5 + Math.random() * 6.0;
  if (r < 0.88) return 15.5 + Math.random() * 7.5;
  return 23.0 + Math.random() * 7.0;
}

const players = new Map();
const stationSeats = new Map();
const chatHistory = [];
const serverStats = {
  recentIn: 0, recentOut: 0, ballsSinceLastJpc: 0,
  sansanJpPool: SANSAN_JP_START, sansanJpCarry: 0,
};
let nextSansanJpAt = Date.now() + (6 + Math.random() * 8) * 60 * 1000;
let guestCounter = 1, saveTimer = null, isSaving = false, savePending = false;

function pushSystemChat(text) {
  const entry = {
    id: `sys_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    playerId: "system",
    stationNo: "★",
    name: "システム",
    text,
    time: getJstTimeString(),
  };
  chatHistory.push(entry);
  if (chatHistory.length > MAX_CHAT_HISTORY) chatHistory.shift();
  broadcast({ type: "chatMessage", message: entry });
}

function addSansanJpContribution(medalsBet) {
  const amt = Math.max(0, Math.floor(Number(medalsBet) || 0));
  if (amt <= 0) return;
  const total = (serverStats.sansanJpCarry || 0) + amt;
  const add = Math.floor(total / 10);
  serverStats.sansanJpCarry = total % 10;
  if (add > 0) serverStats.sansanJpPool = Math.min(SANSAN_JP_MAX, (serverStats.sansanJpPool || SANSAN_JP_START) + add);
}

function recordPoStat(inDelta, outDelta) {
  if (inDelta > 0) serverStats.recentIn += inDelta;
  if (outDelta > 0) serverStats.recentOut += outDelta;
  if (serverStats.recentIn > PO_WINDOW_CAP) {
    const ratio = PO_WINDOW_CAP / serverStats.recentIn;
    serverStats.recentIn = Math.round(serverStats.recentIn * ratio);
    serverStats.recentOut = Math.round(serverStats.recentOut * ratio);
  }
}

function assignStationToPlayer(playerId) {
  for (const [stNo, pid] of stationSeats.entries()) if (pid === playerId) return stNo;
  const freeSeats = [];
  for (let i = 1; i <= 10; i++) if (!stationSeats.has(i)) freeSeats.push(i);
  if (freeSeats.length > 0) {
    const picked = freeSeats[Math.floor(Math.random() * freeSeats.length)];
    stationSeats.set(picked, playerId);
    return picked;
  }
  return Math.floor(Math.random() * 10) + 1;
}

function releaseStationIfDisconnected(playerId) {
  for (const c of wss.clients) if (c.readyState === 1 && c.playerId === playerId) return;
  for (const [stNo, pid] of stationSeats.entries()) if (pid === playerId) stationSeats.delete(stNo);
}

function restorePlayersFromObject(raw) {
  let count = 0;
  if (raw && typeof raw === "object") {
    for (const [id, d] of Object.entries(raw)) {
      if (d && typeof d.medals === "number") {
        const steps = Math.max(0, Math.min(MAX_JP_STEPS, Math.floor(Number(d.jpSteps) || 0)));
        players.set(id, {
          id, name: String(d.name || "プレイヤー").slice(0, 12),
          medals: Math.max(0, Math.floor(d.medals)),
          isDiscord: Boolean(d.isDiscord),
          jpSteps: steps,
          jpValue: steps > 0 ? Math.max(0, Math.floor(Number(d.jpValue) || 0)) : 0,
          pendingCompensation: Math.max(0, Math.floor(Number(d.pendingCompensation) || 0)),
          stationNo: null,
          bingoType: d.bingoType === "B" ? "B" : "A",
          balloonType: d.balloonType === "B" ? "B" : "A",
          lastRoundBets: d.lastRoundBets && typeof d.lastRoundBets === "object" ? d.lastRoundBets : null,
          jpcEnteredThisRound: false,
        });
        count++;
      }
    }
  }
  guestCounter = count + 1;
  return count;
}

function restoreStatsFromObject(raw) {
  if (!raw || typeof raw !== "object") return;
  if (typeof raw.recentIn === "number") serverStats.recentIn = Math.max(0, Math.min(PO_WINDOW_CAP, raw.recentIn));
  if (typeof raw.recentOut === "number") serverStats.recentOut = Math.max(0, raw.recentOut);
  if (typeof raw.ballsSinceLastJpc === "number") serverStats.ballsSinceLastJpc = Math.max(0, Math.floor(raw.ballsSinceLastJpc));
  if (typeof raw.sansanJpPool === "number") serverStats.sansanJpPool = Math.max(SANSAN_JP_START, Math.min(SANSAN_JP_MAX, Math.floor(raw.sansanJpPool)));
  if (typeof raw.sansanJpCarry === "number") serverStats.sansanJpCarry = Math.max(0, Math.floor(raw.sansanJpCarry) % 10);
}

function serializeActiveRound() {
  if (!game.betsLocked || game.bets.size === 0 || game.phase === "BETTING" || game.phase === "RESULT") return null;
  const betsObj = {}; for (const [pid, rec] of game.bets.entries()) betsObj[pid] = rec;
  const cardsObj = {}; for (const [pid, card] of game.bingoCards.entries()) cardsObj[pid] = card;
  return {
    ballCount: game.ballCount, bonusMult: game.bonusMult, towerOddsMult: game.towerOddsMult,
    suitHits: game.suitHits, pairHits: game.pairHits, towerSuitStreaks: game.towerSuitStreaks,
    balloon: game.balloon, bingoCalled: game.bingoCalled, bingoNextNums: game.bingoNextNums,
    baccarat: game.baccarat, bets: betsObj, bingoCards: cardsObj,
  };
}

async function persistActiveRound(snapshotObj) {
  if (useUpstash) {
    try {
      if (snapshotObj) await upstashCommand(["SET", UPSTASH_ACTIVE_ROUND_KEY, JSON.stringify(snapshotObj)]);
      else await upstashCommand(["DEL", UPSTASH_ACTIVE_ROUND_KEY]);
    } catch (e) {}
  } else {
    try {
      if (snapshotObj) fs.writeFileSync(ACTIVE_ROUND_PATH, JSON.stringify(snapshotObj), "utf8");
      else if (fs.existsSync(ACTIVE_ROUND_PATH)) fs.unlinkSync(ACTIVE_ROUND_PATH);
    } catch (e) {}
  }
}

function simulateInterruptedRound(saved) {
  if (!saved || !saved.bets || typeof saved.bets !== "object") return 0;
  let ballCount = saved.ballCount || 0, bonusMult = saved.bonusMult || 1.0, towerOddsMult = saved.towerOddsMult || 1.0;
  const suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0, ...(saved.suitHits || {}) };
  const pairHits = { ...(saved.pairHits || {}) };
  const streaks = { sun: 0, drop: 0, leaf: 0, flower: 0, ...(saved.towerSuitStreaks || {}) };
  const balloon = saved.balloon || { stage: 1, totalRateA: 0, totalRateB: 0, current: createBalloonLayer(1), next: createBalloonLayer(2) };
  const bingoCalled = Array.isArray(saved.bingoCalled) ? saved.bingoCalled.slice() : [];
  const bingoCards = saved.bingoCards || {};
  const bac = saved.baccarat || { playerCards: generatePokerHand(), bankerCards: generatePokerHand(), playerMult: 0.7, bankerMult: 0.7, drawMult: 1.1 };

  while (ballCount < MAX_BALLS) {
    ballCount += 1;
    const roll = Math.random();
    if (roll < 0.10) { if (ballCount >= 4) break; continue; }
    let hitSuits = [], hitPairId = null;
    if (roll < 0.20) {
      if (Math.random() < 0.85) { const pair = TWO_SUIT_PAIRS[Math.floor(Math.random() * TWO_SUIT_PAIRS.length)]; hitSuits = pair.suits; hitPairId = pair.id; }
      else { bonusMult = round2(bonusMult + (Math.random() < 0.5 ? 0.1 : 0.5)); continue; }
    } else hitSuits = [randomSuit()];

    for (const s of hitSuits) suitHits[s] = (suitHits[s] || 0) + 1;
    if (hitPairId) pairHits[hitPairId] = (pairHits[hitPairId] || 0) + 1;
    for (const s of SUITS) {
      if (hitSuits.includes(s)) { streaks[s] = (streaks[s] || 0) + 1; if (streaks[s] >= 3) towerOddsMult = round2(towerOddsMult + rollTowerOddsUp()); }
      else streaks[s] = 0;
    }

    if (balloon.current && balloon.current.slots) {
      for (const s of hitSuits) {
        const matching = balloon.current.slots.filter((sl) => !sl.popped && sl.hp > 0 && sl.suit === s);
        if (matching.length === 0 && balloon.next) upgradeBalloonNextLayer(balloon.next);
        else {
          let nextPop = false;
          for (const sl of matching) {
            sl.hp -= 1;
            if (sl.hp <= 0) {
              sl.popped = true;
              if (sl.role === "next") nextPop = true;
              else if (sl.role === "prize") { balloon.totalRateA = round2((balloon.totalRateA || 0) + sl.rateA); balloon.totalRateB = round2((balloon.totalRateB || 0) + sl.rateB); }
            }
          }
          if (nextPop && balloon.next) { balloon.current = balloon.next; balloon.stage = balloon.current.stage; balloon.next = createBalloonLayer(balloon.stage + 1); }
        }
      }
    }

    const drawn = [];
    for (const s of hitSuits) {
      const { min, max } = BINGO_SUIT_RANGES[s], cand = [];
      for (let n = min; n <= max; n++) if (!bingoCalled.includes(n)) cand.push(n);
      if (cand.length > 0) { const pick = cand[Math.floor(Math.random() * cand.length)]; bingoCalled.push(pick); drawn.push(pick); }
    }
    if (drawn.length > 0) {
      for (const card of Object.values(bingoCards)) {
        if (!card || !card.cells) continue;
        for (const c of card.cells) if (c.num > 0 && drawn.includes(c.num)) c.opened = true;
        card.lines = getWinningBingoLines(card.cells).length;
      }
    }

    bac.drawMult = Math.min(9.9, round1((bac.drawMult || 1.1) + 0.2));
    if (hitSuits.includes("sun") || hitSuits.includes("drop")) { bac.playerCards.shift(); bac.playerCards.push(randomSuit()); bac.playerHand = evaluatePokerHand(bac.playerCards); bac.playerMult = Math.min(9.9, round1((bac.playerMult || 0.7) + bac.playerHand.add)); }
    if (hitSuits.includes("leaf") || hitSuits.includes("flower")) { bac.bankerCards.shift(); bac.bankerCards.push(randomSuit()); bac.bankerHand = evaluatePokerHand(bac.bankerCards); bac.bankerMult = Math.min(9.9, round1((bac.bankerMult || 0.7) + bac.bankerHand.add)); }
  }

  const pRank = evaluatePokerHand(bac.playerCards).rank, bRank = evaluatePokerHand(bac.bankerCards).rank;
  const bacWinner = pRank > bRank ? "player" : bRank > pRank ? "banker" : "draw";

  let compensatedPlayers = 0;
  for (const [pid, rec] of Object.entries(saved.bets)) {
    const pl = players.get(pid); if (!pl || !rec) continue;
    let totalPay = 0;
    if (rec.balloon) totalPay += Math.floor(rec.balloon.bet * (rec.balloon.type === "B" ? (balloon.totalRateB || 0) : (balloon.totalRateA || 0)) * bonusMult);
    if (rec.bingo) totalPay += Math.floor(rec.bingo.bet * calcBingoLineRate(bingoCards[pid] ? bingoCards[pid].lines : 0, rec.bingo.type || "A") * bonusMult);
    if (rec.tower) {
      const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch), stp = isPair ? (pairHits[ch] || 0) : (suitHits[ch] || 0);
      totalPay += Math.floor(rec.tower.bet * (isPair ? calcTowerPairRate(stp) : calcTowerSingleRate(stp)) * towerOddsMult * bonusMult);
    }
    if (rec.baccarat && rec.baccarat.choice === bacWinner) totalPay += Math.floor(rec.baccarat.bet * (bacWinner === "player" ? bac.playerMult : bacWinner === "banker" ? bac.bankerMult : bac.drawMult) * bonusMult);
    if (totalPay > 0) { pl.medals += totalPay; pl.pendingCompensation = (pl.pendingCompensation || 0) + totalPay; compensatedPlayers++; }
  }
  return compensatedPlayers;
}

async function loadAllData() {
  let savedRound = null;
  if (useUpstash) {
    try {
      const pRes = await upstashCommand(["GET", UPSTASH_PLAYERS_KEY]);
      if (pRes) restorePlayersFromObject(typeof pRes === "string" ? JSON.parse(pRes) : pRes);
      const sRes = await upstashCommand(["GET", UPSTASH_STATS_KEY]);
      if (sRes) restoreStatsFromObject(typeof sRes === "string" ? JSON.parse(sRes) : sRes);
      const rRes = await upstashCommand(["GET", UPSTASH_ACTIVE_ROUND_KEY]);
      if (rRes) savedRound = typeof rRes === "string" ? JSON.parse(rRes) : rRes;
      console.log(`☁️ Upstash読込完了（回線データ ${players.size}件）`);
    } catch (e) { console.error("⚠️ Upstash読込エラー:", e.message); }
  } else {
    if (fs.existsSync(DATA_PATH)) try { restorePlayersFromObject(JSON.parse(fs.readFileSync(DATA_PATH, "utf8"))); } catch (e) {}
    if (fs.existsSync(STATS_PATH)) try { restoreStatsFromObject(JSON.parse(fs.readFileSync(STATS_PATH, "utf8"))); } catch (e) {}
    if (fs.existsSync(ACTIVE_ROUND_PATH)) try { savedRound = JSON.parse(fs.readFileSync(ACTIVE_ROUND_PATH, "utf8")); } catch (e) {}
  }

  if (savedRound) {
    const cnt = simulateInterruptedRound(savedRound);
    await persistActiveRound(null);
    await saveAllDataNow();
    console.log(`🛠️ サーバー停止前の進行中ゲームをシミュレーション補填完了（対象 ${cnt}名）`);
  }
}

async function saveAllDataNow() {
  if (isSaving) { savePending = true; return; }
  isSaving = true;
  try {
    do {
      savePending = false;
      const pObj = {};
      for (const [id, p] of players.entries()) {
        pObj[id] = {
          name: p.name, medals: p.medals, isDiscord: Boolean(p.isDiscord),
          jpSteps: p.jpSteps || 0, jpValue: (p.jpSteps || 0) > 0 ? Math.max(0, Math.floor(p.jpValue || 0)) : 0,
          pendingCompensation: Math.max(0, Math.floor(p.pendingCompensation || 0)),
          bingoType: p.bingoType || "A", balloonType: p.balloonType || "A", lastRoundBets: p.lastRoundBets || null,
        };
      }
      const pStr = JSON.stringify(pObj);
      const sStr = JSON.stringify({
        recentIn: serverStats.recentIn, recentOut: serverStats.recentOut, ballsSinceLastJpc: serverStats.ballsSinceLastJpc,
        sansanJpPool: serverStats.sansanJpPool, sansanJpCarry: serverStats.sansanJpCarry,
      });
      if (useUpstash) {
        try { await upstashCommand(["SET", UPSTASH_PLAYERS_KEY, pStr]); await upstashCommand(["SET", UPSTASH_STATS_KEY, sStr]); }
        catch (e) { console.error("⚠️ Upstash保存エラー:", e.message); }
      } else {
        try { fs.writeFileSync(DATA_PATH, JSON.stringify(pObj, null, 2), "utf8"); fs.writeFileSync(STATS_PATH, sStr, "utf8"); } catch (e) {}
      }
    } while (savePending);
  } finally { isSaving = false; }
}
const scheduleSaveAll = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveAllDataNow(), 300); };

setInterval(() => {
  let recoveredAny = false;
  const seen = new Set();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.playerId || seen.has(c.playerId)) continue;
    seen.add(c.playerId);
    const p = players.get(c.playerId);
    if (p && p.medals < RECOVERY_THRESHOLD) { p.medals = Math.min(RECOVERY_THRESHOLD, p.medals + RECOVERY_AMOUNT); recoveredAny = true; syncPlayerClients(p.id); }
  }
  if (recoveredAny) scheduleSaveAll();
}, RECOVERY_INTERVAL_MS);

function getServerActualPo() { return (11520 + serverStats.recentOut) / (12000 + serverStats.recentIn); }
function getDynamicRevivalTriggerRate() { return Math.min(0.32, Math.max(0.05, 0.18 + (0.96 - getServerActualPo()) * 1.5)); }
function rollDynamicSpVariant() {
  const b = serverStats.ballsSinceLastJpc;
  if (b >= 180) return "jpc";
  const [ssP, jpcP, m50P] = b < 30 ? [0.02, 0.05, 0.35] : b < 70 ? [0.03, 0.24, 0.30] : b < 120 ? [0.03, 0.48, 0.25] : [0.04, 0.72, 0.14];
  const r = Math.random();
  return r < ssP ? "sansan" : r < ssP + jpcP ? "jpc" : r < ssP + jpcP + m50P ? "mult50" : "mult10";
}

const shuffleArray = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const randomSuit = () => SUITS[Math.floor(Math.random() * 4)];
const generatePokerHand = () => [randomSuit(), randomSuit(), randomSuit(), randomSuit(), randomSuit()];

function createSansanOuterPockets() {
  const pairs16 = shuffleArray([...PAIR_IDS, ...PAIR_IDS, ...shuffleArray(PAIR_IDS).slice(0, 4)]);
  const pockets = []; let pIdx = 0;
  for (let i = 0; i < 20; i++) pockets.push((i === 4 || i === 9 || i === 14 || i === 19) ? "special" : pairs16[pIdx++]);
  return pockets;
}

function evaluatePokerHand(cards) {
  const counts = {}; for (const c of cards) counts[c] = (counts[c] || 0) + 1;
  const f = Object.values(counts).sort((a, b) => b - a);
  if (f[0] === 5) return { rank: 6, name: "ファイブカード", add: 1.0 };
  if (f[0] === 4) return { rank: 5, name: "フォーカード", add: 0.5 };
  if (f[0] === 3 && f[1] === 2) return { rank: 4, name: "フルハウス", add: 0.4 };
  if (f[0] === 3) return { rank: 3, name: "スリーカード", add: 0.3 };
  if (f[0] === 2 && f[1] === 2) return { rank: 2, name: "ツーペア", add: 0.2 };
  return { rank: 1, name: "ワンペア", add: 0.1 };
}

function calcBalloonSlotValues(role, initHp, stage, levelUps) {
  const stageMult = 1 + (stage - 1) * 0.06;
  const lvMultA = 1 + levelUps * 0.28 + levelUps * levelUps * 0.015;
  const lvMultB = 1 + levelUps * 0.95 + levelUps * levelUps * 0.26;
  if (role === "prize") {
    const baseA = initHp === 1 ? 0.15 : initHp === 2 ? 0.24 : 0.34, baseB = initHp === 1 ? 0.03 : initHp === 2 ? 0.05 : 0.08;
    return { rateA: round2(baseA * stageMult * lvMultA), rateB: round2(baseB * stageMult * lvMultB), jpMult: 0 };
  }
  if (role === "pair") return { rateA: round2(0.85 * stageMult * (1 + levelUps * 0.30)), rateB: round2(0.55 * stageMult * (1 + levelUps * 0.85 + levelUps * levelUps * 0.14)), jpMult: 0 };
  if (role === "jp") return { rateA: 0, rateB: 0, jpMult: round2(1.8 + (stage - 1) * 0.15 + levelUps * 0.85) };
  return { rateA: 0, rateB: 0, jpMult: 0 };
}

function recalcLayerMeta(layer) {
  const singlePrizeSuits = new Set(); let maxHpAll = 1;
  for (const sl of layer.slots) { if (sl.maxHp > maxHpAll) maxHpAll = sl.maxHp; if ((sl.role === "prize" || sl.role === "jp") && sl.suit) singlePrizeSuits.add(sl.suit); }
  layer.prizeColorCount = singlePrizeSuits.size; layer.isColorUnified = singlePrizeSuits.size <= 1; layer.isHpUnified = maxHpAll <= 1;
}

function createBalloonLayer(stage) {
  const order = shuffleArray(SUITS), nextSuit = order[0], prizeSuits = order.slice(1), primarySuit = prizeSuits[0];
  const colSuits = shuffleArray([primarySuit, primarySuit, prizeSuits[1], prizeSuits[2]]);
  const nextHp = stage === 1 ? 1 : (Math.random() < 0.5 ? 1 : 2);
  const slots = [{ col: 0, role: "next", suit: nextSuit, pairId: null, hp: nextHp, maxHp: nextHp, initHp: nextHp, rateA: 0, rateB: 0, jpMult: 0, popped: false }];
  const hpPool = stage === 1 ? shuffleArray([1, 2, 2, 3]) : shuffleArray([2, 2, 3, 3]);
  for (let i = 0; i < 4; i++) { const hp = hpPool[i], vals = calcBalloonSlotValues("prize", hp, stage, 0); slots.push({ col: i + 1, role: "prize", suit: colSuits[i], pairId: null, hp, maxHp: hp, initHp: hp, rateA: vals.rateA, rateB: vals.rateB, jpMult: 0, popped: false }); }
  let jpSlotIdx = -1;
  if (Math.random() < BALLOON_JP_COL_RATE) { jpSlotIdx = 1 + Math.floor(Math.random() * 4); const sl = slots[jpSlotIdx], hp = Math.random() < 0.5 ? 2 : 3, vals = calcBalloonSlotValues("jp", hp, stage, 0); sl.role = "jp"; sl.hp = hp; sl.maxHp = hp; sl.initHp = hp; sl.rateA = 0; sl.rateB = 0; sl.jpMult = vals.jpMult; }
  if (Math.random() < BALLOON_PAIR_COL_RATE) { const cands = [1,2,3,4].filter((idx) => idx !== jpSlotIdx); const sl = slots[cands[Math.floor(Math.random() * cands.length)]], pickedPair = TWO_SUIT_PAIRS[Math.floor(Math.random() * TWO_SUIT_PAIRS.length)], vals = calcBalloonSlotValues("pair", 1, stage, 0); sl.role = "pair"; sl.suit = null; sl.pairId = pickedPair.id; sl.hp = 1; sl.maxHp = 1; sl.initHp = 1; sl.rateA = vals.rateA; sl.rateB = vals.rateB; sl.jpMult = 0; }
  let initialTasks = 0;
  for (const sl of slots) { if ((sl.role === "prize" || sl.role === "jp") && sl.suit !== primarySuit) initialTasks += 1; if (sl.hp > 1) initialTasks += (sl.hp - 1); }
  const layer = { stage, levelUps: 0, nextSuit, primarySuit, taskProb: Math.min(0.95, Math.max(0.25, initialTasks / 12.0)), prizeColorCount: 3, isColorUnified: false, isHpUnified: false, slots };
  recalcLayerMeta(layer);
  return layer;
}

function upgradeBalloonNextLayer(layer) {
  layer.levelUps += 1;
  const tasks = [];
  for (const sl of layer.slots) { if ((sl.role === "prize" || sl.role === "jp") && sl.suit !== layer.primarySuit) tasks.push({ type: "color", sl }); if (sl.hp > 1) tasks.push({ type: "hp", sl }); }
  if (tasks.length > 0 && (Math.random() < (layer.taskProb || 0.67) || layer.levelUps >= 18)) {
    const picked = tasks[Math.floor(Math.random() * tasks.length)];
    if (picked.type === "color") picked.sl.suit = layer.primarySuit;
    else if (picked.type === "hp" && picked.sl.hp > 1) { picked.sl.hp -= 1; picked.sl.maxHp = picked.sl.hp; }
  }
  for (const sl of layer.slots) if (sl.role === "prize" || sl.role === "pair" || sl.role === "jp") { const vals = calcBalloonSlotValues(sl.role, sl.initHp, layer.stage, layer.levelUps); sl.rateA = vals.rateA; sl.rateB = vals.rateB; sl.jpMult = vals.jpMult; }
  recalcLayerMeta(layer);
}

function createBingoCard(type = "A") {
  const freeSet = new Set([12]);
  if (type === "B") { const safePresets = [[1,9,15,23],[3,5,19,21],[0,7,17,24],[2,5,19,22],[1,8,16,23]]; for (const idx of safePresets[Math.floor(Math.random() * safePresets.length)]) freeSet.add(idx); }
  const nonFreeIndices = []; for (let i = 0; i < 25; i++) if (!freeSet.has(i)) nonFreeIndices.push(i);
  const nums = shuffleArray(Array.from({ length: 55 }, (_, i) => i + 1)).slice(0, nonFreeIndices.length);
  const starPositions = new Set(shuffleArray(nonFreeIndices).slice(0, 2));
  const cells = []; let nIdx = 0;
  for (let i = 0; i < 25; i++) {
    if (freeSet.has(i)) cells.push({ num: 0, suit: "free", star: false, opened: true });
    else { const n = nums[nIdx++]; cells.push({ num: n, suit: getBingoNumSuit(n), star: starPositions.has(i), opened: false }); }
  }
  const winLines = getWinningBingoLines(cells);
  return { type, cells, lines: winLines.length, winningLines: winLines };
}

function getWinningBingoLines(cells) {
  const res = [];
  BINGO_LINES.forEach((ln, idx) => { if (ln.every((cIdx) => cells[cIdx].opened)) res.push(idx); });
  return res;
}

function rollJpStepIncrease(betAmount, bonusMult = 1.0) {
  const bet = Math.max(MIN_BET, Math.floor(Number(betAmount) || 0)), r = Math.random();
  const mult = r < 0.75 ? 0.8 + Math.random() * 0.8 : r < 0.95 ? 1.6 + Math.random() * 0.8 : 2.4 + Math.random() * 0.8;
  return Math.max(1, Math.round(bet * mult * bonusMult));
}

function addJpStep(player, amount = 1, betAmount = 0, jpBonusMult = 1.0, sourceLabel = "") {
  if (!player || amount <= 0) return 0;
  let addedSteps = 0, addedValue = 0;
  for (let i = 0; i < amount; i++) {
    if ((player.jpSteps || 0) >= MAX_JP_STEPS) break;
    player.jpSteps = (player.jpSteps || 0) + 1; addedSteps += 1;
    if (betAmount > 0) { const inc = rollJpStepIncrease(betAmount, jpBonusMult); player.jpValue = Math.max(0, Math.floor((player.jpValue || 0) + inc)); addedValue += inc; }
  }
  if (addedSteps > 0) for (const c of wss.clients) if (c.readyState === 1 && c.playerId === player.id) c.send(JSON.stringify({ type: "jpGain", addedSteps, addedValue, jpSteps: player.jpSteps, jpValue: player.jpValue, sourceLabel }));
  return addedValue;
}

// --- ゲーム状態管理 ---
const game = {
  phase: "BETTING",
  countdown: BETTING_SEC,
  ballCount: 0,
  firstThreeOuts: 0,
  patternIndex: 0,
  outerMode: "normal",
  innerMode: "special",
  sansanActive: false,
  sansanOuterPockets: [],
  sansanInnerSlots: [],
  revivalContPatternIdx: 0,
  revivalRetPatternIdx: 0,
  spVariant: "hidden",
  spRevealed: false,
  spTeasing: false,
  revivalUsed: false,
  betsLocked: false,
  bonusMult: 1.0,
  suitHits: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  suitCombos: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  towerSuitStreaks: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  towerOddsMult: 1.0,
  towerOddsUpSeq: 0,
  lastTowerOddsUp: null,
  pairHits: {},
  balloon: { stage: 1, levelUpSeq: 0, popSeq: 0, lastPopEvents: [], totalRateA: 0, totalRateB: 0, poppedCount: 0, current: null, next: null },
  bingoCalled: [],
  bingoNextNums: { sun: null, drop: null, leaf: null, flower: null },
  bingoCards: new Map(),
  baccarat: {
    playerCards: [], bankerCards: [],
    playerHand: { rank: 1, name: "ワンペア", add: 0.1 }, bankerHand: { rank: 1, name: "ワンペア", add: 0.1 },
    playerMult: 0.7, bankerMult: 0.7, drawMult: 1.1,
    playerUpdates: 0, bankerUpdates: 0,
    playerSlideSeq: 0, playerInCard: null, playerOutCard: null,
    bankerSlideSeq: 0, bankerInCard: null, bankerOutCard: null,
    winner: "draw",
  },
  jpc: { active: false, stations: [], challengerNum: null, miniBets: new Map(), miniWinners: [], winnerStation: null, winnerName: "", winnerJpMult: 1 },
  sansanJp: {
    active: false,
    subPhase: "INTRO",
    startedAt: 0,
    winnerEndAt: 0,
    spinCount: 0,
    paidReels: [false, false, false, false, false],
    payoutReelIdx: -1,
    stoppedCount: 0,
    poolAtStart: SANSAN_JP_START,
    predeterminedWinnerId: null,
    winnerId: null,
    winnerName: "",
    winnerStation: null,
    winnerPrize: 0,
    playersState: {},
  },
  history: [],
  bets: new Map(),
  roundStepTrack: new Map(),
  roundMiniTotalBets: new Map(),
  roundJpcLogs: [],
  lastReturnMult: 0,
  lastResults: [],
  pendingHit: null,
  nextAction: null,
  pendingEndText: "",
  pendingReturnMult: 0,
  statusMessage: "ベット受付中（10 / 100 / 1000 加算式・最大1,000枚）",
};

function getOrCreateStepTrack(pid) {
  if (!game.roundStepTrack.has(pid)) game.roundStepTrack.set(pid, { balloon: { method1: false, method2: false }, bingo: { method1: false, method2: false }, tower: { method1: false, method2: false }, baccarat: { method1: false, method2: false } });
  return game.roundStepTrack.get(pid);
}

function grantGameJpStep(pid, gKey, category, betAmount, jpBonusMult = 1.0, sourceLabel = "") {
  if (!pid || betAmount <= 0) return 0;
  const pl = players.get(pid); if (!pl) return 0;
  const track = getOrCreateStepTrack(pid); if (!track[gKey] || track[gKey][category]) return 0;
  track[gKey][category] = true;
  return addJpStep(pl, 1, betAmount, jpBonusMult, `${sourceLabel}（${category === "method1" ? "方法1" : "方法2"}）`);
}

let outerAngle = 0, innerAngle = 0;
const rimFlashes = [];
let collectFlash = 0;
const ball = { active: false, mode: "outer", x: CX, y: CY, vx: 0, vy: 0, age: 0, stickDuration: 13.0, lockedIndex: null, lockAge: 0, lastRimSound: 0 };

function pickRandomPattern(exclude = -1) { const c = OUTER_PATTERNS.map((_, i) => i).filter((i) => i !== exclude); return c[Math.floor(Math.random() * c.length)]; }
function getCurrentOuterPockets() {
  if (game.outerMode === "revival") return REVIVAL_OUTER_POCKETS;
  if (game.outerMode === "jpc") return JPC_OUTER_POCKETS;
  if (game.outerMode === "sansan" && game.sansanOuterPockets.length === 20) return game.sansanOuterPockets;
  return OUTER_PATTERNS[game.patternIndex].pockets;
}
function getCurrentInnerPockets() {
  if (game.innerMode === "revival_continue") return REVIVAL_CONTINUE_PATTERNS[game.revivalContPatternIdx];
  if (game.innerMode === "revival_return") return REVIVAL_RETURN_PATTERNS[game.revivalRetPatternIdx];
  if (game.innerMode === "jpc") return JPC_INNER_POCKETS;
  if (game.innerMode === "sansan_continue") {
    const slots = game.sansanInnerSlots.length === 7 ? game.sansanInnerSlots : ["jpc","keep","keep","keep","keep","keep","keep"];
    return slots.map((kind, i) => kind === "jpc" ? { id: `ss_jpc_${i}`, kind: "jpc", emoji: "🌟JPC", color: "#ff5e57" } : kind === "end" ? { id: `ss_end_${i}`, kind: "end", emoji: "🔚終了", color: "#3d3533" } : { id: `ss_keep_${i}`, kind: "keep", emoji: "🌻継続", color: "#f39c12" });
  }
  return [...TWO_SUIT_PAIRS, SP_VARIANTS[game.spRevealed ? game.spVariant : "hidden"] || SP_VARIANTS.hidden];
}
function getOuterPocketPos(idx) { const a = outerAngle + (idx / 20) * Math.PI * 2; return { x: CX + Math.cos(a) * R_OUTER_POCKET_RING, y: CY + Math.sin(a) * R_OUTER_POCKET_RING, angle: a }; }
function getInnerPocketPos(idx) { const n = getCurrentInnerPockets().length || 7, a = innerAngle + (idx / n) * Math.PI * 2; return { x: CX + Math.cos(a) * R_INNER_POCKET_RING, y: CY + Math.sin(a) * R_INNER_POCKET_RING, angle: a }; }
function normalizeAngleDiff(a, b) { let d = (a - b) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return Math.abs(d); }

function pickNextBingoNumberForSuit(suit) {
  const usedSet = new Set(game.bingoCalled);
  for (const s of SUITS) if (s !== suit && game.bingoNextNums[s] !== null) usedSet.add(game.bingoNextNums[s]);
  const { min, max } = BINGO_SUIT_RANGES[suit], cand = [];
  for (let n = min; n <= max; n++) if (!usedSet.has(n)) cand.push(n);
  if (cand.length === 0) for (let n = 1; n <= 55; n++) if (!usedSet.has(n)) cand.push(n);
  return cand.length === 0 ? null : cand[Math.floor(Math.random() * cand.length)];
}
function initBingoNextNums() { game.bingoNextNums = { sun: null, drop: null, leaf: null, flower: null }; for (const s of SUITS) game.bingoNextNums[s] = pickNextBingoNumberForSuit(s); }
function consumeBingoNumberForSuit(suit) {
  let picked = game.bingoNextNums[suit]; if (picked === null || game.bingoCalled.includes(picked)) picked = pickNextBingoNumberForSuit(suit);
  if (picked === null) return null;
  game.bingoCalled.push(picked); game.bingoNextNums[suit] = pickNextBingoNumberForSuit(suit); return picked;
}

function getBgmScene() {
  if (game.phase === "SANSAN_JP") return game.sansanJp.subPhase === "WINNER" ? "jpc_win" : "sansan_jp";
  if (game.phase === "REVIVAL_SILENCE") return "silence";
  if (game.phase === "BETTING") return "betting";
  if (game.phase === "RESULT") return "result";
  if (game.phase === "PERFECT_HOLD") return "perfect";
  if (game.phase === "JPC_PREP") return "jpc_start";
  if (game.phase === "JPC_RESULT") return "jpc_win";
  if (game.phase === "ROLLING_JPC_INNER" || (game.phase === "INNER_DELAY" && game.nextAction === "jpc_inner") || (game.phase === "COLLECTING" && game.innerMode === "jpc" && ball.mode === "inner")) return "jpc_inner";
  if (game.phase === "ROLLING_JPC_OUTER" || (game.phase === "OUTER_DELAY" && game.nextAction === "jpc_outer") || (game.phase === "ZOOM_OUT_DELAY" && game.nextAction === "jpc_outer") || (game.phase === "LAUNCH_PAUSE" && game.nextAction === "jpc_outer") || (game.phase === "COLLECTING" && game.outerMode === "jpc" && ball.mode === "outer")) return "jpc_outer";
  if (game.sansanActive) return "sansan";
  if (game.phase === "ROLLING_REVIVAL_INNER" || (game.phase === "INNER_DELAY" && game.nextAction === "revival_inner") || (game.phase === "COLLECTING" && (game.innerMode === "revival_continue" || game.innerMode === "revival_return") && ball.mode === "inner")) return "revival_inner";
  if (game.phase === "ROLLING_REVIVAL_OUTER" || (game.phase === "OUTER_DELAY" && game.nextAction === "revival_outer") || (game.phase === "COLLECTING" && game.outerMode === "revival" && ball.mode === "outer")) return "revival_outer";
  if (game.phase === "ROLLING_SPECIAL" || (game.phase === "INNER_DELAY" && game.nextAction === "special") || (game.phase === "COLLECTING" && ball.mode === "inner" && game.innerMode === "special")) return "special";
  if (game.ballCount >= 41) return "ball_5";
  if (game.ballCount >= 31) return "ball_4";
  if (game.ballCount >= 21) return "ball_3";
  if (game.ballCount >= 11) return "ball_2";
  return "ball_1";
}

function updateBaccaratWinner() { const p = game.baccarat.playerHand.rank, b = game.baccarat.bankerHand.rank; game.baccarat.winner = p > b ? "player" : b > p ? "banker" : "draw"; }

function getOrCreateBingoCard(pid, preferredType = null) {
  const pl = players.get(pid), targetType = preferredType || (pl && pl.bingoType) || "A";
  const existing = game.bingoCards.get(pid);
  if (!existing || (preferredType && existing.type !== targetType && game.phase === "BETTING")) {
    const card = createBingoCard(targetType);
    if (game.bingoCalled.length > 0) {
      const set = new Set(game.bingoCalled);
      for (const c of card.cells) if (c.num > 0 && set.has(c.num)) c.opened = true;
      card.winningLines = getWinningBingoLines(card.cells); card.lines = card.winningLines.length;
    }
    game.bingoCards.set(pid, card);
  }
  return game.bingoCards.get(pid);
}

function calcPlayerBetsSummary(pid) {
  const rec = game.bets.get(pid), pl = players.get(pid), track = getOrCreateStepTrack(pid), mb = game.jpc.miniBets.get(pid) || null;
  let myMiniResult = null;
  if (mb && game.jpc.winnerStation !== null) { const won = Number(mb.station) === Number(game.jpc.winnerStation); myMiniResult = { won, station: mb.station, bet: mb.bet, win: won ? mb.bet * 10 : 0 }; }
  const card = game.bingoCards.get(pid), openedCount = card ? card.cells.filter((c) => c.opened).length : 0, starOpenedCount = card ? card.cells.filter((c) => c.star && c.opened).length : 0;
  const towerCh = rec && rec.tower ? rec.tower.choice : null, towerIsPair = towerCh ? PAIR_IDS.includes(towerCh) : false;
  const towerPairSum = towerIsPair && PAIR_BY_ID[towerCh] ? (game.suitHits[PAIR_BY_ID[towerCh].suits[0]] || 0) + (game.suitHits[PAIR_BY_ID[towerCh].suits[1]] || 0) : 0;
  const bacCh = rec && rec.baccarat ? rec.baccarat.choice : null;

  const stepProgress = {
    balloon: { method1Done: track.balloon.method1, method2Done: track.balloon.method2, method1Cur: game.balloon.stage, method1Target: STEP_TARGETS.balloonStockStage },
    bingo: { method1Done: track.bingo.method1, method2Done: track.bingo.method2, method1Cur: openedCount, method1Target: card && card.type === "B" ? STEP_TARGETS.bingoStockCellsB : STEP_TARGETS.bingoStockCellsA, method2Stars: starOpenedCount, method2LineTarget: card && card.type === "B" ? STEP_TARGETS.bingoLuckLinesB : STEP_TARGETS.bingoLuckLinesA },
    tower: { method1Done: track.tower.method1, method2Done: track.tower.method2, method1Cur: towerCh ? (towerIsPair ? towerPairSum : (game.suitHits[towerCh] || 0)) : 0, method1Target: towerIsPair ? STEP_TARGETS.towerPairStockSum : STEP_TARGETS.towerSingleStock, method2Cur: towerCh ? (towerIsPair ? (game.pairHits[towerCh] || 0) : (game.suitCombos[towerCh] || 0)) : 0, method2Target: towerIsPair ? 1 : STEP_TARGETS.towerSingleLuckCombo },
    baccarat: { method1Done: track.baccarat.method1, method2Done: track.baccarat.method2, method1Cur: bacCh === "player" ? game.baccarat.playerUpdates : bacCh === "banker" ? game.baccarat.bankerUpdates : bacCh === "draw" ? game.ballCount : 0, method1Target: bacCh === "draw" ? STEP_TARGETS.baccaratDrawStockBall : STEP_TARGETS.baccaratStockUpdates },
  };

  const res = {
    totalBet: 0, totalPayout: 0, returnBonus: 0, jpcPayout: 0, miniJpPayout: 0, miniJpTotalBet: game.roundMiniTotalBets.get(pid) || 0,
    hasLastBets: Boolean(pl && pl.lastRoundBets),
    balloon: { bet: 0, type: (pl && pl.balloonType) || "A", payout: 0 }, bingo: { bet: 0, type: (pl && pl.bingoType) || "A", payout: 0, lines: 0 },
    tower: { bet: 0, choice: null, steps: 0, payout: 0 }, baccarat: { bet: 0, choice: null, payout: 0, won: false },
    myMiniBet: mb, myMiniResult, stepProgress,
  };
  if (card) { res.bingo.lines = card.lines; res.bingo.type = card.type; }
  for (const l of game.roundJpcLogs) { if (l.winnerId === pid) res.jpcPayout += l.jpPrize; if (l.miniWins && l.miniWins[pid]) res.miniJpPayout += l.miniWins[pid]; }
  if (!rec) return res;
  if (rec.balloon) { const bType = rec.balloon.type || "A", pay = Math.floor(rec.balloon.bet * (bType === "B" ? game.balloon.totalRateB : game.balloon.totalRateA) * game.bonusMult); res.balloon = { bet: rec.balloon.bet, type: bType, payout: pay }; res.totalBet += rec.balloon.bet; res.totalPayout += pay; }
  if (rec.bingo) { const gType = rec.bingo.type || (card ? card.type : "A"), lines = card ? card.lines : 0, pay = Math.floor(rec.bingo.bet * calcBingoLineRate(lines, gType) * game.bonusMult); res.bingo = { bet: rec.bingo.bet, type: gType, payout: pay, lines }; res.totalBet += rec.bingo.bet; res.totalPayout += pay; }
  if (rec.tower) { const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch), steps = isPair ? (game.pairHits[ch] || 0) : (game.suitHits[ch] || 0), pay = Math.floor(rec.tower.bet * (isPair ? calcTowerPairRate(steps) : calcTowerSingleRate(steps)) * game.towerOddsMult * game.bonusMult); res.tower = { bet: rec.tower.bet, choice: ch, steps, payout: pay }; res.totalBet += rec.tower.bet; res.totalPayout += pay; }
  if (rec.baccarat) { const ch = rec.baccarat.choice, won = game.baccarat.winner === ch, rate = won ? (ch === "player" ? game.baccarat.playerMult : ch === "banker" ? game.baccarat.bankerMult : game.baccarat.drawMult) : 0, pay = Math.floor(rec.baccarat.bet * rate * game.bonusMult); res.baccarat = { bet: rec.baccarat.bet, choice: ch, payout: pay, won }; res.totalBet += rec.baccarat.bet; res.totalPayout += pay; }
  if (game.lastReturnMult > 0 && res.totalBet > 0) res.returnBonus = Math.floor(res.totalBet * game.lastReturnMult * game.bonusMult);
  return res;
}

function broadcast(obj) { const s = JSON.stringify(obj); for (const c of wss.clients) if (c.readyState === 1) c.send(s); }
const sendSfx = (name) => broadcast({ type: "sfx", name });
const sendBanner = (text, sub = "", theme = "gold", durationMs = 2800) => broadcast({ type: "banner", text, sub, theme, durationMs });

function sendPlayerUpdate(ws, p) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify({
      type: "me",
      player: {
        id: p.id, name: p.name, medals: p.medals, isDiscord: p.isDiscord,
        jpSteps: p.jpSteps || 0, jpValue: (p.jpSteps || 0) > 0 ? Math.max(0, Math.floor(p.jpValue || 0)) : 0,
        stationNo: p.stationNo || 1, bingoType: p.bingoType || "A", balloonType: p.balloonType || "A", hasLastBets: Boolean(p.lastRoundBets),
      },
    }));
  }
}
function sendMyRoundState(ws) { if (ws.readyState !== 1 || !ws.playerId) return; ws.send(JSON.stringify({ type: "myRound", bingoCard: getOrCreateBingoCard(ws.playerId), summary: calcPlayerBetsSummary(ws.playerId) })); }
function syncPlayerClients(pid) { const p = players.get(pid); if (!p) return; for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) { sendPlayerUpdate(c, p); sendMyRoundState(c); } }
function syncAllPlayers() { for (const c of wss.clients) if (c.playerId && players.has(c.playerId)) { sendPlayerUpdate(c, players.get(c.playerId)); sendMyRoundState(c); } }
function getActiveParticipantsCount() { let count = 0; for (const rec of game.bets.values()) if (calcPlayerBetsSummary(rec.id).totalBet > 0) count++; return count; }

// =========================================================
// 🌟 SANSAN JACKPOT（動画コンマ1秒刻みタイムテーブル・全15回転固定）
// =========================================================
function buildSansanJpSchedule(isWinner) {
  const reelsOrder = shuffleArray([0, 1, 2, 3, 4]);
  const schedule = {};
  if (isWinner) {
    const first4Spins = shuffleArray([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]).slice(0, 4);
    for (let i = 0; i < 4; i++) {
      const sp = first4Spins[i];
      if (!schedule[sp]) schedule[sp] = [];
      schedule[sp].push(reelsOrder[i]);
    }
    schedule[SANSAN_JP_TOTAL_SPINS] = [reelsOrder[4]];
  } else {
    const hitCount = 2 + Math.floor(Math.random() * 3);
    const spins = shuffleArray([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]).slice(0, hitCount);
    for (let i = 0; i < hitCount; i++) {
      const sp = spins[i];
      if (!schedule[sp]) schedule[sp] = [];
      schedule[sp].push(reelsOrder[i]);
    }
  }
  return schedule;
}

function startSansanJackpotGame() {
  const onlineIds = [];
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.playerId && players.has(c.playerId) && !onlineIds.includes(c.playerId)) {
      onlineIds.push(c.playerId);
    }
  }
  if (onlineIds.length === 0) {
    nextSansanJpAt = Date.now() + (6 + Math.random() * 8) * 60 * 1000;
    return false;
  }

  const chosenWinnerId = onlineIds[Math.floor(Math.random() * onlineIds.length)];
  const pState = {};
  for (const pid of onlineIds) {
    const p = players.get(pid);
    pState[pid] = {
      id: pid, name: p.name, stationNo: p.stationNo || 1,
      tier: pickSansanJpTier(),
      schedule: buildSansanJpSchedule(pid === chosenWinnerId),
      locked: [false, false, false, false, false],
      spinResults: ["blank", "blank", "blank", "blank", "blank"],
      medalDrops: [0, 0, 0, 0, 0],
      totalMedals: 0,
    };
  }

  game.phase = "SANSAN_JP";
  game.sansanJp = {
    active: true,
    subPhase: "INTRO",
    startedAt: Date.now(),
    winnerEndAt: 0,
    spinCount: 0,
    paidReels: [false, false, false, false, false],
    payoutReelIdx: -1,
    stoppedCount: 0,
    poolAtStart: serverStats.sansanJpPool,
    predeterminedWinnerId: chosenWinnerId,
    winnerId: null,
    winnerName: "",
    winnerStation: null,
    winnerPrize: 0,
    playersState: pState,
  };
  sendSfx("special");
  game.statusMessage = `🌟 SANSAN JACKPOT 発動！！（賞金 ${serverStats.sansanJpPool.toLocaleString()}枚）`;
  return true;
}

function prepareSansanJpSpin() {
  const sj = game.sansanJp;
  sj.spinCount += 1;
  sj.stoppedCount = 0;
  sj.payoutReelIdx = -1;
  sj.paidReels = [false, false, false, false, false];

  for (const ps of Object.values(sj.playersState)) {
    const spinRes = [];
    const drops = [];
    const scheduledReels = (ps.schedule && ps.schedule[sj.spinCount]) || [];
    for (let i = 0; i < SANSAN_JP_REELS; i++) {
      if (ps.locked[i]) {
        spinRes.push("locked");
        drops.push(rollSansanJpMedal(ps.tier));
      } else {
        drops.push(0);
        spinRes.push(scheduledReels.includes(i) ? "jp" : "blank");
      }
    }
    ps.spinResults = spinRes;
    ps.medalDrops = drops;
  }

  sj.subPhase = "SPINNING";
  sendSfx("launch");
}

function applySansanJpMedalStep(reelIdx) {
  const sj = game.sansanJp;
  let anyPaid = false;
  for (const ps of Object.values(sj.playersState)) {
    if (ps.locked[reelIdx] && ps.medalDrops[reelIdx] > 0) {
      const m = ps.medalDrops[reelIdx];
      ps.totalMedals += m;
      const pl = players.get(ps.id);
      if (pl) pl.medals += m;
      anyPaid = true;
    }
  }
  if (anyPaid) { sendSfx("hit"); syncAllPlayers(); scheduleSaveAll(); }
}

function stepSansanJp() {
  const sj = game.sansanJp;
  const nowMs = Date.now();
  const elapsedSec = (nowMs - sj.startedAt) / 1000;

  if (sj.subPhase === "INTRO") {
    if (elapsedSec >= SANSAN_JP_TIMELINE[0].start) {
      prepareSansanJpSpin();
    }
    return;
  }

  if (sj.subPhase === "WINNER") {
    if (nowMs >= sj.winnerEndAt) {
      sj.active = false;
      nextSansanJpAt = Date.now() + (6 + Math.random() * 8) * 60 * 1000;
      resetForNextRound();
    }
    return;
  }

  const tl = SANSAN_JP_TIMELINE[sj.spinCount - 1];
  if (!tl) return;

  if (sj.subPhase === "SPINNING") {
    const spinElapsed = Math.max(0, elapsedSec - tl.start);
    const targetIdx = Math.floor(spinElapsed / 0.25);
    if (targetIdx >= 0 && targetIdx < SANSAN_JP_REELS && !sj.paidReels[targetIdx]) {
      sj.paidReels[targetIdx] = true;
      const pList = Object.values(sj.playersState);
      if (pList.some((ps) => ps.locked[targetIdx])) {
        sj.payoutReelIdx = targetIdx;
        applySansanJpMedalStep(targetIdx);
      }
    }

    if (elapsedSec >= tl.stops[0]) {
      for (let i = 0; i < SANSAN_JP_REELS; i++) {
        if (!sj.paidReels[i]) { sj.paidReels[i] = true; applySansanJpMedalStep(i); }
      }
      sj.payoutReelIdx = -1;
      sj.subPhase = "STOPPING";
      sj.stoppedCount = 1;
      sendSfx("pocket_lock");
    }
    return;
  }

  if (sj.subPhase === "STOPPING") {
    while (sj.stoppedCount < SANSAN_JP_REELS && elapsedSec >= tl.stops[sj.stoppedCount]) {
      sj.stoppedCount += 1;
      sendSfx("pocket_lock");
    }

    if (sj.stoppedCount >= SANSAN_JP_REELS) {
      for (const ps of Object.values(sj.playersState)) {
        for (let i = 0; i < SANSAN_JP_REELS; i++) {
          if (!ps.locked[i] && ps.spinResults[i] === "jp") ps.locked[i] = true;
        }
      }

      if (sj.spinCount >= SANSAN_JP_TOTAL_SPINS) {
        const winPid = sj.predeterminedWinnerId || Object.keys(sj.playersState)[0];
        const winPs = sj.playersState[winPid];
        const winPl = players.get(winPid);
        const prize = serverStats.sansanJpPool;
        if (winPl) winPl.medals += prize;
        serverStats.sansanJpPool = SANSAN_JP_START;
        serverStats.sansanJpCarry = 0;

        sj.winnerId = winPid;
        sj.winnerName = winPs ? winPs.name : "プレイヤー";
        sj.winnerStation = winPs ? winPs.stationNo : 1;
        sj.winnerPrize = prize;
        sj.subPhase = "WINNER";
        sj.winnerEndAt = nowMs + SANSAN_JP_WINNER_HOLD_SEC * 1000;

        sendSfx("special");
        sendBanner("SANSAN JACKPOT!!", `ST.${sj.winnerStation} ${sj.winnerName} が ${prize.toLocaleString()}枚 獲得！！`, "jpc", 6000);
        pushSystemChat(`👑 【SANSAN JACKPOT】 ST.${sj.winnerStation} ${sj.winnerName} さんが ${prize.toLocaleString()}枚 を獲得しました！！`);
        syncAllPlayers();
        scheduleSaveAll();
      } else {
        sj.subPhase = "SPIN_RESULT";
        syncAllPlayers();
        scheduleSaveAll();
      }
    }
    return;
  }

  if (sj.subPhase === "SPIN_RESULT") {
    const nextTl = SANSAN_JP_TIMELINE[sj.spinCount];
    if (nextTl && elapsedSec >= nextTl.start) {
      prepareSansanJpSpin();
    }
  }
}

function buildSnapshot() {
  const betsList = [];
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet <= 0) continue;
    const g = (rec.balloon ? "🎈" : "") + (rec.bingo ? "🔢" : "") + (rec.tower ? "🗼" : "") + (rec.baccarat ? "🃏" : "");
    betsList.push({ id: rec.id, name: rec.name, gamesText: g, totalBet: sum.totalBet, payout: sum.totalPayout });
  }
  const hitFlashing = Boolean(game.phase === "COLLECTING" && ball.lockedIndex !== null && ball.lockAge < HIT_FLASH_SEC);
  const miniByStation = {};
  for (const mb of game.jpc.miniBets.values()) miniByStation[mb.station] = (miniByStation[mb.station] || 0) + mb.bet;

  return {
    type: "state",
    onlineCount: wss.clients.size,
    phase: game.phase,
    bgmScene: getBgmScene(),
    ballCount: game.ballCount,
    outActive: game.ballCount >= 4,
    sansanJpPool: serverStats.sansanJpPool,
    sansanJp: game.sansanJp.active ? {
      active: true,
      subPhase: game.sansanJp.subPhase,
      spinCount: game.sansanJp.spinCount,
      totalSpins: SANSAN_JP_TOTAL_SPINS,
      payoutReelIdx: game.sansanJp.payoutReelIdx,
      stoppedCount: game.sansanJp.stoppedCount,
      poolAtStart: game.sansanJp.poolAtStart,
      winnerId: game.sansanJp.winnerId,
      winnerName: game.sansanJp.winnerName,
      winnerStation: game.sansanJp.winnerStation,
      winnerPrize: game.sansanJp.winnerPrize,
      players: Object.values(game.sansanJp.playersState).map((ps) => ({
        id: ps.id, name: ps.name, stationNo: ps.stationNo,
        locked: ps.locked, spinResults: ps.spinResults, medalDrops: ps.medalDrops, totalMedals: ps.totalMedals,
      })),
    } : { active: false },
    sansanActive: game.sansanActive,
    sansanEndCount: game.sansanInnerSlots.filter((k) => k === "end").length,
    outerMode: game.outerMode,
    outerPockets: getCurrentOuterPockets(),
    innerMode: game.innerMode,
    innerPockets: getCurrentInnerPockets().map((p) => ({ emoji: p.emoji, color: p.color, suits: p.suits || null, kind: p.kind || null })),
    spTeasing: game.spTeasing,
    spRevealed: game.spRevealed,
    jpStepConditions: JP_STEP_CONDITIONS,
    jpStepDetail: JP_STEP_DETAIL,
    stepTargets: STEP_TARGETS,
    suitHits: game.suitHits,
    suitCombos: game.suitCombos,
    towerSuitStreaks: game.towerSuitStreaks,
    towerOddsMult: game.towerOddsMult,
    towerOddsUpSeq: game.towerOddsUpSeq,
    lastTowerOddsUp: game.lastTowerOddsUp,
    pairHits: game.pairHits,
    balloon: {
      stage: game.balloon.stage, levelUpSeq: game.balloon.levelUpSeq, popSeq: game.balloon.popSeq,
      lastPopEvents: game.balloon.lastPopEvents, totalRateA: game.balloon.totalRateA, totalRateB: game.balloon.totalRateB,
      poppedCount: game.balloon.poppedCount, current: game.balloon.current, next: game.balloon.next,
    },
    bingoNextNums: game.bingoNextNums,
    baccarat: game.baccarat,
    jpc: {
      active: game.jpc.active,
      stations: game.jpc.stations.map((s) => ({
        num: s.num, ownerId: s.ownerId, ownerName: s.ownerName, count: s.count,
        seated: Boolean(s.seated), eligible: Boolean(s.eligible), miniBetTotal: miniByStation[s.num] || 0,
      })),
      challengerNum: game.jpc.challengerNum, miniWinners: game.jpc.miniWinners,
      winnerStation: game.jpc.winnerStation, winnerName: game.jpc.winnerName, winnerJpMult: game.jpc.winnerJpMult,
    },
    bonusMult: game.bonusMult,
    history: game.history,
    statusMessage: game.statusMessage,
    bets: betsList,
    roundJpcLogs: game.roundJpcLogs.map((l) => ({
      ballCount: l.ballCount, winnerStation: l.winnerStation, winnerName: l.winnerName,
      jpMult: l.jpMult, miniWinnerCount: Object.keys(l.miniWins || {}).length,
    })),
    lastResults: game.lastResults,
    outerAngle, innerAngle,
    collectFlash: Number(collectFlash.toFixed(2)),
    rimFlashes: rimFlashes.map((f) => ({ x: Number(f.x.toFixed(1)), y: Number(f.y.toFixed(1)), alpha: Number(f.alpha.toFixed(2)) })),
    hitFlash: hitFlashing ? { mode: ball.mode, index: ball.lockedIndex } : null,
    ball: { active: ball.active, mode: ball.mode, x: Number(ball.x.toFixed(2)), y: Number(ball.y.toFixed(2)), locked: ball.lockedIndex !== null },
  };
}

function resetForNextRound() {
  game.phase = "BETTING"; game.countdown = BETTING_SEC; game.ballCount = 0; game.firstThreeOuts = 0;
  game.patternIndex = pickRandomPattern(-1); game.outerMode = "normal"; game.innerMode = "special";
  game.sansanActive = false; game.sansanOuterPockets = []; game.sansanInnerSlots = [];
  game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.revivalUsed = false; game.betsLocked = false; game.bonusMult = 1.0;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  game.towerOddsMult = 1.0; game.towerOddsUpSeq = 0; game.lastTowerOddsUp = null; game.pairHits = {}; for (const pid of PAIR_IDS) game.pairHits[pid] = 0;
  game.balloon = { stage: 1, levelUpSeq: 0, popSeq: 0, lastPopEvents: [], totalRateA: 0, totalRateB: 0, poppedCount: 0, current: createBalloonLayer(1), next: createBalloonLayer(2) };
  game.bingoCalled = []; initBingoNextNums(); game.bingoCards.clear(); for (const c of wss.clients) if (c.playerId) getOrCreateBingoCard(c.playerId);
  const pC = generatePokerHand(), bC = generatePokerHand();
  game.baccarat = { playerCards: pC, bankerCards: bC, playerHand: evaluatePokerHand(pC), bankerHand: evaluatePokerHand(bC), playerMult: 0.7, bankerMult: 0.7, drawMult: 1.1, playerUpdates: 0, bankerUpdates: 0, playerSlideSeq: 0, playerInCard: null, playerOutCard: null, bankerSlideSeq: 0, bankerInCard: null, bankerOutCard: null, winner: "draw" };
  updateBaccaratWinner();
  game.jpc = { active: false, stations: [], challengerNum: null, miniBets: new Map(), miniWinners: [], winnerStation: null, winnerName: "", winnerJpMult: 1 };
  game.history = []; game.bets.clear(); game.roundStepTrack.clear(); game.roundMiniTotalBets.clear(); game.roundJpcLogs = [];
  game.lastReturnMult = 0; game.lastResults = []; game.pendingHit = null; game.nextAction = null; ball.active = false; ball.lockedIndex = null;
  game.statusMessage = "ベット受付中（10 / 100 / 1000 加算式・最大1,000枚）";
  persistActiveRound(null);
  syncAllPlayers();
}

function lockBetsForRoundStart() {
  if (game.betsLocked) return;
  game.betsLocked = true;
  let totalIn = 0;
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet > 0) {
      totalIn += sum.totalBet;
      const pl = players.get(rec.id);
      if (pl) pl.lastRoundBets = { balloon: rec.balloon ? { ...rec.balloon } : null, bingo: rec.bingo ? { ...rec.bingo } : null, tower: rec.tower ? { ...rec.tower } : null, baccarat: rec.baccarat ? { ...rec.baccarat } : null };
    }
  }
  if (totalIn > 0) { recordPoStat(totalIn, 0); addSansanJpContribution(totalIn); persistActiveRound(serializeActiveRound()); scheduleSaveAll(); }
}

function onPocketLanded(isOuter, idx) {
  game.phase = "COLLECTING"; game.pendingHit = { isOuter, idx }; ball.lockAge = 0; sendSfx("pocket_lock");
  if (isOuter) {
    const key = getCurrentOuterPockets()[idx];
    if (game.outerMode === "revival") game.statusMessage = key === "rev_ok" ? "🔥 リバイバル【成功】ポケットに入賞！（球回収後に反映）" : "🍂 リバイバル【失敗】ポケットに入賞！（球回収後に反映）";
    else if (game.outerMode === "jpc") game.statusMessage = `🌟 JPC【ST.${parseInt(key.replace("st_", ""), 10)}】に入賞！（球回収後に反映）`;
    else if (game.outerMode === "sansan") game.statusMessage = key === "special" ? `第 ${game.ballCount} 球：🌈 SANSAN継続抽選ポケットに入賞！（球回収後に反映）` : `第 ${game.ballCount} 球：🌻 ${PAIR_BY_ID[key] ? PAIR_BY_ID[key].emoji : ""} 2色スートに入賞！（球回収後に反映）`;
    else { const info = SUIT_INFO[key] || SUIT_INFO.sun; game.statusMessage = `第 ${game.ballCount} 球：${info.emoji}${info.name} に入賞！（球回収後に反映）`; }
  } else {
    const res = getCurrentInnerPockets()[idx];
    if (game.innerMode === "jpc") game.statusMessage = `👑 JPC内周【${res.emoji}】に入賞！（球回収後に反映）`;
    else if (game.innerMode === "sansan_continue") game.statusMessage = `🌻 SANSAN継続抽選【${res.emoji}】に入賞！（球回収後に反映）`;
    else if (game.innerMode === "special") game.statusMessage = `🌈 スペシャル【${res.emoji}】に入賞！（球回収後に反映）`;
    else game.statusMessage = `🔥 リバイバル内周【${res.emoji}】に入賞！（球回収後に反映）`;
  }
}

function onBallCollected() {
  ball.active = false; ball.lockedIndex = null; collectFlash = 1.0; sendSfx("collect");
  const hit = game.pendingHit; game.pendingHit = null; if (!hit) return;
  if (hit.isOuter) resolveOuterHit(hit.idx); else resolveInnerHit(hit.idx);
}

function launchOuterBall(mode = "normal") {
  if (mode === "normal") {
    if (!game.betsLocked) lockBetsForRoundStart();
    if (game.ballCount > 0 && game.ballCount % 10 === 0 && game.ballCount < MAX_BALLS) sendBanner(`${game.ballCount}ラウンド突破！`, "STAGE UP", "milestone", 3000);
    game.ballCount += 1; serverStats.ballsSinceLastJpc += 1;
    if (game.sansanActive) { game.outerMode = "sansan"; game.innerMode = "sansan_continue"; game.statusMessage = `🌻 SANSAN TIME 第 ${game.ballCount} 球：2色スート＆継続抽選フィールド抽選中！`; }
    else { game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; if (game.ballCount === 4) game.patternIndex = pickRandomPattern(game.patternIndex); game.statusMessage = `第 ${game.ballCount} 球：外周フィールド抽選中…`; }
    if (game.ballCount === STEP_TARGETS.baccaratDrawStockBall) { for (const rec of game.bets.values()) if (rec.baccarat && rec.baccarat.choice === "draw") grantGameJpStep(rec.id, "baccarat", "method1", rec.baccarat.bet, 1.0, "🃏DRAW 31球到達"); syncAllPlayers(); scheduleSaveAll(); }
    game.phase = "ROLLING_OUTER";
  } else if (mode === "revival") { game.outerMode = "revival"; game.phase = "ROLLING_REVIVAL_OUTER"; game.statusMessage = "🔥 リバイバル外周抽選！成功で配当倍率、失敗でリターン倍率へ！"; }
  else if (mode === "jpc") { game.outerMode = "jpc"; game.phase = "ROLLING_JPC_OUTER"; game.statusMessage = "🌟 JPC外周抽選！3回入賞した枠が内周JACKPOT抽選へ進出！"; }
  ball.active = true; ball.mode = "outer"; ball.age = 0; ball.lockedIndex = null; ball.stickDuration = pickBallStickDuration();
  const a0 = Math.random() * Math.PI * 2, dir = Math.random() < 0.7 ? -1 : 1, speed = 11.4 + Math.random() * 2.6;
  ball.x = CX + Math.cos(a0) * 211; ball.y = CY + Math.sin(a0) * 211;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.15 + Math.random() * 0.25);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.15 + Math.random() * 0.25);
  sendSfx("launch");
}

function launchInnerBall(kind) {
  ball.active = true; ball.mode = "inner"; ball.age = 0; ball.lockedIndex = null; ball.stickDuration = pickBallStickDuration();
  const a0 = Math.random() * Math.PI * 2, dir = Math.random() < 0.7 ? 1 : -1, speed = 8.0 + Math.random() * 2.0;
  ball.x = CX + Math.cos(a0) * 91; ball.y = CY + Math.sin(a0) * 91;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.12 + Math.random() * 0.2);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.12 + Math.random() * 0.2);
  if (kind === "special") { game.spRevealed = true; game.spTeasing = false; game.phase = "ROLLING_SPECIAL"; game.statusMessage = `🌈 スペシャルタイム（SP枠：${SP_VARIANTS[game.spVariant].emoji}）内周抽選中…`; }
  else if (kind === "sansan_inner") { game.innerMode = "sansan_continue"; game.phase = "ROLLING_SANSAN_INNER"; game.statusMessage = `🌻 SANSAN TIME 継続抽選中！（終了枠：${game.sansanInnerSlots.filter((k) => k === "end").length}/6・JPCで全復活！）`; }
  else if (kind === "revival") { game.phase = "ROLLING_REVIVAL_INNER"; game.statusMessage = `🔥 リバイバル内周 ${game.innerMode === "revival_continue" ? "【配当倍率抽選】" : "【リターン倍率抽選】"} 抽選中…！`; }
  else if (kind === "jpc") { game.innerMode = "jpc"; game.phase = "ROLLING_JPC_INNER"; const stObj = game.jpc.stations.find((s) => s.num === game.jpc.challengerNum); game.statusMessage = `👑 ST.${game.jpc.challengerNum}（${stObj ? stObj.ownerName : ""}）内周JACKPOT抽選中！！`; }
  sendSfx("launch");
}

function startJpcPrep() {
  game.jpc.active = true;
  game.jpc.challengerNum = null;
  game.jpc.winnerStation = null;
  game.jpc.winnerName = "";
  game.jpc.winnerJpMult = 1;
  game.jpc.miniBets.clear();
  game.jpc.miniWinners = [];

  const seatedMap = new Map();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.playerId) continue;
    const p = players.get(c.playerId);
    if (p && p.stationNo && !seatedMap.has(p.stationNo)) {
      seatedMap.set(p.stationNo, p);
      if (p.jpSteps >= JPC_ENTRY_STEPS) p.jpcEnteredThisRound = true;
    }
  }

  const stations = [];
  for (let i = 1; i <= 10; i++) {
    const p = seatedMap.get(i) || null;
    const eligible = Boolean(p && p.jpSteps >= JPC_ENTRY_STEPS);
    stations.push({
      num: i,
      ownerId: eligible ? p.id : null,
      ownerName: p ? p.name : "未着席",
      seated: Boolean(p),
      eligible,
      count: 0,
    });
  }

  game.jpc.stations = stations;
  game.outerMode = "jpc";
  game.innerMode = "jpc";
  game.phase = "JPC_PREP";
  game.countdown = JPC_PREP_SEC;
  game.statusMessage = "🌟 JACKPOT CHANCE 開幕！（ミニJP予想受付中）";
  syncAllPlayers();
}

function resumeMainRoundAfterJpc() {
  game.jpc.active = false;
  if (game.sansanActive) { game.outerMode = "sansan"; game.innerMode = "sansan_continue"; } else { game.outerMode = "normal"; game.innerMode = "special"; }
  game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
  if (game.ballCount >= MAX_BALLS) { game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); sendSfx("special"); }
  else { game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = game.sansanActive ? "🌻 SANSAN TIME へ復帰します！（終了ポケット全復活済！）" : "通常ゲームへ復帰します（JPステップ＆JP枚数はOUTまで保持！）"; }
  syncAllPlayers();
}

function applySuitHits(suits, pairId = null, outerSingleSuit = null) {
  const logs = [];
  for (const s of suits) game.suitHits[s] += 1;
  if (outerSingleSuit) for (const s of SUITS) game.suitCombos[s] = (s === outerSingleSuit) ? (game.suitCombos[s] || 0) + 1 : 0; else game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  if (pairId) game.pairHits[pairId] = (game.pairHits[pairId] || 0) + 1;
  const triggeredSuits = [];
  for (const s of SUITS) { if (suits.includes(s)) { game.towerSuitStreaks[s] = (game.towerSuitStreaks[s] || 0) + 1; if (game.towerSuitStreaks[s] >= 3) triggeredSuits.push(s); } else game.towerSuitStreaks[s] = 0; }
  if (triggeredSuits.length > 0) {
    let totalAdd = 0; for (let i = 0; i < triggeredSuits.length; i++) totalAdd = round2(totalAdd + rollTowerOddsUp());
    game.towerOddsMult = round2(game.towerOddsMult + totalAdd); game.towerOddsUpSeq += 1;
    const addPct = Math.round(totalAdd * 100), maxStreak = Math.max(...triggeredSuits.map((s) => game.towerSuitStreaks[s]));
    const ev = { seq: game.towerOddsUpSeq, suits: triggeredSuits, addPct, totalBonusPct: Math.round((game.towerOddsMult - 1.0) * 100), newMult: game.towerOddsMult, maxStreak };
    game.lastTowerOddsUp = ev; broadcast({ type: "towerOddsUp", ...ev }); sendSfx("special");
    logs.push(`🗼${triggeredSuits.map((s) => SUIT_INFO[s].emoji).join("")}${maxStreak >= 4 ? "3連+" : "3連"}ODDSUP(+${addPct}%)`);
  }
  for (const rec of game.bets.values()) {
    if (!rec.tower) continue; const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch);
    if (!isPair) { if ((game.suitHits[ch] || 0) >= STEP_TARGETS.towerSingleStock) grantGameJpStep(rec.id, "tower", "method1", rec.tower.bet, 1.0, "🗼8段到達"); if (outerSingleSuit === ch && (game.suitCombos[ch] || 0) >= STEP_TARGETS.towerSingleLuckCombo) grantGameJpStep(rec.id, "tower", "method2", rec.tower.bet, 1.0, "🗼3連続HIT"); }
    else if (PAIR_BY_ID[ch]) { const pSuits = PAIR_BY_ID[ch].suits; if ((game.suitHits[pSuits[0]] || 0) + (game.suitHits[pSuits[1]] || 0) >= STEP_TARGETS.towerPairStockSum) grantGameJpStep(rec.id, "tower", "method1", rec.tower.bet, 1.0, "🗼合算13段"); if (pairId === ch) grantGameJpStep(rec.id, "tower", "method2", rec.tower.bet, 1.0, "🗼2色直撃"); }
  }
  const popEvents = [];
  if (pairId && game.balloon.current) {
    for (const sl of game.balloon.current.slots) if (sl.role === "pair" && !sl.popped && sl.pairId === pairId) { sl.hp -= 1; if (sl.hp <= 0) { sl.popped = true; game.balloon.totalRateA = round2(game.balloon.totalRateA + sl.rateA); game.balloon.totalRateB = round2(game.balloon.totalRateB + sl.rateB); game.balloon.poppedCount += 1; logs.push(`🎈2色バルーン大爆発(${PAIR_BY_ID[pairId].emoji})`); } popEvents.push({ col: sl.col, role: sl.role, suit: sl.suit, pairId: sl.pairId, poppedAll: sl.popped, remainHp: sl.hp }); }
  }
  for (const s of suits) {
    const cur = game.balloon.current; if (!cur) continue;
    const matching = cur.slots.filter((sl) => !sl.popped && sl.hp > 0 && sl.suit === s);
    if (matching.length === 0) { upgradeBalloonNextLayer(game.balloon.next); game.balloon.levelUpSeq += 1; logs.push(`🎈待機層LvUP(Lv+${game.balloon.next.levelUps})`); continue; }
    let nextPopped = false;
    for (const sl of matching) {
      sl.hp -= 1;
      if (sl.hp <= 0) { sl.popped = true; game.balloon.poppedCount += 1; if (sl.role === "next") nextPopped = true; else if (sl.role === "prize") { game.balloon.totalRateA = round2(game.balloon.totalRateA + sl.rateA); game.balloon.totalRateB = round2(game.balloon.totalRateB + sl.rateB); logs.push(`🎈${SUIT_INFO[s].emoji}割れ`); } else if (sl.role === "jp") { for (const rec of game.bets.values()) if (rec.balloon) grantGameJpStep(rec.id, "balloon", "method2", rec.balloon.bet, sl.jpMult, "🎈JPバルーン"); logs.push(`🎈⭐JPバルーン獲得！`); } }
      popEvents.push({ col: sl.col, role: sl.role, suit: sl.suit, pairId: sl.pairId, poppedAll: sl.popped, remainHp: sl.hp });
    }
    if (nextPopped) { game.balloon.current = game.balloon.next; game.balloon.stage = game.balloon.current.stage; game.balloon.next = createBalloonLayer(game.balloon.stage + 1); logs.push(`🎈NEXT→St.${game.balloon.stage}`); if (game.balloon.stage >= STEP_TARGETS.balloonStockStage) for (const rec of game.bets.values()) if (rec.balloon) grantGameJpStep(rec.id, "balloon", "method1", rec.balloon.bet, 1.0, "🎈St.7到達"); }
  }
  if (popEvents.length > 0) { game.balloon.popSeq += 1; game.balloon.lastPopEvents = popEvents; broadcast({ type: "balloonPop", popSeq: game.balloon.popSeq, events: popEvents, stage: game.balloon.stage }); }

  const drawnNums = []; let isDouble = false;
  for (const s of suits) { const n = consumeBingoNumberForSuit(s); if (n !== null) drawnNums.push(n); }
  if (!pairId && suits.length === 1 && Math.random() < BINGO_DOUBLE_OPEN_RATE) { const n2 = consumeBingoNumberForSuit(suits[0]); if (n2 !== null) { drawnNums.push(n2); isDouble = true; } }
  if (drawnNums.length > 0) {
    logs.push(`🔢${drawnNums.join(",")}${isDouble ? "(W!)" : ""}`);
    for (const [pid, card] of game.bingoCards.entries()) {
      const rec = game.bets.get(pid), bingoBet = rec && rec.bingo ? rec.bingo.bet : 0;
      for (const cell of card.cells) if (cell.num > 0 && drawnNums.includes(cell.num)) cell.opened = true;
      const prevLines = card.lines, winLines = getWinningBingoLines(card.cells), nl = winLines.length;
      card.lines = nl; card.winningLines = winLines;
      if (bingoBet > 0) {
        const openedCount = card.cells.filter((c) => c.opened).length;
        if (openedCount >= (card.type === "B" ? STEP_TARGETS.bingoStockCellsB : STEP_TARGETS.bingoStockCellsA)) grantGameJpStep(pid, "bingo", "method1", bingoBet, 1.0, `🔢${openedCount}マス開放`);
        const starCells = card.cells.filter((c) => c.star);
        if (starCells.length > 0 && starCells.every((c) => c.opened) && nl >= (card.type === "B" ? STEP_TARGETS.bingoLuckLinesB : STEP_TARGETS.bingoLuckLinesA)) grantGameJpStep(pid, "bingo", "method2", bingoBet, 1.0, `🔢⭐達成＆${nl}LINE`);
      }
      if (nl > prevLines) for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) c.send(JSON.stringify({ type: "bingoEvent", lines: nl, winningLines: winLines }));
    }
  }

  game.baccarat.drawMult = Math.min(9.9, round1(game.baccarat.drawMult + 0.2));
  if (suits.includes("sun") || suits.includes("drop")) {
    const newCard = randomSuit(), outCard = game.baccarat.playerCards.shift(); game.baccarat.playerCards.push(newCard); game.baccarat.playerInCard = newCard; game.baccarat.playerOutCard = outCard; game.baccarat.playerSlideSeq += 1;
    const h = evaluatePokerHand(game.baccarat.playerCards); game.baccarat.playerHand = h; game.baccarat.playerMult = Math.min(9.9, round1(game.baccarat.playerMult + h.add)); game.baccarat.playerUpdates += 1;
    if (game.baccarat.playerUpdates >= STEP_TARGETS.baccaratStockUpdates) for (const rec of game.bets.values()) if (rec.baccarat && rec.baccarat.choice === "player") grantGameJpStep(rec.id, "baccarat", "method1", rec.baccarat.bet, 1.0, "🃏13回更新");
    if (h.rank === 6) for (const rec of game.bets.values()) if (rec.baccarat && (rec.baccarat.choice === "player" || rec.baccarat.choice === "draw")) grantGameJpStep(rec.id, "baccarat", "method2", rec.baccarat.bet, 1.0, "🃏ファイブカード");
  }
  if (suits.includes("leaf") || suits.includes("flower")) {
    const newCard = randomSuit(), outCard = game.baccarat.bankerCards.shift(); game.baccarat.bankerCards.push(newCard); game.baccarat.bankerInCard = newCard; game.baccarat.bankerOutCard = outCard; game.baccarat.bankerSlideSeq += 1;
    const h = evaluatePokerHand(game.baccarat.bankerCards); game.baccarat.bankerHand = h; game.baccarat.bankerMult = Math.min(9.9, round1(game.baccarat.bankerMult + h.add)); game.baccarat.bankerUpdates += 1;
    if (game.baccarat.bankerUpdates >= STEP_TARGETS.baccaratStockUpdates) for (const rec of game.bets.values()) if (rec.baccarat && rec.baccarat.choice === "banker") grantGameJpStep(rec.id, "baccarat", "method1", rec.baccarat.bet, 1.0, "🃏13回更新");
    if (h.rank === 6) for (const rec of game.bets.values()) if (rec.baccarat && (rec.baccarat.choice === "banker" || rec.baccarat.choice === "draw")) grantGameJpStep(rec.id, "baccarat", "method2", rec.baccarat.bet, 1.0, "🃏ファイブカード");
  }
  updateBaccaratWinner(); persistActiveRound(serializeActiveRound()); syncAllPlayers(); scheduleSaveAll();
  return logs.join(" / ");
}

function resolveOuterHit(idx) {
  const key = getCurrentOuterPockets()[idx];
  if (game.outerMode === "sansan") {
    if (key === "special") { game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.history.push("🌈"); game.innerMode = "sansan_continue"; sendSfx("special"); game.nextAction = "sansan_inner"; game.phase = "INNER_DELAY"; game.countdown = INNER_DELAY_SEC; game.statusMessage = "🌻 SANSAN TIME 継続抽選へ！（JPC入賞で終了枠全復活！）"; return; }
    const pair = PAIR_BY_ID[key];
    if (pair) {
      game.history.push(pair.emoji); sendSfx("hit");
      const detail = applySuitHits(pair.suits, pair.id, null), msg = `🌻 SANSAN 第 ${game.ballCount} 球：${pair.label}${detail ? " [" + detail + "]" : ""}`;
      if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); sendSfx("special"); }
      else { game.nextAction = "outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; game.statusMessage = msg; }
    }
    return;
  }
  if (game.outerMode === "revival") {
    if (key === "rev_ok") { game.innerMode = "revival_continue"; game.revivalContPatternIdx = Math.floor(Math.random() * REVIVAL_CONTINUE_PATTERNS.length); sendSfx("special"); game.nextAction = "revival_inner"; game.phase = "INNER_DELAY"; game.countdown = INNER_DELAY_SEC; game.statusMessage = "🔥 リバイバル成功！！内周【配当倍率抽選】準備中…"; }
    else { game.innerMode = "revival_return"; game.revivalRetPatternIdx = Math.floor(Math.random() * REVIVAL_RETURN_PATTERNS.length); sendSfx("out"); game.nextAction = "revival_inner"; game.phase = "INNER_DELAY"; game.countdown = INNER_DELAY_SEC; game.statusMessage = "🍂 リバイバル失敗…内周【リターン倍率抽選】準備中…"; }
    return;
  }
  if (game.outerMode === "jpc") {
    const stNum = parseInt(key.replace("st_", ""), 10), stObj = game.jpc.stations.find((s) => s.num === stNum);
    if (stObj) { stObj.count += 1; sendSfx("hit"); if (stObj.count >= 3) { game.jpc.challengerNum = stNum; game.nextAction = "jpc_inner"; game.phase = "INNER_DELAY"; game.countdown = INNER_DELAY_SEC; game.statusMessage = `👑 ST.${stNum}（${stObj.ownerName}）3回達成！内周JACKPOT抽選 準備中…`; } else { game.nextAction = "jpc_outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; game.statusMessage = `🌟 ST.${stNum}（${stObj.ownerName}）${stObj.count}/3！`; } }
    return;
  }
  const info = SUIT_INFO[key];
  if (key === "out") {
    game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.towerSuitStreaks = { sun: 0, drop: 0, leaf: 0, flower: 0 };
    if (game.ballCount <= 3) {
      game.firstThreeOuts += 1; game.history.push("🌱");
      if (game.firstThreeOuts === 3) { serverStats.ballsSinceLastJpc = 0; sendSfx("special"); sendBanner("JACKPOT CHANCE", "3球連続OUT達成！強制突入！！", "jpc", 3500); scheduleSaveAll(); startJpcPrep(); }
      else { sendSfx("guard"); game.nextAction = "outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; game.statusMessage = `第 ${game.ballCount} 球：🍂OUT無効（${game.firstThreeOuts}/3 強制JPCリーチ中）`; }
      return;
    }
    if (game.ballCount <= 10 && !game.revivalUsed) { game.history.push("🍂"); game.pendingEndText = `第 ${game.ballCount} 球：🍂枯れ葉OUTで終了`; game.pendingReturnMult = 0; sendSfx("out"); game.phase = "REVIVAL_SILENCE"; game.countdown = REVIVAL_SILENCE_SEC; game.statusMessage = "……"; return; }
    game.history.push("🍂"); sendSfx("out"); finishRound(`第 ${game.ballCount} 球：🍂枯れ葉OUTで終了`, 0); return;
  }
  if (key === "special") { game.suitCombos = { sun: 0, drop: 0, leaf: 0, flower: 0 }; game.history.push("🌈"); game.innerMode = "special"; game.spVariant = rollDynamicSpVariant(); game.spRevealed = false; game.spTeasing = false; sendSfx("special"); game.nextAction = "special"; game.phase = "INNER_DELAY"; game.countdown = INNER_DELAY_SEC; game.statusMessage = "🌈 スペシャルタイム！まもなくSP枠の中身が公開されます…"; return; }
  game.history.push(info.emoji); sendSfx("hit");
  const detail = applySuitHits([key], null, key), msg = `第 ${game.ballCount} 球：${info.emoji}${info.name} HIT！${detail ? " [" + detail + "]" : ""}`;
  if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); sendSfx("special"); }
  else { game.nextAction = "outer"; game.phase = "LAUNCH_PAUSE"; game.countdown = LAUNCH_PAUSE_SEC; game.statusMessage = msg; }
}

function resolveInnerHit(idx) {
  const res = getCurrentInnerPockets()[idx];
  if (game.innerMode === "sansan_continue") {
    if (res.kind === "keep") {
      game.sansanInnerSlots[idx] = "end"; game.history.push("🌻継続"); sendSfx("special");
      if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); }
      else { game.outerMode = "sansan"; game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = `🌻 SANSAN TIME 継続！！（この枠は終了ポケットへ変化：計${game.sansanInnerSlots.filter((k) => k === "end").length}個）`; }
    } else if (res.kind === "end") { game.history.push("🔚終了"); sendSfx("out"); finishRound("🌻 SANSAN TIME 終了ポケットに入賞！ラウンド終了", 0); }
    else if (res.kind === "jpc") { game.sansanInnerSlots = game.sansanInnerSlots.map((k) => (k === "end" ? "keep" : k)); serverStats.ballsSinceLastJpc = 0; game.history.push("🌟JPC"); sendSfx("special"); sendBanner("JACKPOT CHANCE", "終了ポケット全復活＆JPC突入！！", "jpc", 3800); scheduleSaveAll(); startJpcPrep(); }
    return;
  }
  if (game.innerMode === "jpc") {
    const winStation = Number(game.jpc.challengerNum), stObj = game.jpc.stations.find((s) => s.num === winStation);
    if (res.isJp) {
      const jpMult = res.jpMult || 1, ownerPlayer = stObj && stObj.ownerId ? players.get(stObj.ownerId) : null, prize = (ownerPlayer ? Math.max(0, Math.floor(ownerPlayer.jpValue || 0)) : 0) * jpMult;
      const miniWins = {}, miniWinners = [];
      if (ownerPlayer) { ownerPlayer.medals += prize; for (const c of wss.clients) if (c.readyState === 1 && c.playerId === ownerPlayer.id) c.send(JSON.stringify({ type: "myJpWin", station: winStation, prize, jpMult })); }
      for (const [pid, mb] of game.jpc.miniBets.entries()) {
        const pl = players.get(pid); if (!pl) continue;
        const won = Number(mb.station) === winStation, win = won ? mb.bet * 10 : 0;
        if (won) { pl.medals += win; recordPoStat(0, win); miniWins[pid] = win; miniWinners.push({ id: pid, name: pl.name, station: mb.station, bet: mb.bet, win }); }
        for (const c of wss.clients) if (c.readyState === 1 && c.playerId === pid) c.send(JSON.stringify({ type: "miniJpResult", won, station: mb.station, winStation, bet: mb.bet, win }));
      }
      game.jpc.winnerStation = winStation; game.jpc.winnerName = stObj ? stObj.ownerName : `ST.${winStation}`; game.jpc.winnerJpMult = jpMult; game.jpc.miniWinners = miniWinners;
      game.roundJpcLogs.push({ ballCount: game.ballCount, jpMult, winnerStation: winStation, winnerName: game.jpc.winnerName, winnerId: stObj ? stObj.ownerId : null, jpPrize: prize, miniWins });
      sendSfx("special"); const miniNote = miniWinners.length > 0 ? ` / ミニJP的中 ${miniWinners.length}名！` : "";
      sendBanner(jpMult === 2 ? "SUPER JACKPOT ×2!!" : "JACKPOT!!", `ST.${winStation} ${game.jpc.winnerName} 当選！${miniNote}`, "jpc", 4500);
      syncAllPlayers(); scheduleSaveAll(); game.phase = "JPC_RESULT"; game.countdown = JPC_RESULT_SEC;
      game.statusMessage = `👑 ${jpMult === 2 ? "JP 2倍" : "JACKPOT"} 当選！ST.${winStation}（${game.jpc.winnerName}）${miniNote}`;
    } else {
      if (stObj) stObj.count = 2; game.jpc.challengerNum = null; sendSfx("out"); game.outerMode = "jpc"; game.nextAction = "jpc_outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC;
      game.statusMessage = `💨 MISS！ST.${stObj ? stObj.num : ""}はリーチ(2/3)へ戻り外周抽選を再開！`;
    }
    return;
  }
  if (game.innerMode === "special") {
    sendSfx("special");
    if (res.suits) {
      const detail = applySuitHits(res.suits, res.id, null); game.history.push(res.emoji);
      const msg = `🌈 スペシャル結果：${res.label}${detail ? " [" + detail + "]" : ""}`;
      if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); }
      else { game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = msg; }
    } else if (res.multAdd) {
      game.bonusMult = round2(game.bonusMult + res.multAdd); game.history.push(`✨${res.emoji}`); syncAllPlayers();
      const msg = `🌈 SP枠ヒット：${res.label}`;
      if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); }
      else { game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = msg; }
    } else if (res.isJpc) { serverStats.ballsSinceLastJpc = 0; game.history.push("🌟JPC"); sendBanner("JACKPOT CHANCE", "即割り込みJPC開催！！", "jpc", 3500); scheduleSaveAll(); startJpcPrep(); }
    else if (res.isSansan) {
      game.sansanActive = true; game.sansanOuterPockets = createSansanOuterPockets(); game.sansanInnerSlots = ["jpc","keep","keep","keep","keep","keep","keep"];
      game.outerMode = "sansan"; game.innerMode = "sansan_continue"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
      game.history.push("🌻SS"); sendBanner("SANSAN TIME", "全枠2色スート＆スペシャル1/5 突入！！", "sansan", 4200);
      if (game.ballCount >= MAX_BALLS) { game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！"; game.pendingReturnMult = 0; game.phase = "PERFECT_HOLD"; game.countdown = PERFECT_HOLD_SEC; game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！"; sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200); }
      else { game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = "🌻 SANSAN TIME 突入！！専用盤面へ切り替わります！"; }
    }
    return;
  }
  if (game.innerMode === "revival_continue") { sendSfx("special"); if (res.multAdd > 0) game.bonusMult = round2(game.bonusMult + res.multAdd); game.patternIndex = pickRandomPattern(game.patternIndex); game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false; syncAllPlayers(); game.nextAction = "outer"; game.phase = "ZOOM_OUT_DELAY"; game.countdown = ZOOM_OUT_SEC; game.statusMessage = `🔥 復活完了！${res.label}（続行！）`; return; }
  if (game.innerMode === "revival_return") { sendSfx(res.retMult > 0 ? "special" : "out"); finishRound(`🔥 リターン抽選結果：${res.label}`, res.retMult || 0); }
}

function finishRound(reasonText, returnMult = 0) {
  game.lastReturnMult = returnMult; game.sansanActive = false; game.sansanOuterPockets = []; game.sansanInnerSlots = [];
  game.outerMode = "normal"; game.innerMode = "special"; game.spVariant = "hidden"; game.spRevealed = false; game.spTeasing = false;
  for (const p of players.values()) if (p.jpcEnteredThisRound) { p.jpSteps = 0; p.jpValue = 0; p.jpcEnteredThisRound = false; }
  const participantIds = new Set([...game.bets.keys(), ...game.roundMiniTotalBets.keys()]);
  for (const l of game.roundJpcLogs) { if (l.winnerId) participantIds.add(l.winnerId); if (l.miniWins) for (const pid of Object.keys(l.miniWins)) participantIds.add(pid); }
  const results = []; let roundOut = 0;
  for (const pid of participantIds) {
    const rec = game.bets.get(pid), sum = calcPlayerBetsSummary(pid), grandBet = sum.totalBet + sum.miniJpTotalBet, jpcAndMiniWin = sum.jpcPayout + sum.miniJpPayout;
    if (grandBet <= 0 && jpcAndMiniWin <= 0) continue;
    const pl = players.get(pid);
    if (rec && rec.baccarat && game.baccarat.winner === rec.baccarat.choice) {
      const ch = rec.baccarat.choice, pRank = game.baccarat.playerHand.rank, bRank = game.baccarat.bankerHand.rank;
      if (ch === "player" && pRank >= 5) grantGameJpStep(pid, "baccarat", "method2", rec.baccarat.bet, 1.0, "🃏高役勝利");
      else if (ch === "banker" && bRank >= 5) grantGameJpStep(pid, "baccarat", "method2", rec.baccarat.bet, 1.0, "🃏高役勝利");
      else if (ch === "draw" && pRank >= 4 && bRank >= 4) grantGameJpStep(pid, "baccarat", "method2", rec.baccarat.bet, 1.0, "🃏高役DRAW");
    }
    const pay = sum.totalPayout + sum.returnBonus;
    if (pl && pay > 0) pl.medals += pay;
    roundOut += pay;
    results.push({ id: pid, name: (pl && pl.name) || (rec && rec.name) || "プレイヤー", totalBet: grandBet, payout: pay + jpcAndMiniWin, returnBonus: sum.returnBonus, jpcPayout: jpcAndMiniWin });
  }
  recordPoStat(0, roundOut); results.sort((a, b) => b.payout - a.payout); game.lastResults = results;
  game.phase = "RESULT"; game.countdown = RESULT_SEC; game.statusMessage = reasonText;
  persistActiveRound(null); sendSfx("finish"); syncAllPlayers(); scheduleSaveAll();
}

function stepPhysics(dt) {
  outerAngle += OUTER_OMEGA * (dt * 60); innerAngle += INNER_OMEGA * (dt * 60);
  if (collectFlash > 0) collectFlash = Math.max(0, collectFlash - dt * 2.5);
  for (let i = rimFlashes.length - 1; i >= 0; i--) { rimFlashes[i].alpha -= dt * 3.5; if (rimFlashes[i].alpha <= 0) rimFlashes.splice(i, 1); }
  if (!ball.active) return;
  if (ball.lockedIndex !== null) {
    const pos = ball.mode === "outer" ? getOuterPocketPos(ball.lockedIndex) : getInnerPocketPos(ball.lockedIndex);
    ball.x = pos.x; ball.y = pos.y; ball.lockAge += dt;
    if (game.phase === "COLLECTING" && ball.lockAge >= HIT_FLASH_SEC) if (normalizeAngleDiff(pos.angle, COLLECTION_ANGLE) < 0.085 || ball.lockAge > HIT_FLASH_SEC + 9.5) onBallCollected();
    return;
  }
  ball.age += dt;
  const isOuter = ball.mode === "outer", substeps = 3, sdt = dt / substeps, stepScale = sdt * 60;
  const rMax = (isOuter ? R_OUTER_WALL : R_INNER_WALL) - BALL_R, rMin = (isOuter ? R_MID_WALL : R_HUB) + BALL_R;
  const rRing = isOuter ? R_OUTER_POCKET_RING : R_INNER_POCKET_RING, pocketR = isOuter ? OUTER_POCKET_R : INNER_POCKET_R;
  const pocketCount = isOuter ? 20 : getCurrentInnerPockets().length, omega = isOuter ? OUTER_OMEGA : INNER_OMEGA, inwardPull = isOuter ? 0.30 : 0.36;
  const settleStart = Math.max(2.6, ball.stickDuration - 1.8), inStickPhase = ball.age < settleStart, cruiseCutoff = Math.min(4.8, settleStart * 0.45);
  for (let s = 0; s < substeps; s++) {
    const dx = ball.x - CX, dy = ball.y - CY, dist = Math.hypot(dx, dy) || 0.001, nx = dx / dist, ny = dy / dist;
    if (dist > rRing) { ball.vx -= nx * inwardPull * stepScale; ball.vy -= ny * inwardPull * stepScale; }
    else { const push = (rRing - dist) * 0.011 * stepScale; ball.vx += nx * push; ball.vy += ny * push; }
    const drag = inStickPhase ? (ball.age < cruiseCutoff ? 0.9988 : 0.9984) : (ball.age < ball.stickDuration + 1.5 ? 0.9910 : 0.9840);
    const dragStep = Math.pow(drag, stepScale); ball.vx *= dragStep; ball.vy *= dragStep;
    if (inStickPhase && ball.age > cruiseCutoff) { const spd = Math.hypot(ball.vx, ball.vy), minSpd = isOuter ? 4.3 : 3.2; if (spd < minSpd && spd > 0.01) { const boost = 1 + (minSpd - spd) * 0.04 * stepScale; ball.vx *= boost; ball.vy *= boost; } }
    let nearestIdx = 0, nearestDist = Infinity, nearestPos = null;
    for (let i = 0; i < pocketCount; i++) { const p = isOuter ? getOuterPocketPos(i) : getInnerPocketPos(i), d = Math.hypot(ball.x - p.x, ball.y - p.y); if (d < nearestDist) { nearestDist = d; nearestIdx = i; nearestPos = p; } }
    const pvx = -omega * (nearestPos.y - CY), pvy = omega * (nearestPos.x - CX), rvx = ball.vx - pvx, rvy = ball.vy - pvy, relSpeed = Math.hypot(rvx, rvy);
    if (nearestDist < pocketR * 1.25) {
      const canDrop = !inStickPhase && (relSpeed < 2.8 || (ball.age > ball.stickDuration + 0.8 && relSpeed < 4.0));
      if (!canDrop && nearestDist > pocketR * 0.35) {
        const lx = (ball.x - nearestPos.x) / (nearestDist || 0.001), ly = (ball.y - nearestPos.y) / (nearestDist || 0.001), kick = (0.34 + Math.random() * 0.18) * stepScale;
        ball.vx += lx * kick - ly * 0.10 * stepScale + (Math.random() - 0.5) * 0.10; ball.vy += ly * kick + lx * 0.10 * stepScale + (Math.random() - 0.5) * 0.10;
        ball.vx *= Math.pow(0.985, stepScale); ball.vy *= Math.pow(0.985, stepScale);
        const now = Date.now(); if (now - ball.lastRimSound > 130) { sendSfx("rim"); rimFlashes.push({ x: nearestPos.x, y: nearestPos.y, alpha: 0.9 }); if (rimFlashes.length > 6) rimFlashes.shift(); ball.lastRimSound = now; }
      } else if (canDrop) { ball.vx += (nearestPos.x - ball.x) * 0.10 * stepScale - rvx * 0.09 * stepScale; ball.vy += (nearestPos.y - ball.y) * 0.10 * stepScale - rvy * 0.09 * stepScale; }
    } else if (!inStickPhase) { ball.vx += (nearestPos.x - ball.x) * 0.022 * stepScale; ball.vy += (nearestPos.y - ball.y) * 0.022 * stepScale; }
    ball.x += ball.vx * stepScale; ball.y += ball.vy * stepScale;
    const d2 = Math.hypot(ball.x - CX, ball.y - CY) || 0.001, rx = (ball.x - CX) / d2, ry = (ball.y - CY) / d2;
    if (d2 > rMax) { ball.x = CX + rx * rMax; ball.y = CY + ry * rMax; const vn = ball.vx * rx + ball.vy * ry; if (vn > 0) { ball.vx -= 1.55 * vn * rx; ball.vy -= 1.55 * vn * ry; } }
    else if (d2 < rMin) { ball.x = CX + rx * rMin; ball.y = CY + ry * rMin; const vn = ball.vx * rx + ball.vy * ry; if (vn < 0) { ball.vx -= 1.65 * vn * rx + (Math.random() - 0.5) * 0.15; ball.vy -= 1.65 * vn * ry + (Math.random() - 0.5) * 0.15; } }
    const finalRel = Math.hypot(ball.vx - pvx, ball.vy - pvy);
    if ((!inStickPhase && nearestDist < pocketR * 0.62 && finalRel < 2.6) || (ball.age > ball.stickDuration + 1.2 && nearestDist < pocketR * 0.90 && finalRel < 3.8) || ball.age > ball.stickDuration + 3.0) {
      ball.lockedIndex = nearestIdx; ball.x = nearestPos.x; ball.y = nearestPos.y; onPocketLanded(isOuter, nearestIdx); return;
    }
  }
}

function ensureBetRecord(player) { if (!game.bets.has(player.id)) game.bets.set(player.id, { id: player.id, name: player.name, balloon: null, bingo: null, tower: null, baccarat: null }); return game.bets.get(player.id); }
function refundAllCurrentBets(player) { const rec = game.bets.get(player.id); if (!rec) return 0; let refunded = 0; for (const gKey of ["balloon","bingo","tower","baccarat"]) if (rec[gKey]) { refunded += rec[gKey].bet; player.medals += rec[gKey].bet; rec[gKey] = null; } return refunded; }

wss.on("connection", (ws, req) => {
  ws.netPlayerId = getNetworkPlayerId(req);
  ws.lastChatAt = 0;
  ws.on("close", () => { if (ws.playerId) releaseStationIfDisconnected(ws.playerId); });

  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === "join") {
      const pid = ws.netPlayerId; ws.playerId = pid; const stNo = assignStationToPlayer(pid);
      let discordName = null;
      if (msg.authToken && pendingAuth.has(msg.authToken)) { const auth = pendingAuth.get(msg.authToken); pendingAuth.delete(msg.authToken); if (auth.expiresAt > Date.now() && auth.name) discordName = auth.name; }
      if (!players.has(pid)) {
        players.set(pid, { id: pid, name: discordName || String(msg.name || "").trim().slice(0, 12) || `プレイヤー${guestCounter++}`, medals: INITIAL_MEDALS, isDiscord: Boolean(discordName), jpSteps: 0, jpValue: 0, pendingCompensation: 0, stationNo: stNo, bingoType: "A", balloonType: "A", lastRoundBets: null, jpcEnteredThisRound: false });
        scheduleSaveAll();
      } else {
        const p = players.get(pid); p.stationNo = stNo;
        if (discordName) { p.name = discordName; p.isDiscord = true; scheduleSaveAll(); }
      }
      const p = players.get(pid);
      sendPlayerUpdate(ws, p); ws.send(JSON.stringify(buildSnapshot())); sendMyRoundState(ws); ws.send(JSON.stringify({ type: "chatHistory", messages: chatHistory }));
      if (p.pendingCompensation > 0) { const comp = p.pendingCompensation; p.pendingCompensation = 0; scheduleSaveAll(); ws.send(JSON.stringify({ type: "compensationNotice", amount: comp })); }
      return;
    }

    const player = ws.playerId ? players.get(ws.playerId) : null;
    if (!player) return;

    if (msg.type === "chat") {
      const now = Date.now(); if (now - ws.lastChatAt < 700) return;
      const text = String(msg.text || "").replace(/\r?\n/g, " ").trim().slice(0, 100); if (!text) return;
      ws.lastChatAt = now;
      const entry = { id: `${now}_${Math.random().toString(36).slice(2, 7)}`, playerId: player.id, stationNo: player.stationNo || 1, name: player.name, text, time: getJstTimeString() };
      chatHistory.push(entry); if (chatHistory.length > MAX_CHAT_HISTORY) chatHistory.shift();
      broadcast({ type: "chatMessage", message: entry });
      return;
    }

    if (msg.type === "setName" && !player.isDiscord) { const cleanName = String(msg.name || "").trim().slice(0, 12); if (cleanName) { player.name = cleanName; if (game.bets.has(player.id)) game.bets.get(player.id).name = cleanName; scheduleSaveAll(); syncPlayerClients(player.id); } return; }
    if (msg.type === "setGameType") { if (game.phase !== "BETTING") return; const t = msg.variant === "B" ? "B" : "A"; if (msg.game === "bingo") { player.bingoType = t; getOrCreateBingoCard(player.id, t); const rec = game.bets.get(player.id); if (rec && rec.bingo) rec.bingo.type = t; scheduleSaveAll(); syncPlayerClients(player.id); } else if (msg.game === "balloon") { player.balloonType = t; const rec = game.bets.get(player.id); if (rec && rec.balloon) rec.balloon.type = t; scheduleSaveAll(); syncPlayerClients(player.id); } return; }
    if (msg.type === "changeChoice") { if (game.phase !== "BETTING") return; const rec = game.bets.get(player.id); if (!rec) return; if (msg.game === "tower" && rec.tower && [...SUITS, ...PAIR_IDS].includes(msg.choice)) { rec.tower.choice = msg.choice; syncPlayerClients(player.id); broadcast(buildSnapshot()); } else if (msg.game === "baccarat" && rec.baccarat && ["player","banker","draw"].includes(msg.choice)) { rec.baccarat.choice = msg.choice; syncPlayerClients(player.id); broadcast(buildSnapshot()); } return; }

    if (msg.type === "addBet") {
      if (game.phase !== "BETTING") return;
      const gKey = msg.game; if (!["balloon","bingo","tower","baccarat"].includes(gKey)) return;
      const addAmt = Math.floor(Number(msg.addAmount) || 0); if (!ALLOWED_ADD_BETS.includes(addAmt)) return;
      const rec = ensureBetRecord(player), curBet = rec[gKey] ? rec[gKey].bet : 0;
      if (curBet >= MAX_BET) { ws.send(JSON.stringify({ type: "notice", text: "このゲームの最大ベット（1,000枚）に達しています。" })); return; }
      const actualAdd = Math.min(Math.min(addAmt, MAX_BET - curBet), Math.floor(player.medals / 10) * 10);
      if (actualAdd < MIN_BET) { ws.send(JSON.stringify({ type: "notice", text: "所持メダルが足りません。" })); return; }
      player.medals -= actualAdd; const newBet = curBet + actualAdd;
      if (gKey === "tower") rec.tower = { bet: newBet, choice: [...SUITS, ...PAIR_IDS].includes(msg.choice) ? msg.choice : ((rec.tower && rec.tower.choice) || "sun") };
      else if (gKey === "baccarat") rec.baccarat = { bet: newBet, choice: ["player","banker","draw"].includes(msg.choice) ? msg.choice : ((rec.baccarat && rec.baccarat.choice) || "player") };
      else if (gKey === "bingo") { const v = msg.variant === "B" ? "B" : (msg.variant === "A" ? "A" : (player.bingoType || "A")); player.bingoType = v; rec.bingo = { bet: newBet, type: v }; getOrCreateBingoCard(player.id, v); }
      else if (gKey === "balloon") { const v = msg.variant === "B" ? "B" : (msg.variant === "A" ? "A" : (player.balloonType || "A")); player.balloonType = v; rec.balloon = { bet: newBet, type: v }; }
      scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); return;
    }

    if (msg.type === "cancelAllBets") { if (game.phase !== "BETTING") return; if (refundAllCurrentBets(player) > 0) { scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); } return; }
    if (msg.type === "allBet50") {
      if (game.phase !== "BETTING") return;
      const rec = ensureBetRecord(player), games = ["balloon","bingo","tower","baccarat"], addPlan = {}; let totalNeeded = 0;
      for (const g of games) { const add = Math.min(50, MAX_BET - (rec[g] ? rec[g].bet : 0)); addPlan[g] = add; totalNeeded += add; }
      if (totalNeeded <= 0) { ws.send(JSON.stringify({ type: "notice", text: "全ゲーム最大ベット（1,000枚）に達しています。" })); return; }
      if (player.medals < totalNeeded) { ws.send(JSON.stringify({ type: "notice", text: `メダルが足りません（All +50には計${totalNeeded}枚必要です）。` })); return; }
      player.medals -= totalNeeded;
      if (addPlan.balloon > 0) rec.balloon = { bet: (rec.balloon ? rec.balloon.bet : 0) + addPlan.balloon, type: (rec.balloon && rec.balloon.type) || player.balloonType || "A" };
      if (addPlan.bingo > 0) { const vt = (rec.bingo && rec.bingo.type) || player.bingoType || "A"; rec.bingo = { bet: (rec.bingo ? rec.bingo.bet : 0) + addPlan.bingo, type: vt }; getOrCreateBingoCard(player.id, vt); }
      if (addPlan.tower > 0) rec.tower = { bet: (rec.tower ? rec.tower.bet : 0) + addPlan.tower, choice: (rec.tower && rec.tower.choice) || ([...SUITS, ...PAIR_IDS].includes(msg.towerChoice) ? msg.towerChoice : "sun") };
      if (addPlan.baccarat > 0) rec.baccarat = { bet: (rec.baccarat ? rec.baccarat.bet : 0) + addPlan.baccarat, choice: (rec.baccarat && rec.baccarat.choice) || (["player","banker","draw"].includes(msg.baccaratChoice) ? msg.baccaratChoice : "player") };
      scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); return;
    }

    if (msg.type === "rebet") {
      if (game.phase !== "BETTING") return;
      const last = player.lastRoundBets; if (!last) { ws.send(JSON.stringify({ type: "notice", text: "前回のベット履歴がありません。" })); return; }
      const prevRec = game.bets.get(player.id), backup = prevRec ? { balloon: prevRec.balloon ? { ...prevRec.balloon } : null, bingo: prevRec.bingo ? { ...prevRec.bingo } : null, tower: prevRec.tower ? { ...prevRec.tower } : null, baccarat: prevRec.baccarat ? { ...prevRec.baccarat } : null } : null;
      const needed = (last.balloon ? last.balloon.bet : 0) + (last.bingo ? last.bingo.bet : 0) + (last.tower ? last.tower.bet : 0) + (last.baccarat ? last.baccarat.bet : 0);
      if (needed <= 0) return;
      const refunded = refundAllCurrentBets(player);
      if (player.medals < needed) { if (backup && prevRec) { player.medals -= refunded; Object.assign(prevRec, backup); } ws.send(JSON.stringify({ type: "notice", text: `メダルが足りません（リベットには計${needed.toLocaleString()}枚必要です）。` })); return; }
      player.medals -= needed; if (last.balloon) player.balloonType = last.balloon.type || "A"; if (last.bingo) player.bingoType = last.bingo.type || "A";
      game.bets.set(player.id, { id: player.id, name: player.name, balloon: last.balloon ? { ...last.balloon } : null, bingo: last.bingo ? { ...last.bingo } : null, tower: last.tower ? { ...last.tower } : null, baccarat: last.baccarat ? { ...last.baccarat } : null });
      if (last.bingo) getOrCreateBingoCard(player.id, player.bingoType);
      scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); return;
    }

    if (msg.type === "cancelMiniJpBet") { if (game.phase !== "JPC_PREP") return; const prev = game.jpc.miniBets.get(player.id); if (prev) { player.medals += prev.bet; serverStats.recentIn = Math.max(0, serverStats.recentIn - prev.bet); game.roundMiniTotalBets.set(player.id, Math.max(0, (game.roundMiniTotalBets.get(player.id) || 0) - prev.bet)); game.jpc.miniBets.delete(player.id); scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); } return; }
    if (msg.type === "changeMiniJpStation") { if (game.phase !== "JPC_PREP") return; const st = Math.floor(Number(msg.station) || 0), prev = game.jpc.miniBets.get(player.id); if (prev && st >= 1 && st <= 10) { prev.station = st; syncPlayerClients(player.id); broadcast(buildSnapshot()); } return; }
    if (msg.type === "addMiniJpBet") {
      if (game.phase !== "JPC_PREP") { ws.send(JSON.stringify({ type: "notice", text: "ミニJP予想の受付は終了しました。" })); return; }
      const station = Math.floor(Number(msg.station) || 0), addAmt = Math.floor(Number(msg.addAmount) || 0);
      if (station < 1 || station > 10 || !ALLOWED_ADD_BETS.includes(addAmt)) return;
      const prev = game.jpc.miniBets.get(player.id), curBet = prev ? prev.bet : 0;
      if (curBet >= MAX_BET) { ws.send(JSON.stringify({ type: "notice", text: "ミニJPの最大ベット（1,000枚）に達しています。" })); return; }
      const actualAdd = Math.min(Math.min(addAmt, MAX_BET - curBet), Math.floor(player.medals / 10) * 10);
      if (actualAdd < MIN_BET) { ws.send(JSON.stringify({ type: "notice", text: "所持メダルが足りません。" })); return; }
      player.medals -= actualAdd; recordPoStat(actualAdd, 0); addSansanJpContribution(actualAdd);
      game.roundMiniTotalBets.set(player.id, (game.roundMiniTotalBets.get(player.id) || 0) + actualAdd);
      game.jpc.miniBets.set(player.id, { station, bet: curBet + actualAdd });
      scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); return;
    }
    if (msg.type === "cancelBet") { if (game.phase !== "BETTING") return; const gKey = msg.game; if (!["balloon","bingo","tower","baccarat"].includes(gKey)) return; const rec = game.bets.get(player.id); if (rec && rec[gKey]) { player.medals += rec[gKey].bet; rec[gKey] = null; scheduleSaveAll(); syncPlayerClients(player.id); broadcast(buildSnapshot()); } }
  });
});

// --- メイン常時稼働ループ ---
const TICK_DT = 1 / 60;
let tickCount = 0;

setInterval(() => {
  if (game.phase === "SANSAN_JP") {
    stepSansanJp();
    tickCount += 1;
    if (tickCount % 2 === 0 && wss.clients.size > 0) broadcast(buildSnapshot());
    return;
  }

  if (["BETTING", "OUTER_DELAY", "INNER_DELAY", "ZOOM_OUT_DELAY", "LAUNCH_PAUSE", "REVIVAL_SILENCE", "JPC_PREP", "JPC_RESULT", "PERFECT_HOLD", "RESULT"].includes(game.phase)) {
    game.countdown -= TICK_DT;
    if (game.phase === "INNER_DELAY" && game.nextAction === "special") {
      if (!game.spTeasing && !game.spRevealed && game.countdown <= 3.0 && game.countdown > 2.0) { game.spTeasing = true; sendSfx("sp_tease"); game.statusMessage = "🌈 SP枠の抽選中……！！"; }
      if (!game.spRevealed && game.countdown <= 2.0) { game.spTeasing = false; game.spRevealed = true; sendSfx("sp_reveal"); game.statusMessage = `🌈 SP枠オープン：【 ${SP_VARIANTS[game.spVariant].emoji} 】出現！！`; }
    }

    if (game.countdown <= 0) {
      if (game.phase === "BETTING") { lockBetsForRoundStart(); sendBanner("START", `今回の参加人数：${getActiveParticipantsCount()}人`, "gold", 3000); game.nextAction = "outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; game.statusMessage = "まもなく第1球を発射します…"; }
      else if (game.phase === "ZOOM_OUT_DELAY") { game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; game.statusMessage = game.nextAction === "jpc_outer" ? "まもなくJPC外周ボールを発射します…" : game.sansanActive ? "🌻 SANSAN TIME まもなく次のボールを発射します…" : "まもなく次のボールを発射します…"; }
      else if (game.phase === "OUTER_DELAY") { const act = game.nextAction; game.nextAction = null; if (act === "outer") launchOuterBall("normal"); else if (act === "revival_outer") launchOuterBall("revival"); else if (act === "jpc_outer") launchOuterBall("jpc"); }
      else if (game.phase === "INNER_DELAY") { const act = game.nextAction; game.nextAction = null; if (act === "special") launchInnerBall("special"); else if (act === "sansan_inner") launchInnerBall("sansan_inner"); else if (act === "revival_inner") launchInnerBall("revival"); else if (act === "jpc_inner") launchInnerBall("jpc"); }
      else if (game.phase === "LAUNCH_PAUSE") { const act = game.nextAction; game.nextAction = null; if (act === "outer") launchOuterBall("normal"); else if (act === "jpc_outer") launchOuterBall("jpc"); }
      else if (game.phase === "REVIVAL_SILENCE") {
        if (Math.random() < getDynamicRevivalTriggerRate()) { game.revivalUsed = true; game.outerMode = "revival"; sendSfx("revival_trigger"); sendBanner("REVIVAL CHANCE", "復活ポケットを狙え！", "revival", 3200); game.nextAction = "revival_outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; game.statusMessage = "🔥 REVIVAL CHANCE 発動！外周抽選へ！"; }
        else finishRound(game.pendingEndText, game.pendingReturnMult);
      } else if (game.phase === "JPC_PREP") {
        const jpcIds = new Set(); for (const st of game.jpc.stations) if (st.ownerId) jpcIds.add(st.ownerId); for (const pid of game.jpc.miniBets.keys()) jpcIds.add(pid);
        sendBanner("START", `今回の参加人数：${jpcIds.size}人`, "jpc", 3000); game.nextAction = "jpc_outer"; game.phase = "OUTER_DELAY"; game.countdown = OUTER_DELAY_SEC; game.statusMessage = "🌟 JPC外周抽選 まもなく発射…";
      } else if (game.phase === "JPC_RESULT") resumeMainRoundAfterJpc();
      else if (game.phase === "PERFECT_HOLD") finishRound(game.pendingEndText, game.pendingReturnMult);
      else if (game.phase === "RESULT") {
        if (Date.now() >= nextSansanJpAt && wss.clients.size > 0) { if (!startSansanJackpotGame()) resetForNextRound(); }
        else resetForNextRound();
      }
    }
  }

  stepPhysics(TICK_DT);
  tickCount += 1;
  if (tickCount % 2 === 0 && wss.clients.size > 0) broadcast(buildSnapshot());
}, 1000 / 60);

async function shutdown() { await saveAllDataNow(); process.exit(0); }
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function startServer() {
  await loadAllData();
  resetForNextRound();
  server.listen(PORT, () => {
    console.log(`🌻 さんさんガーデン 親機サーバー起動完了！（3D対応・コンマ1秒完全同期15回転SANSAN JP / 保存先: ${useUpstash ? "Upstash Redis" : "ローカル"}）`);
  });
}
startServer();
