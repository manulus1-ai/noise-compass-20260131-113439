/* Noise Compass - mic-powered relative noise app */
const APP_VERSION = "1.0.0";
const STYLE_ID = "arcade-neon";

const $ = (sel) => document.querySelector(sel);
const els = {
  statusPill: $("#statusPill"),
  btnStart: $("#btnStart"),
  btnStop: $("#btnStop"),
  btnBookmark: $("#btnBookmark"),
  btnShare: $("#btnShare"),
  btnHelp: $("#btnHelp"),
  btnExport: $("#btnExport"),
  btnClear: $("#btnClear"),
  fileImport: $("#fileImport"),

  quietTh: $("#quietTh"),
  loudTh: $("#loudTh"),
  smooth: $("#smooth"),
  quietThVal: $("#quietThVal"),
  loudThVal: $("#loudThVal"),
  smoothVal: $("#smoothVal"),
  btnCalm: $("#btnCalm"),

  nowDb: $("#nowDb"),
  avgDb: $("#avgDb"),
  peakDb: $("#peakDb"),
  heading: $("#heading"),
  needle: $("#needle"),

  scope: $("#scope"),
  timeline: $("#timeline"),
  events: $("#events"),

  buildInfo: $("#buildInfo"),

  dlg: $("#dlg"),
  dlgTitle: $("#dlgTitle"),
  dlgBody: $("#dlgBody"),
  dlgClose: $("#dlgClose"),
};

const STORAGE_KEY = "noise-compass:v1";

/**
 * Data model
 * state = {
 *  v: 1,
 *  styleId,
 *  settings: { quietTh, loudTh, smoothing, offsetDb },
 *  events: [{id, ts, kind, nowDb, avgDb, peakDb, seconds, note}],
 * }
 */

function uid(){
  return Math.random().toString(16).slice(2) + "-" + Date.now().toString(16);
}

function clamp(n, a, b){ return Math.max(a, Math.min(b, n)); }
function round1(n){ return Math.round(n*10)/10; }
function fmtTs(ts){
  const d = new Date(ts);
  return d.toLocaleString(undefined, {year:"numeric",month:"short",day:"2-digit",hour:"2-digit",minute:"2-digit"});
}

function encodeHash(obj){
  const json = JSON.stringify(obj);
  const b64 = btoa(unescape(encodeURIComponent(json)));
  return b64.replace(/=+$/,'');
}
function decodeHash(str){
  const padded = str + "===".slice((str.length + 3) % 4);
  const json = decodeURIComponent(escape(atob(padded)));
  return JSON.parse(json);
}

function defaultState(){
  return {
    v: 1,
    styleId: STYLE_ID,
    settings: {
      quietTh: -55,
      loudTh: -28,
      smoothing: 0.75,
      offsetDb: 0,
    },
    events: [],
  };
}

