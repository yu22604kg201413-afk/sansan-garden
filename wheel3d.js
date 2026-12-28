(() => {
  const SCALE = 0.025;
  const CX = 240;
  const CY = 240;

  // server.js と完全一致する物理座標（3Dスケール換算）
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
    normal:  { track: 0x164232, outerWall: 0x3b2a1c, bezel: 0xd4a64a, innerFloor: 0x0c1713, midCap: 0x263830, midNeon: 0x52c79a, led: 0xffe07d, light: 0x99ffdd },
    sansan:  { track: 0x6b470c, outerWall: 0x4f3307, bezel: 0xffe066, innerFloor: 0x332004, midCap: 0x5c3d0a, midNeon: 0xffe066, led: 0xfff3b0, light: 0xffd266 },
    revival: { track: 0x4a1a14, outerWall: 0x36130e, bezel: 0xff9248, innerFloor: 0x29110c, midCap: 0x4d2318, midNeon: 0xff6b35, led: 0xff8c42, light: 0xff9966 },
    jpc:     { track: 0x281e54, outerWall: 0x1b143b, bezel: 0xe0aaff, innerFloor: 0x221238, midCap: 0x3d1e4a, midNeon: 0xd980fa, led: 0xe0aaff, light: 0xd0aaff },
  };

  const to3dX = (x2d) => (x2d - CX) * SCALE;
  const to3dZ = (y2d) => (y2d - CY) * SCALE;

  let initialized = false;
  let failed = false;
  let THREE = null;
  let renderer = null;
  let scene = null;
  let camera = null;
  let webglCanvas = null;
  let origCanvas = null;
  let holderEl = null;

  let outerTrackMat = null;
  let outerWallMat = null;
  let bezelMat = null;
  let innerFloorMat = null;
  let midCapMat = null;
  let midNeonMat = null;
  let innerShutter = null;
  let centerLight = null;
  let hitLight = null;
  let hubDomeMat = null;
  let hubEmblemMesh = null;
  let outerGateMat = null;
  let innerGateMat = null;

  let ledMeshes = [];
  let outerPockets = [];
  let innerPockets = [];
  let ballMesh = null;
  let trailMeshes = [];
  let rimRingMeshes = [];
  const texCache = new Map();

  let currentSize = 0;
  let curCamDist = 18.5;
  let curCamX = 0;
  let shakePower = 0;
  let lastHitKey = "";
  const camTarget = { x: 0, y: 0, z: 0 };

  function makeDiscTexture(sig, drawFn, noGloss = false) {
    if (texCache.has(sig)) return texCache.get(sig);
    const c = document.createElement("canvas");
    c.width = 128;
    c.height = 128;
    const g = c.getContext("2d");
    g.clearRect(0, 0, 128, 128);
    drawFn(g, 128);

    if (!noGloss) {
      // ガラスボタン風の艶ハイライト
      const gloss = g.createRadialGradient(44, 38, 4, 64, 64, 64);
      gloss.addColorStop(0, "rgba(255,255,255,0.42)");
      gloss.addColorStop(0.35, "rgba(255,255,255,0.08)");
      gloss.addColorStop(1, "rgba(0,0,0,0.22)");
      g.fillStyle = gloss;
      g.fillRect(0, 0, 128, 128);
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    texCache.set(sig, tex);
    return tex;
  }

  function getPocketTexture(spec) {
    if (spec.kind === "split") {
      const s1 = SUIT_INFO[spec.suits[0]] || SUIT_INFO.sun;
      const s2 = SUIT_INFO[spec.suits[1]] || SUIT_INFO.drop;
      return makeDiscTexture(`split:${spec.suits[0]}_${spec.suits[1]}`, (g, S) => {
        g.fillStyle = s1.color;
        g.fillRect(0, 0, S / 2, S);
        g.fillStyle = s2.color;
        g.fillRect(S / 2, 0, S / 2, S);
        g.strokeStyle = "rgba(255,255,255,0.9)";
        g.lineWidth = 4;
        g.beginPath();
        g.moveTo(S / 2, 0);
        g.lineTo(S / 2, S);
        g.stroke();
        g.font = '46px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif';
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillStyle = "#fff";
        g.fillText(s1.emoji, S * 0.27, S * 0.52);
        g.fillText(s2.emoji, S * 0.73, S * 0.52);
      });
    }
    const sig = `solid:${spec.bg}:${spec.label}:${spec.fg || "#fff"}:${spec.isNum ? 1 : 0}:${spec.noGloss ? 1 : 0}`;
    return makeDiscTexture(sig, (g, S) => {
      if (spec.bg && spec.bg !== "rgba(0,0,0,0)") {
        g.fillStyle = spec.bg;
        g.fillRect(0, 0, S, S);
      }
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.shadowColor = "rgba(0,0,0,0.65)";
      g.shadowBlur = 6;
      const len = (spec.label || "").length;
      const px = spec.isNum ? 66 : len <= 2 ? 58 : len <= 3 ? 42 : len <= 4 ? 33 : 27;
      g.font = `${spec.isNum || len >= 3 ? "900 " : ""}${px}px "Segoe UI","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;
      g.fillStyle = spec.fg || "#ffffff";
      g.fillText(spec.label || "", S / 2, S * 0.52);
    }, Boolean(spec.noGloss));
  }

  function makeTrackTexture() {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#d8d8d8";
    g.fillRect(0, 0, 512, 512);

    // 放射状のヘアライン金属光沢
    for (let i = 0; i < 180; i++) {
      const a = (i / 180) * Math.PI * 2;
      g.strokeStyle = i % 2 === 0 ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(256, 256);
      g.lineTo(256 + Math.cos(a) * 260, 256 + Math.sin(a) * 260);
      g.stroke();
    }

    // 同心円の精密加工グルーブ
    [138, 165, 195, 222, 245].forEach((r) => {
      g.strokeStyle = "rgba(255,255,255,0.22)";
      g.lineWidth = 2.5;
      g.beginPath();
      g.arc(256, 256, r, 0, Math.PI * 2);
      g.stroke();
    });

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function buildStudioEnv() {
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      envScene.background = new THREE.Color(0x101815);
      const tempGeos = [];
      const tempMats = [];

      const addPanel = (color, pos, look, w, h) => {
        const geo = new THREE.PlaneGeometry(w, h);
        const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
        tempGeos.push(geo);
        tempMats.push(mat);
        const m = new THREE.Mesh(geo, mat);
        m.position.set(pos[0], pos[1], pos[2]);
        m.lookAt(look[0], look[1], look[2]);
        envScene.add(m);
      };

      addPanel(0xfff6dd, [0, 12, 4], [0, 0, 0], 18, 10);
      addPanel(0x99e0ff, [-11, 7, -4], [0, 0, 0], 12, 8);
      addPanel(0xffd080, [11, 6, 5], [0, 0, 0], 10, 7);
      addPanel(0xffe0ff, [0, 5, -12], [0, 0, 0], 14, 6);

      const rt = pmrem.fromScene(envScene, 0.04);
      scene.environment = rt.texture;
      tempGeos.forEach((geo) => geo.dispose());
      tempMats.forEach((mat) => mat.dispose());
      pmrem.dispose();
    } catch (e) {}
  }

  function createPocketUnit(radius) {
    const group = new THREE.Group();

    const well = new THREE.Mesh(
      new THREE.CylinderGeometry(radius * 0.99, radius * 0.88, 0.06, 28),
      new THREE.MeshStandardMaterial({ color: 0x090b0c, metalness: 0.4, roughness: 0.75 })
    );
    well.position.y = 0.02;
    group.add(well);

    const discMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.12,
      roughness: 0.32,
      emissive: 0x000000,
      emissiveIntensity: 0.0,
    });
    const disc = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.93, 28), discMat);
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.056;
    disc.receiveShadow = true;
    group.add(disc);

    const rimMat = new THREE.MeshStandardMaterial({
      color: 0xe6e6e6,
      metalness: 0.86,
      roughness: 0.22,
      emissive: 0x000000,
      emissiveIntensity: 0.0,
    });
    const rim = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.0, radius * 0.13, 12, 28), rimMat);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.072;
    group.add(rim);

    const haloMat = new THREE.MeshBasicMaterial({
      color: 0xfff3b0,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const halo = new THREE.Mesh(new THREE.RingGeometry(radius * 1.04, radius * 1.38, 28), haloMat);
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.025;
    group.add(halo);

    return { group, discMat, rimMat, haloMat };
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
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.14;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFShadowMap;

      webglCanvas = renderer.domElement;
      webglCanvas.id = "wheelCanvas3D";
      webglCanvas.style.display = "block";
      webglCanvas.style.maxWidth = "100%";
      webglCanvas.style.maxHeight = "100%";
      webglCanvas.style.aspectRatio = "1 / 1";
      webglCanvas.style.borderRadius = "14px";
      webglCanvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        failed = true;
        if (origCanvas) origCanvas.style.display = "block";
        webglCanvas.style.display = "none";
      });

      holderEl.appendChild(webglCanvas);
      origCanvas.style.display = "none";

      scene = new THREE.Scene();
      camera = new THREE.PerspectiveCamera(42, 1, 0.2, 120);

      buildStudioEnv();

      // ライティング
      scene.add(new THREE.HemisphereLight(0xdff5ff, 0x261d14, 0.55));
      const keyLight = new THREE.DirectionalLight(0xfff5e0, 2.25);
      keyLight.position.set(6, 18, 9);
      keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(1024, 1024);
      keyLight.shadow.camera.near = 4;
      keyLight.shadow.camera.far = 38;
      const sc = 7.5;
      keyLight.shadow.camera.left = -sc;
      keyLight.shadow.camera.right = sc;
      keyLight.shadow.camera.top = sc;
      keyLight.shadow.camera.bottom = -sc;
      keyLight.shadow.radius = 3;
      keyLight.shadow.bias = -0.0005;
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0x88ccff, 0.72);
      rimLight.position.set(-10, 10, -8);
      scene.add(rimLight);

      centerLight = new THREE.PointLight(0x99ffdd, 1.8, 16, 1.5);
      centerLight.position.set(0, 3.2, 0);
      scene.add(centerLight);

      hitLight = new THREE.PointLight(0xffffff, 0.0, 4.5, 1.8);
      hitLight.position.set(0, 1.1, 0);
      scene.add(hitLight);

      // キャビネット本体
      const trackTex = makeTrackTexture();
      outerWallMat = new THREE.MeshStandardMaterial({ color: 0x3b2a1c, metalness: 0.25, roughness: 0.48 });
      bezelMat = new THREE.MeshStandardMaterial({ color: 0xd4a64a, metalness: 0.88, roughness: 0.22 });

      const baseDisk = new THREE.Mesh(
        new THREE.CylinderGeometry(R_CAB_OUTER + 0.16, R_CAB_OUTER + 0.28, 0.76, 72),
        outerWallMat
      );
      baseDisk.position.y = -0.39;
      scene.add(baseDisk);

      // 外周トラックの皿
      outerTrackMat = new THREE.MeshStandardMaterial({
        color: 0x164232,
        map: trackTex,
        metalness: 0.36,
        roughness: 0.42,
      });
      const outerTrack = new THREE.Mesh(new THREE.RingGeometry(R_MID_WALL - 0.02, R_OUTER_WALL + 0.02, 72, 1), outerTrackMat);
      outerTrack.rotation.x = -Math.PI / 2;
      outerTrack.position.y = 0.0;
      outerTrack.receiveShadow = true;
      scene.add(outerTrack);

      // 外周の立ち上がり壁（内側・上端）
      const outerGutterWall = new THREE.Mesh(
        new THREE.CylinderGeometry(R_OUTER_WALL, R_OUTER_WALL, 0.68, 72, 1, true),
        new THREE.MeshStandardMaterial({ color: 0x8f7443, metalness: 0.72, roughness: 0.28, side: THREE.DoubleSide })
      );
      outerGutterWall.position.y = 0.34;
      scene.add(outerGutterWall);

      const outerTopCap = new THREE.Mesh(
        new THREE.RingGeometry(R_OUTER_WALL, R_CAB_OUTER + 0.14, 72),
        outerWallMat
      );
      outerTopCap.rotation.x = -Math.PI / 2;
      outerTopCap.position.y = 0.68;
      scene.add(outerTopCap);

      const outerGoldRim = new THREE.Mesh(new THREE.TorusGeometry(R_CAB_OUTER + 0.1, 0.16, 18, 72), bezelMat);
      outerGoldRim.rotation.x = Math.PI / 2;
      outerGoldRim.position.y = 0.69;
      scene.add(outerGoldRim);

      const outerInnerRim = new THREE.Mesh(new THREE.TorusGeometry(R_OUTER_WALL, 0.06, 12, 72), bezelMat);
      outerInnerRim.rotation.x = Math.PI / 2;
      outerInnerRim.position.y = 0.69;
      scene.add(outerInnerRim);

      // 外周ベゼルの20個LEDマーキー電球
      const ledGeo = new THREE.SphereGeometry(0.11, 12, 12);
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2;
        const m = new THREE.Mesh(
          ledGeo,
          new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffe07d, emissiveIntensity: 1.5, roughness: 0.2, metalness: 0.1 })
        );
        m.position.set(Math.cos(a) * (R_CAB_OUTER - 0.04), 0.79, Math.sin(a) * (R_CAB_OUTER - 0.04));
        scene.add(m);
        ledMeshes.push(m);
      }

      // 中央仕切り壁（外周と内周の境界）
      const midWallOut = new THREE.Mesh(
        new THREE.CylinderGeometry(R_MID_WALL, R_MID_WALL, 0.56, 64, 1, true),
        new THREE.MeshStandardMaterial({ color: 0x6e5b3e, metalness: 0.72, roughness: 0.3, side: THREE.DoubleSide })
      );
      midWallOut.position.y = 0.28;
      scene.add(midWallOut);

      const midWallIn = new THREE.Mesh(
        new THREE.CylinderGeometry(R_INNER_WALL, R_INNER_WALL, 0.56, 64, 1, true),
        new THREE.MeshStandardMaterial({ color: 0x5c4b75, metalness: 0.68, roughness: 0.28, side: THREE.DoubleSide })
      );
      midWallIn.position.y = 0.28;
      scene.add(midWallIn);

      midCapMat = new THREE.MeshStandardMaterial({ color: 0x263830, metalness: 0.5, roughness: 0.35 });
      const midTopCap = new THREE.Mesh(new THREE.RingGeometry(R_INNER_WALL, R_MID_WALL, 64), midCapMat);
      midTopCap.rotation.x = -Math.PI / 2;
      midTopCap.position.y = 0.56;
      scene.add(midTopCap);

      midNeonMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x52c79a, emissiveIntensity: 1.6, roughness: 0.2, metalness: 0.4 });
      const midNeon = new THREE.Mesh(new THREE.TorusGeometry((R_INNER_WALL + R_MID_WALL) / 2, 0.065, 14, 64), midNeonMat);
      midNeon.rotation.x = Math.PI / 2;
      midNeon.position.y = 0.58;
      scene.add(midNeon);

      // 内周フロア
      innerFloorMat = new THREE.MeshStandardMaterial({ color: 0x0c1713, map: trackTex, metalness: 0.38, roughness: 0.4 });
      const innerFloor = new THREE.Mesh(new THREE.CircleGeometry(R_INNER_WALL + 0.02, 64), innerFloorMat);
      innerFloor.rotation.x = -Math.PI / 2;
      innerFloor.position.y = 0.0;
      innerFloor.receiveShadow = true;
      scene.add(innerFloor);

      // 内周待機中のダークガラスシャッター
      innerShutter = new THREE.Mesh(
        new THREE.CircleGeometry(R_INNER_WALL - 0.02, 64),
        new THREE.MeshPhysicalMaterial({ color: 0x030806, transparent: true, opacity: 0.58, roughness: 0.12, metalness: 0.2, depthWrite: false })
      );
      innerShutter.rotation.x = -Math.PI / 2;
      innerShutter.position.y = 0.44;
      scene.add(innerShutter);

      // センターハブドーム
      const hubBase = new THREE.Mesh(
        new THREE.CylinderGeometry(R_HUB, R_HUB * 1.16, 0.34, 32),
        bezelMat
      );
      hubBase.position.y = 0.17;
      hubBase.castShadow = true;
      scene.add(hubBase);

      hubDomeMat = new THREE.MeshPhysicalMaterial({
        color: 0xf6c453, metalness: 0.65, roughness: 0.15, clearcoat: 1.0, clearcoatRoughness: 0.06,
        emissive: 0x6b4b00, emissiveIntensity: 0.35,
      });
      const hubDome = new THREE.Mesh(new THREE.SphereGeometry(R_HUB * 0.92, 32, 20, 0, Math.PI * 2, 0, Math.PI * 0.55), hubDomeMat);
      hubDome.position.y = 0.32;
      hubDome.castShadow = true;
      scene.add(hubDome);

      hubEmblemMesh = new THREE.Mesh(
        new THREE.CircleGeometry(R_HUB * 0.72, 28),
        new THREE.MeshBasicMaterial({ map: getPocketTexture({ bg: "rgba(0,0,0,0)", label: "🌻", noGloss: true }), transparent: true })
      );
      hubEmblemMesh.rotation.x = -Math.PI * 0.42;
      hubEmblemMesh.position.set(0, 0.85, 0.08);
      scene.add(hubEmblemMesh);

      // 回収ゲート発光リング（6時方向 = COLLECTION_ANGLE）
      outerGateMat = new THREE.MeshBasicMaterial({ color: 0xf6c453, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false });
      const outerGate = new THREE.Mesh(new THREE.RingGeometry(R_OUTER_POCKET * 1.12, R_OUTER_POCKET * 1.44, 32), outerGateMat);
      outerGate.rotation.x = -Math.PI / 2;
      outerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_OUTER_RING, 0.015, Math.sin(COLLECTION_ANGLE) * R_OUTER_RING);
      scene.add(outerGate);

      innerGateMat = new THREE.MeshBasicMaterial({ color: 0xffe066, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
      const innerGate = new THREE.Mesh(new THREE.RingGeometry(R_INNER_POCKET * 1.10, R_INNER_POCKET * 1.42, 32), innerGateMat);
      innerGate.rotation.x = -Math.PI / 2;
      innerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_INNER_RING, 0.015, Math.sin(COLLECTION_ANGLE) * R_INNER_RING);
      scene.add(innerGate);

      // 外周20ポケットプール
      for (let i = 0; i < 20; i++) {
        const unit = createPocketUnit(R_OUTER_POCKET);
        scene.add(unit.group);
        outerPockets.push(unit);
      }
      // 内周最大8ポケットプール
      for (let i = 0; i < 8; i++) {
        const unit = createPocketUnit(R_INNER_POCKET);
        unit.group.visible = false;
        scene.add(unit.group);
        innerPockets.push(unit);
      }

      // 鏡面クロームの3D鉄球
      ballMesh = new THREE.Mesh(
        new THREE.SphereGeometry(R_BALL, 32, 32),
        new THREE.MeshPhysicalMaterial({
          color: 0xf4f8ff,
          metalness: 0.96,
          roughness: 0.07,
          clearcoat: 1.0,
          clearcoatRoughness: 0.04,
          envMapIntensity: 1.6,
        })
      );
      ballMesh.castShadow = true;
      ballMesh.visible = false;
      scene.add(ballMesh);

      // 3D光跡トレイルプール
      const trailGeo = new THREE.SphereGeometry(R_BALL * 0.72, 12, 12);
      for (let i = 0; i < 14; i++) {
        const tm = new THREE.Mesh(
          trailGeo,
          new THREE.MeshBasicMaterial({ color: 0xfff3c4, transparent: true, opacity: 0, depthWrite: false })
        );
        tm.visible = false;
        scene.add(tm);
        trailMeshes.push(tm);
      }

      // リップ弾きスパークリングプール
      const rimSparkGeo = new THREE.RingGeometry(R_OUTER_POCKET * 1.15, R_OUTER_POCKET * 1.55, 24);
      for (let i = 0; i < 6; i++) {
        const rm = new THREE.Mesh(
          rimSparkGeo,
          new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false })
        );
        rm.rotation.x = -Math.PI / 2;
        rm.visible = false;
        scene.add(rm);
        rimRingMeshes.push(rm);
      }

      syncSize();
      initialized = true;
      return true;
    } catch (err) {
      console.warn("⚠️ Three.js 初期化エラー（2Dフォールバック）:", err);
      failed = true;
      if (webglCanvas && webglCanvas.parentElement) webglCanvas.parentElement.removeChild(webglCanvas);
      if (origCanvas) origCanvas.style.display = "block";
      return false;
    }
  }

  function syncSize() {
    if (!holderEl || !renderer) return;
    const w = holderEl.clientWidth || 360;
    const h = holderEl.clientHeight || w;
    const size = Math.max(220, Math.floor(Math.min(w, h > 60 ? h : w)));
    if (size !== currentSize) {
      currentSize = size;
      renderer.setSize(size, size, false);
      webglCanvas.style.width = size + "px";
      webglCanvas.style.height = size + "px";
      camera.aspect = 1;
      camera.updateProjectionMatrix();
    }
  }

  function render(st, towerChoice, ballTrail) {
    if (failed) return false;
    if (!initialized && !init()) return false;

    syncSize();
    const nowMs = performance.now();
    const tSec = nowMs * 0.001;
    const fastBlink = Math.sin(nowMs * 0.036) > 0;
    const slowPulse = 0.5 + 0.5 * Math.sin(nowMs * 0.0042);

    const outerAngle = st ? st.outerAngle : tSec * 0.35;
    const innerAngle = st ? st.innerAngle : -tSec * 0.5;
    const outerArr = st && st.outerPockets ? st.outerPockets : [];
    const innerArr = st && st.innerPockets ? st.innerPockets : [];
    const hitFlash = st ? st.hitFlash : null;

    const isInnerActive = Boolean(st && (
      st.phase === "ROLLING_SPECIAL" || st.phase === "ROLLING_SANSAN_INNER" ||
      st.phase === "ROLLING_REVIVAL_INNER" || st.phase === "ROLLING_JPC_INNER" ||
      st.phase === "INNER_DELAY" || st.phase === "JPC_RESULT" ||
      (st.phase === "COLLECTING" && st.ball && st.ball.mode === "inner")
    ));
    const isRevivalInner = Boolean(st && (st.innerMode === "revival_continue" || st.innerMode === "revival_return") && isInnerActive);
    const isJpcInner = Boolean(st && st.innerMode === "jpc" && isInnerActive);
    const isSansanInner = Boolean(st && st.innerMode === "sansan_continue" && isInnerActive);

    // テーマ切替
    const themeKey =
      (st && st.outerMode === "sansan") ? "sansan" :
      (st && st.outerMode === "revival") ? "revival" :
      (st && (st.outerMode === "jpc" || isJpcInner)) ? "jpc" : "normal";
    const th = THEMES[themeKey];
    outerTrackMat.color.setHex(th.track);
    outerWallMat.color.setHex(th.outerWall);
    bezelMat.color.setHex(th.bezel);
    innerFloorMat.color.setHex(isSansanInner ? 0x452c05 : isRevivalInner ? 0x3b1810 : isInnerActive ? 0x2a1746 : th.innerFloor);
    midCapMat.color.setHex(isSansanInner ? 0x6b470c : isRevivalInner ? 0x542316 : isInnerActive ? 0x3d2260 : th.midCap);
    midNeonMat.emissive.setHex(isSansanInner ? 0xffe066 : isRevivalInner ? 0xff7b3b : isInnerActive ? 0xd980fa : th.midNeon);
    centerLight.color.setHex(th.light);

    // 外周LEDマーキー追跡点灯
    for (let i = 0; i < ledMeshes.length; i++) {
      const m = ledMeshes[i].material;
      const chase = 0.5 + 0.5 * Math.sin(tSec * (hitFlash ? 16 : 4.2) - i * 0.65);
      m.emissive.setHex(hitFlash && fastBlink ? 0xffffff : th.led);
      m.emissiveIntensity = hitFlash ? (fastBlink ? 3.2 : 0.6) : 0.65 + chase * 1.45;
    }

    // センターハブの色＆エンブレム
    hubDomeMat.color.setHex(isSansanInner ? 0xffbe0b : isRevivalInner ? 0xff793f : isJpcInner ? 0xffd46b : isInnerActive ? 0xf6c453 : 0x575240);
    hubDomeMat.emissive.setHex(isSansanInner ? 0xa86400 : isRevivalInner ? 0x992600 : isInnerActive ? 0x6b3fa0 : 0x1a1710);
    const hubEmoji = isSansanInner ? "🌻" : isRevivalInner ? "🔥" : isJpcInner ? "👑" : isInnerActive ? "🌈" : "🌻";
    const hubTex = getPocketTexture({ bg: "rgba(0,0,0,0)", label: hubEmoji, noGloss: true });
    if (hubEmblemMesh.material.map !== hubTex) {
      hubEmblemMesh.material.map = hubTex;
      hubEmblemMesh.material.needsUpdate = true;
    }

    // 回収ゲート発光
    const cf = st ? (st.collectFlash || 0) : 0;
    outerGateMat.color.setHex(cf > 0.1 ? 0xffffff : 0xf6c453);
    outerGateMat.opacity = 0.35 + cf * 0.65 + slowPulse * 0.12;
    innerGateMat.opacity = isInnerActive ? (0.45 + cf * 0.55 + slowPulse * 0.15) : 0.0;

    // 内周ガラスシャッターフェード
    const targetShutter = isInnerActive ? 0.0 : 0.56;
    innerShutter.material.opacity += (targetShutter - innerShutter.material.opacity) * 0.12;
    innerShutter.visible = innerShutter.material.opacity > 0.02;

    // JPCリーチ判定
    const jpcReachNums = new Set();
    if (st && st.outerMode === "jpc" && st.jpc && st.jpc.stations) {
      for (const s of st.jpc.stations) if (s.count === 2) jpcReachNums.add(s.num);
    }

    let activeHitPos = null;
    if (hitFlash) {
      const hitKey = `${hitFlash.mode}:${hitFlash.index}`;
      if (hitKey !== lastHitKey) {
        lastHitKey = hitKey;
        shakePower = 0.22;
      }
    } else {
      lastHitKey = "";
    }

    // 外周20ポケット更新
    for (let i = 0; i < outerPockets.length; i++) {
      const u = outerPockets[i];
      if (i >= outerArr.length) {
        u.group.visible = false;
        continue;
      }
      u.group.visible = true;
      const key = outerArr[i];
      const a = outerAngle + (i / outerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_OUTER_RING;
      const pz = Math.sin(a) * R_OUTER_RING;
      const isHit = Boolean(hitFlash && hitFlash.mode === "outer" && hitFlash.index === i);
      let isJpcReach = false;
      let spec;
      let isSelectedTower = false;

      if (PAIR_MAP[key]) {
        spec = { kind: "split", suits: PAIR_MAP[key].suits };
        isSelectedTower = key === towerChoice;
      } else if (key === "rev_ok") {
        spec = { bg: "#e67e22", label: "🔥" };
      } else if (key === "rev_ng") {
        spec = { bg: "#3d3533", label: "🍂" };
      } else if (key.startsWith("st_")) {
        const num = parseInt(key.slice(3), 10);
        isJpcReach = jpcReachNums.has(num);
        spec = { bg: isJpcReach ? "#d97706" : (num % 2 === 0 ? "#3c40c6" : "#575fcf"), label: String(num), isNum: true };
      } else {
        const info = SUIT_INFO[key] || SUIT_INFO.sun;
        const safeOut = key === "out" && st && !st.outActive;
        spec = { bg: safeOut ? "#2d4c3b" : info.color, label: safeOut ? "🌱" : info.emoji };
        isSelectedTower = key === towerChoice;
      }

      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) {
        u.discMat.map = tex;
        u.discMat.needsUpdate = true;
      }

      const liftY = isHit ? (fastBlink ? 0.085 : 0.03) : (isJpcReach ? slowPulse * 0.03 : 0);
      u.group.position.set(px, liftY, pz);

      if (isHit) {
        u.discMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066);
        u.discMat.emissiveIntensity = fastBlink ? 1.1 : 0.25;
        u.rimMat.color.setHex(0xfff8cc);
        u.rimMat.emissive.setHex(fastBlink ? 0xffffff : 0xffd46b);
        u.rimMat.emissiveIntensity = fastBlink ? 2.4 : 0.7;
        u.haloMat.color.setHex(0xffffff);
        u.haloMat.opacity = fastBlink ? 0.9 : 0.25;
        activeHitPos = { x: px, z: pz };
      } else if (isJpcReach) {
        u.discMat.emissive.setHex(0xffe066);
        u.discMat.emissiveIntensity = slowPulse * 0.5;
        u.rimMat.color.setHex(0xfff3b0);
        u.rimMat.emissive.setHex(0xffbe0b);
        u.rimMat.emissiveIntensity = 0.5 + slowPulse * 1.1;
        u.haloMat.color.setHex(0xffe066);
        u.haloMat.opacity = 0.2 + slowPulse * 0.55;
      } else if (isSelectedTower) {
        u.discMat.emissive.setHex(0x000000);
        u.discMat.emissiveIntensity = 0;
        u.rimMat.color.setHex(0xfff3b0);
        u.rimMat.emissive.setHex(0xf6c453);
        u.rimMat.emissiveIntensity = 0.55 + slowPulse * 0.35;
        u.haloMat.color.setHex(0xf6c453);
        u.haloMat.opacity = 0.16 + slowPulse * 0.18;
      } else {
        u.discMat.emissive.setHex(0x000000);
        u.discMat.emissiveIntensity = 0;
        u.rimMat.color.setHex(0xd6d6d6);
        u.rimMat.emissive.setHex(0x000000);
        u.rimMat.emissiveIntensity = 0;
        u.haloMat.opacity = 0;
      }
    }

    // 内周7〜8ポケット更新
    for (let i = 0; i < innerPockets.length; i++) {
      const u = innerPockets[i];
      if (i >= innerArr.length) {
        u.group.visible = false;
        continue;
      }
      u.group.visible = true;
      const item = innerArr[i];
      const a = innerAngle + (i / innerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_INNER_RING;
      const pz = Math.sin(a) * R_INNER_RING;
      const isHit = Boolean(hitFlash && hitFlash.mode === "inner" && hitFlash.index === i);
      const isSpTease = Boolean(st && st.spTeasing && st.innerMode === "special" && i === innerArr.length - 1);

      const spec = (item.suits && item.suits.length === 2)
        ? { kind: "split", suits: item.suits }
        : { bg: (isSpTease && fastBlink) ? "#fff3b0" : (item.color || "#555"), label: item.emoji || "", fg: (isSpTease && fastBlink) ? "#1b1404" : "#ffffff" };

      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) {
        u.discMat.map = tex;
        u.discMat.needsUpdate = true;
      }

      u.group.position.set(px, (isHit || isSpTease) && fastBlink ? 0.08 : 0.0, pz);
      if (isHit || isSpTease) {
        u.discMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066);
        u.discMat.emissiveIntensity = fastBlink ? 1.15 : 0.25;
        u.rimMat.color.setHex(0xffffff);
        u.rimMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066);
        u.rimMat.emissiveIntensity = fastBlink ? 2.4 : 0.65;
        u.haloMat.color.setHex(0xffffff);
        u.haloMat.opacity = fastBlink ? 0.92 : 0.25;
        if (isHit) activeHitPos = { x: px, z: pz };
      } else {
        u.discMat.emissive.setHex(0x000000);
        u.discMat.emissiveIntensity = 0;
        u.rimMat.color.setHex(0xe0e0e0);
        u.rimMat.emissive.setHex(0x000000);
        u.rimMat.emissiveIntensity = 0;
        u.haloMat.opacity = 0;
      }
    }

    // ヒット演出用ローカルフラッシュライト
    if (activeHitPos) {
      hitLight.position.set(activeHitPos.x, 1.0, activeHitPos.z);
      hitLight.intensity = fastBlink ? 8.5 : 2.2;
    } else {
      hitLight.intensity = 0;
    }

    // 3D 鉄球更新
    if (st && st.ball && st.ball.active) {
      ballMesh.visible = true;
      const bx = to3dX(st.ball.x);
      const bz = to3dZ(st.ball.y);
      const by = st.ball.locked ? R_BALL * 0.66 + (hitFlash && fastBlink ? 0.08 : 0.0) : R_BALL + 0.025 + Math.abs(Math.sin(tSec * 14)) * 0.015;
      ballMesh.position.set(bx, by, bz);
    } else {
      ballMesh.visible = false;
    }

    // 3D 光跡トレイル
    const trail = Array.isArray(ballTrail) ? ballTrail : [];
    for (let i = 0; i < trailMeshes.length; i++) {
      const tm = trailMeshes[i];
      if (st && st.ball && st.ball.active && !st.ball.locked && i < trail.length) {
        const pt = trail[i];
        const ratio = (i + 1) / trail.length;
        tm.visible = true;
        tm.position.set(to3dX(pt.x), R_BALL * 0.9, to3dZ(pt.y));
        const sc = 0.35 + ratio * 0.65;
        tm.scale.set(sc, sc, sc);
        tm.material.opacity = ratio * 0.36;
      } else {
        tm.visible = false;
      }
    }

    // リップ弾きスパークリング
    const flashes = (st && st.rimFlashes) ? st.rimFlashes : [];
    for (let i = 0; i < rimRingMeshes.length; i++) {
      const rm = rimRingMeshes[i];
      if (i < flashes.length) {
        const f = flashes[i];
        rm.visible = true;
        rm.position.set(to3dX(f.x), 0.14, to3dZ(f.y));
        const sc = 0.9 + (1 - f.alpha) * 0.95;
        rm.scale.set(sc, sc, 1);
        rm.material.opacity = Math.max(0, f.alpha * 0.85);
      } else {
        rm.visible = false;
      }
    }

    // ダイナミック3Dカメラ（外周見下ろし ↔ 内周ドアップズーム＋微揺れ＋ヒットシェイク）
    const targetDist = isInnerActive ? 9.0 : 18.5;
    curCamDist += (targetDist - curCamDist) * 0.085;
    const targetSwayX = isInnerActive ? Math.sin(tSec * 0.55) * 0.18 : Math.sin(tSec * 0.38) * 0.28;
    curCamX += (targetSwayX - curCamX) * 0.05;

    shakePower *= 0.86;
    const sx = shakePower > 0.004 ? (Math.random() - 0.5) * shakePower : 0;
    const sy = shakePower > 0.004 ? (Math.random() - 0.5) * shakePower : 0;

    camera.position.set(curCamX + sx, curCamDist * 0.9063 + sy, curCamDist * 0.4226);
    camera.lookAt(camTarget.x, camTarget.y, camTarget.z);

    renderer.render(scene, camera);
    return true;
  }

  window.Sansan3D = { render };
})();
