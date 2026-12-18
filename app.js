/*
 * 星野放学后的快乐水 —— Wallpaper Engine 2D 场景的网页复刻渲染器
 *
 * 原场景：2560x1440 主图 + 3 个屏幕空间效果 + 1 个落叶粒子层
 *   1. effects/foliagesway  头发随风摆动（UV 模式，带蒙版与噪声贴图）
 *   2. effects/iris         眼睛轻微转动（带蒙版）
 *   3. effects/waterwaves   局部水波折射（带蒙版）
 *   4. particles/leaves1    落叶（可开关，对应工程属性「落叶」）
 * 三层效果按原顺序依次写入 ping-pong FBO，最后按 cover 方式铺满视口。
 */
(() => {
  'use strict';

  const SCENE_W = 2560, SCENE_H = 1440, SCENE_ASPECT = SCENE_W / SCENE_H;

  const canvas = document.getElementById('stage');
  const loader = document.getElementById('loader');
  const loaderFill = document.getElementById('loader-fill');
  const loaderTip = document.getElementById('loader-tip');
  const fallback = document.getElementById('fallback');
  const btnPause = document.getElementById('btn-pause');
  const btnLeaves = document.getElementById('btn-leaves');
  const btnFull = document.getElementById('btn-full');

  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: false, powerPreference: 'high-performance'
  });
  if (!gl) {
    loader.classList.add('is-done');
    fallback.hidden = false;
    return;
  }

  // ---------------------------------------------------------------- shaders

  const VS_QUAD = `#version 300 es
  in vec2 aPos;
  out vec2 vUv;
  void main() {
    vUv = aPos * 0.5 + 0.5;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }`;

  // 通用：所有贴图上传/渲染都统一成 GL 约定（t=0 底、t=1 顶），
  // 着色器里用 WE 的「左上角为原点」UV（uvTop），采样时翻转 y。
  const COMMON_SAMPLE = `
  precision highp float;
  in vec2 vUv;
  out vec4 outColor;
  #define TEX(t, uvTop) texture(t, vec2((uvTop).x, 1.0 - (uvTop).y))
  vec2 rotateVec2(vec2 v, float a) {
    float s = sin(a), c = cos(a);
    return vec2(v.x * c - v.y * s, v.x * s + v.y * c);
  }
  `;

  // Pass 1: effects/foliagesway (MODE=0 UV, MASK=1)
  // phase=0.5, power=1.0, ratio=0.3, scale=0.05, scrolldirection=0,
  // speeduv=5.0, strength=0.4（顶点里的 speed 未设置，取默认 1.0，这里只走 UV 模式用不到）
  const FS_SWAY = `#version 300 es
  ${COMMON_SAMPLE}
  uniform sampler2D uTex0;
  uniform sampler2D uMask;
  uniform sampler2D uNoise;
  uniform float uTime;

  void main() {
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);

    const float gRatio = 0.3;
    const float gNoiseScale = 0.05;
    const float gDirection = 0.0;
    const float gStrength = 0.4;
    const float gPhase = 0.5;
    const float gSpeedFrag = 5.0;   // 片元着色器里 g_Speed 对应 material "speeduv"

    // g_Texture0Resolution = (w, h, 1/w, 1/h)，场景恒为 16:9
    float aspect = (${SCENE_H.toFixed(1)} / ${SCENE_W.toFixed(1)}) * gRatio;

    vec2 tnZw = rotateVec2(vec2(1.0 / aspect, aspect), gDirection);
    vec2 tnXy = uv * gNoiseScale;

    vec2 paramsXy = rotateVec2(uv, gDirection);
    float paramsZ = gStrength * gStrength * 0.005;

    float mask = TEX(uMask, uv).r;
    vec3 noise = TEX(uNoise, tnXy).rgb;

    float amp = paramsZ * mask;
    float phase = (noise.g * 6.283185307179586 + paramsXy.x * 10.0 + paramsXy.y * 5.0) * gPhase;

    vec4 sines = sin(phase + gSpeedFrag * uTime * vec4(1.0, -0.16161616, 0.0083333, -0.00019841));
    vec4 csines = sin(0.4 + phase + gSpeedFrag * uTime * vec4(-0.5, 0.041666666, -0.0013888889, 0.000024801587));
    // g_Power = 1.0，pow/sign 不改变结果

    vec2 texCoordOffset;
    texCoordOffset.x = tnZw.x * dot(sines, vec4(amp));
    texCoordOffset.y = tnZw.y * dot(csines, vec4(amp));

    outColor = TEX(uTex0, texCoordOffset + uv);
  }`;

  // Pass 2: effects/iris (MASK=1, BACKGROUND=0)
  // scale="1 1", speed=0.83, rough=0.2, noiseamount=0.5, phase=0
  const FS_IRIS = `#version 300 es
  ${COMMON_SAMPLE}
  uniform sampler2D uTex0;
  uniform sampler2D uMask;
  uniform float uTime;

  void main() {
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);

    float time = uTime * 0.83;
    float lowDt = floor(time);
    vec2 motion2 = sin(1.9 * (lowDt + vec2(0.0, 1.0)));
    vec4 motion4 = sin(2.5 * (lowDt + vec4(0.0, 0.0, 1.0, 1.0)) + vec4(1.0, 2.0, 1.0, 2.0));
    vec2 moveStart = motion2.xx + motion4.xy;
    vec2 moveEnd = motion2.yy + motion4.zw;
    float blendT = cos(fract(time) * 3.141592653589793) * -0.5 + 0.5;
    vec2 da = mix(moveStart, moveEnd, smoothstep(0.8, 1.0, blendT));

    da.x += sin(time) * 0.5;
    da.y += cos(time) * 0.5;
    da *= vec2(1.0, 1.0) * 0.001;

    float mask = TEX(uMask, uv).r;
    outColor = TEX(uTex0, uv + da * mask);
  }`;

  // Pass 3: effects/waterwaves (PERSPECTIVE=0, DUALWAVES=0, MASK=1, TIMEOFFSET=0)
  // direction=-0.08102, exponent=0.61, scale=54.46, speed=0.26, strength=0.06
  const FS_WAVES = `#version 300 es
  ${COMMON_SAMPLE}
  uniform sampler2D uTex0;
  uniform sampler2D uMask;
  uniform float uTime;

  void main() {
    vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
    vec2 dir = rotateVec2(vec2(0.0, 1.0), -0.081023335);

    float mask = TEX(uMask, uv).r;
    float dist = uTime * 0.26 + dot(uv, dir) * 54.46;
    float strength = 0.06 * 0.06;

    vec2 offsetDir = vec2(dir.y, -dir.x);
    float val1 = sin(dist);
    float s1 = sign(val1);
    val1 = pow(abs(val1), 0.61);

    vec2 tc = uv + val1 * s1 * offsetDir * strength * mask;
    outColor = TEX(uTex0, tc);
  }`;

  // Final: cover-fit 铺满视口
  const FS_BLIT = `#version 300 es
  ${COMMON_SAMPLE}
  uniform sampler2D uTex0;
  uniform float uScreenAspect;

  void main() {
    // vUv: y 向上（GL 屏幕坐标），换算成左上角为原点的屏幕 UV
    vec2 suv = vec2(vUv.x, 1.0 - vUv.y);
    vec2 suv2;
    if (uScreenAspect > ${SCENE_ASPECT.toFixed(6)}) {
      // 屏幕更宽：左右铺满，上下裁切
      suv2 = vec2(suv.x, (suv.y - 0.5) * (${SCENE_ASPECT.toFixed(6)} / uScreenAspect) + 0.5);
    } else {
      // 屏幕更窄：上下铺满，左右裁切
      suv2 = vec2((suv.x - 0.5) * (uScreenAspect / ${SCENE_ASPECT.toFixed(6)}) + 0.5, suv.y);
    }
    outColor = TEX(uTex0, suv2);
  }`;

  // 粒子顶点着色器：直接以场景像素坐标（y 向下）定位
  const VS_LEAF = `#version 300 es
  precision highp float;
  in vec2 aPos;      // 场景像素坐标（y 向下）
  in vec2 aCorner;   // -0.5..0.5
  in float aRot;
  in float aSize;
  in vec2 aCell;     // 图集格子（列, 行，从上看）
  in float aAlpha;
  uniform vec2 uSceneSize;
  out vec2 vAtlasUv;
  out float vAlpha;
  void main() {
    float s = sin(aRot), c = cos(aRot);
    vec2 local = vec2(aCorner.x * c - aCorner.y * s, aCorner.x * s + aCorner.y * c) * aSize;
    vec2 px = aPos + local;
    float clipX = px.x / uSceneSize.x * 2.0 - 1.0;
    float clipY = 1.0 - px.y / uSceneSize.y * 2.0;
    gl_Position = vec4(clipX, clipY, 0.0, 1.0);
    vec2 cellUv = vec2(aCorner.x + 0.5, aCorner.y + 0.5); // 0=上，1=下
    vec2 topOriginUv = (aCell + cellUv) * 0.5;
    vAtlasUv = vec2(topOriginUv.x, 1.0 - topOriginUv.y);
    vAlpha = aAlpha;
  }`;

  const FS_LEAF = `#version 300 es
  precision highp float;
  in vec2 vAtlasUv;
  in float vAlpha;
  uniform sampler2D uLeaf;
  out vec4 outColor;
  void main() {
    vec4 c = texture(uLeaf, vAtlasUv);
    // 贴图上传时开了 FLIP_Y，所以图集 v 坐标要上下翻转
    outColor = vec4(c.rgb, c.a * vAlpha);
  }`;

  // ---------------------------------------------------------------- helpers

  function compile(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error('shader compile failed: ' + gl.getShaderInfoLog(sh));
    }
    return sh;
  }
  function program(vs, fs, attribs) {
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    const map = Object.assign({ aPos: 0 }, attribs || {});
    for (const [name, location] of Object.entries(map)) gl.bindAttribLocation(p, location, name);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('program link failed: ' + gl.getProgramInfoLog(p));
    }
    const loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(p, i);
      loc[info.name] = gl.getUniformLocation(p, info.name);
    }
    return { p, loc };
  }

  function loadImage(url, onProgress) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片加载失败: ' + url));
      img.src = url;
    });
  }

  function makeTexture(source, { flipY = true, wrap = gl.CLAMP_TO_EDGE, mips = false } = {}) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    if (mips) {
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  // ---------------------------------------------------------------- pipeline state

  let progSway, progIris, progWaves, progBlit, progLeaf;
  let quadVao, quadBuf;
  let texScene, texMaskSway, texMaskIris, texMaskWaves, texNoise, texLeaf;
  let fboA, fboB, texA, texB;
  let renderW = 0, renderH = 0;

  let leafVao, leafVbo, leafEbo;
  const MAX_LEAVES = 64;
  const LEAF_FLOATS = 9; // pos.xy, corner.xy, rot, size, cell.xy, alpha

  // 状态
  let time = 0;              // 场景时间（秒），暂停时不推进
  let lastNow = 0;
  let paused = false;
  let leavesEnabled = true;
  let reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------------------------------------------------------------- render targets

  function computeRenderSize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = window.innerWidth, cssH = window.innerHeight;
    if (cssW / cssH >= SCENE_ASPECT) {
      // 屏幕更宽：以宽度为准
      renderW = Math.min(SCENE_W, Math.max(640, Math.round(cssW * dpr)));
      renderH = Math.round(renderW / SCENE_ASPECT);
    } else {
      renderH = Math.min(SCENE_H, Math.max(360, Math.round(cssH * dpr)));
      renderW = Math.round(renderH * SCENE_ASPECT);
    }
    renderW = Math.round(renderW / 2) * 2;
    renderH = Math.round(renderH / 2) * 2;
  }

  function createFbo(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return { fbo, tex };
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);

    computeRenderSize();
    if (fboA) { gl.deleteFramebuffer(fboA); gl.deleteTexture(texA); }
    if (fboB) { gl.deleteFramebuffer(fboB); gl.deleteTexture(texB); }
    fboA = gl.createFramebuffer();
    texA = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texA);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, renderW, renderH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texA, 0);

    fboB = gl.createFramebuffer();
    texB = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texB);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, renderW, renderH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texB, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  // ---------------------------------------------------------------- leaves (particles/presets/leaves1.json)

  // 场景对象「叶子 1」：origin "1467.30176 761.23669 0"，scale "2.07908 2.31596 1"
  // instanceoverride: alpha 0.32, count 0.77, size 0.68
  const LEAF_CFG = {
    objX: 1467.30176, objY: 761.23669,
    scaleX: 2.07908, scaleY: 2.31596,
    alpha: 0.32, countMul: 0.77, sizeMul: 0.68,
    maxCount: 50, rate: 5, // 每秒 5 个 × 0.77
    lifeMin: 8, lifeMax: 10,
    sizeMin: 70, sizeMax: 75,
    velXMin: -100, velXMax: -50,   // 局部 y 向上 → 屏幕 y 向下取反
    velYMin: -100, velYMax: -15,
    turbSpeedMin: 35, turbSpeedMax: 100, turbScale: 0.5, turbOffset: 3,
    angVelMin: -1, angVelMax: 1,
    fadeIn: 0.1, fadeOut: 0.9,
    startTime: 3,
    emitter: { x: 350, y: 750, radius: 750 }
  };
  const LEAF_CAP = Math.round(LEAF_CFG.maxCount * LEAF_CFG.countMul); // 38

  const particles = [];
  let spawnAcc = 0;

  const rand = (a, b) => a + Math.random() * (b - a);

  function spawnLeaf() {
    if (particles.length >= LEAF_CAP) return;
    // sphererandom：在半径 750 的球内均匀取点
    let x, y, z;
    do {
      x = rand(-1, 1); y = rand(-1, 1); z = rand(-1, 1);
    } while (x * x + y * y + z * z > 1);
    const localX = LEAF_CFG.emitter.x + x * LEAF_CFG.emitter.radius;
    const localY = LEAF_CFG.emitter.y + y * LEAF_CFG.emitter.radius;
    // 场景坐标：场景对象的 y 轴向上，屏幕坐标 y 向下
    const sx = LEAF_CFG.objX + localX * LEAF_CFG.scaleX;
    const sy = LEAF_CFG.objY - localY * LEAF_CFG.scaleY;

    particles.push({
      x: sx, y: sy,
      vx: rand(LEAF_CFG.velXMin, LEAF_CFG.velXMax),
      vy: -rand(LEAF_CFG.velYMin, LEAF_CFG.velYMax), // 局部 y 向上取反
      age: 0,
      life: rand(LEAF_CFG.lifeMin, LEAF_CFG.lifeMax),
      size: rand(LEAF_CFG.sizeMin, LEAF_CFG.sizeMax) * LEAF_CFG.sizeMul,
      rot: Math.random() * Math.PI * 2,
      angVel: rand(LEAF_CFG.angVelMin, LEAF_CFG.angVelMax),
      turbSpeed: rand(LEAF_CFG.turbSpeedMin, LEAF_CFG.turbSpeedMax) * LEAF_CFG.turbScale,
      tp1: Math.random() * Math.PI * 2,
      tp2: Math.random() * Math.PI * 2,
      tp3: Math.random() * Math.PI * 2,
      cell: Math.floor(Math.random() * 4)
    });
  }

  function updateLeaves(dt) {
    // 发射
    spawnAcc += dt * LEAF_CFG.rate * LEAF_CFG.countMul;
    while (spawnAcc >= 1) {
      spawnAcc -= 1;
      spawnLeaf();
    }
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.age += dt;
      if (p.age >= p.life) { particles.splice(i, 1); continue; }
      // 湍流（用平滑正弦场近似 WE 的噪声扰动）
      const t = p.age + p.tp1;
      const ox = p.x / SCENE_W, oy = p.y / SCENE_H;
      const tx = Math.sin(0.9 * t + p.y * 0.0032 + p.tp2) * 0.7 + Math.sin(1.7 * t + p.x * 0.0021 + p.tp3) * 0.3;
      const ty = Math.cos(0.8 * t + p.x * 0.0028 + p.tp3) * 0.7 + Math.cos(1.5 * t + p.y * 0.0023 + p.tp2) * 0.3;
      p.x += (p.vx + tx * p.turbSpeed) * dt;
      p.y += (p.vy + ty * p.turbSpeed) * dt;
      p.rot += p.angVel * dt;
      void ox; void oy;
    }
  }

  function prewarmLeaves() {
    // starttime = 3：让画面一开始就有飘到一半的叶子
    const step = 1 / 30;
    for (let t = 0; t < LEAF_CFG.startTime; t += step) updateLeaves(step);
  }

  function leafAlpha(p) {
    const k = p.age / p.life;
    let a = 1;
    if (k < LEAF_CFG.fadeIn) a = k / LEAF_CFG.fadeIn;
    else if (k > LEAF_CFG.fadeOut) a = (1 - k) / (1 - LEAF_CFG.fadeOut);
    return Math.max(0, Math.min(1, a));
  }

  // ---------------------------------------------------------------- init

  async function init() {
    progSway = program(VS_QUAD, FS_SWAY);
    progIris = program(VS_QUAD, FS_IRIS);
    progWaves = program(VS_QUAD, FS_WAVES);
    progBlit = program(VS_QUAD, FS_BLIT);
    progLeaf = program(VS_LEAF, FS_LEAF, {
      aPos: 1, aCorner: 2, aRot: 3, aSize: 4, aCell: 5, aAlpha: 6
    });

    // 全屏三角形
    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    // 叶子实例缓冲：每片叶子 4 顶点
    leafVao = gl.createVertexArray();
    gl.bindVertexArray(leafVao);
    leafVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, leafVbo);
    gl.bufferData(gl.ARRAY_BUFFER, MAX_LEAVES * 4 * LEAF_FLOATS * 4, gl.DYNAMIC_DRAW);
    const stride = LEAF_FLOATS * 4;
    const attrs = [
      [1, 2, 0], [2, 2, 2], [3, 1, 4], [4, 1, 5], [5, 2, 6], [6, 1, 8]
    ];
    for (const [loc, size, off] of attrs) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, off * 4);
    }
    const idx = [];
    for (let i = 0; i < MAX_LEAVES; i++) {
      const b = i * 4;
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    leafEbo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, leafEbo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    gl.bindVertexArray(null);

    // 资源加载
    const assets = [
      ['assets/scene.webp', 0.7],
      ['assets/mask_sway.webp', 0.08],
      ['assets/mask_iris.webp', 0.02],
      ['assets/mask_waves.webp', 0.05],
      ['assets/noise.png', 0.1],
      ['assets/leaf_atlas.png', 0.05]
    ];
    let loadedWeight = 0;
    const images = [];
    for (const [url, w] of assets) {
      const img = await loadImage(url);
      images.push(img);
      loadedWeight += w;
      loaderFill.style.width = Math.min(100, Math.round(loadedWeight * 100)) + '%';
    }
    loaderTip.textContent = '正在唤醒画面…';

    texScene = makeTexture(images[0], { mips: true });
    texMaskSway = makeTexture(images[1]);
    texMaskIris = makeTexture(images[2]);
    texMaskWaves = makeTexture(images[3]);
    texNoise = makeTexture(images[4], { wrap: gl.REPEAT });
    texLeaf = makeTexture(images[5]);

    resize();
    window.addEventListener('resize', () => { resize(); });

    prewarmLeaves();

    if (reducedMotion) setPaused(true, true);

    loaderFill.style.width = '100%';
    requestAnimationFrame(() => loader.classList.add('is-done'));

    lastNow = performance.now();
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- render

  function bindFullscreenQuad() {
    gl.bindVertexArray(quadVao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.viewport(0, 0, renderW, renderH);
  }

  function drawPass(prog, targetFbo, textures, extra) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    bindFullscreenQuad();
    gl.useProgram(prog.p);
    let unit = 0;
    for (const [name, tex] of textures) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (prog.loc[name]) gl.uniform1i(prog.loc[name], unit);
      unit++;
    }
    if (prog.loc.uTime) gl.uniform1f(prog.loc.uTime, time);
    if (extra) extra(prog);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function drawLeaves() {
    if (!particles.length) return;
    const count = Math.min(particles.length, MAX_LEAVES);
    const data = new Float32Array(count * 4 * LEAF_FLOATS);
    const corners = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
    let o = 0;
    for (let i = 0; i < count; i++) {
      const p = particles[i];
      const alpha = LEAF_CFG.alpha * leafAlpha(p) * 1.0;
      const cellCol = p.cell % 2, cellRow = Math.floor(p.cell / 2);
      for (let k = 0; k < 4; k++) {
        data[o++] = p.x;
        data[o++] = p.y;
        data[o++] = corners[k][0];
        data[o++] = corners[k][1];
        data[o++] = p.rot;
        data[o++] = p.size;
        data[o++] = cellCol;
        data[o++] = cellRow;
        data[o++] = alpha;
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
    gl.viewport(0, 0, renderW, renderH);
    gl.useProgram(progLeaf.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texLeaf);
    gl.uniform1i(progLeaf.loc.uLeaf, 0);
    gl.uniform2f(progLeaf.loc.uSceneSize, SCENE_W, SCENE_H);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(leafVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, leafVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
    gl.drawElements(gl.TRIANGLES, count * 6, gl.UNSIGNED_SHORT, 0);
    gl.disable(gl.BLEND);
  }

  function render() {
    // Pass 1: foliage sway → fboA
    drawPass(progSway, fboA, [
      ['uTex0', texScene], ['uMask', texMaskSway], ['uNoise', texNoise]
    ]);
    // Pass 2: iris → fboB
    drawPass(progIris, fboB, [
      ['uTex0', texA], ['uMask', texMaskIris]
    ]);
    // Pass 3: waterwaves → fboA
    drawPass(progWaves, fboA, [
      ['uTex0', texB], ['uMask', texMaskWaves]
    ]);

    // 叶子叠加在 fboA 上
    if (leavesEnabled) drawLeaves();

    // 最终铺满画布
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progBlit.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texA);
    gl.uniform1i(progBlit.loc.uTex0, 0);
    gl.uniform1f(progBlit.loc.uScreenAspect, canvas.width / canvas.height);
    gl.bindVertexArray(quadVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function frame(now) {
    const dtReal = Math.min(0.1, (now - lastNow) / 1000);
    lastNow = now;
    if (!paused) {
      time += dtReal;
      if (leavesEnabled) updateLeaves(dtReal);
    }
    render();
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- UI

  function setPaused(v, silent) {
    paused = v;
    btnPause.classList.toggle('is-paused', paused);
    btnPause.setAttribute('aria-pressed', String(paused));
    btnPause.querySelector('span').textContent = paused ? '继续' : '暂停';
    if (!silent) lastNow = performance.now();
  }

  function setLeaves(v) {
    leavesEnabled = v;
    btnLeaves.classList.toggle('is-on', v);
    btnLeaves.setAttribute('aria-pressed', String(v));
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  }

  btnPause.addEventListener('click', () => setPaused(!paused));
  btnLeaves.addEventListener('click', () => setLeaves(!leavesEnabled));
  btnFull.addEventListener('click', toggleFullscreen);

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (e.code === 'Space') { e.preventDefault(); setPaused(!paused); }
    else if (e.code === 'KeyL') setLeaves(!leavesEnabled);
    else if (e.code === 'KeyF') toggleFullscreen();
  });

  init().catch((err) => {
    console.error(err);
    loader.classList.add('is-done');
    fallback.hidden = false;
  });
})();
