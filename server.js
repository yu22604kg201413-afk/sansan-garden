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
const BGM_DIR = path.join(__dirname, "bgm");
const UPSTASH_PLAYERS_KEY = "sansan_garden_players_v1";
const UPSTASH_STATS_KEY = "sansan_garden_server_v1";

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

app.get(["/", "/.proxy", "/.proxy/"], (req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get(["/discord-sdk.js", "/.proxy/discord-sdk.js"], (req, res) => res.type("application/javascript").send(discordSdkBundle));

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
    const discordId = `dc_${userData.id}`;
    const displayName = String(userData.global_name || userData.username || "Discordユーザー").trim().slice(0, 12);
    const authToken = crypto.randomBytes(24).toString("hex");
    pendingAuth.set(authToken, { id: discordId, name: displayName, expiresAt: Date.now() + 300000 });
    res.json({ access_token: tokenData.access_token, authToken, user: { id: discordId, name: displayName } });
  } catch (err) {
    res.status(500).json({ error: "Discord通信エラー" });
  }
});

// --- ゲーム定数 ---
const BETTING_SEC = 30.0;
const JPC_PREP_SEC = 33.0;          // JPCベットタイム33秒
const JPC_RESULT_SEC = 25.0;        // JP当選時の紙吹雪＆待機25秒
const PERFECT_HOLD_SEC = 4.5;
const RESULT_SEC = 13.0;
const HIT_FLASH_SEC = 5.0;          // 入賞ポケット5秒間高速点滅
const INNER_DELAY_SEC = 5.0;        // 内周発射までの5秒遅延
const OUTER_DELAY_SEC = 5.0;        // ベット後・ズームアウト完了後の5秒遅延
const ZOOM_OUT_SEC = 0.9;           // 内周→外周ズームアウト完了待ち
const REVIVAL_SILENCE_SEC = 5.0;    // 10球以内OUT後の5秒沈黙（煽り演出）
const LAUNCH_PAUSE_SEC = 0.65;      // 通常回収後の短いリフト間合い

const MAX_BALLS = 50;
const INITIAL_MEDALS = 1000;
const MIN_BET = 10;
const MAX_BET = 1000;
const RECOVERY_THRESHOLD = 100;     // 100枚未満で自然回復
const RECOVERY_AMOUNT = 10;         // 30秒ごとに10枚回復
const RECOVERY_INTERVAL_MS = 30000;

const MAX_JP_STEPS = 10;
const JPC_ENTRY_STEPS = 5;
const JP_POOL_BASE = 2000;
const BINGO_DOUBLE_OPEN_RATE = 0.18;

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

const SP_VARIANTS = {
  hidden: { id: "sp_hidden", emoji: "❓SP",  label: "SP枠",               color: "#d4a64a" },
  mult10: { id: "sp_m10",    multAdd: 0.1,  emoji: "+10%",  label: "配当 +10% UP！",      color: "#d35400" },
  mult50: { id: "sp_m50",    multAdd: 0.5,  emoji: "+50%",  label: "配当 +50% 大UP！",    color: "#f39c12" },
  jpc:    { id: "sp_jpc",    isJpc: true,   emoji: "🌟JPC", label: "🌟 JP Chance 突入！！", color: "#ff5e57" },
};

const OUTER_PATTERNS = [
  { name: "配列A", pockets: ["sun","drop","leaf","flower","special","sun","drop","leaf","flower","out","sun","drop","leaf","flower","special","sun","drop","leaf","flower","out"] },
  { name: "配列B", pockets: ["sun","sun","drop","drop","special","leaf","leaf","flower","flower","out","sun","drop","leaf","flower","special","flower","leaf","drop","sun","out"] },
  { name: "配列C", pockets: ["out","special","sun","leaf","drop","flower","sun","flower","drop","leaf","special","out","flower","sun","leaf","drop","flower","drop","sun","leaf"] },
];

// リバイバル外周：20ポケット（成功10・失敗10）
const REVIVAL_OUTER_POCKETS = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? "rev_ok" : "rev_ng"));
// JPC外周：20ポケット（ステーション1〜10各2個）
const JPC_OUTER_POCKETS = [1,2,3,4,5,6,7,8,9,10,1,2,3,4,5,6,7,8,9,10].map((n) => `st_${n}`);

