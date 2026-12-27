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

function cleanEnv(val) {
  return String(val || "").trim().replace(/^["']|["']$/g, "");
}

function round1(n) { return Math.round(n * 10) / 10; }
function round2(n) { return Math.round(n * 100) / 100; }

// --- 設定（環境変数 または config.json）の読み込み ---
let localConfig = {};
if (fs.existsSync(CONFIG_PATH)) {
  try {
    localConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (err) {
    console.warn("⚠️ config.json の読み込みに失敗しました:", err.message);
  }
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

async function upstashCommand(commandArray) {
  const resp = await fetch(upstashConfig.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${upstashConfig.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commandArray),
  });
  const data = await resp.json();
  if (!resp.ok || data.error) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data.result;
}

const app = express();
app.use(express.json());
// MP3用BGMフォルダを通常ブラウザ＆Discord Activityプロキシの両方で配信
app.use("/bgm", express.static(BGM_DIR));
app.use("/.proxy/bgm", express.static(BGM_DIR));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Discord公式SDKをブラウザ用に自動バンドル
let discordSdkBundle = "";
try {
  const built = esbuild.buildSync({
    stdin: {
      contents: 'export { DiscordSDK } from "@discord/embedded-app-sdk";',
      resolveDir: __dirname,
      loader: "js",
    },
    bundle: true,
    format: "iife",
    globalName: "DiscordAppSdk",
    write: false,
  });
  discordSdkBundle = built.outputFiles[0].text;
} catch (err) {
  console.warn("Discord SDKの準備に失敗しました:", err.message);
}

app.get(["/", "/.proxy", "/.proxy/"], (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get(["/discord-sdk.js", "/.proxy/discord-sdk.js"], (req, res) => {
  res.type("application/javascript").send(discordSdkBundle);
});

// --- Discord OAuth2 トークン交換＆本人確認 ---
const pendingAuth = new Map();

app.post(["/api/token", "/.proxy/api/token"], async (req, res) => {
  const code = req.body && req.body.code;
  if (!code) return res.status(400).json({ error: "認証コードがありません" });

  const clientId = discordConfig.DISCORD_CLIENT_ID;
  const clientSecret = discordConfig.DISCORD_CLIENT_SECRET;
  if (!clientId || !clientSecret || clientSecret.includes("ここに")) {
    return res.status(500).json({ error: "DISCORD_CLIENT_ID / SECRET が設定されていません" });
  }

  try {
    const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code: String(code),
      }),
    });

    const tokenData = await tokenResp.json();
    if (!tokenResp.ok || !tokenData.access_token) {
      return res.status(400).json({ error: tokenData.error_description || "トークン交換に失敗しました" });
    }

    const userResp = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const userData = await userResp.json();
    if (!userResp.ok || !userData.id) {
      return res.status(400).json({ error: "Discordユーザー情報の取得に失敗しました" });
    }

    const discordId = `dc_${userData.id}`;
    const displayName = String(userData.global_name || userData.username || "Discordユーザー").trim().slice(0, 12);
    const authToken = crypto.randomBytes(24).toString("hex");
    pendingAuth.set(authToken, {
      id: discordId,
      name: displayName,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    res.json({
      access_token: tokenData.access_token,
      authToken,
      user: { id: discordId, name: displayName },
    });
  } catch (err) {
    console.error("Discord認証通信エラー:", err);
    res.status(500).json({ error: "Discordサーバーとの通信に失敗しました" });
  }
});

// --- ゲーム定数 ---
const BETTING_SEC = 30.0;
const INTERVAL_SEC = 3.0;
const RESULT_SEC = 13.0; // リザルト表示13秒
const MAX_BALLS = 50;
const INITIAL_MEDALS = 1000;
const MAX_JP_STEPS = 10;
const JPC_ENTRY_STEPS = 5;
const JP_POOL_BASE = 2000;
const REVIVAL_CONTINUE_RATE = 0.60;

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
  hidden: { id: "sp_hidden", emoji: "❓SP",  label: "SP枠（突入時に決定）",  color: "#d4a64a" },
  mult10: { id: "sp_m10",    multAdd: 0.1,  emoji: "+10%",  label: "配当倍率 +10% UP！",   color: "#d35400" },
  mult50: { id: "sp_m50",    multAdd: 0.5,  emoji: "+50%",  label: "配当倍率 +50% 大UP！", color: "#f39c12" },
  jpc:    { id: "sp_jpc",    isJpc: true,   emoji: "🌟JPC", label: "🌟 JP Chance 突入！！", color: "#ff5e57" },
};

// 外周20ポケットの3配列パターン
const OUTER_PATTERNS = [
  {
    name: "配列A（バランス）",
    pockets: [
      "sun", "drop", "leaf", "flower", "special",
      "sun", "drop", "leaf", "flower", "out",
      "sun", "drop", "leaf", "flower", "special",
      "sun", "drop", "leaf", "flower", "out",
    ],
  },
  {
    name: "配列B（ゾーン固まり）",
    pockets: [
      "sun", "sun", "drop", "drop", "special",
      "leaf", "leaf", "flower", "flower", "out",
      "sun", "drop", "leaf", "flower", "special",
      "flower", "leaf", "drop", "sun", "out",
    ],
  },
  {
    name: "配列C（スリル集中）",
    pockets: [
      "out", "special", "sun", "leaf", "drop",
      "flower", "sun", "flower", "drop", "leaf",
      "special", "out", "flower", "sun", "leaf",
      "drop", "flower", "drop", "sun", "leaf",
    ],
  },
];

// 内周8ポケット：リバイバルチャンス【復活タイプ】
const REVIVAL_CONTINUE_POCKETS = [
  { id: "rc_100",   multAdd: 1.0, emoji: "+100%", label: "復活＆配当倍率 +100% 大UP！！", color: "#f1c40f" },
  { id: "rc_10a",   multAdd: 0.1, emoji: "+10%",  label: "復活＆配当倍率 +10% UP！",      color: "#16a085" },
  { id: "rc_miss1", multAdd: 0.0, emoji: "MISS",  label: "倍率UPなし（復活再開！）",      color: "#576574" },
  { id: "rc_50",    multAdd: 0.5, emoji: "+50%",  label: "復活＆配当倍率 +50% UP！",      color: "#e67e22" },
  { id: "rc_10b",   multAdd: 0.1, emoji: "+10%",  label: "復活＆配当倍率 +10% UP！",      color: "#16a085" },
  { id: "rc_miss2", multAdd: 0.0, emoji: "MISS",  label: "倍率UPなし（復活再開！）",      color: "#576574" },
  { id: "rc_10c",   multAdd: 0.1, emoji: "+10%",  label: "復活＆配当倍率 +10% UP！",      color: "#16a085" },
  { id: "rc_miss3", multAdd: 0.0, emoji: "MISS",  label: "倍率UPなし（復活再開！）",      color: "#576574" },
];

// 内周8ポケット：リバイバルチャンス【リターンタイプ】
const REVIVAL_RETURN_POCKETS = [
  { id: "rr_20",  retMult: 2.0, emoji: "×2.0", label: "BET × 2.0倍 返還！！", color: "#f1c40f" },
  { id: "rr_05a", retMult: 0.5, emoji: "×0.5", label: "BET × 0.5倍 返還！",   color: "#3498db" },
  { id: "rr_00a", retMult: 0.0, emoji: "×0",   label: "返還なし（×0）",        color: "#576574" },
  { id: "rr_10a", retMult: 1.0, emoji: "×1.0", label: "BET × 1.0倍 返還！",   color: "#2ecc71" },
  { id: "rr_05b", retMult: 0.5, emoji: "×0.5", label: "BET × 0.5倍 返還！",   color: "#3498db" },
  { id: "rr_00b", retMult: 0.0, emoji: "×0",   label: "返還なし（×0）",        color: "#576574" },
  { id: "rr_10b", retMult: 1.0, emoji: "×1.0", label: "BET × 1.0倍 返還！",   color: "#2ecc71" },
  { id: "rr_05c", retMult: 0.5, emoji: "×0.5", label: "BET × 0.5倍 返還！",   color: "#3498db" },
];

// --- P/O 96% 校正済み配当テーブル ---
function calcTowerSingleRate(steps) {
  const table = [0, 0.05, 0.15, 0.35, 0.60, 0.95, 1.35, 1.85, 2.50, 3.30, 4.30];
  if (steps < table.length) return table[steps];
  return round2(4.30 + (steps - 10) * 1.1);
}

function calcTowerPairRate(steps) {
  const table = [0, 2.5, 10.0, 30.0, 75.0];
  if (steps < table.length) return table[steps];
  return round2(75.0 + (steps - 4) * 50.0);
}

function calcBingoLineRate(lines) {
  const table = [0, 2.5, 6.5, 16.0, 36.0, 80.0, 175.0, 350.0, 600.0];
  if (lines < table.length) return table[lines];
  return 600.0 + (lines - 8) * 200.0;
}

const BINGO_SUIT_RANGES = {
  sun:    { min: 1,  max: 14 },
  drop:   { min: 15, max: 28 },
  leaf:   { min: 29, max: 42 },
  flower: { min: 43, max: 55 },
};

function getBingoNumSuit(num) {
  if (num <= 14) return "sun";
  if (num <= 28) return "drop";
  if (num <= 42) return "leaf";
  return "flower";
}

const BINGO_LINES = [
  [0, 1, 2, 3, 4], [5, 6, 7, 8, 9], [10, 11, 12, 13, 14], [15, 16, 17, 18, 19], [20, 21, 22, 23, 24],
  [0, 5, 10, 15, 20], [1, 6, 11, 16, 21], [2, 7, 12, 17, 22], [3, 8, 13, 18, 23], [4, 9, 14, 19, 24],
  [0, 6, 12, 18, 24], [4, 8, 12, 16, 20],
];

// --- 盤面＆物理パラメータ（突起なし・5〜30秒のムラがある粘り物理） ---
const CX = 240, CY = 240;
const R_OUTER_WALL = 224;
const R_OUTER_POCKET_RING = 152;
const OUTER_POCKET_R = 16.5;
const R_MID_WALL = 114;

const R_INNER_WALL = 104;
const R_INNER_POCKET_RING = 58;
const INNER_POCKET_R = 15.0;
const R_HUB = 22;
const BALL_R = 9;

const OUTER_OMEGA = 0.013;
const INNER_OMEGA = -0.020;

// 13秒を目安にしつつ、5秒〜30秒の自然なムラが出る粘り時間分布
function pickBallStickDuration() {
  const r = Math.random();
  if (r < 0.28) return 5.0 + Math.random() * 4.5;   // 5.0〜9.5秒（早決着）
  if (r < 0.68) return 9.5 + Math.random() * 6.0;   // 9.5〜15.5秒（目安13秒帯）
  if (r < 0.88) return 15.5 + Math.random() * 7.5;  // 15.5〜23.0秒（粘り）
  return 23.0 + Math.random() * 7.0;                // 23.0〜30.0秒（超ロング粘り）
}

// --- 永続データ（プレイヤー＆裏サーバー統計） ---
const players = new Map();
const serverStats = {
  totalIn: 0,
  totalOut: 0,
  ballsSinceLastJpc: 0,
  jpPool: JP_POOL_BASE,
};

let guestCounter = 1;
let saveTimer = null;
let isSaving = false;
let savePending = false;

function restorePlayersFromObject(raw) {
  let count = 0;
  if (raw && typeof raw === "object") {
    for (const [id, data] of Object.entries(raw)) {
      if (data && typeof data.medals === "number") {
        players.set(id, {
          id,
          name: String(data.name || "プレイヤー").slice(0, 12),
          medals: Math.max(0, Math.floor(data.medals)),
          isDiscord: Boolean(data.isDiscord),
          jpSteps: Math.max(0, Math.min(MAX_JP_STEPS, Math.floor(Number(data.jpSteps) || 0))),
          jpcEnteredThisRound: false,
        });
        count += 1;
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
      if (pRes) {
        const parsed = typeof pRes === "string" ? JSON.parse(pRes) : pRes;
        const count = restorePlayersFromObject(parsed);
        console.log(`☁️ Upstashからプレイヤーデータ読込完了（${count}人分）`);
      } else {
        console.log("☁️ Upstash接続OK（プレイヤーデータ初回0件）");
      }
      const sRes = await upstashCommand(["GET", UPSTASH_STATS_KEY]);
      if (sRes) {
        const parsedStats = typeof sRes === "string" ? JSON.parse(sRes) : sRes;
        restoreStatsFromObject(parsedStats);
        console.log(`☁️ Upstashからサーバー統計読込完了（JPプール: ${serverStats.jpPool}枚）`);
      }
      return;
    } catch (err) {
      console.error("⚠️ Upstash読み込みエラー:", err.message);
    }
  }

  if (fs.existsSync(DATA_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
      const count = restorePlayersFromObject(raw);
      console.log(`💾 ローカルからプレイヤー読込完了（${count}人分）`);
    } catch (err) {}
  }
  if (fs.existsSync(STATS_PATH)) {
    try {
      restoreStatsFromObject(JSON.parse(fs.readFileSync(STATS_PATH, "utf8")));
    } catch (err) {}
  }
}

async function saveAllDataNow() {
  if (isSaving) {
    savePending = true;
    return;
  }
  isSaving = true;
  try {
    do {
      savePending = false;
      const pObj = {};
      for (const [id, p] of players.entries()) {
        pObj[id] = {
          name: p.name,
          medals: p.medals,
          isDiscord: Boolean(p.isDiscord),
          jpSteps: p.jpSteps || 0,
        };
      }
      const pStr = JSON.stringify(pObj);
      const sStr = JSON.stringify({
        totalIn: serverStats.totalIn,
        totalOut: serverStats.totalOut,
        ballsSinceLastJpc: serverStats.ballsSinceLastJpc,
        jpPool: Math.floor(serverStats.jpPool),
      });

      if (useUpstash) {
        try {
          await upstashCommand(["SET", UPSTASH_PLAYERS_KEY, pStr]);
          await upstashCommand(["SET", UPSTASH_STATS_KEY, sStr]);
        } catch (err) {
          console.error("⚠️ Upstash保存エラー:", err.message);
        }
      } else {
        try {
          fs.writeFileSync(DATA_PATH, JSON.stringify(pObj, null, 2), "utf8");
          fs.writeFileSync(STATS_PATH, sStr, "utf8");
        } catch (err) {}
      }
    } while (savePending);
  } finally {
    isSaving = false;
  }
}

function scheduleSaveAll() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveAllDataNow(); }, 300);
}

