// The page: sessions on top, session details and files on the left, the chat in the middle, the citations of the selected
// answer on the right. It sends commands with fetch and reads each session's events from one fetch stream (EventSource cannot
// send the token header). Everything shown is set with textContent: text from the model or from a filing is never HTML.
"use strict";

// ---- token: from the address fragment once, then from this tab's storage (a reload keeps it)
const hash = location.hash.replace(/^#/, "");
if (hash) {
  sessionStorage.setItem("harfinx-token", hash);
  history.replaceState(null, "", location.pathname + location.search);
}
const TOKEN = sessionStorage.getItem("harfinx-token") || "";

const $ = (id) => document.getElementById(id);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "x-ui-token": TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = res.status === 204 ? undefined : await res.json().catch(() => undefined);
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status}).`);
  return data;
}
// A hidden status line for screen readers: the chat itself is redrawn on every event, so it is not a live region.
function announce(text) {
  const st = $("sr-status");
  st.textContent = "";
  setTimeout(() => void (st.textContent = text), 60);
}
// A session on a model that is not on this machine says so in the bar for as long as it is the one shown.
function renderBadge() {
  const badge = $("model-badge");
  const s = current;
  const remote = !!s && s.info.modelIsLocal === false;
  badge.hidden = !remote;
  badge.textContent = remote ? `Remote model (${s.info.provider}/${s.info.model}): your questions and the files it reads are sent to the provider` : "";
}
const say = (text) => void ($("status").textContent = text || "");

// ---- state: one entry per open session; the chat lives in the page only (no replay in this version)
const sessions = new Map(); // id -> { id, workspace, info, turns, usage, files, open, busy, selected, abort }
let current = null;

// The events the host relays from the harness, one typedef per line so an editor can offer and check the field names. The source
// is src/events.ts; test/ui/page-events.test.ts fails when a field there is missing here.
/** @typedef {{ calls: number, input: number, cached: number, output: number, reasoning: number, cost: number }} TokenCounts */
/** @typedef {{ kind: "page", ref: number, file: string, page?: number, lines: string[] } | { kind: "calculation", ref: number, inputsFrom: number[], lines: string[] }} ReferenceItem */
/** @typedef {{ type: "progress", text: string, warn?: true }} ProgressEvent */
/** @typedef {{ type: "answer", kind: "answer" | "partial" | "reasoning", text: string, withheld: boolean, redacted: number }} AnswerEvent */
/** @typedef {{ type: "references", lines: string[], items: ReferenceItem[], notListed: string[], note: string }} ReferencesEvent */
/** @typedef {{ type: "note", text: string, warn?: true }} NoteEvent */
/** @typedef {{ type: "usage", model: string, questionTokens: TokenCounts, sessionTokens: TokenCounts | null, context?: { used: number, window: number, percent: number, high: boolean }, limits: { question: number, session: number } }} UsageEvent */
/** @typedef {{ type: "question_end", outcome: "ok" | "error" | "aborted" | "guard_tripped" | "runaway", message?: string }} QuestionEndEvent */
/** @typedef {{ v: number, seq: number, ts: string, question: number } & (ProgressEvent | AnswerEvent | ReferencesEvent | NoteEvent | UsageEvent | QuestionEndEvent)} HostEvent */

function turnFor(s, question) {
  let t = s.turns[s.turns.length - 1];
  if (t && t.question === undefined && question !== undefined) t.question = question; // the question this page just sent
  if (!t || (question !== undefined && t.question !== question)) {
    t = { question, user: "", progress: [], answers: [], references: noRefs(), notes: [], end: undefined };
    s.turns.push(t);
  }
  return t;
}

/** @param {HostEvent} e */
function onEvent(s, e) {
  const t = turnFor(s, e.question);
  if (e.type === "progress") t.progress.push({ text: e.text, warn: !!e.warn });
  else if (e.type === "answer") {
    if (s === current) announce("Answer ready");
    t.answers.push({ kind: e.kind, text: e.text, withheld: e.withheld, redacted: e.redacted });
    s.selected = t; // the newest answer is the one whose citations show
  } else if (e.type === "references") t.references = { items: e.items, notListed: e.notListed, note: e.note };
  else if (e.type === "note") t.notes.push({ text: e.text, warn: !!e.warn });
  else if (e.type === "usage") {
    s.usage = e; // the Session panel shows it
    // The harness sends the "tokens … | session … | context …" line as a note just before this event. It is in the Session panel
    // already, so it is not repeated under each answer. A warning (the context is nearly full) stays.
    const last = t.notes[t.notes.length - 1];
    if (last && !last.warn && /^tokens /.test(last.text)) t.notes.pop();
  }
  else if (e.type === "question_end") {
    t.end = { outcome: e.outcome, message: e.message };
    s.busy = false;
    refreshFiles(s);
  }
  if (s === current) render();
}

// ---- the event stream, read with fetch
async function connect(s) {
  s.abort = new AbortController();
  try {
    const res = await fetch(`/api/sessions/${s.id}/events`, { headers: { "x-ui-token": TOKEN }, signal: s.abort.signal });
    if (!res.ok) throw new Error(`The session is not available (${res.status}).`);
    s.open = true;
    if (s === current) render();
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!frame.startsWith("data: ")) continue; // comments (": ok", ": ping")
        try {
          onEvent(s, JSON.parse(frame.slice(6)));
        } catch {
          // a frame that is not ours is ignored
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") say(err.message);
  }
  s.open = false;
  s.busy = false;
  if (s === current) render();
}

// ---- rendering
function renderSessions() {
  const nav = $("sessions");
  nav.replaceChildren();
  for (const s of sessions.values()) {
    const b = el("button", (s === current ? "current " : "") + (s.busy ? "busy" : ""), s.workspace);
    b.type = "button";
    b.setAttribute("aria-current", s === current ? "true" : "false");
    b.addEventListener("click", () => select(s));
    nav.append(b);
  }
  $("new-session").classList.toggle("primary", sessions.size === 0); // the one obvious next step on an empty page
}

function renderDetails() {
  const box = $("details-body");
  box.replaceChildren();
  const s = current;
  box.classList.toggle("muted", !s);
  if (!s) return void (box.textContent = "No session open.");
  const dl = el("dl");
  const row = (k, v) => dl.append(el("dt", "", k), el("dd", "", v));
  row("Workspace", s.workspace);
  row("Model", s.info.model);
  row("Runs", s.info.modelIsLocal ? "on this machine" : "remote: your questions and the files it reads are sent to the provider");
  const u = s.usage;
  if (u) {
    const tok = (c) => `${c.input.toLocaleString("en-US")} in, ${c.output.toLocaleString("en-US")} out`;
    row("This question", tok(u.questionTokens));
    if (u.sessionTokens) row("Session", tok(u.sessionTokens));
    if (u.context) row("Context", `${u.context.percent}% (${u.context.used.toLocaleString("en-US")} of ${u.context.window.toLocaleString("en-US")})`);
  } else row("Tokens", "after the first answer");
  box.append(dl);
  if (u && u.context) {
    const m = el("meter");
    m.min = 0;
    m.max = u.context.window;
    m.value = Math.min(u.context.used, u.context.window);
    box.append(m);
  }
  const actions = el("div", "actions");
  const close = el("button", "", "Close session");
  close.type = "button";
  close.addEventListener("click", () => closeSession(s));
  actions.append(close);
  box.append(actions);
}

function renderFiles() {
  const ul = $("files-body");
  ul.replaceChildren();
  const s = current;
  const note = $("drop-note");
  note.replaceChildren();
  $("add-files").disabled = !s || !!s.uploading;
  if (!s) note.textContent = "Open a session, then drop PDF files here.";
  else if (s.dropNotes && s.dropNotes.length) for (const n of s.dropNotes) note.append(el("div", n.warn ? "warn" : "", n.text));
  else note.textContent = "Drop PDF files here to add them to this workspace.";
  if (!s || !s.files) return;
  if (s.files.files.length === 0) ul.append(el("li", "muted", "No files yet. Drop filings here, or put them in the workspace folder."));
  for (const f of s.files.files) {
    const li = el("li");
    li.append(el("span", "", f.path), el("span", "size", formatSize(f.size)));
    ul.append(li);
  }
  if (s.files.truncated) ul.append(el("li", "muted", "more files not listed"));
}
const formatSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);

// ---- copy: plain text to the clipboard, and the button says so
async function copyText(text, btn) {
  const label = btn.textContent;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // an older context without the clipboard API: select-and-copy through a hidden field
    const ta = el("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.className = "visually-hidden";
    document.body.append(ta);
    ta.select();
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    btn.focus();
  }
  btn.textContent = ok ? "Copied" : "Copy failed: select the text and press Ctrl+C";
  announce(ok ? "Copied" : "Copy failed");
  setTimeout(() => void (btn.textContent = label), ok ? 1500 : 4000);
}

// ---- the peek: hovering or focusing a mark shows what it points to, without leaving the answer
const tip = el("div", "mark-tip");
tip.id = "mark-tip";
tip.setAttribute("role", "tooltip");
tip.hidden = true;
document.body.append(tip);
let tipTimer = 0;
let tipFor = null;
let peeked = null;
function peekLater(link, t, n) {
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => peek(link, t, n), 150);
}
function peek(link, t, n) {
  clearTimeout(tipTimer);
  const item = t.references.items.find((i) => i.ref === n);
  if (!item) return; // a mark with no entry has its own title
  tip.replaceChildren();
  const [first, ...rest] = item.lines;
  const head = el("div", "mark-tip-head");
  head.append(el("span", `tag ${item.kind}`, TAGS[item.kind]), document.createTextNode(` ${first.replace(/^ {2}\[\d+\] {2}/, "").replace(/\s{2,}/g, "  ")}`));
  tip.append(head);
  const row = rest.map((l) => l.trim()).find(Boolean); // the first matched row, or the first line of the working
  if (row) tip.append(el("div", "mark-tip-row", row));
  tip.append(el("div", "mark-tip-hint", "Click or press Enter to go to the entry"));
  tip.hidden = false;
  tipFor = link;
  link.setAttribute("aria-describedby", "mark-tip");
  const r = link.getBoundingClientRect();
  const w = Math.min(420, window.innerWidth - 16);
  tip.style.maxWidth = `${w}px`;
  tip.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  tip.style.top = "0px";
  const h = tip.offsetHeight;
  tip.style.top = `${r.top - h - 8 >= 8 ? r.top - h - 8 : r.bottom + 8}px`; // above the mark, or below when there is no room
  // the entry on the right is outlined too, when this answer is the one whose citations are shown
  if (current && current.selected === t) {
    peeked = document.getElementById(`ref-${n}`);
    if (peeked) peeked.classList.add("peek");
  }
}
function hidePeek() {
  clearTimeout(tipTimer);
  tip.hidden = true;
  if (tipFor) tipFor.removeAttribute("aria-describedby");
  tipFor = null;
  if (peeked) peeked.classList.remove("peek");
  peeked = null;
}
document.addEventListener("keydown", (ev) => void (ev.key === "Escape" && !tip.hidden && hidePeek()));
document.addEventListener("scroll", hidePeek, true);

// The answer text is read as markdown (page/markdown.js: a safe subset, built from DOM nodes, never HTML). Each [n] becomes a link
// to its entry on the right; the built body is kept on the answer so a redraw reuses it.
function answerBody(t, a) {
  if (!a.body) {
    a.blocks = Markdown.parse(a.text);
    a.body = Markdown.build(a.blocks, {
      copy: (text, btn) => void copyText(text, btn),
      mark(n) {
        const link = el("a", "mark", `[${n}]`);
        link.dataset.n = String(n);
        for (const [type, fn] of [["mouseenter", () => peekLater(link, t, n)], ["focus", () => peek(link, t, n)], ["mouseleave", hidePeek], ["blur", hidePeek]]) link.addEventListener(type, fn);
        link.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (link.classList.contains("dead")) return;
          selectAnswer(t);
          jumpToRef(n);
        });
        return link;
      },
    });
  }
  return a.body;
}

// A mark is a link only while its entry exists: the references arrive after the answer, and some answers never get any.
function refreshMarks(box, t) {
  const kinds = new Map(t.references.items.map((i) => [i.ref, i.kind]));
  for (const a of box.querySelectorAll("a.mark")) {
    const n = Number(a.dataset.n);
    const live = kinds.has(n);
    a.classList.toggle("dead", !live);
    a.classList.toggle("calc", kinds.get(n) === "calculation"); // a calculated figure has a dotted underline
    if (live) {
      a.href = `#ref-${n}`;
      a.setAttribute("aria-label", `Citation ${n}`);
      a.removeAttribute("title");
    } else {
      a.removeAttribute("href");
      a.removeAttribute("aria-label");
      a.title = "Citation not listed";
    }
  }
}

