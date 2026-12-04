/* =========================================================
   無限キャンバス — app.js
   依存ライブラリなしの静的お絵描きアプリ
   ========================================================= */
'use strict';

const CONFIG = Object.freeze({
  minZoom: 0.1,
  maxZoom: 8,
  minBrush: 1,
  maxBrush: 64,
  historyLimit: 100,
  gridBase: 24,        // ワールド座標でのドット間隔（100%時）
  gridMinGap: 20,      // 画面上のドット間隔の下限(px)。上限はこの2倍
  minPointGap: 1,      // 画面上でこれ未満の移動は点を追加しない(px)
  saveDelay: 600,
  storageKey: 'mugen-canvas:v1',
  exportMaxSide: 4096,
  exportMaxScale: 2,
  exportPadding: 32,
});

const TOOLS = ['brush', 'eraser', 'hand'];
const DEFAULT_COLOR = '#1F2328';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const TAU = Math.PI * 2;
const IS_MAC = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const lerp = (a, b, t) => a + (b - a) * t;
const round2 = (value) => Math.round(value * 100) / 100;
const clampZoom = (zoom) => clamp(zoom, CONFIG.minZoom, CONFIG.maxZoom);

/* ---------------------------------------------------------
   Viewport: ワールド座標 ⇄ 画面座標
   --------------------------------------------------------- */
class Viewport {
  constructor(onChange) {
    // 画面座標 = ワールド座標 × zoom + (x, y)。(x, y) はワールド原点の画面位置。
    this.x = 0;
    this.y = 0;
    this.zoom = 1;
    this.width = 0;
    this.height = 0;
    this.dpr = 1;
    this.onChange = onChange;
  }

  toWorld(sx, sy) {
    return { x: (sx - this.x) / this.zoom, y: (sy - this.y) / this.zoom };
  }

  centerWorld() {
    return this.toWorld(this.width / 2, this.height / 2);
  }

  visibleWorldRect() {
    const a = this.toWorld(0, 0);
    const b = this.toWorld(this.width, this.height);
    return { minX: a.x, minY: a.y, maxX: b.x, maxY: b.y };
  }

  set(x, y, zoom) {
    this.zoom = clampZoom(zoom);
    this.x = x;
    this.y = y;
    this.onChange();
  }

  panBy(dx, dy) {
    this.set(this.x + dx, this.y + dy, this.zoom);
  }

  // カーソル下のワールド点が同じ画面位置に留まるように倍率を変える。
  zoomAt(sx, sy, zoom) {
    const anchor = this.toWorld(sx, sy);
    const z = clampZoom(zoom);
    this.set(sx - anchor.x * z, sy - anchor.y * z, z);
  }

  // リサイズ時は画面中央のワールド点を保つ。
  resize(width, height, dpr) {
    const center = this.width > 0 ? this.centerWorld() : null;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    if (center) {
      this.x = width / 2 - center.x * this.zoom;
      this.y = height / 2 - center.y * this.zoom;
    }
    this.onChange();
  }
}

/* ---------------------------------------------------------
   ストローク
   stroke = { tool, color, size(ワールド単位), points:[x0,y0,x1,y1,...], bounds }
   --------------------------------------------------------- */
function computeBounds(stroke) {
  const p = stroke.points;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < p.length; i += 2) {
    if (p[i] < minX) minX = p[i];
    if (p[i] > maxX) maxX = p[i];
    if (p[i + 1] < minY) minY = p[i + 1];
    if (p[i + 1] > maxY) maxY = p[i + 1];
  }
  const r = stroke.size / 2;
  return { minX: minX - r, minY: minY - r, maxX: maxX + r, maxY: maxY + r };
}

function boundsIntersect(a, b) {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

function drawStroke(ctx, stroke) {
  const p = stroke.points;
  const isEraser = stroke.tool === 'eraser';
  ctx.globalCompositeOperation = isEraser ? 'destination-out' : 'source-over';
  ctx.fillStyle = isEraser ? '#000' : stroke.color;
  ctx.strokeStyle = ctx.fillStyle;

  if (p.length <= 2) {
    // タップは塗りつぶした円として描く
    ctx.beginPath();
    ctx.arc(p[0], p[1], stroke.size / 2, 0, TAU);
    ctx.fill();
    return;
  }

  ctx.lineWidth = stroke.size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(p[0], p[1]);
  // 各点を制御点、隣接点との中点を終点にした二次曲線でなめらかにつなぐ
  for (let i = 2; i < p.length - 2; i += 2) {
    ctx.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2);
  }
  ctx.lineTo(p[p.length - 2], p[p.length - 1]);
  ctx.stroke();
}

function parseStroke(raw) {
  if (!raw || !Array.isArray(raw.p) || raw.p.length < 2 || raw.p.length % 2 !== 0) return null;
  if (!raw.p.every(Number.isFinite)) return null;
  const size = Number(raw.w);
  if (!Number.isFinite(size) || size <= 0) return null;
  const stroke = {
    tool: raw.t === 'e' ? 'eraser' : 'brush',
    color: HEX_COLOR.test(raw.c) ? raw.c : DEFAULT_COLOR,
    size,
    points: raw.p.slice(),
  };
  stroke.bounds = computeBounds(stroke);
  return stroke;
}

/* ---------------------------------------------------------
   Drawing: 現在のストロークとUndo/Redo履歴（表示変換は含めない）
   --------------------------------------------------------- */
class Drawing {
  constructor(historyLimit) {
    this.historyLimit = historyLimit;
    this.strokes = [];
    this.undoStack = [];
    this.redoStack = [];
  }

  load(strokes) {
    this.strokes = strokes;
    this.undoStack = [];
    this.redoStack = [];
  }