// --- 裏パラメータによる動的確率計算 ---
function getDynamicRevivalTriggerRate() {
  const BASE_IN = 50000;
  const BASE_OUT = 48000;
  const actualPo = (BASE_OUT + serverStats.totalOut) / (BASE_IN + serverStats.totalIn);
  return Math.min(0.65, Math.max(0.10, 0.35 + (0.96 - actualPo) * 3.75));
}

function rollDynamicSpVariant() {
  const b = serverStats.ballsSinceLastJpc;
  let jpcProb, m50Prob;
  if (b < 30) {
    jpcProb = 0.05; m50Prob = 0.35;
  } else if (b < 70) {
    jpcProb = 0.25; m50Prob = 0.30;
  } else if (b < 120) {
    jpcProb = 0.50; m50Prob = 0.25;
  } else if (b < 180) {
    jpcProb = 0.75; m50Prob = 0.15;
  } else {
    jpcProb = 1.00; m50Prob = 0.00;
  }
  const r = Math.random();
  if (r < jpcProb) return "jpc";
  if (r < jpcProb + m50Prob) return "mult50";
  return "mult10";
}

// --- 4ゲーム用ロジックヘルパー ---
function shuffleArray(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomSuit() {
  return SUITS[Math.floor(Math.random() * SUITS.length)];
}

function generatePokerHand() {
  return [randomSuit(), randomSuit(), randomSuit(), randomSuit(), randomSuit()];
}

function evaluatePokerHand(cards) {
  const counts = {};
  for (const c of cards) counts[c] = (counts[c] || 0) + 1;
  const freq = Object.values(counts).sort((a, b) => b - a);
  if (freq[0] === 5) return { rank: 6, name: "ファイブカード", add: 1.0 };
  if (freq[0] === 4) return { rank: 5, name: "フォーカード",   add: 0.5 };
  if (freq[0] === 3 && freq[1] === 2) return { rank: 4, name: "フルハウス", add: 0.4 };
  if (freq[0] === 3) return { rank: 3, name: "スリーカード",   add: 0.3 };
  if (freq[0] === 2 && freq[1] === 2) return { rank: 2, name: "ツーペア",   add: 0.2 };
  return { rank: 1, name: "ワンペア", add: 0.1 };
}

function createBalloonStage(stage, levelUps) {
  const nextSuit = randomSuit();
  const hps = stage === 1 ? shuffleArray([1, 1, 2, 2]) : shuffleArray([1, 2, 2, 3]);
  const boost = 1 + (stage - 1) * 0.35 + levelUps * 0.25;
  const items = {};
  SUITS.forEach((s, i) => {
    const hp = hps[i];
    const baseRate = hp === 1 ? 0.12 : hp === 2 ? 0.22 : 0.35;
    items[s] = {
      hp,
      maxHp: hp,
      rate: round2(baseRate * boost),
      isNext: s === nextSuit,
      popped: false,
    };
  });
  return items;
}

function createBingoCard() {
  const allNums = [];
  for (let i = 1; i <= 55; i++) allNums.push(i);
  const picked = shuffleArray(allNums).slice(0, 24);
  const starIndices = new Set(shuffleArray([...Array(24).keys()]).slice(0, 5));
  const cells = [];
  let pIdx = 0;
  for (let i = 0; i < 25; i++) {
    if (i === 12) {
      cells.push({ num: 0, suit: "free", star: false, opened: true, starClaimed: false });
    } else {
      const num = picked[pIdx];
      cells.push({
        num,
        suit: getBingoNumSuit(num),
        star: starIndices.has(pIdx),
        opened: false,
        starClaimed: false,
      });
      pIdx += 1;
    }
  }
  return { cells, lines: 0 };
}

function countBingoLines(cells) {
  let lines = 0;
  for (const line of BINGO_LINES) {
    if (line.every((idx) => cells[idx].opened)) lines += 1;
  }
  return lines;
}

function addJpStep(player, amount = 1) {
  if (!player || amount <= 0) return;
  for (let i = 0; i < amount; i++) {
    if (player.jpSteps < MAX_JP_STEPS) {
      player.jpSteps += 1;
    } else {
      serverStats.jpPool += 10;
    }
  }
}

// --- ゲーム状態管理 ---
const game = {
  roundId: 0,
  phase: "BETTING",
  countdown: BETTING_SEC,
  ballCount: 0,
  patternIndex: 0,
  innerMode: "special",
  spVariant: "hidden",
  revivalUsed: false,
  betsLocked: false,
  bonusMult: 1.0,
  suitHits: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  pairHits: {},
  balloon: { stage: 1, levelUps: 0, totalRate: 0, poppedCount: 0, items: {} },
  bingoCalled: [],
  bingoCards: new Map(),
  baccarat: {
    playerCards: [],
    bankerCards: [],
    playerHand: { rank: 1, name: "ワンペア", add: 0.1 },
    bankerHand: { rank: 1, name: "ワンペア", add: 0.1 },
    playerMult: 0.6,
    bankerMult: 0.6,
    drawMult: 0.7,
    winner: "draw",
  },
  history: [],
  bets: new Map(),
  roundJpcLogs: [],     // 今ラウンド中に発生したJPC結果の記録
  lastReturnMult: 0,    // 今ラウンドのリターン返還倍率
  lastResults: [],
  statusMessage: "ベット受付中！最大4つのゲームへ同時参加できます",
};

let outerAngle = 0;
let innerAngle = 0;
const rimFlashes = [];

const ball = {
  active: false,
  mode: "outer",
  x: CX, y: CY, vx: 0, vy: 0,
  age: 0,
  stickDuration: 13.0,
  lockedIndex: null,
  lastRimSound: 0,
};

function pickRandomPattern(excludeIndex = -1) {
  const candidates = OUTER_PATTERNS.map((_, idx) => idx).filter((idx) => idx !== excludeIndex);
  return candidates[Math.floor(Math.random() * candidates.length)];
}

function getCurrentOuterPockets() {
  return OUTER_PATTERNS[game.patternIndex].pockets;
}

function getCurrentInnerPockets() {
  if (game.innerMode === "revival_continue") return REVIVAL_CONTINUE_POCKETS;
  if (game.innerMode === "revival_return") return REVIVAL_RETURN_POCKETS;
  return [...TWO_SUIT_PAIRS, SP_VARIANTS[game.spVariant] || SP_VARIANTS.hidden];
}

function getOuterPocketPos(idx) {
  const a = outerAngle + (idx / 20) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_OUTER_POCKET_RING, y: CY + Math.sin(a) * R_OUTER_POCKET_RING };
}