function answerNode(t, a) {
  const selected = t === current.selected;
  const box = el("article", `answer ${a.kind}${a.withheld ? " withheld" : ""}${selected ? " selected" : ""}`);
  box.setAttribute("aria-label", "Answer");
  if (selected) box.setAttribute("aria-current", "true");
  box._turn = t;
  if (a.kind !== "answer") box.append(el("div", "kind", a.kind === "partial" ? "Interrupted: not checked" : "Raw reasoning: not checked"));
  if (a.withheld) {
    box.append(el("div", "kind", "Withheld"));
    box.append(el("div", "", "The answer was withheld: its figures could not be traced to a page or the calculator."));
  } else {
    box.append(answerBody(t, a));
    refreshMarks(box, t);
    if (a.redacted) box.append(el("div", "note", `${a.redacted} sentence${a.redacted === 1 ? "" : "s"} left out: a figure could not be cited.`));
    const foot = el("div", "answer-foot");
    const copy = el("button", "copy-btn", "Copy text");
    copy.type = "button";
    copy.title = "Copies the answer as plain text, with the [n] marks";
    copy.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void copyText(Markdown.toText(a.blocks), copy);
    });
    foot.append(copy);
    box.append(foot);
  }
  box.addEventListener("click", () => selectAnswer(t));
  // reachable and selectable from the keyboard (the [n] marks inside are links of their own)
  box.tabIndex = 0;
  box.addEventListener("keydown", (ev) => {
    if (ev.target !== box || (ev.key !== "Enter" && ev.key !== " ")) return;
    ev.preventDefault();
    selectAnswer(t);
  });
  return box;
}