// JPC内周：7ポケット（MISS×4・JP×2・JP 2倍×1）
const JPC_INNER_POCKETS = [
  { id: "jp2x", isJp: true,  jpMult: 2, emoji: "👑JP×2", color: "#ff9f43" },
  { id: "m1",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "jp1",  isJp: true,  jpMult: 1, emoji: "👑JP",   color: "#f1c40f" },
  { id: "m2",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "m3",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
  { id: "jp2",  isJp: true,  jpMult: 1, emoji: "👑JP",   color: "#f1c40f" },
  { id: "m4",   isJp: false, jpMult: 0, emoji: "MISS",  color: "#4b5563" },
];

// リバイバル内周【成功：配当倍率抽選】（10%・50%・100%・MISSの複数配置パターン）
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

// リバイバル内周【失敗：リターン倍率抽選】（MISS・0.5・1.0・2.0の複数配置パターン）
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

// --- 配当計算テーブル（ビンゴは0.5刻み・タイプA/B対応） ---
function calcTowerSingleRate(steps) {
  const t = [0, 0.05, 0.15, 0.35, 0.60, 0.95, 1.35, 1.85, 2.50, 3.30, 4.30];
  return steps < t.length ? t[steps] : round2(4.30 + (steps - 10) * 1.1);
}
function calcTowerPairRate(steps) {
  const t = [0, 2.5, 10.0, 30.0, 75.0];
  return steps < t.length ? t[steps] : round2(75.0 + (steps - 4) * 50.0);
}
// ビンゴ55：0.5倍刻みテーブル（タイプA＝FREE1個 / タイプB＝FREE5個）
const BINGO_RATE_TABLE_A = [0, 1.0, 2.0, 4.5, 8.0, 13.0, 20.0, 28.0, 38.0, 50.0, 65.0, 85.0, 120.0];
const BINGO_RATE_TABLE_B = [0, 0.5, 1.0, 2.0, 3.5, 5.5, 8.5, 12.5, 18.0, 25.0, 35.0, 50.0, 70.0];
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

// --- 物理＆回収ゲート定数 ---
const CX = 240, CY = 240;
const R_OUTER_WALL = 224, R_OUTER_POCKET_RING = 152, OUTER_POCKET_R = 16.5, R_MID_WALL = 114;
const R_INNER_WALL = 104, R_INNER_POCKET_RING = 58, INNER_POCKET_R = 15.0, R_HUB = 22, BALL_R = 9;
const OUTER_OMEGA = 0.013;
const INNER_OMEGA = -0.020;
const COLLECTION_ANGLE = Math.PI / 2; // 6時方向に固定の回収ポイント1か所

function pickBallStickDuration() {
  const r = Math.random();
  if (r < 0.28) return 5.0 + Math.random() * 4.5;
  if (r < 0.68) return 9.5 + Math.random() * 6.0;
  if (r < 0.88) return 15.5 + Math.random() * 7.5;
  return 23.0 + Math.random() * 7.0;
}

// --- 永続データ＆ステーション着席管理 ---
const players = new Map();
const stationSeats = new Map(); // stationNo (1..10) -> playerId
const serverStats = { totalIn: 0, totalOut: 0, ballsSinceLastJpc: 0, jpPool: JP_POOL_BASE };
let guestCounter = 1, saveTimer = null, isSaving = false, savePending = false;

function assignStationToPlayer(playerId) {
  // 既にどこかに着席していればそのまま返す
  for (const [stNo, pid] of stationSeats.entries()) {
    if (pid === playerId) return stNo;
  }
  const freeSeats = [];
  for (let i = 1; i <= 10; i++) {
    if (!stationSeats.has(i)) freeSeats.push(i);
  }
  if (freeSeats.length > 0) {
    const picked = freeSeats[Math.floor(Math.random() * freeSeats.length)];
    stationSeats.set(picked, playerId);
    return picked;
  }
  // 満席時のみ1〜10からランダム相席
  return Math.floor(Math.random() * 10) + 1;
}

function releaseStationIfDisconnected(playerId) {
  // 同じplayerIdで別タブ接続が残っていなければ席を解放
  for (const c of wss.clients) {
    if (c.readyState === 1 && c.playerId === playerId) return;
  }
  for (const [stNo, pid] of stationSeats.entries()) {
    if (pid === playerId) stationSeats.delete(stNo);
  }
}

function restorePlayersFromObject(raw) {
  let count = 0;
  if (raw && typeof raw === "object") {
    for (const [id, d] of Object.entries(raw)) {
      if (d && typeof d.medals === "number") {
        players.set(id, {
          id, name: String(d.name || "プレイヤー").slice(0, 12),
          medals: Math.max(0, Math.floor(d.medals)),
          isDiscord: Boolean(d.isDiscord),
          jpSteps: Math.max(0, Math.min(MAX_JP_STEPS, Math.floor(Number(d.jpSteps) || 0))),
          stationNo: null,
          bingoType: "A",
          balloonType: "A",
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
  if (typeof raw.totalIn === "number") serverStats.totalIn = Math.max(0, raw.totalIn);
  if (typeof raw.totalOut === "number") serverStats.totalOut = Math.max(0, raw.totalOut);
  if (typeof raw.ballsSinceLastJpc === "number") serverStats.ballsSinceLastJpc = Math.max(0, Math.floor(raw.ballsSinceLastJpc));
  if (typeof raw.jpPool === "number") serverStats.jpPool = Math.max(JP_POOL_BASE, Math.floor(raw.jpPool));
}

async function loadAllData() {
  if (useUpstash) {
    try {
      const pRes = await upstashCommand(["GET", UPSTASH_PLAYERS_KEY]);
      if (pRes) restorePlayersFromObject(typeof pRes === "string" ? JSON.parse(pRes) : pRes);
      const sRes = await upstashCommand(["GET", UPSTASH_STATS_KEY]);
      if (sRes) restoreStatsFromObject(typeof sRes === "string" ? JSON.parse(sRes) : sRes);
      console.log(`☁️ Upstash読込完了（${players.size}人 / JPプール: ${serverStats.jpPool}枚）`);
      return;
    } catch (e) { console.error("⚠️ Upstash読込エラー:", e.message); }
  }
  if (fs.existsSync(DATA_PATH)) try { restorePlayersFromObject(JSON.parse(fs.readFileSync(DATA_PATH, "utf8"))); } catch (e) {}
  if (fs.existsSync(STATS_PATH)) try { restoreStatsFromObject(JSON.parse(fs.readFileSync(STATS_PATH, "utf8"))); } catch (e) {}
}

async function saveAllDataNow() {
  if (isSaving) { savePending = true; return; }
  isSaving = true;
  try {
    do {
      savePending = false;
      const pObj = {};
      for (const [id, p] of players.entries()) {
        pObj[id] = { name: p.name, medals: p.medals, isDiscord: Boolean(p.isDiscord), jpSteps: p.jpSteps || 0 };
      }
      const pStr = JSON.stringify(pObj);
      const sStr = JSON.stringify({
        totalIn: serverStats.totalIn, totalOut: serverStats.totalOut,
        ballsSinceLastJpc: serverStats.ballsSinceLastJpc, jpPool: Math.floor(serverStats.jpPool),
      });
      if (useUpstash) {
        try {
          await upstashCommand(["SET", UPSTASH_PLAYERS_KEY, pStr]);
          await upstashCommand(["SET", UPSTASH_STATS_KEY, sStr]);
        } catch (e) { console.error("⚠️ Upstash保存エラー:", e.message); }
      } else {
        try { fs.writeFileSync(DATA_PATH, JSON.stringify(pObj, null, 2), "utf8"); fs.writeFileSync(STATS_PATH, sStr, "utf8"); } catch (e) {}
      }
    } while (savePending);
  } finally { isSaving = false; }
}
const scheduleSaveAll = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => saveAllDataNow(), 300); };

// --- メダル自然回復（100枚未満のオンラインプレイヤーへ30秒ごとに+10枚） ---
setInterval(() => {
  let recoveredAny = false;
  const seen = new Set();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.playerId || seen.has(c.playerId)) continue;
    seen.add(c.playerId);
    const p = players.get(c.playerId);
    if (p && p.medals < RECOVERY_THRESHOLD) {
      p.medals = Math.min(RECOVERY_THRESHOLD, p.medals + RECOVERY_AMOUNT);
      recoveredAny = true;
      for (const cl of wss.clients) {
        if (cl.readyState === 1 && cl.playerId === p.id) sendPlayerUpdate(cl, p);
      }
    }
  }
  if (recoveredAny) scheduleSaveAll();
}, RECOVERY_INTERVAL_MS);

// --- 動的確率 ---
function getDynamicRevivalTriggerRate() {
  const actualPo = (48000 + serverStats.totalOut) / (50000 + serverStats.totalIn);
  return Math.min(0.65, Math.max(0.10, 0.35 + (0.96 - actualPo) * 3.75));
}

function rollDynamicSpVariant() {
  const b = serverStats.ballsSinceLastJpc;
  const [jpcP, m50P] = b < 30 ? [0.05, 0.35] : b < 70 ? [0.25, 0.30] : b < 120 ? [0.50, 0.25] : b < 180 ? [0.75, 0.15] : [1.0, 0.0];
  const r = Math.random();
  return r < jpcP ? "jpc" : r < jpcP + m50P ? "mult50" : "mult10";
}

// --- ミニゲームヘルパー ---
const shuffleArray = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const randomSuit = () => SUITS[Math.floor(Math.random() * 4)];
const generatePokerHand = () => [randomSuit(), randomSuit(), randomSuit(), randomSuit(), randomSuit()];

function evaluatePokerHand(cards) {
  const counts = {};
  for (const c of cards) counts[c] = (counts[c] || 0) + 1;
  const f = Object.values(counts).sort((a, b) => b - a);
  if (f[0] === 5) return { rank: 6, name: "ファイブカード", add: 1.0 };
  if (f[0] === 4) return { rank: 5, name: "フォーカード",   add: 0.5 };
  if (f[0] === 3 && f[1] === 2) return { rank: 4, name: "フルハウス", add: 0.4 };
  if (f[0] === 3) return { rank: 3, name: "スリーカード",   add: 0.3 };
  if (f[0] === 2 && f[1] === 2) return { rank: 2, name: "ツーペア",   add: 0.2 };
  return { rank: 1, name: "ワンペア", add: 0.1 };
}

// バルーン：タイプA（初期配当高め・LvUP伸び標準） / タイプB（初期配当控えめ・LvUP大爆発）
function createBalloonStage(stage, levelUps) {
  const nextSuit = randomSuit();
  const hps = stage === 1 ? shuffleArray([1, 1, 2, 2]) : shuffleArray([1, 2, 2, 3]);
  const boostA = 1 + (stage - 1) * 0.30 + levelUps * 0.22;
  const boostB = 1 + (stage - 1) * 0.45 + levelUps * 0.58;
  const items = {};
  SUITS.forEach((s, i) => {
    const hp = hps[i];
    const baseA = hp === 1 ? 0.16 : hp === 2 ? 0.28 : 0.42;
    const baseB = hp === 1 ? 0.08 : hp === 2 ? 0.15 : 0.25;
    items[s] = {
      hp, maxHp: hp,
      rateA: round2(baseA * boostA),
      rateB: round2(baseB * boostB),
      isNext: s === nextSuit,
      popped: false,
    };
  });
  return items;
}

// ビンゴ55：タイプA（FREE 1個） / タイプB（FREE 5個：初期ライン未成立の4マス追加）、星⭐は2個
function createBingoCard(type = "A") {
  const freeSet = new Set([12]);
  if (type === "B") {
    // 中央(12)＋どのラインも初期成立しない分散4マス（対称的に配置・ランダム回転）
    const presets = [
      [1, 9, 15, 23],
      [3, 5, 19, 21],
      [0, 8, 16, 24],
      [4, 6, 18, 20],
    ];
    // 対角プリセットは初期ビンゴ回避のため、必ず非一直線の安全セットを使う
    const safePresets = [
      [1, 9, 15, 23],
      [3, 5, 19, 21],
      [0, 7, 17, 24], // 0,7,12,17,24は非直線
      [2, 5, 19, 22],
      [1, 8, 16, 23],
    ];
    const pickedFree = safePresets[Math.floor(Math.random() * safePresets.length)];
    for (const idx of pickedFree) freeSet.add(idx);
  }

  const nonFreeIndices = [];
  for (let i = 0; i < 25; i++) if (!freeSet.has(i)) nonFreeIndices.push(i);

  const nums = shuffleArray(Array.from({ length: 55 }, (_, i) => i + 1)).slice(0, nonFreeIndices.length);
  // 星（⭐）は2個に限定
  const starPositions = new Set(shuffleArray(nonFreeIndices).slice(0, 2));

  const cells = [];
  let nIdx = 0;
  for (let i = 0; i < 25; i++) {
    if (freeSet.has(i)) {
      cells.push({ num: 0, suit: "free", star: false, opened: true, starClaimed: false });
    } else {
      const n = nums[nIdx++];
      cells.push({ num: n, suit: getBingoNumSuit(n), star: starPositions.has(i), opened: false, starClaimed: false });
    }
  }
  const winLines = getWinningBingoLines(cells);
  return { type, cells, lines: winLines.length, winningLines: winLines };
}

function getWinningBingoLines(cells) {
  const res = [];
  BINGO_LINES.forEach((ln, idx) => {
    if (ln.every((cIdx) => cells[cIdx].opened)) res.push(idx);
  });
  return res;
}

// JPステップ満タン（10個）時はそれ以上JP値を増やさない
function addJpStep(player, amount = 1) {
  if (!player || amount <= 0) return;
  player.jpSteps = Math.min(MAX_JP_STEPS, (player.jpSteps || 0) + amount);
}

// --- ゲーム状態管理 ---
const game = {
  phase: "BETTING",
  countdown: BETTING_SEC,
  ballCount: 0,
  firstThreeOuts: 0,           // 1〜3球目のOUT回数（3回で強制JPC！）
  patternIndex: 0,
  outerMode: "normal",         // "normal" | "revival" | "jpc"
  innerMode: "special",        // "special" | "revival_continue" | "revival_return" | "jpc"
  revivalContPatternIdx: 0,
  revivalRetPatternIdx: 0,
  spVariant: "hidden",
  spRevealed: false,           // 発射2秒前にtrueにして公開
  spTeasing: false,            // 公開直前の煽り演出フラグ
  revivalUsed: false,
  betsLocked: false,
  bonusMult: 1.0,
  suitHits: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  pairHits: {},
  balloon: { stage: 1, levelUps: 0, levelUpSeq: 0, totalRateA: 0, totalRateB: 0, poppedCount: 0, items: {} },
  bingoCalled: [],
  bingoCards: new Map(),       // playerId -> { type, cells, lines, winningLines }
  baccarat: { playerCards: [], bankerCards: [], playerHand: { rank: 1, name: "ワンペア", add: 0.1 }, bankerHand: { rank: 1, name: "ワンペア", add: 0.1 }, playerMult: 0.6, bankerMult: 0.6, drawMult: 0.7, winner: "draw" },
  jpc: {
    active: false,
    pool: 0,
    stations: [],              // [{ num:1..10, ownerId, ownerName, count:0..3 }]
    challengerNum: null,
    miniBets: new Map(),       // playerId -> { station, bet }
    winnerStation: null,
    winnerName: "",
    winnerPrize: 0,
    winnerJpMult: 1,
  },
  history: [],
  bets: new Map(),             // playerId -> { id, name, balloon, bingo, tower, baccarat }
  roundJpcLogs: [],
  lastReturnMult: 0,
  lastResults: [],
  nextAction: null,
  pendingEndText: "",
  pendingReturnMult: 0,
  statusMessage: "ベット受付中（各ゲーム10〜1,000枚まで同時参加できます）",
};

let outerAngle = 0, innerAngle = 0;
const rimFlashes = [];
let collectFlash = 0;

const ball = {
  active: false, mode: "outer", x: CX, y: CY, vx: 0, vy: 0,
  age: 0, stickDuration: 13.0, lockedIndex: null, lockAge: 0, lastRimSound: 0,
};

function pickRandomPattern(exclude = -1) {
  const c = OUTER_PATTERNS.map((_, i) => i).filter((i) => i !== exclude);
  return c[Math.floor(Math.random() * c.length)];
}

function getCurrentOuterPockets() {
  if (game.outerMode === "revival") return REVIVAL_OUTER_POCKETS;
  if (game.outerMode === "jpc") return JPC_OUTER_POCKETS;
  return OUTER_PATTERNS[game.patternIndex].pockets;
}

function getCurrentInnerPockets() {
  if (game.innerMode === "revival_continue") return REVIVAL_CONTINUE_PATTERNS[game.revivalContPatternIdx];
  if (game.innerMode === "revival_return") return REVIVAL_RETURN_PATTERNS[game.revivalRetPatternIdx];
  if (game.innerMode === "jpc") return JPC_INNER_POCKETS;
  // スペシャルタイム：発射2秒前の公開まではSP枠を「❓SP」で隠す
  const spKey = game.spRevealed ? game.spVariant : "hidden";
  return [...TWO_SUIT_PAIRS, SP_VARIANTS[spKey] || SP_VARIANTS.hidden];
}

function getOuterPocketPos(idx) {
  const a = outerAngle + (idx / 20) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_OUTER_POCKET_RING, y: CY + Math.sin(a) * R_OUTER_POCKET_RING, angle: a };
}
function getInnerPocketPos(idx) {
  const n = getCurrentInnerPockets().length || 7;
  const a = innerAngle + (idx / n) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_INNER_POCKET_RING, y: CY + Math.sin(a) * R_INNER_POCKET_RING, angle: a };
}

