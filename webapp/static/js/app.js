/* =====================================================================
   GIS2DXF Workspace – UI controller
   ===================================================================== */
(function () {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
  const BUSY = ["inspecting", "queued", "converting"];

  /* ------------------------------------------------------------- utils */
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtBytes = b => {
    if (b == null) return "—";
    const u = ["B", "KB", "MB", "GB"]; let i = 0; let v = b;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i ? (v < 10 ? 2 : 1) : 0)} ${u[i]}`;
  };
  const fmtNum = (n, d) => n == null || !isFinite(n) ? "—" : Number(n).toLocaleString(undefined, { maximumFractionDigits: d == null ? 3 : d, minimumFractionDigits: d && d > 0 ? Math.min(d, 2) : 0 });
  const fmtTime = t => new Date(t * 1000).toLocaleTimeString([], { hour12: false });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  // same rules as converter.clean_layer_name()
  const cleanLayerName = n => { let s = String(n).trim(); for (const ch of '<>/\\":;?*|=\',') s = s.split(ch).join("_"); return s || "GIS_DATA"; };

  async function api(url, opts) {
    const o = Object.assign({ headers: {} }, opts || {});
    if (o.json !== undefined) { o.body = JSON.stringify(o.json); o.headers["Content-Type"] = "application/json"; delete o.json; }
    let res;
    try { res = await fetch(url, o); }
    catch (e) { throw new Error("Server not reachable – is run.py still running?"); }
    let data = null;
    try { data = await res.json(); } catch (_) { /* not json */ }
    if (!res.ok || (data && data.ok === false)) throw new Error((data && data.error) || `${res.status} ${res.statusText}`);
    return data;
  }

  /* ------------------------------------------------------------- state */
  const S = {
    datasets: [],
    activeId: null,
    view: "input",
    previews: {},          // id -> {input, inputKey, output, outputKey}
    settings: {},          // id -> {elevation_field, use_elevation, dxf_version, output_name}
    jobs: {},              // jobId -> {since, datasetId, kind, last}
    jobByDataset: {},      // datasetId -> job snapshot
    toggles: { grid: true, fill: false, colors: false },
    focus: "input",
    selection: null,
    logs: [],
    counts: { all: 0, warn: 0, error: 0 },
    history: [],
    histPos: -1,
    lastCommand: null,
    versions: {},
  };

  /* ----------------------------------------------------------- viewers */
  let syncing = false;
  const viewers = {};
  function makeViewer(kind, el) {
    return new CadViewer(el, {
      kind,
      onCursor: (x, y, v) => updateCoords(x, y, v),
      onSelect: (item, v) => onViewerSelect(item, v),
      onViewChange: (view, v) => {
        updateZoom();
        if (S.view === "split" && !syncing) {
          syncing = true;
          const other = v === viewers.input ? viewers.output : viewers.input;
          if (other.data) other.setView(view, true);
          syncing = false;
        }
      },
      onModeDone: () => setMode("select"),
      onFocus: v => setFocus(v === viewers.input ? "input" : "output"),
    });
  }

  /* ----------------------------------------------------------- console */
  const logEl = $("#cmdLog");
  function log(msg, level, src, t) {
    level = level || "info";
    const entry = { t: t || Date.now() / 1000, level, msg: String(msg), src: src || "" };
    S.logs.push(entry);
    if (level !== "debug") S.counts.all++;
    if (level === "warn") S.counts.warn++;
    if (level === "error") S.counts.error++;
    const div = document.createElement("div");
    div.className = `ll ${level}`;
    div.innerHTML = `<span class="t">${fmtTime(entry.t)}</span>${src ? `<span class="src">${esc(src)}</span>` : ""}<span class="m">${esc(entry.msg)}</span>`;
    const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
    logEl.appendChild(div);
    while (logEl.childElementCount > 6000) logEl.firstElementChild.remove();
    if (atBottom) logEl.scrollTop = logEl.scrollHeight;
    $("#cntAll").textContent = S.counts.all;
    $("#cntWarn").textContent = S.counts.warn;
    $("#cntErr").textContent = S.counts.error;
  }
  const status = msg => { $("#sbMsg").textContent = msg; };

  function toast(title, text, level) {
    const el = document.createElement("div");
    el.className = `toast ${level || "info"}`;
    el.innerHTML = `<b>${esc(title)}</b>${text ? `<span>${esc(text)}</span>` : ""}`;
    $("#toasts").appendChild(el);
    setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 300); }, level === "error" ? 7000 : 4200);
    el.addEventListener("click", () => el.remove());
  }

  function modal({ title, html, ok = "OK", cancel = "Cancel", danger = false }) {
    return new Promise(resolve => {
      const m = $("#modal");
      $("#modalTitle").textContent = title;
      $("#modalBody").innerHTML = html;
      const okBtn = $("#modalOk"), cancelBtn = $("#modalCancel");
      okBtn.textContent = ok;
      okBtn.className = "btn" + (danger ? " danger" : "");
      cancelBtn.hidden = !cancel;
      cancelBtn.textContent = cancel || "";
      m.hidden = false;
      okBtn.focus();
      const done = v => { m.hidden = true; okBtn.onclick = cancelBtn.onclick = m.onclick = null; document.removeEventListener("keydown", key, true); resolve(v); };
      const key = e => { if (e.key === "Escape") { e.stopPropagation(); done(false); } if (e.key === "Enter") { e.stopPropagation(); e.preventDefault(); done(true); } };
      okBtn.onclick = () => done(true);
      cancelBtn.onclick = () => done(false);
      m.onclick = e => { if (e.target === m) done(false); };
      document.addEventListener("keydown", key, true);
    });
  }

  /* ---------------------------------------------------------- datasets */
  const active = () => S.datasets.find(d => d.id === S.activeId) || null;

  function defaultSettings(ds) {
    const info = ds.info || {};
    const saved = ds.settings || {};
    const fields = (info.fields || []).map(f => f.name);
    const suggestion = info.elevation_field;
    return {
      elevation_field: saved.elevation_field && (fields.includes(saved.elevation_field) || !fields.length) ? saved.elevation_field : (suggestion || fields[0] || CFG.defaultElevationField),
      use_elevation: saved.use_elevation !== undefined ? saved.use_elevation : !!suggestion,
      dxf_version: saved.dxf_version || CFG.defaultDxfVersion,
      output_name: saved.output_name || `${ds.name}_Output.dxf`,
    };
  }
  function settingsFor(ds) {
    if (!S.settings[ds.id] || S.settings[ds.id]._fromInfo !== !!ds.info) {
      S.settings[ds.id] = Object.assign(defaultSettings(ds), { _fromInfo: !!ds.info });
    }
    return S.settings[ds.id];
  }

  function mergeDatasets(list) {
    const prev = new Map(S.datasets.map(d => [d.id, d]));
    S.datasets = list;
    for (const ds of list) {
      const old = prev.get(ds.id);
      if (ds.job_id && BUSY.includes(ds.status) && !S.jobs[ds.job_id]) watchJob(ds.job_id, ds.id);
      if (old && old.status !== ds.status) onStatusChange(ds, old.status);
    }
    if (S.activeId && !list.some(d => d.id === S.activeId)) S.activeId = null;
    if (!S.activeId && list.length) setActive(list[list.length - 1].id);
    renderDatasets();
    refreshActive();
  }

  function upsertDataset(ds) {
    if (!ds) return;
    const i = S.datasets.findIndex(d => d.id === ds.id);
    if (i < 0) return;
    const old = S.datasets[i];
    S.datasets[i] = ds;
    if (old.status !== ds.status) onStatusChange(ds, old.status);
    renderDatasets();
    if (ds.id === S.activeId) refreshActive();
  }

  function onStatusChange(ds, oldStatus) {
    if (ds.status === "ready" && oldStatus === "inspecting") {
      log(`${ds.kind} ready – ${fmtNum(ds.info && ds.info.features, 0)} feature(s) in ${ds.info ? ds.info.layer_count : 0} layer(s)`, "success", ds.name);
      if (S.settings[ds.id]) delete S.settings[ds.id];
      if (ds.id === S.activeId) loadPreviews(ds, true);
    }
    if (ds.status === "invalid") {
      log(`Cannot read input: ${ds.message}`, "error", ds.name);
      toast(`Cannot read ${ds.name}`, ds.message, "error");
    }
    if (ds.status === "converted") {
      const o = ds.output || {};
      log(`DXF ready: ${o.filename} (${fmtBytes(o.size)}, ${fmtNum(o.stats && o.stats.entities, 0)} entities)`, "success", ds.name);
      toast("Conversion complete", `${o.filename} · ${fmtBytes(o.size)}`, "success");
      status(`${ds.name}: DXF ready – ${o.filename}`);
      if (ds.id === S.activeId) {
        loadPreviews(ds, true).then(() => { if (S.view === "input") setView("output"); });
        const b = $("#btnDownload"); b.classList.remove("ready"); void b.offsetWidth; b.classList.add("ready");
      }
    }
    if (ds.status === "failed") {
      toast(`Conversion failed – ${ds.name}`, ds.message, "error");
      status(`${ds.name}: conversion failed`);
    }
  }

  function setActive(id) {
    if (S.activeId === id) return;
    S.activeId = id;
    S.selection = null;
    renderDatasets();
    const ds = active();
    viewers.input.setData(null); viewers.output.setData(null);
    if (ds) loadPreviews(ds, false);
    refreshActive();
  }

  async function loadPreviews(ds, force) {
    const p = S.previews[ds.id] || (S.previews[ds.id] = {});
    const inKey = ds.info ? `${ds.size}:${ds.info.features}:${ds.info.vertices}` : null;
    const outKey = ds.output ? String(ds.output.created) : null;
    const jobs = [];
    if (inKey && (force || p.inputKey !== inKey || !p.input)) {
      jobs.push(api(`/api/datasets/${ds.id}/preview/input`).then(d => { p.input = d; p.inputKey = inKey; }).catch(e => log(`Input preview: ${e.message}`, "warn", ds.name)));
    }
    if (!inKey) { p.input = null; p.inputKey = null; }
    if (outKey && (force || p.outputKey !== outKey || !p.output)) {
      jobs.push(api(`/api/datasets/${ds.id}/preview/output`).then(d => { p.output = d; p.outputKey = outKey; }).catch(e => log(`DXF preview: ${e.message}`, "warn", ds.name)));
    }
    if (!outKey) { p.output = null; p.outputKey = null; }
    if (jobs.length) status(`Loading drawing ${ds.name}…`);
    await Promise.all(jobs);
    if (ds.id !== S.activeId) return;
    if (viewers.input.data !== p.input) viewers.input.setData(p.input || null);
    if (viewers.output.data !== p.output) {
      viewers.output.setData(p.output || null);
      if (p.output && viewers.input.data && S.view === "split") viewers.output.setView(viewers.input.view, true);
    }
    applyToggles();
    renderLayers(); renderProps(); updateStatusBar();
    if (jobs.length) status(`${ds.name} loaded`);
  }

  async function removeDataset(ds) {
    if (!ds) return;
    if (BUSY.includes(ds.status)) { toast("Dataset busy", "Wait until it finishes.", "warn"); return; }
    const data = await api(`/api/datasets/${ds.id}`, { method: "DELETE" });
    delete S.previews[ds.id]; delete S.settings[ds.id];
    if (S.activeId === ds.id) { S.activeId = null; viewers.input.setData(null); viewers.output.setData(null); }
    log(`Removed dataset ${ds.name}`, "sys");
    mergeDatasets(data.datasets);
    if (!S.datasets.length) refreshActive();
  }

  /* --------------------------------------------------------- rendering */
  const KIND_ICON = { Shapefile: "i-layers", GeoPackage: "i-db", GeoJSON: "i-globe" };

  function renderDatasets() {
    const list = $("#dsList");
    $("#dsCount").textContent = S.datasets.length;
    if (!S.datasets.length) { list.innerHTML = `<div class="ds-empty">No datasets yet.</div>`; return; }
    list.innerHTML = S.datasets.map(ds => {
      const job = S.jobByDataset[ds.id];
      const busy = BUSY.includes(ds.status);
      const exts = new Set(ds.files.map(f => f.ext));
      let parts = "";
      if (ds.kind === "Shapefile") {
        const want = [".shp", ".shx", ".dbf", ".prj"].concat(exts.has(".cpg") ? [".cpg"] : []);
        parts = want.map(e => `<span class="part ${exts.has(e) ? "ok" : "miss"}" title="${exts.has(e) ? "present" : "missing"}">${e}</span>`).join("")
          + [...exts].filter(e => !want.includes(e)).map(e => `<span class="part">${e}</span>`).join("");
      } else {
        parts = [...exts].map(e => `<span class="part ok">${e}</span>`).join("");
      }
      const pct = busy && job ? job.progress : null;
      return `<div class="ds ${ds.id === S.activeId ? "active" : ""}" data-id="${ds.id}" title="${esc(ds.main_file)}">
        <div class="ds-top"><div class="ds-ico"><svg><use href="#${KIND_ICON[ds.kind] || "i-file"}"/></svg></div>
          <div class="ds-name">${esc(ds.name)}</div>
          <button class="ds-x" data-remove="${ds.id}" title="Remove dataset"><svg><use href="#i-x"/></svg></button></div>
        <div class="ds-meta"><span class="tag kind">${esc(ds.kind)}</span><span>${fmtBytes(ds.size)}</span><span>· ${ds.files.length} file${ds.files.length === 1 ? "" : "s"}</span>${ds.info ? `<span>· ${fmtNum(ds.info.features, 0)} feat.</span>` : ""}</div>
        <div class="ds-parts">${parts}</div>
        <div class="ds-status"><span class="pill ${ds.status}">${ds.status}</span><span class="msg">${esc(busy && job ? job.stage : ds.message)}</span></div>
        ${busy ? `<div class="bar ${pct ? "" : "indeterminate"}"><i style="width:${pct || 0}%"></i></div>` : ""}
      </div>`;
    }).join("");
  }

  function refreshActive() {
    const ds = active();
    // title
    $("#titleDoc").innerHTML = ds ? `<b>${esc(ds.main_file)}</b>${ds.output ? `  →  <b>${esc(ds.output.filename)}</b>` : ""}` : "No dataset";
    document.title = ds ? `${ds.name} – GIS2DXF Workspace` : "GIS2DXF Workspace";
    renderSettings();
    renderBusy();
    renderProps();
    renderLayers();
    updateButtons();
    updateStatusBar();
  }

  function renderSettings() {
    const ds = active();
    const sel = $("#setElevField"), use = $("#setUseElev"), ver = $("#setDxfVersion"), out = $("#setOutName");
    const disabled = !ds || !ds.info || BUSY.includes(ds.status);
    [sel, use, ver, out].forEach(el => { el.disabled = disabled; });
    if (!ds) { sel.innerHTML = ""; out.value = ""; $("#crsValue").textContent = "—"; return; }
    const st = settingsFor(ds);
    const fields = ds.info ? ds.info.fields : [];
    const names = fields.map(f => f.name);
    const opts = fields.map(f => `<option value="${esc(f.name)}">${esc(f.name)}  ·  ${esc(f.dtype)}</option>`);
    if (!names.includes(st.elevation_field)) opts.unshift(`<option value="${esc(st.elevation_field)}">${esc(st.elevation_field)}  ·  not in data → 0</option>`);
    sel.innerHTML = opts.join("");
    sel.value = st.elevation_field;
    use.checked = !!st.use_elevation;
    sel.disabled = disabled || !st.use_elevation;
    ver.value = st.dxf_version;
    out.value = st.output_name;
    const crs = ds.info && ds.info.crs;
    $("#crsValue").textContent = crs ? `${crs.epsg ? "EPSG:" + crs.epsg + " · " : ""}${crs.name}` : (ds.info ? "Not defined" : "—");
  }

  function renderBusy() {
    const ds = active();
    const busy = ds && BUSY.includes(ds.status);
    $("#busy").hidden = !busy;
    if (!busy) return;
    const job = S.jobByDataset[ds.id];
    const title = ds.status === "inspecting" ? "Inspecting input" : ds.status === "queued" ? "Queued" : "Converting to DXF";
    $("#busyTitle").textContent = `${title} · ${ds.name}`;
    $("#busyStage").textContent = job ? job.stage : ds.message;
    const pct = job ? job.progress : 0;
    $("#busyBar").style.width = `${pct}%`;
    $("#busyBar").parentElement.classList.toggle("indeterminate", !pct);
    $("#busyPct").textContent = `${Math.round(pct)}%`;
    $("#busyTime").textContent = job ? `${job.elapsed.toFixed(1)} s` : "";
  }

  /* properties --------------------------------------------------------- */
  function rowsHtml(rows) {
    return `<table class="ptable">${rows.map(([k, v, cls]) => `<tr><td title="${esc(k)}">${esc(k)}</td><td class="${cls || ""}">${v == null || v === "" ? '<span class="null">—</span>' : v}</td></tr>`).join("")}</table>`;
  }
  function section(title, body, badge, extraCls) {
    return `<div class="psec"><div class="psec-h ${extraCls || ""}">${esc(title)}${badge != null ? `<span class="badge">${esc(badge)}</span>` : ""}</div>${body}</div>`;
  }

  function renderProps() {
    const el = $("#rtabProps");
    const ds = active();
    if (!ds) {
      el.innerHTML = `<div class="props-empty"><div class="em"><svg><use href="#i-file"/></svg></div>Upload a GIS dataset to see file information,<br>CRS, fields and DXF output details here.</div>`;
      return;
    }
    if (S.selection) { renderSelection(el); return; }
    const info = ds.info;
    let html = "";
    for (const w of ds.warnings || []) html += `<div class="warnbox">${esc(w)}</div>`;
    if (ds.status === "invalid" || ds.status === "failed") html += `<div class="warnbox err">${esc(ds.message)}</div>`;

    html += section("Input file", rowsHtml([
      ["Name", esc(ds.main_file)],
      ["Type", esc(ds.kind)],
      ["Size", fmtBytes(ds.size)],
      ["Components", ds.files.map(f => `${esc(f.ext)} <span class="ty">${fmtBytes(f.size)}</span>`).join("<br>")],
      ["Status", `<span class="hl">${esc(ds.status)}</span>`],
    ]));
    if (info) {
      html += section("GIS layers", info.layers.map(l => rowsHtml([
        ["Layer", `<span class="hl">${esc(l.name)}</span>`],
        ["Features", fmtNum(l.features, 0) + (l.empty_geometries ? ` <span class="ty">${l.empty_geometries} empty</span>` : "")],
        ["Geometry", Object.entries(l.geometry_types).map(([k, v]) => `${esc(k)} <span class="ty">${fmtNum(v, 0)}</span>`).join("<br>")],
      ])).join(""), info.layer_count);
      html += section("Attribute fields", `<div class="psec-body"><div class="chips">${info.fields.map(f => `<span class="chip">${esc(f.name)}<b>${esc(f.dtype)}</b></span>`).join("") || '<span class="null">No attribute fields</span>'}</div></div>`, info.fields.length);
      const crs = info.crs;
      html += section("Coordinate system", rowsHtml([
        ["Name", crs ? esc(crs.name) : '<span class="null">not defined</span>'],
        ["EPSG", crs && crs.epsg ? `<span class="hl">${crs.epsg}</span>` : null],
        ["Type", crs ? (crs.geographic ? "Geographic (degrees)" : "Projected") : null],
        ["Units", crs && crs.units ? esc(crs.units) : null],
        ["Reprojection", "None – coordinates preserved"],
      ]));
      const b = info.bounds;
      html += section("Extents", rowsHtml([
        ["Min X", fmtNum(b[0], 4)], ["Min Y", fmtNum(b[1], 4)], ["Max X", fmtNum(b[2], 4)], ["Max Y", fmtNum(b[3], 4)],
        ["Width", fmtNum(b[2] - b[0], 4)], ["Height", fmtNum(b[3] - b[1], 4)], ["Vertices", fmtNum(info.vertices, 0)],
      ]));
    }
    if (ds.output) {
      const o = ds.output, st = o.stats || {};
      html += section("DXF output", rowsHtml([
        ["File", `<span class="hl">${esc(o.filename)}</span>`],
        ["Size", fmtBytes(o.size)],
        ["DXF version", `${esc(o.dxf_version)} <span class="ty">${esc(st.dxf_version || "")} · ${esc(st.acad_release || "")}</span>`],
        ["Entities", fmtNum(st.entities, 0)],
        ["Entity types", Object.entries(st.types || {}).map(([k, v]) => `${esc(k)} <span class="ty">${fmtNum(v, 0)}</span>`).join("<br>")],
        ["Layers", fmtNum(st.layers, 0)],
        ["With XDATA", `${fmtNum(st.with_xdata, 0)} <span class="ty">${esc((st.xdata_apps || []).filter(a => a !== "ACAD").join(", "))}</span>`],
        ["Elevation", st.elevation_min == null ? null : (st.elevation_min === st.elevation_max ? fmtNum(st.elevation_min) : `${fmtNum(st.elevation_min)} … ${fmtNum(st.elevation_max)} <span class="ty">${st.elevation_levels} levels</span>`)],
        ["Vertices", fmtNum(st.vertices, 0)],
        ["Settings", ds.settings ? `${ds.settings.use_elevation ? "elev: " + esc(ds.settings.elevation_field) : "elev: off"}` : null],
        ["Time", o.seconds != null ? `${o.seconds} s` : null],
        ["Unsupported", Object.keys(st.unsupported || {}).length ? esc(JSON.stringify(st.unsupported)) : null],
      ]), null, "sel");
    }
    html += `<p class="note pad">Click any entity in the drawing to see its attributes.</p>`;
    el.innerHTML = html;
  }

  async function renderSelection(el) {
    const sel = S.selection;
    const ds = active();
    const token = (renderSelection.token = (renderSelection.token || 0) + 1);
    const it = sel.item;
    const head = rowsHtml([
      ["View", sel.kind === "input" ? "Input · GIS" : "Output · DXF"],
      ["Layer", `<span class="hl">${esc(it.layer.name)}</span>`],
      ["Geometry", it.type === "path" ? (it.closed ? "Closed polyline" : "Polyline") : it.type === "point" ? "Point" : "Text"],
      ["Vertices", it.type === "path" ? fmtNum(it.p.length / 2, 0) : "1"],
      [sel.kind === "input" ? "Feature #" : "Handle", esc(it.ref)],
    ]);
    el.innerHTML = section("Selection", head, "1 object", "sel") + `<div class="sel-actions"><button data-cmd="zoomsel">Zoom to</button><button data-cmd="deselect">Clear</button></div><div id="selDetail"><div class="props-empty">Loading attributes…</div></div>`;
    let gisItem = null, dxfItem = null;
    if (sel.kind === "input") { gisItem = it; dxfItem = sel.counterpart; } else { dxfItem = it; gisItem = sel.counterpart; }
    const parts = [];
    try {
      const reqs = [];
      if (dxfItem && ds.output) reqs.push(api(`/api/datasets/${ds.id}/entity/${encodeURIComponent(dxfItem.ref)}`).then(d => ({ dxf: d })));
      if (gisItem && ds.info) reqs.push(api(`/api/datasets/${ds.id}/feature/${gisItem.layer.index}/${gisItem.ref}`).then(d => ({ gis: d })));
      const res = await Promise.all(reqs);
      if (token !== renderSelection.token) return;
      const dxf = (res.find(r => r.dxf) || {}).dxf;
      const gis = (res.find(r => r.gis) || {}).gis;
      if (dxf) {
        parts.push(section("DXF entity", rowsHtml(dxf.properties.map(p => [p.name, typeof p.value === "number" ? (Number.isInteger(p.value) && p.name !== "Elevation" ? fmtNum(p.value, 0) : fmtNum(p.value, 4)) : esc(p.value)]))));
        parts.push(section(`XDATA · ${dxf.xdata_app}`, dxf.attributes.length
          ? rowsHtml(dxf.attributes.map(a => [a.field, `${a.value === "" || a.value == null ? '<span class="null">null</span>' : esc(a.value)}<span class="ty">${esc(a.type)}</span>`]))
          : `<div class="psec-body note">No XDATA attached.</div>`, dxf.attributes.length));
      }
      if (gis) {
        parts.push(section(`GIS attributes · feature ${gis.index}`, gis.attributes.length
          ? rowsHtml(gis.attributes.map(a => [a.field, a.value == null ? '<span class="null">null</span>' : esc(a.value)]))
          : `<div class="psec-body note">No attribute fields.</div>`, gis.attributes.length));
      }
      if (!dxf && sel.kind === "input" && ds.output) parts.push(`<p class="note pad">No matching DXF entity found for this part.</p>`);
      if (!ds.output && sel.kind === "input") parts.push(`<p class="note pad">Convert to see the matching DXF entity and its XDATA.</p>`);
    } catch (e) {
      parts.push(`<div class="warnbox err">${esc(e.message)}</div>`);
    }
    const target = $("#selDetail");
    if (target && token === renderSelection.token) target.innerHTML = parts.join("");
  }

  function counterpartOf(item, fromKind) {
    const other = fromKind === "input" ? viewers.output : viewers.input;
    if (!other.data) return null;
    const wanted = fromKind === "input" ? cleanLayerName(item.layer.name) : item.layer.name;
    const layer = other.layers.find(l => (fromKind === "input" ? l.name : cleanLayerName(l.name)) === wanted)
      || other.layers.find(l => l.index === item.layer.index);
    if (!layer) return null;
    const mine = item.layer.items.filter(i => i.type === item.type);
    const theirs = layer.items.filter(i => i.type === item.type);
    const ord = mine.indexOf(item);
    return ord >= 0 && ord < theirs.length ? theirs[ord] : null;
  }

  function onViewerSelect(item, viewer) {
    const kind = viewer === viewers.input ? "input" : "output";
    const other = kind === "input" ? viewers.output : viewers.input;
    if (!item) { S.selection = null; other.select(null, true); renderProps(); updateStatusBar(); return; }
    const counterpart = counterpartOf(item, kind);
    other.select(counterpart, true);
    S.selection = { kind, item, counterpart };
    showRightTab("props");
    renderProps();
    updateStatusBar();
  }

  /* layers -------------------------------------------------------------- */
  function layerViewer() {
    if (S.view === "split") return viewers[S.focus];
    return viewers[S.view];
  }

  function renderLayers() {
    const v = layerViewer();
    const filter = ($("#layerFilter").value || "").toLowerCase();
    const layers = v.getLayers();
    $("#layerCount").textContent = layers.length;
    $("#layerSrc").innerHTML = `Showing <b>${v.kind === "input" ? "INPUT · GIS" : "OUTPUT · DXF"}</b> layers`;
    const list = $("#layerList");
    if (!layers.length) { list.innerHTML = `<div class="layer-empty">${v.kind === "output" ? "No DXF loaded – convert first." : "No input drawing loaded."}</div>`; return; }
    list.innerHTML = layers.filter(l => !filter || l.name.toLowerCase().includes(filter)).map(l => {
      const c = l.counts;
      const n = v.kind === "output" ? `${fmtNum(l.entities, 0)} ent.` : `${fmtNum(l.entities, 0)} feat.`;
      const tip = `${l.name}\npaths ${c.paths} · points ${c.points} · texts ${c.texts}` + (l.meta && l.meta.aci ? `\nACI ${l.meta.aci} · ${l.meta.linetype}` : "");
      return `<div class="lrow ${l.visible ? "" : "off"}" data-layer="${esc(l.name)}" title="${esc(tip)}">
        <button class="eye" data-eye="${esc(l.name)}"><svg><use href="#${l.visible ? "i-eye" : "i-eye-off"}"/></svg></button>
        <span class="sw" style="background:${esc(l.color)}"></span>
        <span class="ln" data-zoomlayer="${esc(l.name)}">${esc(l.name)}</span>
        <span class="lc">${n}</span></div>`;
    }).join("");
  }

  function setLayer(name, visible) {
    const v = layerViewer();
    v.setLayerVisible(name, visible);
    // keep split views consistent
    if (S.view === "split") {
      const o = v === viewers.input ? viewers.output : viewers.input;
      const match = o.layers.find(l => cleanLayerName(l.name) === cleanLayerName(name));
      if (match) o.setLayerVisible(match.name, visible);
    }
    renderLayers();
  }

  function setAllLayers(fn) {
    const targets = S.view === "split" ? [viewers.input, viewers.output] : [layerViewer()];
    targets.forEach(v => v.setAllLayers(fn));
    renderLayers();
  }

  /* status bar --------------------------------------------------------- */
  function updateCoords(x, y, v) {
    if (x == null) { $("#sbX").textContent = "—"; $("#sbY").textContent = "—"; return; }
    const d = Math.max(0, Math.min(9, Math.ceil(Math.log10(Math.max(v.view.s, 1e-12))) + 1));
    $("#sbX").textContent = x.toFixed(d);
    $("#sbY").textContent = y.toFixed(d);
  }

  function updateZoom() {
    const v = layerViewer();
    $("#sbZoom").textContent = v.data ? `Zoom ${fmtNum(v.zoomPercent(), 0)}%` : "Zoom —";
  }

  function updateStatusBar() {
    const ds = active();
    const v = layerViewer();
    const crs = ds && ds.info && ds.info.crs;
    $("#sbCrs").textContent = crs ? (crs.epsg ? `EPSG:${crs.epsg}` : crs.name) : "CRS —";
    $("#sbCrs").title = crs ? crs.name : "";
    if (v.data) {
      const n = v.layers.reduce((a, l) => a + l.entities, 0);
      $("#sbEnt").textContent = v.kind === "output" ? `${fmtNum(n, 0)} entities` : `${fmtNum(n, 0)} features`;
    } else $("#sbEnt").textContent = "0 entities";
    $("#sbSel").textContent = S.selection ? `1 selected · ${S.selection.item.layer.name}` : "No selection";
    const info = $("#vtabInfo");
    const d = v.data;
    info.textContent = d ? `Model · ${v.layers.length} layer(s) · ${fmtNum(v.vertexCount, 0)} vertices${crs ? " · " + crs.name : ""}` : "Model";
    updateZoom();
  }

  function updateButtons() {
    const ds = active();
    const busy = ds && BUSY.includes(ds.status);
    const can = {
      convert: !!(ds && ds.info && !busy),
      convertall: S.datasets.some(d => d.info && !BUSY.includes(d.status)),
      download: !!(ds && ds.output && !busy),
      inspect: !!(ds && !busy),
      remove: !!(ds && !busy),
    };
    $$("[data-cmd]").forEach(b => {
      const c = b.dataset.cmd;
      if (c in can) b.disabled = !can[c];
    });
  }

  /* ---------------------------------------------------------- toggles */
  function applyToggles() {
    const t = S.toggles;
    [viewers.input, viewers.output].forEach(v => v.setOptions({ grid: t.grid, fill: t.fill, tint: t.colors }));
    $$("[data-toggle]").forEach(b => b.classList.toggle("on", !!t[b.dataset.toggle]));
    try { localStorage.setItem("gis2dxf.toggles", JSON.stringify(t)); } catch (_) {}
  }

  function setView(view) {
    S.view = view;
    $("#viewports").dataset.view = view;
    $$("#viewSeg button, .vtab").forEach(b => b.classList.toggle("on", b.dataset.view === view));
    if (view !== "split") S.focus = view;
    if (view === "split" && viewers.input.data && viewers.output.data) {
      // wait for the viewports to be laid out side by side, then sync the cameras
      setTimeout(() => { syncing = true; viewers.input.fit(); viewers.output.setView(viewers.input.view, true); syncing = false; }, 60);
    }
    $$(".viewport").forEach(el => el.classList.toggle("focus", view === "split" && el.dataset.kind === S.focus));
    renderLayers(); updateStatusBar();
  }

  function setFocus(kind) {
    if (S.focus === kind) return;
    S.focus = kind;
    $$(".viewport").forEach(el => el.classList.toggle("focus", S.view === "split" && el.dataset.kind === kind));
    renderLayers(); updateStatusBar();
  }

  function setMode(mode) {
    [viewers.input, viewers.output].forEach(v => v.setMode(mode));
    $$("[data-mode]").forEach(b => b.classList.toggle("on", b.dataset.mode === mode && mode !== "select"));
    $("#cmdPrompt").textContent = mode === "window" ? "Specify window:" : mode === "pan" ? "Pan (Esc to exit):" : "Command:";
  }

  const visibleViewers = () => (S.view === "split" ? [viewers.input, viewers.output] : [viewers[S.view]]);

  /* ------------------------------------------------------------- jobs */
  function watchJob(jobId, datasetId) {
    if (!jobId || S.jobs[jobId]) return;
    S.jobs[jobId] = { since: 0, datasetId };
    pollLoop();
  }

  let polling = false;
  async function pollLoop() {
    if (polling) return;
    polling = true;
    try {
      while (Object.keys(S.jobs).length) {
        for (const [jobId, w] of Object.entries(S.jobs)) {
          let data;
          try { data = await api(`/api/jobs/${jobId}?since=${w.since}`); }
          catch (e) {
            delete S.jobs[jobId];
            log(`Lost track of job ${jobId}: ${e.message}`, "warn");
            continue;
          }
          const job = data.job;
          const dsName = (data.dataset && data.dataset.name) || "";
          for (const l of job.logs) log(l.msg, l.level, dsName, l.t);
          w.since = job.log_total;
          S.jobByDataset[job.dataset_id] = job;
          if (data.dataset) upsertDataset(data.dataset);
          renderBusy();
          if (job.status === "done" || job.status === "error") {
            delete S.jobs[jobId];
            delete S.jobByDataset[job.dataset_id];
            renderDatasets(); renderBusy(); updateButtons();
          }
        }
        await sleep(350);
      }
    } finally { polling = false; }
  }

  async function refreshWorkspace() {
    const data = await api("/api/workspace");
    mergeDatasets(data.datasets);
    return data;
  }

  /* ------------------------------------------------------------ upload */
  function uploadFiles(files) {
    files = [...files].filter(f => f && f.size >= 0);
    if (!files.length) return;
    const total = files.reduce((a, f) => a + f.size, 0);
    if (total > CFG.maxUploadMb * 1024 * 1024) {
      toast("Upload too large", `Limit is ${CFG.maxUploadMb} MB per upload.`, "error");
      return;
    }
    const fd = new FormData();
    for (const f of files) fd.append("files", f, f.relPath || f.webkitRelativePath || f.name);
    log(`Uploading ${files.length} file(s), ${fmtBytes(total)}…`, "sys");
    status("Uploading…");
    const box = $("#uploadProgress");
    box.hidden = false;
    $("#upLabel").textContent = `Uploading ${files.length} file(s)`;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      const p = (e.loaded / e.total) * 100;
      $("#upBar").style.width = `${p}%`;
      $("#upPct").textContent = `${Math.round(p)}%`;
      if (p >= 100) $("#upLabel").textContent = "Processing on server…";
    };
    xhr.onerror = () => { box.hidden = true; log("Upload failed – server not reachable.", "error"); toast("Upload failed", "Server not reachable.", "error"); };
    xhr.onload = () => {
      box.hidden = true; $("#upBar").style.width = "0";
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status >= 400 || !data || data.ok === false) {
        const msg = (data && data.error) || `Upload failed (${xhr.status})`;
        log(msg, "error"); toast("Upload failed", msg, "error"); status("Upload failed");
        return;
      }
      for (const ig of data.ignored || []) log(`Skipped ${ig.name}: ${ig.reason}`, "warn");
      const added = data.datasets.filter(d => data.new.includes(d.id));
      for (const d of added) log(`Added ${d.kind}: ${d.main_file} (${d.files.length} file(s), ${fmtBytes(d.size)})` + (d.missing && d.missing.length ? ` – missing ${d.missing.join(", ")}` : ""), d.missing && d.missing.length ? "warn" : "info", d.name);
      for (const id of data.updated || []) { const d = data.datasets.find(x => x.id === id); if (d) log(`Sidecar file(s) attached – re-inspecting`, "info", d.name); }
      if (!added.length && !(data.updated || []).length) toast("Nothing to convert", "No SHP, GPKG, GeoJSON or ZIP with GIS data found.", "warn");
      else toast("Upload complete", `${added.length} dataset(s) added`, "success");
      mergeDatasets(data.datasets);
      const target = added[added.length - 1] || data.datasets.find(d => (data.updated || []).includes(d.id));
      if (target) setActive(target.id);
      status("Upload complete – inspecting…");
    };
    xhr.send(fd);
  }

  // collect files from dropped folders (Chrome / Edge / Firefox)
  async function filesFromDataTransfer(dt) {
    const items = dt.items ? [...dt.items] : [];
    const entries = items.map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    if (!entries.length || !entries.some(e => e.isDirectory)) return [...dt.files];
    const out = [];
    const readAll = reader => new Promise(res => { const acc = []; const next = () => reader.readEntries(b => { if (!b.length) res(acc); else { acc.push(...b); next(); } }, () => res(acc)); next(); });
    async function walk(entry, path) {
      if (entry.isFile) {
        const f = await new Promise(res => entry.file(res, () => res(null)));
        if (f) { f.relPath = path + f.name; out.push(f); }
      } else if (entry.isDirectory) {
        for (const child of await readAll(entry.createReader())) await walk(child, path + entry.name + "/");
      }
    }
    for (const e of entries) await walk(e, "");
    return out;
  }

  /* ---------------------------------------------------------- actions */
  async function convert(ds, quiet) {
    if (!ds) { toast("No dataset", "Upload a GIS file first.", "warn"); return; }
    if (!ds.info) { toast("Cannot convert", ds.message || "Input could not be read.", "error"); return; }
    if (BUSY.includes(ds.status)) return;
    const st = settingsFor(ds);
    const body = { elevation_field: st.elevation_field, use_elevation: st.use_elevation, dxf_version: st.dxf_version, output_name: st.output_name };
    try {
      const data = await api(`/api/datasets/${ds.id}/convert`, { method: "POST", json: body });
      S.jobByDataset[ds.id] = data.job;
      ds.status = "queued";
      renderDatasets(); refreshActive();
      watchJob(data.job.id, ds.id);
      if (!quiet) status(`Converting ${ds.name}…`);
    } catch (e) {
      log(`Convert failed to start: ${e.message}`, "error", ds.name);
      toast("Convert failed", e.message, "error");
    }
  }

  async function convertAll() {
    const list = S.datasets.filter(d => d.info && !BUSY.includes(d.status));
    if (!list.length) { toast("Nothing to convert", "No readable datasets.", "warn"); return; }
    log(`Converting ${list.length} dataset(s)…`, "sys");
    for (const d of list) await convert(d, true);
    status(`Converting ${list.length} dataset(s)…`);
  }

  async function reinspect(ds) {
    if (!ds) return;
    try {
      const data = await api(`/api/datasets/${ds.id}/inspect`, { method: "POST" });
      delete S.previews[ds.id]; delete S.settings[ds.id];
      viewers.input.setData(null); viewers.output.setData(null);
      watchJob(data.job.id, ds.id);
      await refreshWorkspace();
    } catch (e) { toast("Re-inspect failed", e.message, "error"); }
  }

  function download(ds) {
    if (!ds || !ds.output) { toast("No DXF yet", "Convert the dataset first.", "warn"); return; }
    const a = document.createElement("a");
    a.href = `/api/datasets/${ds.id}/download`;
    a.download = ds.output.filename;
    document.body.appendChild(a); a.click(); a.remove();
    log(`Downloading ${ds.output.filename} (${fmtBytes(ds.output.size)})`, "sys", ds.name);
  }

  function logText() {
    return S.logs.map(l => `[${new Date(l.t * 1000).toISOString().replace("T", " ").slice(0, 19)}] ${l.level.toUpperCase().padEnd(7)} ${l.src ? "[" + l.src + "] " : ""}${l.msg}`).join("\n") + "\n";
  }
  function downloadLog() {
    const blob = new Blob([logText()], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `gis2dxf_log_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function clearConsole() {
    S.logs = []; S.counts = { all: 0, warn: 0, error: 0 };
    logEl.innerHTML = "";
    ["#cntAll", "#cntWarn", "#cntErr"].forEach(s => { $(s).textContent = "0"; });
  }

  async function resetWorkspace() {
    const ok = await modal({
      title: "Reset workspace?",
      html: `All ${S.datasets.length} uploaded dataset(s) and every generated DXF will be <b>deleted from the server</b>, and the drawing, log and settings are cleared. This cannot be undone.`,
      ok: "Reset workspace", danger: true,
    });
    if (!ok) return;
    try {
      const data = await api("/api/workspace", { method: "DELETE" });
      S.jobs = {}; S.jobByDataset = {}; S.previews = {}; S.settings = {}; S.selection = null; S.activeId = null;
      S.datasets = [];
      viewers.input.setData(null); viewers.output.setData(null);
      clearConsole();
      banner();
      log("Workspace reset – all files removed.", "success");
      mergeDatasets(data.datasets);
      setView("input"); setMode("select");
      refreshActive();
      toast("Workspace cleared", "Ready for new files.", "success");
      status("Workspace reset");
    } catch (e) { toast("Reset failed", e.message, "error"); }
  }

  function updateSetting(key, value) {
    const ds = active();
    if (!ds) return;
    settingsFor(ds)[key] = value;
    renderSettings();
  }

  /* ---------------------------------------------------------- commands */
  const COMMANDS = [
    { name: "HELP", alias: ["?"], desc: "List all commands", run: () => showHelp() },
    { name: "UPLOAD", alias: ["OPEN", "IMPORT"], desc: "Choose GIS files to upload", run: () => $("#fileInput").click() },
    { name: "CONVERT", alias: ["RUN", "DXFOUT"], desc: "Convert the active dataset", run: () => convert(active()) },
    { name: "CONVERTALL", alias: ["BATCH"], desc: "Convert every dataset", run: () => convertAll() },
    { name: "DOWNLOAD", alias: ["SAVE", "EXPORT"], desc: "Download the DXF", run: () => download(active()) },
    { name: "DOWNLOADLOG", alias: ["SAVELOG"], desc: "Save the console log as .txt", run: () => downloadLog() },
    { name: "INSPECT", alias: ["REINSPECT"], desc: "Re-read the active input", run: () => reinspect(active()) },
    { name: "REMOVE", alias: ["DELETE"], desc: "Remove the active dataset", run: () => removeDataset(active()) },
    { name: "RESET", alias: ["NEW", "CLEARALL"], desc: "Delete all files, clear the workspace", run: () => resetWorkspace() },
    { name: "LIST", alias: ["LS"], desc: "List datasets", run: () => S.datasets.forEach((d, i) => log(`${i + 1}. ${d.name}  [${d.kind}]  ${d.status}  ${fmtBytes(d.size)}${d.output ? "  → " + d.output.filename : ""}`, "info")) },
    { name: "USE", alias: ["SET"], desc: "USE <n|name> – activate a dataset", run: a => {
      const q = a.join(" ");
      const d = S.datasets[Number(q) - 1] || S.datasets.find(x => x.name.toLowerCase() === q.toLowerCase()) || S.datasets.find(x => x.name.toLowerCase().includes(q.toLowerCase()));
      if (d) { setActive(d.id); log(`Active dataset: ${d.name}`, "sys"); } else log(`No dataset "${q}"`, "warn");
    } },
    { name: "ZOOM", alias: ["Z"], desc: "ZOOM [E|IN|OUT|W|<factor>]", run: a => zoomCmd(a) },
    { name: "ZE", alias: ["FIT", "EXTENTS"], desc: "Zoom extents", run: () => zoomCmd(["E"]) },
    { name: "PAN", alias: ["P"], desc: "Pan mode (Esc to exit)", run: () => setMode("pan") },
    { name: "SELECT", alias: ["SEL"], desc: "Back to select mode", run: () => setMode("select") },
    { name: "INPUT", alias: ["GIS"], desc: "Show the input GIS drawing", run: () => setView("input") },
    { name: "OUTPUT", alias: ["DXF"], desc: "Show the DXF drawing", run: () => setView("output") },
    { name: "SPLIT", alias: ["COMPARE"], desc: "Input and DXF side by side", run: () => setView("split") },
    { name: "VIEW", alias: [], desc: "VIEW INPUT|OUTPUT|SPLIT", run: a => { const v = (a[0] || "").toLowerCase(); if (["input", "output", "split"].includes(v)) setView(v); else log("VIEW INPUT|OUTPUT|SPLIT", "warn"); } },
    { name: "GRID", alias: ["G"], desc: "GRID [ON|OFF]", run: a => toggle("grid", a[0]) },
    { name: "FILL", alias: [], desc: "FILL [ON|OFF] – fill closed polylines", run: a => toggle("fill", a[0]) },
    { name: "COLORS", alias: ["TINT", "COLOURS"], desc: "COLORS [ON|OFF] – tint DXF layers", run: a => toggle("colors", a[0]) },
    { name: "LAYERS", alias: ["LA", "LAYER"], desc: "Open the layer manager", run: () => showRightTab("layers") },
    { name: "LAYON", alias: [], desc: "LAYON [name|*] – turn layer(s) on", run: a => layerCmd(a, true) },
    { name: "LAYOFF", alias: [], desc: "LAYOFF <name|*> – turn layer(s) off", run: a => layerCmd(a, false) },
    { name: "LAYISO", alias: [], desc: "LAYISO <name> – isolate a layer", run: a => { const n = a.join(" "); setAllLayers(l => l.name.toLowerCase() === n.toLowerCase()); } },
    { name: "ELEV", alias: ["ELEVATION"], desc: "ELEV <field>|OFF – elevation field", run: a => {
      if (!a.length) { log(`Elevation: ${active() ? JSON.stringify(settingsFor(active()).use_elevation ? settingsFor(active()).elevation_field : "off") : "—"}`); return; }
      if (a[0].toUpperCase() === "OFF") updateSetting("use_elevation", false);
      else { updateSetting("elevation_field", a.join(" ")); updateSetting("use_elevation", true); }
      log(`Elevation set`, "sys");
    } },
    { name: "DXFVER", alias: ["VERSION"], desc: `DXFVER <${(CFG.dxfVersions || []).join("|")}>`, run: a => {
      const v = (a[0] || "").toUpperCase();
      if ((CFG.dxfVersions || []).includes(v)) { updateSetting("dxf_version", v); log(`DXF version ${v}`, "sys"); } else log(`Choose one of: ${(CFG.dxfVersions || []).join(", ")}`, "warn");
    } },
    { name: "OUTNAME", alias: [], desc: "OUTNAME <file.dxf>", run: a => { if (a.length) { updateSetting("output_name", a.join(" ")); log(`Output name ${a.join(" ")}`, "sys"); } } },
    { name: "REGEN", alias: ["RE"], desc: "Redraw the drawing", run: () => visibleViewers().forEach(v => v.render(true)) },
    { name: "CLEAR", alias: ["CLS"], desc: "Clear the console", run: () => clearConsole() },
    { name: "COPYLOG", alias: [], desc: "Copy the console to the clipboard", run: () => copyLog() },
    { name: "DEBUG", alias: [], desc: "Show/hide Python tracebacks in the log", run: () => { logEl.classList.toggle("show-debug"); log(`Tracebacks ${logEl.classList.contains("show-debug") ? "shown" : "hidden"}`, "sys"); } },
    { name: "SHORTCUTS", alias: ["KEYS"], desc: "Keyboard & mouse reference", run: () => showShortcuts() },
    { name: "ABOUT", alias: [], desc: "Engine & library versions", run: () => showAbout() },
  ];
  const HIDDEN = {
    "zoom in": () => zoomCmd(["IN"]), "zoom out": () => zoomCmd(["OUT"]), "zoom e": () => zoomCmd(["E"]), "zoom w": () => zoomCmd(["W"]),
    "view input": () => setView("input"), "view output": () => setView("output"), "view split": () => setView("split"),
    grid: () => toggle("grid"), fill: () => toggle("fill"), colors: () => toggle("colors"),
    togglecmd: () => $(".center").classList.toggle("cmd-collapsed"),
    zoomsel: () => { if (S.selection) { const v = viewers[S.selection.kind]; v.zoomToItem(S.selection.item); } },
    deselect: () => { viewers.input.select(null, true); viewers.output.select(null, true); S.selection = null; renderProps(); updateStatusBar(); },
    layers: () => showRightTab("layers"), copylog: () => copyLog(), clear: () => clearConsole(),
    select: () => setMode("select"), pan: () => setMode(viewers.input.mode === "pan" ? "select" : "pan"),
  };

  function findCommand(word) {
    const w = word.toUpperCase();
    return COMMANDS.find(c => c.name === w || c.alias.includes(w));
  }

  function runCommand(text, fromUi) {
    const raw = String(text || "").trim();
    if (!raw) return;
    const key = raw.toLowerCase();
    if (fromUi && HIDDEN[key]) { HIDDEN[key](); return; }
    const [word, ...args] = raw.split(/\s+/);
    const cmd = findCommand(word);
    if (!cmd) { if (HIDDEN[key]) { HIDDEN[key](); return; } log(`Unknown command "${word.toUpperCase()}".  Press F1 or type HELP.`, "warn"); return; }
    log(`${cmd.name}${args.length ? " " + args.join(" ") : ""}`, "cmdecho");
    S.lastCommand = raw;
    try {
      const r = cmd.run(args);
      if (r && r.catch) r.catch(e => log(e.message, "error"));
    } catch (e) { log(e.message, "error"); }
  }

  function zoomCmd(a) {
    const opt = (a[0] || "E").toUpperCase();
    const vs = visibleViewers();
    const main = S.view === "split" ? viewers[S.focus] : vs[0];
    if (opt === "E" || opt === "EXTENTS" || opt === "A" || opt === "ALL") { main.fit(); }
    else if (opt === "IN" || opt === "+") main.zoomBy(1.6);
    else if (opt === "OUT" || opt === "-") main.zoomBy(1 / 1.6);
    else if (opt === "W" || opt === "WINDOW") { setMode("window"); log("Drag a rectangle in the drawing (Esc to cancel).", "sys"); }
    else if (isFinite(parseFloat(opt))) main.zoomBy(parseFloat(opt.replace(/x$/i, "")));
    else log("ZOOM [E|IN|OUT|W|<factor>]", "warn");
  }

  function toggle(name, arg) {
    const v = arg ? arg.toUpperCase() === "ON" : !S.toggles[name];
    S.toggles[name] = v;
    applyToggles();
    renderLayers();
    status(`${name.toUpperCase()} ${v ? "ON" : "OFF"}`);
  }

  function layerCmd(a, on) {
    const n = a.join(" ");
    if (!n || n === "*") { setAllLayers(() => on); return; }
    const l = layerViewer().layers.find(x => x.name.toLowerCase() === n.toLowerCase());
    if (!l) { log(`No layer "${n}"`, "warn"); return; }
    setLayer(l.name, on);
  }

  async function copyLog() {
    try { await navigator.clipboard.writeText(logText()); toast("Log copied", `${S.logs.length} lines`, "success"); }
    catch (_) { toast("Copy failed", "Clipboard not available – use Save log.", "warn"); }
  }

  function showHelp() {
    modal({
      title: "Command reference",
      html: `<p>Type into the command line at the bottom, or just start typing anywhere. <b>Enter</b> or <b>Space</b> on an empty line repeats the last command. <b>Tab</b> completes.</p>
        <table>${COMMANDS.map(c => `<tr><td>${c.name}${c.alias.length ? `<span style="color:var(--text-3)"> · ${c.alias.join(" · ")}</span>` : ""}</td><td>${esc(c.desc)}</td></tr>`).join("")}</table>`,
      ok: "Close", cancel: null,
    });
  }
  function showShortcuts() {
    const rows = [
      ["Wheel", "Zoom at the cursor"], ["Left-drag / middle-drag", "Pan"], ["Double middle-click", "Zoom extents"],
      ["Click", "Select entity (shows attributes + matching DXF/GIS object)"], ["Right-click / Esc", "Clear selection, leave mode"],
      ["Pinch (touch)", "Zoom"], ["1 · 2 · 3", "Input · DXF · Split view"], ["+ / −", "Zoom in / out"],
      ["F1", "Command reference"], ["F7", "Grid on/off"], ["Ctrl+O", "Upload"], ["Ctrl+S", "Download DXF"], ["Ctrl+Enter", "Convert"], ["Ctrl+9", "Command line on/off"],
      ["Any letter", "Starts typing a command"],
    ];
    modal({ title: "Keyboard & mouse", html: `<table>${rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join("")}</table>`, ok: "Close", cancel: null });
  }
  function showAbout() {
    const v = S.versions;
    modal({
      title: "About the conversion engine",
      html: `<p>Conversions run your <code>converter.py</code> (GIS TO DXF CONVERTER ENGINE) unchanged: <code>convert_gis_to_dxf()</code> reads SHP / GPKG / GeoJSON with geopandas, keeps the original coordinates (no reprojection), writes LWPOLYLINE / POINT entities per layer with elevation, and stores every attribute as XDATA <code>GIS_ATTRIBUTES</code>.</p>
        <p>The DXF view is drawn by reading the generated file back with ezdxf, so it shows what AutoCAD will open.</p>
        <table>${Object.entries(v).map(([k, x]) => `<tr><td>${esc(k)}</td><td>${x ? esc(x) : '<span style="color:var(--err)">not found</span>'}</td></tr>`).join("")}</table>`,
      ok: "Close", cancel: null,
    });
  }

  /* -------------------------------------------------------- right tabs */
  function showRightTab(name) {
    $$(".rtabs button").forEach(b => b.classList.toggle("on", b.dataset.rtab === name));
    $("#rtabProps").hidden = name !== "props";
    $("#rtabLayers").hidden = name !== "layers";
    if (name === "layers") renderLayers();
  }

  function banner() {
    log("GIS2DXF Workspace – conversion engine: converter.py (convert_gis_to_dxf)", "sys");
    log("Drop GIS files on the Project Browser, or type UPLOAD.  HELP lists every command.", "sys");
  }

  /* ----------------------------------------------------------- binding */
  function bind() {
    // generic [data-cmd] buttons
    document.addEventListener("click", e => {
      const b = e.target.closest("[data-cmd]");
      if (b && !b.disabled) {
        $$(".menu.open").forEach(m => m.classList.remove("open"));
        runCommand(b.dataset.cmd, true);
      }
    });

    // menus
    $$(".menu-btn").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        const m = btn.parentElement, open = m.classList.contains("open");
        $$(".menu.open").forEach(x => x.classList.remove("open"));
        if (!open) m.classList.add("open");
      });
      btn.addEventListener("mouseenter", () => {
        if ($$(".menu.open").length && !btn.parentElement.classList.contains("open")) {
          $$(".menu.open").forEach(x => x.classList.remove("open"));
          btn.parentElement.classList.add("open");
        }
      });
    });
    document.addEventListener("click", e => { if (!e.target.closest(".menu")) $$(".menu.open").forEach(m => m.classList.remove("open")); });

    // view tabs
    $$(".vtab").forEach(b => b.addEventListener("click", () => setView(b.dataset.view)));

    // dataset list
    $("#dsList").addEventListener("click", e => {
      const rm = e.target.closest("[data-remove]");
      if (rm) { e.stopPropagation(); const d = S.datasets.find(x => x.id === rm.dataset.remove); removeDataset(d).catch(er => toast("Remove failed", er.message, "error")); return; }
      const card = e.target.closest(".ds");
      if (card) setActive(card.dataset.id);
    });

    // upload
    const input = $("#fileInput");
    $("#browseBtn").addEventListener("click", e => { e.stopPropagation(); input.click(); });
    $("#dropzone").addEventListener("click", () => input.click());
    $("#dropzone").addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    input.addEventListener("change", () => { uploadFiles(input.files); input.value = ""; });
    let dragDepth = 0;
    const isFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
    window.addEventListener("dragenter", e => { if (!isFiles(e)) return; e.preventDefault(); dragDepth++; $("#dragVeil").hidden = false; $("#dropzone").classList.add("drag"); });
    window.addEventListener("dragover", e => { if (isFiles(e)) e.preventDefault(); });
    window.addEventListener("dragleave", e => { if (!isFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) { $("#dragVeil").hidden = true; $("#dropzone").classList.remove("drag"); } });
    window.addEventListener("drop", async e => {
      if (!isFiles(e)) return;
      e.preventDefault(); dragDepth = 0; $("#dragVeil").hidden = true; $("#dropzone").classList.remove("drag");
      uploadFiles(await filesFromDataTransfer(e.dataTransfer));
    });

    // settings
    $("#setElevField").addEventListener("change", e => updateSetting("elevation_field", e.target.value));
    $("#setUseElev").addEventListener("change", e => updateSetting("use_elevation", e.target.checked));
    $("#setDxfVersion").addEventListener("change", e => updateSetting("dxf_version", e.target.value));
    $("#setOutName").addEventListener("change", e => updateSetting("output_name", e.target.value.trim()));

    // right tabs & layers
    $$(".rtabs button").forEach(b => b.addEventListener("click", () => showRightTab(b.dataset.rtab)));
    $("#layerFilter").addEventListener("input", renderLayers);
    $$("[data-lcmd]").forEach(b => b.addEventListener("click", () => {
      const c = b.dataset.lcmd;
      setAllLayers(c === "on" ? () => true : c === "off" ? () => false : l => !l.visible);
    }));
    const ll = $("#layerList");
    ll.addEventListener("click", e => {
      const eye = e.target.closest("[data-eye]");
      if (eye) { const l = layerViewer().layers.find(x => x.name === eye.dataset.eye); if (l) setLayer(l.name, !l.visible); return; }
      const z = e.target.closest("[data-zoomlayer]");
      if (z) layerViewer().zoomToLayer(z.dataset.zoomlayer);
    });
    ll.addEventListener("dblclick", e => {
      const row = e.target.closest("[data-layer]");
      if (!row) return;
      const name = row.dataset.layer;
      setAllLayers(l => l.name === name || cleanLayerName(l.name) === cleanLayerName(name));
      log(`Isolated layer ${name}`, "sys");
    });

    // collapsible property sections
    $("#rtabProps").addEventListener("click", e => { const h = e.target.closest(".psec-h"); if (h) h.parentElement.classList.toggle("closed"); });

    // log filter
    $$("#logFilter button").forEach(b => b.addEventListener("click", () => {
      $$("#logFilter button").forEach(x => x.classList.toggle("on", x === b));
      logEl.dataset.filter = b.dataset.level;
    }));

    // command line resize
    $("#cmdResize").addEventListener("pointerdown", e => {
      const center = $(".center");
      if (center.classList.contains("cmd-collapsed")) return;
      const startY = e.clientY, startH = $("#cmdPanel").getBoundingClientRect().height;
      const move = ev => { const h = Math.max(90, Math.min(window.innerHeight * 0.6, startH - (ev.clientY - startY))); document.documentElement.style.setProperty("--cmd-h", `${h}px`); };
      const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
      window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
    });

    // command input
    const ci = $("#cmdInput"), sug = $("#cmdSuggest");
    let sugIndex = -1;
    const suggestions = () => {
      const w = ci.value.trim().split(/\s+/)[0].toUpperCase();
      if (!w || ci.value.includes(" ")) return [];
      return COMMANDS.filter(c => c.name.startsWith(w) || c.alias.some(a => a.startsWith(w))).slice(0, 8);
    };
    const renderSug = () => {
      const list = suggestions();
      sug.hidden = !list.length;
      sug.innerHTML = list.map((c, i) => `<div class="${i === sugIndex ? "on" : ""}" data-sug="${c.name}"><b>${c.name}</b><span>${esc(c.desc)}</span></div>`).join("");
    };
    ci.addEventListener("input", () => { sugIndex = -1; renderSug(); });
    ci.addEventListener("blur", () => setTimeout(() => { sug.hidden = true; }, 150));
    sug.addEventListener("mousedown", e => { const d = e.target.closest("[data-sug]"); if (d) { e.preventDefault(); ci.value = d.dataset.sug + " "; renderSug(); ci.focus(); } });
    ci.addEventListener("keydown", e => {
      const list = suggestions();
      if (e.key === "Tab") { e.preventDefault(); if (list.length) { ci.value = list[Math.max(0, sugIndex)].name + " "; renderSug(); } return; }
      if (e.key === "ArrowDown" && !sug.hidden) { e.preventDefault(); sugIndex = Math.min(list.length - 1, sugIndex + 1); renderSug(); return; }
      if (e.key === "ArrowUp" && !sug.hidden && sugIndex > 0) { e.preventDefault(); sugIndex--; renderSug(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); if (S.history.length) { S.histPos = S.histPos < 0 ? S.history.length - 1 : Math.max(0, S.histPos - 1); ci.value = S.history[S.histPos]; } return; }
      if (e.key === "ArrowDown") { e.preventDefault(); if (S.histPos >= 0) { S.histPos++; ci.value = S.history[S.histPos] || ""; if (S.histPos >= S.history.length) S.histPos = -1; } return; }
      if (e.key === "Escape") { ci.value = ""; sug.hidden = true; ci.blur(); setMode("select"); return; }
      if (e.key === "Enter" || (e.key === " " && !ci.value.trim())) {
        e.preventDefault();
        let text = ci.value.trim();
        if (sugIndex >= 0 && list[sugIndex]) text = list[sugIndex].name;
        if (!text && S.lastCommand) text = S.lastCommand;
        if (text) { S.history.push(text); S.histPos = -1; runCommand(text); }
        ci.value = ""; sugIndex = -1; sug.hidden = true;
      }
    });

    // global keys
    document.addEventListener("keydown", e => {
      if (!$("#modal").hidden) return;
      const typing = e.target.matches("input, select, textarea");
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.key.toLowerCase() === "o") { e.preventDefault(); $("#fileInput").click(); return; }
      if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); download(active()); return; }
      if (ctrl && e.key === "Enter") { e.preventDefault(); convert(active()); return; }
      if (ctrl && e.key === "9") { e.preventDefault(); $(".center").classList.toggle("cmd-collapsed"); return; }
      if (e.key === "F1") { e.preventDefault(); showHelp(); return; }
      if (e.key === "F7") { e.preventDefault(); toggle("grid"); return; }
      if (typing) return;
      if (e.key === "Escape") {
        $$(".menu.open").forEach(m => m.classList.remove("open"));
        setMode("select");
        HIDDEN.deselect();
        return;
      }
      if (ctrl || e.altKey) return;
      if (e.key === "1") return setView("input");
      if (e.key === "2") return setView("output");
      if (e.key === "3") return setView("split");
      if (e.key === "+" || e.key === "=") return zoomCmd(["IN"]);
      if (e.key === "-") return zoomCmd(["OUT"]);
      if ((e.key === "Enter" || e.key === " ") && S.lastCommand && e.target === document.body) { e.preventDefault(); runCommand(S.lastCommand); return; }
      if (/^[a-z?]$/i.test(e.key)) { ci.focus(); }   // AutoCAD style: typing goes to the command line
    });

    window.addEventListener("beforeunload", e => {
      if (S.datasets.some(d => BUSY.includes(d.status))) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  /* -------------------------------------------------------------- boot */
  async function boot() {
    viewers.input = makeViewer("input", $("#vpInput"));
    viewers.output = makeViewer("output", $("#vpOutput"));
    try { Object.assign(S.toggles, JSON.parse(localStorage.getItem("gis2dxf.toggles") || "{}")); } catch (_) {}
    bind();
    applyToggles();
    setView("input");
    renderDatasets();
    refreshActive();
    banner();

    api("/api/health").then(h => {
      S.versions = h.versions;
      const v = h.versions, badge = $("#engineBadge");
      const ok = v.ezdxf && v.geopandas;
      badge.classList.add(ok ? "ok" : (v.ezdxf ? "ok" : "bad"));
      badge.querySelector("span").textContent = `ezdxf ${v.ezdxf || "?"} · geopandas ${v.geopandas || "?"}`;
      badge.title = Object.entries(v).map(([k, x]) => `${k} ${x || "not found"}`).join("\n");
    }).catch(() => { $("#engineBadge").classList.add("bad"); $("#engineBadge span").textContent = "Engine offline"; });

    try {
      const data = await refreshWorkspace();
      if (data.datasets.length) {
        log(`Workspace restored – ${data.datasets.length} dataset(s).`, "sys");
        const ds = active();
        if (ds) {
          const prev = await api(`/api/datasets/${ds.id}/log`).catch(() => null);
          if (prev && prev.logs.length) {
            log(`— last log of ${ds.name} —`, "sys");
            prev.logs.slice(-60).forEach(l => log(l.msg, l.level, ds.name, l.t));
          }
        }
      }
      status("Ready");
    } catch (e) {
      log(e.message, "error");
      status("Server not reachable");
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