// The working lines of a question: open while it works, folded once an answer is shown, and the reader's own choice wins after that.
function stepsNode(t) {
  const open = t.stepsOpen !== undefined ? t.stepsOpen : t.answers.length === 0;
  const warns = t.progress.filter((l) => l.warn).length;
  const d = el("details", "progress");
  d.open = open;
  const label = `Steps (${t.progress.length}${warns ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""})`;
  const sum = el("summary", "", label);
  // the click is handled here, not by the browser, so the choice survives the redraw that every event causes
  sum.addEventListener("click", (ev) => {
    ev.preventDefault();
    t.stepsOpen = !open;
    renderTranscript();
  });
  d.append(sum);
  for (const l of t.progress) d.append(el("div", l.warn ? "warn" : "", l.text));
  return d;
}

let transcriptOf = null; // the session the transcript was last drawn for
let transcriptDirty = false; // a redraw was held back because the reader is selecting text
const selectingInTranscript = () => {
  const sel = getSelection();
  return !!sel && !sel.isCollapsed && !!sel.anchorNode && $("transcript").contains(sel.anchorNode);
};
// Every event redraws the chat; a redraw would wipe a selection, so it waits until the selection is gone.
document.addEventListener("selectionchange", () => {
  if (transcriptDirty && !selectingInTranscript()) renderTranscript();
});
function renderTranscript() {
  if (transcriptOf === current && selectingInTranscript()) return void (transcriptDirty = true);
  transcriptDirty = false;
  const box = $("transcript");
  // keep the reader's place: stay at the bottom only if they were there (or the session changed)
  const stick = transcriptOf !== current || box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const top = box.scrollTop;
  transcriptOf = current;
  box.replaceChildren();
  const s = current;
  if (!s) return void box.append(el("p", "muted", "Start a session with “New session”."));
  for (const t of s.turns) {
    const turn = el("div", "turn");
    if (t.user) turn.append(el("div", "user", t.user));
    if (t.progress.length) turn.append(stepsNode(t));
    for (const a of t.answers) turn.append(answerNode(t, a));
    for (const n of t.notes) turn.append(el("div", `note${n.warn ? " warn" : ""}`, n.text));
    if (t.end && t.end.outcome !== "ok") turn.append(el("div", "end-error", t.end.message || `The question ended: ${t.end.outcome}.`));
    box.append(turn);
  }
  box.scrollTop = stick ? box.scrollHeight : top;
}