function normalizeAngleDiff(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return Math.abs(d);
}

// 全15シーン＋無音煽り(silence)のBGM判定
function getBgmScene() {
  if (game.phase === "REVIVAL_SILENCE") return "silence";
  if (game.phase === "BETTING") return "betting";
  if (game.phase === "RESULT") return "result";
  if (game.phase === "PERFECT_HOLD") return "perfect";
  if (game.phase === "JPC_PREP") return "jpc_start";
  if (game.phase === "JPC_RESULT") return "jpc_win";

  if (
    game.phase === "ROLLING_JPC_INNER" ||
    (game.phase === "INNER_DELAY" && game.nextAction === "jpc_inner") ||
    (game.phase === "COLLECTING" && game.innerMode === "jpc" && ball.mode === "inner")
  ) return "jpc_inner";

  if (
    game.phase === "ROLLING_JPC_OUTER" ||
    (game.phase === "OUTER_DELAY" && game.nextAction === "jpc_outer") ||
    (game.phase === "ZOOM_OUT_DELAY" && game.nextAction === "jpc_outer") ||
    (game.phase === "LAUNCH_PAUSE" && game.nextAction === "jpc_outer") ||
    (game.phase === "COLLECTING" && game.outerMode === "jpc" && ball.mode === "outer")
  ) return "jpc_outer";

  if (
    game.phase === "ROLLING_REVIVAL_INNER" ||
    (game.phase === "INNER_DELAY" && game.nextAction === "revival_inner") ||
    (game.phase === "COLLECTING" && (game.innerMode === "revival_continue" || game.innerMode === "revival_return") && ball.mode === "inner")
  ) return "revival_inner";

  if (
    game.phase === "ROLLING_REVIVAL_OUTER" ||
    (game.phase === "OUTER_DELAY" && game.nextAction === "revival_outer") ||
    (game.phase === "COLLECTING" && game.outerMode === "revival" && ball.mode === "outer")
  ) return "revival_outer";

  if (
    game.phase === "ROLLING_SPECIAL" ||
    (game.phase === "INNER_DELAY" && game.nextAction === "special") ||
    (game.phase === "COLLECTING" && ball.mode === "inner" && game.innerMode === "special")
  ) return "special";

  if (game.ballCount >= 41) return "ball_5";
  if (game.ballCount >= 31) return "ball_4";
  if (game.ballCount >= 21) return "ball_3";
  if (game.ballCount >= 11) return "ball_2";
  return "ball_1";
}

function updateBaccaratWinner() {
  const p = game.baccarat.playerHand.rank, b = game.baccarat.bankerHand.rank;
  game.baccarat.winner = p > b ? "player" : b > p ? "banker" : "draw";
}

function getOrCreateBingoCard(pid, preferredType = null) {
  const pl = players.get(pid);
  const targetType = preferredType || (pl && pl.bingoType) || "A";
  const existing = game.bingoCards.get(pid);
  if (!existing || (preferredType && existing.type !== targetType && game.phase === "BETTING")) {
    const card = createBingoCard(targetType);
    if (game.bingoCalled.length > 0) {
      const set = new Set(game.bingoCalled);
      for (const c of card.cells) if (c.num > 0 && set.has(c.num)) c.opened = true;
      card.winningLines = getWinningBingoLines(card.cells);
      card.lines = card.winningLines.length;
    }
    game.bingoCards.set(pid, card);
  }
  return game.bingoCards.get(pid);
}

function calcPlayerBetsSummary(pid) {
  const rec = game.bets.get(pid);
  const pl = players.get(pid);
  const res = {
    totalBet: 0, totalPayout: 0, returnBonus: 0, jpcPayout: 0, miniJpPayout: 0,
    balloon: { bet: 0, type: (pl && pl.balloonType) || "A", payout: 0 },
    bingo: { bet: 0, type: (pl && pl.bingoType) || "A", payout: 0, lines: 0 },
    tower: { bet: 0, choice: null, steps: 0, payout: 0 },
    baccarat: { bet: 0, choice: null, payout: 0, won: false },
    myMiniBet: game.jpc.miniBets.get(pid) || null,
  };
  const card = game.bingoCards.get(pid);
  if (card) { res.bingo.lines = card.lines; res.bingo.type = card.type; }
  for (const l of game.roundJpcLogs) {
    if (l.winnerId === pid) res.jpcPayout += l.jpPrize;
    if (l.miniWins && l.miniWins[pid]) res.miniJpPayout += l.miniWins[pid];
  }
  if (!rec) return res;
  if (rec.balloon) {
    const bType = rec.balloon.type || "A";
    const totalRate = bType === "B" ? game.balloon.totalRateB : game.balloon.totalRateA;
    const pay = Math.floor(rec.balloon.bet * totalRate * game.bonusMult);
    res.balloon = { bet: rec.balloon.bet, type: bType, payout: pay };
    res.totalBet += rec.balloon.bet; res.totalPayout += pay;
  }
  if (rec.bingo) {
    const gType = rec.bingo.type || (card ? card.type : "A");
    const lines = card ? card.lines : 0;
    const pay = Math.floor(rec.bingo.bet * calcBingoLineRate(lines, gType) * game.bonusMult);
    res.bingo = { bet: rec.bingo.bet, type: gType, payout: pay, lines };
    res.totalBet += rec.bingo.bet; res.totalPayout += pay;
  }
  if (rec.tower) {
    const ch = rec.tower.choice, isPair = PAIR_IDS.includes(ch);
    const steps = isPair ? (game.pairHits[ch] || 0) : (game.suitHits[ch] || 0);
    const rate = isPair ? calcTowerPairRate(steps) : calcTowerSingleRate(steps);
    const pay = Math.floor(rec.tower.bet * rate * game.bonusMult);
    res.tower = { bet: rec.tower.bet, choice: ch, steps, payout: pay };
    res.totalBet += rec.tower.bet; res.totalPayout += pay;
  }
  if (rec.baccarat) {
    const ch = rec.baccarat.choice, won = game.baccarat.winner === ch;
    const rate = won ? (ch === "player" ? game.baccarat.playerMult : ch === "banker" ? game.baccarat.bankerMult : game.baccarat.drawMult) : 0;
    const pay = Math.floor(rec.baccarat.bet * rate * game.bonusMult);
    res.baccarat = { bet: rec.baccarat.bet, choice: ch, payout: pay, won };
    res.totalBet += rec.baccarat.bet; res.totalPayout += pay;
  }
  if (game.lastReturnMult > 0 && res.totalBet > 0) {
    res.returnBonus = Math.floor(res.totalBet * game.lastReturnMult * game.bonusMult);
  }
  return res;
}

function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}
const sendSfx = (name) => broadcast({ type: "sfx", name });
const sendBanner = (text, sub = "", theme = "gold", durationMs = 2800) => broadcast({ type: "banner", text, sub, theme, durationMs });

