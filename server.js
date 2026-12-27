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
const UPSTASH_KEY = "sansan_garden_players_v1";

function cleanEnv(val) {
  return String(val || "").trim().replace(/^["']|["']$/g, "");
}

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

if (!discordConfig.DISCORD_CLIENT_ID || !discordConfig.DISCORD_CLIENT_SECRET) {
  console.warn("⚠️ DISCORD_CLIENT_ID / SECRET が未設定です（環境変数または config.json を確認してください）。");
}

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
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Discord公式SDKをブラウザ用に自動バンドルして自前配信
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
  if (!code) {
    return res.status(400).json({ error: "認証コードがありません" });
  }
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
      console.error("Discordトークン交換エラー:", tokenData);
      return res.status(400).json({ error: tokenData.error_description || "トークン交換に失敗しました" });
    }

    const userResp = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const userData = await userResp.json();
    if (!userResp.ok || !userData.id) {
      console.error("Discordユーザー取得エラー:", userData);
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
const BETTING_SEC = 15.0;
const INTERVAL_SEC = 10.0;
const RESULT_SEC = 8.0;
const MAX_BALLS = 50;
const INITIAL_MEDALS = 1000;

const SUIT_INFO = {
  sun:     { name: "太陽",             emoji: "☀️" },
  drop:    { name: "しずく",           emoji: "💧" },
  leaf:    { name: "わかば",           emoji: "🌿" },
  flower:  { name: "はなびら",         emoji: "🌸" },
  rainbow: { name: "レインボーゲート", emoji: "🌈" },
  out:     { name: "枯れ葉OUT",        emoji: "🍂" },
};

const OUTER_POCKETS = [
  "sun", "drop", "leaf", "flower", "rainbow",
  "sun", "drop", "leaf", "flower", "out",
  "sun", "drop", "leaf", "flower", "rainbow",
  "sun", "drop", "leaf", "flower", "out",
];

const INNER_POCKETS = [
  { id: "sunny",   emoji: "☀️", label: "快晴（全員の配当倍率 +50%）" },
  { id: "rain",    emoji: "☔", label: "恵みの雨（次のOUT無効）" },
  { id: "rainbow", emoji: "🌈", label: "虹の祝福（次2球 全属性HIT）" },
  { id: "heal",    emoji: "🚿", label: "じょうろ回復（ライフ+1）" },
  { id: "grow",    emoji: "🌟", label: "大成長（全属性タワー +2段）" },
  { id: "bonus",   emoji: "🎁", label: "ボーナス（全員にBET×2枚）" },
];

function calcTowerRate(steps) {
  const table = [0.0, 0.5, 1.0, 2.0, 4.0, 8.0];
  if (steps < table.length) return table[steps];
  return 8.0 + (steps - 5) * 4.0;
}

const CX = 240, CY = 240;
const R_OUTER_WALL = 224;
const R_OUTER_POCKET_RING = 152;
const OUTER_POCKET_R = 17;
const R_MID_WALL = 114;

const R_INNER_WALL = 102;
const R_INNER_POCKET_RING = 56;
const INNER_POCKET_R = 16;
const R_HUB = 24;
const BALL_R = 9;

const OUTER_OMEGA = 0.011;
const INNER_OMEGA = -0.017;

const outerPins = [];
for (let i = 0; i < 12; i++) {
  const a = (i / 12) * Math.PI * 2;
  outerPins.push({ x: CX + Math.cos(a) * 194, y: CY + Math.sin(a) * 194, r: 5.5, flash: 0 });
}
for (let i = 0; i < 8; i++) {
  const a = ((i + 0.5) / 8) * Math.PI * 2;
  outerPins.push({ x: CX + Math.cos(a) * 124, y: CY + Math.sin(a) * 124, r: 4.5, flash: 0 });
}
const innerPins = [];
for (let i = 0; i < 6; i++) {
  const a = (i / 6) * Math.PI * 2;
  innerPins.push({ x: CX + Math.cos(a) * 84, y: CY + Math.sin(a) * 84, r: 4.5, flash: 0 });
}

// --- プレイヤーデータ保存＆読み込み（Upstash Redis / ローカル自動切替） ---
const players = new Map();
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
        });
        count += 1;
      }
    }
  }
  guestCounter = count + 1;
  return count;
}