// From an entry on the right back to its mark in the selected answer.
function backToFigure(n) {
  const mark = document.querySelector(`#transcript .answer.selected a.mark[data-n="${n}"]`);
  if (!mark) return void say("That figure is not in the answer on screen.");
  mark.scrollIntoView({ block: "center" });
  mark.focus({ preventScroll: true });
  mark.classList.add("find");
  setTimeout(() => mark.classList.remove("find"), 1400);
}

function jumpToRef(n) {
  const target = document.getElementById(`ref-${n}`);
  if (!target) return;
  target.scrollIntoView({ block: "nearest" });
  target.classList.add("flash");
  setTimeout(() => target.classList.remove("flash"), 1200);
}

const TAGS = { page: "Page", calculation: "Calculation", unlisted: "Not listed" };

// "inputs from [1][3]" in a calculation: each mark the harness lists in item.inputsFrom jumps to the entry it names
function appendWithMarks(parent, text, inputsFrom) {
  let last = 0;
  for (const m of text.matchAll(/\[(\d+)\]/g)) {
    if (!inputsFrom.includes(Number(m[1]))) continue;
    parent.append(document.createTextNode(text.slice(last, m.index)));
    const link = el("a", "mark inline", m[0]);
    link.href = "#";
    link.addEventListener("click", (ev) => {
      ev.preventDefault();
      jumpToRef(m[1]);
    });
    parent.append(link);
    last = m.index + m[0].length;
  }
  parent.append(document.createTextNode(text.slice(last)));
}

