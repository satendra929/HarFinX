// The page's answer reader (page/markdown.js): what it understands, what it leaves alone, and that it never changes a figure.
// It is a plain browser script, so it is loaded into a bare context here; only parse and toText need no browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ctx: Record<string, any> = {};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(here, "..", "..", "src", "ui", "page", "markdown.js"), "utf8"), ctx);
const raw = ctx.Markdown as { parse(t: string): any[]; toText(b: any[]): string };
// the reader runs in its own context: copy its blocks into this one so the assertions compare plain values
const md = { parse: (t: string): any[] => JSON.parse(JSON.stringify(raw.parse(t))), toText: (b: any[]): string => raw.toText(b) };

const SAMPLE = `The Example Retail Co. 10-K for the fiscal year ended January 28, 2023, provides the following key details:

**Business Overview and Strategy**
Example Retail operates a multi-channel retail business in the United States and Canada, offering "enriching lives through technology".

**Financial Performance Highlights**
*   **Revenue:** Example Retail reported total sales of $46,298 million[1] for the fiscal year.
*   **Net Earnings:** The company reported net earnings of $1,419 million[1].
*   **Segments:** The report details performance across various segments (detailed in Note 14) and geographic locations.

**Key Risk Factors**
The filing highlights several significant risks, including:
*   **Competition:** Intense competition from both brick-and-mortar and online retailers (e.g., Amazon).
*   **Supply Chain:** Vulnerabilities in the global supply chain.

**Legal and Regulatory**
The filing notes standard legal proceedings, as well as internal controls over financial reporting (Item 9A).`;

const types = (b: any[]) => b.map((x) => x.t);

// The figures of a text: every number with its separators, and the counts of the signs around them.
const figures = (s: string) => s.match(/\d+(?:,\d{3})*(?:\.\d+)?/g) ?? [];
const signs = (s: string) => ({ dollar: (s.match(/\$/g) ?? []).length, percent: (s.match(/%/g) ?? []).length, open: (s.match(/\(/g) ?? []).length, close: (s.match(/\)/g) ?? []).length });
function same(input: string) {
  const out = md.toText(md.parse(input));
  assert.deepEqual(figures(out), figures(input), `figures changed:\n${input}\n->\n${out}`);
  assert.deepEqual(signs(out), signs(input), `signs changed:\n${input}\n->\n${out}`);
  return out;
}

test("the sample answer: titles, a paragraph, bullets with a bold label, and no markdown symbols left", () => {
  const b = md.parse(SAMPLE);
  assert.deepEqual(types(b), ["p", "h", "p", "h", "ul", "h", "p", "ul", "h", "p"]);
  assert.equal(b[1].level, 4);
  assert.equal(b[4].items.length, 3);
  const first = b[4].items[0].c;
  assert.equal(first[0].t, "b"); // "Revenue:" is the bold label
  assert.ok(first.some((n: any) => n.t === "fig" && n.s === "$46,298 million"));
  assert.ok(first.some((n: any) => n.t === "mark" && n.n === 1));
  const text = same(SAMPLE);
  assert.doesNotMatch(text, /\*/);
  assert.match(text, /• Revenue: Example Retail reported total sales of \$46,298 million\[1\] for the fiscal year\./);
});

test("figures, signs and parentheses survive: the sample, notes, tables and deliberately broken text", () => {
  same(SAMPLE);
  same("Working capital was $(473) million[2], or (12.3%) of sales; margin 1.4x and 250 bps.");
  same("1. Net sales rose 5.7%[1]\n2. Operating income fell to (1,204) million\n\n- cash $5*\n- note** 3");
  same("| Item | FY2023 | FY2022 |\n|---|---:|---:|\n| Total assets | $57,517[1] | 52,574 |\n| Net debt | (473) | n/a |");
  same("**Unclosed bold with $46,298 million and 12%\n\n*italic $5.5 and (7)* tail ** stray ** here");
  same("```\n$1,234.50 | (7) 100%\n```");
  same("> quoted 2023 sales of $46,298 million");
  same("[link 2023](http://example.com/a?b=1) <b>12</b>");
  assert.deepEqual(figures(md.toText(md.parse("![alt 5](x.png) and 7"))), ["5", "7"]); // an image keeps its alt text; its own parentheses are syntax
});

