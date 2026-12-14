// The source page: shows one page of a workspace PDF under the citations. The PDF is fetched from the host with the token and
// handed to pdf.js as bytes (no token in an address). pdf.js loads only when a page is first asked for. The page is drawn on a
// canvas: no text layer, no links, no scripts from the PDF. Everything shown as text is set with textContent.
"use strict";

const SourcePreview = (() => {
  const $ = (id) => document.getElementById(id);
  const LIB = "/vendor/pdf.min.mjs";
  const WORKER = "/vendor/pdf.worker.min.mjs";
  const ZOOMS = [1, 1.5, 2, 3, 4]; // times the width of the panel (1 = the whole width fits)
  const MAX_DPR = 2;

  let lib; // the loaded pdf.js module
  let doc; // the open PDF
  let docKey = ""; // session id + file name of `doc`
  let want; // { token, sessionId, file, page, ref }
  let zoom = 2; // index into ZOOMS: starts at twice the panel width, where a filing's print is readable; "−" fits the whole page
  let ticket = 0; // newer requests make older ones stop
  let renderTask;
  let drawnWidth = 0;

  const say = (text, cls) => {
    const body = $("preview-body");
    body.replaceChildren();
    body.className = `body ${cls || "muted"}`;
    body.textContent = text;
  };

  async function loadLib() {
    if (lib) return lib;
    try {
      lib = await import(LIB);
    } catch {
      throw new Error("The PDF viewer is not installed. Run npm install and restart the host.");
    }
    lib.GlobalWorkerOptions.workerSrc = WORKER;
    return lib;
  }

  async function closeDoc() {
    if (renderTask) {
      renderTask.cancel();
      renderTask = undefined;
    }
    const old = doc;
    doc = undefined;
    docKey = "";
    if (old) await old.loadingTask.destroy().catch(() => {}); // frees the worker's copy of the PDF
  }

  async function openDoc(w) {
    const key = `${w.sessionId}\n${w.file}`;
    if (doc && docKey === key) return doc;
    await closeDoc();
    const res = await fetch(`/api/sessions/${encodeURIComponent(w.sessionId)}/pdf?name=${encodeURIComponent(w.file)}`, { headers: { "x-ui-token": w.token } });
    if (!res.ok) {
      const data = await res.json().catch(() => undefined);
      throw new Error((data && data.error) || `The file could not be loaded (${res.status}).`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    const pdfjs = await loadLib();
    const task = pdfjs.getDocument({
      data: bytes,
      cMapUrl: "/vendor/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/vendor/standard_fonts/",
      iccUrl: "/vendor/iccs/",
      enableScripting: false, // a PDF's own scripts never run
      isEvalSupported: false,
    });
    try {
      doc = await task.promise;
    } catch (err) {
      await task.destroy().catch(() => {});
      throw new Error(err && err.name === "PasswordException" ? "This PDF is password-protected." : "This file could not be opened as a PDF.");
    }
    docKey = key;
    return doc;
  }

  function header() {
    $("preview-title").textContent = want.ref ? `Source page · [${want.ref}]` : "Source page";
    $("preview-close").hidden = false;
    $("preview-bar").hidden = false;
    $("preview").classList.add("open");
  }

  async function draw() {
    const mine = ++ticket;
    if (!want) return;
    header();
    window.dispatchEvent(new CustomEvent("sourcepreview", { detail: { file: want.file, page: want.page } }));
    $("preview-pos").textContent = `${want.file} · p.${want.page}`;
    say("Loading the page…");
    try {
      const pdf = await openDoc(want);
      if (mine !== ticket) return;
      const n = pdf.numPages;
      if (!Number.isInteger(want.page) || want.page < 1 || want.page > n) throw new Error(`This PDF has ${n} pages; there is no page ${want.page}.`);
      $("preview-pos").textContent = `${want.file} · p.${want.page} of ${n}`;
      $("preview-prev").disabled = want.page <= 1;
      $("preview-next").disabled = want.page >= n;
      $("preview-out").disabled = zoom === 0;
      $("preview-in").disabled = zoom === ZOOMS.length - 1;
      const page = await pdf.getPage(want.page);
      if (mine !== ticket) return;
      const body = $("preview-body");
      const avail = Math.max(160, body.clientWidth - 20);
      const base = page.getViewport({ scale: 1 });
      const cssScale = (avail / base.width) * ZOOMS[zoom];
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      const viewport = page.getViewport({ scale: cssScale * dpr });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
      canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `Page ${want.page} of ${want.file}`);
      if (renderTask) renderTask.cancel();
      renderTask = page.render({ canvasContext: canvas.getContext("2d"), viewport });
      try {
        await renderTask.promise;
      } catch (err) {
        if (err && err.name === "RenderingCancelledException") return;
        throw err;
      }
      if (mine !== ticket) return;
      body.replaceChildren(canvas);
      body.className = "body page-view";
      drawnWidth = body.clientWidth;
    } catch (err) {
      if (mine === ticket) say(err instanceof Error ? err.message : "The page could not be shown.", "error");
    }
  }

  function show(w) {
    want = { token: w.token, sessionId: w.sessionId, file: w.file, page: w.page, ref: w.ref };
    if (!Number.isInteger(want.page)) {
      header();
      $("preview-pos").textContent = want.file;
      return say("This citation has no page number, so there is no page to show.");
    }
    return draw();
  }

  function clear() {
    ticket++;
    want = undefined;
    void closeDoc();
    $("preview-title").textContent = "Source page";
    $("preview-close").hidden = true;
    $("preview-bar").hidden = true;
    $("preview").classList.remove("open");
    say("Use “View page” on a page citation to see where it is printed.");
    window.dispatchEvent(new CustomEvent("sourcepreview", { detail: { file: "", page: 0 } }));
  }

  function step(delta) {
    if (!want) return;
    want = { ...want, page: want.page + delta, ref: 0 }; // another page is no longer "the cited" one
    void draw();
  }
  function zoomBy(delta) {
    const next = Math.min(ZOOMS.length - 1, Math.max(0, zoom + delta));
    if (next === zoom) return;
    zoom = next;
    void draw();
  }

  $("preview-close").addEventListener("click", clear);
  $("preview-prev").addEventListener("click", () => step(-1));
  $("preview-next").addEventListener("click", () => step(1));
  $("preview-out").addEventListener("click", () => zoomBy(-1));
  $("preview-in").addEventListener("click", () => zoomBy(1));

  // Fit-to-width follows the panel: draw again when its width changes (not on every pixel)
  let timer;
  new ResizeObserver(() => {
    if (!want || Math.abs($("preview-body").clientWidth - drawnWidth) < 8) return;
    clearTimeout(timer);
    timer = setTimeout(() => void draw(), 200);
  }).observe($("preview-body"));

  return { show, clear };
})();
