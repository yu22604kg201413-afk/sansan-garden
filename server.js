(() => {
  const SCALE = 0.025;
  const CX = 240;
  const CY = 240;

  const R_CAB_OUTER = 236 * SCALE;
  const R_OUTER_WALL = 224 * SCALE;
  const R_OUTER_RING = 152 * SCALE;
  const R_OUTER_POCKET = 16.0 * SCALE;
  const R_MID_WALL = 114 * SCALE;
  const R_INNER_WALL = 104 * SCALE;
  const R_INNER_RING = 58 * SCALE;
  const R_INNER_POCKET = 15.6 * SCALE;
  const R_HUB = 22 * SCALE;
  const R_BALL = 9 * SCALE;
  const COLLECTION_ANGLE = Math.PI / 2;

  const SUIT_INFO = {
    sun:     { emoji: "☀️", color: "#f39c12" },
    drop:    { emoji: "💧", color: "#3498db" },
    leaf:    { emoji: "🌿", color: "#2ecc71" },
    flower:  { emoji: "🌸", color: "#e84393" },
    special: { emoji: "🌈", color: "#9b59b6" },
    out:     { emoji: "🍂", color: "#4b403a" },
  };
  const PAIR_MAP = {
    sun_drop:    { suits: ["sun", "drop"] },
    sun_leaf:    { suits: ["sun", "leaf"] },
    sun_flower:  { suits: ["sun", "flower"] },
    drop_leaf:   { suits: ["drop", "leaf"] },
    drop_flower: { suits: ["drop", "flower"] },
    leaf_flower: { suits: ["leaf", "flower"] },
  };

  const THEMES = {
    normal:  { track: 0x5e3446, outerWall: 0xfff1ea, bezel: 0xf5c469, innerFloor: 0x3c212c, midCap: 0xffe4ec, midNeon: 0xff9ec7, led: 0xfff7dc, light: 0xffd6e7, pillar: 0xf48fb1, bounce: 0x9c526e, neonA: 0xff8ec2, neonB: 0xffe89e },
    sansan:  { track: 0x8a5318, outerWall: 0xfff6d6, bezel: 0xffe37a, innerFloor: 0x57320c, midCap: 0xffecb3, midNeon: 0xffd166, led: 0xfffbe0, light: 0xffe699, pillar: 0xffb703, bounce: 0xb87324, neonA: 0xffc845, neonB: 0xfff5c4 },
    revival: { track: 0x7a263a, outerWall: 0xffe6ec, bezel: 0xffa3b5, innerFloor: 0x471422, midCap: 0xffccd6, midNeon: 0xff6b8b, led: 0xffd1dc, light: 0xff9eb3, pillar: 0xf43f5e, bounce: 0x9e354d, neonA: 0xff5c8a, neonB: 0xffd166 },
    jpc:     { track: 0x4c2a6e, outerWall: 0xf7eaff, bezel: 0xf7d08a, innerFloor: 0x2f1847, midCap: 0xebd4ff, midNeon: 0xe89cff, led: 0xfff0ff, light: 0xe5beff, pillar: 0xc084fc, bounce: 0x7c45a8, neonA: 0xe599ff, neonB: 0x8ce8ff },
  };

  // 通常時の球数進行に応じた甘い庭園ネオン色（シュガーピンク → ピーチ → キャラメル → ベリーゴールド）
  const STAGE_NEON_COLORS = [
    { a: 0xff94c2, b: 0xfff0b8 }, // 1-10球: シュガーピンク＆クリーム
    { a: 0xffb38a, b: 0xffe6a7 }, // 11-20球: ピーチタルト
    { a: 0xc7f0bd, b: 0xffb3d9 }, // 21-30球: ピスタチオ＆マカロン
    { a: 0xf48fb1, b: 0xffd166 }, // 31-40球: いちごミルフィーユ
    { a: 0xffe066, b: 0xff6b9d }, // 41-50球: ロイヤルシュガー
  ];

  const to3dX = (x2d) => (x2d - CX) * SCALE;
  const to3dZ = (y2d) => (y2d - CY) * SCALE;

  let initialized = false, failed = false, THREE = null;
  let renderer = null, scene = null, camera = null, webglCanvas = null, origCanvas = null, holderEl = null;

  let outerTrackMat = null, outerWallMat = null, bezelMat = null, innerFloorMat = null;
  let midCapMat = null, midNeonMat = null, innerShutter = null, centerLight = null, bounceLight = null, hitLight = null;
  let hubDomeMat = null, hubEmblemMesh = null, outerGateMat = null, innerGateMat = null;
  let arenaDomeMat = null, pillars = [];

  // 方眼スペース強化用ネオン演出オブジェクト
  let neonGridMat = null, neonGlowFloorMat = null, baseNeonRingMat = null;
  let innerArcGroup = null, outerArcGroup = null, innerArcMat = null, outerArcMat = null;
  let radialLines = [], pulseRings = [], neonNodes = [];
  let particlePoints = null, particleMat = null, particleMeta = [];
  let outerFlowMeshA = null, outerFlowMeshB = null, outerFlowMatA = null, outerFlowMatB = null;
  let outerDimMesh = null, outerDimMat = null, outerDimLevel = 0;
  let innerFlowMeshA = null, innerFlowMeshB = null, innerFlowMatA = null, innerFlowMatB = null;
  let ledMeshes = [], outerPockets = [], innerPockets = [];
  let ballMesh = null, ballContactShadow = null, ballUnits = [], trailMeshes = [], rimRingMeshes = [];
  const texCache = new Map();

  let currentW = 0, currentH = 0, curCamDist = 16.5, curCamX = 0, shakePower = 0, lastHitKey = "";
  const camTarget = { x: 0, y: -0.08, z: -0.22 };

  // GC負荷防止の再利用カラー
  let tmpColA = null, tmpColB = null, tmpColCurA = null, tmpColCurB = null, tmpColWhite = null;

  function makeDiscTexture(sig, drawFn, noGloss = false, size = 128) {
    if (texCache.has(sig)) return texCache.get(sig);
    const c = document.createElement("canvas");
    c.width = size; c.height = size;
    const g = c.getContext("2d");
    g.clearRect(0, 0, size, size);
    drawFn(g, size);
    if (!noGloss) {
      const s = size / 128;
      const gloss = g.createRadialGradient(42 * s, 34 * s, 3 * s, 64 * s, 64 * s, 66 * s);
      gloss.addColorStop(0, "rgba(255,255,255,0.52)");
      gloss.addColorStop(0.36, "rgba(255,255,255,0.10)");
      gloss.addColorStop(1, "rgba(0,0,0,0.26)");
      g.fillStyle = gloss;
      g.fillRect(0, 0, size, size);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    texCache.set(sig, tex);
    return tex;
  }

  function getPocketTexture(spec) {
    // WONDERFUL CHALLENGE 外周3HIT以上：白ベース＋黒特大数字（discMat.colorのHSL乗算で滑らかレインボー）
    if (spec.kind === "jpc_rainbow") {
      const label = String(spec.label || "");
      return makeDiscTexture(`jpc_rb:${label}`, (g, S) => {
        g.fillStyle = "#ffffff";
        g.fillRect(0, 0, S, S);
        const rad = g.createRadialGradient(S / 2, S / 2, S * 0.14, S / 2, S / 2, S * 0.54);
        rad.addColorStop(0, "rgba(255,255,255,0.18)");
        rad.addColorStop(0.75, "rgba(255,255,255,0.0)");
        rad.addColorStop(1, "rgba(0,0,0,0.22)");
        g.fillStyle = rad; g.fillRect(0, 0, S, S);

        g.strokeStyle = "rgba(255,255,255,0.95)";
        g.lineWidth = 8;
        g.beginPath(); g.arc(S / 2, S / 2, S * 0.44, 0, Math.PI * 2); g.stroke();

        g.textAlign = "center"; g.textBaseline = "middle";
        const px = label.length >= 2 ? 124 : 148;
        g.font = `900 ${px}px "Arial Black","Segoe UI",sans-serif`;
        g.lineJoin = "round";
        g.lineWidth = 22;
        g.strokeStyle = "#ffffff";
        g.strokeText(label, S / 2, S * 0.54);
        g.fillStyle = "#080a0f";
        g.fillText(label, S / 2, S * 0.54);
      }, false, 256);
    }

    // JACKPOT CHANCE 内周：ST番号特大表示（256px高精細）
    if (spec.kind === "jpc_st") {
      const label = String(spec.label || "");
      const bg = spec.bg || "#2980b9";
      return makeDiscTexture(`jpc_st:${bg}:${label}`, (g, S) => {
        g.fillStyle = bg; g.fillRect(0, 0, S, S);
        const vig = g.createRadialGradient(S / 2, S / 2, S * 0.12, S / 2, S / 2, S * 0.54);
        vig.addColorStop(0, "rgba(0,0,0,0.18)");
        vig.addColorStop(0.68, "rgba(0,0,0,0.34)");
        vig.addColorStop(1, "rgba(0,0,0,0.62)");
        g.fillStyle = vig; g.fillRect(0, 0, S, S);

        g.strokeStyle = "rgba(255,255,255,0.9)";
        g.lineWidth = 8;
        g.beginPath(); g.arc(S / 2, S / 2, S * 0.45, 0, Math.PI * 2); g.stroke();

        g.textAlign = "center"; g.textBaseline = "middle";
        g.lineJoin = "round";

        g.font = '900 38px "Arial Black","Segoe UI",sans-serif';
        g.lineWidth = 9;
        g.strokeStyle = "#05070a";
        g.strokeText("ST", S / 2, S * 0.22);
        g.fillStyle = "#fff3b0";
        g.fillText("ST", S / 2, S * 0.22);

        const numPx = label.length >= 2 ? 116 : 138;
        g.font = `900 ${numPx}px "Arial Black","Segoe UI",sans-serif`;
        g.lineWidth = 22;
        g.strokeStyle = "#05070a";
        g.strokeText(label, S / 2, S * 0.62);
        g.fillStyle = "#ffffff";
        g.fillText(label, S / 2, S * 0.62);
      }, true, 256);
    }

    // JACKPOT CHANCE 内周：JP UP専用表示
    if (spec.kind === "jpc_up") {
      const mult = Math.max(2, Number(spec.mult) || 2);
      return makeDiscTexture(`jpc_up:${mult}`, (g, S) => {
        const bg = g.createRadialGradient(S / 2, S / 2, S * 0.06, S / 2, S / 2, S * 0.54);
        bg.addColorStop(0, "#fbbf24");
        bg.addColorStop(0.65, "#d97706");
        bg.addColorStop(1, "#78350f");
        g.fillStyle = bg; g.fillRect(0, 0, S, S);

        g.strokeStyle = "#fef08a";
        g.lineWidth = 10;
        g.beginPath(); g.arc(S / 2, S / 2, S * 0.45, 0, Math.PI * 2); g.stroke();

        g.textAlign = "center"; g.textBaseline = "middle";
        g.lineJoin = "round";

        g.font = '900 42px "Arial Black","Segoe UI",sans-serif';
        g.lineWidth = 10;
        g.strokeStyle = "#3b1502";
        g.strokeText("JP UP", S / 2, S * 0.30);
        g.fillStyle = "#fffbeb";
        g.fillText("JP UP", S / 2, S * 0.30);

        g.font = '900 84px "Arial Black","Segoe UI",sans-serif';
        g.lineWidth = 16;
        g.strokeStyle = "#3b1502";
        g.strokeText(`×${mult}`, S / 2, S * 0.67);
        g.fillStyle = "#fef08a";
        g.fillText(`×${mult}`, S / 2, S * 0.67);
      }, true, 256);
    }

    if (spec.kind === "split") {
      const s1 = SUIT_INFO[spec.suits[0]] || SUIT_INFO.sun;
      const s2 = SUIT_INFO[spec.suits[1]] || SUIT_INFO.drop;
      return makeDiscTexture(`split2:${spec.suits[0]}_${spec.suits[1]}`, (g, S) => {
        g.fillStyle = s1.color; g.fillRect(0, 0, S / 2, S);
        g.fillStyle = s2.color; g.fillRect(S / 2, 0, S / 2, S);
        const vig = g.createRadialGradient(S / 2, S / 2, S * 0.12, S / 2, S / 2, S * 0.54);
        vig.addColorStop(0, "rgba(0,0,0,0.0)");
        vig.addColorStop(1, "rgba(0,0,0,0.34)");
        g.fillStyle = vig; g.fillRect(0, 0, S, S);
        g.strokeStyle = "rgba(10,14,18,0.85)"; g.lineWidth = 7;
        g.beginPath(); g.moveTo(S / 2, 0); g.lineTo(S / 2, S); g.stroke();
        g.strokeStyle = "#fff6cc"; g.lineWidth = 2.5;
        g.beginPath(); g.moveTo(S / 2, 0); g.lineTo(S / 2, S); g.stroke();
        g.font = '44px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif';
        g.textAlign = "center"; g.textBaseline = "middle";
        g.shadowColor = "rgba(0,0,0,0.85)"; g.shadowBlur = 7;
        g.fillText(s1.emoji, S * 0.27, S * 0.52);
        g.fillText(s2.emoji, S * 0.73, S * 0.52);
      });
    }
    const label = String(spec.label || "");
    const isTextPocket = !spec.isNum && /[A-Za-z0-9+%×終了継続]/.test(label);
    const sig = `solid2:${spec.bg}:${label}:${spec.fg || "#fff"}:${spec.isNum ? 1 : 0}:${spec.noGloss ? 1 : 0}`;
    return makeDiscTexture(sig, (g, S) => {
      if (spec.bg && spec.bg !== "rgba(0,0,0,0)") {
        g.fillStyle = spec.bg; g.fillRect(0, 0, S, S);
        const rad = g.createRadialGradient(S / 2, S / 2, S * 0.08, S / 2, S / 2, S * 0.54);
        rad.addColorStop(0, "rgba(255,255,255,0.14)");
        rad.addColorStop(0.65, "rgba(0,0,0,0.14)");
        rad.addColorStop(1, "rgba(0,0,0,0.48)");
        g.fillStyle = rad; g.fillRect(0, 0, S, S);
      }

      if (isTextPocket && !spec.noGloss) {
        g.fillStyle = "rgba(8, 10, 14, 0.76)";
        g.beginPath(); g.arc(S / 2, S / 2, S * 0.41, 0, Math.PI * 2); g.fill();
        g.strokeStyle = "rgba(255, 240, 180, 0.78)";
        g.lineWidth = 3;
        g.beginPath(); g.arc(S / 2, S / 2, S * 0.41, 0, Math.PI * 2); g.stroke();
      }

      g.textAlign = "center"; g.textBaseline = "middle";
      const len = label.length;
      let fillCol = spec.fg || "#ffffff";
      if (label.includes("JPC") || label.includes("JP")) fillCol = "#ffe066";
      else if (label.includes("+100") || label.includes("×2.0")) fillCol = "#ffe066";
      else if (label.includes("+50") || label.includes("SS") || label.includes("継続")) fillCol = "#ffd166";
      else if (label.includes("+10") || label.includes("×1.0")) fillCol = "#66ffd6";
      else if (label.includes("×0.5")) fillCol = "#7dd3fc";
      else if (label.includes("MISS") || label.includes("終了")) fillCol = "#e2e8f0";

      const px = spec.isNum ? 64 : isTextPocket ? (len <= 3 ? 38 : len <= 4 ? 31 : 24) : (len <= 2 ? 58 : 42);
      g.font = `${spec.isNum || isTextPocket ? "900 " : ""}${px}px "Arial Black","Segoe UI","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;

      if (spec.isNum || isTextPocket) {
        g.lineJoin = "round";
        g.lineWidth = spec.isNum ? 9 : 7;
        g.strokeStyle = "#08090c";
        g.strokeText(label, S / 2, S * 0.53);
      } else {
        g.shadowColor = "rgba(0,0,0,0.75)"; g.shadowBlur = 7;
      }
      g.fillStyle = fillCol;
      g.fillText(label, S / 2, S * 0.53);
    }, Boolean(spec.noGloss));
  }

  function makeTrackTexture() {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#e0e0e0"; g.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 200; i++) {
      const a = (i / 200) * Math.PI * 2;
      g.strokeStyle = i % 2 === 0 ? "rgba(255,255,255,0.10)" : "rgba(0,0,0,0.08)";
      g.lineWidth = 2;
      g.beginPath(); g.moveTo(256, 256); g.lineTo(256 + Math.cos(a) * 260, 256 + Math.sin(a) * 260); g.stroke();
    }
    [138, 165, 195, 222, 245].forEach((r) => {
      g.strokeStyle = "rgba(255,255,255,0.28)"; g.lineWidth = 2.5;
      g.beginPath(); g.arc(256, 256, r, 0, Math.PI * 2); g.stroke();
    });
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // 外周・内周の盤面上を流れるネオンストリーク＆スパイラルテクスチャ
  function makeTrackNeonFlowTexture(isOuter, reverse = false) {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 512;
    const g = c.getContext("2d");
    g.clearRect(0, 0, 512, 512);
    const cx = 256, cy = 256;

    const lanes = isOuter
      ? (reverse ? [146, 186, 224] : [136, 174, 212, 240])
      : (reverse ? [92, 168, 228] : [76, 138, 198, 240]);
    const arcCount = isOuter ? 4 : 3;

    lanes.forEach((r, laneIdx) => {
      for (let i = 0; i < arcCount; i++) {
        const startA = (i / arcCount) * Math.PI * 2 + laneIdx * 0.72;
        const span = isOuter ? 0.85 : 1.05;
        const steps = 22;
        for (let s = 0; s < steps; s++) {
          const t0 = s / steps, t1 = (s + 1) / steps;
          const a0 = startA + (reverse ? -1 : 1) * t0 * span;
          const a1 = startA + (reverse ? -1 : 1) * t1 * span;
          const alpha = Math.pow(t1, 1.8) * (laneIdx % 2 === 0 ? 0.78 : 0.56);
          g.strokeStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
          g.lineWidth = (isOuter ? 6.5 : 5.5) * (0.4 + t1 * 0.8);
          g.lineCap = "round";
          g.beginPath();
          g.arc(cx, cy, r, Math.min(a0, a1), Math.max(a0, a1));
          g.stroke();
        }
      }
    });

    const spiralCount = isOuter ? 6 : 5;
    const rMin = isOuter ? 132 : 64;
    const rMax = isOuter ? 248 : 244;
    for (let i = 0; i < spiralCount; i++) {
      const baseA = (i / spiralCount) * Math.PI * 2;
      const steps = 20;
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps, t1 = (s + 1) / steps;
        const r0 = rMin + (rMax - rMin) * t0, r1 = rMin + (rMax - rMin) * t1;
        const twist = (reverse ? -0.95 : 0.95);
        const a0 = baseA + t0 * twist, a1 = baseA + t1 * twist;
        const alpha = Math.sin(t1 * Math.PI) * 0.42;
        g.strokeStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
        g.lineWidth = isOuter ? 3.5 : 3.0;
        g.beginPath();
        g.moveTo(cx + Math.cos(a0) * r0, cy + Math.sin(a0) * r0);
        g.lineTo(cx + Math.cos(a1) * r1, cy + Math.sin(a1) * r1);
        g.stroke();
      }
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }

  // 発光ネオン方眼テクスチャ（メイン線＋サブ線＋光る交差点ノード）
  function makeNeonGridTexture() {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    const g = c.getContext("2d");
    g.clearRect(0, 0, 256, 256);

    g.strokeStyle = "rgba(255,255,255,0.24)";
    g.lineWidth = 1.5;
    for (let i = 64; i < 256; i += 64) {
      g.beginPath(); g.moveTo(i, 0); g.lineTo(i, 256); g.stroke();
      g.beginPath(); g.moveTo(0, i); g.lineTo(256, i); g.stroke();
    }

    g.strokeStyle = "rgba(255,255,255,0.32)";
    g.lineWidth = 8;
    g.strokeRect(0, 0, 256, 256);
    g.strokeStyle = "rgba(255,255,255,0.92)";
    g.lineWidth = 2.4;
    g.strokeRect(0, 0, 256, 256);

    const drawCross = (x, y) => {
      const rg = g.createRadialGradient(x, y, 0, x, y, 16);
      rg.addColorStop(0, "rgba(255,255,255,0.95)");
      rg.addColorStop(0.35, "rgba(255,255,255,0.35)");
      rg.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = rg;
      g.beginPath(); g.arc(x, y, 16, 0, Math.PI * 2); g.fill();
    };
    drawCross(0, 0); drawCross(256, 0); drawCross(0, 256); drawCross(256, 256);
    drawCross(128, 128);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(9, 9);
    tex.anisotropy = 4;
    return tex;
  }

  function makeNeonFloorGlowTexture() {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    const g = c.getContext("2d");
    const rad = g.createRadialGradient(128, 128, 36, 128, 128, 128);
    rad.addColorStop(0.0, "rgba(255,255,255,0.0)");
    rad.addColorStop(0.38, "rgba(255,255,255,0.68)");
    rad.addColorStop(0.62, "rgba(255,255,255,0.22)");
    rad.addColorStop(1.0, "rgba(255,255,255,0.0)");
    g.fillStyle = rad; g.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeContactShadowTexture() {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    const g = c.getContext("2d");
    const rad = g.createRadialGradient(128, 128, 60, 128, 128, 128);
    rad.addColorStop(0.0, "rgba(0,0,0,0.0)");
    rad.addColorStop(0.60, "rgba(0,0,0,0.44)");
    rad.addColorStop(0.84, "rgba(0,0,0,0.78)");
    rad.addColorStop(1.0, "rgba(0,0,0,0.0)");
    g.fillStyle = rad; g.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeDomeTexture() {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, "#1c0e1c");
    grad.addColorStop(0.52, "#3a1d32");
    grad.addColorStop(1, "#140913");
    g.fillStyle = grad; g.fillRect(0, 0, 512, 256);
    for (let i = 0; i < 120; i++) {
      const x = (i * 73) % 512, y = (i * 41) % 210, r = 1.0 + (i % 3) * 0.85;
      g.fillStyle = i % 3 === 0 ? "rgba(255,235,175,0.62)" : i % 3 === 1 ? "rgba(255,175,215,0.42)" : "rgba(195,245,225,0.34)";
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function buildStudioEnv() {
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      envScene.background = new THREE.Color(0x101c19);
      const tempGeos = [], tempMats = [];
      const addPanel = (color, pos, look, w, h) => {
        const geo = new THREE.PlaneGeometry(w, h);
        const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
        tempGeos.push(geo); tempMats.push(mat);
        const m = new THREE.Mesh(geo, mat);
        m.position.set(pos[0], pos[1], pos[2]); m.lookAt(look[0], look[1], look[2]);
        envScene.add(m);
      };
      addPanel(0xfff9ea, [0, 14, 5], [0, 0, 0], 24, 10);
      addPanel(0x88ebff, [-14, 7, -5], [0, 0, 0], 14, 8);
      addPanel(0xffd780, [14, 6, 6], [0, 0, 0], 12, 8);
      addPanel(0xeac0ff, [0, 6, -15], [0, 0, 0], 18, 6);
      addPanel(0x66f5c8, [0, 3, 15], [0, 0, 0], 16, 4);

      const ringGeo = new THREE.TorusGeometry(11, 0.38, 10, 48);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0xffe8a8 });
      tempGeos.push(ringGeo); tempMats.push(ringMat);
      const haloRing = new THREE.Mesh(ringGeo, ringMat);
      haloRing.rotation.x = Math.PI / 2; haloRing.position.y = 9.5;
      envScene.add(haloRing);

      const rt = pmrem.fromScene(envScene, 0.035);
      scene.environment = rt.texture;
      tempGeos.forEach((g) => g.dispose()); tempMats.forEach((m) => m.dispose());
      pmrem.dispose();
    } catch (e) {}
  }

  function createPocketUnit(radius) {
    const group = new THREE.Group();
    const well = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.99, radius * 0.88, 0.06, 24),
      new THREE.MeshStandardMaterial({ color: 0x070a0c, metalness: 0.45, roughness: 0.70 })
    );
    well.position.y = 0.02; well.receiveShadow = true; group.add(well);

    const discMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, metalness: 0.14, roughness: 0.24, envMapIntensity: 1.35,
      emissive: 0x000000, emissiveIntensity: 0.0,
    });
    const disc = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.93, 24), discMat);
    disc.rotation.x = -Math.PI / 2; disc.position.y = 0.056; disc.receiveShadow = true; group.add(disc);

    const rimMat = new THREE.MeshStandardMaterial({
      color: 0xebd7a0, metalness: 0.88, roughness: 0.18, envMapIntensity: 1.75,
      emissive: 0x000000, emissiveIntensity: 0.0,
    });
    const rim = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.0, radius * 0.13, 10, 24), rimMat);
    rim.rotation.x = Math.PI / 2; rim.position.y = 0.072; rim.castShadow = true; rim.receiveShadow = true; group.add(rim);

    const haloMat = new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
    const halo = new THREE.Mesh(new THREE.RingGeometry(radius * 1.04, radius * 1.38, 24), haloMat);
    halo.rotation.x = -Math.PI / 2; halo.position.y = 0.032; group.add(halo);
    return { group, discMat, rimMat, haloMat };
  }

  function buildNeonFloorArena() {
    neonGridMat = new THREE.MeshBasicMaterial({
      map: makeNeonGridTexture(),
      color: 0xff9ec7,
      transparent: true,
      opacity: 0.36,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const neonGridPlane = new THREE.Mesh(new THREE.PlaneGeometry(36, 36), neonGridMat);
    neonGridPlane.rotation.x = -Math.PI / 2;
    neonGridPlane.position.y = -0.74;
    scene.add(neonGridPlane);

    neonGlowFloorMat = new THREE.MeshBasicMaterial({
      map: makeNeonFloorGlowTexture(),
      color: 0xffb3d9,
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const glowPlane = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), neonGlowFloorMat);
    glowPlane.rotation.x = -Math.PI / 2;
    glowPlane.position.y = -0.76;
    scene.add(glowPlane);

    baseNeonRingMat = new THREE.MeshBasicMaterial({
      color: 0xffb3d9,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const baseNeonRing = new THREE.Mesh(new THREE.RingGeometry(R_CAB_OUTER + 0.46, R_CAB_OUTER + 0.72, 72), baseNeonRingMat);
    baseNeonRing.rotation.x = -Math.PI / 2;
    baseNeonRing.position.y = -0.72;
    scene.add(baseNeonRing);

    innerArcGroup = new THREE.Group();
    innerArcMat = new THREE.MeshBasicMaterial({ color: 0xffb3d9, transparent: true, opacity: 0.72, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false });
    const innerArcGeo = new THREE.RingGeometry(7.25, 7.52, 24, 1, 0, Math.PI * 0.22);
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(innerArcGeo, innerArcMat);
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = (i / 6) * Math.PI * 2;
      m.position.y = -0.71;
      innerArcGroup.add(m);
    }
    scene.add(innerArcGroup);

    outerArcGroup = new THREE.Group();
    outerArcMat = new THREE.MeshBasicMaterial({ color: 0xffe89e, transparent: true, opacity: 0.52, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false });
    const outerArcGeo = new THREE.RingGeometry(8.55, 8.76, 20, 1, 0, Math.PI * 0.14);
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(outerArcGeo, outerArcMat);
      m.rotation.x = -Math.PI / 2;
      m.rotation.z = (i / 8) * Math.PI * 2;
      m.position.y = -0.71;
      outerArcGroup.add(m);
    }
    scene.add(outerArcGroup);

    const rayGeo = new THREE.PlaneGeometry(0.11, 6.2);
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffb3d9, transparent: true, opacity: 0.35,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false,
      });
      const mesh = new THREE.Mesh(rayGeo, mat);
      const midR = 9.7;
      mesh.rotation.x = -Math.PI / 2;
      mesh.rotation.z = -a + Math.PI / 2;
      mesh.position.set(Math.cos(a) * midR, -0.70, Math.sin(a) * midR);
      scene.add(mesh);
      radialLines.push({ mesh, mat, angle: a });
    }

    const pulseGeo = new THREE.RingGeometry(0.95, 1.0, 64);
    for (let i = 0; i < 2; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xfff0b8, transparent: true, opacity: 0.0,
        blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false,
      });
      const mesh = new THREE.Mesh(pulseGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = -0.69;
      scene.add(mesh);
      pulseRings.push({ mesh, mat, phase: i * 0.5 });
    }

    const nodeBaseGeo = new THREE.CylinderGeometry(0.32, 0.44, 0.24, 6);
    const nodeCoreGeo = new THREE.OctahedronGeometry(0.24, 0);
    const nodeBeamGeo = new THREE.ConeGeometry(0.55, 3.6, 12, 1, true);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
      const r = 8.05;
      const g = new THREE.Group();
      g.position.set(Math.cos(a) * r, -0.78, Math.sin(a) * r);

      const base = new THREE.Mesh(nodeBaseGeo, new THREE.MeshStandardMaterial({ color: 0x162226, metalness: 0.8, roughness: 0.25 }));
      base.position.y = 0.12; g.add(base);

      const coreMat = new THREE.MeshBasicMaterial({ color: 0xffb3d9, transparent: true, opacity: 0.92, blending: THREE.AdditiveBlending });
      const core = new THREE.Mesh(nodeCoreGeo, coreMat);
      core.position.y = 0.48; g.add(core);

      const beamMat = new THREE.MeshBasicMaterial({ color: 0xfff0b8, transparent: true, opacity: 0.14, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, depthWrite: false });
      const beam = new THREE.Mesh(nodeBeamGeo, beamMat);
      beam.position.y = 2.05; beam.rotation.x = Math.PI; g.add(beam);

      scene.add(g);
      neonNodes.push({ core, coreMat, beamMat, idx: i });
    }

    const count = 72;
    const positions = new Float32Array(count * 3);
    particleMeta = [];
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 6.5 + Math.random() * 6.8;
      const y = -0.5 + Math.random() * 4.8;
      positions[i * 3] = Math.cos(a) * r;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = Math.sin(a) * r;
      particleMeta.push({ a, r, y, speed: 0.35 + Math.random() * 0.75, spin: (Math.random() < 0.5 ? 1 : -1) * (0.12 + Math.random() * 0.22) });
    }
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    particleMat = new THREE.PointsMaterial({
      color: 0xfff0b8, size: 0.19, transparent: true, opacity: 0.75,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    particlePoints = new THREE.Points(pGeo, particleMat);
    scene.add(particlePoints);
  }

  function init() {
    if (initialized || failed) return initialized;
    if (!window.THREE) return false;
    origCanvas = document.getElementById("wheelCanvas");
    if (!origCanvas) return false;
    holderEl = origCanvas.parentElement;
    if (!holderEl) return false;

    try {
      THREE = window.THREE;
      tmpColA = new THREE.Color(); tmpColB = new THREE.Color();
      tmpColCurA = new THREE.Color(0x2ee6a6); tmpColCurB = new THREE.Color(0xffe066);
      tmpColWhite = new THREE.Color(0xffffff);

      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.24;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;

      webglCanvas = renderer.domElement;
      webglCanvas.id = "wheelCanvas3D";
      webglCanvas.style.display = "block";
      webglCanvas.style.width = "100%";
      webglCanvas.style.height = "100%";
      webglCanvas.style.borderRadius = "16px";
      webglCanvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault(); failed = true;
        if (origCanvas) origCanvas.style.display = "block";
        webglCanvas.style.display = "none";
      });
      holderEl.appendChild(webglCanvas);
      origCanvas.style.display = "none";

      scene = new THREE.Scene();
      scene.fog = new THREE.FogExp2(0x050b0a, 0.017);
      camera = new THREE.PerspectiveCamera(43, 1, 0.2, 160);

      buildStudioEnv();

      arenaDomeMat = new THREE.MeshBasicMaterial({ map: makeDomeTexture(), side: THREE.BackSide, depthWrite: false });
      scene.add(new THREE.Mesh(new THREE.SphereGeometry(58, 32, 20), arenaDomeMat));

      const floorDisc = new THREE.Mesh(
        new THREE.CircleGeometry(40, 64),
        new THREE.MeshStandardMaterial({ color: 0x06100e, metalness: 0.65, roughness: 0.24, envMapIntensity: 1.35 })
      );
      floorDisc.rotation.x = -Math.PI / 2; floorDisc.position.y = -0.82; floorDisc.receiveShadow = true;
      scene.add(floorDisc);

      const cabShadow = new THREE.Mesh(
        new THREE.PlaneGeometry((R_CAB_OUTER + 1.5) * 2, (R_CAB_OUTER + 1.5) * 2),
        new THREE.MeshBasicMaterial({ map: makeContactShadowTexture(), transparent: true, opacity: 0.86, depthWrite: false })
      );
      cabShadow.rotation.x = -Math.PI / 2; cabShadow.position.y = -0.79;
      scene.add(cabShadow);

      buildNeonFloorArena();

      const pillarGeo = new THREE.CylinderGeometry(0.28, 0.36, 13, 12);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2 + Math.PI / 8, r = 14.2;
        const mat = new THREE.MeshStandardMaterial({ color: 0x141d20, emissive: 0x22c58b, emissiveIntensity: 0.55, metalness: 0.78, roughness: 0.22 });
        const p = new THREE.Mesh(pillarGeo, mat);
        p.position.set(Math.cos(a) * r, 5.2, Math.sin(a) * r);
        scene.add(p); pillars.push(mat);
      }

      scene.add(new THREE.HemisphereLight(0xeaf8ff, 0x261d14, 0.68));
      const keyLight = new THREE.DirectionalLight(0xfff6e5, 2.45);
      keyLight.position.set(6, 18, 9); keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      const sc = 7.6;
      keyLight.shadow.camera.left = -sc; keyLight.shadow.camera.right = sc; keyLight.shadow.camera.top = sc; keyLight.shadow.camera.bottom = -sc;
      keyLight.shadow.radius = 2.8; keyLight.shadow.bias = -0.0005;
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0x9bd8ff, 0.95);
      rimLight.position.set(-11, 9, -8); scene.add(rimLight);

      bounceLight = new THREE.PointLight(0x2a6652, 1.5, 16, 1.5); bounceLight.position.set(0, -0.35, 0); scene.add(bounceLight);
      centerLight = new THREE.PointLight(0x99ffdd, 2.2, 18, 1.4); centerLight.position.set(0, 3.6, 0); scene.add(centerLight);
      hitLight = new THREE.PointLight(0xffffff, 0.0, 5.8, 1.6); hitLight.position.set(0, 1.2, 0); scene.add(hitLight);

      const trackTex = makeTrackTexture();
      outerWallMat = new THREE.MeshStandardMaterial({ color: 0x2e2117, metalness: 0.34, roughness: 0.36, envMapIntensity: 1.25 });
      bezelMat = new THREE.MeshPhysicalMaterial({ color: 0xe2bc66, metalness: 0.88, roughness: 0.18, clearcoat: 0.65, envMapIntensity: 1.85 });

      const baseDisk = new THREE.Mesh(new THREE.CylinderGeometry(R_CAB_OUTER + 0.16, R_CAB_OUTER + 0.28, 0.76, 72), outerWallMat);
      baseDisk.position.y = -0.39; baseDisk.castShadow = true; baseDisk.receiveShadow = true; scene.add(baseDisk);

      outerTrackMat = new THREE.MeshPhysicalMaterial({ color: 0x154032, map: trackTex, metalness: 0.38, roughness: 0.32, clearcoat: 0.70, clearcoatRoughness: 0.14, envMapIntensity: 1.45 });
      const outerTrack = new THREE.Mesh(new THREE.RingGeometry(R_MID_WALL - 0.02, R_OUTER_WALL + 0.02, 72, 1), outerTrackMat);
      outerTrack.rotation.x = -Math.PI / 2; outerTrack.receiveShadow = true; scene.add(outerTrack);

      outerFlowMatA = new THREE.MeshBasicMaterial({
        map: makeTrackNeonFlowTexture(true, false), color: 0x2ee6a6,
        transparent: true, opacity: 0.42, blending: THREE.AdditiveBlending, depthWrite: false,
      });
      outerFlowMeshA = new THREE.Mesh(new THREE.RingGeometry(R_MID_WALL + 0.02, R_OUTER_WALL - 0.02, 72), outerFlowMatA);
      outerFlowMeshA.rotation.x = -Math.PI / 2; outerFlowMeshA.position.y = 0.007; scene.add(outerFlowMeshA);

      outerFlowMatB = new THREE.MeshBasicMaterial({
        map: makeTrackNeonFlowTexture(true, true), color: 0xffe066,
        transparent: true, opacity: 0.28, blending: THREE.AdditiveBlending, depthWrite: false,
      });
      outerFlowMeshB = new THREE.Mesh(new THREE.RingGeometry(R_MID_WALL + 0.02, R_OUTER_WALL - 0.02, 72), outerFlowMatB);
      outerFlowMeshB.rotation.x = -Math.PI / 2; outerFlowMeshB.position.y = 0.009; scene.add(outerFlowMeshB);

      const outerGutterWall = new THREE.Mesh(
        new THREE.CylinderGeometry(R_OUTER_WALL, R_OUTER_WALL, 0.68, 72, 1, true),
        new THREE.MeshStandardMaterial({ color: 0xb29052, metalness: 0.84, roughness: 0.20, envMapIntensity: 1.6, side: THREE.DoubleSide })
      );
      outerGutterWall.position.y = 0.34; scene.add(outerGutterWall);

      const outerTopCap = new THREE.Mesh(new THREE.RingGeometry(R_OUTER_WALL, R_CAB_OUTER + 0.14, 72), outerWallMat);
      outerTopCap.rotation.x = -Math.PI / 2; outerTopCap.position.y = 0.68; outerTopCap.receiveShadow = true; scene.add(outerTopCap);

      const outerGoldRim = new THREE.Mesh(new THREE.TorusGeometry(R_CAB_OUTER + 0.1, 0.16, 16, 72), bezelMat);
      outerGoldRim.rotation.x = Math.PI / 2; outerGoldRim.position.y = 0.69; outerGoldRim.castShadow = true; scene.add(outerGoldRim);

      const outerInnerRim = new THREE.Mesh(new THREE.TorusGeometry(R_OUTER_WALL, 0.06, 10, 72), bezelMat);
      outerInnerRim.rotation.x = Math.PI / 2; outerInnerRim.position.y = 0.69; scene.add(outerInnerRim);

      const ledGeo = new THREE.SphereGeometry(0.115, 10, 10);
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2;
        const m = new THREE.Mesh(ledGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffe38a, emissiveIntensity: 1.6, roughness: 0.15, metalness: 0.1 }));
        m.position.set(Math.cos(a) * (R_CAB_OUTER - 0.04), 0.79, Math.sin(a) * (R_CAB_OUTER - 0.04));
        scene.add(m); ledMeshes.push(m);
      }

      const midWallOut = new THREE.Mesh(new THREE.CylinderGeometry(R_MID_WALL, R_MID_WALL, 0.56, 64, 1, true), new THREE.MeshStandardMaterial({ color: 0x826c47, metalness: 0.82, roughness: 0.24, side: THREE.DoubleSide }));
      midWallOut.position.y = 0.28; scene.add(midWallOut);

      const midWallIn = new THREE.Mesh(new THREE.CylinderGeometry(R_INNER_WALL, R_INNER_WALL, 0.56, 64, 1, true), new THREE.MeshStandardMaterial({ color: 0x6e5b8e, metalness: 0.78, roughness: 0.24, side: THREE.DoubleSide }));
      midWallIn.position.y = 0.28; scene.add(midWallIn);

      midCapMat = new THREE.MeshStandardMaterial({ color: 0x1f332c, metalness: 0.56, roughness: 0.28, envMapIntensity: 1.3 });
      const midTopCap = new THREE.Mesh(new THREE.RingGeometry(R_INNER_WALL, R_MID_WALL, 64), midCapMat);
      midTopCap.rotation.x = -Math.PI / 2; midTopCap.position.y = 0.56; midTopCap.receiveShadow = true; scene.add(midTopCap);

      midNeonMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x45d39d, emissiveIntensity: 1.75, roughness: 0.15, metalness: 0.4 });
      const midNeon = new THREE.Mesh(new THREE.TorusGeometry((R_INNER_WALL + R_MID_WALL) / 2, 0.068, 12, 64), midNeonMat);
      midNeon.rotation.x = Math.PI / 2; midNeon.position.y = 0.58; scene.add(midNeon);

      innerFloorMat = new THREE.MeshPhysicalMaterial({ color: 0x0b1814, map: trackTex, metalness: 0.42, roughness: 0.30, clearcoat: 0.68, envMapIntensity: 1.4 });
      const innerFloor = new THREE.Mesh(new THREE.CircleGeometry(R_INNER_WALL + 0.02, 64), innerFloorMat);
      innerFloor.rotation.x = -Math.PI / 2; innerFloor.receiveShadow = true; scene.add(innerFloor);

      innerFlowMatA = new THREE.MeshBasicMaterial({
        map: makeTrackNeonFlowTexture(false, false), color: 0x66ffd6,
        transparent: true, opacity: 0.24, blending: THREE.AdditiveBlending, depthWrite: false,
      });
      innerFlowMeshA = new THREE.Mesh(new THREE.RingGeometry(R_HUB * 1.04, R_INNER_WALL - 0.02, 64), innerFlowMatA);
      innerFlowMeshA.rotation.x = -Math.PI / 2; innerFlowMeshA.position.y = 0.007; scene.add(innerFlowMeshA);

      innerFlowMatB = new THREE.MeshBasicMaterial({
        map: makeTrackNeonFlowTexture(false, true), color: 0xd980fa,
        transparent: true, opacity: 0.16, blending: THREE.AdditiveBlending, depthWrite: false,
      });
      innerFlowMeshB = new THREE.Mesh(new THREE.RingGeometry(R_HUB * 1.04, R_INNER_WALL - 0.02, 64), innerFlowMatB);
      innerFlowMeshB.rotation.x = -Math.PI / 2; innerFlowMeshB.position.y = 0.009; scene.add(innerFlowMeshB);

      innerShutter = new THREE.Mesh(
        new THREE.CircleGeometry(R_INNER_WALL - 0.02, 64),
        new THREE.MeshPhysicalMaterial({ color: 0x050d0b, transparent: true, opacity: 0.52, roughness: 0.10, metalness: 0.22, clearcoat: 0.9, depthWrite: false })
      );
      innerShutter.rotation.x = -Math.PI / 2; innerShutter.position.y = 0.44; scene.add(innerShutter);

      outerDimMat = new THREE.MeshBasicMaterial({
        color: 0x020406, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false,
      });
      outerDimMesh = new THREE.Mesh(new THREE.RingGeometry(R_INNER_WALL + 0.08, 36, 72), outerDimMat);
      outerDimMesh.rotation.x = -Math.PI / 2;
      outerDimMesh.position.y = 0.59;
      outerDimMesh.visible = false;
      scene.add(outerDimMesh);

      const hubBase = new THREE.Mesh(new THREE.CylinderGeometry(R_HUB, R_HUB * 1.16, 0.34, 28), bezelMat);
      hubBase.position.y = 0.17; hubBase.castShadow = true; hubBase.receiveShadow = true; scene.add(hubBase);

      hubDomeMat = new THREE.MeshPhysicalMaterial({ color: 0xf6c453, metalness: 0.74, roughness: 0.12, clearcoat: 1.0, clearcoatRoughness: 0.04, envMapIntensity: 1.9, emissive: 0x6b4b00, emissiveIntensity: 0.35 });
      const hubDome = new THREE.Mesh(new THREE.SphereGeometry(R_HUB * 0.92, 28, 18, 0, Math.PI * 2, 0, Math.PI * 0.55), hubDomeMat);
      hubDome.position.y = 0.32; hubDome.castShadow = true; scene.add(hubDome);

      hubEmblemMesh = new THREE.Mesh(new THREE.CircleGeometry(R_HUB * 0.72, 24), new THREE.MeshBasicMaterial({ map: getPocketTexture({ bg: "rgba(0,0,0,0)", label: "🌻", noGloss: true }), transparent: true }));
      hubEmblemMesh.rotation.x = -Math.PI * 0.42; hubEmblemMesh.position.set(0, 0.85, 0.08); scene.add(hubEmblemMesh);

      outerGateMat = new THREE.MeshBasicMaterial({ color: 0xf6c453, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false });
      const outerGate = new THREE.Mesh(new THREE.RingGeometry(R_OUTER_POCKET * 1.12, R_OUTER_POCKET * 1.44, 28), outerGateMat);
      outerGate.rotation.x = -Math.PI / 2; outerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_OUTER_RING, 0.012, Math.sin(COLLECTION_ANGLE) * R_OUTER_RING); scene.add(outerGate);

      innerGateMat = new THREE.MeshBasicMaterial({ color: 0xffe066, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
      const innerGate = new THREE.Mesh(new THREE.RingGeometry(R_INNER_POCKET * 1.10, R_INNER_POCKET * 1.42, 28), innerGateMat);
      innerGate.rotation.x = -Math.PI / 2; innerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_INNER_RING, 0.012, Math.sin(COLLECTION_ANGLE) * R_INNER_RING); scene.add(innerGate);

      for (let i = 0; i < 20; i++) { const u = createPocketUnit(R_OUTER_POCKET); scene.add(u.group); outerPockets.push(u); }
      for (let i = 0; i < 8; i++) { const u = createPocketUnit(R_INNER_POCKET); u.group.visible = false; scene.add(u.group); innerPockets.push(u); }

      const sharedBallGeo = new THREE.SphereGeometry(R_BALL, 28, 28);
      const sharedBallMat = new THREE.MeshPhysicalMaterial({ color: 0xf8fbff, metalness: 0.94, roughness: 0.05, clearcoat: 1.0, clearcoatRoughness: 0.02, reflectivity: 1.0, envMapIntensity: 2.1 });
      const sharedShadowGeo = new THREE.CircleGeometry(R_BALL * 1.12, 18);
      const sharedShadowMat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.50, depthWrite: false });
      ballUnits = [];
      for (let i = 0; i < 8; i++) {
        const bm = new THREE.Mesh(sharedBallGeo, sharedBallMat);
        bm.castShadow = true; bm.visible = false; scene.add(bm);
        const bs = new THREE.Mesh(sharedShadowGeo, sharedShadowMat);
        bs.rotation.x = -Math.PI / 2; bs.position.y = 0.022; bs.visible = false; scene.add(bs);
        ballUnits.push({ mesh: bm, shadow: bs });
      }
      ballMesh = ballUnits[0].mesh;
      ballContactShadow = ballUnits[0].shadow;

      const trailGeo = new THREE.SphereGeometry(R_BALL * 0.72, 10, 10);
      for (let i = 0; i < 14; i++) {
        const tm = new THREE.Mesh(trailGeo, new THREE.MeshBasicMaterial({ color: 0xfff3c4, transparent: true, opacity: 0, depthWrite: false }));
        tm.visible = false; scene.add(tm); trailMeshes.push(tm);
      }

      const rimSparkGeo = new THREE.RingGeometry(R_OUTER_POCKET * 1.15, R_OUTER_POCKET * 1.55, 22);
      for (let i = 0; i < 6; i++) {
        const rm = new THREE.Mesh(rimSparkGeo, new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
        rm.rotation.x = -Math.PI / 2; rm.visible = false; scene.add(rm); rimRingMeshes.push(rm);
      }

      syncSize(); initialized = true; return true;
    } catch (err) {
      failed = true;
      if (webglCanvas && webglCanvas.parentElement) webglCanvas.parentElement.removeChild(webglCanvas);
      if (origCanvas) origCanvas.style.display = "block";
      return false;
    }
  }

  function syncSize() {
    if (!holderEl || !renderer) return;
    const w = Math.max(220, Math.floor(holderEl.clientWidth || 360));
    const h = Math.max(220, Math.floor(holderEl.clientHeight || w));
    if (w !== currentW || h !== currentH) {
      currentW = w; currentH = h;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
  }

  function render(st, towerChoice, ballTrail) {
    if (failed) return false;
    if (!initialized && !init()) return false;
    syncSize();

    const nowMs = performance.now(), tSec = nowMs * 0.001;
    const fastBlink = Math.sin(nowMs * 0.036) > 0, slowPulse = 0.5 + 0.5 * Math.sin(nowMs * 0.0042);
    const outerAngle = st ? st.outerAngle : tSec * 0.35, innerAngle = st ? st.innerAngle : -tSec * 0.5;
    const outerArr = st && st.outerPockets ? st.outerPockets : [], innerArr = st && st.innerPockets ? st.innerPockets : [];
    const hitFlash = st ? st.hitFlash : null;
    const hitFlashes = (st && Array.isArray(st.hitFlashes)) ? st.hitFlashes : (hitFlash ? [hitFlash] : []);

    const isInnerActive = Boolean(st && (
      st.phase === "ROLLING_SPECIAL" || st.phase === "ROLLING_SANSAN_INNER" ||
      st.phase === "ROLLING_REVIVAL_INNER" || st.phase === "ROLLING_JPC_INNER" ||
      st.phase === "INNER_DELAY" || st.phase === "JPC_RESULT" ||
      (st.phase === "COLLECTING" && st.ball && st.ball.mode === "inner")
    ));
    const isRevivalInner = Boolean(st && (st.innerMode === "revival_continue" || st.innerMode === "revival_return") && isInnerActive);
    const isJpcInner = Boolean(st && st.innerMode === "jpc" && isInnerActive);
    const isSansanInner = Boolean(st && st.innerMode === "sansan_continue" && isInnerActive);
    const isSpecialTension = Boolean(st && (st.spTeasing || st.phase === "ROLLING_SPECIAL" || (st.phase === "INNER_DELAY" && st.innerMode === "special")));
    const isExcitingMode = Boolean(hitFlash || isSpecialTension || isSansanInner || isRevivalInner || isJpcInner || (st && (st.outerMode === "sansan" || st.outerMode === "revival" || st.outerMode === "jpc")));

    const themeKey = (st && st.outerMode === "sansan") ? "sansan" : (st && st.outerMode === "revival") ? "revival" : (st && (st.outerMode === "jpc" || isJpcInner)) ? "jpc" : "normal";
    const th = THEMES[themeKey];
    outerTrackMat.color.setHex(th.track); outerWallMat.color.setHex(th.outerWall); bezelMat.color.setHex(th.bezel);
    innerFloorMat.color.setHex(isSansanInner ? 0x452c05 : isRevivalInner ? 0x3b1810 : isInnerActive ? 0x2a1746 : th.innerFloor);
    midCapMat.color.setHex(isSansanInner ? 0x6b470c : isRevivalInner ? 0x542316 : isInnerActive ? 0x3d2260 : th.midCap);
    midNeonMat.emissive.setHex(isSansanInner ? 0xffe066 : isRevivalInner ? 0xff7b3b : isInnerActive ? 0xd980fa : th.midNeon);
    centerLight.color.setHex(th.light); bounceLight.color.setHex(th.bounce);

    if (themeKey === "normal") {
      if (isSpecialTension) {
        tmpColA.setHex(fastBlink ? 0xff66e0 : 0xffe066);
        tmpColB.setHex(fastBlink ? 0x66f5ff : 0xc084fc);
      } else {
        const bc = st ? (st.ballCount || 0) : 0;
        const idx = Math.min(4, Math.floor(Math.max(0, bc - 1) / 10));
        const sc = STAGE_NEON_COLORS[idx];
        tmpColA.setHex(sc.a);
        tmpColB.setHex(sc.b);
      }
    } else {
      tmpColA.setHex(th.neonA);
      tmpColB.setHex(th.neonB);
    }

    const lerpRate = isExcitingMode ? 0.22 : 0.06;
    tmpColCurA.lerp(tmpColA, lerpRate);
    tmpColCurB.lerp(tmpColB, lerpRate);

    const flashMix = hitFlash ? (fastBlink ? 0.24 : 0.06) : (isSpecialTension && fastBlink ? 0.30 : 0);
    const cf = st ? (st.collectFlash || 0) * 0.35 : 0;

    neonGridMat.color.copy(tmpColCurA).lerp(tmpColWhite, flashMix * 0.75);
    neonGridMat.opacity = hitFlash
      ? (fastBlink ? 0.48 : 0.28)
      : isExcitingMode
        ? (0.50 + slowPulse * 0.28 + (fastBlink && isSpecialTension ? 0.16 : 0))
        : (0.36 + slowPulse * 0.16 + cf * 0.25);

    neonGlowFloorMat.color.copy(tmpColCurA).lerp(tmpColWhite, flashMix * 0.5);
    neonGlowFloorMat.opacity = hitFlash ? (fastBlink ? 0.52 : 0.32) : (0.42 + slowPulse * 0.26 + cf * 0.3);

    baseNeonRingMat.color.copy(tmpColCurB).lerp(tmpColWhite, flashMix);
    baseNeonRingMat.opacity = hitFlash ? (fastBlink ? 0.65 : 0.38) : (0.62 + slowPulse * 0.32);

    const ballStageBoost = Math.min(1, (st ? (st.ballCount || 0) : 0) / 50);
    const outerFlowSpd = hitFlash ? 0.055 : isExcitingMode ? 0.028 : (0.008 + ballStageBoost * 0.012);
    if (outerFlowMeshA && outerFlowMeshB) {
      outerFlowMeshA.rotation.z -= outerFlowSpd;
      outerFlowMeshB.rotation.z += outerFlowSpd * 0.68;
      outerFlowMatA.color.copy(tmpColCurA).lerp(tmpColWhite, flashMix * 0.85);
      outerFlowMatB.color.copy(tmpColCurB).lerp(tmpColWhite, flashMix * 0.75);
      const outerHit = Boolean(hitFlash && hitFlash.mode === "outer");
      outerFlowMatA.opacity = outerHit
        ? (fastBlink ? 0.48 : 0.22)
        : isExcitingMode
          ? (0.46 + slowPulse * 0.28 + cf * 0.28)
          : (0.28 + ballStageBoost * 0.18 + slowPulse * 0.14 + cf * 0.32);
      outerFlowMatB.opacity = outerHit
        ? (fastBlink ? 0.42 : 0.18)
        : isExcitingMode
          ? (0.34 + (1 - slowPulse) * 0.24 + cf * 0.24)
          : (0.16 + ballStageBoost * 0.12 + (1 - slowPulse) * 0.12 + cf * 0.22);
    }
    if (innerFlowMeshA && innerFlowMeshB) {
      const innerFlowSpd = hitFlash ? 0.072 : isInnerActive ? 0.036 : 0.009;
      innerFlowMeshA.rotation.z += innerFlowSpd;
      innerFlowMeshB.rotation.z -= innerFlowSpd * 0.75;
      innerFlowMatA.color.copy(isInnerActive ? tmpColCurB : tmpColCurA).lerp(tmpColWhite, flashMix * 0.85);
      innerFlowMatB.color.copy(isInnerActive ? tmpColCurA : tmpColCurB).lerp(tmpColWhite, flashMix * 0.75);
      const innerHit = Boolean(hitFlash && hitFlash.mode === "inner");
      innerFlowMatA.opacity = innerHit
        ? (fastBlink ? 0.50 : 0.24)
        : isInnerActive
          ? (0.58 + slowPulse * 0.30 + cf * 0.25)
          : (0.14 + slowPulse * 0.08);
      innerFlowMatB.opacity = innerHit
        ? (fastBlink ? 0.44 : 0.20)
        : isInnerActive
          ? (0.42 + (1 - slowPulse) * 0.26 + cf * 0.20)
          : (0.08 + (1 - slowPulse) * 0.06);
    }

    const arcSpeed = isExcitingMode ? 0.022 : 0.006;
    innerArcGroup.rotation.y += arcSpeed;
    outerArcGroup.rotation.y -= arcSpeed * 0.72;
    innerArcMat.color.copy(tmpColCurA).lerp(tmpColWhite, flashMix);
    outerArcMat.color.copy(tmpColCurB).lerp(tmpColWhite, flashMix * 0.8);
    innerArcMat.opacity = hitFlash ? (fastBlink ? 0.58 : 0.32) : (0.55 + slowPulse * 0.28);
    outerArcMat.opacity = hitFlash ? (fastBlink ? 0.52 : 0.28) : (0.40 + (1 - slowPulse) * 0.25);

    for (let i = 0; i < radialLines.length; i++) {
      const rl = radialLines[i];
      const wave = 0.5 + 0.5 * Math.sin(tSec * (isExcitingMode ? 9.5 : 3.2) - i * 0.75);
      rl.mat.color.copy(i % 2 === 0 ? tmpColCurA : tmpColCurB).lerp(tmpColWhite, flashMix);
      rl.mat.opacity = hitFlash
        ? (fastBlink ? 0.46 : 0.20)
        : (0.14 + wave * (isExcitingMode ? 0.58 : 0.28) + cf * 0.35);
    }

    const pulseSpeed = hitFlash ? 0.026 : isExcitingMode ? 0.015 : 0.0065;
    for (let i = 0; i < pulseRings.length; i++) {
      const pr = pulseRings[i];
      pr.phase = (pr.phase + pulseSpeed) % 1;
      const rScale = 6.2 + pr.phase * 8.6;
      pr.mesh.scale.set(rScale, rScale, 1);
      pr.mat.color.copy(i === 0 ? tmpColCurA : tmpColCurB).lerp(tmpColWhite, flashMix * 0.7);
      const fade = Math.sin(pr.phase * Math.PI);
      pr.mat.opacity = fade * (hitFlash ? 0.45 : isExcitingMode ? 0.58 : 0.32);
    }

    for (let i = 0; i < neonNodes.length; i++) {
      const nd = neonNodes[i];
      nd.core.rotation.y = tSec * (isExcitingMode ? 3.5 : 1.4) + i;
      nd.core.rotation.x = tSec * 0.9;
      nd.core.position.y = 0.48 + Math.sin(tSec * 2.5 + i) * 0.08;
      const pulse = 0.5 + 0.5 * Math.sin(tSec * (isExcitingMode ? 10 : 3.0) + i * 0.9);
      nd.coreMat.color.copy(i % 2 === 0 ? tmpColCurA : tmpColCurB).lerp(tmpColWhite, flashMix);
      nd.beamMat.color.copy(nd.coreMat.color);
      nd.beamMat.opacity = hitFlash ? (fastBlink ? 0.22 : 0.10) : (0.08 + pulse * (isExcitingMode ? 0.24 : 0.12));
    }

    if (particlePoints) {
      const posAttr = particlePoints.geometry.getAttribute("position");
      const arr = posAttr.array;
      const pMult = hitFlash ? 2.6 : isExcitingMode ? 1.75 : 1.0;
      for (let i = 0; i < particleMeta.length; i++) {
        const pm = particleMeta[i];
        pm.y += 0.014 * pm.speed * pMult;
        pm.a += 0.004 * pm.spin * pMult;
        if (pm.y > 4.6) pm.y = -0.5;
        arr[i * 3] = Math.cos(pm.a) * pm.r;
        arr[i * 3 + 1] = pm.y;
        arr[i * 3 + 2] = Math.sin(pm.a) * pm.r;
      }
      posAttr.needsUpdate = true;
      particleMat.color.copy(tmpColCurB).lerp(tmpColWhite, flashMix);
      particleMat.opacity = hitFlash ? (fastBlink ? 0.60 : 0.36) : (0.52 + slowPulse * 0.32);
    }

    pillars.forEach((pMat, idx) => {
      pMat.emissive.copy(tmpColCurA).lerp(tmpColWhite, flashMix * 0.6);
      pMat.emissiveIntensity = hitFlash ? (fastBlink ? 0.90 : 0.35) : (0.38 + 0.38 * Math.sin(tSec * 2.2 + idx * 0.8));
    });

    for (let i = 0; i < ledMeshes.length; i++) {
      const m = ledMeshes[i].material;
      const chase = 0.5 + 0.5 * Math.sin(tSec * (hitFlash ? 16 : 4.2) - i * 0.65);
      m.emissive.setHex(th.led);
      m.emissiveIntensity = hitFlash ? (fastBlink ? 1.65 : 0.55) : 0.72 + chase * 1.5;
    }

    hubDomeMat.color.setHex(isSansanInner ? 0xffbe0b : isRevivalInner ? 0xff793f : isJpcInner ? 0xffd46b : isInnerActive ? 0xf6c453 : 0x575240);
    hubDomeMat.emissive.setHex(isSansanInner ? 0xa86400 : isRevivalInner ? 0x992600 : isInnerActive ? 0x6b3fa0 : 0x1a1710);
    const hubTex = getPocketTexture({ bg: "rgba(0,0,0,0)", label: isSansanInner ? "🌻" : isRevivalInner ? "🔥" : isJpcInner ? "👑" : isInnerActive ? "🌈" : "🌻", noGloss: true });
    if (hubEmblemMesh.material.map !== hubTex) { hubEmblemMesh.material.map = hubTex; hubEmblemMesh.material.needsUpdate = true; }

    outerGateMat.color.setHex(cf > 0.1 ? 0xfff0b8 : 0xf6c453);
    outerGateMat.opacity = Math.min(0.68, 0.30 + cf * 0.45 + slowPulse * 0.10);
    innerGateMat.opacity = isInnerActive ? Math.min(0.72, 0.38 + cf * 0.40 + slowPulse * 0.12) : 0.0;

    const targetShutter = isInnerActive ? 0.0 : 0.52;
    innerShutter.material.opacity += (targetShutter - innerShutter.material.opacity) * 0.12;
    innerShutter.visible = innerShutter.material.opacity > 0.02;

    const targetOuterDim = isInnerActive ? 0.78 : 0.0;
    outerDimLevel += (targetOuterDim - outerDimLevel) * 0.045;
    if (outerDimMat && outerDimMesh) {
      outerDimMat.opacity = outerDimLevel;
      outerDimMesh.visible = outerDimLevel > 0.01;
    }

    const jpcReachNums = new Set();
    const jpcRainbowNums = new Set();
    if (st && st.outerMode === "jpc" && st.jpc && st.jpc.stations) {
      for (const s of st.jpc.stations) {
        if ((Number(s.count) || 0) >= 3) jpcRainbowNums.add(Number(s.num));
        else if (s.count === 2) jpcReachNums.add(Number(s.num));
      }
    }

    let activeHitPos = null;
    if (hitFlash) { const hitKey = `${hitFlash.mode}:${hitFlash.index}`; if (hitKey !== lastHitKey) { lastHitKey = hitKey; shakePower = 0.22; } }
    else lastHitKey = "";

    for (let i = 0; i < outerPockets.length; i++) {
      const u = outerPockets[i];
      if (i >= outerArr.length) { u.group.visible = false; continue; }
      u.group.visible = true;
      const key = outerArr[i], a = outerAngle + (i / outerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_OUTER_RING, pz = Math.sin(a) * R_OUTER_RING;
      const isHit = hitFlashes.some((hf) => hf.mode === "outer" && hf.index === i);
      let isJpcReach = false, isJpcRainbow = false, stNum = 0, spec, isSelectedTower = false;
      if (PAIR_MAP[key]) { spec = { kind: "split", suits: PAIR_MAP[key].suits }; isSelectedTower = key === towerChoice; }
      else if (key === "rev_ok") spec = { bg: "#e67e22", label: "🔥" };
      else if (key === "ss_p10") spec = { bg: "#15803d", label: "+10%" };
      else if (key === "ss_p50") spec = { bg: "#b45309", label: "+50%" };
      else if (key === "rev_ng") spec = { bg: "#3d3533", label: "🍂" };
      else if (key.startsWith("st_")) {
        stNum = parseInt(key.slice(3), 10) || 0;
        isJpcRainbow = jpcRainbowNums.has(stNum);
        isJpcReach = !isJpcRainbow && jpcReachNums.has(stNum);
        spec = isJpcRainbow
          ? { kind: "jpc_rainbow", label: String(stNum) }
          : { bg: isJpcReach ? "#d97706" : (stNum % 2 === 0 ? "#3c40c6" : "#575fcf"), label: String(stNum), isNum: true };
      } else {
        const info = SUIT_INFO[key] || SUIT_INFO.sun;
        const safeOut = key === "out" && st && !st.outActive;
        spec = { bg: safeOut ? "#2d4c3b" : info.color, label: safeOut ? "🌱" : info.emoji };
        isSelectedTower = key === towerChoice;
      }
      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) { u.discMat.map = tex; u.discMat.needsUpdate = true; }
      u.group.position.set(px, isHit ? (fastBlink ? 0.085 : 0.03) : ((isJpcReach || isJpcRainbow) ? slowPulse * 0.035 : 0), pz);

      if (isJpcRainbow) {
        const hue = ((nowMs * 0.00032) + (stNum * 0.085)) % 1.0;
        const rimHue = (hue + 0.30) % 1.0;
        const haloHue = (hue + 0.58) % 1.0;
        u.discMat.color.setHSL(hue, 0.94, 0.58);
        u.discMat.emissive.setHSL(hue, 1.0, 0.44);
        u.discMat.emissiveIntensity = isHit ? (fastBlink ? 0.95 : 0.48) : 0.56;
        u.rimMat.color.setHSL(rimHue, 1.0, 0.72);
        u.rimMat.emissive.setHSL(rimHue, 1.0, 0.52);
        u.rimMat.emissiveIntensity = isHit ? (fastBlink ? 1.50 : 0.75) : (0.85 + slowPulse * 0.45);
        u.haloMat.color.setHSL(haloHue, 1.0, 0.65);
        u.haloMat.opacity = isHit ? (fastBlink ? 0.76 : 0.36) : (0.34 + slowPulse * 0.34);
        if (isHit) activeHitPos = { x: px, z: pz };
      } else {
        u.discMat.color.setHex(0xffffff);
        if (isHit) { u.discMat.emissive.setHex(fastBlink ? 0xfff3b0 : 0xffe066); u.discMat.emissiveIntensity = fastBlink ? 0.18 : 0.05; u.rimMat.color.setHex(0xfff3c4); u.rimMat.emissive.setHex(fastBlink ? 0xfff0a8 : 0xffd46b); u.rimMat.emissiveIntensity = fastBlink ? 0.42 : 0.14; u.haloMat.color.setHex(0xfff0b8); u.haloMat.opacity = fastBlink ? 0.22 : 0.06; activeHitPos = { x: px, z: pz }; }
        else if (isJpcReach) { u.discMat.emissive.setHex(0xffe066); u.discMat.emissiveIntensity = slowPulse * 0.5; u.rimMat.color.setHex(0xfff3b0); u.rimMat.emissive.setHex(0xffbe0b); u.rimMat.emissiveIntensity = 0.5 + slowPulse * 1.1; u.haloMat.color.setHex(0xffe066); u.haloMat.opacity = 0.2 + slowPulse * 0.55; }
        else if (isSelectedTower) { u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0; u.rimMat.color.setHex(0xfff3b0); u.rimMat.emissive.setHex(0xf6c453); u.rimMat.emissiveIntensity = 0.55 + slowPulse * 0.35; u.haloMat.color.setHex(0xf6c453); u.haloMat.opacity = 0.16 + slowPulse * 0.18; }
        else { u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0; u.rimMat.color.setHex(0xebd7a0); u.rimMat.emissive.setHex(0x000000); u.rimMat.emissiveIntensity = 0; u.haloMat.opacity = 0; }
      }
    }

    const isJpcInnerMode = Boolean(st && st.innerMode === "jpc");
    for (let i = 0; i < innerPockets.length; i++) {
      const u = innerPockets[i];
      if (i >= innerArr.length) { u.group.visible = false; continue; }
      u.group.visible = true;
      const item = innerArr[i], a = innerAngle + (i / innerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_INNER_RING, pz = Math.sin(a) * R_INNER_RING;
      const isHit = Boolean(hitFlash && hitFlash.mode === "inner" && hitFlash.index === i);
      const isSpTease = Boolean(st && st.spTeasing && st.innerMode === "special" && i === innerArr.length - 1);

      let spec;
      const stNoInner = isJpcInnerMode ? (Number(item.stationNum) || 0) : 0;
      const isJpUpSlot = isJpcInnerMode && Boolean(item.isJpUp);
      if (isJpcInnerMode && stNoInner > 0) {
        spec = { kind: "jpc_st", bg: item.color || "#2980b9", label: String(stNoInner) };
      } else if (isJpUpSlot) {
        const nextMult = Math.max(1, Math.floor(Number(st.jpc && st.jpc.jpMult) || 1)) + 1;
        spec = { kind: "jpc_up", mult: nextMult };
      } else if (item.suits && item.suits.length === 2) {
        spec = { kind: "split", suits: item.suits };
      } else {
        spec = { bg: (isSpTease && fastBlink) ? "#fff3b0" : (item.color || "#555"), label: item.emoji || "", fg: (isSpTease && fastBlink) ? "#1b1404" : "#ffffff" };
      }

      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) { u.discMat.map = tex; u.discMat.needsUpdate = true; }
      const pScale = isJpcInnerMode ? 1.18 : 1.0;
      u.group.scale.set(pScale, 1.0, pScale);
      u.group.position.set(px, (isHit || isSpTease) && fastBlink ? 0.08 : 0.0, pz);

      if (isHit || isSpTease) {
        u.discMat.emissive.setHex(fastBlink ? 0xfff3b0 : 0xffe066); u.discMat.emissiveIntensity = fastBlink ? 0.24 : 0.06;
        u.rimMat.color.setHex(0xfff3c4); u.rimMat.emissive.setHex(fastBlink ? 0xfff0a8 : 0xffe066); u.rimMat.emissiveIntensity = fastBlink ? 0.48 : 0.16;
        u.haloMat.color.setHex(0xfff0b8); u.haloMat.opacity = fastBlink ? 0.26 : 0.08;
        if (isHit) activeHitPos = { x: px, z: pz };
      } else if (isJpUpSlot) {
        u.discMat.emissive.setHex(0xd97706); u.discMat.emissiveIntensity = 0.12 + slowPulse * 0.18;
        u.rimMat.color.setHex(0xfef08a); u.rimMat.emissive.setHex(0xf59e0b); u.rimMat.emissiveIntensity = 0.45 + slowPulse * 0.55;
        u.haloMat.color.setHex(0xfde047); u.haloMat.opacity = 0.18 + slowPulse * 0.26;
      } else {
        u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0;
        u.rimMat.color.setHex(isJpcInnerMode && stNoInner > 0 ? 0xffffff : 0xebd7a0);
        u.rimMat.emissive.setHex(0x000000); u.rimMat.emissiveIntensity = 0;
        u.haloMat.opacity = 0;
      }
    }

    if (activeHitPos) { hitLight.position.set(activeHitPos.x, 1.15, activeHitPos.z); hitLight.intensity = fastBlink ? 0.85 : 0.28; }
    else hitLight.intensity = 0;

    const activeBalls3d = (st && Array.isArray(st.balls) && st.balls.length > 0)
      ? st.balls
      : (st && st.ball && st.ball.active ? [st.ball] : []);
    for (let i = 0; i < ballUnits.length; i++) {
      const bu = ballUnits[i];
      const b = activeBalls3d[i];
      if (b && b.active) {
        bu.mesh.visible = true;
        const bx = to3dX(b.x), bz = to3dZ(b.y);
        const by = b.locked ? R_BALL * 0.66 + (hitFlash && fastBlink ? 0.08 : 0.0) : R_BALL + 0.025 + Math.abs(Math.sin(tSec * 14 + i)) * 0.015;
        bu.mesh.position.set(bx, by, bz);
        bu.mesh.rotation.set(tSec * 6.5 + i, tSec * 4.2 + i, 0);

        bu.shadow.visible = true;
        bu.shadow.position.set(bx + 0.06, 0.022, bz + 0.07);
        const shadowScale = b.locked ? 0.85 : 1.06;
        bu.shadow.scale.set(shadowScale, shadowScale, 1);
      } else {
        bu.mesh.visible = false;
        bu.shadow.visible = false;
      }
    }

    const trail = Array.isArray(ballTrail) ? ballTrail : [];
    for (let i = 0; i < trailMeshes.length; i++) {
      const tm = trailMeshes[i];
      if (st && st.ball && st.ball.active && !st.ball.locked && i < trail.length) {
        const pt = trail[i], ratio = (i + 1) / trail.length;
        tm.visible = true; tm.position.set(to3dX(pt.x), R_BALL * 0.9, to3dZ(pt.y));
        const sc = 0.35 + ratio * 0.65; tm.scale.set(sc, sc, sc); tm.material.opacity = ratio * 0.36;
      } else tm.visible = false;
    }

    const flashes = (st && st.rimFlashes) ? st.rimFlashes : [];
    for (let i = 0; i < rimRingMeshes.length; i++) {
      const rm = rimRingMeshes[i];
      if (i < flashes.length) {
        const f = flashes[i]; rm.visible = true; rm.position.set(to3dX(f.x), 0.14, to3dZ(f.y));
        const sc = 0.9 + (1 - f.alpha) * 0.95; rm.scale.set(sc, sc, 1); rm.material.opacity = Math.max(0, f.alpha * 0.40);
      } else rm.visible = false;
    }

    const aspect = currentW && currentH ? currentW / currentH : 1;
    const clampedAspect = Math.max(0.60, Math.min(1.12, aspect));
    const outerTargetDist = Math.max(14.3, 15.55 / clampedAspect);
    const innerTargetDist = Math.max(7.2, 8.0 / clampedAspect);
    const targetDist = isInnerActive ? innerTargetDist : outerTargetDist;

    curCamDist += (targetDist - curCamDist) * 0.085;
    const targetSwayX = isInnerActive ? Math.sin(tSec * 0.55) * 0.15 : Math.sin(tSec * 0.38) * 0.22;
    curCamX += (targetSwayX - curCamX) * 0.05;
    shakePower *= 0.86;
    const sx = shakePower > 0.004 ? (Math.random() - 0.5) * shakePower : 0;
    const sy = shakePower > 0.004 ? (Math.random() - 0.5) * shakePower : 0;

    camera.position.set(
      curCamX + sx,
      curCamDist * 0.809 + sy,
      curCamDist * 0.588 + camTarget.z
    );
    camera.lookAt(camTarget.x, camTarget.y, camTarget.z);

    renderer.render(scene, camera);
    return true;
  }

  window.Sansan3D = { render };
})();
