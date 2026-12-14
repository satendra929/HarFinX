import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, extractNumbers, normalise, type NumToken } from "../src/provenance.ts";
import { buildCitationList, calcEntryLines, citeFigure, formulaOf, narrowRecs, stepFor, unitScale } from "../src/cite.ts";
import { RefNumbers, markLine } from "../src/refs.ts";
import { parse, printNode, substitute } from "../src/calc/parse.ts";
import { CLOSING_LINE, placeKey, type Located } from "../src/sources.ts";

const tok = (s: string): NumToken => extractNumbers(normalise(s))[0];

function page(l: Ledger, file: string, n: number, lines: string[]): void {
  l.addSource(`${file} p.${n}`, lines.join("\n"), { file, page: n, pageLines: lines, lineOffset: 0 });
}
function calc(l: Ledger, call: number, inputs: Record<string, string>, steps: { name: string; expr: string; value: string; shown: string; pct?: boolean; literals?: string[]; calls?: string[]; periodDays?: string }[]): void {
  const named = Object.entries(inputs).map(([name, literal]) => ({ name, literal }));
  for (const s of steps) l.addCalc(s.name, s.value, s.shown, s.pct ?? false, { call, expr: s.expr, inputs: named, literals: s.literals ?? [], calls: s.calls ?? [], ...(s.periodDays ? { periodDays: s.periodDays } : {}) });
}
const BS = ["Consolidated Balance Sheets", "(in millions)", "As of December 31  |  2022  |  2021", "Total current assets  |  57,517  |  52,574", "Total current liabilities  |  45,101  |  43,029"];

function working(): Ledger {
  const l = new Ledger();
  l.addUser("What was working capital?");
  page(l, "filings/p.pdf", 61, BS);
  calc(l, 1, { ca: "57,517", cl: "45,101" }, [{ name: "wc", expr: "ca - cl", value: "12416", shown: "12,416" }]);
  return l;
}

test("exempt: a year, a list number, a constant and a name are not figures and get no mark", () => {
  const l = working();
  for (const s of ["2022", "10", "100", "3M"]) assert.equal(citeFigure(tok(s), l).kind, "exempt", s);
});

test("a quote: a value printed on a row the model read, cited to that place", () => {
  const l = working();
  const c = citeFigure(tok("$57,517 million"), l);
  assert.equal(c.kind, "quote");
  if (c.kind === "quote") assert.deepEqual(c.keys, ["filings/p.pdf#61"]);
});

test("a calculation: a figure equal to a step's shown text; its keys are the calculation first, then the places of its operands", () => {
  const l = working();
  const c = citeFigure(tok("$12,416 million"), l);
  assert.equal(c.kind, "calc");
  if (c.kind === "calc") {
    assert.equal(c.step.name, "wc");
    assert.deepEqual(c.keys, ["calc:1:wc", "filings/p.pdf#61"]);
    assert.deepEqual(c.operands.map((o) => [o.name, o.how]), [["ca", "page"], ["cl", "page"]]);
  }
});

test("a calculation wins over a page row that happens to print the same digits", () => {
  const l = working();
  page(l, "filings/p.pdf", 62, ["Other table", "Something  |  12,416  |  1"]);
  assert.equal(citeFigure(tok("12,416"), l).kind, "calc");
});

test("a percent is not the twin of a plain ratio; it is when the expression itself multiplies by 100", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in millions)", "Quick assets  |  800  |  1", "Current liabilities  |  509  |  2"]);
  calc(l, 1, { a: "800", b: "509" }, [{ name: "ratio", expr: "a / b", value: "1.5717", shown: "1.57" }]);
  assert.equal(citeFigure(tok("1.57"), l).kind, "calc");
  assert.equal(citeFigure(tok("1.57%"), l).kind, "uncited"); // "1.57%" is the model's own conversion of the ratio
  const m = new Ledger();
  m.addUser("q");
  page(m, "f.pdf", 1, ["T", "(in millions)", "Sales  |  1,000  |  1", "Cost  |  887  |  2"]);
  calc(m, 1, { s: "1,000", c: "887" }, [{ name: "margin", expr: "(s - c) / s * 100", value: "11.3", shown: "11.3", literals: ["100"] }]);
  assert.equal(citeFigure(tok("11.3%"), m).kind, "calc");
});

test("a percent is never cited to a source number printed with a currency sign", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["Earnings", "Diluted EPS  |  $2.30  |  $2.10"]);
  assert.equal(citeFigure(tok("2.3%"), l).kind, "uncited");
});