function getInnerPocketPos(idx) {
  const count = getCurrentInnerPockets().length || 7;
  const a = innerAngle + (idx / count) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_INNER_POCKET_RING, y: CY + Math.sin(a) * R_INNER_POCKET_RING };
}

// 10球ごとにBGMチェンジ
function getBgmScene() {
  if (game.phase === "BETTING") return "betting";
  if (game.phase === "WAIT_SPECIAL" || game.phase === "ROLLING_SPECIAL") return "special";
  if (game.phase === "WAIT_REVIVAL" || game.phase === "ROLLING_REVIVAL") return "revival";
  if (game.phase === "RESULT") return "result";
  if (game.ballCount >= 41) return "ball_5";
  if (game.ballCount >= 31) return "ball_4";
  if (game.ballCount >= 21) return "ball_3";
  if (game.ballCount >= 11) return "ball_2";
  return "ball_1";
}

function updateBaccaratWinner() {
  const pRank = game.baccarat.playerHand.rank;
  const bRank = game.baccarat.bankerHand.rank;
  if (pRank > bRank) game.baccarat.winner = "player";
  else if (bRank > pRank) game.baccarat.winner = "banker";
  else game.baccarat.winner = "draw";
}

function getOrCreateBingoCard(playerId) {
  if (!game.bingoCards.has(playerId)) {
    const card = createBingoCard();
    if (game.bingoCalled.length > 0) {
      const calledSet = new Set(game.bingoCalled);
      for (const cell of card.cells) {
        if (cell.num > 0 && calledSet.has(cell.num)) cell.opened = true;
      }
      card.lines = countBingoLines(card.cells);
    }
    game.bingoCards.set(playerId, card);
  }
  return game.bingoCards.get(playerId);
}

