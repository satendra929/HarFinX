// The one reader of the harness's settings. Every variable is read through it, with one grammar:
//  - on/off: on, off, 1 or 0;  a choice: one of its values;  both trimmed and in any case;
//  - a number: written plainly (no sign, exponent or bare point) and within its range;
//  - an empty value means unset.
// A value comes from the environment, else from the project's .env, else the default. Every bad value, and any key in .env that
// no setting reads, is collected and reported together by done(), so one start names every problem. Pure: no I/O.

export type Source = "environment" | ".env" | "default" | "command line" | "session choice";
/** experiment: a feature being tried (off by default); rollback: a switch back to the old behaviour; setting: a lasting choice. */
export type Category = "experiment" | "rollback" | "setting";

export interface SettingInfo {
  name: string;
  /** What may be shown and logged: a secret is only "set" or "not set". */
  shown: string;
  source: Source;
  category: Category;
}

interface Options {
  category?: Category;
  /** Never shown or logged, only whether it is set. */
  secret?: boolean;
  /** How the value is shown and logged (a URL without its user and password). */
  show?: (value: string) => string;
}

/** Settings that no longer exist, with what to do about them: a name found in .env gets this message instead of the general one. */
export const RETIRED_SETTINGS: Readonly<Record<string, string>> = {
  ALLOW_CLOUD_FILES: "was removed: file tools now work with every model, local or remote, and the start says where the model runs.",
};

const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;
const list = (values: readonly string[]) => values.map((v) => `"${v}"`).join(values.length > 2 ? ", " : " or ").replace(/, ("[^"]*")$/, " or $1");

export class SettingsReader {
  readonly settings: SettingInfo[] = [];
  private readonly errors: string[] = [];
  private readonly names = new Set<string>();

  constructor(
    private readonly env: Readonly<Record<string, string | undefined>>,
    private readonly dotenv: Readonly<Record<string, string | undefined>> = {},
  ) {}

  private raw(name: string): { text?: string; source: Source } {
    this.names.add(name);
    const e = this.env[name]?.trim();
    if (e) return { text: e, source: "environment" };
    const d = this.dotenv[name]?.trim();
    if (d) return { text: d, source: ".env" };
    return { source: "default" };
  }

  private take<T>(name: string, opts: Options, parse: (text: string) => T | undefined, expected: string, fallback: T, format: (v: T) => string = String): T {
    const { text, source } = this.raw(name);
    let value = fallback;
    if (text !== undefined) {
      const parsed = parse(text);
      if (parsed === undefined) this.errors.push(`${name} must be ${expected} (got "${text}"${source === ".env" ? " in .env" : ""}).`);
      else value = parsed;
    }
    const shown = opts.secret ? (text ? "set" : "not set") : value === undefined ? "(not set)" : opts.show ? opts.show(String(value)) : format(value);
    this.settings.push({ name, shown, source, category: opts.category ?? "setting" });
    return value;
  }

  onOff<D extends boolean | undefined>(name: string, fallback: D, opts: Options = {}): boolean | D {
    return this.take<boolean | D>(name, opts, (t) => ({ on: true, "1": true, off: false, "0": false })[t.toLowerCase()], "on or off (or 1 or 0)", fallback, (v) => (v ? "on" : "off"));
  }

  choice<T extends string, D extends T | undefined>(name: string, values: readonly T[], fallback: D, opts: Options = {}): T | D {
    return this.take<T | D>(name, opts, (t) => values.find((v) => v === t.toLowerCase()), list(values), fallback);
  }

  int<D extends number | undefined>(name: string, min: number, max: number, fallback: D, opts: Options = {}): number | D {
    return this.take<number | D>(name, opts, (t) => (/^\d+$/.test(t) && Number(t) >= min && Number(t) <= max ? Number(t) : undefined), `a whole number from ${min} to ${max}`, fallback);
  }

  num<D extends number | undefined>(name: string, min: number, max: number, fallback: D, opts: Options = {}): number | D {
    return this.take<number | D>(name, opts, (t) => (PLAIN_NUMBER.test(t) && Number(t) >= min && Number(t) <= max ? Number(t) : undefined), `a number from ${min} to ${max}`, fallback);
  }

  text(name: string, fallback: string, opts: Options = {}): string {
    return this.take(name, opts, (t) => t, "text", fallback);
  }

  /** True when a variable that must never be used is set (even to spaces), in the environment or in .env. It is not a setting and is never shown. */
  isSet(name: string): boolean {
    this.names.add(name);
    return !!this.env[name] || !!this.dotenv[name];
  }

  /** A value given on the command line (--workspace) wins over what was read: the record says so. */
  override(name: string, shown: string): void {
    const s = this.settings.find((x) => x.name === name);
    if (s) Object.assign(s, { shown, source: "command line" as const });
  }

  /** Throws one error naming every bad value and every key in .env that nothing read. */
  done(): void {
    const unknown = Object.keys(this.dotenv).filter((k) => !this.names.has(k));
    const all = [...this.errors, ...unknown.map((k) => (k in RETIRED_SETTINGS ? `${k} in .env ${RETIRED_SETTINGS[k]} Delete that line from .env.` : `${k} in .env is not a HarFinX setting (see .env.example for the settings).`))];
    if (all.length === 1) throw new Error(all[0]);
    if (all.length > 1) throw new Error(`${all.length} settings are wrong:\n  ${all.join("\n  ")}`);
  }
}

/** One value read on its own (the parsers kept for callers that read a single setting). */
export function readOne<T>(read: (r: SettingsReader) => T, env: Record<string, string | undefined>): T {
  const r = new SettingsReader(env);
  const value = read(r);
  r.done();
  return value;
}

/** The lines of /settings: each setting with its value, where it came from and what kind it is. */
export function settingsListing(settings: readonly SettingInfo[]): string[] {
  const width = Math.max(...settings.map((s) => s.name.length));
  return [
    "Settings at start (from the environment, else .env, else the default; see .env.example). /model and /context change the model and the memory level for this session only:",
    ...settings.map((s) => `  ${s.name.padEnd(width)}  ${s.shown}  (${s.source}${s.category === "setting" ? "" : `, ${s.category}`})`),
  ];
}