test("an operand that was never printed makes the calculated figure uncited; so does a number written in the expression", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in millions)", "Sales  |  8,890  |  1"]);
  calc(l, 1, { s: "8,890", x: "999" }, [{ name: "r", expr: "s - x", value: "7891", shown: "7,891" }]);
  const c = citeFigure(tok("7,891"), l);
  assert.equal(c.kind, "uncited");
  const l2 = new Ledger();
  l2.addUser("q");
  page(l2, "f.pdf", 1, ["T", "(in millions)", "Sales  |  8,890  |  1"]);
  calc(l2, 1, { s: "8,890" }, [{ name: "r", expr: "s * 0.41", value: "3644.9", shown: "3,644.9", literals: ["0.41"] }]);
  assert.equal(citeFigure(tok("3,644.9"), l2).kind, "uncited"); // 0.41 is the model's own conversion of 41%
  const l3 = new Ledger();
  l3.addUser("q");
  page(l3, "f.pdf", 1, ["T", "(in millions)", "Sales  |  8,890  |  1"]);
  calc(l3, 1, { s: "8,890" }, [{ name: "r", expr: "s * 100", value: "889000", shown: "889,000", literals: ["100"] }]);
  assert.equal(citeFigure(tok("889,000"), l3).kind, "calc"); // a plain constant is fine
});

test("an operand that is the shown value of an earlier calculation resolves to it; one from the question resolves to the question", () => {
  const l = working();
  calc(l, 2, { w: "12,416", rev: "100,000" }, [{ name: "share", expr: "w / rev", value: "0.12416", shown: "12.4%", pct: true }]);
  page(l, "filings/p.pdf", 3, ["Income", "Revenue  |  100,000  |  1"]);
  const c = citeFigure(tok("12.4%"), l);
  assert.equal(c.kind, "calc");
  if (c.kind === "calc") assert.deepEqual(c.operands.map((o) => o.how), ["calc", "page"]);
  const q = new Ledger();
  q.addUser("Assume revenue of 5,000 and costs of 3,000.");
  calc(q, 1, { r: "5,000", c: "3,000" }, [{ name: "m", expr: "r - c", value: "2000", shown: "2,000" }]);
  const cq = citeFigure(tok("2,000"), q);
  assert.equal(cq.kind, "calc");
  if (cq.kind === "calc") assert.deepEqual(cq.operands.map((o) => o.how), ["question", "question"]);
});

test("calculation keys are chat-wide: two calls with the same step name are different entries; the last matching step is used", () => {
  const l = working();
  calc(l, 2, { ca: "57,517", cl: "45,101" }, [{ name: "wc", expr: "ca - cl", value: "12416", shown: "12,416" }]);
  assert.equal(stepFor(tok("12,416"), l)?.meta?.call, 2);
  const c = citeFigure(tok("12,416"), l);
  assert.equal(c.kind === "calc" && c.keys[0], "calc:2:wc");
});

test("a scale word that contradicts the page's unit leaves the figure uncited; a matching one is a quote", () => {
  const l = working();
  assert.equal(citeFigure(tok("$57,517 billion"), l).kind, "uncited");
  assert.equal(citeFigure(tok("$57,517 million"), l).kind, "quote");
  assert.equal(citeFigure(tok("57,517"), l).kind, "quote"); // no scale word: nothing to contradict
  assert.equal(unitScale("(in millions, except per share)"), "million");
  assert.equal(unitScale("(in thousands and millions)"), undefined);
  assert.equal(unitScale("As of December 31"), undefined);
});

test("two rows with the same value: the row whose label shares words with the sentence is chosen; nothing shared keeps both; the question is the fallback", () => {
  const l = new Ledger();
  l.addUser("What were notes due 2031?");
  page(l, "f.pdf", 5, ["Debt", "(in millions)", "Notes due 2026  |  1,500  |  1", "Notes due 2031  |  1,500  |  2", "Revolver  |  1,500  |  3"]);
  const recs = (): Located[] => l.findAll(tok("1,500")).filter((r): r is Located => r.where !== undefined);
  assert.deepEqual(narrowRecs(recs(), ["The revolver balance was 1,500."]).map((r) => r.where.row.split("|")[0].trim()), ["Revolver"]);
  assert.deepEqual(narrowRecs(recs(), ["Notes due 2031 were 1,500."]).map((r) => r.where.row.split("|")[0].trim()), ["Notes due 2031"]); // the year breaks the tie between two "notes" rows
  assert.equal(narrowRecs(recs(), ["It was 1,500."]).length, 3); // nothing in the sentence names a row
  assert.deepEqual(narrowRecs(recs(), ["It was 1,500.", "What were notes due 2031?"]).map((r) => r.where.row.split("|")[0].trim()), ["Notes due 2031"]); // the question names it
});

