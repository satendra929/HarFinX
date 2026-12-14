// The open sessions of the host: one per workspace folder, each with the pages (event streams) attached to it. This module
// owns the lifecycle rules: a session closes 5 seconds after its last stream ends, 15 seconds after it opened if no stream
// ever attached, when the user closes it, and when the host stops. It knows nothing of HTTP: a stream is anything with write
// and end, and a session is whatever the factory returns (the harness's Session in production, a fake in tests).
import { HttpError } from "./security.ts";
import { fold } from "../workspace.ts";
import type { ModelChoice } from "../config.ts";
import type { Workspaces } from "./workspaces.ts";

/** What the host uses of a harness Session. */
export interface HostSession {
  readonly id: string;
  readonly info: { provider: string; modelIsLocal: boolean };
  readonly engine: { ask(text: string): Promise<boolean>; stop(): boolean; readonly busy: boolean; modelId(): string };
  close(): Promise<void>;
}
/** `model` is the person's choice; left out, the session runs on the settings' own model. */
export type SessionFactory = (args: { workspaceDir: string; model?: ModelChoice; onEvent: (event: unknown) => void }) => HostSession;

/** One attached page. `dead` streams are skipped; `end` closes the response. */
export interface Stream {
  write(chunk: string): void;
  end(): void;
  readonly dead: boolean;
}

export interface SessionsOptions {
  factory: SessionFactory;
  workspaces: Workspaces;
  maxSessions?: number;
  /** After the last stream ends (a reload reattaches in time). */
  closeAfterMs?: number;
  /** After opening, when no stream has attached. */
  orphanMs?: number;
  /** How often a stop that found the engine between phases is tried again, and for how long. */
  stopRetryMs?: number;
  stopRetryForMs?: number;
  log?: (message: string) => void;
}

interface Entry {
  session: HostSession;
  workspace: string;
  /** The workspace's real path. */
  dir: string;
  key: string;
  streams: Set<Stream>;
  timer?: NodeJS.Timeout;
  stopTimer?: NodeJS.Timeout;
  closing: boolean;
}

export interface OpenedSession {
  id: string;
  workspace: string;
  model: string;
  provider: string;
  modelIsLocal: boolean;
}

export function createSessions(o: SessionsOptions) {
  const max = o.maxSessions ?? 5;
  const closeAfterMs = o.closeAfterMs ?? 5_000;
  const orphanMs = o.orphanMs ?? 15_000;
  const stopRetryMs = o.stopRetryMs ?? 250;
  const stopRetryForMs = o.stopRetryForMs ?? 5_000;
  const log = o.log ?? (() => {});
  const byId = new Map<string, Entry>();
  const byFolder = new Map<string, Entry>();

  function entryOf(id: string): Entry {
    const e = byId.get(id);
    if (!e || e.closing) throw new HttpError(404, "There is no such session.");
    return e;
  }

  async function closeEntry(e: Entry): Promise<void> {
    if (e.closing) return;
    e.closing = true;
    clearTimeout(e.timer);
    clearInterval(e.stopTimer);
    byId.delete(e.session.id);
    byFolder.delete(e.key);
    for (const s of e.streams) {
      try {
        s.end();
      } catch {
        // a stream that cannot be closed is gone anyway
      }
    }
    e.streams.clear();
    try {
      await e.session.close();
    } catch (err) {
      log(`closing session ${e.session.id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function closeLater(e: Entry, ms: number): void {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => void closeEntry(e), ms);
    e.timer.unref?.();
  }

  const describe = (e: Entry): OpenedSession => ({ id: e.session.id, workspace: e.workspace, model: e.session.engine.modelId(), provider: e.session.info.provider, modelIsLocal: e.session.info.modelIsLocal });

  return {
    open(workspaceName: unknown, create: boolean, model?: ModelChoice): OpenedSession {
      if (byId.size >= max) throw new HttpError(429, `At most ${max} sessions can be open. Close one first.`);
      const { name, dir } = o.workspaces.resolve(workspaceName, create);
      const key = fold(dir);
      if (byFolder.has(key)) throw new HttpError(409, "That workspace is already open in a session.");
      const entry = { streams: new Set<Stream>(), workspace: name, dir, key, closing: false } as Entry;
      const onEvent = (event: unknown): void => {
        const data = `data: ${JSON.stringify(event)}\n\n`;
        for (const s of entry.streams) {
          if (s.dead) continue;
          try {
            s.write(data);
          } catch {
            // a failing stream is dropped by its own close handler
          }
        }
      };
      let session: HostSession;
      try {
        session = o.factory({ workspaceDir: dir, ...(model ? { model } : {}), onEvent });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new HttpError(/already open in session|contains or sits inside/.test(message) ? 409 : 400, message);
      }
      entry.session = session;
      byId.set(session.id, entry);
      byFolder.set(key, entry);
      closeLater(entry, orphanMs); // nobody may ever attach: the folder must not stay held for ever
      return describe(entry);
    },

    list(): (OpenedSession & { busy: boolean })[] {
      return [...byId.values()].filter((e) => !e.closing).map((e) => ({ ...describe(e), busy: e.session.engine.busy }));
    },

    /** The workspace's real path, for the files route. */
    workspaceDir(id: string): string {
      return entryOf(id).dir;
    },

    /** Attaches a page. Returns the function that detaches it (call it when the stream ends). */
    attach(id: string, stream: Stream): () => void {
      const e = entryOf(id);
      clearTimeout(e.timer);
      e.streams.add(stream);
      return () => {
        if (!e.streams.delete(stream) || e.closing) return;
        if (e.streams.size === 0) closeLater(e, closeAfterMs);
      };
    },

    ask(id: string, text: unknown): void {
      const e = entryOf(id);
      if (typeof text !== "string" || !text.trim() || text.length > 20_000) throw new HttpError(400, "Type a question (up to 20,000 characters).");
      if (e.streams.size === 0) throw new HttpError(409, "The page is not connected to this session.");
      if (e.session.engine.busy) throw new HttpError(409, "A question is still running in this session.");
      // The page learns how a question went from question_end; a rejection here must never reach the process.
      e.session.engine.ask(text).catch((err) => log(`ask failed in session ${e.session.id}: ${err instanceof Error ? err.message : String(err)}`));
    },

    /** Stops the running question. The engine stops only while the model streams or the covers are read, so between phases the stop is tried again for a few seconds. */
    stop(id: string): { stopped: boolean } {
      const e = entryOf(id);
      if (e.session.engine.stop()) return { stopped: true };
      if (!e.session.engine.busy) return { stopped: false };
      clearInterval(e.stopTimer);
      const until = Date.now() + stopRetryForMs;
      e.stopTimer = setInterval(() => {
        if (e.closing || !e.session.engine.busy || Date.now() > until || e.session.engine.stop()) clearInterval(e.stopTimer);
      }, stopRetryMs);
      e.stopTimer.unref?.();
      return { stopped: false };
    },

    async close(id: string): Promise<void> {
      await closeEntry(entryOf(id));
    },

    async closeAll(): Promise<void> {
      await Promise.all([...byId.values()].map((e) => closeEntry(e)));
    },
  };
}
export type Sessions = ReturnType<typeof createSessions>;
