/* Xuất PDF: chọn khổ giấy + PDF tìm kiếm được (có lớp chữ ẩn Việt + Nhật).
   File này tự gắn các ô chọn vào màn tài liệu và màn "Tôi" (không cần sửa index.html/home.js).
   Dùng pdf-lib dựng PDF, và Tesseract.js (chế độ pdfTextOnly) tạo lớp chữ ẩn. */
"use strict";

const A4_W = 595.28, A4_H = 841.89;           // khổ A4 tính bằng điểm PDF (1 điểm = 1/72 inch)
const PAPERS = [["auto", "Tự nhận A4"], ["a4", "A4"], ["keep", "Giữ tỷ lệ ảnh"]];
const getPaper = () => { const v = localStorage.getItem("paper"); return PAPERS.some((p) => p[0] === v) ? v : "auto"; };
const getSearchable = () => localStorage.getItem("searchable") === "1";

/* Tính khổ trang và vị trí đặt ảnh. Trả về {w, h, x, y, iw, ih} (đơn vị điểm PDF) */
function layoutPage(imgW, imgH, paper) {
  const land = imgW > imgH;
  const ratio = Math.max(imgW, imgH) / Math.min(imgW, imgH);
  const a4Like = ratio > 1.414 * 0.9 && ratio < 1.414 * 1.1;   // gần A4: 1,414 ± 10%
  const pw = land ? A4_H : A4_W, ph = land ? A4_W : A4_H;
  if (paper === "keep" || (paper === "auto" && !a4Like)) {
    // giữ tỉ lệ ảnh: rộng 210mm, cao theo ảnh
    return { w: A4_W, h: (A4_W * imgH) / imgW, x: 0, y: 0, iw: A4_W, ih: (A4_W * imgH) / imgW };
  }
  // tự nhận A4 và ảnh gần đúng A4 (lệch dưới 4%): phủ kín khổ
  if (paper === "auto" && Math.abs(ratio / 1.414 - 1) < 0.04) return { w: pw, h: ph, x: 0, y: 0, iw: pw, ih: ph };
  // còn lại: vừa khổ A4, giữ tỉ lệ, căn giữa, nền trắng
  const k = Math.min(pw / imgW, ph / imgH), iw = imgW * k, ih = imgH * k;
  return { w: pw, h: ph, x: (pw - iw) / 2, y: (ph - ih) / 2, iw, ih };
}

/* Tesseract chia chữ thành từng "từ" rời, mỗi từ kèm một dấu cách; với tiếng Nhật việc này làm chuỗi bị tách
   ("お 世話 に な っ て") nên tìm "お世話になっております。" không ra. Hàm này sửa nội dung lớp chữ ẩn: các từ liên tiếp
   cùng dòng mà kết thúc bằng chữ Nhật/Hán/dấu câu toàn chiều rộng (mã >= 0x3000) được gộp thành MỘT đoạn chữ liền,
   bỏ dấu cách thừa, rồi co giãn ngang (Tz) cho vừa đúng độ rộng cũ. Từ tiếng Việt giữ nguyên. */
function gopChuNhat(doc) {
  const { PDFName, PDFArray, PDFRawStream, decodePDFRawStream } = PDFLib;
  const node = doc.getPage(0).node;
  let c = node.Contents();
  if (c instanceof PDFArray) c = doc.context.lookup(c.get(0));
  if (!(c instanceof PDFRawStream)) return;
  const text = new TextDecoder("latin1").decode(decodePDFRawStream(c).decode());
  // mỗi "từ": [Td dx dy] [Tf cỡ chữ] Tz [ <hex> ] TJ
  const re = /(?:(-?[\d.]+) (-?[\d.]+) Td )?(\/\S+ ([\d.]+) Tf )?(-?[\d.]+) Tz \[ <([0-9A-Fa-f]*)> \] TJ/g;
  const endsCjk = (hex) => { const h = hex.endsWith("0020") ? hex.slice(0, -4) : hex; return h.length >= 4 && parseInt(h.slice(-4), 16) >= 0x3000; };
  const noSpace = (hex) => (hex.endsWith("0020") ? hex.slice(0, -4) : hex);
  let out = "", last = 0, run = null, carryX = 0, carryY = 0, fs = 10;
  const flush = () => {
    if (!run) return;
    const w = run.words, k = w.length, lastHex = w[k - 1];
    const nLast = lastHex.length / 4, keepLast = endsCjk(lastHex) ? noSpace(lastHex) : lastHex;
    const merged = w.slice(0, k - 1).map(noSpace).join("") + keepLast;
    const extent = run.offs.reduce((a, b) => a + b, 0) + (nLast * 0.5 * run.fs * run.tzLast) / 100 * (keepLast.length / lastHex.length);
    const tz = Math.max(1, (extent / ((merged.length / 4) * 0.5 * run.fs)) * 100);
    out += run.head + tz.toFixed(3) + " Tz [ <" + merged + "> ] TJ";
    run = null;
  };
  let m;
  while ((m = re.exec(text))) {
    const gap = text.slice(last, m.index); last = m.index + m[0].length;
    const dx = m[1] === undefined ? null : parseFloat(m[1]), dy = m[1] === undefined ? 0 : parseFloat(m[2]);
    if (m[4]) fs = parseFloat(m[4]);
    const tz = parseFloat(m[5]), hex = m[6];
    if (run && !gap.includes("\n") && dx !== null && endsCjk(run.words[run.words.length - 1])) {
      run.words.push(hex); run.offs.push(dx); run.tzLast = tz; carryX += dx; carryY += dy; // gộp vào đoạn đang mở
      continue;
    }
    flush(); out += gap;
    const head = (dx === null ? "" : (dx + carryX) + " " + (dy + carryY) + " Td ") + (m[3] || "");
    carryX = 0; carryY = 0;
    run = { head, words: [hex], offs: [], fs, tzLast: tz };
  }
  flush(); out += text.slice(last);
  const bytes = Uint8Array.from(out, (ch) => ch.charCodeAt(0));
  node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(bytes)));
}