async function loadPlayers() {
  if (useUpstash) {
    try {
      const result = await upstashCommand(["GET", UPSTASH_KEY]);
      if (result) {
        const parsed = typeof result === "string" ? JSON.parse(result) : result;
        const count = restorePlayersFromObject(parsed);
        console.log(`☁️ Upstashデータベースから読み込み完了（${count}人分）`);
      } else {
        console.log("☁️ Upstashデータベース接続OK（初回のため保存データはまだ0件です）");
      }
      return;
    } catch (err) {
      console.error("⚠️ Upstashデータベースの読み込みに失敗しました:", err.message);
    }
  }

  if (!fs.existsSync(DATA_PATH)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_PATH, "utf8"));
    const count = restorePlayersFromObject(raw);
    console.log(`💾 ローカルファイルから読み込み完了（${count}人分）`);
  } catch (err) {
    console.warn("⚠️ players_data.json の読み込みに失敗しました:", err.message);
  }
}

async function savePlayersNow() {
  if (isSaving) {
    savePending = true;
    return;
  }
  isSaving = true;
  try {
    do {
      savePending = false;
      const obj = {};
      for (const [id, p] of players.entries()) {
        obj[id] = {
          name: p.name,
          medals: p.medals,
          isDiscord: Boolean(p.isDiscord),
        };
      }
      const jsonStr = JSON.stringify(obj);

      if (useUpstash) {
        try {
          await upstashCommand(["SET", UPSTASH_KEY, jsonStr]);
        } catch (err) {
          console.error("⚠️ Upstashデータベースへの保存に失敗しました:", err.message);
        }
      } else {
        try {
          fs.writeFileSync(DATA_PATH, JSON.stringify(obj, null, 2), "utf8");
        } catch (err) {
          console.warn("⚠️ players_data.json の保存に失敗しました:", err.message);
        }
      }
    } while (savePending);
  } finally {
    isSaving = false;
  }
}

function scheduleSavePlayers() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    savePlayersNow();
  }, 300);
}

const game = {
  roundId: 1,
  phase: "WAITING_BET",
  countdown: 0,
  ballCount: 0,
  life: 2,
  suitHits: { sun: 0, drop: 0, leaf: 0, flower: 0 },
  bonusSteps: 0,
  bonusMult: 1.0,
  flatBonusMult: 0,
  rainGuard: false,
  rainbowTurns: 0,
  weatherLabel: "🌤️ くもり",
  history: [],
  bets: new Map(),
  lastResults: [],
  statusMessage: "誰かがベットすると15秒カウントダウンが始まります！",
};

let outerAngle = 0;
let innerAngle = 0;

const ball = {
  active: false,
  mode: "outer",
  x: CX, y: CY, vx: 0, vy: 0,
  age: 0,
  lockedIndex: null,
  lastPinSound: 0,
};

function getOuterPocketPos(idx) {
  const a = outerAngle + (idx / OUTER_POCKETS.length) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_OUTER_POCKET_RING, y: CY + Math.sin(a) * R_OUTER_POCKET_RING };
}

function getInnerPocketPos(idx) {
  const a = innerAngle + (idx / INNER_POCKETS.length) * Math.PI * 2;
  return { x: CX + Math.cos(a) * R_INNER_POCKET_RING, y: CY + Math.sin(a) * R_INNER_POCKET_RING };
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
    ws.send(JSON.stringify({ type: "me", player }));
  }
}

function syncAllPlayers() {
  for (const client of wss.clients) {
    if (client.playerId && players.has(client.playerId)) {
      sendPlayerUpdate(client, players.get(client.playerId));
    }
  }
}

function calcPayoutForBet(betObj) {
  const steps = game.suitHits[betObj.suit] + game.bonusSteps;
  const rate = calcTowerRate(steps);
  return Math.floor(betObj.bet * rate * game.bonusMult) + betObj.bet * game.flatBonusMult;
}

