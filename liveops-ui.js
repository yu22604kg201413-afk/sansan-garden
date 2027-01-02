// liveops-ui.js - 運営・ライブオプス画面（お知らせ / イベント / 検証＆企画シミュレーター / アイテム / ミッション / 期間ランキング / 問い合わせ＆受信箱）
(function () {
  "use strict";

  const READ_NOTICES_KEY = "sansan_read_notice_ids_v1";
  const NOTICE_TAG_LABELS = {
    info: "お知らせ",
    update: "アップデート",
    event: "イベント",
    important: "重要",
    maintenance: "メンテナンス",
  };
  const EVENT_THEME_LABELS = {
    purple: "パープル",
    gold: "ゴールド",
    emerald: "エメラルド",
    crimson: "クリムゾン",
    ocean: "オーシャン",
  };
  const INQ_CAT_LABELS = {
    bug: "不具合・エラー報告",
    billing: "メダル・チケットについて",
    account: "アカウント・データ連携",
    feedback: "ご意見・ご要望",
    other: "その他",
  };
  const METRIC_LABELS = {
    payout: "累計配当（枚）",
    bet: "累計ベット（枚）",
    rounds: "参加ラウンド数（R）",
    login: "ログイン回数",
    bingo_lines: "ビンゴ成立ライン数",
    shatter_broken: "シャッター粉砕数",
  };
  const RANK_SORT_LABELS = {
    medals: "メダル",
    totalWin: "総獲得",
    maxRoundWin: "最高獲得",
    netProfit: "純収支",
    roundsPlayed: "参加数",
    jpcTotalWin: "JP獲得",
    totalBet: "総ベット",
  };

  let cfg = null;
  let activeAdminTab = "notices";
  let serverNotices = [];
  let serverEvents = [];
  let adminBundle = null;
  let lastPreviewData = null;
  let readNoticeIds = new Set();
  let sessionNewNoticeIds = new Set();

  try {
    const saved = JSON.parse(localStorage.getItem(READ_NOTICES_KEY) || "[]");
    if (Array.isArray(saved)) saved.forEach((id) => { if (typeof id === "string" && id) readNoticeIds.add(id); });
  } catch (e) {}

  function esc(s) {
    if (cfg && typeof cfg.escapeHtml === "function") return cfg.escapeHtml(s);
    return String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  function formatJst(val, withTime = true) {
    if (!val) return "—";
    const d = typeof val === "number" ? new Date(val) : new Date(String(val));
    if (Number.isNaN(d.getTime())) return String(val);
    try {
      return d.toLocaleString("ja-JP", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
      });
    } catch (e) {
      return d.toISOString().slice(0, withTime ? 16 : 10).replace("T", " ");
    }
  }

  function msToJstInput(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    const jst = new Date(n + 9 * 60 * 60 * 1000);
    const pad = (x) => String(x).padStart(2, "0");
    return `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}T${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}`;
  }

  function saveReadNoticeIds() {
    try {
      localStorage.setItem(READ_NOTICES_KEY, JSON.stringify(Array.from(readNoticeIds).slice(-150)));
    } catch (e) {}
  }

  function getUnreadNoticeCount() {
    let cnt = 0;
    for (const n of serverNotices) {
      if (n && n.id && !readNoticeIds.has(String(n.id))) cnt += 1;
    }
    return cnt;
  }

  function updateNoticeUnreadBadges() {
    const cnt = getUnreadNoticeCount();
    const label = cnt > 99 ? "99+" : String(cnt);
    ["titleSupportNoticeDot", "supportNoticeDot", "menuNoticeUnreadBadge"].forEach((id) => {
      const dot = document.getElementById(id);
      if (!dot) return;
      if (cnt > 0) {
        dot.textContent = label;
        dot.classList.add("show");
      } else {
        dot.classList.remove("show");
      }
    });
    if (cfg && typeof cfg.onNoticeBadgeChange === "function") cfg.onNoticeBadgeChange(cnt);
  }

  function markAllNoticesRead() {
    sessionNewNoticeIds = new Set();
    let changed = false;
    for (const n of serverNotices) {
      if (n && n.id && !readNoticeIds.has(String(n.id))) {
        sessionNewNoticeIds.add(String(n.id));
        readNoticeIds.add(String(n.id));
        changed = true;
      }
    }
    if (changed) saveReadNoticeIds();
    updateNoticeUnreadBadges();
  }

  // ===== プレイヤー側：お知らせ一覧描画 =====
  function renderNotices() {
    const container = document.getElementById("noticeListContainer");
    if (!container) return;
    if (!serverNotices.length) {
      container.innerHTML = `<div class="bag-empty">現在お知らせはありません。</div>`;
      return;
    }
    container.innerHTML = serverNotices.map((n) => {
      const tag = NOTICE_TAG_LABELS[n.tag] ? n.tag : "info";
      const isNew = Boolean(n.id && (sessionNewNoticeIds.has(String(n.id)) || !readNoticeIds.has(String(n.id))));
      const sendAt = n.publishAt || n.createdAt;
      return `
        <div class="notice-list-item ${n.pinned ? "is-pinned" : ""}">
          <div class="notice-list-head">
            <div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;">
              ${n.pinned ? `<span class="notice-pin-pill">📌 固定</span>` : ""}
              <span class="notice-tag-pill tag-${esc(tag)}">${esc(NOTICE_TAG_LABELS[tag])}</span>
              ${n.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
              ${isNew ? `<span class="notice-new-pill font-casino">NEW</span>` : ""}
            </div>
            <span class="notice-date-txt num-3d">送信日時：${esc(formatJst(sendAt))}</span>
          </div>
          <div class="notice-list-title">${esc(n.title || "お知らせ")}</div>
          <div class="notice-list-body">${esc(n.body || "")}</div>
        </div>
      `;
    }).join("");
  }

  // ===== プレイヤー側：イベント画面＆ロビーバナー描画 =====
  function renderEvents() {
    const list = Array.isArray(serverEvents) ? serverEvents : [];
    const dynWrap = document.getElementById("eventDynamicCards");
    if (dynWrap) {
      if (!list.length) {
        dynWrap.innerHTML = `
          <div class="event-sub-card dim">
            <div>
              <div class="menu-info-lbl">COMING SOON</div>
              <div style="font-size:0.96rem;font-weight:900;color:var(--muted);margin-top:4px;">期間限定イベント準備中</div>
            </div>
            <div class="notice-list-body">新しいランキングイベントやボーナスイベントが予約されると、こちらに自動で表示されます。</div>
          </div>
        `;
      } else {
        dynWrap.innerHTML = list.map((ev) => {
          const isActive = ev.status === "active";
          const bonuses = [];
          if (ev.payoutBonusPct > 0) bonuses.push(`配当 +${ev.payoutBonusPct}%`);
          if (ev.jpStepBonusPct > 0) bonuses.push(`JP STEP +${ev.jpStepBonusPct}%`);
          const periodTxt = ev.endAt > 0
            ? `${formatJst(ev.startAt)} 〜 ${formatJst(ev.endAt)}`
            : `${formatJst(ev.startAt)} 〜 無期限`;
          return `
            <div class="event-sub-card lo-evt-theme-${esc(ev.theme || "purple")}">
              <div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                  <span class="event-status-pill ${isActive ? "" : "is-sched"}">${isActive ? "開催中" : "開催予定"}</span>
                  <div style="display:flex;gap:4px;align-items:center;">
                    ${ev.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
                    <span class="num-3d" style="font-size:0.68rem;color:#cde6de;font-weight:800;">${esc(ev.targetTitlesText || "全タイトル共通")}</span>
                  </div>
                </div>
                <div style="font-size:1.05rem;font-weight:900;color:#fff6cc;">${esc(ev.title)}</div>
                <div style="font-size:0.7rem;color:#ffe8a3;font-weight:800;margin-top:2px;" class="num-3d">期間：${esc(periodTxt)}</div>
                ${bonuses.length ? `<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;">${bonuses.map((b) => `<span class="lo-bonus-chip">${esc(b)}</span>`).join("")}</div>` : ""}
              </div>
              <div class="notice-list-body" style="margin-top:6px;">${esc(ev.desc || "")}</div>
            </div>
          `;
        }).join("");
      }
    }

    // ロビー画面の開催中イベントミニバナー
    const lobbySlot = document.getElementById("lobbyEventBannerSlot");
    if (lobbySlot) {
      const activeList = list.filter((ev) => ev.status === "active");
      if (!activeList.length) {
        lobbySlot.innerHTML = "";
        lobbySlot.style.display = "none";
      } else {
        lobbySlot.style.display = "flex";
        lobbySlot.innerHTML = activeList.map((ev) => {
          const bonuses = [];
          if (ev.payoutBonusPct > 0) bonuses.push(`配当+${ev.payoutBonusPct}%`);
          if (ev.jpStepBonusPct > 0) bonuses.push(`JP+${ev.jpStepBonusPct}%`);
          return `
            <button type="button" class="lobby-evt-chip lo-evt-theme-${esc(ev.theme || "purple")}" data-open-event-modal="1">
              <span class="event-status-pill" style="font-size:0.6rem;padding:1px 7px;">EVENT</span>
              ${ev.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
              <strong style="color:#fff6cc;">${esc(ev.title)}</strong>
              ${bonuses.length ? `<span class="lo-bonus-chip">${esc(bonuses.join(" / "))}</span>` : ""}
              <span class="num-3d" style="font-size:0.68rem;color:#cfe6e0;margin-left:auto;">${ev.endAt > 0 ? `〜${esc(formatJst(ev.endAt))}` : "開催中"}</span>
            </button>
          `;
        }).join("");
      }
    }
  }

  // ===== プレイヤー側：期間ランキングバー描画 =====
  function renderRankingPeriods(data) {
    const bar = document.getElementById("rankingPeriodBar");
    const infoEl = document.getElementById("rankingPeriodInfo");
    const sortBar = document.getElementById("rankingSortBar");
    if (!bar || !data) return;
    const periods = Array.isArray(data.periods) ? data.periods : [];
    const curId = data.periodId || "all";
    bar.innerHTML = periods.map((p) => {
      const badge = p.status === "archive" ? " (終了)" : (p.testOnly ? " [TEST]" : "");
      return `<button type="button" class="rank-period-btn ${p.id === curId ? "active" : ""}" data-rank-period="${esc(p.id)}" data-rank-default-sort="${esc(p.defaultSort || "totalWin")}">${esc(p.name)}${badge}</button>`;
    }).join("");

    if (infoEl) {
      const meta = data.periodMeta || periods.find((p) => p.id === curId);
      if (meta && meta.startAt > 0) {
        const endStr = meta.endAt > 0 ? formatJst(meta.endAt) : "無期限";
        const stTxt = meta.status === "archive" ? "【結果閲覧期間】" : "【集計中】";
        infoEl.textContent = `${stTxt} ${formatJst(meta.startAt)} 〜 ${endStr}`;
        infoEl.style.display = "block";
      } else {
        infoEl.textContent = "全期間の累計ランキング";
        infoEl.style.display = "block";
      }
    }

    if (sortBar) {
      const isAll = curId === "all";
      const sorts = isAll
        ? ["medals", "totalWin", "maxRoundWin", "roundsPlayed", "jpcTotalWin"]
        : ["totalWin", "maxRoundWin", "netProfit", "roundsPlayed", "jpcTotalWin", "totalBet"];
      const activeSort = data.sortBy || sorts[0];
      sortBar.innerHTML = sorts.map((k) => `<button type="button" class="rank-sort-btn ${k === activeSort ? "active" : ""}" data-sort="${k}">${RANK_SORT_LABELS[k] || k}</button>`).join("");
    }
  }

  // ===== 裏設定管理ダッシュボード =====
  function getItemOptionsHtml(includeEmpty = false) {
    const items = (adminBundle && Array.isArray(adminBundle.items)) ? adminBundle.items : [];
    const emptyOpt = includeEmpty ? `<option value="">なし（アイテム報酬なし）</option>` : "";
    return emptyOpt + items.map((it) => `<option value="${esc(it.id)}">${esc(it.name)}（${esc(it.usableTitlesText || "全タイトル共通")}）</option>`).join("");
  }

  function getEventOptionsHtml() {
    const evs = (adminBundle && Array.isArray(adminBundle.events)) ? adminBundle.events : [];
    return `<option value="">連動なし</option>` + evs.map((e) => `<option value="${esc(e.id)}">${esc(e.title)}</option>`).join("");
  }

  function buildTitlesCheckboxesHtml(prefix, selected = ["wonderful_garden"]) {
    const titles = (adminBundle && Array.isArray(adminBundle.gameTitles)) ? adminBundle.gameTitles : [
      { id: "all", name: "全タイトル共通" },
      { id: "wonderful_garden", name: "ワンダフルガーデン" },
    ];
    const selSet = new Set(Array.isArray(selected) ? selected : ["all"]);
    return `<div class="lo-check-row">${titles.map((t) => `
      <label class="lo-check-pill">
        <input type="checkbox" name="${esc(prefix)}" value="${esc(t.id)}" ${selSet.has(t.id) ? "checked" : ""} />
        <span>${esc(t.name)}</span>
      </label>
    `).join("")}</div>`;
  }

  function readCheckedTitles(formEl, name) {
    const vals = Array.from(formEl.querySelectorAll(`input[name="${name}"]:checked`)).map((i) => i.value);
    return vals.length ? vals : ["all"];
  }

  function renderAdminDashboard() {
    const root = document.getElementById("devLiveOpsRoot");
    if (!root) return;
    const b = adminBundle;
    if (!b) {
      root.innerHTML = `<div class="bag-empty" style="padding:16px;">管理データを読み込み中…</div>`;
      return;
    }

    const unresolvedInq = (b.inquiries || []).filter((x) => !x.resolved).length;
    const tabs = [
      { id: "notices", label: `📢 お知らせ(${b.notices.length})` },
      { id: "events", label: `🎉 イベント(${b.events.length})` },
      { id: "verify", label: "🧪 検証・企画" },
      { id: "items", label: `🎁 アイテム(${b.items.length})` },
      { id: "missions", label: `📋 ミッション(${b.missions.length})` },
      { id: "rankings", label: `🏆 期間ランク(${b.rankings.length})` },
      { id: "inquiries", label: `📩 問合/受信箱(${unresolvedInq})` },
    ];

    let bodyHtml = "";

    // --- 1. お知らせ管理（予約・終了・ピン・編集・テスト限定） ---
    if (activeAdminTab === "notices") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loNoticeForm" autocomplete="off">
          <input type="hidden" id="loNoticeEditId" value="" />
          <div class="lo-form-head">
            <strong id="loNoticeFormTitle">新規お知らせ追加 / 予約送信</strong>
            <button type="button" class="btn-small" id="loNoticeResetBtn" style="display:none;">編集キャンセル</button>
          </div>
          <div class="auto-fields">
            <label class="auto-field">種別バッジ
              <select class="auto-select" id="loNoticeTag">
                <option value="update">アップデート</option>
                <option value="info">お知らせ</option>
                <option value="event">イベント</option>
                <option value="important">重要</option>
                <option value="maintenance">メンテナンス</option>
              </select>
            </label>
            <label class="auto-field">タイトル（60文字以内）
              <input class="auto-input" id="loNoticeTitle" type="text" maxlength="60" placeholder="お知らせタイトル" />
            </label>
          </div>
          <div class="auto-fields">
            <label class="auto-field">公開日時（空欄で即時公開 / JST）
              <input class="auto-input" id="loNoticePublishAt" type="datetime-local" />
            </label>
            <label class="auto-field">公開終了日時（任意・自動非表示 / JST）
              <input class="auto-input" id="loNoticeExpireAt" type="datetime-local" />
            </label>
          </div>
          <label class="auto-field">本文（1,000文字以内）
            <textarea class="inquiry-textarea" id="loNoticeBody" maxlength="1000" style="min-height:84px;" placeholder="お知らせ本文を入力"></textarea>
          </label>
          <div class="lo-check-row">
            <label class="lo-check-pill"><input type="checkbox" id="loNoticePinned" /><span>📌 上部にピン留め</span></label>
            <label class="lo-check-pill"><input type="checkbox" id="loNoticeTestOnly" /><span>🧪 検証モード限定公開</span></label>
          </div>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※予約時刻になると自動公開＆未読バッジ点灯</span>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;">保存 / 予約する</button>
          </div>
        </form>
        <div class="dev-inq-list" style="margin-top:8px;">
          ${b.notices.length === 0 ? `<div class="bag-empty" style="padding:12px;">お知らせはありません。</div>` : b.notices.map((n) => {
            const stLabel = n.status === "scheduled" ? "予約中" : n.status === "expired" ? "終了" : "公開中";
            const stCls = n.status === "published" ? "is-ok" : n.status === "scheduled" ? "is-warn" : "is-dim";
            return `
              <div class="dev-inq-card ${n.status === "expired" ? "is-done" : ""}">
                <div class="dev-inq-top">
                  <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                    <span class="lo-status-pill ${stCls}">${stLabel}</span>
                    ${n.pinned ? `<span class="notice-pin-pill">📌</span>` : ""}
                    ${n.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
                    <span class="notice-tag-pill tag-${esc(n.tag)}">${esc(NOTICE_TAG_LABELS[n.tag] || n.tag)}</span>
                  </div>
                  <span class="notice-date-txt num-3d">公開: ${esc(formatJst(n.publishAt))}${n.expireAt ? ` 〜 ${esc(formatJst(n.expireAt))}` : ""}</span>
                </div>
                <div class="notice-list-title" style="margin:2px 0 0;">${esc(n.title)}</div>
                <div class="dev-inq-body">${esc(n.body)}</div>
                <div class="dev-inq-actions">
                  <button type="button" class="btn-small" data-lo-edit-notice="${esc(n.id)}">✏️ 編集</button>
                  <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-notice="${esc(n.id)}" data-lo-label="${esc(n.title)}">削除</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    }

    // --- 2. イベント予約管理 ---
    else if (activeAdminTab === "events") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loEventForm" autocomplete="off">
          <input type="hidden" id="loEventEditId" value="" />
          <div class="lo-form-head">
            <strong id="loEventFormTitle">新規イベント予約作成</strong>
            <button type="button" class="btn-small" id="loEventResetBtn" style="display:none;">編集キャンセル</button>
          </div>
          <div class="auto-fields">
            <label class="auto-field">イベント名（50文字以内）
              <input class="auto-input" id="loEventTitle" type="text" maxlength="50" placeholder="例: 新春サンサンフェスティバル" />
            </label>
            <label class="auto-field">バナーテーマ色
              <select class="auto-select" id="loEventTheme">
                ${Object.entries(EVENT_THEME_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}
              </select>
            </label>
          </div>
          <div class="auto-fields">
            <label class="auto-field">開始日時（空欄で即時開始 / JST）
              <input class="auto-input" id="loEventStartAt" type="datetime-local" />
            </label>
            <label class="auto-field">終了日時（空欄で無期限 / JST）
              <input class="auto-input" id="loEventEndAt" type="datetime-local" />
            </label>
          </div>
          <div class="auto-fields">
            <label class="auto-field">期間ボーナス：通常配当 +（%）
              <input class="auto-input num-3d" id="loEventPayoutBonus" type="number" min="0" max="500" step="1" value="0" />
            </label>
            <label class="auto-field">期間ボーナス：JP STEP加算量 +（%）
              <input class="auto-input num-3d" id="loEventJpBonus" type="number" min="0" max="500" step="1" value="0" />
            </label>
          </div>
          <div class="auto-field">対象タイトル${buildTitlesCheckboxesHtml("loEventTitles", ["wonderful_garden"])}</div>
          <label class="auto-field">イベント説明文（600文字以内）
            <textarea class="inquiry-textarea" id="loEventDesc" maxlength="600" style="min-height:76px;" placeholder="イベント内容や特典を記入"></textarea>
          </label>
          <div class="lo-check-row">
            <label class="lo-check-pill"><input type="checkbox" id="loEventTestOnly" /><span>🧪 検証モード限定（テスター＆管理者のみ表示・適用）</span></label>
          </div>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※開催時刻になると自動でロビー＆イベント画面に表示</span>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;">イベントを保存</button>
          </div>
        </form>
        <div class="dev-inq-list" style="margin-top:8px;">
          ${b.events.length === 0 ? `<div class="bag-empty" style="padding:12px;">登録されている予約イベントはありません。</div>` : b.events.map((ev) => {
            const stLabel = ev.status === "scheduled" ? "予約中" : ev.status === "ended" ? "終了" : "開催中";
            const stCls = ev.status === "active" ? "is-ok" : ev.status === "scheduled" ? "is-warn" : "is-dim";
            return `
              <div class="dev-inq-card ${ev.status === "ended" ? "is-done" : ""}">
                <div class="dev-inq-top">
                  <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                    <span class="lo-status-pill ${stCls}">${stLabel}</span>
                    ${ev.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
                    <span class="num-3d" style="color:#ffe07d;">${esc(ev.title)}</span>
                  </div>
                  <span class="notice-date-txt num-3d">${esc(ev.targetTitlesText)}</span>
                </div>
                <div class="dev-inq-meta">
                  期間：${esc(formatJst(ev.startAt))} 〜 ${ev.endAt ? esc(formatJst(ev.endAt)) : "無期限"}<br>
                  ボーナス：配当 +${ev.payoutBonusPct}% ／ JP STEP +${ev.jpStepBonusPct}% ／ ID: ${esc(ev.id)}
                </div>
                ${ev.desc ? `<div class="dev-inq-body">${esc(ev.desc)}</div>` : ""}
                <div class="dev-inq-actions">
                  <button type="button" class="btn-small" data-lo-edit-event="${esc(ev.id)}">✏️ 編集</button>
                  <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-event="${esc(ev.id)}" data-lo-label="${esc(ev.title)}">削除</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    }

    // --- 3. イベント検証＆企画シミュレーター ---
    else if (activeAdminTab === "verify") {
      const pv = lastPreviewData;
      bodyHtml = `
        <div class="lo-form-card" style="margin-bottom:8px;">
          <div class="lo-form-head"><strong>📊 サーバー稼働＆バランス現状</strong></div>
          <div class="lo-kpi-row">
            <div class="lo-kpi"><span>実測PO / 目標PO</span><strong class="num-3d">${b.serverPoPct}% / ${b.targetPoPct}%</strong></div>
            <div class="lo-kpi"><span>オンライン / 総登録</span><strong class="num-3d">${b.onlineCount}人 / ${b.totalPlayers}人</strong></div>
          </div>
        </div>

        <form class="inquiry-form lo-form-card" id="loTesterForm" style="margin-bottom:8px;">
          <div class="lo-form-head"><strong>🧪 ① 限定テスト公開（検証用テスターID）</strong></div>
          <label class="auto-field">「検証モード限定(TEST)」を表示・適用するユーザーID（改行またはカンマ区切り）
            <textarea class="inquiry-textarea num-3d" id="loTesterIdsInput" style="min-height:54px;text-transform:uppercase;" placeholder="例: SS-ABCD-1234, SS-EFGH-5678">${esc((b.testUserIds || []).join(", "))}</textarea>
          </label>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※裏設定を解除した端末は自動で検証表示されます</span>
            <button type="submit" class="btn-small" style="padding:6px 14px;">テスターIDを保存</button>
          </div>
        </form>

        <form class="inquiry-form lo-form-card" id="loPreviewForm" style="margin-bottom:8px;">
          <div class="lo-form-head"><strong>🕒 ② 仮想日時プレビュー（予約切替テスト）</strong></div>
          <div class="auto-fields">
            <label class="auto-field">確認したい仮想日時（JST）
              <input class="auto-input" id="loPreviewAt" type="datetime-local" value="${esc(msToJstInput((pv && pv.previewAt) || b.serverNow))}" />
            </label>
            <div class="auto-field">表示対象
              <label class="lo-check-pill" style="margin-top:4px;"><input type="checkbox" id="loPreviewIncTest" ${!pv || pv.includeTest ? "checked" : ""} /><span>TEST限定も含める</span></label>
            </div>
          </div>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※本番データには一切影響しません</span>
            <button type="submit" class="comp-ok-btn" style="padding:6px 18px;font-size:0.82rem;">この日時で検証</button>
          </div>
          <div id="loPreviewResultBox">${renderPreviewResultHtml(pv)}</div>
        </form>

        <div class="lo-form-card" id="loSimBox">
          <div class="lo-form-head"><strong>🧮 ③ イベント企画シミュレーター（PO・配布量試算）</strong></div>
          <div class="auto-fields">
            <label class="auto-field">想定参加人数（人）<input class="auto-input num-3d" id="loSimUsers" type="number" min="1" max="10000" value="20" /></label>
            <label class="auto-field">開催日数（日）<input class="auto-input num-3d" id="loSimDays" type="number" min="1" max="90" value="7" /></label>
            <label class="auto-field">1人1日平均BET（枚）<input class="auto-input num-3d" id="loSimBetPerDay" type="number" min="10" max="1000000" step="100" value="2000" /></label>
            <label class="auto-field">期間配当ボーナス（+ %）<input class="auto-input num-3d" id="loSimBonusPct" type="number" min="0" max="500" value="10" /></label>
            <label class="auto-field">1人あたり報酬メダル合計（枚）<input class="auto-input num-3d" id="loSimMissionMedals" type="number" min="0" max="1000000" step="100" value="500" /></label>
            <label class="auto-field">ミッション達成率（%）<input class="auto-input num-3d" id="loSimClearRate" type="number" min="0" max="100" value="60" /></label>
            <label class="auto-field">1人あたり配布EXP合計<input class="auto-input num-3d" id="loSimMissionExp" type="number" min="0" max="100000" step="10" value="300" /></label>
            <label class="auto-field">基準ベースPO（%）<input class="auto-input num-3d" id="loSimBasePo" type="number" min="50" max="150" step="0.5" value="${b.targetPoPct || 96}" /></label>
          </div>
          <div id="loSimResult" class="lo-sim-result"></div>
        </div>
      `;
    }

    // --- 4. アイテム作成＆管理（使用可能タイトル対応） ---
    else if (activeAdminTab === "items") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loItemForm" autocomplete="off">
          <div class="lo-form-head">
            <strong id="loItemFormTitle">新規カスタムアイテム作成</strong>
            <button type="button" class="btn-small" id="loItemResetBtn" style="display:none;">編集キャンセル</button>
          </div>
          <div class="auto-fields">
            <label class="auto-field">アイテムID（英数字・空欄で自動発行）
              <input class="auto-input num-3d" id="loItemId" type="text" maxlength="32" placeholder="例: spring_clover_x3" />
            </label>
            <label class="auto-field">名称（32文字以内）
              <input class="auto-input" id="loItemName" type="text" maxlength="32" placeholder="例: 黄金のクローバー" />
            </label>
            <label class="auto-field">カテゴリ
              <select class="auto-select" id="loItemCat">
                <option value="boost">ブースト</option>
                <option value="ticket">チケット</option>
                <option value="other">その他</option>
              </select>
            </label>
            <label class="auto-field">使用時の効果
              <select class="auto-select" id="loItemEffectType">
                <option value="medals">🪙 メダル獲得</option>
                <option value="ticketsFree">🎫 無償チケット獲得</option>
                <option value="ticketsPaid">🎫 有償チケット獲得</option>
                <option value="exp">⭐ EXP獲得</option>
                <option value="cloverBuff">🍀 次ゲーム配当ブースト</option>
                <option value="none">📦 保管専用（使用不可）</option>
              </select>
            </label>
            <label class="auto-field" id="loItemValWrap">効果量（枚数 / EXP）
              <input class="auto-input num-3d" id="loItemEffectValue" type="number" min="1" max="10000000" value="500" />
            </label>
            <label class="auto-field" id="loItemMultWrap" style="display:none;">配当倍率（例: 2.0）
              <input class="auto-input num-3d" id="loItemBuffMult" type="number" min="1.1" max="10" step="0.1" value="2.0" />
            </label>
            <label class="auto-field" id="loItemCapWrap" style="display:none;">追加付与上限（枚）
              <input class="auto-input num-3d" id="loItemBonusCap" type="number" min="10" max="100000" step="10" value="200" />
            </label>
            <label class="auto-field">有効期限（日数・0で無期限）
              <input class="auto-input num-3d" id="loItemExpireDays" type="number" min="0" max="3650" value="30" />
            </label>
          </div>
          <div class="auto-field">使用可能タイトル${buildTitlesCheckboxesHtml("loItemTitles", ["wonderful_garden"])}</div>
          <div class="auto-fields">
            <label class="auto-field">画像URL（任意・空欄で自動アイコン）
              <input class="auto-input" id="loItemImage" type="text" maxlength="180" placeholder="例: /assets/happy_clover.png" />
            </label>
            <label class="auto-field">画像背景透過モード
              <select class="auto-select" id="loItemBgMode">
                <option value="none">透過なし</option>
                <option value="dark">黒背景を透過</option>
                <option value="light">白背景を透過</option>
              </select>
            </label>
          </div>
          <label class="auto-field">効果内容・説明文（240文字以内）
            <textarea class="inquiry-textarea" id="loItemDesc" maxlength="240" style="min-height:64px;" placeholder="アイテム詳細に表示される説明文"></textarea>
          </label>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※作成後すぐ受信箱・ミッション報酬で選択可能</span>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;">アイテムを保存</button>
          </div>
        </form>
        <div class="dev-inq-list" style="margin-top:8px;">
          ${b.items.map((it) => `
            <div class="dev-inq-card">
              <div class="dev-inq-top">
                <span style="color:#ffe07d;">${esc(it.name)} <small style="color:var(--muted);">(${esc(it.id)})</small></span>
                <span class="lo-status-pill ${it.isCustom ? "is-ok" : "is-dim"}">${it.isCustom ? "カスタム" : "標準"}</span>
              </div>
              <div class="dev-inq-meta">
                使用可能タイトル：<strong>${esc(it.usableTitlesText)}</strong> ／ カテゴリ：${esc(it.category)} ／ 期限：${it.defaultExpireDays > 0 ? `${it.defaultExpireDays}日` : "無期限"}
              </div>
              <div class="dev-inq-body" style="font-size:0.74rem;">${esc(it.desc || "—")}</div>
              ${it.isCustom ? `
                <div class="dev-inq-actions">
                  <button type="button" class="btn-small" data-lo-edit-item="${esc(it.id)}">✏️ 編集</button>
                  <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-item="${esc(it.id)}" data-lo-label="${esc(it.name)}">削除</button>
                </div>
              ` : ""}
            </div>
          `).join("")}
        </div>
      `;
    }

    // --- 5. ミッション追加＆管理 ---
    else if (activeAdminTab === "missions") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loMissionForm" autocomplete="off">
          <input type="hidden" id="loMissionEditId" value="" />
          <div class="lo-form-head">
            <strong id="loMissionFormTitle">新規カスタムミッション追加</strong>
            <button type="button" class="btn-small" id="loMissionResetBtn" style="display:none;">編集キャンセル</button>
          </div>
          <div class="auto-fields">
            <label class="auto-field">カテゴリ
              <select class="auto-select" id="loMissionCat">
                <option value="event">イベント</option>
                <option value="daily">デイリー（毎朝5:00リセット）</option>
                <option value="main">メイン（1回限り）</option>
              </select>
            </label>
            <label class="auto-field">達成条件の種類
              <select class="auto-select" id="loMissionMetric">
                ${Object.entries(METRIC_LABELS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}
              </select>
            </label>
            <label class="auto-field">目標数値
              <input class="auto-input num-3d" id="loMissionTarget" type="number" min="1" max="100000000" value="3000" />
            </label>
            <label class="auto-field">連動イベント（任意）
              <select class="auto-select" id="loMissionEventId">${getEventOptionsHtml()}</select>
            </label>
          </div>
          <label class="auto-field">ミッション表示タイトル（80文字以内）
            <input class="auto-input" id="loMissionTitle" type="text" maxlength="80" placeholder="例: ワンダフルガーデンで配当を合計3,000枚獲得する。" />
          </label>
          <div class="auto-fields">
            <label class="auto-field">報酬EXP（0でなし）
              <input class="auto-input num-3d" id="loMissionExp" type="number" min="0" max="100000" value="50" />
            </label>
            <label class="auto-field">報酬アイテム（任意）
              <select class="auto-select" id="loMissionItemId">${getItemOptionsHtml(true)}</select>
            </label>
            <label class="auto-field">報酬アイテム個数
              <input class="auto-input num-3d" id="loMissionItemAmt" type="number" min="1" max="999" value="1" />
            </label>
            <div class="auto-field">対象タイトル${buildTitlesCheckboxesHtml("loMissionTitles", ["wonderful_garden"])}</div>
          </div>
          <div class="auto-fields">
            <label class="auto-field">公開開始日時（空欄で即時 / JST）
              <input class="auto-input" id="loMissionStartAt" type="datetime-local" />
            </label>
            <label class="auto-field">公開終了日時（空欄で無期限 / JST）
              <input class="auto-input" id="loMissionEndAt" type="datetime-local" />
            </label>
          </div>
          <div class="lo-check-row">
            <label class="lo-check-pill"><input type="checkbox" id="loMissionTestOnly" /><span>🧪 検証モード限定公開</span></label>
          </div>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※期間外のイベントミッションは自動で非表示</span>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;">ミッションを保存</button>
          </div>
        </form>
        <div class="dev-inq-list" style="margin-top:8px;">
          ${b.missions.map((m) => {
            const rewTxt = [
              m.rewards && m.rewards.exp ? `EXP +${m.rewards.exp}` : "",
              ...((m.rewards && m.rewards.items) || []).map((x) => `${x.itemId} ×${x.amount}`),
            ].filter(Boolean).join(" / ");
            return `
              <div class="dev-inq-card">
                <div class="dev-inq-top">
                  <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                    <span class="lo-status-pill ${m.isCustom ? "is-ok" : "is-dim"}">${m.isCustom ? "カスタム" : "標準"}</span>
                    <span class="notice-tag-pill">${esc(m.category)}</span>
                    ${m.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
                  </div>
                  <span class="notice-date-txt num-3d">${esc(METRIC_LABELS[m.metric] || m.metric)} : ${Number(m.target).toLocaleString()}</span>
                </div>
                <div class="notice-list-title" style="margin:2px 0 0;">${esc(m.title)}</div>
                <div class="dev-inq-meta">
                  報酬：${esc(rewTxt || "なし")} ／ 対象：${esc(m.targetTitlesText)}<br>
                  期間：${m.startAt ? esc(formatJst(m.startAt)) : "即時"} 〜 ${m.endAt ? esc(formatJst(m.endAt)) : "無期限"}
                </div>
                ${m.isCustom ? `
                  <div class="dev-inq-actions">
                    <button type="button" class="btn-small" data-lo-edit-mission="${esc(m.id)}">✏️ 編集</button>
                    <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-mission="${esc(m.id)}" data-lo-label="${esc(m.title)}">削除</button>
                  </div>
                ` : ""}
              </div>
            `;
          }).join("")}
        </div>
      `;
    }

    // --- 6. 期間ランキング設定 ---
    else if (activeAdminTab === "rankings") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loRankingForm" autocomplete="off">
          <input type="hidden" id="loRankEditId" value="" />
          <div class="lo-form-head">
            <strong id="loRankFormTitle">期間限定ランキング作成</strong>
            <button type="button" class="btn-small" id="loRankResetBtn" style="display:none;">編集キャンセル</button>
          </div>
          <div class="auto-fields">
            <label class="auto-field">ランキング名（40文字以内）
              <input class="auto-input" id="loRankName" type="text" maxlength="40" placeholder="例: 第1回 ワンダフル杯" />
            </label>
            <label class="auto-field">初期ソート項目
              <select class="auto-select" id="loRankDefaultSort">
                <option value="totalWin">総獲得メダル</option>
                <option value="maxRoundWin">1R 最高獲得</option>
                <option value="netProfit">純収支（獲得−ベット）</option>
                <option value="roundsPlayed">参加ラウンド数</option>
                <option value="jpcTotalWin">JP獲得メダル</option>
                <option value="totalBet">総ベット</option>
              </select>
            </label>
            <label class="auto-field">集計開始日時（必須 / JST）
              <input class="auto-input" id="loRankStartAt" type="datetime-local" value="${esc(msToJstInput(b.serverNow))}" />
            </label>
            <label class="auto-field">集計終了日時（必須 / JST）
              <input class="auto-input" id="loRankEndAt" type="datetime-local" value="${esc(msToJstInput(b.serverNow + 7 * 24 * 60 * 60 * 1000))}" />
            </label>
            <label class="auto-field">結果閲覧（アーカイブ）終了日時（任意）
              <input class="auto-input" id="loRankArchiveUntil" type="datetime-local" />
            </label>
            <label class="auto-field">連動イベント（任意）
              <select class="auto-select" id="loRankEventId">${getEventOptionsHtml()}</select>
            </label>
          </div>
          <div class="lo-check-row">
            <label class="lo-check-pill"><input type="checkbox" id="loRankTestOnly" /><span>🧪 検証モード限定公開</span></label>
          </div>
          <div class="inquiry-foot-row">
            <span class="modal-subnote" style="margin:0;">※通算/デイリー/ウィークリー/マンスリーは自動稼働中</span>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;">ランキングを保存</button>
          </div>
        </form>
        <div class="dev-inq-list" style="margin-top:8px;">
          ${b.rankings.length === 0 ? `<div class="bag-empty" style="padding:12px;">カスタム期間ランキングはありません。</div>` : b.rankings.map((r) => {
            const stLabel = r.status === "scheduled" ? "予約中" : r.status === "archive" ? "結果閲覧" : r.status === "ended" ? "終了" : "集計中";
            const stCls = r.status === "active" ? "is-ok" : r.status === "scheduled" ? "is-warn" : "is-dim";
            return `
              <div class="dev-inq-card ${r.status === "ended" ? "is-done" : ""}">
                <div class="dev-inq-top">
                  <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                    <span class="lo-status-pill ${stCls}">${stLabel}</span>
                    ${r.testOnly ? `<span class="lo-test-pill">TEST</span>` : ""}
                    <strong style="color:#ffe07d;">${esc(r.name)}</strong>
                  </div>
                  <span class="notice-date-txt num-3d">参加 ${r.participantCount}人</span>
                </div>
                <div class="dev-inq-meta">
                  集計期間：${esc(formatJst(r.startAt))} 〜 ${esc(formatJst(r.endAt))}<br>
                  結果閲覧期限：${r.archiveUntil ? esc(formatJst(r.archiveUntil)) : "終了後7日間"} ／ 初期順：${esc(RANK_SORT_LABELS[r.defaultSort] || r.defaultSort)}
                </div>
                <div class="dev-inq-actions">
                  <button type="button" class="btn-small" data-lo-edit-ranking="${esc(r.id)}">✏️ 編集</button>
                  <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-ranking="${esc(r.id)}" data-lo-label="${esc(r.name)}">削除</button>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    }

    // --- 7. 問い合わせ履歴＆受信箱送信 ---
    else if (activeAdminTab === "inquiries") {
      bodyHtml = `
        <form class="inquiry-form lo-form-card" id="loInboxForm" autocomplete="off" style="margin-bottom:8px;">
          <input type="hidden" id="loInboxInqId" value="" />
          <div class="lo-form-head">
            <strong>📮 受信箱へ送信（返信・プレゼント・ALL配布）</strong>
            <span class="num-3d" id="loInboxLinkedTag" style="font-size:0.68rem;color:var(--neon);font-weight:900;"></span>
          </div>
          <div class="auto-fields">
            <label class="auto-field">宛先ユーザーID（全員は ALL）
              <input class="auto-input num-3d" id="loInboxTargetUid" type="text" maxlength="20" style="text-transform:uppercase;" placeholder="例: SS-ABCD-1234" />
            </label>
            <label class="auto-field">送付内容の種類
              <select class="auto-select" id="loInboxKind">
                <option value="message">📩 メッセージのみ（返信）</option>
                <option value="medals">🪙 メダル</option>
                <option value="ticketsFree">🎫 無償さんさんチケット</option>
                <option value="ticketsPaid">🎫 有償さんさんチケット</option>
                <option value="exp">⭐ EXP</option>
                <option value="item">🎁 アイテム</option>
              </select>
            </label>
          </div>
          <div class="auto-fields" id="loInboxRewRow" style="display:none;">
            <label class="auto-field" id="loInboxItemWrap" style="display:none;">アイテム選択
              <select class="auto-select" id="loInboxItemId">${getItemOptionsHtml(false)}</select>
            </label>
            <label class="auto-field">数量
              <input class="auto-input num-3d" id="loInboxAmount" type="number" min="1" max="10000000" value="100" />
            </label>
          </div>
          <label class="auto-field">件名（40文字以内）
            <input class="auto-input" id="loInboxTitle" type="text" maxlength="40" value="運営からの返信" />
          </label>
          <label class="auto-field">メッセージ本文（200文字以内）
            <textarea class="inquiry-textarea" id="loInboxMessage" maxlength="200" style="min-height:68px;" placeholder="返信メッセージやお詫び内容を入力"></textarea>
          </label>
          <div class="inquiry-foot-row">
            <label class="lo-check-pill" id="loInboxResolveWrap" style="display:none;">
              <input type="checkbox" id="loInboxMarkResolved" checked /><span>送信後に問い合わせを対応済にする</span>
            </label>
            <button type="submit" class="comp-ok-btn" style="padding:7px 22px;font-size:0.84rem;margin-left:auto;">受信箱へ送信</button>
          </div>
          <div class="uid-msg" id="loInboxMsg"></div>
        </form>

        <div class="dev-inq-list">
          ${(b.inquiries || []).length === 0 ? `<div class="bag-empty" style="padding:12px;">保存されているお問い合わせはありません。</div>` : b.inquiries.map((it) => `
            <div class="dev-inq-card ${it.resolved ? "is-done" : ""}">
              <div class="dev-inq-top">
                <span class="num-3d" style="color:#ffe07d;">${esc(it.id)} · ${esc(INQ_CAT_LABELS[it.category] || it.category)}</span>
                <span class="dev-inq-badge">${it.resolved ? "対応済" : "未対応"}</span>
              </div>
              <div class="dev-inq-meta">
                日時：${esc(formatJst(it.createdAt))} ／ 環境：Ver.${esc(it.appVersion || "-")} (${esc(it.screen || "-")})<br>
                送信者：${esc(it.playerName || "未設定")}（${esc(it.userId || "未取得")}） ／ 連絡先：${esc(it.contact || "未記入")}
              </div>
              <div class="dev-inq-body">${esc(it.body || "")}</div>
              <div class="dev-inq-actions">
                <button type="button" class="btn-small" style="border-color:#39d9a3;color:#c9fff0;" data-lo-reply-uid="${esc(it.userId || "")}" data-lo-reply-inq="${esc(it.id)}" data-lo-reply-name="${esc(it.playerName || "")}">↩ 返信・送付</button>
                <button type="button" class="btn-small" data-lo-toggle-inq="${esc(it.id)}">${it.resolved ? "未対応に戻す" : "✓ 対応済"}</button>
                <button type="button" class="btn-small" style="border-color:#ff6b6b;color:#fecaca;" data-lo-del-inq="${esc(it.id)}">削除</button>
              </div>
            </div>
          `).join("")}
        </div>
      `;
    }

    root.innerHTML = `
      <div class="lo-dash-head">
        <span style="font-size:0.8rem;font-weight:900;color:#ffe07d;">⚙️ 運営・ライブオプス管理</span>
        <button type="button" class="btn-small" data-lo-refresh="1">🔄 最新に更新</button>
      </div>
      <div class="lo-tab-bar">
        ${tabs.map((t) => `<button type="button" class="lo-tab-btn ${t.id === activeAdminTab ? "active" : ""}" data-lo-tab="${t.id}">${t.label}</button>`).join("")}
      </div>
      <div class="lo-tab-body">${bodyHtml}</div>
    `;

    if (activeAdminTab === "verify") updateSimulator();
    if (activeAdminTab === "items") syncItemEffectFields();
    if (activeAdminTab === "inquiries") syncInboxFields();
  }

  function renderPreviewResultHtml(pv) {
    if (!pv) return `<div class="modal-subnote">日時を選んで「この日時で検証」を押すと、その時刻の公開状態を確認できます。</div>`;
    const nItems = (pv.notices || []).map((n) => `<li>${n.pinned ? "📌" : ""}${n.testOnly ? "[TEST] " : ""}${esc(n.title)}</li>`).join("") || "<li>なし</li>";
    const eItems = (pv.events || []).map((e) => `<li>${e.status === "active" ? "【開催中】" : "【予告】"}${e.testOnly ? "[TEST] " : ""}${esc(e.title)}</li>`).join("") || "<li>なし</li>";
    const mItems = (pv.missions || []).map((m) => `<li>[${esc(m.category)}]${m.testOnly ? "[TEST] " : ""} ${esc(m.title)}</li>`).join("") || "<li>なし</li>";
    const rItems = (pv.rankings || []).map((r) => `<li>${esc(r.name)} (${r.status === "archive" ? "結果閲覧" : "集計中"})</li>`).join("") || "<li>なし</li>";
    return `
      <div class="lo-preview-res">
        <div class="num-3d" style="font-size:0.74rem;font-weight:900;color:#ffe07d;margin-bottom:6px;">検証日時：${esc(formatJst(pv.previewAt))}（${pv.includeTest ? "TEST含む" : "一般プレイヤー視点"}）</div>
        <div class="lo-preview-sec"><strong>公開中お知らせ (${(pv.notices || []).length})</strong><ul>${nItems}</ul></div>
        <div class="lo-preview-sec"><strong>表示イベント (${(pv.events || []).length})</strong><ul>${eItems}</ul></div>
        <div class="lo-preview-sec"><strong>有効ミッション (${(pv.missions || []).length})</strong><ul>${mItems}</ul></div>
        <div class="lo-preview-sec"><strong>有効ランキング (${(pv.rankings || []).length})</strong><ul>${rItems}</ul></div>
      </div>
    `;
  }

  function calcLevelsFromExp(totalExp) {
    let lv = 1, rem = Math.max(0, Math.floor(totalExp));
    while (rem >= 100 + (lv - 1) * 50) {
      rem -= 100 + (lv - 1) * 50;
      lv += 1;
      if (lv > 999) break;
    }
    return { lv, rem, need: 100 + (lv - 1) * 50 };
  }

  function updateSimulator() {
    const out = document.getElementById("loSimResult");
    if (!out) return;
    const users = Math.max(1, Number(document.getElementById("loSimUsers")?.value) || 1);
    const days = Math.max(1, Number(document.getElementById("loSimDays")?.value) || 1);
    const betDay = Math.max(0, Number(document.getElementById("loSimBetPerDay")?.value) || 0);
    const bonusPct = Math.max(0, Number(document.getElementById("loSimBonusPct")?.value) || 0);
    const misMedals = Math.max(0, Number(document.getElementById("loSimMissionMedals")?.value) || 0);
    const clearRate = Math.max(0, Math.min(100, Number(document.getElementById("loSimClearRate")?.value) || 0)) / 100;
    const misExp = Math.max(0, Number(document.getElementById("loSimMissionExp")?.value) || 0);
    const basePo = Math.max(1, Number(document.getElementById("loSimBasePo")?.value) || 96) / 100;

    const totalBet = users * days * betDay;
    const basePayout = Math.round(totalBet * basePo);
    const bonusExtra = Math.round(basePayout * (bonusPct / 100));
    const missionExtra = Math.round(users * misMedals * clearRate);
    const totalOut = basePayout + bonusExtra + missionExtra;
    const effectivePo = totalBet > 0 ? (totalOut / totalBet) * 100 : 0;
    const lvRes = calcLevelsFromExp(misExp);
    const judge = effectivePo < 100
      ? { txt: "安定運用レンジ（回収均衡）", cls: "is-ok" }
      : effectivePo <= 112
        ? { txt: "イベント還元レンジ（適正）", cls: "is-warn" }
        : { txt: "高還元注意（メダル大幅増）", cls: "is-danger" };

    out.innerHTML = `
      <div class="lo-kpi-row" style="margin-top:8px;">
        <div class="lo-kpi"><span>期間総BET試算</span><strong class="num-3d">${totalBet.toLocaleString()} 枚</strong></div>
        <div class="lo-kpi"><span>追加配布（ボーナス＋報酬）</span><strong class="num-3d">+${(bonusExtra + missionExtra).toLocaleString()} 枚</strong></div>
        <div class="lo-kpi"><span>イベント実質PO率</span><strong class="num-3d">${effectivePo.toFixed(1)}%</strong></div>
        <div class="lo-kpi"><span>Lv.1→配布EXP到達目安</span><strong class="num-3d">Lv.${lvRes.lv}（残${lvRes.rem}/${lvRes.need}）</strong></div>
      </div>
      <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;font-size:0.74rem;font-weight:800;">
        <span class="lo-status-pill ${judge.cls}">${judge.txt}</span>
        <span style="color:#b7d2ce;">内訳：配当ボーナス +${bonusExtra.toLocaleString()} ／ 報酬 +${missionExtra.toLocaleString()}</span>
      </div>
    `;
  }

  function syncItemEffectFields() {
    const t = document.getElementById("loItemEffectType")?.value || "none";
    const valW = document.getElementById("loItemValWrap");
    const multW = document.getElementById("loItemMultWrap");
    const capW = document.getElementById("loItemCapWrap");
    if (valW) valW.style.display = ["medals", "ticketsFree", "ticketsPaid", "exp"].includes(t) ? "flex" : "none";
    if (multW) multW.style.display = t === "cloverBuff" ? "flex" : "none";
    if (capW) capW.style.display = t === "cloverBuff" ? "flex" : "none";
  }

  function syncInboxFields() {
    const k = document.getElementById("loInboxKind")?.value || "message";
    const row = document.getElementById("loInboxRewRow");
    const itemW = document.getElementById("loInboxItemWrap");
    const amtInp = document.getElementById("loInboxAmount");
    if (row) row.style.display = k === "message" ? "none" : "grid";
    if (itemW) itemW.style.display = k === "item" ? "flex" : "none";
    if (amtInp && k === "item" && Number(amtInp.value) > 10) amtInp.value = "1";
  }

  // ===== イベント委譲の初期化 =====
  function bindRootEvents() {
    const root = document.getElementById("devLiveOpsRoot");
    if (!root || root.dataset.loBound) return;
    root.dataset.loBound = "1";

    root.addEventListener("input", (e) => {
      if (e.target.closest("#loSimBox")) updateSimulator();
    });

    root.addEventListener("change", (e) => {
      if (e.target.id === "loItemEffectType") syncItemEffectFields();
      if (e.target.id === "loInboxKind") syncInboxFields();
    });

    root.addEventListener("click", (e) => {
      const tabBtn = e.target.closest("[data-lo-tab]");
      if (tabBtn) {
        activeAdminTab = tabBtn.dataset.loTab;
        renderAdminDashboard();
        return;
      }
      if (e.target.closest("[data-lo-refresh]")) {
        cfg.sendDevAction({ action: "getLiveOpsBundle" });
        return;
      }

      // 編集キャンセルボタン群
      if (e.target.id === "loNoticeResetBtn" || e.target.id === "loEventResetBtn" || e.target.id === "loItemResetBtn" || e.target.id === "loMissionResetBtn" || e.target.id === "loRankResetBtn") {
        renderAdminDashboard();
        return;
      }

      // お知らせ編集・削除
      const editNtc = e.target.closest("[data-lo-edit-notice]");
      if (editNtc && adminBundle) {
        const n = (adminBundle.notices || []).find((x) => x.id === editNtc.dataset.loEditNotice);
        if (!n) return;
        document.getElementById("loNoticeEditId").value = n.id;
        document.getElementById("loNoticeFormTitle").textContent = `お知らせ編集中 (${n.id})`;
        document.getElementById("loNoticeResetBtn").style.display = "inline-flex";
        document.getElementById("loNoticeTag").value = n.tag || "info";
        document.getElementById("loNoticeTitle").value = n.title || "";
        document.getElementById("loNoticeBody").value = n.body || "";
        document.getElementById("loNoticePublishAt").value = msToJstInput(n.publishAt);
        document.getElementById("loNoticeExpireAt").value = msToJstInput(n.expireAt);
        document.getElementById("loNoticePinned").checked = Boolean(n.pinned);
        document.getElementById("loNoticeTestOnly").checked = Boolean(n.testOnly);
        document.getElementById("loNoticeForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const delNtc = e.target.closest("[data-lo-del-notice]");
      if (delNtc) {
        if (!window.confirm(`お知らせ「${delNtc.dataset.loLabel || ""}」を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteNotice", noticeId: delNtc.dataset.loDelNotice });
        return;
      }

      // イベント編集・削除
      const editEvt = e.target.closest("[data-lo-edit-event]");
      if (editEvt && adminBundle) {
        const ev = (adminBundle.events || []).find((x) => x.id === editEvt.dataset.loEditEvent);
        if (!ev) return;
        document.getElementById("loEventEditId").value = ev.id;
        document.getElementById("loEventFormTitle").textContent = `イベント編集中 (${ev.id})`;
        document.getElementById("loEventResetBtn").style.display = "inline-flex";
        document.getElementById("loEventTitle").value = ev.title || "";
        document.getElementById("loEventTheme").value = ev.theme || "purple";
        document.getElementById("loEventStartAt").value = msToJstInput(ev.startAt);
        document.getElementById("loEventEndAt").value = msToJstInput(ev.endAt);
        document.getElementById("loEventPayoutBonus").value = ev.payoutBonusPct || 0;
        document.getElementById("loEventJpBonus").value = ev.jpStepBonusPct || 0;
        document.getElementById("loEventDesc").value = ev.desc || "";
        document.getElementById("loEventTestOnly").checked = Boolean(ev.testOnly);
        const set = new Set(ev.targetTitles || ["wonderful_garden"]);
        root.querySelectorAll('input[name="loEventTitles"]').forEach((c) => { c.checked = set.has(c.value); });
        document.getElementById("loEventForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const delEvt = e.target.closest("[data-lo-del-event]");
      if (delEvt) {
        if (!window.confirm(`イベント「${delEvt.dataset.loLabel || ""}」を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteEvent", eventId: delEvt.dataset.loDelEvent });
        return;
      }

      // アイテム編集・削除
      const editItm = e.target.closest("[data-lo-edit-item]");
      if (editItm && adminBundle) {
        const it = (adminBundle.items || []).find((x) => x.id === editItm.dataset.loEditItem);
        if (!it) return;
        document.getElementById("loItemFormTitle").textContent = `アイテム編集中 (${it.id})`;
        document.getElementById("loItemResetBtn").style.display = "inline-flex";
        const idInp = document.getElementById("loItemId");
        idInp.value = it.id; idInp.readOnly = true;
        document.getElementById("loItemName").value = it.name || "";
        document.getElementById("loItemCat").value = it.category || "other";
        document.getElementById("loItemEffectType").value = it.effectType || "none";
        document.getElementById("loItemEffectValue").value = it.effectValue || 100;
        document.getElementById("loItemBuffMult").value = it.buffMult || 2.0;
        document.getElementById("loItemBonusCap").value = it.bonusCap || 200;
        document.getElementById("loItemExpireDays").value = it.defaultExpireDays || 0;
        document.getElementById("loItemImage").value = it.image || "";
        document.getElementById("loItemBgMode").value = it.bgMode || "none";
        document.getElementById("loItemDesc").value = it.desc || "";
        const set = new Set(it.usableTitles || ["all"]);
        root.querySelectorAll('input[name="loItemTitles"]').forEach((c) => { c.checked = set.has(c.value); });
        syncItemEffectFields();
        document.getElementById("loItemForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const delItm = e.target.closest("[data-lo-del-item]");
      if (delItm) {
        if (!window.confirm(`カスタムアイテム「${delItm.dataset.loLabel || ""}」を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteCustomItem", itemId: delItm.dataset.loDelItem });
        return;
      }

      // ミッション編集・削除
      const editMis = e.target.closest("[data-lo-edit-mission]");
      if (editMis && adminBundle) {
        const m = (adminBundle.missions || []).find((x) => x.id === editMis.dataset.loEditMission);
        if (!m) return;
        document.getElementById("loMissionEditId").value = m.id;
        document.getElementById("loMissionFormTitle").textContent = `ミッション編集中 (${m.id})`;
        document.getElementById("loMissionResetBtn").style.display = "inline-flex";
        document.getElementById("loMissionCat").value = m.category || "event";
        document.getElementById("loMissionMetric").value = m.metric || "payout";
        document.getElementById("loMissionTarget").value = m.target || 1;
        document.getElementById("loMissionEventId").value = m.eventId || "";
        document.getElementById("loMissionTitle").value = m.title || "";
        document.getElementById("loMissionExp").value = (m.rewards && m.rewards.exp) || 0;
        const firstIt = (m.rewards && Array.isArray(m.rewards.items) && m.rewards.items[0]) || null;
        document.getElementById("loMissionItemId").value = firstIt ? firstIt.itemId : "";
        document.getElementById("loMissionItemAmt").value = firstIt ? firstIt.amount : 1;
        document.getElementById("loMissionStartAt").value = msToJstInput(m.startAt);
        document.getElementById("loMissionEndAt").value = msToJstInput(m.endAt);
        document.getElementById("loMissionTestOnly").checked = Boolean(m.testOnly);
        const set = new Set(m.targetTitles || ["wonderful_garden"]);
        root.querySelectorAll('input[name="loMissionTitles"]').forEach((c) => { c.checked = set.has(c.value); });
        document.getElementById("loMissionForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const delMis = e.target.closest("[data-lo-del-mission]");
      if (delMis) {
        if (!window.confirm(`カスタムミッション「${delMis.dataset.loLabel || ""}」を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteCustomMission", missionId: delMis.dataset.loDelMission });
        return;
      }

      // 期間ランキング編集・削除
      const editRnk = e.target.closest("[data-lo-edit-ranking]");
      if (editRnk && adminBundle) {
        const r = (adminBundle.rankings || []).find((x) => x.id === editRnk.dataset.loEditRanking);
        if (!r) return;
        document.getElementById("loRankEditId").value = r.id;
        document.getElementById("loRankFormTitle").textContent = `期間ランキング編集中 (${r.id})`;
        document.getElementById("loRankResetBtn").style.display = "inline-flex";
        document.getElementById("loRankName").value = r.name || "";
        document.getElementById("loRankDefaultSort").value = r.defaultSort || "totalWin";
        document.getElementById("loRankStartAt").value = msToJstInput(r.startAt);
        document.getElementById("loRankEndAt").value = msToJstInput(r.endAt);
        document.getElementById("loRankArchiveUntil").value = msToJstInput(r.archiveUntil);
        document.getElementById("loRankEventId").value = r.eventId || "";
        document.getElementById("loRankTestOnly").checked = Boolean(r.testOnly);
        document.getElementById("loRankingForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        return;
      }
      const delRnk = e.target.closest("[data-lo-del-ranking]");
      if (delRnk) {
        if (!window.confirm(`期間ランキング「${delRnk.dataset.loLabel || ""}」を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteCustomRanking", rankingId: delRnk.dataset.loDelRanking });
        return;
      }

      // 問い合わせ返信・対応済・削除
      const replyBtn = e.target.closest("[data-lo-reply-uid]");
      if (replyBtn) {
        const uid = replyBtn.dataset.loReplyUid || "";
        const inqId = replyBtn.dataset.loReplyInq || "";
        const pName = replyBtn.dataset.loReplyName || "";
        document.getElementById("loInboxTargetUid").value = uid === "未取得" ? "" : uid;
        document.getElementById("loInboxInqId").value = inqId;
        document.getElementById("loInboxTitle").value = `お問い合わせ返信 (${inqId})`.slice(0, 40);
        document.getElementById("loInboxLinkedTag").textContent = inqId ? `連携: ${inqId} (${pName || uid})` : "";
        document.getElementById("loInboxResolveWrap").style.display = inqId ? "inline-flex" : "none";
        document.getElementById("loInboxMarkResolved").checked = true;
        document.getElementById("loInboxForm")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        setTimeout(() => document.getElementById("loInboxMessage")?.focus(), 160);
        return;
      }
      const togInq = e.target.closest("[data-lo-toggle-inq]");
      if (togInq) {
        cfg.sendDevAction({ action: "toggleInquiryResolved", inquiryId: togInq.dataset.loToggleInq });
        return;
      }
      const delInq = e.target.closest("[data-lo-del-inq]");
      if (delInq) {
        if (!window.confirm(`お問い合わせ ${delInq.dataset.loDelInq} を削除しますか？`)) return;
        cfg.sendDevAction({ action: "deleteInquiry", inquiryId: delInq.dataset.loDelInq });
        return;
      }
    });

    root.addEventListener("submit", (e) => {
      const form = e.target;
      if (!form || !form.id) return;
      e.preventDefault();

      if (form.id === "loNoticeForm") {
        cfg.sendDevAction({
          action: "saveNotice",
          noticeId: document.getElementById("loNoticeEditId").value.trim() || undefined,
          tag: document.getElementById("loNoticeTag").value,
          title: document.getElementById("loNoticeTitle").value.trim(),
          body: document.getElementById("loNoticeBody").value.trim(),
          publishAt: document.getElementById("loNoticePublishAt").value || 0,
          expireAt: document.getElementById("loNoticeExpireAt").value || 0,
          pinned: document.getElementById("loNoticePinned").checked,
          testOnly: document.getElementById("loNoticeTestOnly").checked,
        });
      } else if (form.id === "loEventForm") {
        cfg.sendDevAction({
          action: "saveEvent",
          eventId: document.getElementById("loEventEditId").value.trim() || undefined,
          title: document.getElementById("loEventTitle").value.trim(),
          theme: document.getElementById("loEventTheme").value,
          startAt: document.getElementById("loEventStartAt").value || 0,
          endAt: document.getElementById("loEventEndAt").value || 0,
          payoutBonusPct: Number(document.getElementById("loEventPayoutBonus").value) || 0,
          jpStepBonusPct: Number(document.getElementById("loEventJpBonus").value) || 0,
          targetTitles: readCheckedTitles(form, "loEventTitles"),
          desc: document.getElementById("loEventDesc").value.trim(),
          testOnly: document.getElementById("loEventTestOnly").checked,
        });
      } else if (form.id === "loTesterForm") {
        cfg.sendDevAction({
          action: "saveTestUserIds",
          userIds: document.getElementById("loTesterIdsInput").value,
        });
      } else if (form.id === "loPreviewForm") {
        cfg.sendDevAction({
          action: "previewAtTime",
          previewAt: document.getElementById("loPreviewAt").value || 0,
          includeTest: document.getElementById("loPreviewIncTest").checked,
        });
      } else if (form.id === "loItemForm") {
        cfg.sendDevAction({
          action: "saveCustomItem",
          itemId: document.getElementById("loItemId").value.trim(),
          name: document.getElementById("loItemName").value.trim(),
          category: document.getElementById("loItemCat").value,
          effectType: document.getElementById("loItemEffectType").value,
          effectValue: Number(document.getElementById("loItemEffectValue").value) || 0,
          buffMult: Number(document.getElementById("loItemBuffMult").value) || 2.0,
          bonusCap: Number(document.getElementById("loItemBonusCap").value) || 200,
          defaultExpireDays: Number(document.getElementById("loItemExpireDays").value) || 0,
          usableTitles: readCheckedTitles(form, "loItemTitles"),
          image: document.getElementById("loItemImage").value.trim(),
          bgMode: document.getElementById("loItemBgMode").value,
          desc: document.getElementById("loItemDesc").value.trim(),
        });
      } else if (form.id === "loMissionForm") {
        cfg.sendDevAction({
          action: "saveCustomMission",
          missionId: document.getElementById("loMissionEditId").value.trim() || undefined,
          category: document.getElementById("loMissionCat").value,
          metric: document.getElementById("loMissionMetric").value,
          target: Number(document.getElementById("loMissionTarget").value) || 1,
          eventId: document.getElementById("loMissionEventId").value,
          title: document.getElementById("loMissionTitle").value.trim(),
          rewardExp: Number(document.getElementById("loMissionExp").value) || 0,
          rewardItemId: document.getElementById("loMissionItemId").value,
          rewardItemAmount: Number(document.getElementById("loMissionItemAmt").value) || 1,
          targetTitles: readCheckedTitles(form, "loMissionTitles"),
          startAt: document.getElementById("loMissionStartAt").value || 0,
          endAt: document.getElementById("loMissionEndAt").value || 0,
          testOnly: document.getElementById("loMissionTestOnly").checked,
        });
      } else if (form.id === "loRankingForm") {
        cfg.sendDevAction({
          action: "saveCustomRanking",
          rankingId: document.getElementById("loRankEditId").value.trim() || undefined,
          name: document.getElementById("loRankName").value.trim(),
          defaultSort: document.getElementById("loRankDefaultSort").value,
          startAt: document.getElementById("loRankStartAt").value || 0,
          endAt: document.getElementById("loRankEndAt").value || 0,
          archiveUntil: document.getElementById("loRankArchiveUntil").value || 0,
          eventId: document.getElementById("loRankEventId").value,
          testOnly: document.getElementById("loRankTestOnly").checked,
        });
      } else if (form.id === "loInboxForm") {
        const targetUserId = document.getElementById("loInboxTargetUid").value.trim().toUpperCase();
        const kind = document.getElementById("loInboxKind").value;
        const itemId = document.getElementById("loInboxItemId").value;
        const amount = Math.max(1, Math.floor(Number(document.getElementById("loInboxAmount").value) || 1));
        const title = document.getElementById("loInboxTitle").value.trim() || "運営からの返信";
        const message = document.getElementById("loInboxMessage").value.trim();
        const inquiryId = document.getElementById("loInboxInqId").value.trim();
        const markResolved = Boolean(inquiryId && document.getElementById("loInboxMarkResolved").checked);
        const kindLabel = document.getElementById("loInboxKind").selectedOptions[0]?.textContent || kind;
        const summary = kind === "message" ? kindLabel : `${kindLabel} ×${amount.toLocaleString()}`;
        if (!targetUserId) {
          cfg.showAppError("E4098", "宛先ユーザーIDを入力してください（全員は ALL）");
          return;
        }
        if (!window.confirm(`宛先: ${targetUserId}\n件名: ${title}\n内容: ${summary}\n\nこの内容で受信箱へ送信しますか？`)) return;
        cfg.sendDevAction({
          action: "sendInbox",
          targetUserId, kind,
          itemId: kind === "item" ? itemId : undefined,
          amount: kind === "message" ? 1 : amount,
          title, message,
          inquiryId: inquiryId || undefined,
          markResolved,
        });
      }
    });
  }

  window.LiveOpsUI = {
    init(options) {
      cfg = options || {};
      bindRootEvents();
      document.getElementById("rankingPeriodBar")?.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-rank-period]");
        if (!btn) return;
        if (typeof cfg.onSelectRankingPeriod === "function") {
          cfg.onSelectRankingPeriod(btn.dataset.rankPeriod, btn.dataset.rankDefaultSort || "totalWin");
        }
      });
      document.getElementById("lobbyEventBannerSlot")?.addEventListener("click", (e) => {
        if (e.target.closest("[data-open-event-modal]")) {
          document.getElementById("eventModal")?.classList.add("show");
        }
      });
    },
    onDevUnlocked() {
      bindRootEvents();
      if (cfg && typeof cfg.sendDevAction === "function") {
        cfg.sendDevAction({ action: "getLiveOpsBundle" });
      }
    },
    handleMessage(msg) {
      if (!msg || !msg.type) return false;
      if (msg.type === "noticesData") {
        serverNotices = Array.isArray(msg.notices) ? msg.notices : [];
        const noticeView = document.querySelector('#menuModal .menu-view[data-menu-view="notice"]');
        const isOpen = document.getElementById("menuModal")?.classList.contains("show") && noticeView?.classList.contains("active");
        if (isOpen) markAllNoticesRead();
        else updateNoticeUnreadBadges();
        renderNotices();
        return true;
      }
      if (msg.type === "eventsData") {
        serverEvents = Array.isArray(msg.events) ? msg.events : [];
        renderEvents();
        return true;
      }
      if (msg.type === "devLiveOpsBundle") {
        adminBundle = msg;
        renderAdminDashboard();
        return true;
      }
      if (msg.type === "devPreviewData") {
        lastPreviewData = msg;
        const box = document.getElementById("loPreviewResultBox");
        if (box) box.innerHTML = renderPreviewResultHtml(msg);
        return true;
      }
      if (msg.type === "devInboxSent") {
        const el = document.getElementById("loInboxMsg");
        if (el) {
          el.className = "uid-msg ok";
          el.textContent = `送信完了：${msg.targetLabel || "対象ユーザー"} の受信箱へ届けました`;
        }
        return true;
      }
      return false;
    },
    getUnreadNoticeCount,
    markAllNoticesRead,
    renderNotices,
    renderEvents,
    renderRankingPeriods,
  };
})();