function calcPlayerBetsSummary(playerId) {
  const rec = game.bets.get(playerId);
  const res = {
    totalBet: 0,
    totalPayout: 0,
    returnBonus: 0,
    jpcPayout: 0,
    jpcWonCount: 0,
    balloon: { bet: 0, payout: 0 },
    bingo: { bet: 0, payout: 0, lines: 0 },
    tower: { bet: 0, choice: null, steps: 0, payout: 0 },
    baccarat: { bet: 0, choice: null, payout: 0, won: false },
  };
  const card = game.bingoCards.get(playerId);
  if (card) res.bingo.lines = card.lines;

  // 今ラウンドのJPC獲得集計
  for (const log of game.roundJpcLogs) {
    if (log.winnerIds && log.winnerIds.includes(playerId)) {
      res.jpcPayout += log.share;
      res.jpcWonCount += 1;
    }
  }

  if (!rec) return res;

  if (rec.balloon) {
    const pay = Math.floor(rec.balloon.bet * game.balloon.totalRate * game.bonusMult);
    res.balloon = { bet: rec.balloon.bet, payout: pay };
    res.totalBet += rec.balloon.bet;
    res.totalPayout += pay;
  }
  if (rec.bingo) {
    const lines = card ? card.lines : 0;
    const pay = Math.floor(rec.bingo.bet * calcBingoLineRate(lines) * game.bonusMult);
    res.bingo = { bet: rec.bingo.bet, payout: pay, lines };
    res.totalBet += rec.bingo.bet;
    res.totalPayout += pay;
  }
  if (rec.tower) {
    const ch = rec.tower.choice;
    const isPair = PAIR_IDS.includes(ch);
    const steps = isPair ? (game.pairHits[ch] || 0) : (game.suitHits[ch] || 0);
    const rate = isPair ? calcTowerPairRate(steps) : calcTowerSingleRate(steps);
    const pay = Math.floor(rec.tower.bet * rate * game.bonusMult);
    res.tower = { bet: rec.tower.bet, choice: ch, steps, payout: pay };
    res.totalBet += rec.tower.bet;
    res.totalPayout += pay;
  }
  if (rec.baccarat) {
    const ch = rec.baccarat.choice;
    const won = game.baccarat.winner === ch;
    let rate = 0;
    if (won) {
      rate = ch === "player" ? game.baccarat.playerMult :
             ch === "banker" ? game.baccarat.bankerMult : game.baccarat.drawMult;
    }
    const pay = Math.floor(rec.baccarat.bet * rate * game.bonusMult);
    res.baccarat = { bet: rec.baccarat.bet, choice: ch, payout: pay, won };
    res.totalBet += rec.baccarat.bet;
    res.totalPayout += pay;
  }
  if (game.lastReturnMult > 0 && res.totalBet > 0) {
    res.returnBonus = Math.floor(res.totalBet * game.lastReturnMult * game.bonusMult);
  }
  return res;
}

function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

function sendSfx(name) {
  broadcast({ type: "sfx", name });
}

function sendPlayerUpdate(ws, player) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify({
      type: "me",
      player: {
        id: player.id,
        name: player.name,
        medals: player.medals,
        isDiscord: player.isDiscord,
        jpSteps: player.jpSteps || 0,
      },
    }));
  }
}

function sendMyRoundState(ws) {
  if (ws.readyState !== 1 || !ws.playerId) return;
  const card = getOrCreateBingoCard(ws.playerId);
  const summary = calcPlayerBetsSummary(ws.playerId);
  ws.send(JSON.stringify({
    type: "myRound",
    bingoCard: card,
    summary,
  }));
}

function syncAllPlayers() {
  for (const client of wss.clients) {
    if (client.playerId && players.has(client.playerId)) {
      sendPlayerUpdate(client, players.get(client.playerId));
      sendMyRoundState(client);
    }
  }
}

function buildSnapshot() {
  const betsList = [];
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet <= 0) continue;
    const gamesTag = [];
    if (rec.balloon) gamesTag.push("🎈");
    if (rec.bingo) gamesTag.push("🔢");
    if (rec.tower) gamesTag.push("🗼");
    if (rec.baccarat) gamesTag.push("🃏");
    betsList.push({
      id: rec.id,
      name: rec.name,
      gamesText: gamesTag.join(""),
      totalBet: sum.totalBet,
      payout: sum.totalPayout,
    });
  }

  return {
    type: "state",
    onlineCount: wss.clients.size,
    roundId: game.roundId,
    phase: game.phase,
    bgmScene: getBgmScene(),
    countdown: Math.max(0, Number(game.countdown.toFixed(1))),
    maxCountdown:
      game.phase === "BETTING" ? BETTING_SEC :
      game.phase === "RESULT" ? RESULT_SEC : INTERVAL_SEC,
    ballCount: game.ballCount,
    jpPool: Math.floor(serverStats.jpPool),
    outActive: game.ballCount >= 4,
    patternName: OUTER_PATTERNS[game.patternIndex].name,
    outerPockets: getCurrentOuterPockets(),
    innerMode: game.innerMode,
    innerPockets: getCurrentInnerPockets().map((p) => ({ emoji: p.emoji, color: p.color })),
    suitHits: game.suitHits,
    pairHits: game.pairHits,
    balloon: game.balloon,
    bingoCalled: game.bingoCalled,
    baccarat: game.baccarat,
    bonusMult: game.bonusMult,
    history: game.history,
    statusMessage: game.statusMessage,
    bets: betsList,
    roundJpcLogs: game.roundJpcLogs.map((l) => ({
      ballCount: l.ballCount,
      pool: l.pool,
      winnersCount: l.winnersCount,
      share: l.share,
    })),
    lastResults: game.lastResults,
    outerAngle,
    innerAngle,
    rimFlashes: rimFlashes.map((f) => ({
      x: Number(f.x.toFixed(1)),
      y: Number(f.y.toFixed(1)),
      alpha: Number(f.alpha.toFixed(2)),
    })),
    ball: {
      active: ball.active,
      mode: ball.mode,
      x: Number(ball.x.toFixed(2)),
      y: Number(ball.y.toFixed(2)),
      locked: ball.lockedIndex !== null,
    },
  };
}