test("formula: names become the printed numbers, a negative input reads (-473), parentheses survive a substitution, a function adds its definition", () => {
  const l = new Ledger();
  l.addUser("q");
  calc(l, 1, { a: "100", b: "(473)", c: "7" }, [{ name: "r", expr: "a - (b + c)", value: "566", shown: "566" }]);
  assert.equal(formulaOf(l.calcRecs[0], l).text, "566 = 100 - ((-473) + 7)");
  const f = new Ledger();
  f.addUser("q");
  calc(f, 1, { o: "3,694", n: "6,043" }, [{ name: "g", expr: "pct_change(o, n)", value: "0.636", shown: "63.6%", pct: true, calls: ["pct_change"] }]);
  const fm = formulaOf(f.calcRecs[0], f);
  assert.equal(fm.text, "63.6% = pct_change(3,694; 6,043)");
  assert.ok(fm.definitions.length === 1 && /pct_change/.test(fm.definitions[0]));
});

test("formula: a function from formulas.json shows its whole expression and the default of an omitted optional argument", () => {
  const l = new Ledger();
  l.addUser("q");
  calc(l, 1, { rev: "7,300", rec: "1,000" }, [{ name: "d", expr: "dso_ending(rev, rec)", value: "50", shown: "50", calls: ["dso_ending"] }]);
  assert.deepEqual(formulaOf(l.calcRecs[0], l).definitions, ["dso_ending(revenue, receivables[, days]) = receivables / revenue * days; days defaults to 365"]);
  const m = new Ledger();
  m.addUser("q");
  calc(m, 1, { a: "1", b: "2" }, [{ name: "s", expr: "avg(a, b)", value: "1.5", shown: "1.5", calls: ["avg"] }]);
  assert.deepEqual(formulaOf(m.calcRecs[0], m).definitions, ["avg(a, b, ...) = arithmetic mean: (a + b + ...) / count"]); // a primitive keeps its definition
});

test("formula: an earlier step is inlined with parentheses; a chain that is too long keeps the step names and says what each is", () => {
  const l = new Ledger();
  l.addUser("q");
  calc(l, 1, { a: "10", b: "4", c: "3" }, [
    { name: "s", expr: "b + c", value: "7", shown: "7" },
    { name: "d", expr: "a - s", value: "3", shown: "3" },
  ]);
  assert.equal(formulaOf(l.calcRecs[1], l).text, "3 = 10 - (4 + 3)");
  const long = new Ledger();
  long.addUser("q");
  const nm = (i: number) => `a_very_long_input_name_${i}`;
  const inputs = Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [nm(i), `${i}23,456,789,012`]));
  calc(long, 1, inputs, [
    { name: "first", expr: [1, 2, 3].map(nm).join(" + "), value: "6000000", shown: "6,000,000" },
    { name: "second", expr: [4, 5, 6].map(nm).join(" + "), value: "15000000", shown: "15,000,000" },
    { name: "total", expr: "first + second", value: "21000000", shown: "21,000,000" },
  ]);
  const f = formulaOf(long.calcRecs[2], long);
  assert.ok(f.text.length <= 110);
  assert.ok(f.where.length >= 1 && f.where.length <= 2);
});

test("printNode and substitute: precedence parentheses, unary minus, powers, calls", () => {
  const p = (s: string) => printNode(parse(s));
  assert.equal(p("a-(b+c)"), "a - (b + c)");
  assert.equal(p("(a+b)*c"), "(a + b) * c");
  assert.equal(p("a/(b*c)"), "a / (b * c)");
  assert.equal(p("-(a+b)"), "-(a + b)");
  assert.equal(p("a^b^c"), "a^b^c");
  assert.equal(p("(a^b)^c"), "(a^b)^c");
  assert.equal(p("f(a, b+1)"), "f(a; b + 1)");
  assert.equal(printNode(substitute(parse("x * y"), (n) => (n === "x" ? parse("a + b") : "5"))), "(a + b) * 5");
});