  isEmpty() { return this.strokes.length === 0; }
  hasInk() { return this.strokes.some((s) => s.tool === 'brush'); }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  add(stroke) {
    this.strokes.push(stroke);
    this.record({ type: 'add', stroke });
  }

  clear() {
    if (this.isEmpty()) return false;
    this.record({ type: 'clear', strokes: this.strokes });
    this.strokes = [];
    return true;
  }

  record(action) {
    this.undoStack.push(action);
    if (this.undoStack.length > this.historyLimit) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo() {
    const action = this.undoStack.pop();
    if (!action) return null;
    if (action.type === 'add') this.strokes.pop();
    else this.strokes = action.strokes;
    this.redoStack.push(action);
    return action;
  }

  redo() {
    const action = this.redoStack.pop();
    if (!action) return null;
    if (action.type === 'add') this.strokes.push(action.stroke);
    else this.strokes = [];
    this.undoStack.push(action);
    return action;
  }

  /** ブラシで描いた範囲（ワールド座標）。何もなければ null */
  inkBounds() {
    let result = null;
    for (const s of this.strokes) {
      if (s.tool !== 'brush') continue;
      const b = s.bounds;
      if (!result) result = { ...b };
      else {
        result.minX = Math.min(result.minX, b.minX);
        result.minY = Math.min(result.minY, b.minY);
        result.maxX = Math.max(result.maxX, b.maxX);
        result.maxY = Math.max(result.maxY, b.maxY);
      }
    }
    return result;
  }
}

/* ---------------------------------------------------------
   Renderer: グリッド層 + 確定済みインク(オフスクリーン) + 描画中ストローク
   --------------------------------------------------------- */
class Renderer {
  constructor(gridCanvas, inkCanvas, view, drawing) {
    this.view = view;
    this.drawing = drawing;
    this.grid = gridCanvas;
    this.ink = inkCanvas;
    this.committed = document.createElement('canvas');
    this.gridCtx = gridCanvas.getContext('2d');
    this.inkCtx = inkCanvas.getContext('2d');
    this.committedCtx = this.committed.getContext('2d');
    this.gridColor = getComputedStyle(document.documentElement).getPropertyValue('--grid').trim() || '#E4E4E0';
    this.active = null;
    this.ring = null; // { x, y, size } 画面座標のブラシサイズ表示
    this.dirty = { grid: true, committed: true, ink: true };
    this.frame = 0;
  }

  resize() {
    const { width, height, dpr } = this.view;
    const w = Math.max(1, Math.round(width * dpr));
    const h = Math.max(1, Math.round(height * dpr));
    for (const canvas of [this.grid, this.ink, this.committed]) {
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
    }
    this.request({ grid: true, committed: true });
  }

  request({ grid = false, committed = false } = {}) {
    this.dirty.grid ||= grid;
    this.dirty.committed ||= committed;
    this.dirty.ink = true;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  flush() {
    this.frame = 0;
    if (this.dirty.grid) this.renderGrid();
    if (this.dirty.committed) this.renderCommitted();
    if (this.dirty.ink) this.renderInk();
    this.dirty = { grid: false, committed: false, ink: false };
  }

  setActiveStroke(stroke) {
    this.active = stroke;
    this.request();
  }

  setRing(ring) {
    if (!ring && !this.ring) return;
    this.ring = ring;
    this.request();
  }

  // ワールド座標を、デバイスピクセル単位のキャンバスへ写す変換
  applyView(ctx) {
    const { zoom, x, y, dpr } = this.view;
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * x, dpr * y);
  }

  renderGrid() {
    const { width, height, dpr, zoom, x, y } = this.view;
    const ctx = this.gridCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.grid.width, this.grid.height);

    // 基本間隔を2倍/半分にして、画面上の間隔を [min, 2*min) に保つ（倍率に応じた間引き）
    let gap = CONFIG.gridBase * zoom;
    while (gap < CONFIG.gridMinGap) gap *= 2;
    while (gap >= CONFIG.gridMinGap * 2) gap /= 2;

    const startX = ((x % gap) + gap) % gap;
    const startY = ((y % gap) + gap) % gap;
    const r = 1.1 * dpr;
    ctx.fillStyle = this.gridColor;
    ctx.beginPath();
    for (let sx = startX; sx < width; sx += gap) {
      for (let sy = startY; sy < height; sy += gap) {
        const px = sx * dpr;
        const py = sy * dpr;
        ctx.moveTo(px + r, py);
        ctx.arc(px, py, r, 0, TAU);
      }
    }
    ctx.fill();
  }

  renderCommitted() {
    const ctx = this.committedCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.committed.width, this.committed.height);
    this.applyView(ctx);
    const visible = this.view.visibleWorldRect();
    for (const stroke of this.drawing.strokes) {
      if (boundsIntersect(stroke.bounds, visible)) drawStroke(ctx, stroke);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  /** 末尾に追加されたストロークだけを確定層へ重ねる（全再描画を避ける） */
  appendStroke(stroke) {
    const ctx = this.committedCtx;
    this.applyView(ctx);
    drawStroke(ctx, stroke);
    ctx.globalCompositeOperation = 'source-over';
    this.request();
  }

  renderInk() {
    const ctx = this.inkCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, this.ink.width, this.ink.height);
    ctx.drawImage(this.committed, 0, 0);

    if (this.active) {
      this.applyView(ctx);
      drawStroke(ctx, this.active);
      ctx.globalCompositeOperation = 'source-over';
    }
    if (this.ring && this.ring.size >= 4) this.drawRing(ctx);
  }

  drawRing(ctx) {
    const { dpr } = this.view;
    const { x, y, size } = this.ring;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    ctx.arc(x, y, size / 2, 0, TAU);
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(31, 35, 40, 0.6)';
    ctx.stroke();
  }
}