function resetForNextRound() {
  game.roundId += 1;
  game.phase = "BETTING";
  game.countdown = BETTING_SEC;
  game.ballCount = 0;
  game.patternIndex = pickRandomPattern(-1);
  game.innerMode = "special";
  game.spVariant = "hidden";
  game.revivalUsed = false;
  game.betsLocked = false;
  game.bonusMult = 1.0;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  game.pairHits = {};
  for (const pid of PAIR_IDS) game.pairHits[pid] = 0;

  game.balloon = {
    stage: 1,
    levelUps: 0,
    totalRate: 0,
    poppedCount: 0,
    items: createBalloonStage(1, 0),
  };

  game.bingoCalled = [];
  game.bingoCards.clear();
  for (const client of wss.clients) {
    if (client.playerId) getOrCreateBingoCard(client.playerId);
  }

  const pCards = generatePokerHand();
  const bCards = generatePokerHand();
  game.baccarat = {
    playerCards: pCards,
    bankerCards: bCards,
    playerHand: evaluatePokerHand(pCards),
    bankerHand: evaluatePokerHand(bCards),
    playerMult: 0.6,
    bankerMult: 0.6,
    drawMult: 0.7,
    winner: "draw",
  };
  updateBaccaratWinner();

  game.history = [];
  game.bets.clear();
  game.roundJpcLogs = [];
  game.lastReturnMult = 0;
  game.lastResults = [];
  ball.active = false;
  ball.lockedIndex = null;
  game.statusMessage = `ラウンド #${game.roundId} ベット受付中！（4ゲーム同時参加OK・3球目までOUT無効）`;
  syncAllPlayers();
}

function lockBetsForRoundStart() {
  if (game.betsLocked) return;
  game.betsLocked = true;
  let roundTotalIn = 0;
  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    roundTotalIn += sum.totalBet;
  }
  if (roundTotalIn > 0) {
    serverStats.totalIn += roundTotalIn;
    serverStats.jpPool += roundTotalIn * 0.048;
    scheduleSaveAll();
  }
}

function launchOuterBall() {
  if (!game.betsLocked) lockBetsForRoundStart();

  game.ballCount += 1;
  serverStats.ballsSinceLastJpc += 1;
  game.spVariant = "hidden";
  game.innerMode = "special";

  let extraMsg = "";
  if (game.ballCount === 4) {
    game.patternIndex = pickRandomPattern(game.patternIndex);
    extraMsg = " ⚠️OUT有効＆配置シャッフル！";
  }

  ball.active = true;
  ball.mode = "outer";
  ball.age = 0;
  ball.stickDuration = pickBallStickDuration(); // 5秒〜30秒のムラ（目安13秒）
  ball.lockedIndex = null;

  const a0 = Math.random() * Math.PI * 2;
  const dir = Math.random() < 0.7 ? -1 : 1;
  const r0 = 211;
  const speed = 11.4 + Math.random() * 2.6;

  ball.x = CX + Math.cos(a0) * r0;
  ball.y = CY + Math.sin(a0) * r0;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.15 + Math.random() * 0.25);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.15 + Math.random() * 0.25);

  game.phase = "ROLLING_OUTER";
  game.statusMessage = `第 ${game.ballCount} 球：外周フィールドへ発射！${extraMsg}`;
  sendSfx("launch");
}

function launchInnerBall(kind) {
  ball.active = true;
  ball.mode = "inner";
  ball.age = 0;
  ball.stickDuration = pickBallStickDuration(); // 5秒〜30秒のムラ（目安13秒）
  ball.lockedIndex = null;

  const a0 = Math.random() * Math.PI * 2;
  const dir = Math.random() < 0.7 ? 1 : -1;
  const r0 = 91;
  const speed = 8.0 + Math.random() * 2.0;

  ball.x = CX + Math.cos(a0) * r0;
  ball.y = CY + Math.sin(a0) * r0;
  ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.12 + Math.random() * 0.2);
  ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.12 + Math.random() * 0.2);

  if (kind === "special") {
    game.phase = "ROLLING_SPECIAL";
    const spText = SP_VARIANTS[game.spVariant].emoji;
    game.statusMessage = `🌈 スペシャルタイム（SP枠：${spText}）内周7ポケット抽選中…`;
  } else {
    game.phase = "ROLLING_REVIVAL";
    const typeLabel = game.innerMode === "revival_continue" ? "【復活タイプ】" : "【リターンタイプ】";
    game.statusMessage = `🔥 リバイバルチャンス${typeLabel} 内周抽選中…！`;
  }
  sendSfx("launch");
}

// --- 4ミニゲームへのスート入賞反映 ---
function drawBingoNumberForSuit(suit) {
  const calledSet = new Set(game.bingoCalled);
  const range = BINGO_SUIT_RANGES[suit];
  const candidates = [];
  for (let n = range.min; n <= range.max; n++) {
    if (!calledSet.has(n)) candidates.push(n);
  }
  if (candidates.length === 0) {
    for (let n = 1; n <= 55; n++) {
      if (!calledSet.has(n)) candidates.push(n);
    }
  }
  if (candidates.length === 0) return null;
  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  game.bingoCalled.push(picked);
  return picked;
}

