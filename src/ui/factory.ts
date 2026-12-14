// Opens a harness session for a page: the same settings as the terminal chat, a folder the host chose, no terminal output.
import type { Config } from "../config.ts";
import { createSession, type Session } from "../session.ts";
import type { SessionFactory } from "./sessions.ts";

export interface FactoryOptions {
  /** Tests pass a scripted model. */
  modelFor?: Parameters<typeof createSession>[0]["modelFor"];
  /** Start-up notes (a folder created, a setting ignored). */
  log?: (message: string) => void;
  /** Called with each session as it opens (the host prints the same start-up facts as the chat). */
  onOpen?: (session: Session) => void;
}

/** A session factory over the harness: the loaded settings, the folder the host gives it, the engine's output switched off. */
export function sessionFactory(config: Config, o: FactoryOptions = {}): SessionFactory {
  return ({ workspaceDir, onEvent }) => {
    const session = createSession({
      config,
      workspaceDir,
      chat: true, // a chat: the session's tokens and the context meter are reported
      io: { write: () => {}, error: () => {} }, // nothing is printed in the host's terminal
      note: (line: string) => o.log?.(line),
      onEvent,
      ...(o.modelFor ? { modelFor: o.modelFor } : {}),
    });
    o.onOpen?.(session);
    return session;
  };
}