/* ---------------------------------------------------------
   PNG書き出し：描画範囲 + 余白、白背景、長辺4096px以下
   --------------------------------------------------------- */
function renderPng(strokes, bounds) {
  const pad = Math.max(CONFIG.exportPadding, Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 0.04);
  const worldW = bounds.maxX - bounds.minX + pad * 2;
  const worldH = bounds.maxY - bounds.minY + pad * 2;
  const scale = Math.min(CONFIG.exportMaxScale, CONFIG.exportMaxSide / Math.max(worldW, worldH));
  const width = clamp(Math.round(worldW * scale), 1, CONFIG.exportMaxSide);
  const height = clamp(Math.round(worldH * scale), 1, CONFIG.exportMaxSide);

  // 消しゴムは透明層で処理してから白背景に合成する
  const ink = document.createElement('canvas');
  ink.width = width;
  ink.height = height;
  const inkCtx = ink.getContext('2d');
  // 余白込みの左上を (0,0) に移してから拡大する
  inkCtx.setTransform(scale, 0, 0, scale, (pad - bounds.minX) * scale, (pad - bounds.minY) * scale);
  strokes.forEach((stroke) => drawStroke(inkCtx, stroke));

  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const outCtx = out.getContext('2d');
  outCtx.fillStyle = '#FFFFFF';
  outCtx.fillRect(0, 0, width, height);
  outCtx.drawImage(ink, 0, 0);
  ink.width = 0;
  ink.height = 0;

  return new Promise((resolve, reject) => {
    out.toBlob((blob) => {
      out.width = 0;
      out.height = 0;
      if (blob) resolve(blob);
      else reject(new Error('PNG encoding failed'));
    }, 'image/png');
  });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function exportFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `canvas-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.png`;
}

/* ---------------------------------------------------------
   AutoSaver: localStorage へのデバウンス保存
   --------------------------------------------------------- */
class AutoSaver {
  constructor({ key, delay, serialize, onStatus }) {
    this.key = key;
    this.delay = delay;
    this.serialize = serialize;
    this.onStatus = onStatus;
    this.timer = 0;
    this.available = AutoSaver.probe();
  }