/* Dựng PDF từ danh sách trang. opts: {paper, searchable, onProgress(i, n, nội dung)}. Trả về Blob.
   Trang nào nhận chữ lỗi vẫn được xuất (không có lớp chữ); danh sách trang lỗi nằm ở buildPdf.lastFailed. */
async function buildPdf(pages, opts = {}) {
  const { PDFDocument } = PDFLib;
  const paper = opts.paper || "auto", n = pages.length;
  const progress = opts.onProgress || (() => {});
  const out = await PDFDocument.create();
  buildPdf.lastFailed = [];
  let worker = null, cur = 0;
  try {
    if (opts.searchable) {
      progress(0, n, "Đang chuẩn bị bộ nhận chữ…");
      const base = new URL("lib/tess/", location.href).href;
      worker = await Tesseract.createWorker("vie+jpn", 1, {
        workerPath: base + "worker.min.js", corePath: base, langPath: base + "lang", workerBlobURL: false, cacheMethod: "none",
        logger: (m) => { if (m.status === "recognizing text" && cur) progress(cur, n, `${Math.round((m.progress || 0) * 100)}%`); },
      });
    }
    for (let i = 0; i < n; i++) {
      cur = i + 1; progress(cur, n, "");
      const blob = pages[i].blob;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
      const img = isJpg ? await out.embedJpg(bytes) : await out.embedPng(bytes); // JPEG giữ nguyên, không nén lại
      const L = layoutPage(img.width, img.height, paper);
      const page = out.addPage([L.w, L.h]);
      page.drawImage(img, { x: L.x, y: L.y, width: L.iw, height: L.ih });
      if (!worker) continue;
      try {
        const r = await worker.recognize(blob, { pdfTitle: "scan", pdfTextOnly: true }, { pdf: true });
        const src = await PDFDocument.load(new Uint8Array(r.data.pdf));
        gopChuNhat(src);                              // bỏ dấu cách thừa giữa các chữ Nhật để tìm kiếm liền mạch
        const [emb] = await out.embedPdf(src, [0]);   // trang chỉ chứa chữ ẩn (không có ảnh)
        page.drawPage(emb, { x: L.x, y: L.y, width: L.iw, height: L.ih }); // co giãn khớp vùng ảnh
      } catch (e) { buildPdf.lastFailed.push(cur); }
    }
  } finally { if (worker) { try { await worker.terminate(); } catch (e) {} } }
  return new Blob([await out.save()], { type: "application/pdf" });
}

/* ---------- Giao diện ---------- */
function syncPaperUi() {
  const v = getPaper();
  document.querySelectorAll("[data-paper]").forEach((b) => b.classList.toggle("on", b.dataset.paper === v));
  const s = $("pdf-searchable"); if (s) s.checked = getSearchable();
}
function setupPdfUi() {
  const chips = () => PAPERS.map(([k, t]) => `<button data-paper="${k}">${t}</button>`).join("");
  // màn tài liệu: thanh nhỏ phía trên hàng nút
  const bar = document.createElement("div"); bar.id = "pdf-opts"; bar.className = "pdf-opts";
  bar.innerHTML = `<span>Khổ PDF:</span><div class="chips" id="doc-paper">${chips()}</div>` +
    `<label class="pdf-search"><input type="checkbox" id="pdf-searchable"> PDF tìm kiếm được (chậm hơn, cần nhận chữ)</label>`;
  const footer = document.querySelector("#screen-doc footer");
  footer.parentNode.insertBefore(bar, footer);
  // màn "Tôi": thẻ cài đặt khổ giấy mặc định
  const card = document.createElement("div"); card.className = "card";
  card.innerHTML = `<h3>Khổ giấy khi xuất PDF</h3><div class="chips" id="me-paper">${chips()}</div>` +
    `<p class="hint left">"Tự nhận A4": ảnh gần tỉ lệ A4 thì xuất đúng khổ A4, ngược lại giữ tỉ lệ ảnh.</p>`;
  const memain = document.querySelector("#screen-me main");
  memain.insertBefore(card, memain.children[1] || null);
  document.addEventListener("click", (e) => {
    const k = e.target.dataset && e.target.dataset.paper; if (!k) return;
    localStorage.setItem("paper", k); syncPaperUi();
  });
  $("pdf-searchable").addEventListener("change", (e) => localStorage.setItem("searchable", e.target.checked ? "1" : "0"));
  syncPaperUi();
}
setupPdfUi();
