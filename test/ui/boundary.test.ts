// The web page is part of the product, and it reaches the rest of the harness at a few named places only. These checks keep that
// true as the code changes: the rest of src/ does not depend on the page, the page's host imports only an allowed set of harness
// modules, and the one file size limit is the harness's own (no second copy of the number).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const tsFiles = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? tsFiles(path.join(dir, d.name)) : d.name.endsWith(".ts") ? [path.join(dir, d.name)] : []));
const specifiers = (file: string): string[] => [...fs.readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);

test("nothing in src/ outside src/ui/ depends on the page, except the entry that starts it", () => {
  for (const f of tsFiles(SRC).filter((x) => !x.startsWith(path.join(SRC, "ui")))) {
    const bad = specifiers(f).filter((s) => /(^|\/)ui\//.test(s));
    if (path.basename(f) === "cli.ts") assert.deepEqual(bad, ["./ui/server.ts"], "cli.ts starts the page through one dynamic import");
    else assert.deepEqual(bad, [], `${path.relative(SRC, f)} imports the page`);
  }
});

test("src/ui/ imports only its own files and a short list of harness modules", () => {
  const allowed = new Set(["../config.ts", "../session.ts", "../workspace.ts", "../startup.ts", "../modelCatalog.ts"]);
  for (const f of tsFiles(path.join(SRC, "ui"))) {
    for (const s of specifiers(f).filter((x) => x.startsWith("."))) {
      if (s.startsWith("./")) continue;
      assert.ok(allowed.has(s), `${path.relative(SRC, f)} imports ${s}; add it to this list on purpose`);
    }
  }
});

test("npm run ui is only an alias of the chat entry with --ui, so there is one way in", () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(SRC, "..", "package.json"), "utf8")).scripts;
  assert.equal(scripts.start, "tsx src/cli.ts");
  assert.equal(scripts.ui, "tsx src/cli.ts --ui");
});

test("the upload and preview size limit is the harness's, with no second copy of the number", () => {
  for (const f of tsFiles(path.join(SRC, "ui"))) {
    const text = fs.readFileSync(f, "utf8");
    assert.doesNotMatch(text, /50\s*\*\s*1024\s*\*\s*1024|50_000_000|52_?428_?800/, path.relative(SRC, f));
  }
});