  static probe() {
    try {
      const probeKey = '__mugen_canvas_probe__';
      window.localStorage.setItem(probeKey, '1');
      window.localStorage.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  }

  load() {
    if (!this.available) return null;
    try {
      const raw = window.localStorage.getItem(this.key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  schedule(contentChanged) {
    if (contentChanged) this.onStatus('pending');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delay);
  }

  flushIfPending() {
    if (this.timer) this.flush();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = 0;
    try {
      window.localStorage.setItem(this.key, JSON.stringify(this.serialize()));
      this.onStatus('saved');
    } catch (error) {
      console.warn('自動保存に失敗しました', error);
      this.onStatus('failed');
    }
  }
}

/* ---------------------------------------------------------
   InputController: Pointer Events / ホイール / キーボード
   --------------------------------------------------------- */
class InputController {
  constructor(app, canvas) {
    this.app = app;
    this.canvas = canvas;
    this.mode = 'idle';          // 'idle' | 'draw' | 'pan' | 'pinch'
    this.activeId = null;        // 描画・パン中のポインター
    this.activeType = '';
    this.touches = new Map();    // pointerId -> 画面座標
    this.last = null;
    this.pinch = null;
    this.stroke = null;
    this.spaceHeld = false;
    this.gestureScale = 1;
    this.bind();
  }

  get view() { return this.app.view; }

  bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    c.addEventListener('pointermove', (e) => this.onPointerMove(e));
    c.addEventListener('pointerup', (e) => this.onPointerUp(e));
    c.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    c.addEventListener('pointerleave', (e) => this.onPointerLeave(e));
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    // Safari(macOS) のトラックパッドのピンチ
    c.addEventListener('gesturestart', (e) => this.onGesture(e, true));
    c.addEventListener('gesturechange', (e) => this.onGesture(e, false));
    window.addEventListener('keydown', (e) => this.onKeyDown(e));
    window.addEventListener('keyup', (e) => this.onKeyUp(e));
    window.addEventListener('blur', () => this.setSpaceHeld(false));
  }

  point(e) {
    const rect = this.app.stageRect;
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  /* ----- ポインター ----- */

  onPointerDown(e) {
    this.app.cancelAnimation();
    if (e.pointerType === 'touch') {
      this.onTouchDown(e);
      return;
    }
    // 0=主ボタン, 1=中ボタン(パン), 5=ペンの消しゴム側
    if (e.button !== 0 && e.button !== 1 && e.button !== 5) return;
    e.preventDefault();
    this.canvas.focus({ preventScroll: true });
    if (this.activeId !== null) return;

    this.capture(e);
    const pt = this.point(e);
    if (e.button === 1 || this.spaceHeld || this.app.state.tool === 'hand') this.beginPan(pt);
    else this.beginStroke(pt, e.button === 5 ? 'eraser' : this.app.state.tool);
  }

  onTouchDown(e) {
    e.preventDefault();
    const pt = this.point(e);
    this.touches.set(e.pointerId, pt);
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* 無視 */ }

    // ペンやマウスで描いている間は手のひらの接触を無視する
    if (this.activeType === 'pen' || this.activeType === 'mouse') return;

    if (this.touches.size === 1) {
      if (this.mode !== 'idle') return;
      this.activeId = e.pointerId;
      this.activeType = 'touch';
      if (this.spaceHeld || this.app.state.tool === 'hand') this.beginPan(pt);
      else this.beginStroke(pt, this.app.state.tool);
    } else if (this.touches.size === 2) {
      // 2本目の指が来たら移動/ピンチに切り替え、描きかけの線は捨てる
      if (this.mode === 'draw') this.cancelStroke();
      this.beginPinch();
    }
  }

  onPointerMove(e) {
    const pt = this.point(e);
    if (e.pointerType === 'touch') {
      if (!this.touches.has(e.pointerId)) return;
      this.touches.set(e.pointerId, pt);
      if (this.mode === 'pinch') {
        this.updatePinch();
        return;
      }
    } else {
      this.updateRing(pt);
    }

    if (e.pointerId !== this.activeId) return;
    if (this.mode === 'draw') {
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      (events.length ? events : [e]).forEach((ev) => this.extendStroke(this.point(ev)));
    } else if (this.mode === 'pan') {
      this.view.panBy(pt.x - this.last.x, pt.y - this.last.y);
      this.last = pt;
    }
  }

  onPointerUp(e) {
    if (e.pointerType === 'touch') this.touches.delete(e.pointerId);

    if (e.pointerId === this.activeId) {
      if (this.mode === 'draw') this.endStroke();
      this.resetGesture();
    } else if (this.mode === 'pinch' && e.pointerType === 'touch') {
      // 3本以上触れていたら残りの2本で続行。1本だけ残った指では描かない
      if (this.touches.size >= 2) this.beginPinch();
      else this.resetGesture();
    }
  }

  onPointerLeave(e) {
    if (e.pointerType !== 'touch') this.app.renderer.setRing(null);
  }

  capture(e) {
    this.activeId = e.pointerId;
    this.activeType = e.pointerType;
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* 無視 */ }
  }

  resetGesture() {
    this.mode = 'idle';
    this.activeId = null;
    this.activeType = '';
    this.pinch = null;
    this.last = null;
    this.app.updateCursor();
  }

  updateRing(pt) {
    const { tool, size } = this.app.state;
    const show = tool !== 'hand' && !this.spaceHeld && this.mode !== 'pan';
    this.app.renderer.setRing(show ? { x: pt.x, y: pt.y, size } : null);
  }

  /* ----- 描画 ----- */

  beginStroke(pt, tool) {
    const w = this.view.toWorld(pt.x, pt.y);
    const { color, size } = this.app.state;
    // 太さは「今の画面での px」。ワールド単位に換算して保存する
    this.stroke = { tool, color, size: size / this.view.zoom, points: [round2(w.x), round2(w.y)] };
    this.mode = 'draw';
    this.last = pt;
    this.app.ui.closePopover(false);
    this.app.renderer.setActiveStroke(this.stroke);
  }

  extendStroke(pt) {
    if (Math.hypot(pt.x - this.last.x, pt.y - this.last.y) < CONFIG.minPointGap) return;
    const w = this.view.toWorld(pt.x, pt.y);
    this.stroke.points.push(round2(w.x), round2(w.y));
    this.last = pt;
    this.app.renderer.request();
  }

  endStroke() {
    const stroke = this.stroke;
    this.stroke = null;
    this.app.renderer.setActiveStroke(null);
    if (stroke) this.app.commitStroke(stroke);
  }

  cancelStroke() {
    this.stroke = null;
    this.app.renderer.setActiveStroke(null);
    if (this.activeId !== null && this.activeType !== 'touch') {
      try { this.canvas.releasePointerCapture(this.activeId); } catch { /* 無視 */ }
    }
    this.resetGesture();
  }

  /* ----- パン・ピンチ ----- */

  beginPan(pt) {
    this.mode = 'pan';
    this.last = pt;
    this.app.renderer.setRing(null);
    this.app.updateCursor();
  }

  beginPinch() {
    const [a, b] = this.touches.values();
    this.mode = 'pinch';
    this.activeId = null;
    this.activeType = 'touch';
    this.pinch = {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
    };
  }

  updatePinch() {
    const [a, b] = this.touches.values();
    const prev = this.pinch;
    const next = {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      dist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
    };
    // 前回の2本指の中点を基準に、指の間隔の比で拡大縮小し、中点の移動量だけパンする
    this.view.zoomAt(prev.x, prev.y, this.view.zoom * (next.dist / prev.dist));
    this.view.panBy(next.x - prev.x, next.y - prev.y);
    this.pinch = next;
  }

  onWheel(e) {
    e.preventDefault();
    this.app.cancelAnimation();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.view.height : 1;
    let dx = e.deltaX * unit;
    let dy = e.deltaY * unit;

    if (e.ctrlKey || e.metaKey) {
      // トラックパッドのピンチは小さな値で連続して届く。マウスの1ノッチは上限で抑える
      const factor = Math.exp(-clamp(dy, -40, 40) * 0.008);
      const pt = this.point(e);
      this.view.zoomAt(pt.x, pt.y, this.view.zoom * factor);
      return;
    }
    if (e.shiftKey && dx === 0) {
      dx = dy;
      dy = 0;
    }
    this.view.panBy(-dx, -dy);
  }

  onGesture(e, isStart) {
    e.preventDefault();
    if (this.touches.size > 0) return; // iOS のタッチピンチは Pointer Events 側で処理
    if (isStart) {
      this.gestureScale = 1;
      return;
    }
    const factor = e.scale / this.gestureScale;
    this.gestureScale = e.scale;
    const pt = this.point(e);
    this.view.zoomAt(pt.x, pt.y, this.view.zoom * factor);
  }

  /* ----- キーボード ----- */

  onKeyDown(e) {
    const app = this.app;
    if (app.ui.isDialogOpen()) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    const lower = key.length === 1 ? key.toLowerCase() : key;

    if (key === 'Escape') {
      if (app.ui.closePopover(true)) e.preventDefault();
      else if (this.mode === 'draw') {
        this.cancelStroke();
        e.preventDefault();
      }
      return;
    }

    if (mod && !e.altKey && (lower === 'z' || lower === 'y')) {
      e.preventDefault();
      if (lower === 'y' || e.shiftKey) app.redo();
      else app.undo();
      return;
    }
    if (mod || e.altKey) return;

    const target = e.target;
    if (isTextEntry(target)) return;

    if (key === ' ' || e.code === 'Space') {
      // キーボードで操作中のボタン等では、Space を本来の「押す」動作に使う
      if (isControl(target) && isKeyboardFocused(target)) return;
      e.preventDefault();
      this.setSpaceHeld(true);
      return;
    }

    const onCanvas = target === this.canvas || target === document.body || target === document.documentElement;
    const arrowStep = e.shiftKey ? 240 : 60;

    switch (lower) {
      case 'b': app.setTool('brush'); break;
      case 'e': app.setTool('eraser'); break;
      case 'h': app.setTool('hand'); break;
      case '0': app.resetView(); break;
      case '1': app.fitAll(); break;
      case '+':
      case '=': app.zoomBy(1.25); break;
      case '-':
      case '_': app.zoomBy(1 / 1.25); break;
      case '[': app.setSize(app.state.size - (app.state.size > 10 ? 4 : 1)); break;
      case ']': app.setSize(app.state.size + (app.state.size >= 10 ? 4 : 1)); break;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        if (!onCanvas) return;
        const dx = lower === 'ArrowLeft' ? arrowStep : lower === 'ArrowRight' ? -arrowStep : 0;
        const dy = lower === 'ArrowUp' ? arrowStep : lower === 'ArrowDown' ? -arrowStep : 0;
        app.cancelAnimation();
        this.view.panBy(dx, dy);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  }

  onKeyUp(e) {
    if ((e.key === ' ' || e.code === 'Space') && this.spaceHeld) {
      e.preventDefault();
      this.setSpaceHeld(false);
    }
  }

  setSpaceHeld(held) {
    if (this.spaceHeld === held) return;
    this.spaceHeld = held;
    if (held) this.app.renderer.setRing(null);
    this.app.updateCursor();
  }
}

function isTextEntry(el) {
  if (!el || !el.tagName) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && !['range', 'radio', 'checkbox', 'button', 'submit'].includes(el.type);
}

function isControl(el) {
  return Boolean(el && el.closest && el.closest('button, input, select, textarea, a[href], summary'));
}

function isKeyboardFocused(el) {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true; // :focus-visible 非対応なら本来の動作を優先
  }
}

/* ---------------------------------------------------------
   UI: ツールバー・ポップオーバー・通知・ダイアログ
   --------------------------------------------------------- */
class UI {
  constructor(app) {
    this.app = app;
    const $ = (id) => document.getElementById(id);
    this.topbar = $('topbar');
    this.dock = $('dock');
    this.emptyGuide = $('emptyGuide');
    this.saveState = $('saveState');
    this.saveText = $('saveText');
    this.saveIcon = $('saveIconUse');
    this.zoomText = $('zoomText');
    this.zoomReset = $('zoomReset');
    this.stylePopover = $('stylePopover');
    this.morePopover = $('morePopover');
    this.colorBtn = $('colorBtn');
    this.sizeBtn = $('sizeBtn');
    this.styleBtn = $('styleBtn');
    this.moreBtn = $('moreBtn');
    this.customColor = $('customColor');
    this.customSwatch = $('customSwatch');
    this.sizeRange = $('sizeRange');
    this.sizeOutput = $('sizeOutput');
    this.toastEl = $('toast');
    this.dialog = $('clearDialog');
    this.colorInputs = Array.from(document.querySelectorAll('input[name="brushColor"]'));
    this.toolButtons = Array.from(document.querySelectorAll('[data-tool]'));
    this.actionButtons = {};
    document.querySelectorAll('[data-action]').forEach((btn) => {
      (this.actionButtons[btn.dataset.action] ||= []).push(btn);
    });

    this.openPop = null;
    this.dialogReturnFocus = null;
    this.toastTimer = 0;
    this.flashTimer = 0;
    this.applyPlatformLabels();
    this.bind();
  }