test("RefNumbers.reserve: all keys together or none, so a calculation never points at an entry that is missing", () => {
  const r = new RefNumbers(3);
  assert.deepEqual(r.reserve(["calc:1:a", "p#1"]), [1, 2]);
  assert.equal(r.reserve(["calc:2:b", "p#2", "p#3"]), undefined); // three new keys do not fit in the one place left
  assert.deepEqual(r.order, ["calc:1:a", "p#1"]); // nothing was reserved by the failed attempt
  assert.deepEqual(r.reserve(["calc:2:b", "p#1"]), [3, 2]); // a key that already has a number costs nothing
});

test("the list holds a calculation entry and the rows its operands were cited to, in their numbers, then one closing line", () => {
  const l = working();
  const refs = new RefNumbers();
  const out = markLine("Working capital was $12,416 million.", l, refs, (m) => `<${m}>`);
  assert.equal(out, "Working capital was $12,416 million<[1]>.");
  const list = buildCitationList(refs.decisions, refs.order, l);
  assert.equal(list.lines[0], "  [1]  12,416 = 57,517 - 45,101   inputs from [2]");
  assert.ok(list.lines[1].startsWith("  [2]  filings/p.pdf  p.61"));
  assert.ok(list.lines.some((x) => x.includes("[57,517]")) && list.lines.some((x) => x.includes("[45,101]")));
  assert.equal(list.lines.at(-1), CLOSING_LINE);
  assert.equal(calcEntryLines(list.calcEntries[0], l)[0], list.lines[0]);
  assert.deepEqual(list.sources.entries.map((e) => placeKey({ file: e.file, page: e.page })), ["filings/p.pdf#61"]);
});

test("the list also comes cut up: citations by kind, lines about the list, and the closing note, as the same text in the same order", () => {
  const l = working();
  const refs = new RefNumbers();
  markLine("Working capital was $12,416 million.", l, refs, (m) => `<${m}>`);
  const list = buildCitationList(refs.decisions, refs.order, l);
  assert.deepEqual(list.items.map((i) => [i.kind, i.ref]), [["calculation", 1], ["page", 2]]);
  const [calcItem, pageItem] = list.items;
  assert.ok(calcItem.kind === "calculation" && pageItem.kind === "page");
  if (calcItem.kind === "calculation") assert.deepEqual(calcItem.inputsFrom, [2]);
  if (pageItem.kind === "page") {
    assert.equal(pageItem.file, "filings/p.pdf");
    assert.equal(pageItem.page, 61);
  }
  assert.deepEqual(list.notListed, []);
  assert.equal(list.note, CLOSING_LINE);
  assert.deepEqual([...list.items.flatMap((i) => i.lines), ...list.notListed, list.note], list.lines); // the guard against the two shapes drifting apart
  assert.equal(calcItem.lines[0], list.lines[0]);
  assert.ok(!list.items.some((i) => i.lines.includes(CLOSING_LINE)), "the closing line is not a citation");
});

test("an answer with nothing to cite has an empty list in every shape", () => {
  const l = working();
  const list = buildCitationList([], [], l);
  assert.deepEqual({ lines: list.lines, items: list.items, notListed: list.notListed, note: list.note }, { lines: [], items: [], notListed: [], note: "" });
});

test("a calculation that does not fit with its operands within the limit is not marked, and the list never has a dangling 'inputs from'", () => {
  const l = new Ledger();
  l.addUser("q");
  for (let p = 1; p <= 4; p++) page(l, "f.pdf", p, ["Heading " + p, "(in millions)", `Item ${p}  |  ${p}00,5  |  1`]);
  const refs = new RefNumbers(2);
  calc(l, 1, { a: "100,5", b: "200,5", c: "300,5" }, [{ name: "t", expr: "a + b + c", value: "601.5", shown: "601.5" }]);
  const out = markLine("Total 601.5 here.", l, refs, (m) => `<${m}>`);
  assert.equal(out, "Total 601.5 here."); // three places and the calculation need four numbers, the limit is two
  assert.equal(refs.order.length, 0);
});

test("a figure found on more than one page is shown with its row choice stored in the decisions", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in millions)", "Revenue  |  5,000  |  1"]);
  page(l, "f.pdf", 2, ["U", "(in millions)", "Total assets  |  5,000  |  2"]);
  const refs = new RefNumbers();
  markLine("Total assets were 5,000.", l, refs, (m) => `<${m}>`);
  const d = refs.decisions[0];
  assert.equal(d.cited.kind, "quote");
  if (d.cited.kind === "quote") assert.deepEqual(d.cited.keys, ["f.pdf#2"]);
});

// ---- the days the period covers (period_days) ---------------------------------------------------------------------