function sendPlayerUpdate(ws, p) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify({
      type: "me",
      player: {
        id: p.id, name: p.name, medals: p.medals,
        isDiscord: p.isDiscord, jpSteps: p.jpSteps || 0,
        stationNo: p.stationNo || 1,
        bingoType: p.bingoType || "A",
        balloonType: p.balloonType || "A",
      },
    }));
  }
}
function sendMyRoundState(ws) {
  if (ws.readyState !== 1 || !ws.playerId) return;
  ws.send(JSON.stringify({ type: "myRound", bingoCard: getOrCreateBingoCard(ws.playerId), summary: calcPlayerBetsSummary(ws.playerId) }));
}
function syncAllPlayers() {
  for (const c of wss.clients) if (c.playerId && players.has(c.playerId)) { sendPlayerUpdate(c, players.get(c.playerId)); sendMyRoundState(c); }
}

function getActiveParticipantsCount() {
  let count = 0;
  for (const rec of game.bets.values()) {
    if (calcPlayerBetsSummary(rec.id).totalBet > 0) count++;
  }
  return count;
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

  return {
    type: "state",
    onlineCount: wss.clients.size,
    phase: game.phase,
    bgmScene: getBgmScene(),
    ballCount: game.ballCount,
    jpPool: Math.floor(serverStats.jpPool),
    outActive: game.ballCount >= 4,
    patternName: OUTER_PATTERNS[game.patternIndex].name,
    outerMode: game.outerMode,
    outerPockets: getCurrentOuterPockets(),
    innerMode: game.innerMode,
    innerPockets: getCurrentInnerPockets().map((p) => ({ emoji: p.emoji, color: p.color, suits: p.suits || null })),
    spTeasing: game.spTeasing,
    spRevealed: game.spRevealed,
    suitHits: game.suitHits,
    pairHits: game.pairHits,
    balloon: game.balloon,
    baccarat: game.baccarat,
    jpc: {
      active: game.jpc.active,
      pool: game.jpc.pool,
      stations: game.jpc.stations,
      challengerNum: game.jpc.challengerNum,
      winnerStation: game.jpc.winnerStation,
      winnerName: game.jpc.winnerName,
      winnerPrize: game.jpc.winnerPrize,
      winnerJpMult: game.jpc.winnerJpMult,
    },
    bonusMult: game.bonusMult,
    history: game.history,
    statusMessage: game.statusMessage,
    bets: betsList,
    roundJpcLogs: game.roundJpcLogs.map((l) => ({
      ballCount: l.ballCount, pool: l.pool, winnerStation: l.winnerStation,
      winnerName: l.winnerName, jpPrize: l.jpPrize, jpMult: l.jpMult,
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
  game.phase = "BETTING";
  game.countdown = BETTING_SEC;
  game.ballCount = 0;
  game.firstThreeOuts = 0;
  game.patternIndex = pickRandomPattern(-1);
  game.outerMode = "normal";
  game.innerMode = "special";
  game.spVariant = "hidden";
  game.spRevealed = false;
  game.spTeasing = false;
  game.revivalUsed = false;
  game.betsLocked = false;
  game.bonusMult = 1.0;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  game.pairHits = {};
  for (const pid of PAIR_IDS) game.pairHits[pid] = 0;
  game.balloon = { stage: 1, levelUps: 0, levelUpSeq: 0, totalRateA: 0, totalRateB: 0, poppedCount: 0, items: createBalloonStage(1, 0) };
  game.bingoCalled = [];
  game.bingoCards.clear();
  for (const c of wss.clients) if (c.playerId) getOrCreateBingoCard(c.playerId);

  const pC = generatePokerHand(), bC = generatePokerHand();
  game.baccarat = { playerCards: pC, bankerCards: bC, playerHand: evaluatePokerHand(pC), bankerHand: evaluatePokerHand(bC), playerMult: 0.6, bankerMult: 0.6, drawMult: 0.7, winner: "draw" };
  updateBaccaratWinner();

  game.jpc = { active: false, pool: 0, stations: [], challengerNum: null, miniBets: new Map(), winnerStation: null, winnerName: "", winnerPrize: 0, winnerJpMult: 1 };
  game.history = [];
  game.bets.clear();
  game.roundJpcLogs = [];
  game.lastReturnMult = 0;
  game.lastResults = [];
  game.nextAction = null;
  ball.active = false;
  ball.lockedIndex = null;
  game.statusMessage = "ベット受付中（各ゲーム10〜1,000枚まで同時参加できます）";
  syncAllPlayers();
}

function lockBetsForRoundStart() {
  if (game.betsLocked) return;
  game.betsLocked = true;
  let totalIn = 0;
  for (const rec of game.bets.values()) totalIn += calcPlayerBetsSummary(rec.id).totalBet;
  if (totalIn > 0) {
    serverStats.totalIn += totalIn;
    serverStats.jpPool += totalIn * 0.048;
    scheduleSaveAll();
  }
}

// 入賞直後：5秒間高速点滅させたあと、6時方向の固定回収ゲート通過で回収
function enterCollecting(nextAction, message) {
  game.phase = "COLLECTING";
  game.nextAction = nextAction;
  ball.lockAge = 0;
  if (message) game.statusMessage = message;
}

function onBallCollected() {
  ball.active = false;
  ball.lockedIndex = null;
  collectFlash = 1.0;
  sendSfx("collect");

  const act = game.nextAction;
  if (act === "finish_round") {
    finishRound(game.pendingEndText, game.pendingReturnMult);
    return;
  }
  if (act === "perfect_hold") {
    game.phase = "PERFECT_HOLD";
    game.countdown = PERFECT_HOLD_SEC;
    game.statusMessage = "🎉 50球完全制覇！PERFECT GAME 達成！！";
    sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200);
    sendSfx("special");
    return;
  }
  if (act === "jpc_prep") {
    startJpcPrep();
    return;
  }
  if (act === "jpc_win_hold") {
    game.phase = "JPC_RESULT";
    game.countdown = JPC_RESULT_SEC; // 25秒間祝福（当選席のみ紙吹雪）
    return;
  }
  if (act === "revival_silence") {
    // 10球以内OUT後の5秒沈黙（煽り演出）
    game.phase = "REVIVAL_SILENCE";
    game.countdown = REVIVAL_SILENCE_SEC;
    game.statusMessage = "……";
    return;
  }
  // 内周抽選（通常スペシャル・リバイバル内周・JPC内周）は一律5秒遅延
  if (act === "special" || act === "revival_inner" || act === "jpc_inner") {
    game.phase = "INNER_DELAY";
    game.countdown = INNER_DELAY_SEC;
    if (act === "special") {
      game.spRevealed = false;
      game.spTeasing = false;
      game.statusMessage = "🌈 スペシャルタイム！まもなくSP枠の中身が公開されます…";
    } else if (act === "revival_inner") {
      const label = game.innerMode === "revival_continue" ? "配当倍率抽選" : "リターン倍率抽選";
      game.statusMessage = `🔥 内周 ${label} 準備中…`;
    } else if (act === "jpc_inner") {
      const stObj = game.jpc.stations.find((s) => s.num === game.jpc.challengerNum);
      game.statusMessage = `👑 枠${game.jpc.challengerNum}（${stObj ? stObj.ownerName : ""}）内周JACKPOT抽選 準備中…`;
    }
    return;
  }
  // 内周終了後の外周復帰：ズームアウト完了後から5秒遅延
  if (act === "outer_after_inner") {
    game.outerMode = "normal";
    game.innerMode = "special";
    game.spVariant = "hidden";
    game.spRevealed = false;
    game.spTeasing = false;
    game.nextAction = "outer";
    game.phase = "ZOOM_OUT_DELAY";
    game.countdown = ZOOM_OUT_SEC;
    game.statusMessage = "外周フィールドへ戻ります…";
    return;
  }
  if (act === "jpc_outer_after_inner") {
    game.outerMode = "jpc";
    game.nextAction = "jpc_outer";
    game.phase = "ZOOM_OUT_DELAY";
    game.countdown = ZOOM_OUT_SEC;
    game.statusMessage = "JPC外周抽選へ戻ります…";
    return;
  }

  // 通常の外周→外周（またはJPC外周→JPC外周）は回収直後の短い間合いで発射
  game.phase = "LAUNCH_PAUSE";
  game.countdown = LAUNCH_PAUSE_SEC;
}

function launchOuterBall(mode = "normal") {
  if (mode === "normal") {
    if (!game.betsLocked) lockBetsForRoundStart();
    if (game.ballCount > 0 && game.ballCount % 10 === 0 && game.ballCount < MAX_BALLS) {
      sendBanner(`${game.ballCount}ラウンド突破！`, "STAGE UP", "milestone", 3000);
    }
    game.ballCount += 1;
    serverStats.ballsSinceLastJpc += 1;
    game.outerMode = "normal";
    game.innerMode = "special";
    game.spVariant = "hidden";
    game.spRevealed = false;
    game.spTeasing = false;
    if (game.ballCount === 4) game.patternIndex = pickRandomPattern(game.patternIndex);
    game.phase = "ROLLING_OUTER";
    game.statusMessage = `第 ${game.ballCount} 球：外周フィールド抽選中…${game.ballCount === 4 ? "（OUT有効＆配置変更）" : ""}`;
  } else if (mode === "revival") {
    game.outerMode = "revival";
    game.phase = "ROLLING_REVIVAL_OUTER";
    game.statusMessage = "🔥 リバイバル外周抽選！成功で配当倍率、失敗でリターン倍率へ！";
  } else if (mode === "jpc") {
    game.outerMode = "jpc";
    game.phase = "ROLLING_JPC_OUTER";
    game.statusMessage = "🌟 JPC外周抽選！3回入賞した枠が内周JACKPOT抽選へ進出！";
  }

  ball.active = true; ball.mode = "outer"; ball.age = 0; ball.lockedIndex = null;
  ball.stickDuration = pickBallStickDuration();
  const a0 = Math.random() * Math.PI * 2;
  const dir = Math.random() < 0.7 ? -1 : 1;
  const speed = 11.4 + Math.random() * 2.6;
  ball.x = CX + Math.cos(a0) * 211; ball.y = CY + Math.sin(a0) * 211;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.15 + Math.random() * 0.25);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.15 + Math.random() * 0.25);
  sendSfx("launch");
}

function launchInnerBall(kind) {
  ball.active = true; ball.mode = "inner"; ball.age = 0; ball.lockedIndex = null;
  ball.stickDuration = pickBallStickDuration();
  const a0 = Math.random() * Math.PI * 2;
  const dir = Math.random() < 0.7 ? 1 : -1;
  const speed = 8.0 + Math.random() * 2.0;
  ball.x = CX + Math.cos(a0) * 91; ball.y = CY + Math.sin(a0) * 91;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.12 + Math.random() * 0.2);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.12 + Math.random() * 0.2);

  if (kind === "special") {
    game.spRevealed = true;
    game.spTeasing = false;
    game.phase = "ROLLING_SPECIAL";
    game.statusMessage = `🌈 スペシャルタイム（SP枠：${SP_VARIANTS[game.spVariant].emoji}）内周抽選中…`;
  } else if (kind === "revival") {
    game.phase = "ROLLING_REVIVAL_INNER";
    const tLabel = game.innerMode === "revival_continue" ? "【配当倍率抽選】" : "【リターン倍率抽選】";
    game.statusMessage = `🔥 リバイバル内周 ${tLabel} 抽選中…！`;
  } else if (kind === "jpc") {
    game.innerMode = "jpc";
    game.phase = "ROLLING_JPC_INNER";
    const stObj = game.jpc.stations.find((s) => s.num === game.jpc.challengerNum);
    game.statusMessage = `👑 枠${game.jpc.challengerNum}（${stObj ? stObj.ownerName : ""}）内周JACKPOT抽選中！！`;
  }
  sendSfx("launch");
}

