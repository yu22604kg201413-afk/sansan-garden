// liveops.js - 運営・ライブオプス統合モジュール
// お知らせ予約 / イベント予約＆検証 / アイテム作成＆使用可能タイトル / ミッション追加 / 期間ランキング / 問い合わせ＆受信箱送信

module.exports = function createLiveOps(deps) {
  const {
    path, fs, crypto, baseDir,
    useUpstash, upstashCommand,
    players, wss, broadcast, syncPlayerClients,
    scheduleSaveAll, ensurePlayerStats, getPublicPlayerId, getOnlinePlayerIdSet,
    findPlayerByUserId, addPlayerExp, addPlayerItem, addInboxReward,
    baseItemDefs, baseMissionDefs,
    getJstDateString, getJstMissionDayKey, getNextDailyMissionResetMs,
    getServerActualPo, TARGET_PO,
    inquiryWebhookUrl,
  } = deps;

  const LIVEOPS_DIR = baseDir;
  const FILES = {
    inquiries: path.join(LIVEOPS_DIR, "inquiries.json"),
    notices: path.join(LIVEOPS_DIR, "notices.json"),
    events: path.join(LIVEOPS_DIR, "events.json"),
    items: path.join(LIVEOPS_DIR, "custom_items.json"),
    missions: path.join(LIVEOPS_DIR, "custom_missions.json"),
    rankings: path.join(LIVEOPS_DIR, "period_rankings.json"),
    testers: path.join(LIVEOPS_DIR, "liveops_testers.json"),
  };

  const KEYS = {
    inquiries: "sansan_garden_inquiries_v1",
    notices: "sansan_garden_notices_v1",
    events: "sansan_garden_events_v1",
    items: "sansan_garden_custom_items_v1",
    missions: "sansan_garden_custom_missions_v1",
    rankings: "sansan_garden_period_rankings_v1",
    testers: "sansan_garden_liveops_testers_v1",
  };

  const GAME_TITLES = [
    { id: "all", name: "全タイトル共通" },
    { id: "wonderful_garden", name: "ワンダフルガーデン" },
  ];
  const GAME_TITLE_MAP = Object.fromEntries(GAME_TITLES.map((t) => [t.id, t.name]));

  const NOTICE_TAGS = new Set(["info", "update", "event", "important", "maintenance"]);
  const EVENT_THEMES = new Set(["gold", "purple", "emerald", "crimson", "ocean"]);
  const ITEM_CATEGORIES = new Set(["boost", "ticket", "other"]);
  const ITEM_EFFECT_TYPES = new Set(["medals", "ticketsFree", "ticketsPaid", "exp", "cloverBuff", "none"]);
  const MISSION_CATEGORIES = new Set(["daily", "main", "event"]);
  const MISSION_METRICS = new Set(["payout", "bet", "rounds", "login", "bingo_lines", "shatter_broken"]);
  const RANK_SORT_KEYS = new Set(["totalWin", "maxRoundWin", "roundsPlayed", "netProfit", "jpcTotalWin", "totalBet", "medals"]);

  const INQUIRY_CATEGORY_LABELS = {
    bug: "不具合・エラー報告",
    billing: "メダル・チケットについて",
    account: "アカウント・データ連携",
    feedback: "ご意見・ご要望",
    other: "その他",
  };

  const DEFAULT_NOTICES = [
    {
      id: "ntc_default_1",
      tag: "update",
      title: "レベル・ミッション・受信箱・アイテム・オートプレイ機能を解放しました",
      body: "ミッション達成でEXPやアイテムを獲得できるようになりました（デイリーは毎日朝5:00リセット）。メニューから受信箱（期限30日間）や所持アイテム、抽選機左側からオートプレイも利用できます。",
      publishAt: Date.parse("2026-12-31T00:00:00+09:00"),
      expireAt: 0,
      pinned: false,
      testOnly: false,
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      publishedBroadcasted: true,
    },
    {
      id: "ntc_default_2",
      tag: "info",
      title: "今後の追加予定機能",
      body: "アイテムショップ・ガチャ・アルバム・ミュージック・チーム機能は順次公開予定です。",
      publishAt: Date.parse("2026-12-31T00:00:00+09:00"),
      expireAt: 0,
      pinned: false,
      testOnly: false,
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      publishedBroadcasted: true,
    },
  ];

  // 既存固定アイテムへ「使用可能タイトル」を補完
  for (const [id, def] of Object.entries(baseItemDefs || {})) {
    if (!Array.isArray(def.usableTitles) || def.usableTitles.length === 0) {
      def.usableTitles = id === "happy_clover" ? ["wonderful_garden"] : ["all"];
    }
  }
  // 既存固定ミッションへ対象タイトルを補完
  for (const def of (baseMissionDefs || [])) {
    if (!Array.isArray(def.targetTitles) || def.targetTitles.length === 0) {
      def.targetTitles = def.metric === "login" ? ["all"] : ["wonderful_garden"];
    }
  }

  const state = {
    inquiries: [],
    notices: DEFAULT_NOTICES.map((n) => ({ ...n })),
    events: [],
    customItems: {},
    customMissions: [],
    rankings: {
      autoPeriods: {}, // key: "daily:YYYY-MM-DD" | "weekly:YYYY-MM-DD" | "monthly:YYYY-MM"
      custom: [],      // [{ id, name, startAt, endAt, archiveUntil, defaultSort, testOnly, eventId, scores }]
    },
    testUserIds: [],
  };

  const inquiryCooldowns = new Map();
  let lastBroadcastNoticeSig = "";
  let lastBroadcastEventSig = "";

  // ===== 共通ユーティリティ =====
  function normalizeTitles(raw, fallback = ["all"]) {
    const arr = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : []);
    const clean = [];
    for (const v of arr) {
      const k = String(v || "").trim();
      if (GAME_TITLE_MAP[k] && !clean.includes(k)) clean.push(k);
    }
    if (clean.length === 0) return fallback.slice();
    if (clean.includes("all")) return ["all"];
    return clean;
  }

  function formatUsableTitlesText(titles) {
    const norm = normalizeTitles(titles, ["all"]);
    if (norm.includes("all")) return "全タイトル共通";
    return norm.map((id) => GAME_TITLE_MAP[id] || id).join(" / ");
  }

  function parseTimestamp(val) {
    if (val === null || val === undefined || val === "" || val === 0 || val === "0") return 0;
    if (typeof val === "number") return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
    const s = String(val).trim();
    if (!s) return 0;
    if (/^\d+$/.test(s)) return Math.max(0, Math.floor(Number(s)));
    // datetime-local形式（YYYY-MM-DDTHH:mm）はJSTとして解釈
    const withTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s.length === 16 ? s + ":00" : s}+09:00`;
    const ms = Date.parse(withTz);
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  }

  function normalizeUserId(raw) {
    return String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  }

  function isTesterClient(ws, player) {
    if (ws && ws.devUnlocked) return true;
    const uid = normalizeUserId(player && player.userId);
    return Boolean(uid && state.testUserIds.includes(uid));
  }

  function isTesterPlayer(player) {
    const uid = normalizeUserId(player && player.userId);
    if (uid && state.testUserIds.includes(uid)) return true;
    if (player && player.id) {
      for (const c of wss.clients) {
        if (c.readyState === 1 && c.playerId === player.id && c.devUnlocked) return true;
      }
    }
    return false;
  }

  async function saveBucket(name) {
    const key = KEYS[name];
    const filePath = FILES[name];
    let dataObj;
    if (name === "inquiries") dataObj = state.inquiries.slice(0, 100);
    else if (name === "notices") dataObj = state.notices.slice(0, 50);
    else if (name === "events") dataObj = state.events.slice(0, 50);
    else if (name === "items") dataObj = state.customItems;
    else if (name === "missions") dataObj = state.customMissions.slice(0, 100);
    else if (name === "rankings") dataObj = state.rankings;
    else if (name === "testers") dataObj = state.testUserIds.slice(0, 100);
    else return;

    const payload = JSON.stringify(dataObj);
    if (useUpstash) {
      try {
        await upstashCommand(["SET", key, payload]);
      } catch (e) {
        console.error(`[LiveOps] Upstash保存エラー (${name}):`, e.message || e);
      }
    } else {
      try {
        const tmp = `${filePath}.tmp`;
        fs.writeFileSync(tmp, payload, "utf8");
        fs.renameSync(tmp, filePath);
      } catch (e) {
        console.error(`[LiveOps] ローカル保存エラー (${name}):`, e.message || e);
      }
    }
  }

  function restoreInquiries(raw) {
    if (!Array.isArray(raw)) return;
    const out = [];
    for (const it of raw) {
      if (!it || typeof it !== "object" || !it.id) continue;
      out.push({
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
    state.inquiries = out.slice(0, 100);
  }

  function restoreNotices(raw) {
    if (!Array.isArray(raw)) return;
    const out = [];
    for (const it of raw) {
      if (!it || typeof it !== "object" || !it.id) continue;
      const createdAt = String(it.createdAt || new Date().toISOString());
      const createdMs = Date.parse(createdAt) || Date.now();
      const publishAt = parseTimestamp(it.publishAt) || createdMs;
      out.push({
        id: String(it.id),
        tag: NOTICE_TAGS.has(it.tag) ? it.tag : "info",
        title: String(it.title || "お知らせ").slice(0, 60),
        body: String(it.body || "").slice(0, 1000),
        publishAt,
        expireAt: parseTimestamp(it.expireAt),
        pinned: Boolean(it.pinned),
        testOnly: Boolean(it.testOnly),
        createdAt,
        updatedAt: String(it.updatedAt || createdAt),
        publishedBroadcasted: Boolean(it.publishedBroadcasted ?? (publishAt <= Date.now())),
      });
    }
    state.notices = out.slice(0, 50);
  }

  function restoreEvents(raw) {
    if (!Array.isArray(raw)) return;
    const out = [];
    for (const it of raw) {
      if (!it || typeof it !== "object" || !it.id) continue;
      out.push({
        id: String(it.id),
        title: String(it.title || "イベント").slice(0, 50),
        desc: String(it.desc || "").slice(0, 600),
        theme: EVENT_THEMES.has(it.theme) ? it.theme : "purple",
        targetTitles: normalizeTitles(it.targetTitles, ["wonderful_garden"]),
        startAt: parseTimestamp(it.startAt) || Date.now(),
        endAt: parseTimestamp(it.endAt),
        payoutBonusPct: Math.max(0, Math.min(500, Math.floor(Number(it.payoutBonusPct) || 0))),
        jpStepBonusPct: Math.max(0, Math.min(500, Math.floor(Number(it.jpStepBonusPct) || 0))),
        testOnly: Boolean(it.testOnly),
        createdAt: String(it.createdAt || new Date().toISOString()),
        updatedAt: String(it.updatedAt || it.createdAt || new Date().toISOString()),
      });
    }
    state.events = out.slice(0, 50);
  }

  function buildItemEffectObject(effectType, effectValue, buffMult, bonusCap) {
    const val = Math.max(1, Math.min(10000000, Math.floor(Number(effectValue) || 1)));
    if (effectType === "medals") return { medals: val };
    if (effectType === "ticketsFree") return { ticketsFree: val };
    if (effectType === "ticketsPaid") return { ticketsPaid: val };
    if (effectType === "exp") return { exp: val };
    if (effectType === "cloverBuff") {
      const m = Math.max(1.1, Math.min(10, Number(buffMult) || 2.0));
      const cap = Math.max(10, Math.min(100000, Math.floor(Number(bonusCap) || 200)));
      return { cloverBuff: true, mult: Math.round(m * 10) / 10, bonusCap: cap };
    }
    return null;
  }

  function restoreCustomItems(raw) {
    if (!raw || typeof raw !== "object") return;
    const out = {};
    for (const [id, it] of Object.entries(raw)) {
      if (!it || typeof it !== "object" || !id || baseItemDefs[id]) continue;
      const effectType = ITEM_EFFECT_TYPES.has(it.effectType) ? it.effectType : "none";
      const effectValue = Math.max(0, Math.floor(Number(it.effectValue) || 0));
      const buffMult = Math.max(1.1, Math.min(10, Number(it.buffMult) || 2.0));
      const bonusCap = Math.max(0, Math.floor(Number(it.bonusCap) || 0));
      out[id] = {
        id,
        name: String(it.name || id).slice(0, 32),
        category: ITEM_CATEGORIES.has(it.category) ? it.category : "other",
        image: String(it.image || "").slice(0, 180),
        bgMode: ["none", "dark", "light"].includes(it.bgMode) ? it.bgMode : "none",
        desc: String(it.desc || "").slice(0, 240),
        effectUses: Math.max(0, Math.min(99, Math.floor(Number(it.effectUses) || (effectType === "none" ? 0 : 1)))),
        bonusCap,
        defaultExpireDays: Math.max(0, Math.min(3650, Math.floor(Number(it.defaultExpireDays) || 0))),
        usable: effectType !== "none",
        usableTitles: normalizeTitles(it.usableTitles, ["all"]),
        effectType,
        effectValue,
        buffMult,
        effect: buildItemEffectObject(effectType, effectValue, buffMult, bonusCap),
        isCustom: true,
        createdAt: String(it.createdAt || new Date().toISOString()),
      };
    }
    state.customItems = out;
  }

  function restoreCustomMissions(raw) {
    if (!Array.isArray(raw)) return;
    const out = [];
    for (const it of raw) {
      if (!it || typeof it !== "object" || !it.id) continue;
      const rewItems = Array.isArray(it.rewards && it.rewards.items)
        ? it.rewards.items
            .filter((x) => x && x.itemId && Number(x.amount) > 0)
            .map((x) => ({ itemId: String(x.itemId), amount: Math.max(1, Math.min(999, Math.floor(Number(x.amount) || 1))) }))
            .slice(0, 5)
        : [];
      out.push({
        id: String(it.id),
        category: MISSION_CATEGORIES.has(it.category) ? it.category : "event",
        title: String(it.title || "ミッション").slice(0, 80),
        metric: MISSION_METRICS.has(it.metric) ? it.metric : "payout",
        target: Math.max(1, Math.min(100000000, Math.floor(Number(it.target) || 1))),
        targetTitles: normalizeTitles(it.targetTitles, ["wonderful_garden"]),
        startAt: parseTimestamp(it.startAt),
        endAt: parseTimestamp(it.endAt),
        expiresAt: parseTimestamp(it.endAt),
        testOnly: Boolean(it.testOnly),
        eventId: String(it.eventId || "").slice(0, 40),
        rewards: {
          exp: Math.max(0, Math.min(100000, Math.floor(Number(it.rewards && it.rewards.exp) || 0))),
          items: rewItems,
        },
        isCustom: true,
        createdAt: String(it.createdAt || new Date().toISOString()),
      });
    }
    state.customMissions = out.slice(0, 100);
  }

  function normalizeScoreMap(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [pid, sc] of Object.entries(raw)) {
      if (!sc || typeof sc !== "object") continue;
      out[pid] = {
        totalBet: Math.max(0, Math.floor(Number(sc.totalBet) || 0)),
        totalWin: Math.max(0, Math.floor(Number(sc.totalWin) || 0)),
        maxRoundWin: Math.max(0, Math.floor(Number(sc.maxRoundWin) || 0)),
        roundsPlayed: Math.max(0, Math.floor(Number(sc.roundsPlayed) || 0)),
        jpcTotalWin: Math.max(0, Math.floor(Number(sc.jpcTotalWin) || 0)),
        sansanJpTotalWin: Math.max(0, Math.floor(Number(sc.sansanJpTotalWin) || 0)),
      };
    }
    return out;
  }

  function restoreRankings(raw) {
    if (!raw || typeof raw !== "object") return;
    const autoPeriods = {};
    if (raw.autoPeriods && typeof raw.autoPeriods === "object") {
      for (const [k, v] of Object.entries(raw.autoPeriods)) {
        if (v && typeof v === "object") {
          autoPeriods[k] = {
            key: k,
            updatedAt: Number(v.updatedAt) || Date.now(),
            scores: normalizeScoreMap(v.scores),
          };
        }
      }
    }
    const custom = [];
    if (Array.isArray(raw.custom)) {
      for (const it of raw.custom) {
        if (!it || typeof it !== "object" || !it.id) continue;
        custom.push({
          id: String(it.id),
          name: String(it.name || "期間限定ランキング").slice(0, 40),
          startAt: parseTimestamp(it.startAt) || Date.now(),
          endAt: parseTimestamp(it.endAt),
          archiveUntil: parseTimestamp(it.archiveUntil),
          defaultSort: RANK_SORT_KEYS.has(it.defaultSort) ? it.defaultSort : "totalWin",
          testOnly: Boolean(it.testOnly),
          eventId: String(it.eventId || "").slice(0, 40),
          scores: normalizeScoreMap(it.scores),
          createdAt: String(it.createdAt || new Date().toISOString()),
        });
      }
    }
    state.rankings = { autoPeriods, custom: custom.slice(0, 30) };
  }

  async function loadAll() {
    if (useUpstash) {
      try {
        const res = await upstashCommand([
          "MGET",
          KEYS.inquiries, KEYS.notices, KEYS.events, KEYS.items, KEYS.missions, KEYS.rankings, KEYS.testers,
        ]);
        const parse = (v) => (v ? (typeof v === "string" ? JSON.parse(v) : v) : null);
        if (res && Array.isArray(res)) {
          if (res[0]) restoreInquiries(parse(res[0]));
          if (res[1]) restoreNotices(parse(res[1]));
          if (res[2]) restoreEvents(parse(res[2]));
          if (res[3]) restoreCustomItems(parse(res[3]));
          if (res[4]) restoreCustomMissions(parse(res[4]));
          if (res[5]) restoreRankings(parse(res[5]));
          if (res[6]) {
            const arr = parse(res[6]);
            if (Array.isArray(arr)) state.testUserIds = arr.map(normalizeUserId).filter(Boolean).slice(0, 100);
          }
        }
      } catch (e) {
        console.error("[LiveOps] Upstash読込エラー:", e.message || e);
      }
    } else {
      const readLocal = (fp) => {
        if (!fs.existsSync(fp)) return null;
        try { return JSON.parse(fs.readFileSync(fp, "utf8")); } catch (e) { return null; }
      };
      const dInq = readLocal(FILES.inquiries); if (dInq) restoreInquiries(dInq);
      const dNtc = readLocal(FILES.notices); if (dNtc) restoreNotices(dNtc);
      const dEvt = readLocal(FILES.events); if (dEvt) restoreEvents(dEvt);
      const dItm = readLocal(FILES.items); if (dItm) restoreCustomItems(dItm);
      const dMis = readLocal(FILES.missions); if (dMis) restoreCustomMissions(dMis);
      const dRnk = readLocal(FILES.rankings); if (dRnk) restoreRankings(dRnk);
      const dTst = readLocal(FILES.testers); if (Array.isArray(dTst)) state.testUserIds = dTst.map(normalizeUserId).filter(Boolean).slice(0, 100);
    }
    console.log(`[LiveOps] 読込完了: お知らせ=${state.notices.length} / イベント=${state.events.length} / カスタムアイテム=${Object.keys(state.customItems).length} / カスタムミッション=${state.customMissions.length} / 期間ランキング=${state.rankings.custom.length} / 問い合わせ=${state.inquiries.length}`);
  }

  // ===== アイテム参照 =====
  function getAllItemDefs() {
    return { ...baseItemDefs, ...state.customItems };
  }

  function getItemDef(itemId) {
    if (!itemId) return null;
    return baseItemDefs[itemId] || state.customItems[itemId] || null;
  }

  function getItemCatalogList() {
    return Object.values(getAllItemDefs()).map((def) => ({
      id: def.id,
      name: def.name,
      category: def.category || "other",
      image: def.image || "",
      bgMode: def.bgMode || "none",
      desc: def.desc || "",
      effectUses: Number(def.effectUses) || 0,
      bonusCap: Number(def.bonusCap) || 0,
      defaultExpireDays: Number(def.defaultExpireDays) || 0,
      usable: Boolean(def.usable),
      usableTitles: normalizeTitles(def.usableTitles, ["all"]),
      usableTitlesText: formatUsableTitlesText(def.usableTitles),
      effectType: def.effectType || (def.effect && def.effect.cloverBuff ? "cloverBuff" : def.effect && def.effect.medals ? "medals" : def.effect && def.effect.ticketsFree ? "ticketsFree" : def.effect && def.effect.ticketsPaid ? "ticketsPaid" : def.effect && def.effect.exp ? "exp" : "none"),
      effectValue: Number(def.effectValue || (def.effect && (def.effect.medals || def.effect.ticketsFree || def.effect.ticketsPaid || def.effect.exp)) || 0),
      buffMult: Number(def.buffMult || (def.effect && def.effect.mult) || 2.0),
      isCustom: Boolean(def.isCustom),
    }));
  }

  // ===== お知らせ（予約送信・日時・ピン留め・限定テスト公開） =====
  function getNoticeStatus(n, nowMs = Date.now()) {
    if (n.publishAt > 0 && nowMs < n.publishAt) return "scheduled";
    if (n.expireAt > 0 && nowMs >= n.expireAt) return "expired";
    return "published";
  }

  function getVisibleNotices(nowMs = Date.now(), isTester = false) {
    return state.notices
      .filter((n) => {
        if (n.testOnly && !isTester) return false;
        return getNoticeStatus(n, nowMs) === "published";
      })
      .sort((a, b) => {
        if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
        const ta = a.publishAt || Date.parse(a.createdAt) || 0;
        const tb = b.publishAt || Date.parse(b.createdAt) || 0;
        return tb - ta;
      })
      .map((n) => ({
        id: n.id,
        tag: n.tag,
        title: n.title,
        body: n.body,
        publishAt: n.publishAt || Date.parse(n.createdAt) || 0,
        expireAt: n.expireAt || 0,
        pinned: Boolean(n.pinned),
        testOnly: Boolean(n.testOnly),
        createdAt: n.createdAt,
        updatedAt: n.updatedAt || n.createdAt,
      }));
  }

  function broadcastNoticesToAll(nowMs = Date.now()) {
    for (const c of wss.clients) {
      if (c.readyState !== 1) continue;
      const p = c.playerId ? players.get(c.playerId) : null;
      const tester = isTesterClient(c, p);
      c.send(JSON.stringify({ type: "noticesData", notices: getVisibleNotices(nowMs, tester) }));
    }
  }

  // ===== イベント（予約送信・自動切替・検証モード・期間ボーナス） =====
  function getEventStatus(ev, nowMs = Date.now()) {
    if (ev.startAt > 0 && nowMs < ev.startAt) return "scheduled";
    if (ev.endAt > 0 && nowMs >= ev.endAt) return "ended";
    return "active";
  }

  function getVisibleEvents(nowMs = Date.now(), isTester = false) {
    return state.events
      .filter((ev) => {
        if (ev.testOnly && !isTester) return false;
        const st = getEventStatus(ev, nowMs);
        // 開催中、または開始7日以内の予告イベントを表示
        if (st === "active") return true;
        if (st === "scheduled" && ev.startAt - nowMs <= 7 * 24 * 60 * 60 * 1000) return true;
        return false;
      })
      .sort((a, b) => {
        const sa = getEventStatus(a, nowMs) === "active" ? 0 : 1;
        const sb = getEventStatus(b, nowMs) === "active" ? 0 : 1;
        if (sa !== sb) return sa - sb;
        return (a.startAt || 0) - (b.startAt || 0);
      })
      .map((ev) => ({
        ...ev,
        status: getEventStatus(ev, nowMs),
        targetTitlesText: formatUsableTitlesText(ev.targetTitles),
      }));
  }

  function getActiveEventBonusForPlayer(player, titleId = "wonderful_garden", nowMs = Date.now()) {
    const tester = isTesterPlayer(player);
    let payoutBonusPct = 0;
    let jpStepBonusPct = 0;
    const activeNames = [];
    for (const ev of state.events) {
      if (ev.testOnly && !tester) continue;
      if (getEventStatus(ev, nowMs) !== "active") continue;
      const titles = normalizeTitles(ev.targetTitles, ["all"]);
      if (!titles.includes("all") && !titles.includes(titleId)) continue;
      if (ev.payoutBonusPct > 0) payoutBonusPct += ev.payoutBonusPct;
      if (ev.jpStepBonusPct > 0) jpStepBonusPct += ev.jpStepBonusPct;
      activeNames.push(ev.title);
    }
    return {
      payoutMult: 1 + payoutBonusPct / 100,
      payoutBonusPct,
      jpStepMult: 1 + jpStepBonusPct / 100,
      jpStepBonusPct,
      activeNames,
    };
  }

  function broadcastEventsToAll(nowMs = Date.now()) {
    for (const c of wss.clients) {
      if (c.readyState !== 1) continue;
      const p = c.playerId ? players.get(c.playerId) : null;
      const tester = isTesterClient(c, p);
      c.send(JSON.stringify({ type: "eventsData", events: getVisibleEvents(nowMs, tester) }));
    }
  }

  // ===== ミッション（固定＋動的・期間予約・限定テスト公開） =====
  function getAllMissionDefs() {
    return [...(baseMissionDefs || []), ...state.customMissions];
  }

  function isMissionActiveAt(def, nowMs = Date.now(), isTester = false) {
    if (!def) return false;
    if (def.testOnly && !isTester) return false;
    if (def.startAt > 0 && nowMs < def.startAt) return false;
    if (def.endAt > 0 && nowMs >= def.endAt) return false;
    return true;
  }

  function getActiveMissionDefsForPlayer(player, nowMs = Date.now()) {
    const tester = isTesterPlayer(player);
    return getAllMissionDefs().filter((def) => isMissionActiveAt(def, nowMs, tester));
  }

  // ===== ランキング期間管理（通算 / 日次 / 週次 / 月次 / カスタム期間） =====
  function getAutoPeriodInfo(periodType, nowMs = Date.now()) {
    const dayKey = getJstMissionDayKey(nowMs); // 朝5:00基準 YYYY-MM-DD
    const dayStartMs = Date.parse(`${dayKey}T05:00:00+09:00`);
    if (periodType === "daily") {
      return {
        id: "daily",
        storageKey: `daily:${dayKey}`,
        name: "デイリー",
        startAt: dayStartMs,
        endAt: dayStartMs + 24 * 60 * 60 * 1000,
        status: "active",
      };
    }
    if (periodType === "weekly") {
      const dt = new Date(dayStartMs + 9 * 60 * 60 * 1000);
      const dow = dt.getUTCDay(); // 0=Sun..6=Sat
      const diffToMon = (dow + 6) % 7;
      const monStartMs = dayStartMs - diffToMon * 24 * 60 * 60 * 1000;
      const monKey = getJstDateString(monStartMs);
      return {
        id: "weekly",
        storageKey: `weekly:${monKey}`,
        name: "ウィークリー",
        startAt: monStartMs,
        endAt: monStartMs + 7 * 24 * 60 * 60 * 1000,
        status: "active",
      };
    }
    if (periodType === "monthly") {
      const ym = dayKey.slice(0, 7);
      const [y, m] = ym.split("-").map(Number);
      const startMs = Date.parse(`${ym}-01T05:00:00+09:00`);
      const nextY = m === 12 ? y + 1 : y;
      const nextM = m === 12 ? 1 : m + 1;
      const nextYm = `${nextY}-${String(nextM).padStart(2, "0")}`;
      const endMs = Date.parse(`${nextYm}-01T05:00:00+09:00`);
      return {
        id: "monthly",
        storageKey: `monthly:${ym}`,
        name: "マンスリー",
        startAt: startMs,
        endAt: endMs,
        status: "active",
      };
    }
    return { id: "all", storageKey: "all", name: "通算", startAt: 0, endAt: 0, status: "active" };
  }

  function getCustomRankingStatus(rk, nowMs = Date.now()) {
    if (rk.startAt > 0 && nowMs < rk.startAt) return "scheduled";
    if (rk.endAt > 0 && nowMs >= rk.endAt) {
      if (rk.archiveUntil > 0 && nowMs < rk.archiveUntil) return "archive";
      if (!rk.archiveUntil && nowMs - rk.endAt <= 7 * 24 * 60 * 60 * 1000) return "archive";
      return "ended";
    }
    return "active";
  }

  function getAvailableRankingPeriods(nowMs = Date.now(), isTester = false) {
    const list = [
      { id: "all", name: "通算", startAt: 0, endAt: 0, status: "active", defaultSort: "medals", isCustom: false },
      { ...getAutoPeriodInfo("daily", nowMs), defaultSort: "totalWin", isCustom: false },
      { ...getAutoPeriodInfo("weekly", nowMs), defaultSort: "totalWin", isCustom: false },
      { ...getAutoPeriodInfo("monthly", nowMs), defaultSort: "totalWin", isCustom: false },
    ];
    for (const rk of state.rankings.custom) {
      if (rk.testOnly && !isTester) continue;
      const st = getCustomRankingStatus(rk, nowMs);
      if (st === "active" || st === "archive") {
        list.push({
          id: rk.id,
          name: rk.name,
          startAt: rk.startAt,
          endAt: rk.endAt,
          archiveUntil: rk.archiveUntil,
          status: st,
          defaultSort: rk.defaultSort || "totalWin",
          testOnly: Boolean(rk.testOnly),
          eventId: rk.eventId || "",
          isCustom: true,
        });
      }
    }
    return list;
  }

  function applyScoreDelta(scoresMap, pid, delta) {
    if (!scoresMap[pid]) {
      scoresMap[pid] = { totalBet: 0, totalWin: 0, maxRoundWin: 0, roundsPlayed: 0, jpcTotalWin: 0, sansanJpTotalWin: 0 };
    }
    const s = scoresMap[pid];
    if (delta.totalBet) s.totalBet += Math.max(0, Math.floor(delta.totalBet));
    if (delta.totalWin) s.totalWin += Math.max(0, Math.floor(delta.totalWin));
    if (delta.roundWin) s.maxRoundWin = Math.max(s.maxRoundWin, Math.max(0, Math.floor(delta.roundWin)));
    if (delta.roundsPlayed) s.roundsPlayed += Math.max(0, Math.floor(delta.roundsPlayed));
    if (delta.jpcTotalWin) s.jpcTotalWin += Math.max(0, Math.floor(delta.jpcTotalWin));
    if (delta.sansanJpTotalWin) s.sansanJpTotalWin += Math.max(0, Math.floor(delta.sansanJpTotalWin));
  }

  let rankingSaveTimer = null;
  function scheduleSaveRankings() {
    clearTimeout(rankingSaveTimer);
    rankingSaveTimer = setTimeout(() => saveBucket("rankings"), 800);
  }

  function pruneOldAutoPeriods() {
    const byType = { daily: [], weekly: [], monthly: [] };
    for (const [k, v] of Object.entries(state.rankings.autoPeriods)) {
      const prefix = k.split(":")[0];
      if (byType[prefix]) byType[prefix].push({ k, t: v.updatedAt || 0 });
    }
    for (const arr of Object.values(byType)) {
      arr.sort((a, b) => b.t - a.t);
      for (const old of arr.slice(3)) delete state.rankings.autoPeriods[old.k];
    }
  }

  function recordRankingProgress(player, delta, nowMs = Date.now()) {
    if (!player || !player.id || !delta) return;
    const pid = player.id;
    const tester = isTesterPlayer(player);
    for (const pType of ["daily", "weekly", "monthly"]) {
      const info = getAutoPeriodInfo(pType, nowMs);
      if (!state.rankings.autoPeriods[info.storageKey]) {
        state.rankings.autoPeriods[info.storageKey] = { key: info.storageKey, updatedAt: nowMs, scores: {} };
      }
      state.rankings.autoPeriods[info.storageKey].updatedAt = nowMs;
      applyScoreDelta(state.rankings.autoPeriods[info.storageKey].scores, pid, delta);
    }
    for (const rk of state.rankings.custom) {
      if (rk.testOnly && !tester) continue;
      if (getCustomRankingStatus(rk, nowMs) !== "active") continue;
      if (!rk.scores || typeof rk.scores !== "object") rk.scores = {};
      applyScoreDelta(rk.scores, pid, delta);
    }
    pruneOldAutoPeriods();
    scheduleSaveRankings();
  }

  function buildRankingResponse(player, reqPeriodId, reqSortBy, reqQuery, nowMs = Date.now(), isTester = false) {
    const periods = getAvailableRankingPeriods(nowMs, isTester);
    const periodId = String(reqPeriodId || "all");
    const periodMeta = periods.find((p) => p.id === periodId) || periods[0];
    const isAll = periodMeta.id === "all";
    const validSorts = isAll
      ? ["medals", "totalWin", "maxRoundWin", "roundsPlayed", "jpcTotalWin"]
      : ["totalWin", "maxRoundWin", "netProfit", "roundsPlayed", "jpcTotalWin", "totalBet"];
    const sortBy = validSorts.includes(reqSortBy) ? reqSortBy : (validSorts.includes(periodMeta.defaultSort) ? periodMeta.defaultSort : validSorts[0]);
    const q = String(reqQuery || "").trim().toLowerCase().slice(0, 20);
    const onlineIds = getOnlinePlayerIdSet();
    const myPub = getPublicPlayerId(player.id);

    let rowsSrc = [];
    if (isAll) {
      rowsSrc = Array.from(players.values()).map((p) => {
        const st = ensurePlayerStats(p);
        return {
          publicId: getPublicPlayerId(p.id),
          name: p.name,
          medals: p.medals,
          totalWin: st.totalWin,
          totalBet: st.totalBet,
          netProfit: st.totalWin - st.totalBet,
          maxRoundWin: st.maxRoundWin,
          roundsPlayed: st.roundsPlayed,
          jpcTotalWin: st.jpcTotalWin,
          sansanJpTotalWin: st.sansanJpTotalWin,
          isOnline: onlineIds.has(p.id),
          stationNo: onlineIds.has(p.id) ? (p.stationNo || null) : null,
          isMe: p.id === player.id,
        };
      });
    } else {
      let scoresMap = {};
      if (["daily", "weekly", "monthly"].includes(periodMeta.id)) {
        const bucket = state.rankings.autoPeriods[periodMeta.storageKey];
        scoresMap = (bucket && bucket.scores) || {};
      } else {
        const customObj = state.rankings.custom.find((c) => c.id === periodMeta.id);
        scoresMap = (customObj && customObj.scores) || {};
      }
      for (const [pid, sc] of Object.entries(scoresMap)) {
        const p = players.get(pid);
        if (!p) continue;
        rowsSrc.push({
          publicId: getPublicPlayerId(p.id),
          name: p.name,
          medals: p.medals,
          totalWin: sc.totalWin || 0,
          totalBet: sc.totalBet || 0,
          netProfit: (sc.totalWin || 0) - (sc.totalBet || 0),
          maxRoundWin: sc.maxRoundWin || 0,
          roundsPlayed: sc.roundsPlayed || 0,
          jpcTotalWin: sc.jpcTotalWin || 0,
          sansanJpTotalWin: sc.sansanJpTotalWin || 0,
          isOnline: onlineIds.has(p.id),
          stationNo: onlineIds.has(p.id) ? (p.stationNo || null) : null,
          isMe: p.id === player.id,
        });
      }
    }

    rowsSrc.sort((a, b) => (b[sortBy] - a[sortBy]) || (b.totalWin - a.totalWin) || String(a.name).localeCompare(String(b.name), "ja"));
    let myRank = null;
    rowsSrc.forEach((row, idx) => { row.rank = idx + 1; if (row.isMe) myRank = row.rank; });
    const filtered = q ? rowsSrc.filter((r) => String(r.name || "").toLowerCase().includes(q)) : rowsSrc;

    return {
      type: "rankingData",
      periodId: periodMeta.id,
      periodMeta,
      periods,
      sortBy,
      query: String(reqQuery || "").trim().slice(0, 20),
      totalCount: rowsSrc.length,
      matchCount: filtered.length,
      myRank,
      myPublicId: myPub,
      rows: filtered.slice(0, 100),
    };
  }

  // ===== お問い合わせ =====
  async function notifyInquiryWebhook(entry) {
    if (!inquiryWebhookUrl) return;
    try {
      await fetch(inquiryWebhookUrl, {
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

  function handleSubmitInquiry(ws, player, msg) {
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
    state.inquiries.unshift(entry);
    if (state.inquiries.length > 100) state.inquiries.pop();
    console.log("[INQUIRY]", JSON.stringify(entry));
    saveBucket("inquiries");
    notifyInquiryWebhook(entry);
    ws.send(JSON.stringify({ type: "inquiryResult", ok: true, inquiryId }));
  }

  // ===== 管理ダッシュボード用フルスナップショット =====
  function buildAdminBundle(nowMs = Date.now()) {
    return {
      type: "devLiveOpsBundle",
      serverNow: nowMs,
      serverPoPct: Math.round(getServerActualPo() * 1000) / 10,
      targetPoPct: Math.round(TARGET_PO * 1000) / 10,
      onlineCount: getOnlinePlayerIdSet().size,
      totalPlayers: players.size,
      gameTitles: GAME_TITLES,
      testUserIds: state.testUserIds,
      inquiries: state.inquiries,
      notices: state.notices.map((n) => ({ ...n, status: getNoticeStatus(n, nowMs) })),
      events: state.events.map((e) => ({ ...e, status: getEventStatus(e, nowMs), targetTitlesText: formatUsableTitlesText(e.targetTitles) })),
      items: getItemCatalogList(),
      missions: getAllMissionDefs().map((m) => ({
        ...m,
        targetTitles: normalizeTitles(m.targetTitles, ["all"]),
        targetTitlesText: formatUsableTitlesText(m.targetTitles),
        isActiveNow: isMissionActiveAt(m, nowMs, true),
      })),
      rankings: state.rankings.custom.map((r) => ({
        id: r.id,
        name: r.name,
        startAt: r.startAt,
        endAt: r.endAt,
        archiveUntil: r.archiveUntil,
        defaultSort: r.defaultSort,
        testOnly: Boolean(r.testOnly),
        eventId: r.eventId || "",
        status: getCustomRankingStatus(r, nowMs),
        participantCount: Object.keys(r.scores || {}).length,
      })),
    };
  }

  function sendInitialDataToClient(ws, player) {
    if (!ws || ws.readyState !== 1) return;
    const nowMs = Date.now();
    const tester = isTesterClient(ws, player);
    ws.send(JSON.stringify({ type: "noticesData", notices: getVisibleNotices(nowMs, tester) }));
    ws.send(JSON.stringify({ type: "eventsData", events: getVisibleEvents(nowMs, tester) }));
  }

  // ===== 毎秒の予約監視（お知らせ予約公開・イベント自動開始/終了） =====
  function tick(nowMs = Date.now()) {
    let noticeChanged = false;
    for (const n of state.notices) {
      if (!n.publishedBroadcasted && getNoticeStatus(n, nowMs) === "published") {
        n.publishedBroadcasted = true;
        noticeChanged = true;
      }
    }
    const nSig = state.notices.map((n) => `${n.id}:${getNoticeStatus(n, nowMs)}:${n.pinned}:${n.testOnly}`).join("|");
    if (noticeChanged || (lastBroadcastNoticeSig && nSig !== lastBroadcastNoticeSig)) {
      if (noticeChanged) saveBucket("notices");
      broadcastNoticesToAll(nowMs);
    }
    lastBroadcastNoticeSig = nSig;

    const eSig = state.events.map((e) => `${e.id}:${getEventStatus(e, nowMs)}:${e.testOnly}`).join("|");
    if (lastBroadcastEventSig && eSig !== lastBroadcastEventSig) {
      broadcastEventsToAll(nowMs);
    }
    lastBroadcastEventSig = eSig;
  }

  // ===== 裏設定メニュー（devAction）一括ハンドラ =====
  // 処理した場合は true、対象外アクションなら false を返す
  function handleDevAction(ws, player, msg, sendError) {
    const act = String(msg.action || "");
    const nowMs = Date.now();
    ws.devUnlocked = true;

    const sendBundle = () => {
      if (ws.readyState === 1) ws.send(JSON.stringify(buildAdminBundle(Date.now())));
    };
    const sendNoticeToast = (text) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "notice", text }));
    };

    if (act === "getLiveOpsBundle" || act === "getInquiries" || act === "getNotices") {
      sendBundle();
      sendInitialDataToClient(ws, player);
      return true;
    }

    // --- 仮想日時プレビュー ---
    if (act === "previewAtTime") {
      const targetMs = parseTimestamp(msg.previewAt) || nowMs;
      const includeTest = msg.includeTest !== false;
      ws.send(JSON.stringify({
        type: "devPreviewData",
        previewAt: targetMs,
        includeTest,
        notices: getVisibleNotices(targetMs, includeTest),
        events: getVisibleEvents(targetMs, includeTest),
        missions: getAllMissionDefs()
          .filter((m) => isMissionActiveAt(m, targetMs, includeTest))
          .map((m) => ({
            id: m.id, category: m.category, title: m.title, metric: m.metric, target: m.target,
            testOnly: Boolean(m.testOnly), targetTitlesText: formatUsableTitlesText(m.targetTitles),
          })),
        rankings: getAvailableRankingPeriods(targetMs, includeTest),
      }));
      return true;
    }

    // --- 検証用テスターID管理 ---
    if (act === "saveTestUserIds") {
      const raw = Array.isArray(msg.userIds) ? msg.userIds : String(msg.userIds || "").split(/[\s,、\n]+/);
      const clean = [];
      for (const s of raw) {
        const u = normalizeUserId(s);
        if (u && !clean.includes(u)) clean.push(u);
      }
      state.testUserIds = clean.slice(0, 100);
      saveBucket("testers");
      broadcastNoticesToAll();
      broadcastEventsToAll();
      sendBundle();
      sendNoticeToast(`【裏設定】検証用テスターIDを保存しました（${state.testUserIds.length}件）`);
      return true;
    }

    // --- お知らせ（予約送信・編集・ピン留め・削除） ---
    if (act === "saveNotice" || act === "addNotice") {
      const editId = String(msg.noticeId || "").trim();
      const tag = NOTICE_TAGS.has(msg.tag) ? msg.tag : "info";
      const title = String(msg.title || "").trim().slice(0, 60);
      const body = String(msg.body || "").trim().slice(0, 1000);
      if (!title) { sendError(ws, "E4098", "お知らせのタイトルを入力してください"); return true; }
      if (!body) { sendError(ws, "E4098", "お知らせの本文を入力してください"); return true; }

      const publishAt = parseTimestamp(msg.publishAt) || nowMs;
      const expireAt = parseTimestamp(msg.expireAt);
      if (expireAt > 0 && expireAt <= publishAt) {
        sendError(ws, "E4098", "公開終了日時は公開日時より後に設定してください");
        return true;
      }
      const pinned = Boolean(msg.pinned);
      const testOnly = Boolean(msg.testOnly);

      if (editId) {
        const target = state.notices.find((n) => n.id === editId);
        if (!target) { sendError(ws, "E4098", "編集対象のお知らせが見つかりません"); return true; }
        target.tag = tag;
        target.title = title;
        target.body = body;
        target.publishAt = publishAt;
        target.expireAt = expireAt;
        target.pinned = pinned;
        target.testOnly = testOnly;
        target.updatedAt = new Date(nowMs).toISOString();
        target.publishedBroadcasted = publishAt <= nowMs;
      } else {
        const entry = {
          id: `ntc_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
          tag, title, body, publishAt, expireAt, pinned, testOnly,
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
          publishedBroadcasted: publishAt <= nowMs,
        };
        state.notices.unshift(entry);
        if (state.notices.length > 50) state.notices.pop();
      }
      saveBucket("notices");
      broadcastNoticesToAll(nowMs);
      sendBundle();
      ws.send(JSON.stringify({ type: "devNoticeResult", ok: true, mode: editId ? "edit" : "add", title }));
      sendNoticeToast(`【裏設定】お知らせを${editId ? "更新" : (publishAt > nowMs ? "予約登録" : "公開")}しました：${title}`);
      return true;
    }

    if (act === "deleteNotice") {
      const targetId = String(msg.noticeId || "").trim();
      const idx = state.notices.findIndex((n) => n.id === targetId);
      if (idx < 0) { sendError(ws, "E4098", "削除対象のお知らせが見つかりません"); return true; }
      const [removed] = state.notices.splice(idx, 1);
      saveBucket("notices");
      broadcastNoticesToAll(nowMs);
      sendBundle();
      sendNoticeToast(`【裏設定】お知らせを削除しました：${removed.title}`);
      return true;
    }

    // --- イベント（予約作成・編集・削除） ---
    if (act === "saveEvent") {
      const editId = String(msg.eventId || "").trim();
      const title = String(msg.title || "").trim().slice(0, 50);
      const desc = String(msg.desc || "").trim().slice(0, 600);
      if (!title) { sendError(ws, "E4098", "イベント名を入力してください"); return true; }
      const theme = EVENT_THEMES.has(msg.theme) ? msg.theme : "purple";
      const targetTitles = normalizeTitles(msg.targetTitles, ["wonderful_garden"]);
      const startAt = parseTimestamp(msg.startAt) || nowMs;
      const endAt = parseTimestamp(msg.endAt);
      if (endAt > 0 && endAt <= startAt) {
        sendError(ws, "E4098", "終了日時は開始日時より後に設定してください");
        return true;
      }
      const payoutBonusPct = Math.max(0, Math.min(500, Math.floor(Number(msg.payoutBonusPct) || 0)));
      const jpStepBonusPct = Math.max(0, Math.min(500, Math.floor(Number(msg.jpStepBonusPct) || 0)));
      const testOnly = Boolean(msg.testOnly);

      if (editId) {
        const target = state.events.find((e) => e.id === editId);
        if (!target) { sendError(ws, "E4098", "編集対象のイベントが見つかりません"); return true; }
        Object.assign(target, {
          title, desc, theme, targetTitles, startAt, endAt,
          payoutBonusPct, jpStepBonusPct, testOnly,
          updatedAt: new Date(nowMs).toISOString(),
        });
      } else {
        state.events.unshift({
          id: `evt_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
          title, desc, theme, targetTitles, startAt, endAt,
          payoutBonusPct, jpStepBonusPct, testOnly,
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        });
        if (state.events.length > 50) state.events.pop();
      }
      saveBucket("events");
      broadcastEventsToAll(nowMs);
      sendBundle();
      sendNoticeToast(`【裏設定】イベントを${editId ? "更新" : "登録"}しました：${title}`);
      return true;
    }

    if (act === "deleteEvent") {
      const targetId = String(msg.eventId || "").trim();
      const idx = state.events.findIndex((e) => e.id === targetId);
      if (idx < 0) { sendError(ws, "E4098", "削除対象のイベントが見つかりません"); return true; }
      const [removed] = state.events.splice(idx, 1);
      saveBucket("events");
      broadcastEventsToAll(nowMs);
      sendBundle();
      sendNoticeToast(`【裏設定】イベントを削除しました：${removed.title}`);
      return true;
    }

    // --- アイテム作成・編集・削除 ---
    if (act === "saveCustomItem") {
      const rawId = String(msg.itemId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
      const id = rawId || `citem_${nowMs.toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
      if (baseItemDefs[id]) {
        sendError(ws, "E4098", "標準アイテムと同じIDは使用できません");
        return true;
      }
      const name = String(msg.name || "").trim().slice(0, 32);
      if (!name) { sendError(ws, "E4098", "アイテム名称を入力してください"); return true; }
      const category = ITEM_CATEGORIES.has(msg.category) ? msg.category : "other";
      const effectType = ITEM_EFFECT_TYPES.has(msg.effectType) ? msg.effectType : "none";
      const effectValue = Math.max(0, Math.min(10000000, Math.floor(Number(msg.effectValue) || 0)));
      const buffMult = Math.max(1.1, Math.min(10, Number(msg.buffMult) || 2.0));
      const bonusCap = effectType === "cloverBuff"
        ? Math.max(10, Math.min(100000, Math.floor(Number(msg.bonusCap) || 200)))
        : (effectType === "none" ? 0 : effectValue);
      const effectUses = effectType === "none" ? 0 : Math.max(1, Math.min(99, Math.floor(Number(msg.effectUses) || 1)));
      const defaultExpireDays = Math.max(0, Math.min(3650, Math.floor(Number(msg.defaultExpireDays) || 0)));
      const usableTitles = normalizeTitles(msg.usableTitles, ["all"]);
      const image = String(msg.image || "").trim().slice(0, 180);
      const bgMode = ["none", "dark", "light"].includes(msg.bgMode) ? msg.bgMode : "none";
      const desc = String(msg.desc || "").trim().slice(0, 240);

      const isEdit = Boolean(state.customItems[id]);
      state.customItems[id] = {
        id, name, category, image, bgMode, desc,
        effectUses, bonusCap, defaultExpireDays,
        usable: effectType !== "none",
        usableTitles,
        effectType, effectValue, buffMult,
        effect: buildItemEffectObject(effectType, effectValue, buffMult, bonusCap),
        isCustom: true,
        createdAt: (state.customItems[id] && state.customItems[id].createdAt) || new Date(nowMs).toISOString(),
      };
      saveBucket("items");
      sendBundle();
      for (const c of wss.clients) if (c.readyState === 1 && c.playerId) syncPlayerClients(c.playerId);
      sendNoticeToast(`【裏設定】アイテムを${isEdit ? "更新" : "作成"}しました：${name} (${id})`);
      return true;
    }

    if (act === "deleteCustomItem") {
      const id = String(msg.itemId || "").trim();
      if (!state.customItems[id]) { sendError(ws, "E4098", "削除対象のカスタムアイテムが見つかりません"); return true; }
      const name = state.customItems[id].name;
      delete state.customItems[id];
      saveBucket("items");
      sendBundle();
      sendNoticeToast(`【裏設定】カスタムアイテムを削除しました：${name}`);
      return true;
    }

    // --- ミッション追加・編集・削除 ---
    if (act === "saveCustomMission") {
      const editId = String(msg.missionId || "").trim();
      const category = MISSION_CATEGORIES.has(msg.category) ? msg.category : "event";
      const title = String(msg.title || "").trim().slice(0, 80);
      if (!title) { sendError(ws, "E4098", "ミッションタイトルを入力してください"); return true; }
      const metric = MISSION_METRICS.has(msg.metric) ? msg.metric : "payout";
      const target = Math.max(1, Math.min(100000000, Math.floor(Number(msg.target) || 1)));
      const targetTitles = normalizeTitles(msg.targetTitles, ["wonderful_garden"]);
      const startAt = parseTimestamp(msg.startAt);
      const endAt = parseTimestamp(msg.endAt);
      if (startAt > 0 && endAt > 0 && endAt <= startAt) {
        sendError(ws, "E4098", "終了日時は開始日時より後に設定してください");
        return true;
      }
      const rewardExp = Math.max(0, Math.min(100000, Math.floor(Number(msg.rewardExp) || 0)));
      const rewardItemId = String(msg.rewardItemId || "").trim();
      const rewardItemAmount = Math.max(1, Math.min(999, Math.floor(Number(msg.rewardItemAmount) || 1)));
      const itemsArr = [];
      if (rewardItemId) {
        if (!getItemDef(rewardItemId)) { sendError(ws, "E4098", "報酬アイテムが存在しません"); return true; }
        itemsArr.push({ itemId: rewardItemId, amount: rewardItemAmount });
      }
      if (rewardExp <= 0 && itemsArr.length === 0) {
        sendError(ws, "E4098", "報酬EXPまたは報酬アイテムを1つ以上設定してください");
        return true;
      }
      const testOnly = Boolean(msg.testOnly);
      const eventId = String(msg.eventId || "").trim().slice(0, 40);

      if (editId) {
        const idx = state.customMissions.findIndex((m) => m.id === editId);
        if (idx < 0) { sendError(ws, "E4098", "編集対象のカスタムミッションが見つかりません"); return true; }
        state.customMissions[idx] = {
          ...state.customMissions[idx],
          category, title, metric, target, targetTitles,
          startAt, endAt, expiresAt: endAt, testOnly, eventId,
          rewards: { exp: rewardExp, items: itemsArr },
        };
      } else {
        state.customMissions.unshift({
          id: `cmis_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
          category, title, metric, target, targetTitles,
          startAt, endAt, expiresAt: endAt, testOnly, eventId,
          rewards: { exp: rewardExp, items: itemsArr },
          isCustom: true,
          createdAt: new Date(nowMs).toISOString(),
        });
        if (state.customMissions.length > 100) state.customMissions.pop();
      }
      saveBucket("missions");
      sendBundle();
      for (const c of wss.clients) if (c.readyState === 1 && c.playerId) syncPlayerClients(c.playerId);
      sendNoticeToast(`【裏設定】ミッションを${editId ? "更新" : "追加"}しました：${title}`);
      return true;
    }

    if (act === "deleteCustomMission") {
      const targetId = String(msg.missionId || "").trim();
      const idx = state.customMissions.findIndex((m) => m.id === targetId);
      if (idx < 0) { sendError(ws, "E4098", "削除対象のカスタムミッションが見つかりません"); return true; }
      const [removed] = state.customMissions.splice(idx, 1);
      saveBucket("missions");
      sendBundle();
      for (const c of wss.clients) if (c.readyState === 1 && c.playerId) syncPlayerClients(c.playerId);
      sendNoticeToast(`【裏設定】カスタムミッションを削除しました：${removed.title}`);
      return true;
    }

    // --- 期間ランキング作成・編集・削除 ---
    if (act === "saveCustomRanking") {
      const editId = String(msg.rankingId || "").trim();
      const name = String(msg.name || "").trim().slice(0, 40);
      if (!name) { sendError(ws, "E4098", "ランキング名を入力してください"); return true; }
      const startAt = parseTimestamp(msg.startAt) || nowMs;
      const endAt = parseTimestamp(msg.endAt);
      if (!endAt || endAt <= startAt) {
        sendError(ws, "E4098", "終了日時は開始日時より後に設定してください");
        return true;
      }
      const archiveUntil = parseTimestamp(msg.archiveUntil) || (endAt + 7 * 24 * 60 * 60 * 1000);
      const defaultSort = RANK_SORT_KEYS.has(msg.defaultSort) ? msg.defaultSort : "totalWin";
      const testOnly = Boolean(msg.testOnly);
      const eventId = String(msg.eventId || "").trim().slice(0, 40);

      if (editId) {
        const target = state.rankings.custom.find((r) => r.id === editId);
        if (!target) { sendError(ws, "E4098", "編集対象の期間ランキングが見つかりません"); return true; }
        Object.assign(target, { name, startAt, endAt, archiveUntil, defaultSort, testOnly, eventId });
      } else {
        state.rankings.custom.unshift({
          id: `rnk_${nowMs}_${crypto.randomBytes(3).toString("hex")}`,
          name, startAt, endAt, archiveUntil, defaultSort, testOnly, eventId,
          scores: {},
          createdAt: new Date(nowMs).toISOString(),
        });
        if (state.rankings.custom.length > 30) state.rankings.custom.pop();
      }
      saveBucket("rankings");
      sendBundle();
      sendNoticeToast(`【裏設定】期間ランキングを${editId ? "更新" : "作成"}しました：${name}`);
      return true;
    }

    if (act === "deleteCustomRanking") {
      const targetId = String(msg.rankingId || "").trim();
      const idx = state.rankings.custom.findIndex((r) => r.id === targetId);
      if (idx < 0) { sendError(ws, "E4098", "削除対象の期間ランキングが見つかりません"); return true; }
      const [removed] = state.rankings.custom.splice(idx, 1);
      saveBucket("rankings");
      sendBundle();
      sendNoticeToast(`【裏設定】期間ランキングを削除しました：${removed.name}`);
      return true;
    }

    // --- お問い合わせ管理 ---
    if (act === "toggleInquiryResolved") {
      const targetId = String(msg.inquiryId || "").trim();
      const target = state.inquiries.find((it) => it.id === targetId);
      if (!target) { sendError(ws, "E4098", "対象のお問い合わせが見つかりません"); return true; }
      target.resolved = !target.resolved;
      saveBucket("inquiries");
      sendBundle();
      sendNoticeToast(`【裏設定】${target.id} を「${target.resolved ? "対応済" : "未対応"}」に変更しました`);
      return true;
    }

    if (act === "deleteInquiry") {
      const targetId = String(msg.inquiryId || "").trim();
      const idx = state.inquiries.findIndex((it) => it.id === targetId);
      if (idx < 0) { sendError(ws, "E4098", "削除対象のお問い合わせが見つかりません"); return true; }
      const [removed] = state.inquiries.splice(idx, 1);
      saveBucket("inquiries");
      sendBundle();
      sendNoticeToast(`【裏設定】お問い合わせ ${removed.id} を削除しました`);
      return true;
    }

    // --- 受信箱への直接送信（返信・プレゼント・ALL全員配布） ---
    if (act === "sendInbox") {
      const rawTarget = normalizeUserId(msg.targetUserId);
      if (!rawTarget) { sendError(ws, "E4098", "宛先ユーザーIDを入力してください（全員配布は ALL）"); return true; }
      const kind = ["message", "medals", "ticketsFree", "ticketsPaid", "exp", "item"].includes(msg.kind) ? msg.kind : "message";
      const title = String(msg.title || "").trim().slice(0, 40) || "運営からのお知らせ";
      const message = String(msg.message || "").trim().slice(0, 200);
      const itemId = kind === "item" ? String(msg.itemId || "").trim() : "";
      const amount = kind === "message" ? 1 : Math.max(1, Math.min(10000000, Math.floor(Number(msg.amount) || 1)));

      if (kind === "message" && !message) {
        sendError(ws, "E4098", "メッセージのみ送信する場合は本文を入力してください");
        return true;
      }
      if (kind === "item" && !getItemDef(itemId)) {
        sendError(ws, "E4098", "指定されたアイテムが存在しません");
        return true;
      }

      let targets = [];
      if (rawTarget === "ALL") {
        targets = Array.from(players.values());
      } else {
        const tp = findPlayerByUserId(rawTarget);
        if (!tp) { sendError(ws, "E4098", `ユーザーID「${rawTarget}」が見つかりません`); return true; }
        targets = [tp];
      }

      for (const tp of targets) {
        addInboxReward(tp, { title, message, kind, itemId, amount }, nowMs);
        syncPlayerClients(tp.id);
        for (const c of wss.clients) {
          if (c.readyState === 1 && c.playerId === tp.id) {
            c.send(JSON.stringify({ type: "notice", text: `📩 受信箱に届きました：${title}` }));
          }
        }
      }
      scheduleSaveAll();

      const linkedInqId = String(msg.inquiryId || "").trim();
      if (msg.markResolved && linkedInqId) {
        const inq = state.inquiries.find((it) => it.id === linkedInqId);
        if (inq && !inq.resolved) {
          inq.resolved = true;
          saveBucket("inquiries");
        }
      }
      const targetLabel = rawTarget === "ALL" ? `全プレイヤー（${targets.length}名）` : `${targets[0].name}（${targets[0].userId}）`;
      ws.send(JSON.stringify({ type: "devInboxSent", ok: true, targetLabel, count: targets.length }));
      sendBundle();
      sendNoticeToast(`【裏設定】${targetLabel} の受信箱へ送信しました`);
      return true;
    }

    return false;
  }

  return {
    GAME_TITLES,
    INQUIRY_CATEGORY_LABELS,
    loadAll,
    tick,
    getAllItemDefs,
    getItemDef,
    getItemCatalogList,
    formatUsableTitlesText,
    normalizeTitles,
    getAllMissionDefs,
    getActiveMissionDefsForPlayer,
    isMissionActiveAt,
    getVisibleNotices,
    getVisibleEvents,
    getActiveEventBonusForPlayer,
    getAvailableRankingPeriods,
    recordRankingProgress,
    buildRankingResponse,
    handleSubmitInquiry,
    handleDevAction,
    sendInitialDataToClient,
    isTesterClient,
    isTesterPlayer,
    state,
  };
};