const INC = ["Consolidated Statements of Income", "(in millions)", "Six months ended  |  2024  |  2023", "Net sales  |  210,328  |  199,000", "Accounts receivable, net  |  21,837  |  20,100"];
function daysLedger(opts: { page?: boolean; days?: string; calls?: number } = {}): Ledger {
  const l = new Ledger();
  l.addUser("What is the days sales outstanding?");
  if (opts.page !== false) page(l, "filings/q.pdf", 3, INC);
  for (let call = 1; call <= (opts.calls ?? 1); call++) calc(l, call, { ar: "21,837", sales: "210,328" }, [{ name: "dso", expr: "ar / sales * period_days", value: "18.9477982009", shown: "18.9", periodDays: opts.days ?? "182.5" }]);
  return l;
}

test("period_days: the figure is cited to its calculation; the day count is an operand of kind param; the day count in the answer is cited to the same calculation", () => {
  const l = daysLedger();
  const c = citeFigure(tok("18.9"), l);
  assert.equal(c.kind, "calc");
  if (c.kind === "calc") {
    assert.deepEqual(new Set(c.operands.map((o) => `${o.name}:${o.how}`)), new Set(["ar:page", "sales:page", "period_days:param"]));
    assert.equal(c.operands.find((o) => o.how === "param")!.literal, "182.5");
  }
  const said = { sentence: "The ratio covers a period of 182.5 days." };
  const d = citeFigure(tok("182.5"), l, said);
  assert.equal(d.kind, "calc");
  if (d.kind === "calc") assert.equal(d.step.name, "dso");
  assert.equal(citeFigure(tok("182.5"), daysLedger({ calls: 2 }), said).kind, "calc"); // the last calculation that used it
  for (const s of ["a 182.5-day period", "182.5 calendar days", "182.5 business days", "(182.5 days)", "182.5 day count"]) assert.equal(citeFigure(tok("182.5"), l, { sentence: s }).kind, "calc", s);
});

test("period_days: a figure that only looks like the day count is not cited: no day word after it, a percent, a currency sign, a scale word, a minus sign, a bracket, more decimals, another value, no calculation, a failing calculation, an earlier question", () => {
  const l = daysLedger();
  const cited = (figure: string, sentence: string, ledger: Ledger = l) => citeFigure(tok(figure), ledger, { sentence }).kind;
  assert.equal(cited("182.5", "The company operates 182.5 stores."), "uncited"); // the word day does not follow it
  assert.equal(cited("182.5", ""), "uncited");
  assert.equal(citeFigure(tok("182.5"), l).kind, "uncited"); // no sentence at all: nothing is assumed
  for (const s of ["182.5%", "$182.5", "182.5 million", "-182.5", "(182.5)", "182.50", "183", "182", "1,825"]) assert.equal(cited(s, `${s} days`), "uncited", s);
  assert.equal(cited("182.5", "over 182.5 days", new Ledger()), "uncited"); // nothing was calculated
  const noPage = daysLedger({ page: false }); // the calculation's inputs were never printed on a page read
  assert.equal(cited("182.5", "over 182.5 days", noPage), "uncited");
  assert.equal(citeFigure(tok("18.9"), noPage).kind, "uncited");
  const whole = daysLedger({ days: "183" });
  assert.equal(cited("183", "over 183 days", whole), "calc");
  assert.equal(cited("182.5", "over 182.5 days", whole), "uncited");
  // a day count declared for an earlier question of the chat is not this question's
  const two = daysLedger({ days: "90" });
  assert.equal(cited("90", "a 90 day quarter", two), "calc");
  two.addUser("And the next question?");
  assert.equal(cited("90", "There are 90 days in it.", two), "uncited");
});

test("a calculation built from printed numbers whose values are constants (stores 100 and 12) still counts: the named inputs ground it, a literal does not", () => {
  const l = new Ledger();
  l.addUser("How many stores per region?");
  page(l, "filings/s.pdf", 2, ["Properties", "Stores  |  100  |  12"]);
  calc(l, 1, { stores: "100", regions: "12" }, [{ name: "per", expr: "stores / regions", value: "8.33333333333", shown: "8.3" }]);
  assert.equal(citeFigure(tok("8.3"), l, { sentence: "There are 8.3 stores per region." }).kind, "calc");
  const m = new Ledger();
  m.addUser("x");
  calc(m, 1, {}, [{ name: "per", expr: "100 / 12", value: "8.33333333333", shown: "8.3", literals: ["100", "12"] }]);
  assert.equal(citeFigure(tok("8.3"), m).kind, "uncited"); // literals only: nothing printed behind it
});

