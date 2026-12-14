// The workspaces root: one folder holding one subfolder per workspace. The page never gives a path, only a name; the name is
// checked here and the real path of the subfolder must stay inside the root (a link or junction out of it is refused).
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./security.ts";
import { checkRelative, checkWorkspaceName, fold, isInside } from "../workspace.ts";

/** The harness's own rules for a workspace name (plain, no device names, no trailing dot or space), then its path rules. */
export function checkName(name: unknown): string {
  try {
    checkWorkspaceName(name);
    checkRelative(name);
  } catch (err) {
    throw new HttpError(400, err instanceof Error && /plain name/.test(err.message) ? err.message : "Use a plain name: letters, digits, spaces, dashes and underscores, up to 64 characters.");
  }
  return name as string;
}

export interface Workspaces {
  /** The real path of the root. */
  readonly root: string;
  /** The names of the real directories in the root (links are not listed). */
  list(): string[];
  /** The real path of the named subfolder, created first when `create` is true and it is missing. */
  resolve(name: unknown, create: boolean): { name: string; dir: string };
}

/** `rootDir` has been checked already (checkWorkspacesRoot); it is made here only if a test hands over a new folder. */
export function createWorkspaces(rootDir: string): Workspaces {
  fs.mkdirSync(rootDir, { recursive: true });
  const root = fs.realpathSync.native(rootDir); // once, at start: the root itself may be a link
  const refuse = (): never => {
    throw new HttpError(400, "That workspace cannot be used.");
  };
  return {
    root,
    list() {
      return fs
        .readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.isSymbolicLink())
        .map((d) => d.name)
        .filter((n) => {
          try {
            checkName(n);
            return true;
          } catch {
            return false;
          }
        })
        .sort((a, b) => a.localeCompare(b));
    },
    resolve(name, create) {
      const clean = checkName(name);
      const target = path.join(root, clean);
      let stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) {
        if (!create) throw new HttpError(404, "There is no such workspace.");
        fs.mkdirSync(target);
        stat = fs.lstatSync(target);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return refuse();
      const real = fs.realpathSync.native(target);
      if (!isInside(root, real) || fold(path.dirname(real)) !== fold(root)) return refuse(); // a junction to elsewhere, or a nested path
      return { name: path.basename(real), dir: real };
    },
  };
}