  bind() {
    document.addEventListener('click', (e) => this.onClick(e));
    document.addEventListener('pointerdown', (e) => this.onDocumentPointerDown(e), true);
    document.addEventListener('focusin', (e) => this.onFocusIn(e));

    this.colorInputs.forEach((input) => {
      input.addEventListener('change', () => { if (input.checked) this.app.setColor(input.value); });
    });
    this.customColor.addEventListener('input', () => this.app.setColor(this.customColor.value));
    this.customColor.addEventListener('click', () => this.app.setColor(this.customColor.value));
    this.sizeRange.addEventListener('input', () => this.app.setSize(Number(this.sizeRange.value)));
    this.dialog.addEventListener('close', () => this.onDialogClose());
  }

  applyPlatformLabels() {
    if (!IS_MAC) return;
    document.querySelectorAll('[data-mod-key]').forEach((el) => { el.textContent = '⌘'; });
    document.querySelectorAll('[title*="Ctrl"]').forEach((el) => {
      el.title = el.title.replace(/Ctrl/g, '⌘');
    });
  }

  onClick(e) {
    const btn = e.target.closest('button');
    if (!btn || btn.disabled) return;
    if (btn.dataset.tool) {
      this.app.setTool(btn.dataset.tool);
      return;
    }
    const fromPopover = Boolean(btn.closest('.popover'));
    const app = this.app;
    switch (btn.dataset.action) {
      case 'color': this.togglePopover(this.stylePopover, btn, 'color'); break;
      case 'size': this.togglePopover(this.stylePopover, btn, 'size'); break;
      case 'style': this.togglePopover(this.stylePopover, btn, 'both'); break;
      case 'more': this.togglePopover(this.morePopover, btn); break;
      case 'undo': app.undo(); break;
      case 'redo': app.redo(); break;
      case 'export':
        this.closePopover(fromPopover);
        app.exportPng();
        break;
      case 'clear':
        this.closePopover(false);
        this.confirmClear(fromPopover ? this.moreBtn : btn);
        break;
      case 'zoom-in': app.zoomBy(1.25); break;
      case 'zoom-out': app.zoomBy(1 / 1.25); break;
      case 'zoom-reset': app.resetView(); break;
      case 'fit': app.fitAll(); break;
      default: break;
    }
  }

