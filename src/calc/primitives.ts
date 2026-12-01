// The calculator's code-defined functions: the 8 primitives (variadic or special arithmetic) and `power`. Every other
// function is an entry in formulas.json (see formulas.ts). A primitive cannot be turned off or redefined by that file.
import { CalcError, D, checkFinite, roundHalfAway, type Num } from "./num.ts";

export interface Vector {
  args: string[]; // decimal strings
  expect: string; // result rounded to 12 significant digits, plain notation
}
export interface FnSpec {
  name: string;
  category: string;
  sig: string;
  definition: string;
  minArgs: number;
  maxArgs: number;
  run: (a: Num[]) => Num;
  vectors: Vector[];
  /** A function from formulas.json: its expression (shown in full in the references) and the defaults of its optional parameters. */
  expr?: string;
  defaultsNote?: string;
  /** The `positive` checks of a formula: each must be greater than zero. */
  positive?: string[];
  /** It has an optional `days` parameter (a day-count function). */
  hasDays?: boolean;
}

const one = (a: Num[]) => a[0];

export const PERIOD_DAYS_MIN = 1;
export const PERIOD_DAYS_MAX = 371; // a 53-week year (53 x 7 days)

export function power(base: Num, exp: Num): Num {
  if (exp.abs().gt(1000)) throw new CalcError("power: |exponent| is limited to 1000");
  if (base.isZero() && exp.lt(0)) throw new CalcError("power: zero to a negative power");
  if (base.lt(0) && !exp.isInteger()) throw new CalcError("power: a negative base needs an integer exponent");
  return checkFinite(base.pow(exp), "power");
}

export const PRIMITIVES: FnSpec[] = [
  {
    name: "sum", category: "core", sig: "sum(a, b, ...)", definition: "a + b + ...", minArgs: 1, maxArgs: 50,
    run: (a) => a.reduce((s, x) => s.plus(x), new D(0)),
    vectors: [{ args: ["1", "2", "3"], expect: "6" }, { args: ["0.1", "0.2"], expect: "0.3" }],
  },
  {
    name: "avg", category: "core", sig: "avg(a, b, ...)", definition: "arithmetic mean: (a + b + ...) / count", minArgs: 1, maxArgs: 50,
    run: (a) => a.reduce((s, x) => s.plus(x), new D(0)).div(a.length),
    vectors: [{ args: ["1", "2", "3", "4"], expect: "2.5" }, { args: ["11.5", "4.5"], expect: "8" }],
  },
  {
    name: "min", category: "core", sig: "min(a, b, ...)", definition: "smallest argument", minArgs: 1, maxArgs: 50,
    run: (a) => D.min(...a),
    vectors: [{ args: ["3", "1", "2"], expect: "1" }, { args: ["-1", "-5"], expect: "-5" }],
  },
  {
    name: "max", category: "core", sig: "max(a, b, ...)", definition: "largest argument", minArgs: 1, maxArgs: 50,
    run: (a) => D.max(...a),
    vectors: [{ args: ["3", "1", "2"], expect: "3" }, { args: ["-1", "-5"], expect: "-1" }],
  },
  {
    name: "abs", category: "core", sig: "abs(x)", definition: "absolute value", minArgs: 1, maxArgs: 1,
    run: (a) => one(a).abs(),
    vectors: [{ args: ["-5"], expect: "5" }, { args: ["2.5"], expect: "2.5" }],
  },
  {
    name: "round", category: "core", sig: "round(x, dp)", definition: "round x to dp decimal places, ties away from zero (2.5 -> 3, -2.5 -> -3); dp is an integer 0-12", minArgs: 2, maxArgs: 2,
    run: (a) => {
      const dp = a[1].toNumber();
      if (!Number.isInteger(dp) || dp < 0 || dp > 12) throw new CalcError("round: dp must be an integer from 0 to 12");
      return roundHalfAway(a[0], dp);
    },
    vectors: [
      { args: ["2.675", "2"], expect: "2.68" }, { args: ["-2.5", "0"], expect: "-3" },
      { args: ["2.5", "0"], expect: "3" }, { args: ["1.005", "2"], expect: "1.01" },
    ],
  },
  {
    name: "sqrt", category: "core", sig: "sqrt(x)", definition: "square root, x >= 0", minArgs: 1, maxArgs: 1,
    run: (a) => {
      if (one(a).lt(0)) throw new CalcError("sqrt: x is negative");
      return one(a).sqrt();
    },
    vectors: [{ args: ["16"], expect: "4" }, { args: ["2"], expect: "1.41421356237" }],
  },
  {
    name: "pow", category: "core", sig: "pow(x, y)", definition: "x raised to the power y (same as x ^ y); a negative x needs an integer y; |y| <= 1000", minArgs: 2, maxArgs: 2,
    run: (a) => power(a[0], a[1]),
    vectors: [{ args: ["2", "10"], expect: "1024" }, { args: ["1.05", "2"], expect: "1.1025" }, { args: ["9", "0.5"], expect: "3" }],
  },
];