test("period_days: a page that prints the same number wins as a quote", () => {
  const l = daysLedger();
  page(l, "filings/q.pdf", 4, ["Notes", "Days in the period  |  182.5  |  182.5"]);
  assert.equal(citeFigure(tok("182.5"), l).kind, "quote");
});

test("a calculation made only of constants and a day count has no printed number behind it: nothing is cited to it", () => {
  const l = new Ledger();
  l.addUser("How many days?");
  calc(l, 1, {}, [{ name: "half", expr: "365 / 2", value: "182.5", shown: "182.5", literals: ["365", "2"] }]);
  assert.equal(citeFigure(tok("182.5"), l).kind, "uncited");
  const m = new Ledger();
  m.addUser("x");
  calc(m, 1, {}, [{ name: "n", expr: "7 * 100 + 5 * 10 + 3", value: "753", shown: "753", literals: ["7", "100", "5", "10", "3"] }]);
  assert.equal(citeFigure(tok("753"), m).kind, "uncited");
  const p = new Ledger();
  p.addUser("x");
  calc(p, 1, {}, [{ name: "d", expr: "period_days / 2", value: "91.25", shown: "91.25", literals: ["2"], periodDays: "182.5" }]);
  assert.equal(citeFigure(tok("91.25"), p).kind, "uncited");
  assert.equal(citeFigure(tok("182.5"), p).kind, "uncited"); // the day count of an ungrounded calculation is not cited either
  const k = new Ledger();
  k.addUser("x");
  calc(k, 1, { h: "100" }, [{ name: "d", expr: "h * period_days / 10", value: "1825", shown: "1,825", periodDays: "182.5" }]);
  assert.equal(citeFigure(tok("1,825"), k).kind, "uncited"); // a constant typed as an input that no page or question prints does not ground it
  assert.equal(citeFigure(tok("182.5"), k, { sentence: "over 182.5 days" }).kind, "uncited");
  const printed = daysLedger();
  assert.equal(citeFigure(tok("182.5"), printed, { sentence: "over 182.5 days" }).kind, "calc"); // while a printed operand does
});

test("period_days: the day count must start where the number starts, not inside a longer number", () => {
  const l = daysLedger({ days: "25" });
  assert.equal(citeFigure(tok("25"), l, { sentence: "Over 125 days the company opened 25 stores." }).kind, "uncited");
  assert.equal(citeFigure(tok("25"), l, { sentence: "Over 25 days the company opened stores." }).kind, "calc");
});

test("the formula reads with the day count in it, and the entry says it is assumed; also through an earlier step", () => {
  const l = new Ledger();
  l.addUser("What is the days sales outstanding?");
  page(l, "filings/q.pdf", 3, INC);
  calc(l, 1, { ar: "21,837", sales: "210,328" }, [
    { name: "x", expr: "ar / sales * period_days", value: "18.9477982009", shown: "18.9", periodDays: "182.5" },
    { name: "y", expr: "x * 2", value: "37.8955964018", shown: "37.9" },
  ]);
  const f = formulaOf(l.calcRecs[0], l);
  assert.match(f.text, /18\.9 = 21,837 \/ 210,328 \* 182\.5/);
  assert.deepEqual(f.assumed, ["period_days = 182.5 (the days the period covers; chosen, not a printed figure)"]);
  const g = formulaOf(l.calcRecs[1], l);
  assert.match(g.text, /\* 182\.5/); // the earlier step is inlined with the number in it
  assert.equal(g.assumed.length, 1);
  assert.ok(calcEntryLines({ ref: 2, step: l.calcRecs[0], inputsFrom: [1] }, l).some((x) => /^ {4}assumed: period_days = 182\.5/.test(x)));
  assert.equal(formulaOf(working().calcRecs[0], working()).assumed.length, 0); // a calculation without it says nothing
});

// ---- F1: trailing zeros, the current question, a page quote under a failed step ------------------------