function loadState(){
  // Priority: URL hash -> localStorage -> defaults
  const hash = (location.hash || "").replace(/^#/,"");
  if(hash){
    try{
      const obj = decodeHash(hash);
      if(obj && obj.v === 1 && obj.settings && Array.isArray(obj.events)){
        return obj;
      }
    }catch(e){
      console.warn("Bad hash", e);
    }
  }

  const raw = localStorage.getItem(STORAGE_KEY);
  if(raw){
    try{
      const obj = JSON.parse(raw);
      if(obj && obj.v === 1) return obj;
    }catch(e){
      console.warn("Bad storage", e);
    }
  }
  return defaultState();
}

function saveState(){
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

let state = loadState();

// --- Audio engine ---
let audioCtx = null;
let analyser = null;
let source = null;
let stream = null;
let raf = 0;

let session = {
  running: false,
  startTs: 0,
  samples: 0,
  sumDb: 0,
  peakDb: -Infinity,
  lastDb: -80,
};

function dbfsFromTimeDomainFloat(floatArr){
  // Compute RMS of [-1,1] float samples.
  let sumSq = 0;
  for(let i=0;i<floatArr.length;i++){
    const v = floatArr[i];
    sumSq += v*v;
  }
  const rms = Math.sqrt(sumSq / floatArr.length);
  // Avoid -Inf
  const safe = Math.max(rms, 1e-8);
  const db = 20*Math.log10(safe);
  return db;
}

function classify(db){
  const q = state.settings.quietTh;
  const l = state.settings.loudTh;
  if(db <= q) return "quiet";
  if(db >= l) return "loud";
  return "ok";
}

function headingFor(kind){
  if(kind === "quiet") return "Quiet ✅";
  if(kind === "ok") return "OK 🙂";
  return "Loud ⚠";
}

function needleAngle(db){
  // Map quietTh..loudTh into -50..+50 degrees, clamp.
  const q = state.settings.quietTh;
  const l = state.settings.loudTh;
  const t = (db - q) / (l - q);
  const ang = (t*100 - 50);
  return clamp(ang, -60, 60);
}

function updateTuningUI(){
  els.quietTh.value = String(state.settings.quietTh);
  els.loudTh.value = String(state.settings.loudTh);
  els.smooth.value = String(state.settings.smoothing);

  els.quietThVal.textContent = `${state.settings.quietTh} rel`;
  els.loudThVal.textContent = `${state.settings.loudTh} rel`;
  els.smoothVal.textContent = `${state.settings.smoothing.toFixed(2)}`;
}

function setStatus(txt, mode="idle"){
  els.statusPill.textContent = txt;
  els.statusPill.style.borderColor =
    mode === "live" ? "rgba(53,247,255,.35)" :
    mode === "err" ? "rgba(255,59,89,.45)" :
    "rgba(53,247,255,.22)";
}

function drawScope(floatArr){
  const c = els.scope;
  const ctx = c.getContext("2d");
  const w = c.width, h = c.height;

  ctx.clearRect(0,0,w,h);

  // grid
  ctx.globalAlpha = 0.55;
  ctx.strokeStyle = "rgba(31,46,75,.75)";
  ctx.lineWidth = 1;
  for(let x=0;x<w;x+=45){
    ctx.beginPath(); ctx.moveTo(x,0); ctx.lineTo(x,h); ctx.stroke();
  }
  for(let y=0;y<h;y+=32){
    ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(w,y); ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // waveform
  ctx.strokeStyle = "rgba(53,247,255,.95)";
  ctx.shadowColor = "rgba(53,247,255,.35)";
  ctx.shadowBlur = 16;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for(let i=0;i<floatArr.length;i++){
    const x = (i/(floatArr.length-1))*w;
    const y = (0.5 - floatArr[i]*0.35) * h;
    if(i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;

  // midline
  ctx.strokeStyle = "rgba(255,61,242,.35)";
  ctx.beginPath();
  ctx.moveTo(0, h/2);
  ctx.lineTo(w, h/2);
  ctx.stroke();
}

function updateReadouts(db){
  const kind = classify(db);
  els.nowDb.textContent = `${round1(db)}`;
  els.heading.textContent = headingFor(kind);

  if(session.samples>0){
    els.avgDb.textContent = `${round1(session.sumDb/session.samples)}`;
    els.peakDb.textContent = `${round1(session.peakDb)}`;
  }

  const ang = needleAngle(db);
  els.needle.style.transform = `translateX(-50%) rotate(${ang}deg)`;
}

function loop(){
  if(!session.running) return;

  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);

  drawScope(buf);

  const rawDb = dbfsFromTimeDomainFloat(buf);
  const db = rawDb + state.settings.offsetDb;

  // Exponential smoothing in dB space
  const a = state.settings.smoothing;
  const smoothDb = a*session.lastDb + (1-a)*db;
  session.lastDb = smoothDb;

  session.samples += 1;
  session.sumDb += smoothDb;
  session.peakDb = Math.max(session.peakDb, smoothDb);

  updateReadouts(smoothDb);
  drawTimeline();

  raf = requestAnimationFrame(loop);
}

async function start(){
  setStatus("Requesting mic…","live");
  try{
    stream = await navigator.mediaDevices.getUserMedia({audio:true, video:false});
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 2048;

    source = audioCtx.createMediaStreamSource(stream);
    source.connect(analyser);

    session.running = true;
    session.startTs = Date.now();
    session.samples = 0;
    session.sumDb = 0;
    session.peakDb = -Infinity;
    session.lastDb = -80;

    els.btnStart.disabled = true;
    els.btnStop.disabled = false;
    els.btnBookmark.disabled = false;
    setStatus("Live","live");

    loop();
  } catch (e){
    console.error(e);
    setStatus("Mic blocked","err");
    showHelp(true, e);
  }
}

function stop(){
  session.running = false;
  cancelAnimationFrame(raf);
  raf = 0;

  if(stream){
    for(const t of stream.getTracks()) t.stop();
  }
  stream = null;

  if(audioCtx){
    audioCtx.close();
  }
  audioCtx = null;
  analyser = null;
  source = null;

  els.btnStart.disabled = false;
  els.btnStop.disabled = true;
  els.btnBookmark.disabled = true;
  setStatus("Idle");
}

function bookmark(){
  const now = session.lastDb;
  const avg = session.samples ? session.sumDb/session.samples : now;
  const peak = Number.isFinite(session.peakDb) ? session.peakDb : now;
  const seconds = session.startTs ? Math.round((Date.now() - session.startTs)/1000) : 0;
  const kind = classify(now);

  const ev = {
    id: uid(),
    ts: Date.now(),
    kind,
    nowDb: round1(now),
    avgDb: round1(avg),
    peakDb: round1(peak),
    seconds,
    note: kind === "quiet" ? "Felt calm" : kind === "ok" ? "Normal" : "Too loud",
  };
  state.events.unshift(ev);
  state.events = state.events.slice(0, 60);
  saveState();
  renderEvents();
  drawTimeline();
}

function drawTimeline(){
  const c = els.timeline;
  const ctx = c.getContext("2d");
  const w = c.width, h = c.height;
  ctx.clearRect(0,0,w,h);

  // background
  ctx.fillStyle = "rgba(7,6,15,.55)";
  ctx.fillRect(0,0,w,h);

  // baseline
  ctx.strokeStyle = "rgba(31,46,75,.75)";
  ctx.lineWidth = 1;
  for(let x=0;x<w;x+=60){
    ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,h);ctx.stroke();
  }

  const events = state.events.slice().reverse();
  if(events.length === 0) return;

  const dbs = events.map(e=>e.nowDb);
  const minDb = Math.min(...dbs, state.settings.quietTh-10);
  const maxDb = Math.max(...dbs, state.settings.loudTh+10);

  function yFor(db){
    const t = (db - minDb) / (maxDb - minDb || 1);
    return (1 - t) * (h-18) + 9;
  }

  const xStep = w / Math.max(1, events.length-1);

  // line
  ctx.strokeStyle = "rgba(53,247,255,.85)";
  ctx.shadowColor = "rgba(53,247,255,.25)";
  ctx.shadowBlur = 14;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for(let i=0;i<events.length;i++){
    const x = i*xStep;
    const y = yFor(events[i].nowDb);
    if(i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;

  // dots
  for(let i=0;i<events.length;i++){
    const e = events[i];
    const x = i*xStep;
    const y = yFor(e.nowDb);
    const color = e.kind === "quiet" ? "rgba(183,255,42,.95)" : e.kind === "ok" ? "rgba(53,247,255,.95)" : "rgba(255,59,89,.95)";
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x,y,4.5,0,Math.PI*2);
    ctx.fill();
  }

  // thresholds
  ctx.setLineDash([6,6]);
  ctx.strokeStyle = "rgba(183,255,42,.35)";
  ctx.beginPath();
  ctx.moveTo(0,yFor(state.settings.quietTh));
  ctx.lineTo(w,yFor(state.settings.quietTh));
  ctx.stroke();
  ctx.strokeStyle = "rgba(255,59,89,.35)";
  ctx.beginPath();
  ctx.moveTo(0,yFor(state.settings.loudTh));
  ctx.lineTo(w,yFor(state.settings.loudTh));
  ctx.stroke();
  ctx.setLineDash([]);
}

function renderEvents(){
  els.events.innerHTML = "";
  for(const e of state.events){
    const li = document.createElement("li");
    li.className = "event";
    li.innerHTML = `
      <div>
        <div class="meta">
          <span class="badge ${e.kind}">${e.kind}</span>
          <span>${fmtTs(e.ts)}</span>
          <span class="badge">${e.seconds}s</span>
        </div>
        <div class="nums">
          <span>now <b>${e.nowDb}</b></span>
          <span>avg <b>${e.avgDb}</b></span>
          <span>peak <b>${e.peakDb}</b></span>
        </div>
      </div>
      <div style="display:grid; gap:8px; justify-items:end">
        <button class="btn ghost" data-action="copy" data-id="${e.id}" type="button">Permalink</button>
        <button class="btn ghost danger" data-action="del" data-id="${e.id}" type="button">Delete</button>
      </div>
    `;
    els.events.appendChild(li);
  }

  els.events.querySelectorAll("button").forEach(btn=>{
    btn.addEventListener("click", async ()=>{
      const id = btn.getAttribute("data-id");
      const act = btn.getAttribute("data-action");
      if(act === "del"){
        state.events = state.events.filter(x=>x.id!==id);
        saveState();
        renderEvents();
        drawTimeline();
      } else if(act === "copy"){
        const snapshot = {...state, events: state.events};
        const url = new URL(location.href);
        url.hash = encodeHash(snapshot);
        await navigator.clipboard.writeText(url.toString());
        toast("Permalink copied");
      }
    });
  });
}

function toast(msg){
  const prev = els.statusPill.textContent;
  els.statusPill.textContent = msg;
  setTimeout(()=>{ if(!session.running) els.statusPill.textContent = prev; }, 1200);
}

function showDialog(title, html){
  els.dlgTitle.textContent = title;
  els.dlgBody.innerHTML = html;
  els.dlg.showModal();
}

function showHelp(isError=false, err=null){
  const extra = err ? `<pre class="mono" style="white-space:pre-wrap">${String(err.message||err)}</pre>` : "";
  showDialog(
    isError ? "Microphone access" : "How it works",
    `
    <p><b>Noise Compass</b> reads your microphone signal and estimates a <i>relative</i> level (dBFS-ish).</p>
    <ul>
      <li><b>Quiet</b> / <b>OK</b> / <b>Loud</b> is based on your thresholds.</li>
      <li><b>Calibrate</b> nudges the offset so your typical quiet room lands near “quiet”.</li>
      <li><b>Bookmark moment</b> saves a snapshot into History.</li>
      <li><b>Share</b> creates a permalink (URL hash) containing your data. No server.</li>
    </ul>
    <p><b>Tip:</b> Use this to compare rooms, desks, cafés — not as a certified sound meter.</p>
    ${extra}
    `
  );
}

function exportJson(){
  const blob = new Blob([JSON.stringify(state, null, 2)], {type:"application/json"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `noise-compass-${new Date().toISOString().slice(0,10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function importJson(file){
  const text = await file.text();
  const obj = JSON.parse(text);
  if(obj && obj.v === 1 && obj.settings && Array.isArray(obj.events)){
    state = obj;
    saveState();
    location.hash = ""; // make local state authoritative
    updateTuningUI();
    renderEvents();
    drawTimeline();
    toast("Imported");
  } else {
    toast("Invalid JSON");
  }
}

function clearAll(){
  if(!confirm("Clear all history and settings?")) return;
  state = defaultState();
  saveState();
  location.hash = "";
  updateTuningUI();
  renderEvents();
  drawTimeline();
  toast("Cleared");
}

async function shareAll(){
  const snapshot = {...state, events: state.events};
  const url = new URL(location.href);
  url.hash = encodeHash(snapshot);
  await navigator.clipboard.writeText(url.toString());
  showDialog("Share permalink",
    `<p>Copied a <b>permalink</b> to your clipboard.</p>
     <p class="mono" style="word-break:break-all">${url.toString()}</p>
     <p>It contains your settings + history in the URL hash (local-first).</p>`
  );
}

async function calibrateQuiet(){
  if(!session.running){
    showDialog("Calibrate", "<p>Start the mic first, then calibrate.</p>");
    return;
  }
  showDialog("Calibrate “quiet room”", "<p>Measuring for ~3 seconds… stay as still/quiet as you can.</p>");

  const start = performance.now();
  let n = 0;
  let sum = 0;
  while(performance.now() - start < 3000){
    await new Promise(r=>setTimeout(r, 80));
    n += 1;
    sum += session.lastDb;
  }
  const avg = sum / Math.max(1,n);
  // Nudge offset so avg becomes slightly below quiet threshold.
  const target = state.settings.quietTh - 3;
  const delta = target - avg;
  state.settings.offsetDb = round1(state.settings.offsetDb + delta);
  saveState();
  els.dlg.close();
  toast("Calibrated");
}

function wire(){
  els.buildInfo.textContent = `v${APP_VERSION} • ${STYLE_ID}`;

  updateTuningUI();
  renderEvents();
  drawTimeline();

  els.btnStart.addEventListener("click", start);
  els.btnStop.addEventListener("click", stop);
  els.btnBookmark.addEventListener("click", bookmark);
  els.btnShare.addEventListener("click", shareAll);
  els.btnHelp.addEventListener("click", ()=>showHelp(false));
  els.btnExport.addEventListener("click", exportJson);
  els.btnClear.addEventListener("click", clearAll);

  els.fileImport.addEventListener("change", async (e)=>{
    const f = e.target.files && e.target.files[0];
    if(f) await importJson(f);
    e.target.value = "";
  });

  els.dlgClose.addEventListener("click", ()=>els.dlg.close());

  function syncThresholds(){
    let q = parseInt(els.quietTh.value,10);
    let l = parseInt(els.loudTh.value,10);
    if(l <= q+3) l = q+3;
    state.settings.quietTh = q;
    state.settings.loudTh = l;
    state.settings.smoothing = parseFloat(els.smooth.value);
    updateTuningUI();
    saveState();
    drawTimeline();
  }

  els.quietTh.addEventListener("input", syncThresholds);
  els.loudTh.addEventListener("input", syncThresholds);
  els.smooth.addEventListener("input", syncThresholds);
  els.btnCalm.addEventListener("click", calibrateQuiet);

  // If hash existed, keep it as a share snapshot but store to local too.
  if(location.hash){
    // Preserve imported styleId but don’t enforce.
    saveState();
  }
}

wire();
