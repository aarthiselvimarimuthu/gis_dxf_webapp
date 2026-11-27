/* =====================================================================
   CadViewer – lightweight 2D CAD canvas
   - world coordinates (Y up), zoom at cursor, pan, zoom window, extents
   - per-layer visibility, true DXF colours or layer tint, polygon fill
   - entity picking with selection highlight and grips
   - adaptive grid, UCS icon, scale bar, crosshair cursor
   ===================================================================== */
(function () {
  "use strict";

  const PALETTE = ["#39ff88", "#4dc9ff", "#ffcc33", "#ff5c8a", "#b388ff", "#ff8a3d", "#3dffe0", "#e6ff4d", "#ff6bff", "#8cff4d", "#6b9dff", "#ffd5a1"];
  const NEON = "#39ff88";
  const MIN_SCALE = 1e-12, MAX_SCALE = 1e10;
  const HEAVY_MS = 32;           // above this render time, interactive frames use a bitmap
  const HOVER_VERTEX_LIMIT = 400000;

  function hexToRgba(hex, a) {
    const h = hex.replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map(c => c + c).join("") : h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }

  function segDist2(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const x = ax + t * dx - px, y = ay + t * dy - py;
    return x * x + y * y;
  }

  function pointInRing(px, py, p) {
    let inside = false;
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = p[2 * i], yi = p[2 * i + 1], xj = p[2 * j], yj = p[2 * j + 1];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  class CadViewer {
    constructor(el, options) {
      this.el = el;
      this.kind = options.kind;             // "input" | "output"
      this.canvas = el.querySelector(".vp-canvas");
      this.overlay = el.querySelector(".vp-overlay");
      this.ctx = this.canvas.getContext("2d");
      this.octx = this.overlay.getContext("2d");
      this.opts = { grid: true, fill: false, tint: false };
      this.data = null;
      this.layers = [];
      this.origin = [0, 0];
      this.view = { cx: 0, cy: 0, s: 1 };
      this.fitScale = 1;
      this.mode = "select";
      this.cursor = null;
      this.selected = null;
      this.hover = null;
      this.vertexCount = 0;
      this.onCursor = options.onCursor || (() => {});
      this.onSelect = options.onSelect || (() => {});
      this.onViewChange = options.onViewChange || (() => {});
      this.onModeDone = options.onModeDone || (() => {});
      this.onFocus = options.onFocus || (() => {});
      this._raf = 0;
      this._needFull = true;
      this._lastMs = 0;
      this._snap = document.createElement("canvas");
      this._snapView = null;
      this._idleTimer = 0;
      this._pointers = new Map();
      this._drag = null;
      this._lastMiddle = 0;
      this._resize();
      new ResizeObserver(() => {
        const wasHidden = this.W < 4 || this.H < 4;
        this._resize();
        if (wasHidden && this.data) this.fit(true);     // data arrived while the viewport was hidden
        else this.render(true);
      }).observe(el);
      this._bind();
    }

    /* ------------------------------------------------------------ data */
    setData(preview) {
      this.data = preview;
      this.selected = this.hover = null;
      this.layers = [];
      this.vertexCount = 0;
      if (!preview) { this.el.classList.remove("has-data"); this.render(true); return; }
      this.origin = preview.origin;
      preview.layers.forEach((L, li) => {
        const layer = {
          name: L.name, index: li, entities: L.entities || 0,
          color: L.color || null, meta: L.meta || {},
          tint: PALETTE[li % PALETTE.length],
          visible: L.meta && (L.meta.on === false || L.meta.frozen) ? false : true,
          items: [], strokes: new Map(), fill: null,
          bbox: [Infinity, Infinity, -Infinity, -Infinity],
          counts: { paths: L.paths.length, points: L.points.length, texts: (L.texts || []).length },
        };
        const grow = (b) => {
          if (b[0] < layer.bbox[0]) layer.bbox[0] = b[0];
          if (b[1] < layer.bbox[1]) layer.bbox[1] = b[1];
          if (b[2] > layer.bbox[2]) layer.bbox[2] = b[2];
          if (b[3] > layer.bbox[3]) layer.bbox[3] = b[3];
        };
        let fill = null;
        for (const it of L.paths) {
          const p = it.p;
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          const key = it.k || "";
          let path = layer.strokes.get(key);
          if (!path) { path = new Path2D(); layer.strokes.set(key, path); }
          path.moveTo(p[0], p[1]);
          for (let i = 0; i < p.length; i += 2) {
            const x = p[i], y = p[i + 1];
            if (i) path.lineTo(x, y);
            if (x < x0) x0 = x; if (x > x1) x1 = x;
            if (y < y0) y0 = y; if (y > y1) y1 = y;
          }
          if (it.c) {
            path.closePath();
            if (!fill) fill = new Path2D();
            fill.moveTo(p[0], p[1]);
            for (let i = 2; i < p.length; i += 2) fill.lineTo(p[i], p[i + 1]);
            fill.closePath();
          }
          const item = { type: "path", layer, ref: it.r, closed: !!it.c, p, k: it.k, bbox: [x0, y0, x1, y1] };
          layer.items.push(item); grow(item.bbox);
          this.vertexCount += p.length / 2;
        }
        layer.fill = fill;
        for (const it of L.points) {
          const item = { type: "point", layer, ref: it.r, p: it.p, k: it.k, bbox: [it.p[0], it.p[1], it.p[0], it.p[1]] };
          layer.items.push(item); grow(item.bbox); this.vertexCount += 1;
        }
        for (const it of (L.texts || [])) {
          const w = it.h * Math.max(1, String(it.t).length) * 0.6;
          const item = { type: "text", layer, ref: it.r, p: it.p, t: it.t, h: it.h, a: it.a || 0, k: it.k, bbox: [it.p[0], it.p[1], it.p[0] + w, it.p[1] + it.h] };
          layer.items.push(item); grow(item.bbox);
        }
        this.layers.push(layer);
      });
      this.el.classList.add("has-data");
      this.fit(true);
    }

    clear() { this.setData(null); }

    /* --------------------------------------------------------- options */
    setOptions(o) { Object.assign(this.opts, o); this.render(true); }

    layerColor(layer) {
      if (this.kind === "input" || this.opts.tint || !layer.color) return layer.tint;
      return layer.color;
    }

    getLayers() {
      return this.layers.map(l => ({
        name: l.name, visible: l.visible, color: this.layerColor(l), entities: l.entities,
        counts: l.counts, meta: l.meta, hasData: l.items.length > 0,
      }));
    }

    setLayerVisible(name, visible) {
      const l = this.layers.find(x => x.name === name);
      if (l) { l.visible = visible; if (this.selected && this.selected.layer === l && !visible) this.select(null); this.render(true); }
    }
    setAllLayers(fn) { this.layers.forEach(l => { l.visible = fn(l); }); this.render(true); }

    /* ------------------------------------------------------------ view */
    _resize() {
      const r = this.el.getBoundingClientRect();
      this.W = Math.max(1, r.width); this.H = Math.max(1, r.height);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      for (const c of [this.canvas, this.overlay]) {
        c.width = Math.round(this.W * this.dpr); c.height = Math.round(this.H * this.dpr);
      }
      this._snapView = null;
    }

    extents(onlyVisible) {
      let b = [Infinity, Infinity, -Infinity, -Infinity];
      for (const l of this.layers) {
        if ((onlyVisible && !l.visible) || !l.items.length) continue;
        b = [Math.min(b[0], l.bbox[0]), Math.min(b[1], l.bbox[1]), Math.max(b[2], l.bbox[2]), Math.max(b[3], l.bbox[3])];
      }
      if (!isFinite(b[0])) return null;
      return b;
    }

    _fitBox(b, margin) {
      const ox = this.origin[0], oy = this.origin[1];
      let w = b[2] - b[0], h = b[3] - b[1];
      if (w <= 0 && h <= 0) { w = h = 100; }
      // keep the drawing clear of the navigation bar on the right edge
      const inset = margin > 0 && this.W > 300 ? 48 : 0;
      const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.min(((this.W - inset) * (1 - margin)) / (w || h), (this.H * (1 - margin)) / (h || w))));
      return { cx: ox + (b[0] + b[2]) / 2 + inset / 2 / s, cy: oy + (b[1] + b[3]) / 2, s };
    }

    fit(initial) {
      const b = this.extents(!initial) || this.extents(false);
      if (!b) { this.render(true); return; }
      this.view = this._fitBox(b, 0.1);
      const all = this.extents(false);
      this.fitScale = all ? this._fitBox(all, 0.1).s : this.view.s;
      this._changed(true);
    }

    zoomToBox(b) { this.view = this._fitBox(b, 0.2); this._changed(true); }

    zoomToLayer(name) {
      const l = this.layers.find(x => x.name === name);
      if (l && l.items.length) this.zoomToBox(l.bbox);
    }

    zoomBy(f, sx, sy) {
      const v = this.view;
      if (sx === undefined) { sx = this.W / 2; sy = this.H / 2; }
      const wx = (sx - this.W / 2) / v.s + v.cx, wy = (this.H / 2 - sy) / v.s + v.cy;
      const s = Math.max(MIN_SCALE, Math.min(MAX_SCALE, v.s * f));
      this.view = { s, cx: wx - (sx - this.W / 2) / s, cy: wy - (this.H / 2 - sy) / s };
      this._changed(false);
    }

    setView(v, silent) {
      this.view = { cx: v.cx, cy: v.cy, s: v.s };
      if (silent) this._schedule(false); else this._changed(false);
    }

    _changed(full) {
      this._schedule(full);
      this.onViewChange(this.view, this);
    }

    toWorld(sx, sy) {
      const v = this.view;
      return [(sx - this.W / 2) / v.s + v.cx, (this.H / 2 - sy) / v.s + v.cy];
    }

    toScreenRel(rx, ry) {
      const v = this.view;
      return [(rx + this.origin[0] - v.cx) * v.s + this.W / 2, this.H / 2 - (ry + this.origin[1] - v.cy) * v.s];
    }

    zoomPercent() { return this.fitScale ? (this.view.s / this.fitScale) * 100 : 100; }

    setMode(m) { this.mode = m; this._drawOverlay(); }

    /* --------------------------------------------------------- render */
    render(full) { this._schedule(full !== false); }

    _schedule(full) {
      if (full) this._needFull = true;
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        const heavy = this._lastMs > HEAVY_MS && this._snapView && !this._needFull;
        if (heavy) {
          this._blit();
          clearTimeout(this._idleTimer);
          this._idleTimer = setTimeout(() => this.render(true), 140);
        } else {
          this._renderFull();
        }
        this._drawOverlay();
      });
      if (!full && this._lastMs <= HEAVY_MS) this._needFull = true;
    }

    _blit() {
      const ctx = this.ctx, v = this.view, s0 = this._snapView;
      const k = v.s / s0.s;
      const tx = (this.W / 2) * (1 - k) + (s0.cx - v.cx) * v.s;
      const ty = (this.H / 2) * (1 - k) - (s0.cy - v.cy) * v.s;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#050607";
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.setTransform(k, 0, 0, k, tx * this.dpr, ty * this.dpr);
      ctx.drawImage(this._snap, 0, 0);
    }

    _renderFull() {
      const t0 = performance.now();
      this._needFull = false;
      const ctx = this.ctx, dpr = this.dpr, v = this.view, W = this.W, H = this.H;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = "#050607";
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      if (this.opts.grid) this._drawGrid();
      if (!this.data) return;

      const ox = this.origin[0], oy = this.origin[1];
      const tx = ((ox - v.cx) * v.s + W / 2) * dpr;
      const ty = (H / 2 + (v.cy - oy) * v.s) * dpr;
      ctx.setTransform(v.s * dpr, 0, 0, -v.s * dpr, tx, ty);
      ctx.lineWidth = 1 / v.s;
      ctx.lineJoin = "round"; ctx.lineCap = "round";

      for (const l of this.layers) {
        if (!l.visible) continue;
        const color = this.layerColor(l);
        if (this.opts.fill && l.fill) {
          ctx.fillStyle = hexToRgba(color, 0.13);
          ctx.fill(l.fill, "evenodd");
        }
        for (const [key, path] of l.strokes) {
          ctx.strokeStyle = key && !this.opts.tint && this.kind === "output" ? key : color;
          ctx.stroke(path);
        }
      }

      // points & text in screen space
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      for (const l of this.layers) {
        if (!l.visible) continue;
        const color = this.layerColor(l);
        for (const it of l.items) {
          if (it.type === "point") {
            const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
            if (sx < -4 || sy < -4 || sx > W + 4 || sy > H + 4) continue;
            ctx.fillStyle = it.k && !this.opts.tint && this.kind === "output" ? it.k : color;
            ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
          } else if (it.type === "text") {
            const px = it.h * v.s;
            if (px < 4 || px > 2000) continue;
            const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
            ctx.save();
            ctx.translate(sx, sy); ctx.rotate((-it.a * Math.PI) / 180);
            ctx.fillStyle = it.k && !this.opts.tint ? it.k : color;
            ctx.font = `${px}px "Segoe UI", sans-serif`;
            ctx.fillText(it.t, 0, 0);
            ctx.restore();
          }
        }
      }

      // keep a bitmap for fast interactive frames on heavy drawings
      this._lastMs = performance.now() - t0;
      if (this._lastMs > HEAVY_MS) {
        if (this._snap.width !== this.canvas.width || this._snap.height !== this.canvas.height) {
          this._snap.width = this.canvas.width; this._snap.height = this.canvas.height;
        }
        const sctx = this._snap.getContext("2d");
        sctx.setTransform(1, 0, 0, 1, 0, 0);
        sctx.drawImage(this.canvas, 0, 0);
        this._snapView = { ...v };
      } else {
        this._snapView = null;
      }
    }

    _drawGrid() {
      const ctx = this.ctx, dpr = this.dpr, v = this.view, W = this.W, H = this.H;
      const major = niceStep(80 / v.s);
      const minor = major / 5;
      const [wx0, wy1] = this.toWorld(0, 0);
      const [wx1, wy0] = this.toWorld(W, H);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const lines = (step, style) => {
        if (step * v.s < 9) return;
        ctx.beginPath();
        for (let x = Math.ceil(wx0 / step) * step; x <= wx1; x += step) {
          const sx = Math.round((x - v.cx) * v.s + W / 2) + 0.5;
          ctx.moveTo(sx, 0); ctx.lineTo(sx, H);
        }
        for (let y = Math.ceil(wy0 / step) * step; y <= wy1; y += step) {
          const sy = Math.round(H / 2 - (y - v.cy) * v.s) + 0.5;
          ctx.moveTo(0, sy); ctx.lineTo(W, sy);
        }
        ctx.strokeStyle = style; ctx.lineWidth = 1; ctx.stroke();
      };
      lines(minor, "rgba(255,255,255,0.028)");
      lines(major, "rgba(57,255,136,0.075)");
    }

    _drawOverlay() {
      const o = this.octx, dpr = this.dpr, W = this.W, H = this.H;
      o.setTransform(1, 0, 0, 1, 0, 0);
      o.clearRect(0, 0, this.overlay.width, this.overlay.height);
      o.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (this.data) {
        if (this.hover && this.hover !== this.selected) this._drawItem(o, this.hover, false);
        if (this.selected) this._drawItem(o, this.selected, true);
      }
      this._drawUcs(o);
      if (this.data) this._drawScaleBar(o);

      // zoom-window rectangle
      if (this._drag && this._drag.kind === "window") {
        const d = this._drag;
        const x = Math.min(d.x0, d.x1), y = Math.min(d.y0, d.y1), w = Math.abs(d.x1 - d.x0), h = Math.abs(d.y1 - d.y0);
        o.fillStyle = "rgba(57,255,136,0.07)"; o.fillRect(x, y, w, h);
        o.setLineDash([5, 4]); o.strokeStyle = NEON; o.lineWidth = 1; o.strokeRect(x + 0.5, y + 0.5, w, h); o.setLineDash([]);
      }

      // crosshair
      if (this.cursor) {
        const [cx, cy] = this.cursor;
        const x = Math.round(cx) + 0.5, y = Math.round(cy) + 0.5;
        o.strokeStyle = "rgba(230,240,235,0.85)"; o.lineWidth = 1;
        o.beginPath();
        if (this.mode === "pan" || (this._drag && this._drag.kind === "pan" && this._drag.moved)) {
          o.arc(x, y, 7, 0, Math.PI * 2);
          o.moveTo(x - 12, y); o.lineTo(x - 9, y); o.moveTo(x + 9, y); o.lineTo(x + 12, y);
          o.moveTo(x, y - 12); o.lineTo(x, y - 9); o.moveTo(x, y + 9); o.lineTo(x, y + 12);
        } else {
          const L = 34, gap = 5;
          o.moveTo(x - L, y); o.lineTo(x - gap, y); o.moveTo(x + gap, y); o.lineTo(x + L, y);
          o.moveTo(x, y - L); o.lineTo(x, y - gap); o.moveTo(x, y + gap); o.lineTo(x, y + L);
          o.rect(x - gap, y - gap, gap * 2, gap * 2);
          if (this.mode === "window") { o.moveTo(x + 10, y + 10); o.rect(x + 10, y + 10, 10, 7); }
        }
        o.stroke();
      }
    }

    _drawItem(o, it, selected) {
      if (!it.layer.visible) return;
      o.save();
      o.lineJoin = "round"; o.lineCap = "round";
      if (it.type === "path") {
        o.beginPath();
        for (let i = 0; i < it.p.length; i += 2) {
          const [sx, sy] = this.toScreenRel(it.p[i], it.p[i + 1]);
          if (i) o.lineTo(sx, sy); else o.moveTo(sx, sy);
        }
        if (it.closed) o.closePath();
        if (selected) {
          if (it.closed) { o.fillStyle = "rgba(57,255,136,0.10)"; o.fill("evenodd"); }
          o.shadowColor = NEON; o.shadowBlur = 10;
          o.strokeStyle = NEON; o.lineWidth = 2; o.stroke();
          o.shadowBlur = 0;
          o.setLineDash([6, 4]); o.strokeStyle = "#eafff2"; o.lineWidth = 1; o.stroke(); o.setLineDash([]);
          // grips: only where vertices are at least 14 px apart on screen
          o.fillStyle = "#0b1f13"; o.strokeStyle = NEON; o.lineWidth = 1;
          let lx = -1e9, ly = -1e9, drawn = 0;
          for (let i = 0; i < it.p.length && drawn < 2000; i += 2) {
            const [sx, sy] = this.toScreenRel(it.p[i], it.p[i + 1]);
            if (sx < -5 || sy < -5 || sx > this.W + 5 || sy > this.H + 5) continue;
            if (Math.abs(sx - lx) < 14 && Math.abs(sy - ly) < 14) continue;
            o.fillRect(sx - 3, sy - 3, 6, 6); o.strokeRect(sx - 3 + 0.5, sy - 3 + 0.5, 5, 5);
            lx = sx; ly = sy; drawn++;
          }
        } else {
          o.strokeStyle = "rgba(57,255,136,0.75)"; o.lineWidth = 2.2; o.setLineDash([4, 3]); o.stroke();
        }
      } else {
        const [sx, sy] = this.toScreenRel(it.p[0], it.p[1]);
        o.strokeStyle = NEON; o.lineWidth = selected ? 2 : 1.4;
        if (selected) { o.shadowColor = NEON; o.shadowBlur = 10; }
        o.strokeRect(sx - 6, sy - 6, 12, 12);
      }
      o.restore();
    }

    _drawUcs(o) {
      const x = 22, y = this.H - 22;
      o.save();
      o.lineWidth = 1.6; o.strokeStyle = "#ff5468"; o.fillStyle = "#ff5468";
      o.beginPath(); o.moveTo(x, y); o.lineTo(x + 34, y); o.stroke();
      o.beginPath(); o.moveTo(x + 40, y); o.lineTo(x + 32, y - 4); o.lineTo(x + 32, y + 4); o.closePath(); o.fill();
      o.strokeStyle = NEON; o.fillStyle = NEON;
      o.beginPath(); o.moveTo(x, y); o.lineTo(x, y - 34); o.stroke();
      o.beginPath(); o.moveTo(x, y - 40); o.lineTo(x - 4, y - 32); o.lineTo(x + 4, y - 32); o.closePath(); o.fill();
      o.fillStyle = "#8a959c"; o.font = '10px "JetBrains Mono", Consolas, monospace';
      o.fillText("X", x + 43, y + 4); o.fillText("Y", x - 3, y - 44);
      o.strokeStyle = "#8a959c"; o.lineWidth = 1; o.strokeRect(x - 3.5, y - 3.5, 7, 7);
      o.restore();
    }

    _drawScaleBar(o) {
      const v = this.view;
      const unitsFor100 = 120 / v.s;
      const step = niceStep(unitsFor100);
      const px = step * v.s;
      const x = this.W - 58 - px, y = this.H - 20;
      o.save();
      o.strokeStyle = "#9aa6ad"; o.fillStyle = "#9aa6ad"; o.lineWidth = 1;
      o.beginPath();
      o.moveTo(x + 0.5, y - 5); o.lineTo(x + 0.5, y + 0.5); o.lineTo(x + px + 0.5, y + 0.5); o.lineTo(x + px + 0.5, y - 5);
      o.moveTo(x + px / 2 + 0.5, y - 3); o.lineTo(x + px / 2 + 0.5, y);
      o.stroke();
      o.fillStyle = "rgba(57,255,136,0.5)"; o.fillRect(x + 1, y - 2, px / 2, 2);
      o.fillStyle = "#9aa6ad"; o.font = '10px "JetBrains Mono", Consolas, monospace'; o.textAlign = "center";
      const label = step >= 1 ? step.toLocaleString() : step.toPrecision(1);
      o.fillText(label + " units", x + px / 2, y - 8);
      o.restore();
    }

    /* ------------------------------------------------------------ pick */
    pick(sx, sy, tolPx) {
      if (!this.data) return null;
      const [wx, wy] = this.toWorld(sx, sy);
      const rx = wx - this.origin[0], ry = wy - this.origin[1];
      const tol = (tolPx || 6) / this.view.s, tol2 = tol * tol;
      let best = null, bestD = tol2;
      let inside = null, insideArea = Infinity;
      for (let li = this.layers.length - 1; li >= 0; li--) {
        const l = this.layers[li];
        if (!l.visible) continue;
        const b = l.bbox;
        if (rx < b[0] - tol || rx > b[2] + tol || ry < b[1] - tol || ry > b[3] + tol) continue;
        for (const it of l.items) {
          const bb = it.bbox;
          if (rx < bb[0] - tol || rx > bb[2] + tol || ry < bb[1] - tol || ry > bb[3] + tol) continue;
          if (it.type === "path") {
            const p = it.p, n = p.length;
            for (let i = 2; i < n; i += 2) {
              const d = segDist2(rx, ry, p[i - 2], p[i - 1], p[i], p[i + 1]);
              if (d < bestD) { bestD = d; best = it; }
            }
            if (it.closed) {
              const d = segDist2(rx, ry, p[n - 2], p[n - 1], p[0], p[1]);
              if (d < bestD) { bestD = d; best = it; }
              if (!best || best !== it) {
                const area = (bb[2] - bb[0]) * (bb[3] - bb[1]);
                if (area < insideArea && pointInRing(rx, ry, p)) { inside = it; insideArea = area; }
              }
            }
          } else {
            const dx = it.p[0] - rx, dy = it.p[1] - ry;
            const d = it.type === "text" ? 0 : dx * dx + dy * dy;
            if (d < bestD || (it.type === "text" && rx >= bb[0] && rx <= bb[2] && ry >= bb[1] && ry <= bb[3])) { bestD = d; best = it; }
          }
        }
      }
      return best || inside;
    }

    select(item, silent) {
      this.selected = item;
      this._drawOverlay();
      if (!silent) this.onSelect(item, this);
    }

    selectRef(ref) {
      for (const l of this.layers) for (const it of l.items) if (String(it.ref) === String(ref)) { this.select(it, true); return it; }
      this.select(null, true);
      return null;
    }

    findByRef(layerName, ref) {
      const l = this.layers.find(x => x.name === layerName);
      return l ? l.items.find(it => String(it.ref) === String(ref)) || null : null;
    }

    zoomToItem(it) {
      if (!it) return;
      const b = it.bbox;
      const pad = Math.max(b[2] - b[0], b[3] - b[1]) || 10;
      this.zoomToBox([b[0] - pad * 0.1, b[1] - pad * 0.1, b[2] + pad * 0.1, b[3] + pad * 0.1]);
    }

    /* ---------------------------------------------------------- events */
    _bind() {
      const c = this.canvas;
      c.addEventListener("contextmenu", e => e.preventDefault());
      c.addEventListener("wheel", e => {
        e.preventDefault();
        const r = c.getBoundingClientRect();
        const dy = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        this.zoomBy(Math.exp(-dy * 0.0016), e.clientX - r.left, e.clientY - r.top);
        this.onFocus(this);
      }, { passive: false });

      c.addEventListener("pointerdown", e => {
        c.setPointerCapture(e.pointerId);
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        this._pointers.set(e.pointerId, { x, y });
        this.onFocus(this);
        if (this._pointers.size === 2) {           // pinch
          const [a, b] = [...this._pointers.values()];
          this._drag = { kind: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y), s0: this.view.s, moved: true };
          return;
        }
        if (e.button === 1) {
          e.preventDefault();
          const now = performance.now();
          if (now - this._lastMiddle < 350) { this.fit(); this._lastMiddle = 0; return; }   // AutoCAD: double-middle = extents
          this._lastMiddle = now;
        }
        if (e.button === 2) { this.select(null); if (this.mode !== "select") this.onModeDone(); return; }
        const kind = e.button === 0 && this.mode === "window" ? "window" : "pan";
        this._drag = { kind, x0: x, y0: y, x1: x, y1: y, lx: x, ly: y, moved: false, button: e.button, force: e.button === 1 || this.mode === "pan" };
      });

      c.addEventListener("pointermove", e => {
        const r = c.getBoundingClientRect();
        const x = e.clientX - r.left, y = e.clientY - r.top;
        this.cursor = [x, y];
        const w = this.toWorld(x, y);
        this.onCursor(w[0], w[1], this);
        if (this._pointers.has(e.pointerId)) this._pointers.set(e.pointerId, { x, y });
        const d = this._drag;
        if (d && d.kind === "pinch" && this._pointers.size === 2) {
          const [a, b] = [...this._pointers.values()];
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          this.zoomBy((d.s0 * dist) / d.d0 / this.view.s, (a.x + b.x) / 2, (a.y + b.y) / 2);
          return;
        }
        if (d) {
          if (!d.moved && Math.hypot(x - d.x0, y - d.y0) > 3) d.moved = true;
          if (d.kind === "window") { d.x1 = x; d.y1 = y; this._drawOverlay(); return; }
          if (d.moved) {
            this.view = { ...this.view, cx: this.view.cx - (x - d.lx) / this.view.s, cy: this.view.cy + (y - d.ly) / this.view.s };
            d.lx = x; d.ly = y;
            this._changed(false);
            return;
          }
        }
        if (this.data && this.vertexCount <= HOVER_VERTEX_LIMIT && !d) {
          const h = this.pick(x, y, 5);
          if (h !== this.hover) { this.hover = h; c.style.cursor = "none"; }
        }
        this._drawOverlay();
      });

      const end = e => {
        const d = this._drag;
        this._pointers.delete(e.pointerId);
        if (!d) return;
        if (d.kind === "pinch") { if (this._pointers.size === 0) this._drag = null; return; }
        this._drag = null;
        if (d.kind === "window") {
          if (d.moved && Math.abs(d.x1 - d.x0) > 4 && Math.abs(d.y1 - d.y0) > 4) {
            const [ax, ay] = this.toWorld(Math.min(d.x0, d.x1), Math.max(d.y0, d.y1));
            const [bx, by] = this.toWorld(Math.max(d.x0, d.x1), Math.min(d.y0, d.y1));
            const ox = this.origin[0], oy = this.origin[1];
            this.view = this._fitBox([ax - ox, ay - oy, bx - ox, by - oy], 0);
            this._changed(true);
            this.onModeDone();
          }
          this._drawOverlay();
          return;
        }
        if (!d.moved && d.button === 0 && this.mode === "select") {
          const r = c.getBoundingClientRect();
          this.select(this.pick(e.clientX - r.left, e.clientY - r.top, 6));
        }
        if (d.moved) this.render(true);
        this._drawOverlay();
      };
      c.addEventListener("pointerup", end);
      c.addEventListener("pointercancel", end);
      c.addEventListener("pointerleave", () => { if (!this._drag) { this.cursor = null; this.hover = null; this._drawOverlay(); this.onCursor(null, null, this); } });
    }
  }

  CadViewer.PALETTE = PALETTE;
  window.CadViewer = CadViewer;
})();