function applySuitHits(suits, pairId = null) {
  const logs = [];

  for (const s of suits) {
    game.suitHits[s] += 1;
    const stp = game.suitHits[s];
    if (stp >= 4 && (stp - 4) % 3 === 0) {
      for (const rec of game.bets.values()) {
        if (rec.tower && rec.tower.choice === s) {
          addJpStep(players.get(rec.id), 1);
        }
      }
    }
  }
  if (pairId) {
    game.pairHits[pairId] = (game.pairHits[pairId] || 0) + 1;
    for (const rec of game.bets.values()) {
      if (rec.tower && rec.tower.choice === pairId) {
        addJpStep(players.get(rec.id), 1);
      }
    }
  }

  for (const s of suits) {
    const item = game.balloon.items[s];
    if (!item) continue;
    if (!item.popped) {
      item.hp -= 1;
      if (item.hp <= 0) {
        item.popped = true;
        game.balloon.totalRate = round2(game.balloon.totalRate + item.rate);
        game.balloon.poppedCount += 1;
        const giveStep = item.isNext || game.balloon.poppedCount % 2 === 0;
        if (giveStep) {
          for (const rec of game.bets.values()) {
            if (rec.balloon) addJpStep(players.get(rec.id), 1);
          }
        }
        if (item.isNext) {
          game.balloon.stage += 1;
          const lv = game.balloon.levelUps;
          game.balloon.levelUps = 0;
          game.balloon.items = createBalloonStage(game.balloon.stage, lv);
          logs.push(`🎈NEXT突破→ステージ${game.balloon.stage}`);
        } else {
          logs.push(`🎈${SUIT_INFO[s].emoji}割れ(+×${item.rate})`);
        }
      }
    } else {
      game.balloon.levelUps += 1;
      logs.push(`🎈次風船LvUP(+${game.balloon.levelUps})`);
    }
  }

  const drawnNums = [];
  for (const s of suits) {
    const num = drawBingoNumberForSuit(s);
    if (num !== null) drawnNums.push(num);
  }
  if (drawnNums.length > 0) {
    logs.push(`🔢${drawnNums.join(",")}`);
    for (const [pid, card] of game.bingoCards.entries()) {
      const rec = game.bets.get(pid);
      const isBettingBingo = Boolean(rec && rec.bingo);
      const player = players.get(pid);
      for (const cell of card.cells) {
        if (cell.num > 0 && drawnNums.includes(cell.num)) {
          cell.opened = true;
          if (cell.star && !cell.starClaimed && isBettingBingo) {
            cell.starClaimed = true;
            addJpStep(player, 1);
          }
        }
      }
      const newLines = countBingoLines(card.cells);
      if (newLines > card.lines) {
        const diff = newLines - card.lines;
        card.lines = newLines;
        if (isBettingBingo) addJpStep(player, diff);
      }
    }
  }

  game.baccarat.drawMult = Math.min(9.9, round1(game.baccarat.drawMult + 0.2));
  const hitPlayer = suits.includes("sun") || suits.includes("drop");
  const hitBanker = suits.includes("leaf") || suits.includes("flower");
  if (hitPlayer) {
    const cards = generatePokerHand();
    const hand = evaluatePokerHand(cards);
    game.baccarat.playerCards = cards;
    game.baccarat.playerHand = hand;
    game.baccarat.playerMult = Math.min(9.9, round1(game.baccarat.playerMult + hand.add));
    if (hand.rank >= 4) {
      for (const rec of game.bets.values()) {
        if (rec.baccarat && (rec.baccarat.choice === "player" || rec.baccarat.choice === "draw")) {
          addJpStep(players.get(rec.id), 1);
        }
      }
    }
  }
  if (hitBanker) {
    const cards = generatePokerHand();
    const hand = evaluatePokerHand(cards);
    game.baccarat.bankerCards = cards;
    game.baccarat.bankerHand = hand;
    game.baccarat.bankerMult = Math.min(9.9, round1(game.baccarat.bankerMult + hand.add));
    if (hand.rank >= 4) {
      for (const rec of game.bets.values()) {
        if (rec.baccarat && (rec.baccarat.choice === "banker" || rec.baccarat.choice === "draw")) {
          addJpStep(players.get(rec.id), 1);
        }
      }
    }
  }
  updateBaccaratWinner();

  syncAllPlayers();
  scheduleSaveAll();
  return logs.join(" / ");
}

function onOuterResult(idx) {
  const key = getCurrentOuterPockets()[idx];
  const info = SUIT_INFO[key];

  if (key === "out") {
    if (game.ballCount <= 3) {
      game.history.push("🌱");
      sendSfx("guard");
      game.statusMessage = `第 ${game.ballCount} 球：🍂枯れ葉OUT → 🌱3球目までOUT無効！`;
      game.phase = "WAIT_OUTER";
      game.countdown = INTERVAL_SEC;
      return;
    }

    const triggerRate = getDynamicRevivalTriggerRate();
    if (game.ballCount <= 10 && !game.revivalUsed && Math.random() < triggerRate) {
      game.revivalUsed = true;
      game.history.push("🔥");
      const isContinue = Math.random() < REVIVAL_CONTINUE_RATE;
      game.innerMode = isContinue ? "revival_continue" : "revival_return";
      game.phase = "WAIT_REVIVAL";
      game.countdown = INTERVAL_SEC;
      sendSfx("revival_trigger");
      game.statusMessage = isContinue
        ? `🔥 リバイバルチャンス発動【復活タイプ】！配当維持＆倍率UP抽選へ！`
        : `🔥 リバイバルチャンス発動【リターンタイプ】！BET返還倍率の抽選へ！`;
      return;
    }

    game.history.push("🍂");
    sendSfx("out");
    finishRound(`第 ${game.ballCount} 球：🍂枯れ葉OUTでラウンド終了！`, 0);
    return;
  }

  if (key === "special") {
    game.history.push("🌈");
    game.innerMode = "special";
    game.spVariant = rollDynamicSpVariant();
    game.phase = "WAIT_SPECIAL";
    game.countdown = INTERVAL_SEC;
    sendSfx("special");
    const spLabel = SP_VARIANTS[game.spVariant].emoji;
    game.statusMessage = `第 ${game.ballCount} 球：🌈スペシャルタイム突入！（SP枠に ${spLabel} が出現！）`;
    return;
  }

  game.history.push(info.emoji);
  sendSfx("hit");
  const detail = applySuitHits([key], null);
  game.statusMessage = `第 ${game.ballCount} 球：${info.emoji}${info.name} HIT！${detail ? " [" + detail + "]" : ""}`;

  if (game.ballCount >= MAX_BALLS) {
    finishRound("🎉 最大50球完走（マックスゲーム）！！", 0);
  } else {
    game.phase = "WAIT_OUTER";
    game.countdown = INTERVAL_SEC;
  }
}

function onInnerResult(idx) {
  const list = getCurrentInnerPockets();
  const res = list[idx];

  if (game.innerMode === "special") {
    sendSfx("special");
    if (res.suits) {
      const detail = applySuitHits(res.suits, res.id);
      game.history.push(res.emoji);
      game.statusMessage = `🌈 スペシャル結果：${res.label}${detail ? " [" + detail + "]" : ""}`;
    } else if (res.multAdd) {
      game.bonusMult = round2(game.bonusMult + res.multAdd);
      game.history.push(`✨${res.emoji}`);
      game.statusMessage = `🌈 SP枠ヒット：${res.label}（現在 ×${game.bonusMult.toFixed(1)}）`;
      syncAllPlayers();
    } else if (res.isJpc) {
      serverStats.ballsSinceLastJpc = 0;
      game.history.push("🌟JPC");
      const qualified = [];
      for (const client of wss.clients) {
        const p = client.playerId ? players.get(client.playerId) : null;
        if (p && p.jpSteps >= JPC_ENTRY_STEPS && !qualified.includes(p)) {
          qualified.push(p);
        }
      }
      const prizePool = Math.floor(serverStats.jpPool);
      if (qualified.length > 0) {
        const share = Math.floor(prizePool / qualified.length);
        for (const p of qualified) {
          p.medals += share;
          p.jpcEnteredThisRound = true;
        }
        serverStats.totalOut += share * qualified.length;
        serverStats.jpPool = JP_POOL_BASE;
        game.roundJpcLogs.push({
          ballCount: game.ballCount,
          pool: prizePool,
          winnersCount: qualified.length,
          share,
          winnerIds: qualified.map((p) => p.id),
        });
        game.statusMessage = `🌟 JP Chance当選！ステップ5以上の ${qualified.length}名 に各 +${share.toLocaleString()}枚（OUTまでステップ保持！）`;
      } else {
        game.roundJpcLogs.push({
          ballCount: game.ballCount,
          pool: prizePool,
          winnersCount: 0,
          share: 0,
          winnerIds: [],
        });
        game.statusMessage = `🌟 JP Chance当選！（ステップ5以上の対象者なし・次回JPCへプール持ち越し）`;
      }
      syncAllPlayers();
      scheduleSaveAll();
    }

    game.spVariant = "hidden";
    if (game.ballCount >= MAX_BALLS) {
      finishRound("🎉 最大50球完走（マックスゲーム）！！", 0);
    } else {
      game.phase = "WAIT_OUTER";
      game.countdown = INTERVAL_SEC;
    }
    return;
  }

  if (game.innerMode === "revival_continue") {
    sendSfx("special");
    if (res.multAdd > 0) {
      game.bonusMult = round2(game.bonusMult + res.multAdd);
    }
    game.patternIndex = pickRandomPattern(game.patternIndex);
    game.innerMode = "special";
    game.spVariant = "hidden";
    game.statusMessage = `🔥 復活成功！${res.label}（配置シャッフル！）`;
    game.phase = "WAIT_OUTER";
    game.countdown = INTERVAL_SEC;
    syncAllPlayers();
    return;
  }

  if (game.innerMode === "revival_return") {
    sendSfx(res.retMult > 0 ? "special" : "out");
    const retMult = res.retMult || 0;
    game.innerMode = "special";
    game.spVariant = "hidden";
    finishRound(`🔥 リターン結果：${res.label}（現在倍率 ×${game.bonusMult.toFixed(1)} 乗算）`, retMult);
  }
}