// --- JPC 即割り込み管理（着席中のステーションNoをそのまま使用・ベット33秒） ---
function startJpcPrep() {
  game.jpc.active = true;
  game.jpc.pool = Math.floor(serverStats.jpPool);
  game.jpc.challengerNum = null;
  game.jpc.winnerStation = null;
  game.jpc.winnerName = "";
  game.jpc.winnerPrize = 0;
  game.jpc.winnerJpMult = 1;
  game.jpc.miniBets.clear();

  // オンラインでステップ5以上のプレイヤーを自身のステーションNoへ配置
  const stationOwners = new Map();
  for (const c of wss.clients) {
    if (c.readyState !== 1 || !c.playerId) continue;
    const p = players.get(c.playerId);
    if (p && p.jpSteps >= JPC_ENTRY_STEPS && p.stationNo && !stationOwners.has(p.stationNo)) {
      stationOwners.set(p.stationNo, p);
      p.jpcEnteredThisRound = true;
    }
  }
  const stations = [];
  for (let i = 1; i <= 10; i++) {
    const p = stationOwners.get(i) || null;
    stations.push({ num: i, ownerId: p ? p.id : null, ownerName: p ? p.name : `GARDEN-${i}`, count: 0 });
  }
  game.jpc.stations = stations;
  game.outerMode = "jpc";
  game.innerMode = "jpc";
  game.phase = "JPC_PREP";
  game.countdown = JPC_PREP_SEC; // 33秒ベットタイム
  game.statusMessage = `🌟 JACKPOT CHANCE 開幕！プール ${game.jpc.pool.toLocaleString()}枚（ミニJP予想受付中）`;
  syncAllPlayers();
}

function resumeMainRoundAfterJpc() {
  game.jpc.active = false;
  game.outerMode = "normal";
  game.innerMode = "special";
  game.spVariant = "hidden";
  game.spRevealed = false;
  game.spTeasing = false;
  if (game.ballCount >= MAX_BALLS) {
    game.phase = "PERFECT_HOLD";
    game.countdown = PERFECT_HOLD_SEC;
    sendBanner("PERFECT GAME", "50球完全制覇！", "perfect", 4200);
    sendSfx("special");
  } else {
    // JPC内周終了後の通常外周はズームアウト完了後から5秒遅延
    game.nextAction = "outer";
    game.phase = "ZOOM_OUT_DELAY";
    game.countdown = ZOOM_OUT_SEC;
    game.statusMessage = "通常ゲームへ復帰します（JPステップはOUTまで保持！）";
  }
  syncAllPlayers();
}

// --- 4ミニゲームへのスート入賞反映 ---
function drawBingoNumberForSuit(suit) {
  const calledSet = new Set(game.bingoCalled);
  const { min, max } = BINGO_SUIT_RANGES[suit];
  const cand = [];
  for (let n = min; n <= max; n++) if (!calledSet.has(n)) cand.push(n);
  if (cand.length === 0) for (let n = 1; n <= 55; n++) if (!calledSet.has(n)) cand.push(n);
  if (cand.length === 0) return null;
  const picked = cand[Math.floor(Math.random() * cand.length)];
  game.bingoCalled.push(picked);
  return picked;
}

function applySuitHits(suits, pairId = null) {
  const logs = [];
  for (const s of suits) {
    game.suitHits[s] += 1;
    const stp = game.suitHits[s];
    if (stp >= 4 && (stp - 4) % 3 === 0) {
      for (const rec of game.bets.values()) if (rec.tower && rec.tower.choice === s) addJpStep(players.get(rec.id), 1);
    }
  }
  if (pairId) {
    game.pairHits[pairId] = (game.pairHits[pairId] || 0) + 1;
    for (const rec of game.bets.values()) if (rec.tower && rec.tower.choice === pairId) addJpStep(players.get(rec.id), 1);
  }

  for (const s of suits) {
    const it = game.balloon.items[s];
    if (!it) continue;
    if (!it.popped) {
      it.hp -= 1;
      if (it.hp <= 0) {
        it.popped = true;
        game.balloon.totalRateA = round2(game.balloon.totalRateA + it.rateA);
        game.balloon.totalRateB = round2(game.balloon.totalRateB + it.rateB);
        game.balloon.poppedCount += 1;
        if (it.isNext || game.balloon.poppedCount % 2 === 0) {
          for (const rec of game.bets.values()) if (rec.balloon) addJpStep(players.get(rec.id), 1);
        }
        if (it.isNext) {
          game.balloon.stage += 1;
          const lv = game.balloon.levelUps; game.balloon.levelUps = 0;
          game.balloon.items = createBalloonStage(game.balloon.stage, lv);
          logs.push(`🎈NEXT→St.${game.balloon.stage}`);
        } else logs.push(`🎈${SUIT_INFO[s].emoji}割れ`);
      }
    } else {
      game.balloon.levelUps += 1;
      game.balloon.levelUpSeq += 1;
      logs.push(`🎈LvUP+${game.balloon.levelUps}`);
    }
  }

  const drawnNums = [];
  let isDouble = false;
  for (const s of suits) { const n = drawBingoNumberForSuit(s); if (n !== null) drawnNums.push(n); }
  if (!pairId && suits.length === 1 && Math.random() < BINGO_DOUBLE_OPEN_RATE) {
    const n2 = drawBingoNumberForSuit(suits[0]);
    if (n2 !== null) { drawnNums.push(n2); isDouble = true; }
  }
  if (drawnNums.length > 0) {
    logs.push(`🔢${drawnNums.join(",")}${isDouble ? "(W!)" : ""}`);
    for (const [pid, card] of game.bingoCards.entries()) {
      const isBet = Boolean(game.bets.get(pid) && game.bets.get(pid).bingo);
      const pl = players.get(pid);
      for (const cell of card.cells) {
        if (cell.num > 0 && drawnNums.includes(cell.num)) {
          cell.opened = true;
          if (cell.star && !cell.starClaimed && isBet) { cell.starClaimed = true; addJpStep(pl, 1); }
        }
      }
      const winLines = getWinningBingoLines(card.cells);
      const nl = winLines.length;
      if (nl > card.lines) {
        const diff = nl - card.lines;
        if (isBet) addJpStep(pl, diff);
        card.lines = nl;
        card.winningLines = winLines;
        // 該当プレイヤーへ「BINGO」5秒演出イベント送信
        for (const c of wss.clients) {
          if (c.readyState === 1 && c.playerId === pid) {
            c.send(JSON.stringify({ type: "bingoEvent", lines: nl, winningLines: winLines }));
          }
        }
      } else {
        card.winningLines = winLines;
      }
    }
  }

  game.baccarat.drawMult = Math.min(9.9, round1(game.baccarat.drawMult + 0.2));
  if (suits.includes("sun") || suits.includes("drop")) {
    const c = generatePokerHand(), h = evaluatePokerHand(c);
    game.baccarat.playerCards = c; game.baccarat.playerHand = h;
    game.baccarat.playerMult = Math.min(9.9, round1(game.baccarat.playerMult + h.add));
    if (h.rank >= 4) for (const rec of game.bets.values()) if (rec.baccarat && (rec.baccarat.choice === "player" || rec.baccarat.choice === "draw")) addJpStep(players.get(rec.id), 1);
  }
  if (suits.includes("leaf") || suits.includes("flower")) {
    const c = generatePokerHand(), h = evaluatePokerHand(c);
    game.baccarat.bankerCards = c; game.baccarat.bankerHand = h;
    game.baccarat.bankerMult = Math.min(9.9, round1(game.baccarat.bankerMult + h.add));
    if (h.rank >= 4) for (const rec of game.bets.values()) if (rec.baccarat && (rec.baccarat.choice === "banker" || rec.baccarat.choice === "draw")) addJpStep(players.get(rec.id), 1);
  }
  updateBaccaratWinner();
  syncAllPlayers();
  scheduleSaveAll();
  return logs.join(" / ");
}