function buildSnapshot() {
  const betsList = Array.from(game.bets.values()).map((b) => ({
    id: b.id,
    name: b.name,
    bet: b.bet,
    suit: b.suit,
    steps: game.suitHits[b.suit] + game.bonusSteps,
    payout: calcPayoutForBet(b),
  }));

  return {
    type: "state",
    onlineCount: wss.clients.size,
    roundId: game.roundId,
    phase: game.phase,
    countdown: Math.max(0, Number(game.countdown.toFixed(1))),
    maxCountdown:
      game.phase === "BETTING" ? BETTING_SEC :
      game.phase === "RESULT" ? RESULT_SEC : INTERVAL_SEC,
    ballCount: game.ballCount,
    life: game.life,
    suitHits: game.suitHits,
    bonusSteps: game.bonusSteps,
    bonusMult: game.bonusMult,
    flatBonusMult: game.flatBonusMult,
    rainbowTurns: game.rainbowTurns,
    weatherLabel: game.weatherLabel,
    history: game.history,
    statusMessage: game.statusMessage,
    bets: betsList,
    lastResults: game.lastResults,
    outerAngle,
    innerAngle,
    outerPinFlash: outerPins.map((p) => Number(p.flash.toFixed(2))),
    innerPinFlash: innerPins.map((p) => Number(p.flash.toFixed(2))),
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
  game.phase = "WAITING_BET";
  game.countdown = 0;
  game.ballCount = 0;
  game.life = 2;
  game.suitHits = { sun: 0, drop: 0, leaf: 0, flower: 0 };
  game.bonusSteps = 0;
  game.bonusMult = 1.0;
  game.flatBonusMult = 0;
  game.rainGuard = false;
  game.rainbowTurns = 0;
  game.weatherLabel = "🌤️ くもり";
  game.history = [];
  game.bets.clear();
  game.lastResults = [];
  ball.active = false;
  ball.lockedIndex = null;
  game.statusMessage = "新ラウンド受付中！誰かがベットすると15秒カウントダウンが始まります";
}

function launchBall(mode) {
  ball.active = true;
  ball.mode = mode;
  ball.age = 0;
  ball.lockedIndex = null;

  const a0 = Math.random() * Math.PI * 2;
  const dir = Math.random() < 0.5 ? 1 : -1;

  if (mode === "outer") {
    const r0 = 210;
    ball.x = CX + Math.cos(a0) * r0;
    ball.y = CY + Math.sin(a0) * r0;
    const speed = 9.5 + Math.random() * 3.5;
    ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * (0.6 + Math.random() * 0.8);
    ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * (0.6 + Math.random() * 0.8);
    game.phase = "ROLLING_OUTER";
    game.statusMessage = `第 ${game.ballCount} 球：外周フィールドへボール発射！`;
  } else {
    const r0 = 90;
    ball.x = CX + Math.cos(a0) * r0;
    ball.y = CY + Math.sin(a0) * r0;
    const speed = 6.5 + Math.random() * 2.5;
    ball.vx = -Math.sin(a0) * speed * dir - Math.cos(a0) * 0.5;
    ball.vy =  Math.cos(a0) * speed * dir - Math.sin(a0) * 0.5;
    game.phase = "ROLLING_INNER";
    game.statusMessage = `🌈 内周「お天気ルーレット」抽選中…！`;
  }
  sendSfx("launch");
}

function onOuterResult(idx) {
  const key = OUTER_POCKETS[idx];
  const info = SUIT_INFO[key];

  if (key === "out") {
    if (game.ballCount <= 3) {
      game.history.push("🌱");
      sendSfx("guard");
      game.statusMessage = `第 ${game.ballCount} 球：🍂枯れ葉OUT → 🌱3球目まで芽吹きガード！`;
      game.phase = "WAIT_OUTER";
      game.countdown = INTERVAL_SEC;
      return;
    }
    if (game.rainGuard) {
      game.rainGuard = false;
      game.weatherLabel = game.rainbowTurns > 0 ? "🌈 虹の祝福" : "🌤️ くもり";
      game.history.push("☔");
      sendSfx("guard");
      game.statusMessage = `第 ${game.ballCount} 球：🍂枯れ葉OUT → ☔恵みの雨でガード成功！`;
      game.phase = "WAIT_OUTER";
      game.countdown = INTERVAL_SEC;
      return;
    }
    game.life -= 1;
    game.history.push("🍂");
    sendSfx("out");
    if (game.life <= 0) {
      finishRound("🍂 枯れ葉OUTでライフが0になり終了！");
    } else {
      game.statusMessage = `第 ${game.ballCount} 球：🍂枯れ葉OUT（残りライフ ${game.life}）`;
      game.phase = "WAIT_OUTER";
      game.countdown = INTERVAL_SEC;
    }
    return;
  }

  if (key === "rainbow") {
    game.history.push("🌈");
    sendSfx("special");
    game.statusMessage = `第 ${game.ballCount} 球：🌈レインボーゲート突入！10秒後に内周抽選へ進みます`;
    game.phase = "WAIT_INNER";
    game.countdown = INTERVAL_SEC;
    return;
  }

  game.history.push(info.emoji);
  const isRainbowHit = game.rainbowTurns > 0;
  if (isRainbowHit) {
    game.rainbowTurns -= 1;
    if (game.rainbowTurns === 0) {
      game.weatherLabel = game.rainGuard ? "☔ 恵みの雨" : "🌤️ くもり";
    }
    game.suitHits.sun += 1;
    game.suitHits.drop += 1;
    game.suitHits.leaf += 1;
    game.suitHits.flower += 1;
    sendSfx("hit");
    game.statusMessage = `第 ${game.ballCount} 球：${info.emoji}${info.name}（🌈虹の祝福で全属性 +1段！）`;
  } else {
    game.suitHits[key] += 1;
    sendSfx("hit");
    game.statusMessage = `第 ${game.ballCount} 球：${info.emoji}${info.name} にヒット！（${info.emoji} +1段）`;
  }

  if (game.ballCount >= MAX_BALLS) {
    finishRound("🎉 最大50球完走！！");
  } else {
    game.phase = "WAIT_OUTER";
    game.countdown = INTERVAL_SEC;
  }
}

function onInnerResult(idx) {
  const res = INNER_POCKETS[idx];
  sendSfx("special");

  if (res.id === "sunny") {
    game.bonusMult = Math.round((game.bonusMult + 0.5) * 10) / 10;
    game.weatherLabel = "☀️ 快晴";
  } else if (res.id === "rain") {
    game.rainGuard = true;
    game.weatherLabel = "☔ 恵みの雨";
  } else if (res.id === "rainbow") {
    game.rainbowTurns += 2;
    game.weatherLabel = "🌈 虹の祝福";
  } else if (res.id === "heal") {
    game.life = Math.min(3, game.life + 1);
  } else if (res.id === "grow") {
    game.bonusSteps += 2;
  } else if (res.id === "bonus") {
    game.flatBonusMult += 2;
  }

  game.statusMessage = `✨ 内周結果：${res.emoji} ${res.label}！`;

  if (game.ballCount >= MAX_BALLS) {
    finishRound("🎉 最大50球完走！！");
  } else {
    game.phase = "WAIT_OUTER";
    game.countdown = INTERVAL_SEC;
  }
}

function finishRound(reasonText) {
  const results = [];
  for (const betObj of game.bets.values()) {
    const payout = calcPayoutForBet(betObj);
    const player = players.get(betObj.id);
    if (player) {
      player.medals += payout;
    }
    results.push({
      id: betObj.id,
      name: betObj.name,
      suit: betObj.suit,
      bet: betObj.bet,
      payout,
    });
  }
  results.sort((a, b) => b.payout - a.payout);
  game.lastResults = results;
  game.phase = "RESULT";
  game.countdown = RESULT_SEC;
  game.statusMessage = `${reasonText} 結果発表中…`;
  sendSfx("finish");
  syncAllPlayers();
  scheduleSavePlayers();
}

function stepPhysics(dt) {
  outerAngle += OUTER_OMEGA * (dt * 60);
  innerAngle += INNER_OMEGA * (dt * 60);

  for (const p of outerPins) if (p.flash > 0) p.flash = Math.max(0, p.flash - dt * 5);
  for (const p of innerPins) if (p.flash > 0) p.flash = Math.max(0, p.flash - dt * 5);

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
  const substeps = 2;
  const sdt = dt / substeps;
  const rMax = (isOuter ? R_OUTER_WALL : R_INNER_WALL) - BALL_R;
  const rMin = (isOuter ? R_MID_WALL : R_HUB) + BALL_R;
  const rRing = isOuter ? R_OUTER_POCKET_RING : R_INNER_POCKET_RING;
  const pocketR = isOuter ? OUTER_POCKET_R : INNER_POCKET_R;
  const pins = isOuter ? outerPins : innerPins;
  const pocketCount = isOuter ? OUTER_POCKETS.length : INNER_POCKETS.length;
  const omega = isOuter ? OUTER_OMEGA : INNER_OMEGA;

  for (let s = 0; s < substeps; s++) {
    const dx = ball.x - CX;
    const dy = ball.y - CY;
    const dist = Math.hypot(dx, dy) || 0.001;
    const nx = dx / dist;
    const ny = dy / dist;

    const slope = (rRing - dist) * 0.0026;
    ball.vx += nx * slope;
    ball.vy += ny * slope;

    ball.vx *= 0.9965;
    ball.vy *= 0.9965;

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

    if (ball.age > 1.3 && nearestDist < pocketR * 1.3) {
      ball.vx += (nearestPos.x - ball.x) * 0.032;
      ball.vy += (nearestPos.y - ball.y) * 0.032;
    }
    if (ball.age > 3.6) {
      ball.vx += (nearestPos.x - ball.x) * 0.025;
      ball.vy += (nearestPos.y - ball.y) * 0.025;
    }

    ball.x += ball.vx * (sdt * 60);
    ball.y += ball.vy * (sdt * 60);

    const d2 = Math.hypot(ball.x - CX, ball.y - CY) || 0.001;
    const rx = (ball.x - CX) / d2;
    const ry = (ball.y - CY) / d2;
    if (d2 > rMax) {
      ball.x = CX + rx * rMax;
      ball.y = CY + ry * rMax;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn > 0) {
        ball.vx -= 1.75 * vn * rx;
        ball.vy -= 1.75 * vn * ry;
      }
    } else if (d2 < rMin) {
      ball.x = CX + rx * rMin;
      ball.y = CY + ry * rMin;
      const vn = ball.vx * rx + ball.vy * ry;
      if (vn < 0) {
        ball.vx -= 1.75 * vn * rx;
        ball.vy -= 1.75 * vn * ry;
      }
    }

    for (const pin of pins) {
      const px = ball.x - pin.x;
      const py = ball.y - pin.y;
      const pd = Math.hypot(px, py) || 0.001;
      const minD = BALL_R + pin.r;
      if (pd < minD) {
        const pnx = px / pd;
        const pny = py / pd;
        ball.x = pin.x + pnx * minD;
        ball.y = pin.y + pny * minD;
        const vn = ball.vx * pnx + ball.vy * pny;
        if (vn < 0) {
          ball.vx -= 1.85 * vn * pnx + (Math.random() - 0.5) * 0.25;
          ball.vy -= 1.85 * vn * pny + (Math.random() - 0.5) * 0.25;
          pin.flash = 1.0;
          const now = Date.now();
          if (now - ball.lastPinSound > 80) {
            sendSfx("pin");
            ball.lastPinSound = now;
          }
        }
      }
    }

    const pvx = -omega * (nearestPos.y - CY);
    const pvy =  omega * (nearestPos.x - CX);
    const relSpeed = Math.hypot(ball.vx - pvx, ball.vy - pvy);
    if (
      (ball.age > 1.3 && nearestDist < pocketR * 0.72 && relSpeed < 3.4) ||
      (ball.age > 4.6 && nearestDist < pocketR * 0.95) ||
      ball.age > 6.0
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
            });
          }
          scheduleSavePlayers();
          sendPlayerUpdate(ws, players.get(auth.id));
          ws.send(JSON.stringify(buildSnapshot()));
          return;
        }
      }

      const pid = String(msg.playerId || "").slice(0, 40) || `p_${Date.now()}_${Math.random()}`;
      ws.playerId = pid;
      if (!players.has(pid)) {
        const defaultName = `プレイヤー${guestCounter++}`;
        const cleanName = String(msg.name || "").trim().slice(0, 12) || defaultName;
        players.set(pid, { id: pid, name: cleanName, medals: INITIAL_MEDALS, isDiscord: false });
        scheduleSavePlayers();
      }
      sendPlayerUpdate(ws, players.get(pid));
      ws.send(JSON.stringify(buildSnapshot()));
      return;
    }

    const player = ws.playerId ? players.get(ws.playerId) : null;
    if (!player) return;

    if (msg.type === "setName") {
      if (player.isDiscord) return;
      const cleanName = String(msg.name || "").trim().slice(0, 12);
      if (cleanName) {
        player.name = cleanName;
        if (game.bets.has(player.id)) {
          game.bets.get(player.id).name = cleanName;
        }
        scheduleSavePlayers();
        sendPlayerUpdate(ws, player);
      }
      return;
    }

    if (msg.type === "refill") {
      player.medals += 1000;
      scheduleSavePlayers();
      sendPlayerUpdate(ws, player);
      return;
    }

    if (msg.type === "bet") {
      if (game.phase !== "WAITING_BET" && game.phase !== "BETTING") {
        ws.send(JSON.stringify({ type: "notice", text: "抽選中はベットできません。次の受付をお待ちください。" }));
        return;
      }
      const allowedSuits = ["sun", "drop", "leaf", "flower"];
      const suit = allowedSuits.includes(msg.suit) ? msg.suit : "sun";
      const amount = Math.floor(Number(msg.bet) || 0);
      if (amount < 10 || amount > 100000) return;

      const prev = game.bets.get(player.id);
      if (prev) player.medals += prev.bet;

      if (player.medals < amount) {
        if (prev) player.medals -= prev.bet;
        ws.send(JSON.stringify({ type: "notice", text: "メダルが足りません！「＋テスト補充」を押してください。" }));
        return;
      }

      player.medals -= amount;
      game.bets.set(player.id, { id: player.id, name: player.name, bet: amount, suit });

      if (game.phase === "WAITING_BET") {
        game.phase = "BETTING";
        game.countdown = BETTING_SEC;
        game.statusMessage = `ベット受付中！他の方も今のうちに参加できます`;
      }
      scheduleSavePlayers();
      sendPlayerUpdate(ws, player);
      broadcast(buildSnapshot());
    }
  });
});

const TICK_DT = 1 / 60;
let tickCount = 0;

setInterval(() => {
  if (
    game.phase === "BETTING" ||
    game.phase === "WAIT_OUTER" ||
    game.phase === "WAIT_INNER" ||
    game.phase === "RESULT"
  ) {
    game.countdown -= TICK_DT;
    if (game.countdown <= 0) {
      if (game.phase === "BETTING") {
        game.ballCount = 1;
        launchBall("outer");
      } else if (game.phase === "WAIT_OUTER") {
        game.ballCount += 1;
        launchBall("outer");
      } else if (game.phase === "WAIT_INNER") {
        game.ballCount += 1;
        launchBall("inner");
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
  await savePlayersNow();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function startServer() {
  await loadPlayers();
  server.listen(PORT, () => {
    console.log("========================================");
    console.log(`🌻 さんさんガーデン 親機サーバー起動完了！（保存先: ${useUpstash ? "Upstash Redis" : "ローカルファイル"}）`);
    console.log(`ポート番号: ${PORT}`);
    console.log("========================================");
  });
}

startServer();