test("a figure with fewer decimals equals a shown text whose extra decimals are zeros; never one with more, never a rounding", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in thousands)", "Cash  |  98,310  |  1", "Debt  |  1,000  |  2"]);
  calc(l, 1, { a: "98,310", b: "1,000" }, [
    { name: "s1", expr: "a + b - b", value: "98310", shown: "98310.00" },
    { name: "s2", expr: "a / b", value: "98.31", shown: "98.31" },
    { name: "s3", expr: "a / b / 4", value: "24.5775", shown: "24.58" },
  ]);
  assert.equal(citeFigure(tok("$98,310"), l).kind, "calc");
  assert.equal(citeFigure(tok("98,310.0"), l).kind, "calc");
  assert.equal(citeFigure(tok("98,310.000"), l).kind, "uncited"); // more decimals than the step shows or the page prints: nothing
  assert.equal(citeFigure(tok("98.31"), l).kind, "calc");
  assert.equal(citeFigure(tok("98.3"), l).kind, "uncited"); // a rounding of 98.31, not the same value
  assert.equal(citeFigure(tok("24.58"), l).kind, "calc");
  assert.equal(citeFigure(tok("24.6"), l).kind, "uncited");
  assert.equal(citeFigure(tok("24.5"), l).kind, "uncited");
});

test("a percent still needs a percent: a trailing-zero twin of a plain step is not a percent", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { a: "500", b: "1,000" }, [{ name: "r", expr: "a / b", value: "0.5", shown: "0.50" }]);
  assert.equal(citeFigure(tok("0.5"), l).kind, "calc");
  assert.equal(citeFigure(tok("0.5%"), l).kind, "uncited");
});

test("only a calculation of the current question is looked at first: a page row with the same digits wins over an old step", () => {
  const l = new Ledger();
  l.addUser("first question");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { a: "500", b: "1,000" }, [{ name: "old", expr: "a + b - 1000", value: "500", shown: "500" }]);
  assert.equal(citeFigure(tok("500"), l).kind, "calc");
  l.addUser("second question");
  const c = citeFigure(tok("500"), l);
  assert.equal(c.kind, "quote"); // the digits are printed on the page the model read; the old step no longer takes them
  assert.equal(stepFor(tok("500"), l), undefined);
  assert.equal(stepFor(tok("500"), l, "earlier")?.name, "old");
});

test("a figure that only an earlier question's calculation explains is still cited to it", () => {
  const l = new Ledger();
  l.addUser("first question");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { a: "500", b: "1,000" }, [{ name: "avg", expr: "(a + b) / 2", value: "750", shown: "750" }]);
  l.addUser("second question");
  const c = citeFigure(tok("750"), l);
  assert.equal(c.kind, "calc");
  assert.equal(c.kind === "calc" && c.step.name, "avg");
});

test("a failed calculation: the same digits printed on a row about the same thing are that quote; otherwise the figure stays uncited with the step's reason", () => {
  const make = () => {
    const l = new Ledger();
    l.addUser("q");
    page(l, "f.pdf", 1, ["T", "(in millions)", "Net sales  |  8,890  |  1", "Other income  |  7,891  |  2"]);
    calc(l, 1, { s: "8,890", x: "999" }, [{ name: "r", expr: "s - x", value: "7891", shown: "7,891" }]);
    return l;
  };
  const about = citeFigure(tok("7,891"), make(), { sentence: "Other income was 7,891 million." });
  assert.equal(about.kind, "quote"); // the figure is printed on a row the sentence is about
  assert.match(about.kind === "quote" ? about.afterFailedStep ?? "" : "", /999/); // and the audit says it came after a failed step
  const unrelated = citeFigure(tok("7,891"), make(), { sentence: "Employees numbered 7,891 in total." });
  assert.equal(unrelated.kind, "uncited"); // the digits coincide with an unrelated row: the repair must still see the invented input
  assert.match(unrelated.kind === "uncited" ? unrelated.reason : "", /999/);
  assert.equal(citeFigure(tok("7,891"), make()).kind, "uncited"); // no words around the figure: nothing says the row is about it
  const m = new Ledger();
  m.addUser("q");
  page(m, "f.pdf", 1, ["T", "(in millions)", "Sales  |  8,890  |  1"]);
  calc(m, 1, { s: "8,890", x: "999" }, [{ name: "r", expr: "s - x", value: "7891", shown: "7,891" }]);
  assert.equal(citeFigure(tok("7,891"), m, { sentence: "Sales were 7,891." }).kind, "uncited"); // not printed at all
});

test("a percent step's trailing-zero twin: 10% for a shown 10.0%, never plain 10 for it", () => {
  const l = new Ledger();
  l.addUser("q");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  100  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { a: "100", b: "1,000" }, [{ name: "share", expr: "a / b", value: "0.1", shown: "10.0%", pct: true }]);
  assert.equal(citeFigure(tok("10%"), l).kind, "calc");
  assert.equal(citeFigure(tok("10.0%"), l).kind, "calc");
  assert.equal(citeFigure(tok("10.00%"), l).kind, "uncited"); // more decimals than the step shows
});

