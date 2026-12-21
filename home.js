/* Màn hình chính, thanh dưới, và lưu tài liệu trong máy (IndexedDB).
   Dùng các thứ có sẵn trong app.js: state, nav, show, renderPages, runQueue, setToolMode, busy... */
"use strict";

(function () {
  const APP_VERSION = "2.0";
  const MAIN_SCREENS = ["home", "docs", "toolbox", "me"]; // các màn có thanh dưới
  const FILTER_NAMES = { original: "Gốc", clear: "Làm rõ", gray: "Xám", bw: "Đen trắng" };

  /* ---------- Tiện ích nhỏ ---------- */
  const pad = (n) => String(n).padStart(2, "0");
  function fmtTime(ms) { // "HH:mm dd/MM/yyyy"
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  }
  const defaultName = () => "Bản quét " + fmtTime(Date.now());
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const defaultFilter = () => localStorage.getItem("filter") || "clear";

  let toastTimer = null;
  function toast(text) {
    const t = $("toast"); t.textContent = text; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
  }

  // Hộp thoại trong trang. Trả về Promise: với ô nhập là chuỗi (hoặc null nếu huỷ), không có ô nhập là true/false.
  function dialog({ title, text, input, ok, danger }) {
    return new Promise((resolve) => {
      $("dlg-title").textContent = title || "";
      $("dlg-text").textContent = text || "";
      const inp = $("dlg-input"); inp.hidden = input === undefined; inp.value = input || "";
      $("dlg-ok").textContent = ok || "OK";
      $("dlg-ok").classList.toggle("danger", !!danger);
      $("dlg").hidden = false;
      if (input !== undefined) { inp.focus(); inp.select(); }
      const close = (v) => {
        $("dlg").hidden = true;
        $("dlg-ok").onclick = $("dlg-cancel").onclick = inp.onkeydown = null;
        resolve(v);
      };
      $("dlg-ok").onclick = () => close(input === undefined ? true : inp.value.trim());
      $("dlg-cancel").onclick = () => close(input === undefined ? false : null);
      inp.onkeydown = (e) => { if (e.key === "Enter") $("dlg-ok").click(); if (e.key === "Escape") $("dlg-cancel").click(); };
    });
  }

  /* ---------- IndexedDB: kho "docs" (cả tài liệu) và kho "meta" (tóm tắt nhẹ để vẽ danh sách nhanh) ---------- */
  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error("Trình duyệt không hỗ trợ lưu trong máy."));
      let rq;
      try { rq = indexedDB.open("scan-anh", 1); } catch (e) { return reject(e); }
      rq.onupgradeneeded = () => {
        const db = rq.result;
        if (!db.objectStoreNames.contains("docs")) db.createObjectStore("docs", { keyPath: "id" });
        if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "id" });
      };
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
      rq.onblocked = () => reject(new Error("Kho lưu trữ đang bị chặn."));
    });
    dbPromise.catch(() => { dbPromise = null; }); // lần sau thử mở lại
    return dbPromise;
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const txDone = (tx) => new Promise((res, rej) => {
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error("Lưu bị huỷ."));
  });

  async function dbPutDoc(rec) {
    const db = await openDb();
    const tx = db.transaction(["docs", "meta"], "readwrite");
    tx.objectStore("docs").put(rec);
    tx.objectStore("meta").put({
      id: rec.id, name: rec.name, created: rec.created, updated: rec.updated,
      count: rec.pages.length, thumb: rec.pages[0] ? rec.pages[0].thumb : "",
    });
    await txDone(tx);
  }
  async function dbDelete(id) {
    const db = await openDb();
    const tx = db.transaction(["docs", "meta"], "readwrite");
    tx.objectStore("docs").delete(id); tx.objectStore("meta").delete(id);
    await txDone(tx);
  }
  async function dbClear() {
    const db = await openDb();
    const tx = db.transaction(["docs", "meta"], "readwrite");
    tx.objectStore("docs").clear(); tx.objectStore("meta").clear();
    await txDone(tx);
  }
  async function listDocs() { // mới nhất trước; lỗi thì trả về mảng rỗng
    try {
      const db = await openDb();
      const all = await reqP(db.transaction("meta").objectStore("meta").getAll());
      return all.sort((a, b) => b.updated - a.updated);
    } catch (e) { return []; }
  }
  async function dbGetDoc(id) {
    const db = await openDb();
    return reqP(db.transaction("docs").objectStore("docs").get(id));
  }

  /* ---------- Tài liệu hiện tại và tự lưu ---------- */
  state.doc = null;                 // {id, name, created, saved}
  state.filter = defaultFilter();
  let loading = false, timer = null, chain = Promise.resolve();

  function ensureDoc() {
    if (!state.doc) state.doc = { id: newId(), name: defaultName(), created: Date.now(), saved: false };
    return state.doc;
  }
  function setSavedText(t) { $("doc-saved").textContent = t; }
  function saveError(e) {
    const full = e && (e.name === "QuotaExceededError" || /quota/i.test(e.message || ""));
    const msg = full ? "Bộ nhớ máy đã đầy, tài liệu chưa được lưu. Hãy xoá bớt tài liệu cũ." : "Không lưu được vào máy (có thể trình duyệt đang tắt lưu trữ). App vẫn dùng được nhưng tài liệu sẽ mất khi đóng.";
    setSavedText("Chưa lưu"); toast(msg);
  }

  function flushSave() { // lưu ngay; trả về Promise xong việc
    clearTimeout(timer); timer = null;
    const d = state.doc;
    if (!state.pages.length) {                 // tài liệu rỗng: không lưu, và xoá bản đã lưu (nếu có)
      if (d && d.saved) { d.saved = false; const id = d.id; chain = chain.then(() => dbDelete(id)).catch(() => {}); }
      return chain;
    }
    const doc = ensureDoc(); doc.updated = Date.now();
    const rec = { id: doc.id, name: doc.name, created: doc.created, updated: doc.updated, pages: state.pages.map((p) => ({ ...p })) };
    chain = chain.then(() => dbPutDoc(rec)).then(() => { doc.saved = true; setSavedText("Đã lưu trong máy"); }).catch(saveError);
    return chain;
  }
  function scheduleSave() { setSavedText("Đang lưu…"); clearTimeout(timer); timer = setTimeout(flushSave, 600); }

  document.addEventListener("pageschanged", () => {
    if (loading) return;
    if (state.pages.length || (state.doc && state.doc.saved)) scheduleSave();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden && timer) flushSave(); });
  window.addEventListener("pagehide", () => { if (timer) flushSave(); });

  async function newDocument() { // tài liệu mới rỗng
    await flushSave();
    state.pages = []; state.doc = null; state.queue = []; state.editIndex = -1; state.filter = defaultFilter();
    renderPages(); setSavedText("");
  }
  async function openDocument(id) {
    await flushSave();
    busy(true, "Đang mở tài liệu…"); await tick();
    try {
      const d = await dbGetDoc(id);
      if (!d) { toast("Không tìm thấy tài liệu này."); return; }
      loading = true;
      state.pages = d.pages; state.queue = []; state.editIndex = -1;
      state.doc = { id: d.id, name: d.name, created: d.created, saved: true };
      setSavedText("Đã lưu trong máy");
      nav.toDoc();
    } catch (e) { toast("Không mở được tài liệu này."); }
    finally { loading = false; busy(false); }
  }
  async function deleteDocument(id) {
    clearTimeout(timer); timer = null;
    if (state.doc && state.doc.id === id) { state.pages = []; state.doc = null; renderPages(); }
    chain = chain.then(() => dbDelete(id)).catch(() => toast("Không xoá được tài liệu."));
    await chain;
  }
  async function renameDocument(name) {
    name = (name || "").trim(); if (!name) return;
    ensureDoc().name = name; updateDocName();
    if (state.pages.length) await flushSave();
  }
  async function clearAllDocuments() {
    clearTimeout(timer); timer = null;
    state.pages = []; state.doc = null; renderPages();
    chain = chain.then(() => dbClear()).catch(() => toast("Không xoá được toàn bộ tài liệu."));
    await chain;
  }

  /* ---------- Gọi camera ---------- */
  function startCamera() {
    if (typeof openCamera === "function") openCamera(); else $("in-camera").click();
  }
  async function scanNow() { await newDocument(); startCamera(); }

  /* ---------- Điều hướng ---------- */
  let current = "home", toolsFrom = "home";
  const baseShow = show;
  show = function (name) {                       // bọc hàm show của app.js: thêm việc cập nhật thanh dưới và làm mới màn
    current = name;
    baseShow(name);
    const main = MAIN_SCREENS.includes(name);
    $("tabbar").hidden = !main;
    document.body.classList.toggle("has-tabs", main);
    const tab = name === "tools" ? "toolbox" : name;
    document.querySelectorAll("#tabbar button").forEach((b) => b.classList.toggle("on", main && b.dataset.tab === tab));
    if (name === "home") renderRecent();
    else if (name === "docs") renderDocs();
    else if (name === "me") renderMe();
    else if (name === "doc") updateDocName();
  };
  nav.toDoc = () => { show("doc"); renderPages(); };

  function openTool(mode) { toolsFrom = current === "tools" ? toolsFrom : current; setToolMode(mode); show("tools"); }
  async function openOcrOfLatest() {
    if (!state.pages.length) {
      const list = await listDocs();
      if (!list.length) { toast("Chưa có tài liệu nào để nhận chữ. Hãy quét hoặc nhập ảnh trước."); return; }
      await openDocument(list[0].id);
    } else nav.toDoc();
    if (state.pages.length) $("btn-ocr").click();
  }
  async function imagesToPdf(files) {
    if (!files.length) return;
    if (!state.cvReady) { toast("Bộ xử lý ảnh chưa tải xong, đợi vài giây rồi thử lại."); return; }
    await newDocument();
    runQueue(files, "raw");
  }

  /* ---------- Vẽ danh sách tài liệu ---------- */
  function docItem(m, withDelete) {
    const el = document.createElement("div"); el.className = "docitem";
    el.innerHTML = '<button class="open"><img alt=""><span class="info"><b></b><small></small></span></button>' +
      (withDelete ? '<button class="del" aria-label="Xoá tài liệu">🗑️</button>' : "");
    const img = el.querySelector("img"); if (m.thumb) img.src = m.thumb; else img.removeAttribute("src");
    el.querySelector("b").textContent = m.name;
    el.querySelector("small").textContent = `${fmtTime(m.updated)} · ${m.count} trang`;
    el.querySelector(".open").onclick = () => openDocument(m.id);
    if (withDelete) el.querySelector(".del").onclick = async () => {
      if (await dialog({ title: "Xoá tài liệu?", text: `"${m.name}" sẽ bị xoá khỏi máy, không khôi phục được.`, ok: "Xoá", danger: true })) { await deleteDocument(m.id); renderDocs(); }
    };
    return el;
  }
  async function renderRecent() {
    const box = $("recent"), list = (await listDocs()).slice(0, 4);
    box.innerHTML = "";
    $("btn-all").hidden = list.length === 0;
    if (!list.length) { box.innerHTML = '<div class="empty small">Chưa có tài liệu nào.<br>Bấm "Quét ngay" hoặc "Ảnh sang PDF" để bắt đầu.</div>'; return; }
    list.forEach((m) => box.appendChild(docItem(m, false)));
  }
  let docsAll = [];
  async function renderDocs() {
    docsAll = await listDocs();
    $("docs-count").textContent = docsAll.length ? docsAll.length + " tài liệu" : "";
    drawDocs();
  }
  function drawDocs() {
    const q = $("docs-search").value.trim().toLowerCase();
    const list = docsAll.filter((m) => m.name.toLowerCase().includes(q));
    const box = $("docs-list"); box.innerHTML = "";
    $("docs-empty").hidden = list.length > 0;
    $("docs-empty").innerHTML = docsAll.length ? "Không có tài liệu nào khớp tên này." : "Chưa có tài liệu nào.<br>Hãy quét hoặc nhập ảnh ở Trang chủ.";
    list.forEach((m) => box.appendChild(docItem(m, true)));
  }
  function updateDocName() { $("doc-name").textContent = (state.doc ? state.doc.name : defaultName()) + " ✎"; }

  /* ---------- Màn "Tôi" ---------- */
  const mb = (n) => (n / 1048576).toFixed(n > 10485760 ? 0 : 1) + " MB";
  async function renderMe() {
    document.querySelectorAll("#me-filters button").forEach((b) => b.classList.toggle("on", b.dataset.df === defaultFilter()));
    $("me-version").textContent = "Scan Ảnh, phiên bản " + APP_VERSION;
    const n = (await listDocs()).length;
    let t = `${n} tài liệu trong máy.`;
    try {
      if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); t += ` Đang dùng khoảng ${mb(e.usage || 0)}` + (e.quota ? ` trên ${mb(e.quota)} có thể dùng.` : "."); }
    } catch (e) { /* bỏ qua */ }
    $("me-storage").textContent = t;
  }

  /* ---------- Gắn sự kiện ---------- */
  document.querySelectorAll(".js-scan").forEach((b) => b.addEventListener("click", scanNow));
  $("btn-add").addEventListener("click", startCamera);
  $("tile-merge").addEventListener("click", () => openTool("merge"));
  $("tile-split").addEventListener("click", () => openTool("split"));
  for (const id of ["in-img2pdf", "in-img2pdf-2"]) $(id).addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; imagesToPdf(f); });
  $("btn-all").addEventListener("click", () => show("docs"));
  document.querySelectorAll("#screen-toolbox [data-tool]").forEach((b) => b.addEventListener("click", () => openTool(b.dataset.tool)));
  $("tool-ocr").addEventListener("click", openOcrOfLatest);
  document.querySelectorAll("#tabbar button").forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));
  $("tools-back").addEventListener("click", () => show(toolsFrom));
  $("ocr-back").addEventListener("click", () => show("doc"));
  $("doc-back").addEventListener("click", () => show("home"));
  $("docs-search").addEventListener("input", drawDocs);
  $("doc-name").addEventListener("click", async () => {
    const n = await dialog({ title: "Đổi tên tài liệu", input: state.doc ? state.doc.name : defaultName(), ok: "Lưu" });
    if (n) renameDocument(n);
  });
  $("me-filters").addEventListener("click", (e) => {
    const f = e.target.dataset.df; if (!f) return;
    localStorage.setItem("filter", f); state.filter = f; renderMe();
  });
  $("me-clear").addEventListener("click", async () => {
    if (await dialog({ title: "Xoá toàn bộ tài liệu?", text: "Tất cả tài liệu đã lưu trong máy sẽ bị xoá, không khôi phục được.", ok: "Xoá hết", danger: true })) {
      await clearAllDocuments(); toast("Đã xoá toàn bộ tài liệu."); renderMe();
    }
  });

  show("home"); // khởi động: hiện thanh dưới và danh sách gần đây
  window.Home = { listDocs, openDocument, deleteDocument, renameDocument, clearAllDocuments, newDocument, flushSave, scanNow, toast, dialog };
})();