  /* ----- ポップオーバー（一度にひとつ） ----- */

  togglePopover(popover, trigger, mode) {
    if (this.openPop && this.openPop.trigger === trigger) {
      this.closePopover(false);
      return;
    }
    this.closePopover(false);
    if (mode) popover.dataset.mode = mode;
    popover.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    this.openPop = { popover, trigger };

    let focusTarget;
    if (popover === this.stylePopover) {
      focusTarget = mode === 'size'
        ? this.sizeRange
        : this.colorInputs.find((r) => r.checked) || (this.customSwatch.classList.contains('is-selected') ? this.customColor : this.colorInputs[0]);
    } else {
      focusTarget = popover.querySelector('button:not(:disabled)');
    }
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  }

  /** 開いていたら閉じて true を返す */
  closePopover(restoreFocus) {
    if (!this.openPop) return false;
    const { popover, trigger } = this.openPop;
    this.openPop = null;
    popover.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) trigger.focus({ preventScroll: true });
    return true;
  }

  onDocumentPointerDown(e) {
    if (!this.openPop) return;
    const { popover, trigger } = this.openPop;
    if (popover.contains(e.target) || trigger.contains(e.target)) return;
    this.closePopover(false);
  }

  onFocusIn(e) {
    if (!this.openPop) return;
    const { popover, trigger } = this.openPop;
    if (popover.contains(e.target) || trigger.contains(e.target)) return;
    this.closePopover(false);
  }

  /* ----- 全消去の確認 ----- */

  confirmClear(returnFocus) {
    this.dialogReturnFocus = returnFocus;
    if (typeof this.dialog.showModal !== 'function') {
      if (window.confirm('すべて消去しますか？「戻す」で元に戻せます。')) this.app.clearAll();
      return;
    }
    this.dialog.returnValue = '';
    this.dialog.showModal();
  }

  onDialogClose() {
    if (this.dialog.returnValue === 'confirm') this.app.clearAll();
    // 起動ボタンが無効になった場合は、すぐ使える「戻す」へフォーカスを移す
    let target = this.dialogReturnFocus;
    if (!target || target.disabled || target.offsetParent === null) {
      target = (this.actionButtons.undo || []).find((b) => !b.disabled) || this.app.canvas;
    }
    target.focus({ preventScroll: true });
    this.dialogReturnFocus = null;
  }

  isDialogOpen() {
    return this.dialog.open;
  }

  /* ----- 状態の反映 ----- */

  update() {
    const { tool } = this.app.state;
    const drawing = this.app.drawing;
    this.toolButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
    this.setEnabled('undo', drawing.canUndo());
    this.setEnabled('redo', drawing.canRedo());
    this.setEnabled('export', drawing.hasInk());
    this.setEnabled('clear', !drawing.isEmpty());
    this.emptyGuide.classList.toggle('is-hidden', !drawing.isEmpty());
  }

  setEnabled(action, enabled) {
    (this.actionButtons[action] || []).forEach((btn) => { btn.disabled = !enabled; });
  }

  updateStyle() {
    const { color, size } = this.app.state;
    const root = document.documentElement.style;
    root.setProperty('--current-color', color);
    root.setProperty('--current-size', `${size}px`);
    root.setProperty('--glyph-size', `${clamp(size, 3, 16)}px`);

    let preset = null;
    this.colorInputs.forEach((input) => {
      const match = input.value.toLowerCase() === color.toLowerCase();
      input.checked = match;
      if (match) preset = input;
    });
    this.customSwatch.classList.toggle('is-selected', !preset);
    if (!preset && this.customColor.value.toLowerCase() !== color.toLowerCase()) this.customColor.value = color;

    const colorName = preset ? preset.getAttribute('aria-label') : `カスタム色 ${color.toUpperCase()}`;
    this.colorBtn.setAttribute('aria-label', `色（${colorName}）`);
    this.sizeBtn.setAttribute('aria-label', `太さ（${size}px）`);
    this.styleBtn.setAttribute('aria-label', `色・太さ（${colorName}、${size}px）`);
    if (Number(this.sizeRange.value) !== size) this.sizeRange.value = String(size);
    this.sizeRange.setAttribute('aria-valuetext', `${size}px`);
    this.sizeOutput.textContent = `${size}px`;
  }

  updateZoom(zoom) {
    const percent = Math.round(zoom * 100);
    this.zoomText.textContent = `${percent}%`;
    this.zoomReset.setAttribute('aria-label', `100%表示・原点に戻す（現在 ${percent}%）`);
    this.setEnabled('zoom-in', zoom < CONFIG.maxZoom - 1e-6);
    this.setEnabled('zoom-out', zoom > CONFIG.minZoom + 1e-6);
  }