// The harness's closing line is a disclaimer about all the entries, not a citation: it goes behind the "i" tag in the header.
function setCitationInfo(text) {
  const btn = $("cite-info");
  const pop = $("cite-info-pop");
  btn.hidden = !text;
  pop.textContent = text || "";
  if (!text) showCitationInfo(false);
}
let infoPinned = false; // a click keeps the note open; hovering only shows it while the mouse is on the tag
function showCitationInfo(on) {
  if (!on) infoPinned = false;
  $("cite-info-pop").hidden = !on;
  $("cite-info").setAttribute("aria-expanded", String(on));
}
$("cite-info").addEventListener("click", (ev) => {
  ev.stopPropagation();
  if (infoPinned) return showCitationInfo(false);
  showCitationInfo(true);
  infoPinned = true;
});
$("cite-info").addEventListener("mouseenter", () => showCitationInfo(true));
$("cite-info").addEventListener("focus", () => showCitationInfo(true)); // a keyboard user gets the note too
$("cite-info").addEventListener("blur", () => void (!infoPinned && showCitationInfo(false)));
$("cite-info").addEventListener("mouseleave", () => void (!infoPinned && showCitationInfo(false)));
document.addEventListener("click", () => showCitationInfo(false));
document.addEventListener("keydown", (ev) => void (ev.key === "Escape" && showCitationInfo(false)));

// In a page entry the harness puts the matched figure in square brackets, e.g. "Total assets  [57,517]  52,574". The text is
// kept as it is (so the columns stay lined up) and the bracketed figure gets a highlight.
function appendHits(parent, line) {
  let last = 0;
  for (const m of line.matchAll(/\[[^\[\]]*\d[^\[\]]*\]/g)) {
    parent.append(document.createTextNode(line.slice(last, m.index)));
    parent.append(el("span", "hit", m[0]));
    last = m.index + m[0].length;
  }
  parent.append(document.createTextNode(line.slice(last)));
}

// The harness's references event: items (page or calculation entries, each with its own lines), notListed (lines about figures
// on too many pages) and note (the closing disclaimer).
// The entry whose page the source panel shows is outlined; the panel tells us which page it draws.
let previewKey = "";
const previewKeyOf = (file, page) => `${file}\n${page}`;
window.addEventListener("sourcepreview", (ev) => {
  previewKey = ev.detail.file ? previewKeyOf(ev.detail.file, ev.detail.page) : "";
  for (const d of document.querySelectorAll("#citations-body .ref[data-key]")) d.classList.toggle("previewing", d.dataset.key === previewKey);
});
const noRefs = () => ({ items: [], notListed: [], note: "" });
const hasRefs = (r) => r.items.length > 0 || r.notListed.length > 0;

