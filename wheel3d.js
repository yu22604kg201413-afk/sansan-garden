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
    normal:  { track: 0x13382c, outerWall: 0x2b1f16, bezel: 0xe0ba64, innerFloor: 0x091310, midCap: 0x1d2d27, midNeon: 0x45d39d, led: 0xffe38a, light: 0x8ef5d0, pillar: 0x22c58b, bounce: 0x285c4b },
    sansan:  { track: 0x5c3d0a, outerWall: 0x3b2606, bezel: 0xffe680, innerFloor: 0x281903, midCap: 0x4a3107, midNeon: 0xffe066, led: 0xfff5c0, light: 0xffd266, pillar: 0xf59e0b, bounce: 0x7c5312 },
    revival: { track: 0x431612, outerWall: 0x2b0e0b, bezel: 0xffa666, innerFloor: 0x200c09, midCap: 0x3f1b14, midNeon: 0xff6b35, led: 0xff9654, light: 0xff9966, pillar: 0xef4444, bounce: 0x6e241b },
    jpc:     { track: 0x221949, outerWall: 0x161031, bezel: 0xebc4ff, innerFloor: 0x190d2c, midCap: 0x331842, midNeon: 0xd980fa, led: 0xecd0ff, light: 0xd0aaff, pillar: 0xa855f7, bounce: 0x492a75 },
  };

  const to3dX = (x2d) => (x2d - CX) * SCALE;
  const to3dZ = (y2d) => (y2d - CY) * SCALE;

  let initialized = false, failed = false, THREE = null;
  let renderer = null, scene = null, camera = null, webglCanvas = null, origCanvas = null, holderEl = null;

  let outerTrackMat = null, outerWallMat = null, bezelMat = null, innerFloorMat = null;
  let midCapMat = null, midNeonMat = null, innerShutter = null, centerLight = null, bounceLight = null, hitLight = null;
  let hubDomeMat = null, hubEmblemMesh = null, outerGateMat = null, innerGateMat = null;
  let floorGrid = null, arenaDomeMat = null, contactShadowMat = null, pillars = [];

  let ledMeshes = [], outerPockets = [], innerPockets = [], ballMesh = null, ballContactShadow = null, trailMeshes = [], rimRingMeshes = [];
  const texCache = new Map();

  let currentSize = 0, curCamDist = 18.5, curCamX = 0, shakePower = 0, lastHitKey = "";
  const camTarget = { x: 0, y: 0, z: 0 };

  function makeDiscTexture(sig, drawFn, noGloss = false) {
    if (texCache.has(sig)) return texCache.get(sig);
    const c = document.createElement("canvas");
    c.width = 128; c.height = 128;
    const g = c.getContext("2d");
    g.clearRect(0, 0, 128, 128);
    drawFn(g, 128);
    if (!noGloss) {
      const gloss = g.createRadialGradient(42, 34, 3, 64, 64, 66);
      gloss.addColorStop(0, "rgba(255,255,255,0.52)");
      gloss.addColorStop(0.35, "rgba(255,255,255,0.10)");
      gloss.addColorStop(1, "rgba(0,0,0,0.28)");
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
        g.fillStyle = s1.color; g.fillRect(0, 0, S / 2, S);
        g.fillStyle = s2.color; g.fillRect(S / 2, 0, S / 2, S);
        g.strokeStyle = "rgba(255,255,255,0.92)"; g.lineWidth = 4;
        g.beginPath(); g.moveTo(S / 2, 0); g.lineTo(S / 2, S); g.stroke();
        g.font = '46px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif';
        g.textAlign = "center"; g.textBaseline = "middle"; g.fillStyle = "#fff";
        g.fillText(s1.emoji, S * 0.27, S * 0.52);
        g.fillText(s2.emoji, S * 0.73, S * 0.52);
      });
    }
    const sig = `solid:${spec.bg}:${spec.label}:${spec.fg || "#fff"}:${spec.isNum ? 1 : 0}:${spec.noGloss ? 1 : 0}`;
    return makeDiscTexture(sig, (g, S) => {
      if (spec.bg && spec.bg !== "rgba(0,0,0,0)") { g.fillStyle = spec.bg; g.fillRect(0, 0, S, S); }
      g.textAlign = "center"; g.textBaseline = "middle";
      g.shadowColor = "rgba(0,0,0,0.65)"; g.shadowBlur = 6;
      const len = (spec.label || "").length;
      const px = spec.isNum ? 66 : len <= 2 ? 58 : len <= 3 ? 42 : len <= 4 ? 33 : 27;
      g.font = `${spec.isNum || len >= 3 ? "900 " : ""}${px}px "Segoe UI","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;
      g.fillStyle = spec.fg || "#ffffff";
      g.fillText(spec.label || "", S / 2, S * 0.52);
    }, Boolean(spec.noGloss));
  }

  function makeTrackTexture() {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 512;
    const g = c.getContext("2d");
    g.fillStyle = "#dcdcdc"; g.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 220; i++) {
      const a = (i / 220) * Math.PI * 2;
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

  function makeContactShadowTexture() {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    const g = c.getContext("2d");
    const rad = g.createRadialGradient(128, 128, 62, 128, 128, 128);
    rad.addColorStop(0.0, "rgba(0,0,0,0.0)");
    rad.addColorStop(0.62, "rgba(0,0,0,0.42)");
    rad.addColorStop(0.86, "rgba(0,0,0,0.72)");
    rad.addColorStop(1.0, "rgba(0,0,0,0.0)");
    g.fillStyle = rad;
    g.fillRect(0, 0, 256, 256);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeDomeTexture() {
    const c = document.createElement("canvas");
    c.width = 512; c.height = 256;
    const g = c.getContext("2d");
    const grad = g.createLinearGradient(0, 0, 0, 256);
    grad.addColorStop(0, "#04070b");
    grad.addColorStop(0.55, "#0d221d");
    grad.addColorStop(1, "#030508");
    g.fillStyle = grad; g.fillRect(0, 0, 512, 256);
    for (let i = 0; i < 110; i++) {
      const x = (i * 73) % 512, y = (i * 41) % 210, r = 0.8 + (i % 3) * 0.7;
      g.fillStyle = i % 4 === 0 ? "rgba(255,224,130,0.52)" : "rgba(180,245,220,0.28)";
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
      envScene.background = new THREE.Color(0x09100e);
      const tempGeos = [], tempMats = [];
      const addPanel = (color, pos, look, w, h) => {
        const geo = new THREE.PlaneGeometry(w, h);
        const mat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
        tempGeos.push(geo); tempMats.push(mat);
        const m = new THREE.Mesh(geo, mat);
        m.position.set(pos[0], pos[1], pos[2]); m.lookAt(look[0], look[1], look[2]);
        envScene.add(m);
      };
      // カジノ天井＆周囲の反射ストリップ（鉄球・真鍮に映り込む）
      addPanel(0xfff8e6, [0, 14, 5], [0, 0, 0], 22, 8);
      addPanel(0x7fe8ff, [-14, 7, -5], [0, 0, 0], 14, 7);
      addPanel(0xffd278, [14, 6, 6], [0, 0, 0], 12, 7);
      addPanel(0xe5a8ff, [0, 6, -15], [0, 0, 0], 18, 6);
      addPanel(0x52f2c0, [0, 3, 15], [0, 0, 0], 16, 4);

      const ringGeo = new THREE.TorusGeometry(11, 0.35, 10, 48);
      const ringMat = new THREE.MeshBasicMaterial({ color: 0xffe49e });
      tempGeos.push(ringGeo); tempMats.push(ringMat);
      const haloRing = new THREE.Mesh(ringGeo, ringMat);
      haloRing.rotation.x = Math.PI / 2;
      haloRing.position.y = 9.5;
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
      new THREE.CylinderGeometry(radius * 0.99, radius * 0.88, 0.06, 28),
      new THREE.MeshStandardMaterial({ color: 0x07090b, metalness: 0.55, roughness: 0.65 })
    );
    well.position.y = 0.02; well.receiveShadow = true; group.add(well);

    const discMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff, metalness: 0.18, roughness: 0.24, clearcoat: 0.72, clearcoatRoughness: 0.14,
      envMapIntensity: 1.35, emissive: 0x000000, emissiveIntensity: 0.0,
    });
    const disc = new THREE.Mesh(new THREE.CircleGeometry(radius * 0.93, 28), discMat);
    disc.rotation.x = -Math.PI / 2; disc.position.y = 0.056; disc.receiveShadow = true; group.add(disc);

    const rimMat = new THREE.MeshPhysicalMaterial({
      color: 0xead69e, metalness: 0.94, roughness: 0.16, clearcoat: 0.5,
      envMapIntensity: 1.85, emissive: 0x000000, emissiveIntensity: 0.0,
    });
    const rim = new THREE.Mesh(new THREE.TorusGeometry(radius * 1.0, radius * 0.13, 12, 28), rimMat);
    rim.rotation.x = Math.PI / 2; rim.position.y = 0.072; rim.castShadow = true; rim.receiveShadow = true; group.add(rim);

    const haloMat = new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
    const halo = new THREE.Mesh(new THREE.RingGeometry(radius * 1.04, radius * 1.38, 28), haloMat);
    halo.rotation.x = -Math.PI / 2; halo.position.y = 0.025; group.add(halo);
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
      renderer.toneMappingExposure = 1.22;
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
        e.preventDefault(); failed = true;
        if (origCanvas) origCanvas.style.display = "block";
        webglCanvas.style.display = "none";
      });
      holderEl.appendChild(webglCanvas);
      origCanvas.style.display = "none";

      scene = new THREE.Scene();
      scene.fog = new THREE.FogExp2(0x060c0b, 0.016);
      camera = new THREE.PerspectiveCamera(50, 1, 0.2, 160);

      buildStudioEnv();

      arenaDomeMat = new THREE.MeshBasicMaterial({ map: makeDomeTexture(), side: THREE.BackSide, depthWrite: false });
      scene.add(new THREE.Mesh(new THREE.SphereGeometry(56, 36, 24), arenaDomeMat));

      floorGrid = new THREE.GridHelper(68, 34, 0xd8b25e, 0x1b3a30);
      floorGrid.position.y = -0.78;
      floorGrid.material.transparent = true;
      floorGrid.material.opacity = 0.34;
      scene.add(floorGrid);

      // 鏡面反射に近い床面＋筐体直下のコンタクトシャドウ
      const floorDisc = new THREE.Mesh(
        new THREE.CircleGeometry(38, 64),
        new THREE.MeshPhysicalMaterial({ color: 0x07100e, metalness: 0.78, roughness: 0.22, clearcoat: 0.65, reflectivity: 0.9 })
      );
      floorDisc.rotation.x = -Math.PI / 2; floorDisc.position.y = -0.82; floorDisc.receiveShadow = true;
      scene.add(floorDisc);

      contactShadowMat = new THREE.MeshBasicMaterial({ map: makeContactShadowTexture(), transparent: true, opacity: 0.85, depthWrite: false });
      const cabShadow = new THREE.Mesh(new THREE.PlaneGeometry((R_CAB_OUTER + 1.4) * 2, (R_CAB_OUTER + 1.4) * 2), contactShadowMat);
      cabShadow.rotation.x = -Math.PI / 2; cabShadow.position.y = -0.75;
      scene.add(cabShadow);

      const pillarGeo = new THREE.CylinderGeometry(0.28, 0.36, 12, 12);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
        const r = 15.5;
        const mat = new THREE.MeshPhysicalMaterial({ color: 0x12181a, emissive: 0x22c58b, emissiveIntensity: 0.45, metalness: 0.85, roughness: 0.18, clearcoat: 0.8 });
        const p = new THREE.Mesh(pillarGeo, mat);
        p.position.set(Math.cos(a) * r, 4.8, Math.sin(a) * r);
        scene.add(p);
        pillars.push(mat);
      }

      scene.add(new THREE.HemisphereLight(0xe6f8ff, 0x221912, 0.58));
      const keyLight = new THREE.DirectionalLight(0xfff5e0, 2.45);
      keyLight.position.set(6, 18, 9); keyLight.castShadow = true;
      keyLight.shadow.mapSize.set(2048, 2048);
      const sc = 7.6;
      keyLight.shadow.camera.left = -sc; keyLight.shadow.camera.right = sc; keyLight.shadow.camera.top = sc; keyLight.shadow.camera.bottom = -sc;
      keyLight.shadow.radius = 2.8; keyLight.shadow.bias = -0.0004;
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0x9bd8ff, 0.92);
      rimLight.position.set(-11, 9, -8); scene.add(rimLight);

      bounceLight = new THREE.PointLight(0x285c4b, 1.4, 14, 1.6); bounceLight.position.set(0, -0.4, 0); scene.add(bounceLight);
      centerLight = new THREE.PointLight(0x99ffdd, 2.1, 18, 1.4); centerLight.position.set(0, 3.6, 0); scene.add(centerLight);
      hitLight = new THREE.PointLight(0xffffff, 0.0, 5.5, 1.6); hitLight.position.set(0, 1.2, 0); scene.add(hitLight);

      const trackTex = makeTrackTexture();
      outerWallMat = new THREE.MeshPhysicalMaterial({ color: 0x2b1f16, metalness: 0.42, roughness: 0.34, clearcoat: 0.45 });
      bezelMat = new THREE.MeshPhysicalMaterial({ color: 0xe0ba64, metalness: 0.94, roughness: 0.16, clearcoat: 0.65, envMapIntensity: 1.9 });

      const baseDisk = new THREE.Mesh(new THREE.CylinderGeometry(R_CAB_OUTER + 0.16, R_CAB_OUTER + 0.28, 0.76, 72), outerWallMat);
      baseDisk.position.y = -0.39; baseDisk.castShadow = true; baseDisk.receiveShadow = true; scene.add(baseDisk);

      outerTrackMat = new THREE.MeshPhysicalMaterial({ color: 0x13382c, map: trackTex, metalness: 0.52, roughness: 0.26, clearcoat: 0.78, clearcoatRoughness: 0.12, envMapIntensity: 1.45 });
      const outerTrack = new THREE.Mesh(new THREE.RingGeometry(R_MID_WALL - 0.02, R_OUTER_WALL + 0.02, 72, 1), outerTrackMat);
      outerTrack.rotation.x = -Math.PI / 2; outerTrack.receiveShadow = true; scene.add(outerTrack);

      const outerGutterWall = new THREE.Mesh(
        new THREE.CylinderGeometry(R_OUTER_WALL, R_OUTER_WALL, 0.68, 72, 1, true),
        new THREE.MeshPhysicalMaterial({ color: 0xa6874e, metalness: 0.88, roughness: 0.18, clearcoat: 0.5, side: THREE.DoubleSide })
      );
      outerGutterWall.position.y = 0.34; scene.add(outerGutterWall);

      const outerTopCap = new THREE.Mesh(new THREE.RingGeometry(R_OUTER_WALL, R_CAB_OUTER + 0.14, 72), outerWallMat);
      outerTopCap.rotation.x = -Math.PI / 2; outerTopCap.position.y = 0.68; outerTopCap.receiveShadow = true; scene.add(outerTopCap);

      const outerGoldRim = new THREE.Mesh(new THREE.TorusGeometry(R_CAB_OUTER + 0.1, 0.16, 18, 72), bezelMat);
      outerGoldRim.rotation.x = Math.PI / 2; outerGoldRim.position.y = 0.69; outerGoldRim.castShadow = true; scene.add(outerGoldRim);

      const outerInnerRim = new THREE.Mesh(new THREE.TorusGeometry(R_OUTER_WALL, 0.06, 12, 72), bezelMat);
      outerInnerRim.rotation.x = Math.PI / 2; outerInnerRim.position.y = 0.69; scene.add(outerInnerRim);

      const ledGeo = new THREE.SphereGeometry(0.115, 12, 12);
      for (let i = 0; i < 20; i++) {
        const a = (i / 20) * Math.PI * 2;
        const m = new THREE.Mesh(ledGeo, new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffe38a, emissiveIntensity: 1.6, roughness: 0.15, metalness: 0.1 }));
        m.position.set(Math.cos(a) * (R_CAB_OUTER - 0.04), 0.79, Math.sin(a) * (R_CAB_OUTER - 0.04));
        scene.add(m); ledMeshes.push(m);
      }

      const midWallOut = new THREE.Mesh(new THREE.CylinderGeometry(R_MID_WALL, R_MID_WALL, 0.56, 64, 1, true), new THREE.MeshStandardMaterial({ color: 0x7c6745, metalness: 0.85, roughness: 0.22, side: THREE.DoubleSide }));
      midWallOut.position.y = 0.28; scene.add(midWallOut);

      const midWallIn = new THREE.Mesh(new THREE.CylinderGeometry(R_INNER_WALL, R_INNER_WALL, 0.56, 64, 1, true), new THREE.MeshStandardMaterial({ color: 0x6a5788, metalness: 0.82, roughness: 0.22, side: THREE.DoubleSide }));
      midWallIn.position.y = 0.28; scene.add(midWallIn);

      midCapMat = new THREE.MeshPhysicalMaterial({ color: 0x1d2d27, metalness: 0.65, roughness: 0.26, clearcoat: 0.6 });
      const midTopCap = new THREE.Mesh(new THREE.RingGeometry(R_INNER_WALL, R_MID_WALL, 64), midCapMat);
      midTopCap.rotation.x = -Math.PI / 2; midTopCap.position.y = 0.56; midTopCap.receiveShadow = true; scene.add(midTopCap);

      midNeonMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x45d39d, emissiveIntensity: 1.75, roughness: 0.15, metalness: 0.4 });
      const midNeon = new THREE.Mesh(new THREE.TorusGeometry((R_INNER_WALL + R_MID_WALL) / 2, 0.068, 14, 64), midNeonMat);
      midNeon.rotation.x = Math.PI / 2; midNeon.position.y = 0.58; scene.add(midNeon);

      innerFloorMat = new THREE.MeshPhysicalMaterial({ color: 0x091310, map: trackTex, metalness: 0.56, roughness: 0.26, clearcoat: 0.72, envMapIntensity: 1.4 });
      const innerFloor = new THREE.Mesh(new THREE.CircleGeometry(R_INNER_WALL + 0.02, 64), innerFloorMat);
      innerFloor.rotation.x = -Math.PI / 2; innerFloor.receiveShadow = true; scene.add(innerFloor);

      innerShutter = new THREE.Mesh(
        new THREE.CircleGeometry(R_INNER_WALL - 0.02, 64),
        new THREE.MeshPhysicalMaterial({ color: 0x050d0b, transparent: true, opacity: 0.54, roughness: 0.08, metalness: 0.25, clearcoat: 1.0, reflectivity: 0.95, depthWrite: false })
      );
      innerShutter.rotation.x = -Math.PI / 2; innerShutter.position.y = 0.44; scene.add(innerShutter);

      const hubBase = new THREE.Mesh(new THREE.CylinderGeometry(R_HUB, R_HUB * 1.16, 0.34, 32), bezelMat);
      hubBase.position.y = 0.17; hubBase.castShadow = true; hubBase.receiveShadow = true; scene.add(hubBase);

      hubDomeMat = new THREE.MeshPhysicalMaterial({ color: 0xf6c453, metalness: 0.78, roughness: 0.10, clearcoat: 1.0, clearcoatRoughness: 0.04, envMapIntensity: 2.0, emissive: 0x6b4b00, emissiveIntensity: 0.35 });
      const hubDome = new THREE.Mesh(new THREE.SphereGeometry(R_HUB * 0.92, 32, 20, 0, Math.PI * 2, 0, Math.PI * 0.55), hubDomeMat);
      hubDome.position.y = 0.32; hubDome.castShadow = true; scene.add(hubDome);

      hubEmblemMesh = new THREE.Mesh(new THREE.CircleGeometry(R_HUB * 0.72, 28), new THREE.MeshBasicMaterial({ map: getPocketTexture({ bg: "rgba(0,0,0,0)", label: "🌻", noGloss: true }), transparent: true }));
      hubEmblemMesh.rotation.x = -Math.PI * 0.42; hubEmblemMesh.position.set(0, 0.85, 0.08); scene.add(hubEmblemMesh);

      outerGateMat = new THREE.MeshBasicMaterial({ color: 0xf6c453, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false });
      const outerGate = new THREE.Mesh(new THREE.RingGeometry(R_OUTER_POCKET * 1.12, R_OUTER_POCKET * 1.44, 32), outerGateMat);
      outerGate.rotation.x = -Math.PI / 2; outerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_OUTER_RING, 0.015, Math.sin(COLLECTION_ANGLE) * R_OUTER_RING); scene.add(outerGate);

      innerGateMat = new THREE.MeshBasicMaterial({ color: 0xffe066, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false });
      const innerGate = new THREE.Mesh(new THREE.RingGeometry(R_INNER_POCKET * 1.10, R_INNER_POCKET * 1.42, 32), innerGateMat);
      innerGate.rotation.x = -Math.PI / 2; innerGate.position.set(Math.cos(COLLECTION_ANGLE) * R_INNER_RING, 0.015, Math.sin(COLLECTION_ANGLE) * R_INNER_RING); scene.add(innerGate);

      for (let i = 0; i < 20; i++) { const u = createPocketUnit(R_OUTER_POCKET); scene.add(u.group); outerPockets.push(u); }
      for (let i = 0; i < 8; i++) { const u = createPocketUnit(R_INNER_POCKET); u.group.visible = false; scene.add(u.group); innerPockets.push(u); }

      // 鏡面クロームの3D鉄球＋直下コンタクトシャドウ
      ballMesh = new THREE.Mesh(
        new THREE.SphereGeometry(R_BALL, 36, 36),
        new THREE.MeshPhysicalMaterial({ color: 0xf7faff, metalness: 1.0, roughness: 0.045, clearcoat: 1.0, clearcoatRoughness: 0.02, reflectivity: 1.0, ior: 2.3, envMapIntensity: 2.35 })
      );
      ballMesh.castShadow = true; ballMesh.visible = false; scene.add(ballMesh);

      ballContactShadow = new THREE.Mesh(
        new THREE.CircleGeometry(R_BALL * 1.15, 20),
        new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.55, depthWrite: false })
      );
      ballContactShadow.rotation.x = -Math.PI / 2; ballContactShadow.position.y = 0.018; ballContactShadow.visible = false; scene.add(ballContactShadow);

      const trailGeo = new THREE.SphereGeometry(R_BALL * 0.72, 12, 12);
      for (let i = 0; i < 14; i++) { const tm = new THREE.Mesh(trailGeo, new THREE.MeshBasicMaterial({ color: 0xfff3c4, transparent: true, opacity: 0, depthWrite: false })); tm.visible = false; scene.add(tm); trailMeshes.push(tm); }

      const rimSparkGeo = new THREE.RingGeometry(R_OUTER_POCKET * 1.15, R_OUTER_POCKET * 1.55, 24);
      for (let i = 0; i < 6; i++) { const rm = new THREE.Mesh(rimSparkGeo, new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false })); rm.rotation.x = -Math.PI / 2; rm.visible = false; scene.add(rm); rimRingMeshes.push(rm); }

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
    const w = holderEl.clientWidth || 360, h = holderEl.clientHeight || w;
    const size = Math.max(220, Math.floor(Math.min(w, h > 60 ? h : w)));
    if (size !== currentSize) {
      currentSize = size; renderer.setSize(size, size, false);
      webglCanvas.style.width = size + "px"; webglCanvas.style.height = size + "px";
      camera.aspect = 1; camera.updateProjectionMatrix();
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

    const isInnerActive = Boolean(st && (
      st.phase === "ROLLING_SPECIAL" || st.phase === "ROLLING_SANSAN_INNER" ||
      st.phase === "ROLLING_REVIVAL_INNER" || st.phase === "ROLLING_JPC_INNER" ||
      st.phase === "INNER_DELAY" || st.phase === "JPC_RESULT" ||
      (st.phase === "COLLECTING" && st.ball && st.ball.mode === "inner")
    ));
    const isRevivalInner = Boolean(st && (st.innerMode === "revival_continue" || st.innerMode === "revival_return") && isInnerActive);
    const isJpcInner = Boolean(st && st.innerMode === "jpc" && isInnerActive);
    const isSansanInner = Boolean(st && st.innerMode === "sansan_continue" && isInnerActive);

    const themeKey = (st && st.outerMode === "sansan") ? "sansan" : (st && st.outerMode === "revival") ? "revival" : (st && (st.outerMode === "jpc" || isJpcInner)) ? "jpc" : "normal";
    const th = THEMES[themeKey];
    outerTrackMat.color.setHex(th.track); outerWallMat.color.setHex(th.outerWall); bezelMat.color.setHex(th.bezel);
    innerFloorMat.color.setHex(isSansanInner ? 0x452c05 : isRevivalInner ? 0x3b1810 : isInnerActive ? 0x2a1746 : th.innerFloor);
    midCapMat.color.setHex(isSansanInner ? 0x6b470c : isRevivalInner ? 0x542316 : isInnerActive ? 0x3d2260 : th.midCap);
    midNeonMat.emissive.setHex(isSansanInner ? 0xffe066 : isRevivalInner ? 0xff7b3b : isInnerActive ? 0xd980fa : th.midNeon);
    centerLight.color.setHex(th.light);
    bounceLight.color.setHex(th.bounce);

    pillars.forEach((pMat, idx) => {
      pMat.emissive.setHex(th.pillar);
      pMat.emissiveIntensity = 0.35 + 0.35 * Math.sin(tSec * 2.2 + idx * 0.8);
    });

    for (let i = 0; i < ledMeshes.length; i++) {
      const m = ledMeshes[i].material;
      const chase = 0.5 + 0.5 * Math.sin(tSec * (hitFlash ? 16 : 4.2) - i * 0.65);
      m.emissive.setHex(hitFlash && fastBlink ? 0xffffff : th.led);
      m.emissiveIntensity = hitFlash ? (fastBlink ? 3.4 : 0.65) : 0.7 + chase * 1.5;
    }

    hubDomeMat.color.setHex(isSansanInner ? 0xffbe0b : isRevivalInner ? 0xff793f : isJpcInner ? 0xffd46b : isInnerActive ? 0xf6c453 : 0x575240);
    hubDomeMat.emissive.setHex(isSansanInner ? 0xa86400 : isRevivalInner ? 0x992600 : isInnerActive ? 0x6b3fa0 : 0x1a1710);
    const hubTex = getPocketTexture({ bg: "rgba(0,0,0,0)", label: isSansanInner ? "🌻" : isRevivalInner ? "🔥" : isJpcInner ? "👑" : isInnerActive ? "🌈" : "🌻", noGloss: true });
    if (hubEmblemMesh.material.map !== hubTex) { hubEmblemMesh.material.map = hubTex; hubEmblemMesh.material.needsUpdate = true; }

    const cf = st ? (st.collectFlash || 0) : 0;
    outerGateMat.color.setHex(cf > 0.1 ? 0xffffff : 0xf6c453);
    outerGateMat.opacity = 0.35 + cf * 0.65 + slowPulse * 0.12;
    innerGateMat.opacity = isInnerActive ? (0.45 + cf * 0.55 + slowPulse * 0.15) : 0.0;

    const targetShutter = isInnerActive ? 0.0 : 0.54;
    innerShutter.material.opacity += (targetShutter - innerShutter.material.opacity) * 0.12;
    innerShutter.visible = innerShutter.material.opacity > 0.02;

    const jpcReachNums = new Set();
    if (st && st.outerMode === "jpc" && st.jpc && st.jpc.stations) for (const s of st.jpc.stations) if (s.count === 2) jpcReachNums.add(s.num);

    let activeHitPos = null;
    if (hitFlash) { const hitKey = `${hitFlash.mode}:${hitFlash.index}`; if (hitKey !== lastHitKey) { lastHitKey = hitKey; shakePower = 0.22; } }
    else lastHitKey = "";

    for (let i = 0; i < outerPockets.length; i++) {
      const u = outerPockets[i];
      if (i >= outerArr.length) { u.group.visible = false; continue; }
      u.group.visible = true;
      const key = outerArr[i], a = outerAngle + (i / outerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_OUTER_RING, pz = Math.sin(a) * R_OUTER_RING;
      const isHit = Boolean(hitFlash && hitFlash.mode === "outer" && hitFlash.index === i);
      let isJpcReach = false, spec, isSelectedTower = false;
      if (PAIR_MAP[key]) { spec = { kind: "split", suits: PAIR_MAP[key].suits }; isSelectedTower = key === towerChoice; }
      else if (key === "rev_ok") spec = { bg: "#e67e22", label: "🔥" };
      else if (key === "rev_ng") spec = { bg: "#3d3533", label: "🍂" };
      else if (key.startsWith("st_")) { const num = parseInt(key.slice(3), 10); isJpcReach = jpcReachNums.has(num); spec = { bg: isJpcReach ? "#d97706" : (num % 2 === 0 ? "#3c40c6" : "#575fcf"), label: String(num), isNum: true }; }
      else { const info = SUIT_INFO[key] || SUIT_INFO.sun; const safeOut = key === "out" && st && !st.outActive; spec = { bg: safeOut ? "#2d4c3b" : info.color, label: safeOut ? "🌱" : info.emoji }; isSelectedTower = key === towerChoice; }
      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) { u.discMat.map = tex; u.discMat.needsUpdate = true; }
      u.group.position.set(px, isHit ? (fastBlink ? 0.085 : 0.03) : (isJpcReach ? slowPulse * 0.03 : 0), pz);
      if (isHit) { u.discMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066); u.discMat.emissiveIntensity = fastBlink ? 1.1 : 0.25; u.rimMat.color.setHex(0xfff8cc); u.rimMat.emissive.setHex(fastBlink ? 0xffffff : 0xffd46b); u.rimMat.emissiveIntensity = fastBlink ? 2.4 : 0.7; u.haloMat.color.setHex(0xffffff); u.haloMat.opacity = fastBlink ? 0.9 : 0.25; activeHitPos = { x: px, z: pz }; }
      else if (isJpcReach) { u.discMat.emissive.setHex(0xffe066); u.discMat.emissiveIntensity = slowPulse * 0.5; u.rimMat.color.setHex(0xfff3b0); u.rimMat.emissive.setHex(0xffbe0b); u.rimMat.emissiveIntensity = 0.5 + slowPulse * 1.1; u.haloMat.color.setHex(0xffe066); u.haloMat.opacity = 0.2 + slowPulse * 0.55; }
      else if (isSelectedTower) { u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0; u.rimMat.color.setHex(0xfff3b0); u.rimMat.emissive.setHex(0xf6c453); u.rimMat.emissiveIntensity = 0.55 + slowPulse * 0.35; u.haloMat.color.setHex(0xf6c453); u.haloMat.opacity = 0.16 + slowPulse * 0.18; }
      else { u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0; u.rimMat.color.setHex(0xe0ba64); u.rimMat.emissive.setHex(0x000000); u.rimMat.emissiveIntensity = 0; u.haloMat.opacity = 0; }
    }

    for (let i = 0; i < innerPockets.length; i++) {
      const u = innerPockets[i];
      if (i >= innerArr.length) { u.group.visible = false; continue; }
      u.group.visible = true;
      const item = innerArr[i], a = innerAngle + (i / innerArr.length) * Math.PI * 2;
      const px = Math.cos(a) * R_INNER_RING, pz = Math.sin(a) * R_INNER_RING;
      const isHit = Boolean(hitFlash && hitFlash.mode === "inner" && hitFlash.index === i);
      const isSpTease = Boolean(st && st.spTeasing && st.innerMode === "special" && i === innerArr.length - 1);
      const spec = (item.suits && item.suits.length === 2) ? { kind: "split", suits: item.suits } : { bg: (isSpTease && fastBlink) ? "#fff3b0" : (item.color || "#555"), label: item.emoji || "", fg: (isSpTease && fastBlink) ? "#1b1404" : "#ffffff" };
      const tex = getPocketTexture(spec);
      if (u.discMat.map !== tex) { u.discMat.map = tex; u.discMat.needsUpdate = true; }
      u.group.position.set(px, (isHit || isSpTease) && fastBlink ? 0.08 : 0.0, pz);
      if (isHit || isSpTease) { u.discMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066); u.discMat.emissiveIntensity = fastBlink ? 1.15 : 0.25; u.rimMat.color.setHex(0xffffff); u.rimMat.emissive.setHex(fastBlink ? 0xffffff : 0xffe066); u.rimMat.emissiveIntensity = fastBlink ? 2.4 : 0.65; u.haloMat.color.setHex(0xffffff); u.haloMat.opacity = fastBlink ? 0.92 : 0.25; if (isHit) activeHitPos = { x: px, z: pz }; }
      else { u.discMat.emissive.setHex(0x000000); u.discMat.emissiveIntensity = 0; u.rimMat.color.setHex(0xe0ba64); u.rimMat.emissive.setHex(0x000000); u.rimMat.emissiveIntensity = 0; u.haloMat.opacity = 0; }
    }

    if (activeHitPos) { hitLight.position.set(activeHitPos.x, 1.15, activeHitPos.z); hitLight.intensity = fastBlink ? 9.5 : 2.6; }
    else hitLight.intensity = 0;

    if (st && st.ball && st.ball.active) {
      ballMesh.visible = true;
      const bx = to3dX(st.ball.x), bz = to3dZ(st.ball.y);
      const by = st.ball.locked ? R_BALL * 0.66 + (hitFlash && fastBlink ? 0.08 : 0.0) : R_BALL + 0.025 + Math.abs(Math.sin(tSec * 14)) * 0.015;
      ballMesh.position.set(bx, by, bz);
      ballMesh.rotation.set(tSec * 6.5, tSec * 4.2, 0);

      ballContactShadow.visible = true;
      ballContactShadow.position.set(bx + 0.06, 0.018, bz + 0.07);
      const shadowScale = st.ball.locked ? 0.85 : 1.05;
      ballContactShadow.scale.set(shadowScale, shadowScale, 1);
    } else {
      ballMesh.visible = false;
      ballContactShadow.visible = false;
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
      if (i < flashes.length) { const f = flashes[i]; rm.visible = true; rm.position.set(to3dX(f.x), 0.14, to3dZ(f.y)); const sc = 0.9 + (1 - f.alpha) * 0.95; rm.scale.set(sc, sc, 1); rm.material.opacity = Math.max(0, f.alpha * 0.85); }
      else rm.visible = false;
    }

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