test("unclosed bold closes at the end of its line; stray stars go; stars touching a word or figure stay", () => {
  const closed = md.parse("**Revenue rose\nSecond line")[0].c;
  assert.equal(closed[0].t, "b");
  assert.ok(closed.some((n: any) => n.t === "br"));
  assert.equal(md.toText(md.parse("a ** b")), "a b"); // lone ** between spaces: dropped
  assert.equal(md.toText(md.parse("cash $5* and note** 3")), "cash $5* and note** 3");
  assert.equal(md.toText(md.parse("a * b")), "a b");
  assert.equal(md.toText(md.parse("revenue* excludes it")), "revenue* excludes it");
});

test("underscores are not markup, so file names are never italicised", () => {
  assert.equal(md.toText(md.parse("See 3M_2022_10K.pdf and __init__ here")), "See 3M_2022_10K.pdf and __init__ here");
});

test("links, images and raw tags are text and nothing is clickable", () => {
  const out = md.toText(md.parse("[the filing](http://example.com/x) ![chart](a.png) <script>alert(1)</script> <b>bold</b>"));
  assert.equal(out, "the filing (http://example.com/x) chart <script>alert(1)</script> <b>bold</b>");
  const walk = (n: any): boolean => (n.t === "a" || n.t === "img" ? true : Array.isArray(n.c) && n.c.some(walk));
  assert.ok(!md.parse("[x](http://e.com)").some(walk));
});

test("lists: nesting, the printed numbers, a flattened fourth level, a blank line between items, an indented continuation", () => {
  const b = md.parse("- one\n  - two\n    - three\n      - four\n      - four b\n- five\n\n- six");
  assert.equal(b.length, 1);
  assert.equal(b[0].items.length, 3);
  const third = b[0].items[0].kids[0].items[0].kids[0]; // one > two > [three, four, four b]
  assert.equal(third.items.length, 3); // the fourth level is flattened into the third level's list
  assert.ok(third.items.every((i: any) => !i.kids.length));
  const o = md.parse("3. third\n4. fourth\n\n1) one");
  assert.equal(o[0].t, "ol");
  assert.deepEqual(o[0].items.map((i: any) => i.num), [3, 4, 1]); // each item keeps the number the model printed
  const cont = md.parse("- item\n  continues here");
  assert.equal(cont[0].items[0].c.filter((n: any) => n.t === "br").length, 1);
  assert.deepEqual(types(md.parse("- a\nplain after")), ["ul", "p"]);
  assert.deepEqual(types(md.parse("- a\n1. b")), ["ul", "ol"]); // a different kind at the same level is a new list
});

test("headings, rules, quotes and fenced code", () => {
  const b = md.parse("# Big\n## Also big\n### Small\n\n---\n\n> quoted\n> more\n\n```\ncode **not bold**\n```");
  assert.deepEqual(types(b), ["h", "h", "h", "hr", "quote", "code"]);
  assert.deepEqual(b.slice(0, 3).map((x: any) => x.level), [3, 3, 4]);
  assert.equal(b[5].s, "code **not bold**");
  assert.deepEqual(types(md.parse("```\nnever closed\nstill code")), ["code"]);
});

test("a table: numeric columns are found, short rows are padded, extra cells make a column, and the first column labels", () => {
  const b = md.parse("| Item | FY2023 | FY2022 | Note |\n|:--|--:|--:|:-:|\n| Total assets | $57,517[1] | 52,574 | see text |\n| Net debt | (473) | — | n/a |\n| Short row |");
  assert.equal(b[0].t, "table");
  assert.deepEqual(b[0].num, [false, true, true, false]);
  assert.equal(b[0].rows.length, 3);
  assert.ok(b[0].rows.every((r: any) => r.length === 4));
  assert.deepEqual(b[0].align, ["left", "right", "right", "center"]);
  const wide = md.parse("| a | b |\n|---|---|\n| 1 | 2 | 3 |");
  assert.equal(wide[0].head.length, 3);
  assert.equal(wide[0].rows[0].length, 3);
  assert.equal(md.toText(md.parse("| a | b |\n|---|---|\n| 1[1] | 2 |")), "a\tb\n1[1]\t2"); // a mark stays with its cell in the copy text
  const bare = md.parse("| a | b |\n| 1 | 2 |"); // no delimiter row: not a table, the lines stay as text
  assert.deepEqual(types(bare), ["p"]);
  assert.equal(md.toText(bare), "| a | b |\n| 1 | 2 |");
});