function finishRound(reasonText, returnMult = 0) {
  game.lastReturnMult = returnMult;
  const results = [];
  let roundTotalOut = 0;

  for (const rec of game.bets.values()) {
    const sum = calcPlayerBetsSummary(rec.id);
    if (sum.totalBet <= 0) continue;

    const player = players.get(rec.id);
    if (player && rec.baccarat && game.baccarat.winner === rec.baccarat.choice) {
      addJpStep(player, rec.baccarat.choice === "draw" ? 2 : 1);
    }

    const payout = sum.totalPayout + sum.returnBonus;
    if (player) {
      player.medals += payout;
    }
    roundTotalOut += payout;
    results.push({
      id: rec.id,
      name: rec.name,
      totalBet: sum.totalBet,
      payout: payout + sum.jpcPayout,
      returnBonus: sum.returnBonus,
      jpcPayout: sum.jpcPayout,
    });
  }

  for (const p of players.values()) {
    if (p.jpcEnteredThisRound) {
      p.jpSteps = 0;
      p.jpcEnteredThisRound = false;
    }
  }

  serverStats.totalOut += roundTotalOut;
  results.sort((a, b) => b.payout - a.payout);
  game.lastResults = results;
  game.phase = "RESULT";
  game.countdown = RESULT_SEC;
  game.statusMessage = reasonText;
  sendSfx("finish");
  syncAllPlayers();
  scheduleSaveAll();
}

// --- 突起なし・5秒〜30秒のムラがある粘り物理エンジン ---
function stepPhysics(dt) {
  outerAngle += OUTER_OMEGA * (dt * 60);
  innerAngle += INNER_OMEGA * (dt * 60);

  for (let i = rimFlashes.length - 1; i >= 0; i--) {
    rimFlashes[i].alpha -= dt * 3.5;
    if (rimFlashes[i].alpha <= 0) rimFlashes.splice(i, 1);
  }

  if (!ball.active) return;

  if (ball.lockedIndex !== null) {
    const pos = ball.mode === "outer"
      ? getOuterPocketPos(ball.lockedIndex)
      : getInnerPocketPos(ball.lockedIndex);
    ball.x = pos.x;
    ball.y = pos.y;
    return;
  }

  ball.age += dt;
  const isOuter = ball.mode === "outer";
  const substeps = 3;
  const sdt = dt / substeps;
  const stepScale = sdt * 60;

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
    const dx = ball.x - CX;
    const dy = ball.y - CY;
    const dist = Math.hypot(dx, dy) || 0.001;
    const nx = dx / dist;
    const ny = dy / dist;

    if (dist > rRing) {
      const pull = inwardPull * stepScale;
      ball.vx -= nx * pull;
      ball.vy -= ny * pull;
    } else {
      const push = (rRing - dist) * 0.011 * stepScale;
      ball.vx += nx * push;
      ball.vy += ny * push;
    }

    let drag;
    if (inStickPhase) {
      drag = ball.age < cruiseCutoff ? 0.9988 : 0.9984;
    } else if (ball.age < ball.stickDuration + 1.5) {
      drag = 0.9910;
    } else {
      drag = 0.9840;
    }
    const dragStep = Math.pow(drag, stepScale);
    ball.vx *= dragStep;
    ball.vy *= dragStep;

    if (inStickPhase && ball.age > cruiseCutoff) {
      const spd = Math.hypot(ball.vx, ball.vy);
      const minSpd = isOuter ? 4.3 : 3.2;
      if (spd < minSpd && spd > 0.01) {
        const boost = 1 + (minSpd - spd) * 0.04 * stepScale;
        ball.vx *= boost;
        ball.vy *= boost;
      }
    }

    let nearestIdx = 0;
    let nearestDist = Infinity;
    let nearestPos = null;
    for (let i = 0; i < pocketCount; i++) {
      const p = isOuter ? getOuterPocketPos(i) : getInnerPocketPos(i);
      const d = Math.hypot(ball.x - p.x, ball.y - p.y);
      if (d < nearestDist) {
        nearestDist = d;
        nearestIdx = i;
        nearestPos = p;
      }
    }

    const pvx = -omega * (nearestPos.y - CY);
    const pvy =  omega * (nearestPos.x - CX);
    const rvx = ball.vx - pvx;
    const rvy = ball.vy - pvy;
    const relSpeed = Math.hypot(rvx, rvy);

    if (nearestDist < pocketR * 1.25) {
      const canDrop = !inStickPhase && (
        (relSpeed < 2.8) ||
        (ball.age > ball.stickDuration + 0.8 && relSpeed < 4.0)
      );

      if (!canDrop && nearestDist > pocketR * 0.35) {
        const lx = (ball.x - nearestPos.x) / (nearestDist || 0.001);
        const ly = (ball.y - nearestPos.y) / (nearestDist || 0.001);
        const kick = (0.34 + Math.random() * 0.18) * stepScale;
        ball.vx += lx * kick + (-ly) * 0.10 * stepScale + (Math.random() - 0.5) * 0.10;
        ball.vy += ly * kick + ( lx) * 0.10 * stepScale + (Math.random() - 0.5) * 0.10;
        ball.vx *= Math.pow(0.985, stepScale);
        ball.vy *= Math.pow(0.985, stepScale);

        const now = Date.now();
        if (now - ball.lastRimSound > 130) {
          sendSfx("rim");
          rimFlashes.push({ x: nearestPos.x, y: nearestPos.y, alpha: 0.9 });
          if (rimFlashes.length > 6) rimFlashes.shift();
          ball.lastRimSound = now;
        }
      } else if (canDrop) {
        ball.vx += (nearestPos.x - ball.x) * 0.10 * stepScale;
        ball.vy += (nearestPos.y - ball.y) * 0.10 * stepScale;
        ball.vx -= rvx * 0.09 * stepScale;
        ball.vy -= rvy * 0.09 * stepScale;
      }
    } else if (!inStickPhase) {
      ball.vx += (nearestPos.x - ball.x) * 0.022 * stepScale;
      ball.vy += (nearestPos.y - ball.y) * 0.022 * stepScale;
    }

    ball.x += ball.vx * stepScale;
    ball.y += ball.vy * stepScale;

    const d2 = Math.hypot(ball.x - CX, ball.y - CY) || 0.001;
    const rx = (ball.x - CX) / d2;
    const ry = (ball.y - CY) / d2;
    if (d2 > rMax) {
      ball.x = CX + rx * rMax;
      ball.y = CY + ry * rMax;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn > 0) {
        ball.vx -= 1.55 * vn * rx;
        ball.vy -= 1.55 * vn * ry;
      }
    } else if (d2 < rMin) {
      ball.x = CX + rx * rMin;
      ball.y = CY + ry * rMin;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn < 0) {
        ball.vx -= 1.65 * vn * rx + (Math.random() - 0.5) * 0.15;
        ball.vy -= 1.65 * vn * ry + (Math.random() - 0.5) * 0.15;
      }
    }

    const finalRelSpeed = Math.hypot(ball.vx - pvx, ball.vy - pvy);
    if (
      (!inStickPhase && nearestDist < pocketR * 0.62 && finalRelSpeed < 2.6) ||
      (ball.age > ball.stickDuration + 1.2 && nearestDist < pocketR * 0.90 && finalRelSpeed < 3.8) ||
      ball.age > ball.stickDuration + 3.0
    ) {
      ball.lockedIndex = nearestIdx;
      ball.x = nearestPos.x;
      ball.y = nearestPos.y;
      if (isOuter) onOuterResult(nearestIdx);
      else onInnerResult(nearestIdx);
      return;
    }
  }
}