function onOuterResult(idx) {
  const key = getCurrentOuterPockets()[idx];

  // 1. リバイバル外周（成功→内周配当倍率 / 失敗→内周リターン倍率）
  if (game.outerMode === "revival") {
    if (key === "rev_ok") {
      game.innerMode = "revival_continue";
      game.revivalContPatternIdx = Math.floor(Math.random() * REVIVAL_CONTINUE_PATTERNS.length);
      sendSfx("special");
      enterCollecting("revival_inner", "🔥 リバイバル成功！！内周の配当倍率抽選へ進みます！");
    } else {
      game.innerMode = "revival_return";
      game.revivalRetPatternIdx = Math.floor(Math.random() * REVIVAL_RETURN_PATTERNS.length);
      sendSfx("out");
      enterCollecting("revival_inner", "🍂 リバイバル失敗…内周のリターン倍率抽選へ進みます！");
    }
    return;
  }

  // 2. JPC外周（ステーション1〜10対抗）
  if (game.outerMode === "jpc") {
    const stNum = parseInt(key.replace("st_", ""), 10);
    const stObj = game.jpc.stations.find((s) => s.num === stNum);
    if (stObj) {
      stObj.count += 1;
      sendSfx("hit");
      if (stObj.count >= 3) {
        game.jpc.challengerNum = stNum;
        enterCollecting("jpc_inner", `👑 枠${stNum}（${stObj.ownerName}）3回達成！内周JACKPOT抽選へ！！`);
      } else {
        enterCollecting("jpc_outer", `🌟 枠${stNum}（${stObj.ownerName}）${stObj.count}/3！`);
      }
    }
    return;
  }

  // 3. 通常ゲーム外周
  const info = SUIT_INFO[key];
  if (key === "out") {
    // 最初の3球はOUT無効。3球すべてOUTなら強制JACKPOT CHANCE！
    if (game.ballCount <= 3) {
      game.firstThreeOuts += 1;
      game.history.push("🌱");
      if (game.firstThreeOuts === 3) {
        serverStats.ballsSinceLastJpc = 0;
        sendSfx("special");
        sendBanner("JACKPOT CHANCE", "3球連続OUT達成！強制突入！！", "jpc", 3500);
        scheduleSaveAll();
        enterCollecting("jpc_prep", "🌟 最初の3球すべてOUT！強制 JACKPOT CHANCE 突入！！");
      } else {
        sendSfx("guard");
        enterCollecting("outer", `第 ${game.ballCount} 球：🍂OUT無効（${game.firstThreeOuts}/3 強制JPCリーチ中）`);
      }
      return;
    }

    // 4〜10球目かつ未発動なら、まず5秒間の沈黙（煽り演出）へ
    if (game.ballCount <= 10 && !game.revivalUsed) {
      game.history.push("🍂");
      game.pendingEndText = `第 ${game.ballCount} 球：🍂枯れ葉OUTで終了`;
      game.pendingReturnMult = 0;
      sendSfx("out");
      enterCollecting("revival_silence", `第 ${game.ballCount} 球：🍂枯れ葉OUT…`);
      return;
    }

    // 11球目以降またはリバイバル使用済みのOUT
    game.history.push("🍂");
    game.pendingEndText = `第 ${game.ballCount} 球：🍂枯れ葉OUTで終了`;
    game.pendingReturnMult = 0;
    sendSfx("out");
    enterCollecting("finish_round", `第 ${game.ballCount} 球：🍂枯れ葉OUT…`);
    return;
  }

  if (key === "special") {
    game.history.push("🌈");
    game.innerMode = "special";
    game.spVariant = rollDynamicSpVariant();
    game.spRevealed = false; // 発射2秒前まで隠す
    game.spTeasing = false;
    sendSfx("special");
    enterCollecting("special", `第 ${game.ballCount} 球：🌈スペシャルタイム突入！`);
    return;
  }

  game.history.push(info.emoji);
  sendSfx("hit");
  const detail = applySuitHits([key], null);
  const msg = `第 ${game.ballCount} 球：${info.emoji}${info.name} HIT！${detail ? " [" + detail + "]" : ""}`;
  if (game.ballCount >= MAX_BALLS) {
    game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！";
    game.pendingReturnMult = 0;
    enterCollecting("perfect_hold", msg);
  } else {
    enterCollecting("outer", msg);
  }
}

function onInnerResult(idx) {
  const res = getCurrentInnerPockets()[idx];

  // 1. JPC内周（MISS×4 / JP×2 / JP×2倍×1）
  if (game.innerMode === "jpc") {
    const stObj = game.jpc.stations.find((s) => s.num === game.jpc.challengerNum);
    if (res.isJp) {
      const jpMult = res.jpMult || 1;
      const prize = game.jpc.pool * jpMult;
      const miniWins = {};
      if (stObj && stObj.ownerId && players.has(stObj.ownerId)) {
        players.get(stObj.ownerId).medals += prize;
        serverStats.totalOut += prize;
      }
      for (const [pid, mb] of game.jpc.miniBets.entries()) {
        if (mb.station === game.jpc.challengerNum && players.has(pid)) {
          const win = mb.bet * 10;
          players.get(pid).medals += win;
          serverStats.totalOut += win;
          miniWins[pid] = win;
        }
      }
      game.jpc.winnerStation = game.jpc.challengerNum;
      game.jpc.winnerName = stObj ? stObj.ownerName : `枠${game.jpc.challengerNum}`;
      game.jpc.winnerPrize = prize;
      game.jpc.winnerJpMult = jpMult;
      game.roundJpcLogs.push({
        ballCount: game.ballCount, pool: game.jpc.pool, jpMult,
        winnerStation: game.jpc.winnerStation, winnerName: game.jpc.winnerName,
        winnerId: stObj ? stObj.ownerId : null, jpPrize: prize, miniWins,
      });
      serverStats.jpPool = JP_POOL_BASE;
      sendSfx("special");
      sendBanner(jpMult === 2 ? "SUPER JACKPOT ×2!!" : "JACKPOT!!", `ST.${game.jpc.winnerStation} ${game.jpc.winnerName} +${prize.toLocaleString()}枚`, "jpc", 4500);
      syncAllPlayers();
      scheduleSaveAll();
      enterCollecting("jpc_win_hold", `👑 ${jpMult === 2 ? "JP 2倍" : "JACKPOT"} 獲得！ST.${game.jpc.winnerStation}（${game.jpc.winnerName}）+${prize.toLocaleString()}枚！！`);
    } else {
      if (stObj) stObj.count = 2; // MISSはリーチ(2)へ戻す
      game.jpc.challengerNum = null;
      sendSfx("out");
      enterCollecting("jpc_outer_after_inner", `💨 MISS！枠${stObj ? stObj.num : ""}はリーチ(2/3)へ戻り外周抽選を再開！`);
    }
    return;
  }

  // 2. スペシャルタイム内周
  if (game.innerMode === "special") {
    sendSfx("special");
    if (res.suits) {
      const detail = applySuitHits(res.suits, res.id);
      game.history.push(res.emoji);
      const msg = `🌈 スペシャル結果：${res.label}${detail ? " [" + detail + "]" : ""}`;
      if (game.ballCount >= MAX_BALLS) {
        game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！";
        game.pendingReturnMult = 0;
        enterCollecting("perfect_hold", msg);
      } else enterCollecting("outer_after_inner", msg);
    } else if (res.multAdd) {
      game.bonusMult = round2(game.bonusMult + res.multAdd);
      game.history.push(`✨${res.emoji}`);
      syncAllPlayers();
      const msg = `🌈 SP枠ヒット：${res.label}`;
      if (game.ballCount >= MAX_BALLS) {
        game.pendingEndText = "🎉 50球完全制覇！PERFECT GAME！！";
        game.pendingReturnMult = 0;
        enterCollecting("perfect_hold", msg);
      } else enterCollecting("outer_after_inner", msg);
    } else if (res.isJpc) {
      serverStats.ballsSinceLastJpc = 0;
      game.history.push("🌟JPC");
      sendBanner("JACKPOT CHANCE", "即割り込みJPC開催！！", "jpc", 3500);
      scheduleSaveAll();
      enterCollecting("jpc_prep", "🌟 JACKPOT CHANCE 獲得！！");
    }
    return;
  }

  // 3. リバイバル内周（成功：配当倍率抽選）
  if (game.innerMode === "revival_continue") {
    sendSfx("special");
    if (res.multAdd > 0) game.bonusMult = round2(game.bonusMult + res.multAdd);
    game.patternIndex = pickRandomPattern(game.patternIndex);
    syncAllPlayers();
    enterCollecting("outer_after_inner", `🔥 復活完了！${res.label}（配置シャッフル＆続行！）`);
    return;
  }

  // 4. リバイバル内周（失敗：リターン倍率抽選）
  if (game.innerMode === "revival_return") {
    sendSfx(res.retMult > 0 ? "special" : "out");
    game.pendingReturnMult = res.retMult || 0;
    game.pendingEndText = `🔥 リターン抽選結果：${res.label}`;
    enterCollecting("finish_round", game.pendingEndText);
  }
}