test("a current-question step that failed is not rescued by an earlier question's step with the same digits (and a step of question zero is current)", () => {
  const l = new Ledger();
  l.addUser("first question");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { a: "500", b: "1,000" }, [{ name: "avg", expr: "(a + b) / 2", value: "750", shown: "750" }]);
  l.addUser("second question");
  calc(l, 2, { a: "500", z: "999" }, [{ name: "bad", expr: "a + z - 749", value: "750", shown: "750", literals: ["749"] }]);
  assert.equal(citeFigure(tok("750"), l).kind, "uncited");
  const zero = new Ledger(); // no addUser: question 0, the calculation belongs to it
  page(zero, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(zero, 1, { a: "500", b: "1,000" }, [{ name: "sum", expr: "a + b", value: "1500", shown: "1,500" }]);
  assert.equal(citeFigure(tok("1,500"), zero).kind, "calc");
});

test("an input that equals a step's shown text is bound to the latest step recorded before it, the current question's first", () => {
  const l = new Ledger();
  l.addUser("first question");
  page(l, "f.pdf", 1, ["T", "(in millions)", "A  |  500  |  1", "B  |  1,000  |  2"]);
  calc(l, 1, { z: "999" }, [{ name: "old", expr: "z + 1", value: "750", shown: "750", literals: ["1"] }]); // an earlier question's step that cannot be traced
  l.addUser("second question");
  calc(l, 2, { a: "500", b: "1,000" }, [{ name: "good", expr: "(a + b) / 2", value: "750", shown: "750", literals: ["2"] }]);
  calc(l, 3, { v: "750" }, [{ name: "next", expr: "v / 2", value: "375", shown: "375", literals: ["2"] }]);
  const c = citeFigure(tok("375"), l);
  assert.equal(c.kind, "calc");
  assert.deepEqual(c.kind === "calc" ? c.operands.filter((o) => o.how === "calc").map((o) => [o.name, o.step?.name, o.step?.q]) : [], [["v", "good", 2]]); // not the old step of question 1, which cannot be traced
});

// ---- the call-time refusal and the gate: the same test, one known difference -------------------------------

import { resolveStep, untraceableNumbers } from "../src/cite.ts";

test("untraceableNumbers agrees with the gate's resolveStep on what is printed, asked or calculated; a calculation of constants only is the one known difference", () => {
  const make = () => {
    const l = new Ledger();
    l.addUser("What is 12% of the cash?");
    page(l, "f.pdf", 1, ["T", "(in millions)", "Cash  |  4,200  |  3,100", "Debt  |  1,500  |  1,200"]);
    calc(l, 1, { c: "4,200", d: "1,500" }, [{ name: "net", expr: "c - d", value: "2700", shown: "2,700" }]);
    return l;
  };
  // [label, inputs, expression, literals, value, shown, the call is accepted at call time, the gate accepts the step]
  const cases: [string, Record<string, string>, string, string[], string, string, boolean, boolean][] = [
    ["a printed input", { c: "4,200" }, "c + 1", ["1"], "4201", "4,201", true, true],
    ["an input printed nowhere", { x: "9,876" }, "x + 1", ["1"], "9877", "9,877", false, false],
    ["a number from the question", { r: "12%" }, "r * 2", ["2"], "0.24", "0.24", true, true],
    ["an earlier step's shown value", { n: "2,700" }, "n * 2", ["2"], "5400", "5,400", true, true],
    ["an expression number printed nowhere", { c: "4,200" }, "c * 0.41", ["0.41"], "1722", "1,722", false, false],
    ["constants only (the known difference: no printed number behind it)", {}, "12 * 100", ["12", "100"], "1200", "1,200", true, false],
  ];
  for (const [label, inputs, expr, literals, value, shown, accepted, gate] of cases) {
    const l = make();
    const named = Object.entries(inputs).map(([name, literal]) => ({ name, literal }));
    const refused = untraceableNumbers(named, [{ name: "out", expr, literals }], l);
    assert.equal(refused.length === 0, accepted, `${label}: call-time check`);
    calc(l, 2, inputs, [{ name: "out", expr, value, shown, literals }]);
    assert.equal(resolveStep(l.calcRecs.at(-1)!, l).ok, gate, `${label}: gate`);
  }
});