function renderCitations() {
  const box = $("citations-body");
  box.replaceChildren();
  const t = current && current.selected;
  box.classList.toggle("muted", !t || !hasRefs(t.references));
  if (!t || !hasRefs(t.references)) {
    setCitationInfo("");
    return void (box.textContent = "Click an answer to see its references.");
  }
  const { items, notListed, note } = t.references;
  setCitationInfo(note);
  if (items.some((i) => i.kind === "calculation")) {
    const legend = el("div", "legend");
    legend.append(el("span", "tag page", "Page"), document.createTextNode(" printed on a page   "), el("span", "tag calculation", "Calculation"), document.createTextNode(" worked out from cited figures"));
    box.append(legend);
  }
  for (const item of items) {
    const d = el("div", `ref ${item.kind}`);
    d.id = `ref-${item.ref}`;
    const [first, ...rest] = item.lines; // "  [n]  ..." then the entry's other lines, indented four spaces
    const head = el("div", "ref-head");
    head.append(el("span", `tag ${item.kind}`, TAGS[item.kind]), el("span", "num", `[${item.ref}]`), document.createTextNode(" "));
    const text = first.replace(/^ {2}\[\d+\] {2}/, "");
    if (item.kind === "calculation") appendWithMarks(head, text, item.inputsFrom);
    else head.append(document.createTextNode(text));
    const back = el("button", "ref-btn", "In answer");
    back.type = "button";
    back.title = "Go back to this figure in the answer";
    back.setAttribute("aria-label", `Show citation ${item.ref} in the answer`);
    back.addEventListener("click", () => backToFigure(item.ref));
    head.append(back);
    if (item.kind === "page" && Number.isInteger(item.page) && current) {
      d.dataset.key = previewKeyOf(item.file, item.page);
      if (d.dataset.key === previewKey) d.classList.add("previewing");
      const btn = el("button", "ref-btn", "View page");
      btn.type = "button";
      btn.setAttribute("aria-label", `View page ${item.page} of ${item.file}`);
      btn.addEventListener("click", () => void SourcePreview.show({ token: TOKEN, sessionId: current.id, file: item.file, page: item.page, ref: item.ref }));
      head.append(btn);
    }
    d.append(head);
    if (rest.length) {
      const body = el("div", "ref-body");
      for (const raw of rest) {
        const line = raw.replace(/^ {4}/, "");
        const cls = /^assumed:/.test(line) ? "assumed" : item.kind === "calculation" ? (/^where /.test(line) ? "where" : "def") : "";
        const row = el("div", cls);
        if (item.kind === "page") appendHits(row, line || " ");
        else row.textContent = line || " ";
        body.append(row);
      }
      d.append(body);
    }
    box.append(d);
  }
  for (const line of notListed) {
    const d = el("div", "ref unlisted");
    d.append(el("span", "tag unlisted", TAGS.unlisted), document.createTextNode(line.trim()));
    box.append(d);
  }
}

function renderAsk() {
  const s = current;
  const ready = !!s && s.open && !s.busy;
  $("question").disabled = !ready;
  $("send").disabled = !ready;
  $("stop").disabled = !s || !s.busy;
}

function render() {
  renderSessions();
  renderBadge();
  renderDetails();
  renderFiles();
  renderTranscript();
  renderCitations();
  renderAsk();
}

// ---- actions
function select(s) {
  if (s !== current) SourcePreview.clear(); // the page shown belongs to the other session's workspace
  current = s;
  render();
  if (s) refreshFiles(s);
}
function selectAnswer(t) {
  current.selected = t;
  // only the look of the answers changes: the chat is not redrawn, so a text selection and the place in it stay
  for (const n of document.querySelectorAll("#transcript .answer")) {
    const on = n._turn === t;
    n.classList.toggle("selected", on);
    if (on) n.setAttribute("aria-current", "true");
    else n.removeAttribute("aria-current");
  }
  renderCitations();
}
async function refreshFiles(s) {
  try {
    s.files = await api("GET", `/api/sessions/${s.id}/files`);
    if (s === current) renderFiles();
  } catch {
    // the files panel keeps what it had
  }
}

async function adopt(info) {
  const s = { id: info.id, workspace: info.workspace, info: { provider: info.provider, model: info.model, modelIsLocal: info.modelIsLocal }, turns: [], usage: undefined, files: undefined, open: false, busy: false, selected: undefined, abort: undefined };
  sessions.set(s.id, s);
  select(s);
  connect(s); // runs until the session ends; the question box enables when the stream is open
  return s;
}

async function closeSession(s) {
  try {
    s.abort?.abort();
    await api("DELETE", `/api/sessions/${s.id}`);
  } catch (err) {
    say(err.message);
  }
  sessions.delete(s.id);
  select(sessions.values().next().value ?? null);
}

$("ask-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const s = current;
  const text = $("question").value.trim();
  if (!s || !text || s.busy || !s.open) return;
  say("");
  try {
    await api("POST", `/api/sessions/${s.id}/ask`, { text });
  } catch (err) {
    return say(err.message);
  }
  s.busy = true;
  s.turns.push({ question: undefined, user: text, progress: [], answers: [], references: noRefs(), notes: [], end: undefined });
  $("question").value = "";
  render();
});
$("question").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    $("ask-form").requestSubmit();
  }
});
$("stop").addEventListener("click", async () => {
  if (!current) return;
  try {
    await api("POST", `/api/sessions/${current.id}/stop`, {});
  } catch (err) {
    say(err.message);
  }
});