  setSaveState(state) {
    const labels = {
      idle: 'ブラウザー内に自動保存',
      saved: '自動保存済み',
      failed: '保存できません',
    };
    const wasPending = this.saveState.classList.contains('is-pending');
    this.saveState.classList.remove('is-pending');
    this.saveState.dataset.state = state;
    if (this.saveText.textContent !== labels[state]) this.saveText.textContent = labels[state];
    this.saveIcon.setAttribute('href', state === 'failed' ? '#i-alert' : '#i-check');
    this.saveState.title = state === 'failed'
      ? 'この絵はブラウザーに保存されていません。「PNG保存」で書き出してください。'
      : '描いた絵はこのブラウザー内に自動で保存されます';

    if (state === 'saved' && wasPending) {
      this.saveState.classList.add('just-saved');
      clearTimeout(this.flashTimer);
      this.flashTimer = setTimeout(() => this.saveState.classList.remove('just-saved'), 1600);
    }
  }

  setSavePending() {
    this.saveState.classList.add('is-pending');
    this.saveState.classList.remove('just-saved');
  }

  toast(message, { error = false, duration = 2800 } = {}) {
    const el = this.toastEl;
    clearTimeout(this.toastTimer);
    el.textContent = '';
    el.classList.toggle('is-error', error);
    // 同じ文言でも読み上げられるよう、一度空にしてから次のフレームで入れる
    requestAnimationFrame(() => {
      el.textContent = message;
      el.classList.add('is-visible');
    });
    this.toastTimer = setTimeout(() => {
      el.classList.remove('is-visible');
      this.toastTimer = setTimeout(() => { el.textContent = ''; }, 300);
    }, duration);
  }

  /** ヘッダーとツールバーに隠れない表示領域（画面座標） */
  safeArea() {
    const { width, height } = this.app.view;
    const top = Math.min(this.topbar.getBoundingClientRect().bottom + 8, height / 2 - 20);
    const bottom = Math.max(this.dock.getBoundingClientRect().top - 8, top + 40);
    return { left: 16, top, right: Math.max(32, width - 16), bottom };
  }
}

/* ---------------------------------------------------------
   PaintApp: 全体の調停役
   --------------------------------------------------------- */
class PaintApp {
  constructor() {
    this.stage = document.getElementById('stage');
    this.canvas = document.getElementById('inkCanvas');
    this.stageRect = this.stage.getBoundingClientRect();
    this.state = { tool: 'brush', color: DEFAULT_COLOR, size: 6 };
    this.saveStatus = 'idle';
    this.animation = 0;
    this.ready = false;

    this.view = new Viewport(() => this.onViewChange());
    this.drawing = new Drawing(CONFIG.historyLimit);
    this.renderer = new Renderer(document.getElementById('gridCanvas'), this.canvas, this.view, this.drawing);
    this.ui = new UI(this);
    this.saver = new AutoSaver({
      key: CONFIG.storageKey,
      delay: CONFIG.saveDelay,
      serialize: () => this.serialize(),
      onStatus: (status) => this.onSaveStatus(status),
    });
    this.input = new InputController(this, this.canvas);

    const saved = this.saver.load();
    const restored = this.restoreDocument(saved);
    this.resize();
    if (!this.restoreView(saved)) this.resetView(false);

    this.ui.update();
    this.ui.updateStyle();
    this.updateCursor();
    this.bindWindow();
    this.ready = true;

    if (!this.saver.available) this.onSaveStatus('failed');
    else if (restored) this.ui.toast('前回の絵を復元しました');
  }

