// A small, safe reader for the markdown a model writes, and a builder that turns it into DOM nodes.
//
// Safety: nothing here ever produces HTML from text. The builder only calls createElement and createTextNode (no innerHTML),
// raw tags stay visible as text, and a link [t](u) is shown as "t (u)" with no href, so nothing in an answer can be clicked
// except the citation marks the page itself makes.
//
// Faithfulness: the reader may remove markdown symbols and wrap text in elements, but it never changes a digit, a sign, a
// currency symbol, a percent sign or a parenthesis. test: host/markdown.test.ts compares the figures going in and coming out.
//
// Two steps so the first can be tested without a browser:
//   Markdown.parse(text)          -> blocks (plain objects)
//   Markdown.build(blocks, opts)  -> a <div class="answer-body"> (opts.mark(n) makes the element for the citation mark [n])
//   Markdown.toText(blocks)       -> plain text (bullets as "• ", tables as tab-separated rows, marks kept as [n])
//   Markdown.tableText(table)     -> one table as tab-separated text for a spreadsheet: the marks moved out of the cells into a last "Refs" column
//   opts.copy(text, button)       -> called when "Copy table" is pressed (build adds that button above each table)
"use strict";
(function (root) {
  // ---- inline ---------------------------------------------------------------------------------------------------------

  // A figure and its unit, kept on one line by the builder. Only used to wrap text, never to change it.
  const FIG_RE = /\(?[-−]?\$?\d+(?:,\d{3})*(?:\.\d+)?\)?(?:\s?%|x\b|\s(?:million|billion|trillion|thousand|bps|basis points|percentage points)\b)?/g;

  function pushText(out, s) {
    let last = 0;
    FIG_RE.lastIndex = 0;
    for (let m; (m = FIG_RE.exec(s)); ) {
      if (m[0] === "") {
        FIG_RE.lastIndex++;
        continue;
      }
      if (m.index > last) out.push({ t: "text", s: s.slice(last, m.index) });
      out.push({ t: "fig", s: m[0] });
      last = m.index + m[0].length;
    }
    if (last < s.length) out.push({ t: "text", s: s.slice(last) });
  }

  const isSpace = (c) => c === undefined || /\s/.test(c);
  const isWord = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

  // One line of text to inline nodes: text, fig, b, i, code, mark. Never throws on odd input; what it cannot read stays as text.
  function inline(src) {
    const out = [];
    let buf = "";
    const flush = () => {
      if (buf) pushText(out, buf);
      buf = "";
    };
    let i = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === "\\" && i + 1 < src.length && "*`[]|#_\\".includes(src[i + 1])) {
        buf += src[i + 1];
        i += 2;
        continue;
      }
      if (c === "`") {
        const j = src.indexOf("`", i + 1);
        if (j > i + 1) {
          flush();
          out.push({ t: "code", s: src.slice(i + 1, j) });
          i = j + 1;
          continue;
        }
      }
      if (c === "!" && src[i + 1] === "[") {
        const m = /^!\[([^\]\n]*)\]\(([^)\s]*)\)/.exec(src.slice(i));
        if (m) {
          buf += m[1]; // an image is shown as its alt text
          i += m[0].length;
          continue;
        }
      }
      if (c === "[") {
        const rest = src.slice(i);
        let m = /^\[(\d{1,3})\]/.exec(rest);
        if (m) {
          flush();
          out.push({ t: "mark", n: Number(m[1]) });
          i += m[0].length;
          continue;
        }
        m = /^\[([^\]\n]+)\]\(([^)\s]*)\)/.exec(rest);
        if (m) {
          buf += m[2] ? `${m[1]} (${m[2]})` : m[1]; // a link is shown as text; nothing is clickable
          i += m[0].length;
          continue;
        }
      }
      if (c === "*" && src[i + 1] === "*") {
        const after = src[i + 2];
        const before = src[i - 1];
        if (isSpace(after)) {
          // a lone ** with space or an edge on both sides carries nothing: dropped. Touching a word or figure it stays as printed.
          if (isSpace(before)) {
            i += 2;
            if (src[i] === " ") i++; // the space it leaves behind goes too
          } else {
            buf += "**";
            i += 2;
          }
          continue;
        }
        let k = i + 2;
        let close = -1;
        while ((k = src.indexOf("**", k)) >= 0) {
          if (k > i + 2 && !isSpace(src[k - 1])) {
            close = k;
            break;
          }
          k += 2;
        }
        flush();
        if (close >= 0) {
          out.push({ t: "b", c: inline(src.slice(i + 2, close)) });
          i = close + 2;
        } else {
          out.push({ t: "b", c: inline(src.slice(i + 2)) }); // unclosed: bold to the end of the line, no further
          i = src.length;
        }
        continue;
      }
      if (c === "*") {
        const before = src[i - 1];
        const after = src[i + 1];
        if (isSpace(after)) {
          if (isSpace(before)) {
            i += 1; // a lone * between spaces: dropped, with the space it leaves behind
            if (src[i] === " ") i++;
          } else {
            buf += "*";
            i += 1;
          }
          continue;
        }
        if (isWord(before)) {
          buf += "*"; // touching a word or a figure ($5*, note*): a footnote sign, kept
          i += 1;
          continue;
        }
        let close = -1;
        for (let k = i + 1; k < src.length; k++) {
          if (src[k] === "*" && src[k + 1] !== "*" && src[k - 1] !== "*" && !isSpace(src[k - 1]) && !isWord(src[k + 1])) {
            close = k;
            break;
          }
        }
        flush();
        if (close >= 0) {
          out.push({ t: "i", c: inline(src.slice(i + 1, close)) });
          i = close + 1;
        } else {
          out.push({ t: "i", c: inline(src.slice(i + 1)) });
          i = src.length;
        }
        continue;
      }
      buf += c;
      i++;
    }
    flush();
    return out;
  }

  const joinLines = (lines) => lines.flatMap((l, k) => (k ? [{ t: "br" }, ...inline(l.trim())] : inline(l.trim())));

  // The text of inline nodes without the marks (used to tell a numeric table column from a text one).
  function plain(nodes) {
    return nodes.map((n) => (n.t === "mark" ? "" : n.t === "br" ? " " : n.s !== undefined ? n.s : plain(n.c))).join("");
  }
  function withMarks(nodes) {
    return nodes.map((n) => (n.t === "mark" ? `[${n.n}]` : n.t === "br" ? "\n" : n.s !== undefined ? n.s : withMarks(n.c))).join("");
  }

  // ---- blocks ---------------------------------------------------------------------------------------------------------

  const FENCE = /^\s*```\s*[\w+.#-]*\s*$/; // an opening fence may name a language; a line with other text after ``` is plain text
  const HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
  const HEAD = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
  const LIST = /^(\s*)([-*+]|\d{1,3}[.)])\s+(\S.*)$/;
  const QUOTE = /^\s*>/;
  const DELIM = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
  // a cell that is a figure: $1,419 (473) 12.3% 1.4x 250 bps 46,298 million; a dash or n/a is neutral
  const NUM_CELL = /^\(?[-−–]?\$?\s?\d+(?:,\d{3})*(?:\.\d+)?\)?\s?(?:%|x|bps|million|billion|trillion|thousand)?$/i;
  const NEUTRAL_CELL = /^(?:[-−–—]+|n\/?a|nm|n\.m\.|)$/i;

  const width = (s) => s.replace(/\t/g, "    ").length;

  function titleOnly(line) {
    const m = /^\s*\*\*(.+)\*\*\s*$/.exec(line);
    return m && !m[1].includes("**") && m[1].trim() ? m[1].trim() : null;
  }
  const isTableStart = (lines, i) => lines[i].includes("|") && i + 1 < lines.length && lines[i + 1].includes("|") && DELIM.test(lines[i + 1]);
  const startsBlock = (lines, i) => {
    const l = lines[i];
    return FENCE.test(l) || HR.test(l) || HEAD.test(l) || LIST.test(l) || QUOTE.test(l) || titleOnly(l) !== null || isTableStart(lines, i);
  };

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    const cells = [];
    let cur = "";
    for (let k = 0; k < s.length; k++) {
      if (s[k] === "\\" && s[k + 1] === "|") {
        cur += "\\|";
        k++;
      } else if (s[k] === "|") {
        cells.push(cur.trim());
        cur = "";
      } else cur += s[k];
    }
    if (cur.trim() || !/\|\s*$/.test(line)) cells.push(cur.trim()); // a closing pipe does not make an empty last cell
    return cells;
  }

  function parseTable(lines, i, blocks) {
    const head = splitRow(lines[i]);
    const dcells = splitRow(lines[i + 1]);
    const rows = [];
    i += 2;
    while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
    const cols = Math.max(head.length, dcells.length, ...rows.map((r) => r.length)); // an extra cell is an extra column, never dropped
    const pad = (r) => Array.from({ length: cols }, (_, k) => r[k] ?? "");
    const align = pad(dcells).map((d) => (/^:-+:$/.test(d) ? "center" : /-:$/.test(d) ? "right" : /^:-/.test(d) ? "left" : null));
    const body = rows.map((r) => pad(r).map(inline));
    const num = Array.from({ length: cols }, (_, c) => {
      if (c === 0) return false; // the first column labels the rows
      let figures = 0;
      let texts = 0;
      for (const r of body) {
        const txt = plain(r[c]).trim();
        if (NEUTRAL_CELL.test(txt)) continue;
        if (NUM_CELL.test(txt)) figures++;
        else texts++;
      }
      return figures > 0 && figures >= 2 * texts;
    });
    blocks.push({ t: "table", head: pad(head).map(inline), rows: body, align, num });
    return i;
  }

  function parseList(lines, i, blocks) {
    const stack = []; // { indent, kind, list } from the outermost list inwards
    let last = null; // the newest item, which a continuation line extends
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j < lines.length && LIST.test(lines[j]) && !HR.test(lines[j])) {
          i = j; // a blank line between items does not end the list
          continue;
        }
        break;
      }
      const m = !HR.test(line) ? LIST.exec(line) : null;
      if (m) {
        const indent = width(m[1]);
        const kind = /\d/.test(m[2]) ? "ol" : "ul";
        while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
        let top = stack[stack.length - 1];
        let fresh = false;
        if (top && top.indent === indent && top.kind !== kind) {
          stack.pop();
          top = stack[stack.length - 1];
          fresh = true;
        } else if (!top || indent > top.indent) fresh = !(top && stack.length >= 3); // deeper than three levels is flattened into the third
        if (fresh) {
          const list = { t: kind, items: [] };
          if (top && top.list.items.length) top.list.items[top.list.items.length - 1].kids.push(list);
          else blocks.push(list);
          top = { indent, kind, list };
          stack.push(top);
        }
        last = { c: inline(m[3]), kids: [], num: kind === "ol" ? parseInt(m[2], 10) : undefined };
        top.list.items.push(last);
        i++;
        continue;
      }
      if (last && /^\s+\S/.test(line) && !startsBlock(lines, i)) {
        last.c.push({ t: "br" }, ...inline(line.trim())); // an indented continuation of the item
        i++;
        continue;
      }
      break;
    }
    return i;
  }

  function parseBlocks(lines) {
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }
      if (FENCE.test(line)) {
        const body = [];
        i++;
        while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
        i++;
        blocks.push({ t: "code", s: body.join("\n") });
        continue;
      }
      if (HR.test(line)) {
        blocks.push({ t: "hr" });
        i++;
        continue;
      }
      const h = HEAD.exec(line);
      if (h) {
        blocks.push({ t: "h", level: h[1].length <= 2 ? 3 : 4, c: inline(h[2]) });
        i++;
        continue;
      }
      const title = titleOnly(line);
      if (title !== null) {
        blocks.push({ t: "h", level: 4, c: inline(title) });
        i++;
        continue;
      }
      if (isTableStart(lines, i)) {
        i = parseTable(lines, i, blocks);
        continue;
      }
      if (QUOTE.test(line)) {
        const inner = [];
        while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].replace(/^\s*>\s?/, ""));
        blocks.push({ t: "quote", c: parseBlocks(inner) });
        continue;
      }
      if (LIST.test(line)) {
        i = parseList(lines, i, blocks);
        continue;
      }
      const para = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++]);
      blocks.push({ t: "p", c: joinLines(para) });
    }
    return blocks;
  }

  function parse(text) {
    const src = String(text ?? "").replace(/\r\n?/g, "\n");
    try {
      return parseBlocks(src.split("\n"));
    } catch {
      return [{ t: "p", c: [{ t: "text", s: src }] }]; // never lose the text
    }
  }

  // ---- plain text (also the copy format) ------------------------------------------------------------------------------
  function toText(blocks, depth = 0) {
    const pad = "  ".repeat(depth);
    const out = [];
    for (const b of blocks) {
      if (b.t === "p" || b.t === "h") out.push(pad + withMarks(b.c));
      else if (b.t === "code") out.push(b.s);
      else if (b.t === "hr") out.push("---");
      else if (b.t === "quote") out.push(toText(b.c, depth).split("\n").map((l) => `> ${l}`).join("\n"));
      else if (b.t === "table") out.push([b.head, ...b.rows].map((r) => r.map((c) => withMarks(c)).join("\t")).join("\n"));
      else if (b.t === "ul" || b.t === "ol") {
        const lines = [];
        b.items.forEach((it, k) => {
          lines.push(`${pad}${b.t === "ol" ? `${it.num ?? k + 1}. ` : "• "}${withMarks(it.c)}`);
          if (it.kids.length) lines.push(toText(it.kids, depth + 1));
        });
        out.push(lines.join("\n"));
      }
    }
    return out.join("\n\n");
  }

  // A table for a spreadsheet: each cell is its text exactly as shown, the [n] marks of a row go to a last "Refs" column, so
  // "46,298 [1]" is not read as text. Excel then reads (473) as -473, $1,419 as currency and 12.3% as a percent.
  function tableText(b) {
    const cell = (c) => plain(c).replace(/\s+/g, " ").trim();
    const marksOf = (nodes) => nodes.flatMap((n) => (n.t === "mark" ? [`[${n.n}]`] : n.c ? marksOf(n.c) : []));
    const all = [b.head, ...b.rows];
    const refs = all.map((r) => r.flatMap(marksOf).join(" "));
    const any = refs.some(Boolean);
    return all
      .map((r, k) => [...r.map(cell), ...(any ? [k === 0 ? ["Refs", refs[0]].filter(Boolean).join(" ") : refs[k]] : [])].join("\t"))
      .join("\n");
  }

  // ---- DOM ------------------------------------------------------------------------------------------------------------
  function node(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  // A mark is bound to the word or figure before it, so a line never starts with a lone [1].
  function appendMark(parent, a) {
    const prev = parent.lastChild;
    if (prev && prev.nodeType === 1 && prev.classList.contains("bind")) prev.append(a);
    else if (prev && prev.nodeType === 1 && prev.classList.contains("fig")) {
      const w = node("span", "bind");
      parent.removeChild(prev);
      w.append(prev, a);
      parent.append(w);
    } else if (prev && prev.nodeType === 3 && /\S$/.test(prev.data)) {
      const m = /\S+$/.exec(prev.data);
      const w = node("span", "bind");
      prev.data = prev.data.slice(0, m.index);
      w.append(document.createTextNode(m[0]), a);
      parent.append(w);
    } else parent.append(a);
  }

  function buildInline(parent, nodes, opts) {
    for (const n of nodes) {
      if (n.t === "text") parent.append(document.createTextNode(n.s));
      else if (n.t === "fig") parent.append(node("span", "fig", n.s));
      else if (n.t === "code") parent.append(node("code", "", n.s));
      else if (n.t === "br") parent.append(document.createElement("br"));
      else if (n.t === "mark") appendMark(parent, opts.mark(n.n));
      else {
        const e = document.createElement(n.t === "b" ? "strong" : "em");
        buildInline(e, n.c, opts);
        parent.append(e);
      }
    }
  }

  function buildTable(b, opts) {
    const wrap = node("div", "tbl-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", "Table, scrolls sideways");
    const table = document.createElement("table");
    const cls = (c) => (b.num[c] ? "num" : b.align[c] === "center" ? "al-center" : b.align[c] === "right" ? "al-right" : "");
    const hr = document.createElement("tr");
    b.head.forEach((cell, c) => {
      const th = node("th", cls(c));
      th.scope = "col";
      buildInline(th, cell, opts);
      hr.append(th);
    });
    table.appendChild(document.createElement("thead")).append(hr);
    const tbody = table.appendChild(document.createElement("tbody"));
    for (const row of b.rows) {
      const tr = document.createElement("tr");
      row.forEach((cell, c) => {
        const td = node(c === 0 ? "th" : "td", cls(c));
        if (c === 0) td.scope = "row";
        buildInline(td, cell, opts);
        tr.append(td);
      });
      tbody.append(tr);
    }
    wrap.append(table);
    return wrap;
  }

  function buildList(b, opts) {
    const list = document.createElement(b.t);
    b.items.forEach((it) => {
      const li = document.createElement("li");
      if (b.t === "ol" && it.num !== undefined) li.value = it.num; // the number the model printed, not a recount
      buildInline(li, it.c, opts);
      for (const kid of it.kids) li.append(buildList(kid, opts));
      list.append(li);
    });
    return list;
  }

  function buildBlocks(parent, blocks, opts) {
    for (const b of blocks) {
      if (b.t === "p") {
        const p = document.createElement("p");
        buildInline(p, b.c, opts);
        parent.append(p);
      } else if (b.t === "h") {
        const h = node(`h${b.level}`, "a-h");
        buildInline(h, b.c, opts);
        parent.append(h);
      } else if (b.t === "ul" || b.t === "ol") parent.append(buildList(b, opts));
      else if (b.t === "table") {
        const box = node("div", "tbl");
        if (opts.copy) {
          const tools = node("div", "tbl-tools");
          const btn = node("button", "copy-btn", "Copy table");
          btn.type = "button";
          btn.title = "Copies tab-separated text for a spreadsheet. The [n] marks go to a last Refs column. A spreadsheet reads (473) as -473 and $1,419 as currency.";
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            opts.copy(tableText(b), btn);
          });
          tools.append(btn);
          box.append(tools);
        }
        box.append(buildTable(b, opts));
        parent.append(box);
      }
      else if (b.t === "code") parent.appendChild(document.createElement("pre")).append(node("code", "", b.s));
      else if (b.t === "hr") parent.append(document.createElement("hr"));
      else if (b.t === "quote") {
        const q = document.createElement("blockquote");
        buildBlocks(q, b.c, opts);
        parent.append(q);
      }
    }
  }

  function build(blocks, opts) {
    const body = node("div", "answer-body");
    buildBlocks(body, blocks, opts);
    return body;
  }

  root.Markdown = { parse, build, toText, tableText };
})(typeof window !== "undefined" ? window : globalThis);