// ---- drag and drop: PDF files dropped on the files panel are saved into the current session's workspace
const panel = $("files");
const hasFiles = (ev) => !!ev.dataTransfer && [...ev.dataTransfer.types].includes("Files");
// A file dropped anywhere else would make the browser open it and leave this page, so the whole window ignores such drops.
for (const type of ["dragover", "drop"]) window.addEventListener(type, (ev) => void (hasFiles(ev) && ev.preventDefault()));
let dragDepth = 0;
panel.addEventListener("dragenter", (ev) => {
  if (!hasFiles(ev)) return;
  dragDepth++;
  panel.classList.add("dragging");
});
panel.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) panel.classList.remove("dragging");
});
panel.addEventListener("drop", (ev) => {
  if (!hasFiles(ev)) return;
  ev.preventDefault();
  dragDepth = 0;
  panel.classList.remove("dragging");
  // The items must be read now: the browser empties them when this handler returns.
  const files = [];
  const skipped = [];
  for (const item of ev.dataTransfer.items) {
    if (item.kind !== "file") continue;
    const entry = item.webkitGetAsEntry ? item.webkitGetAsEntry() : null;
    const file = item.getAsFile();
    if (entry && entry.isDirectory) skipped.push({ text: `${entry.name}: folders are not added; drop the files in it.`, warn: true });
    else if (file) files.push(file);
  }
  void addFiles(current, files, skipped);
});

// The Add files button: the same upload as a drop, through the browser's file picker.
$("add-files").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", () => {
  const input = $("file-input");
  const files = [...input.files];
  input.value = ""; // the same file can be picked again later
  if (files.length) void addFiles(current, files, []);
});