// --- WebSocket 接続処理 ---
wss.on("connection", (ws) => {
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === "join") {
      if (msg.authToken && pendingAuth.has(msg.authToken)) {
        const auth = pendingAuth.get(msg.authToken);
        pendingAuth.delete(msg.authToken);
        if (auth.expiresAt > Date.now()) {
          ws.playerId = auth.id;
          if (players.has(auth.id)) {
            const p = players.get(auth.id);
            p.name = auth.name;
            p.isDiscord = true;
          } else {
            players.set(auth.id, {
              id: auth.id,
              name: auth.name,
              medals: INITIAL_MEDALS,
              isDiscord: true,
              jpSteps: 0,
              jpcEnteredThisRound: false,
            });
          }
          scheduleSaveAll();
          sendPlayerUpdate(ws, players.get(auth.id));
          ws.send(JSON.stringify(buildSnapshot()));
          sendMyRoundState(ws);
          return;
        }
      }

      const pid = String(msg.playerId || "").slice(0, 40) || `p_${Date.now()}_${Math.random()}`;
      ws.playerId = pid;
      if (!players.has(pid)) {
        const defaultName = `プレイヤー${guestCounter++}`;
        const cleanName = String(msg.name || "").trim().slice(0, 12) || defaultName;
        players.set(pid, {
          id: pid,
          name: cleanName,
          medals: INITIAL_MEDALS,
          isDiscord: false,
          jpSteps: 0,
          jpcEnteredThisRound: false,
        });
        scheduleSaveAll();
      }
      sendPlayerUpdate(ws, players.get(pid));
      ws.send(JSON.stringify(buildSnapshot()));
      sendMyRoundState(ws);
      return;
    }

    const player = ws.playerId ? players.get(ws.playerId) : null;
    if (!player) return;

    if (msg.type === "setName") {
      if (player.isDiscord) return;
      const cleanName = String(msg.name || "").trim().slice(0, 12);
      if (cleanName) {
        player.name = cleanName;
        if (game.bets.has(player.id)) game.bets.get(player.id).name = cleanName;
        scheduleSaveAll();
        sendPlayerUpdate(ws, player);
      }
      return;
    }

    if (msg.type === "cancelBet") {
      if (game.phase !== "BETTING") {
        ws.send(JSON.stringify({ type: "notice", text: "抽選中はベットを取り消せません。" }));
        return;
      }
      const gKey = msg.game;
      if (!["balloon", "bingo", "tower", "baccarat"].includes(gKey)) return;
      const rec = game.bets.get(player.id);
      if (rec && rec[gKey]) {
        player.medals += rec[gKey].bet;
        rec[gKey] = null;
        scheduleSaveAll();
        sendPlayerUpdate(ws, player);
        sendMyRoundState(ws);
        broadcast(buildSnapshot());
      }
      return;
    }

    if (msg.type === "bet") {
      if (game.phase !== "BETTING") {
        ws.send(JSON.stringify({ type: "notice", text: "抽選中はベットできません。次の30秒ベットタイムをお待ちください。" }));
        return;
      }
      const gKey = msg.game;
      if (!["balloon", "bingo", "tower", "baccarat"].includes(gKey)) return;

      const amount = Math.floor(Number(msg.bet) || 0);
      if (amount < 10 || amount > 100000) return;

      let choice = null;
      if (gKey === "tower") {
        const allowed = [...SUITS, ...PAIR_IDS];
        choice = allowed.includes(msg.choice) ? msg.choice : "sun";
      } else if (gKey === "baccarat") {
        const allowed = ["player", "banker", "draw"];
        choice = allowed.includes(msg.choice) ? msg.choice : "player";
      }

      if (!game.bets.has(player.id)) {
        game.bets.set(player.id, { id: player.id, name: player.name, balloon: null, bingo: null, tower: null, baccarat: null });
      }
      const rec = game.bets.get(player.id);
      const prev = rec[gKey];
      if (prev) player.medals += prev.bet;

      if (player.medals < amount) {
        if (prev) player.medals -= prev.bet;
        ws.send(JSON.stringify({ type: "notice", text: "所持メダルが足りません。" }));
        return;
      }

      player.medals -= amount;
      rec[gKey] = choice ? { bet: amount, choice } : { bet: amount };
      if (gKey === "bingo") getOrCreateBingoCard(player.id);

      scheduleSaveAll();
      sendPlayerUpdate(ws, player);
      sendMyRoundState(ws);
      broadcast(buildSnapshot());
    }
  });
});

// --- 常時稼働メインループ ---
const TICK_DT = 1 / 60;
let tickCount = 0;

setInterval(() => {
  if (
    game.phase === "BETTING" ||
    game.phase === "WAIT_OUTER" ||
    game.phase === "WAIT_SPECIAL" ||
    game.phase === "WAIT_REVIVAL" ||
    game.phase === "RESULT"
  ) {
    game.countdown -= TICK_DT;
    if (game.countdown <= 0) {
      if (game.phase === "BETTING") {
        launchOuterBall();
      } else if (game.phase === "WAIT_OUTER") {
        launchOuterBall();
      } else if (game.phase === "WAIT_SPECIAL") {
        launchInnerBall("special");
      } else if (game.phase === "WAIT_REVIVAL") {
        launchInnerBall("revival");
      } else if (game.phase === "RESULT") {
        resetForNextRound();
      }
    }
  }

  stepPhysics(TICK_DT);
  tickCount += 1;
  if (tickCount % 2 === 0 && wss.clients.size > 0) {
    broadcast(buildSnapshot());
  }
}, 1000 / 60);

async function shutdown() {
  await saveAllDataNow();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function startServer() {
  await loadAllData();
  resetForNextRound();
  server.listen(PORT, () => {
    console.log("========================================");
    console.log(`🌻 さんさんガーデン 親機サーバー起動完了！（MP3対応・13秒リザルト / 保存先: ${useUpstash ? "Upstash Redis" : "ローカルファイル"}）`);
    console.log(`ポート番号: ${PORT}`);
    console.log("========================================");
  });
}

startServer();