function finishRound(reasonText, returnMult = 0) {
  game.lastReturnMult = returnMult;
  game.outerMode = "normal";
  game.innerMode = "special";
  game.spVariant = "hidden";
  game.spRevealed = false;
  game.spTeasing = false;

  const results = [];
  let roundOut = 0;

  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet <= 0) continue;
    const pl = players.get(rec.id);
    if (pl && rec.baccarat && game.baccarat.winner === rec.baccarat.choice) {
      addJpStep(pl, rec.baccarat.choice === "draw" ? 2 : 1);
    }
    const pay = sum.totalPayout + sum.returnBonus;
    if (pl) pl.medals += pay;
    roundOut += pay;
    results.push({
      id: rec.id, name: rec.name, totalBet: sum.totalBet,
      payout: pay + sum.jpcPayout + sum.miniJpPayout,
      returnBonus: sum.returnBonus, jpcPayout: sum.jpcPayout + sum.miniJpPayout,
    });
  }

  for (const p of players.values()) {
    if (p.jpcEnteredThisRound) { p.jpSteps = 0; p.jpcEnteredThisRound = false; }
  }

  serverStats.totalOut += roundOut;
  results.sort((a, b) => b.payout - a.payout);
  game.lastResults = results;
  game.phase = "RESULT";
  game.countdown = RESULT_SEC;
  game.statusMessage = reasonText;
  sendSfx("finish");
  syncAllPlayers();
  scheduleSaveAll();
}

// --- 物理＆5秒高速点滅＋回収ゲート処理 ---
function stepPhysics(dt) {
  outerAngle += OUTER_OMEGA * (dt * 60);
  innerAngle += INNER_OMEGA * (dt * 60);
  if (collectFlash > 0) collectFlash = Math.max(0, collectFlash - dt * 2.5);
  for (let i = rimFlashes.length - 1; i >= 0; i--) {
    rimFlashes[i].alpha -= dt * 3.5;
    if (rimFlashes[i].alpha <= 0) rimFlashes.splice(i, 1);
  }

  if (!ball.active) return;

  // ロック中：まず5秒間高速点滅し、5秒経過後に6時方向の回収ゲート通過で回収
  if (ball.lockedIndex !== null) {
    const pos = ball.mode === "outer" ? getOuterPocketPos(ball.lockedIndex) : getInnerPocketPos(ball.lockedIndex);
    ball.x = pos.x;
    ball.y = pos.y;
    ball.lockAge += dt;
    if (game.phase === "COLLECTING" && ball.lockAge >= HIT_FLASH_SEC) {
      if (normalizeAngleDiff(pos.angle, COLLECTION_ANGLE) < 0.085 || ball.lockAge > HIT_FLASH_SEC + 9.5) {
        onBallCollected();
      }
    }
    return;
  }

  ball.age += dt;
  const isOuter = ball.mode === "outer";
  const substeps = 3, sdt = dt / substeps, stepScale = sdt * 60;
  const rMax = (isOuter ? R_OUTER_WALL : R_INNER_WALL) - BALL_R;
  const rMin = (isOuter ? R_MID_WALL : R_HUB) + BALL_R;
  const rRing = isOuter ? R_OUTER_POCKET_RING : R_INNER_POCKET_RING;
  const pocketR = isOuter ? OUTER_POCKET_R : INNER_POCKET_R;
  const pocketCount = isOuter ? 20 : getCurrentInnerPockets().length;
  const omega = isOuter ? OUTER_OMEGA : INNER_OMEGA;
  const inwardPull = isOuter ? 0.30 : 0.36;

  const settleStart = Math.max(2.6, ball.stickDuration - 1.8);
  const inStickPhase = ball.age < settleStart;
  const cruiseCutoff = Math.min(4.8, settleStart * 0.45);

  for (let s = 0; s < substeps; s++) {
    const dx = ball.x - CX, dy = ball.y - CY;
    const dist = Math.hypot(dx, dy) || 0.001;
    const nx = dx / dist, ny = dy / dist;

    if (dist > rRing) { ball.vx -= nx * inwardPull * stepScale; ball.vy -= ny * inwardPull * stepScale; }
    else { const push = (rRing - dist) * 0.011 * stepScale; ball.vx += nx * push; ball.vy += ny * push; }

    const drag = inStickPhase ? (ball.age < cruiseCutoff ? 0.9988 : 0.9984) : (ball.age < ball.stickDuration + 1.5 ? 0.9910 : 0.9840);
    const dragStep = Math.pow(drag, stepScale);
    ball.vx *= dragStep; ball.vy *= dragStep;

    if (inStickPhase && ball.age > cruiseCutoff) {
      const spd = Math.hypot(ball.vx, ball.vy);
      const minSpd = isOuter ? 4.3 : 3.2;
      if (spd < minSpd && spd > 0.01) {
        const boost = 1 + (minSpd - spd) * 0.04 * stepScale;
        ball.vx *= boost; ball.vy *= boost;
      }
    }

    let nearestIdx = 0, nearestDist = Infinity, nearestPos = null;
    for (let i = 0; i < pocketCount; i++) {
      const p = isOuter ? getOuterPocketPos(i) : getInnerPocketPos(i);
      const d = Math.hypot(ball.x - p.x, ball.y - p.y);
      if (d < nearestDist) { nearestDist = d; nearestIdx = i; nearestPos = p; }
    }

    const pvx = -omega * (nearestPos.y - CY), pvy = omega * (nearestPos.x - CX);
    const rvx = ball.vx - pvx, rvy = ball.vy - pvy;
    const relSpeed = Math.hypot(rvx, rvy);

    if (nearestDist < pocketR * 1.25) {
      const canDrop = !inStickPhase && (relSpeed < 2.8 || (ball.age > ball.stickDuration + 0.8 && relSpeed < 4.0));
      if (!canDrop && nearestDist > pocketR * 0.35) {
        const lx = (ball.x - nearestPos.x) / (nearestDist || 0.001);
        const ly = (ball.y - nearestPos.y) / (nearestDist || 0.001);
        const kick = (0.34 + Math.random() * 0.18) * stepScale;
        ball.vx += lx * kick - ly * 0.10 * stepScale + (Math.random() - 0.5) * 0.10;
        ball.vy += ly * kick + lx * 0.10 * stepScale + (Math.random() - 0.5) * 0.10;
        ball.vx *= Math.pow(0.985, stepScale); ball.vy *= Math.pow(0.985, stepScale);
        const now = Date.now();
        if (now - ball.lastRimSound > 130) {
          sendSfx("rim");
          rimFlashes.push({ x: nearestPos.x, y: nearestPos.y, alpha: 0.9 });
          if (rimFlashes.length > 6) rimFlashes.shift();
          ball.lastRimSound = now;
        }
      } else if (canDrop) {
        ball.vx += (nearestPos.x - ball.x) * 0.10 * stepScale - rvx * 0.09 * stepScale;
        ball.vy += (nearestPos.y - ball.y) * 0.10 * stepScale - rvy * 0.09 * stepScale;
      }
    } else if (!inStickPhase) {
      ball.vx += (nearestPos.x - ball.x) * 0.022 * stepScale;
      ball.vy += (nearestPos.y - ball.y) * 0.022 * stepScale;
    }

    ball.x += ball.vx * stepScale; ball.y += ball.vy * stepScale;

    const d2 = Math.hypot(ball.x - CX, ball.y - CY) || 0.001;
    const rx = (ball.x - CX) / d2, ry = (ball.y - CY) / d2;
    if (d2 > rMax) {
      ball.x = CX + rx * rMax; ball.y = CY + ry * rMax;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn > 0) { ball.vx -= 1.55 * vn * rx; ball.vy -= 1.55 * vn * ry; }
    } else if (d2 < rMin) {
      ball.x = CX + rx * rMin; ball.y = CY + ry * rMin;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn < 0) { ball.vx -= 1.65 * vn * rx + (Math.random() - 0.5) * 0.15; ball.vy -= 1.65 * vn * ry + (Math.random() - 0.5) * 0.15; }
    }

    const finalRel = Math.hypot(ball.vx - pvx, ball.vy - pvy);
    if ((!inStickPhase && nearestDist < pocketR * 0.62 && finalRel < 2.6) || (ball.age > ball.stickDuration + 1.2 && nearestDist < pocketR * 0.90 && finalRel < 3.8) || ball.age > ball.stickDuration + 3.0) {
      ball.lockedIndex = nearestIdx;
      ball.x = nearestPos.x; ball.y = nearestPos.y;
      if (isOuter) onOuterResult(nearestIdx);
      else onInnerResult(nearestIdx);
      return;
    }
  }
}

