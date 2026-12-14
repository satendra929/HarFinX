// The page is plain JavaScript, so nothing type-checks the event fields it reads. Its event typedefs (a block of JSDoc in
// src/ui/page/app.js, for editors) are the only place those fields are written down on the page side: this test fails when a field of
// src/events.ts is missing from them, which is the way a rename or an addition there would otherwise go unnoticed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const events = fs.readFileSync(path.join(here, "..", "..", "src", "events.ts"), "utf8");
const page = fs.readFileSync(path.join(here, "..", "..", "src", "ui", "page", "app.js"), "utf8");

const props = (text: string): string[] => [...text.matchAll(/\b(\w+)\??:/g)].map((m) => m[1]);
const typedefs = page.split("\n").filter((l) => l.includes("@typedef"));

function typedefFor(discriminator: string, value: string): string {
  const line = typedefs.find((l) => l.includes(`${discriminator}: "${value}"`));
  assert.ok(line, `the page has no typedef for ${discriminator} "${value}"`);
  return line;
}

test("every event of src/events.ts has a typedef in the page naming all of its fields", () => {
  const bodies = [...events.matchAll(/^ {2}\| \{ type: "(\w+)";(.*)\};?$/gm)];
  assert.deepEqual(bodies.map((m) => m[1]), ["progress", "answer", "references", "note", "usage", "question_end"]); // a new event needs a typedef (and this list)
  for (const [, type, rest] of bodies) {
    const def = typedefFor("type", type);
    for (const p of props(rest)) assert.ok(new RegExp(`\\b${p}\\??:`).test(def), `typedef of "${type}" lacks the field "${p}"`);
  }
});

test("the reference items, the token counts and the event envelope are written down too", () => {
  for (const m of events.matchAll(/^ {2}\| \{ kind: "(\w+)";(.*)\};?$/gm)) {
    const def = typedefFor("kind", m[1]);
    for (const p of props(m[2])) assert.ok(new RegExp(`\\b${p}\\??:`).test(def), `typedef of the "${m[1]}" item lacks the field "${p}"`);
  }
  const counts = typedefs.find((l) => l.includes("TokenCounts */"));
  assert.ok(counts);
  for (const p of props(events.slice(events.indexOf("export interface TokenCounts"), events.indexOf("export const tokenCounts")))) assert.ok(new RegExp(`\\b${p}\\??:`).test(counts), `TokenCounts lacks "${p}"`);
  const envelope = typedefs.find((l) => l.includes("HostEvent"));
  assert.ok(envelope);
  for (const p of props(events.slice(events.indexOf("interface Base"), events.indexOf("/** Tokens used")))) assert.ok(new RegExp(`\\b${p}\\??:`).test(envelope), `the envelope lacks "${p}"`);
});