test("the section title is a line that is only bold; a bold label with text after it is not", () => {
  assert.deepEqual(types(md.parse("**Key risks**")), ["h"]);
  assert.deepEqual(types(md.parse("**Key risks:**")), ["h"]);
  assert.deepEqual(types(md.parse("**Revenue:** rose 5%")), ["p"]);
  assert.deepEqual(types(md.parse("**one** and **two**")), ["p"]);
});

test("marks: [n] is a mark, other brackets stay text; a year in brackets is not special-cased beyond three digits", () => {
  const n = md.parse("Sales[12] and [1][2] but [2023] and [see note]")[0].c;
  assert.deepEqual(n.filter((x: any) => x.t === "mark").map((x: any) => x.n), [12, 1, 2]);
  assert.equal(md.toText(md.parse("Sales[12] and [2023] and [see note]")), "Sales[12] and [2023] and [see note]");
});

test("nothing is ever lost or thrown: random messy input keeps every figure", () => {
  let seed = 12345;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  const bits = ["**", "*", "`", "|", "\n", "\n\n", "- ", "1. ", "# ", "> ", "[1]", "[", "](", ")", "(", "$46,298", "12.3%", "(473)", " million", "word", " ", "---", "|---|", "\\", "_", "<b>", "```"];
  for (let k = 0; k < 400; k++) {
    let s = "";
    for (let j = 0, len = 3 + rnd(25); j < len; j++) s += bits[rnd(bits.length)];
    // the figures of the input must come out in the same order; syntax pieces ([ ]( ) and list numbers) are excluded from the comparison
    const input = s.replace(/^\s*\d{1,3}[.)]\s/gm, "x ").replace(/\n\d{1,3}[.)] /g, "\nx ").replace(/\[(\d{1,3})\]\(/g, "[$1]  (");
    let out = "";
    assert.doesNotThrow(() => (out = md.toText(md.parse(input))), JSON.stringify(input));
    const f = (t: string) => figures(t.replace(/\[(\d{1,3})\]/g, "")).join(" ");
    const inFigs = f(input.replace(/\[([^\]\n]+)\]\(([^)\s]*)\)/g, "$1 ($2)"));
    assert.equal(f(out), inFigs, JSON.stringify(input));
  }
});

test("a table for a spreadsheet: the marks leave the cells and go to a last Refs column, the cell text is as shown", () => {
  const raw2 = ctx.Markdown as { parse(t: string): any[]; tableText(b: any): string };
  const table = (t: string) => raw2.tableText(raw2.parse(t)[0]);
  assert.equal(table("| Item | FY22 | FY21 |\n|---|--:|--:|\n| Assets | $46,455[1] | 47,121 |\n| Net debt | (473)[2][3] | n/a |"), "Item\tFY22\tFY21\tRefs\nAssets\t$46,455\t47,121\t[1]\nNet debt\t(473)\tn/a\t[2] [3]");
  assert.equal(table("| a | b |\n|---|---|\n| 1 | 2 |"), "a\tb\n1\t2"); // no marks: no Refs column
  assert.equal(table("| a | b |\n|---|---|\n| **x** | `y` |"), "a\tb\nx\ty");
  const t = table("| Item | FY22 |\n|---|---|\n| Assets | $46,455[1] | extra |");
  assert.equal(t.split("\n")[1], "Assets\t$46,455\textra\t[1]"); // an extra cell is kept
  assert.deepEqual(figures(t), figures("| Item | FY22 |\n|---|---|\n| Assets | $46,455[1] | extra |"));
});