  bindWindow() {
    window.addEventListener('resize', () => this.resize());
    if ('ResizeObserver' in window) new ResizeObserver(() => this.resize()).observe(this.stage);
    window.addEventListener('pagehide', () => this.saver.flushIfPending());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.saver.flushIfPending();
    });
  }

  resize() {
    const rect = this.stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const v = this.view;
    this.stageRect = rect;
    if (rect.width === v.width && rect.height === v.height && dpr === v.dpr) return;
    v.resize(rect.width, rect.height, dpr);
    this.renderer.resize();
  }

  onViewChange() {
    this.renderer.request({ grid: true, committed: true });
    this.ui.updateZoom(this.view.zoom);
    if (this.ready) this.saver.schedule(false);
  }

  updateCursor() {
    const input = this.input;
    let cursor = 'draw';
    if (input && input.mode === 'pan') cursor = 'grabbing';
    else if ((input && input.spaceHeld) || this.state.tool === 'hand') cursor = 'grab';
    this.stage.dataset.cursor = cursor;
  }

  /* ----- ツール設定 ----- */

  setTool(tool) {
    if (!TOOLS.includes(tool)) return;
    this.state.tool = tool;
    if (tool === 'hand') this.renderer.setRing(null);
    this.ui.update();
    this.updateCursor();
    this.saver.schedule(false);
  }

  setColor(color) {
    if (!HEX_COLOR.test(color)) return;
    this.state.color = color.toUpperCase();
    if (this.state.tool !== 'brush') this.setTool('brush');
    this.ui.updateStyle();
    this.saver.schedule(false);
  }

  setSize(size) {
    const next = clamp(Math.round(size), CONFIG.minBrush, CONFIG.maxBrush);
    if (!Number.isFinite(next)) return;
    this.state.size = next;
    if (this.renderer.ring) this.renderer.setRing({ ...this.renderer.ring, size: next });
    this.ui.updateStyle();
    this.saver.schedule(false);
  }

  /* ----- 描画と履歴 ----- */

  commitStroke(stroke) {
    stroke.bounds = computeBounds(stroke);
    this.drawing.add(stroke);
    this.renderer.appendStroke(stroke);
    this.afterDocumentChange();
  }

  undo() {
    if (this.input.mode === 'draw') return;
    const action = this.drawing.undo();
    if (!action) return;
    this.renderer.request({ committed: true });
    this.afterDocumentChange();
    if (action.type === 'clear') this.ui.toast('全消去を元に戻しました');
  }

  redo() {
    if (this.input.mode === 'draw') return;
    const action = this.drawing.redo();
    if (!action) return;
    this.renderer.request({ committed: true });
    this.afterDocumentChange();
    if (action.type === 'clear') this.ui.toast('もう一度すべて消去しました');
  }

  clearAll() {
    if (!this.drawing.clear()) return;
    this.renderer.request({ committed: true });
    this.afterDocumentChange();
    this.ui.toast('すべて消去しました。「戻す」で元に戻せます');
  }

  afterDocumentChange() {
    this.ui.update();
    this.saver.schedule(true);
  }

  /* ----- 表示操作 ----- */

  cancelAnimation() {
    if (this.animation) cancelAnimationFrame(this.animation);
    this.animation = 0;
  }

  /** 目標の表示へ移る。倍率は対数、中心はワールド座標で補間して自然に動かす */
  animateTo(x, y, zoom, animate = true) {
    this.cancelAnimation();
    const v = this.view;
    const targetZoom = clampZoom(zoom);
    if (!animate || reducedMotion.matches) {
      v.set(x, y, targetZoom);
      return;
    }
    const halfW = v.width / 2;
    const halfH = v.height / 2;
    const from = { c: v.centerWorld(), z: v.zoom };
    const to = { c: { x: (halfW - x) / targetZoom, y: (halfH - y) / targetZoom }, z: targetZoom };
    const start = performance.now();
    const duration = 240;

    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const k = 1 - Math.pow(1 - t, 3);
      const z = Math.exp(lerp(Math.log(from.z), Math.log(to.z), k));
      const cx = lerp(from.c.x, to.c.x, k);
      const cy = lerp(from.c.y, to.c.y, k);
      v.set(halfW - cx * z, halfH - cy * z, z);
      this.animation = t < 1 ? requestAnimationFrame(step) : 0;
    };
    this.animation = requestAnimationFrame(step);
  }

  /** 100%・ワールド原点を表示領域の中央へ */
  resetView(animate = true) {
    const a = this.ui.safeArea();
    this.animateTo((a.left + a.right) / 2, (a.top + a.bottom) / 2, 1, animate);
  }

  /** 描いた範囲全体が収まるように表示 */
  fitAll() {
    const b = this.drawing.inkBounds();
    if (!b) {
      this.resetView();
      return;
    }
    const a = this.ui.safeArea();
    const pad = 24;
    const areaW = Math.max(40, a.right - a.left - pad * 2);
    const areaH = Math.max(40, a.bottom - a.top - pad * 2);
    const zoom = clampZoom(Math.min(areaW / Math.max(1, b.maxX - b.minX), areaH / Math.max(1, b.maxY - b.minY)));
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    this.animateTo((a.left + a.right) / 2 - cx * zoom, (a.top + a.bottom) / 2 - cy * zoom, zoom);
  }

  /** 表示領域の中央を基準に拡大縮小。100%付近では100%に吸着する */
  zoomBy(factor) {
    const a = this.ui.safeArea();
    const sx = (a.left + a.right) / 2;
    const sy = (a.top + a.bottom) / 2;
    let zoom = this.view.zoom * factor;
    if (Math.abs(zoom - 1) < 0.06) zoom = 1;
    zoom = clampZoom(zoom);
    const anchor = this.view.toWorld(sx, sy);
    this.animateTo(sx - anchor.x * zoom, sy - anchor.y * zoom, zoom);
  }

  /* ----- 書き出し ----- */

  async exportPng() {
    const bounds = this.drawing.inkBounds();
    if (!bounds) return;
    try {
      const blob = await renderPng(this.drawing.strokes, bounds);
      downloadBlob(blob, exportFileName());
      this.ui.toast('PNGを保存しました');
    } catch (error) {
      console.error(error);
      this.ui.toast('PNGを作成できませんでした', { error: true });
    }
  }

  /* ----- 保存・復元 ----- */

  serialize() {
    const c = this.view.centerWorld();
    return {
      v: 1,
      view: { cx: round2(c.x), cy: round2(c.y), z: Math.round(this.view.zoom * 10000) / 10000 },
      settings: { ...this.state },
      strokes: this.drawing.strokes.map((s) => ({
        t: s.tool === 'eraser' ? 'e' : 'b',
        c: s.color,
        w: Math.round(s.size * 1000) / 1000,
        p: s.points,
      })),
    };
  }

  restoreDocument(saved) {
    if (!saved || saved.v !== 1) return false;
    const strokes = Array.isArray(saved.strokes) ? saved.strokes.map(parseStroke).filter(Boolean) : [];
    this.drawing.load(strokes);
    const s = saved.settings || {};
    if (TOOLS.includes(s.tool)) this.state.tool = s.tool;
    if (HEX_COLOR.test(s.color)) this.state.color = s.color.toUpperCase();
    if (Number.isFinite(s.size)) this.state.size = clamp(Math.round(s.size), CONFIG.minBrush, CONFIG.maxBrush);
    return strokes.length > 0;
  }

  restoreView(saved) {
    const v = saved && saved.view;
    if (!v || ![v.cx, v.cy, v.z].every(Number.isFinite)) return false;
    const zoom = clampZoom(v.z);
    this.view.set(this.view.width / 2 - v.cx * zoom, this.view.height / 2 - v.cy * zoom, zoom);
    return true;
  }

  onSaveStatus(status) {
    if (status === 'pending') {
      this.ui.setSavePending();
      return;
    }
    const previous = this.saveStatus;
    this.saveStatus = status;
    this.ui.setSaveState(status);
    if (status === 'failed' && previous !== 'failed') {
      this.ui.toast('ブラウザーに保存できませんでした。絵を残すには「PNG保存」を使ってください。', { error: true, duration: 7000 });
    } else if (status === 'saved' && previous === 'failed') {
      this.ui.toast('自動保存を再開しました');
    }
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.paintApp = new PaintApp();
});