async function uploadOne(s, file) {
  let res;
  try {
    res = await fetch(`/api/sessions/${s.id}/files?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "x-ui-token": TOKEN, "content-type": "application/octet-stream" },
      body: file,
    });
  } catch {
    // the host drops the connection when a file is far over its limit
    throw new Error("The upload was cut off. The file may be over the host's upload limit, or the host has stopped.");
  }
  const data = await res.json().catch(() => undefined);
  if (!res.ok) throw new Error((data && data.error) || `Upload failed (${res.status}).`);
}

async function addFiles(s, files, notes) {
  if (!s) return void say("Open a session first, then drop files into its workspace.");
  if (s.uploading) return void say("Wait for the current upload to finish.");
  say("");
  s.uploading = true;
  s.dropNotes = notes;
  let added = 0;
  const show = () => s === current && renderFiles();
  for (const file of files) {
    if (!/\.pdf$/i.test(file.name)) {
      s.dropNotes.push({ text: `${file.name}: only PDF files are added for now.`, warn: true });
      continue;
    }
    s.dropNotes.push({ text: `Adding ${file.name}…`, warn: false });
    show();
    try {
      await uploadOne(s, file);
      added++;
      s.dropNotes.pop();
    } catch (err) {
      s.dropNotes[s.dropNotes.length - 1] = { text: `${file.name}: ${err.message}`, warn: true };
    }
  }
  if (added) s.dropNotes.unshift({ text: `Added ${added} file${added === 1 ? "" : "s"}.`, warn: false });
  if (!s.dropNotes.length) s.dropNotes.push({ text: "Nothing to add.", warn: true });
  s.uploading = false;
  await refreshFiles(s);
  show();
}

// ---- the chat's width: drag the divider on its right edge. The only limits are the chat's own minimum and the citations
// column's width in the default layout, so the divider can always be dragged back to where it started.
const CHAT_MIN = 480; // px
const CITATIONS_MIN = 380; // px, the same as the default width of that column (style.css)
const layout = $("layout");
const handle = $("chat-resize");

function chatLimits() {
  const cs = getComputedStyle(layout);
  const spare = layout.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2 * parseFloat(cs.columnGap) - $("left").offsetWidth - CITATIONS_MIN;
  return { min: CHAT_MIN, max: Math.max(CHAT_MIN, Math.floor(spare)) };
}
function setChatWidth(px, save) {
  const { min, max } = chatLimits();
  const w = Math.round(Math.min(max, Math.max(min, px)));
  layout.style.setProperty("--chat-w", `${w}px`);
  layout.classList.add("custom");
  handle.setAttribute("aria-valuemin", String(min));
  handle.setAttribute("aria-valuemax", String(max));
  handle.setAttribute("aria-valuenow", String(w));
  if (save) localStorage.setItem("harfinx-chat-width", String(w));
}
function resetChatWidth() {
  layout.classList.remove("custom");
  layout.style.removeProperty("--chat-w");
  localStorage.removeItem("harfinx-chat-width");
}

handle.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault();
  const startX = ev.clientX;
  const startW = $("chat").offsetWidth;
  handle.setPointerCapture(ev.pointerId);
  handle.classList.add("dragging");
  document.body.classList.add("resizing");
  const move = (e) => setChatWidth(startW + (e.clientX - startX), false);
  const done = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", done);
    handle.removeEventListener("pointercancel", done);
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing");
    setChatWidth($("chat").offsetWidth, true);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", done);
  handle.addEventListener("pointercancel", done);
});
handle.addEventListener("keydown", (ev) => {
  if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
  ev.preventDefault();
  setChatWidth($("chat").offsetWidth + (ev.key === "ArrowRight" ? 20 : -20), true);
});
handle.addEventListener("dblclick", resetChatWidth);
// a smaller window may no longer fit the saved width
window.addEventListener("resize", () => void (layout.classList.contains("custom") && setChatWidth($("chat").offsetWidth, false)));
const savedWidth = Number(localStorage.getItem("harfinx-chat-width"));
if (Number.isFinite(savedWidth) && savedWidth > 0) setChatWidth(savedWidth, false);

// ---- the new-session dialog
const dialog = $("new-dialog");
// The models the host offers, as it listed them when the dialog opened; the one picked in the dialog starts the session and stays with it.
let modelList = [];
function showModelNote() {
  const m = modelList[Number($("new-model").value)];
  const parts = [];
  if (m) parts.push(m.local ? "Runs on this machine: nothing leaves it." : `Not on this machine: your questions and the files it reads are sent to ${m.where}.`);
  $("new-model-note").textContent = parts.join(" ");
}
$("new-model").addEventListener("change", showModelNote);
async function loadModels() {
  const sel = $("new-model");
  sel.replaceChildren();
  modelList = []; // a failed request must not leave the last list behind: what the select shows is what start() uses
  sel.disabled = true;
  $("new-model-note").textContent = "";
  const cat = await api("GET", "/api/models");
  modelList = cat.models;
  modelList.forEach((m, i) => {
    const o = el("option", "", `${m.label} (${m.where})`);
    o.value = String(i);
    sel.append(o);
  });
  const d = cat.default ? modelList.findIndex((m) => m.provider === cat.default.provider && m.model === cat.default.model) : -1;
  if (d >= 0) sel.value = String(d);
  sel.disabled = modelList.length === 0;
  showModelNote();
  const problems = [...cat.notes];
  if (modelList.length === 0) problems.push("No model is available. Start Ollama, or add a key for a remote model to .env.");
  $("new-models-problem").textContent = problems.join(" ");
}
$("new-session").addEventListener("click", async () => {
  $("new-error").textContent = "";
  $("new-name").value = "";
  $("new-models-problem").textContent = "";
  const list = $("workspace-list");
  list.replaceChildren();
  try {
    await loadModels();
  } catch (err) {
    $("new-models-problem").textContent = err.message; // the workspaces below still load
  }
  try {
    const { workspaces } = await api("GET", "/api/workspaces");
    const open = new Set([...sessions.values()].map((s) => s.workspace));
    for (const name of workspaces) {
      const li = el("li");
      const b = el("button", "", open.has(name) ? `${name} (open)` : name);
      b.type = "button";
      b.disabled = open.has(name) || modelList.length === 0;
      b.addEventListener("click", () => start(name, false));
      li.append(b);
      list.append(li);
    }
  } catch (err) {
    $("new-error").textContent = err.message;
  }
  dialog.showModal();
});
$("new-cancel").addEventListener("click", () => dialog.close());
$("new-create").addEventListener("click", () => start($("new-name").value.trim(), true));
async function start(name, create) {
  const value = $("new-model").value;
  const m = value === "" ? undefined : modelList[Number(value)];
  if (!m) return void ($("new-error").textContent = "Pick a model first.");
  try {
    const info = await api("POST", "/api/sessions", { workspace: name, create, provider: m.provider, model: m.model });
    dialog.close();
    await adopt(info);
  } catch (err) {
    $("new-error").textContent = err.message;
  }
}

// ---- start: pick up the sessions the host still has (after a reload within the grace time; the chat is blank)
(async () => {
  if (!TOKEN) return say("Open the address the host printed (it carries the token after the # sign).");
  try {
    const { sessions: open } = await api("GET", "/api/sessions");
    for (const o of open) {
      const s = { id: o.id, workspace: o.workspace, info: { provider: o.provider, model: o.model, modelIsLocal: o.modelIsLocal }, turns: [], usage: undefined, files: undefined, open: false, busy: o.busy, selected: undefined, abort: undefined };
      sessions.set(s.id, s);
      connect(s);
    }
    select(sessions.values().next().value ?? null);
  } catch (err) {
    say(err.message);
  }
  render();
})();