// --- WebSocket ---
wss.on("connection", (ws) => {
  ws.on("close", () => {
    if (ws.playerId) releaseStationIfDisconnected(ws.playerId);
  });

  ws.on("message", (raw) => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === "join") {
      if (msg.authToken && pendingAuth.has(msg.authToken)) {
        const auth = pendingAuth.get(msg.authToken); pendingAuth.delete(msg.authToken);
        if (auth.expiresAt > Date.now()) {
          ws.playerId = auth.id;
          const stNo = assignStationToPlayer(auth.id);
          if (players.has(auth.id)) {
            const p = players.get(auth.id);
            p.name = auth.name; p.isDiscord = true; p.stationNo = stNo;
          } else {
            players.set(auth.id, {
              id: auth.id, name: auth.name, medals: INITIAL_MEDALS, isDiscord: true,
              jpSteps: 0, stationNo: stNo, bingoType: "A", balloonType: "A", jpcEnteredThisRound: false,
            });
          }
          scheduleSaveAll(); sendPlayerUpdate(ws, players.get(auth.id)); ws.send(JSON.stringify(buildSnapshot())); sendMyRoundState(ws);
          return;
        }
      }
      const pid = String(msg.playerId || "").slice(0, 40) || `p_${Date.now()}_${Math.random()}`;
      ws.playerId = pid;
      const stNo = assignStationToPlayer(pid);
      if (!players.has(pid)) {
        const cleanName = String(msg.name || "").trim().slice(0, 12) || `プレイヤー${guestCounter++}`;
        players.set(pid, {
          id: pid, name: cleanName, medals: INITIAL_MEDALS, isDiscord: false,
          jpSteps: 0, stationNo: stNo, bingoType: "A", balloonType: "A", jpcEnteredThisRound: false,
        });
        scheduleSaveAll();
      } else {
        players.get(pid).stationNo = stNo;
      }
      sendPlayerUpdate(ws, players.get(pid)); ws.send(JSON.stringify(buildSnapshot())); sendMyRoundState(ws);
      return;
    }

    const player = ws.playerId ? players.get(ws.playerId) : null;
    if (!player) return;

    if (msg.type === "setName" && !player.isDiscord) {
      const cleanName = String(msg.name || "").trim().slice(0, 12);
      if (cleanName) {
        player.name = cleanName;
        if (game.bets.has(player.id)) game.bets.get(player.id).name = cleanName;
        scheduleSaveAll(); sendPlayerUpdate(ws, player);
      }
      return;
    }

    // ビンゴ55・バルーンのタイプA/B切替（ベットタイム中のみ）
    if (msg.type === "setGameType") {
      if (game.phase !== "BETTING") return;
      const t = msg.variant === "B" ? "B" : "A";
      if (msg.game === "bingo") {
        player.bingoType = t;
        getOrCreateBingoCard(player.id, t);
        const rec = game.bets.get(player.id);
        if (rec && rec.bingo) rec.bingo.type = t;
        sendPlayerUpdate(ws, player); sendMyRoundState(ws);
      } else if (msg.game === "balloon") {
        player.balloonType = t;
        const rec = game.bets.get(player.id);
        if (rec && rec.balloon) rec.balloon.type = t;
        sendPlayerUpdate(ws, player); sendMyRoundState(ws);
      }
      return;
    }

    // ミニJP予想ベット（JPC_PREP中：10枚単位・最大1000枚）
    if (msg.type === "miniJpBet") {
      if (game.phase !== "JPC_PREP") return;
      const station = Math.floor(Number(msg.station) || 0);
      const amount = Math.floor(Number(msg.bet) || 0);
      if (station < 1 || station > 10 || amount < MIN_BET || amount > MAX_BET || amount % 10 !== 0) return;
      const prev = game.jpc.miniBets.get(player.id);
      if (prev) player.medals += prev.bet;
      if (player.medals < amount) {
        if (prev) player.medals -= prev.bet;
        ws.send(JSON.stringify({ type: "notice", text: "所持メダルが足りません。" }));
        return;
      }
      player.medals -= amount;
      serverStats.totalIn += amount;
      game.jpc.miniBets.set(player.id, { station, bet: amount });
      scheduleSaveAll(); sendPlayerUpdate(ws, player); sendMyRoundState(ws);
      return;
    }

    if (msg.type === "cancelBet") {
      if (game.phase !== "BETTING") return;
      const gKey = msg.game;
      if (!["balloon", "bingo", "tower", "baccarat"].includes(gKey)) return;
      const rec = game.bets.get(player.id);
      if (rec && rec[gKey]) {
        player.medals += rec[gKey].bet; rec[gKey] = null;
        scheduleSaveAll(); sendPlayerUpdate(ws, player); sendMyRoundState(ws); broadcast(buildSnapshot());
      }
      return;
    }

    if (msg.type === "bet") {
      if (game.phase !== "BETTING") return;
      const gKey = msg.game;
      if (!["balloon", "bingo", "tower", "baccarat"].includes(gKey)) return;
      // 10枚単位・最大1000枚
      const amount = Math.floor(Number(msg.bet) || 0);
      if (amount < MIN_BET || amount > MAX_BET || amount % 10 !== 0) return;

      let choice = null;
      let variant = null;
      if (gKey === "tower") choice = [...SUITS, ...PAIR_IDS].includes(msg.choice) ? msg.choice : "sun";
      if (gKey === "baccarat") choice = ["player", "banker", "draw"].includes(msg.choice) ? msg.choice : "player";
      if (gKey === "bingo") {
        variant = msg.variant === "B" ? "B" : (msg.variant === "A" ? "A" : (player.bingoType || "A"));
        player.bingoType = variant;
      }
      if (gKey === "balloon") {
        variant = msg.variant === "B" ? "B" : (msg.variant === "A" ? "A" : (player.balloonType || "A"));
        player.balloonType = variant;
      }

      if (!game.bets.has(player.id)) game.bets.set(player.id, { id: player.id, name: player.name, balloon: null, bingo: null, tower: null, baccarat: null });
      const rec = game.bets.get(player.id);
      const prev = rec[gKey];
      if (prev) player.medals += prev.bet;
      if (player.medals < amount) {
        if (prev) player.medals -= prev.bet;
        ws.send(JSON.stringify({ type: "notice", text: "所持メダルが足りません。" }));
        return;
      }
      player.medals -= amount;
      if (choice) rec[gKey] = { bet: amount, choice };
      else if (variant) rec[gKey] = { bet: amount, type: variant };
      else rec[gKey] = { bet: amount };

      if (gKey === "bingo") getOrCreateBingoCard(player.id, variant);
      scheduleSaveAll(); sendPlayerUpdate(ws, player); sendMyRoundState(ws); broadcast(buildSnapshot());
    }
  });
});

// --- メイン常時稼働ループ ---
const TICK_DT = 1 / 60;
let tickCount = 0;

setInterval(() => {
  if (["BETTING", "OUTER_DELAY", "INNER_DELAY", "ZOOM_OUT_DELAY", "LAUNCH_PAUSE", "REVIVAL_SILENCE", "JPC_PREP", "JPC_RESULT", "PERFECT_HOLD", "RESULT"].includes(game.phase)) {
    game.countdown -= TICK_DT;

    // スペシャルタイム内周：ボール発射2秒前に煽り演出のうえSP枠の中身を公開
    if (game.phase === "INNER_DELAY" && game.nextAction === "special") {
      if (!game.spTeasing && !game.spRevealed && game.countdown <= 3.0 && game.countdown > 2.0) {
        game.spTeasing = true;
        sendSfx("sp_tease");
        game.statusMessage = "🌈 SP枠の抽選中……！！";
      }
      if (!game.spRevealed && game.countdown <= 2.0) {
        game.spTeasing = false;
        game.spRevealed = true;
        sendSfx("sp_reveal");
        game.statusMessage = `🌈 SP枠オープン：【 ${SP_VARIANTS[game.spVariant].emoji} 】出現！！`;
      }
    }

    if (game.countdown <= 0) {
      if (game.phase === "BETTING") {
        // ベット終了後：「今回の参加人数」でSTART演出 → 5秒遅延して発射
        lockBetsForRoundStart();
        const pCount = getActiveParticipantsCount();
        sendBanner("START", `今回の参加人数：${pCount}人`, "gold", 3000);
        game.nextAction = "outer";
        game.phase = "OUTER_DELAY";
        game.countdown = OUTER_DELAY_SEC;
        game.statusMessage = "まもなく第1球を発射します…";
      } else if (game.phase === "ZOOM_OUT_DELAY") {
        // ズームアウト完了後から5秒遅延
        game.phase = "OUTER_DELAY";
        game.countdown = OUTER_DELAY_SEC;
        game.statusMessage = game.nextAction === "jpc_outer" ? "まもなくJPC外周ボールを発射します…" : "まもなく次のボールを発射します…";
      } else if (game.phase === "OUTER_DELAY") {
        const act = game.nextAction;
        game.nextAction = null;
        if (act === "outer") launchOuterBall("normal");
        else if (act === "revival_outer") launchOuterBall("revival");
        else if (act === "jpc_outer") launchOuterBall("jpc");
      } else if (game.phase === "INNER_DELAY") {
        const act = game.nextAction;
        game.nextAction = null;
        if (act === "special") launchInnerBall("special");
        else if (act === "revival_inner") launchInnerBall("revival");
        else if (act === "jpc_inner") launchInnerBall("jpc");
      } else if (game.phase === "LAUNCH_PAUSE") {
        const act = game.nextAction;
        game.nextAction = null;
        if (act === "outer") launchOuterBall("normal");
        else if (act === "jpc_outer") launchOuterBall("jpc");
      } else if (game.phase === "REVIVAL_SILENCE") {
        // 5秒間の沈黙煽り後にリバイバル発生を判定
        if (Math.random() < getDynamicRevivalTriggerRate()) {
          game.revivalUsed = true;
          game.outerMode = "revival";
          sendSfx("revival_trigger");
          sendBanner("REVIVAL CHANCE", "復活ポケットを狙え！", "revival", 3200);
          game.nextAction = "revival_outer";
          game.phase = "OUTER_DELAY";
          game.countdown = OUTER_DELAY_SEC;
          game.statusMessage = "🔥 REVIVAL CHANCE 発動！外周抽選へ！";
        } else {
          finishRound(game.pendingEndText, game.pendingReturnMult);
        }
      } else if (game.phase === "JPC_PREP") {
        // JPCベットタイム33秒終了 → 参加人数付きSTART演出 → 5秒遅延して発射
        const jpcIds = new Set();
        for (const st of game.jpc.stations) if (st.ownerId) jpcIds.add(st.ownerId);
        for (const pid of game.jpc.miniBets.keys()) jpcIds.add(pid);
        sendBanner("START", `今回の参加人数：${jpcIds.size}人`, "jpc", 3000);
        game.nextAction = "jpc_outer";
        game.phase = "OUTER_DELAY";
        game.countdown = OUTER_DELAY_SEC;
        game.statusMessage = "🌟 JPC外周抽選 まもなく発射…";
      } else if (game.phase === "JPC_RESULT") {
        resumeMainRoundAfterJpc();
      } else if (game.phase === "PERFECT_HOLD") {
        finishRound(game.pendingEndText, game.pendingReturnMult);
      } else if (game.phase === "RESULT") {
        resetForNextRound();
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
    console.log(`🌻 さんさんガーデン 親機サーバー起動完了！（保存先: ${useUpstash ? "Upstash Redis" : "ローカル"}）`);
  });
}
startServer();
