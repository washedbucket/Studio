// The spreadsheet formula language: A1 references, ranges, other sheets (Sheet2!A1), arithmetic, comparisons, text
// joining with &, and the everyday functions. Errors read like Excel's (#DIV/0!, #NAME?, #REF!, #VALUE!, #CYCLE!).

export class FormulaError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new FormulaError(code); };

export const colName = (c) => { let s = ""; c += 1; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
export const colIndex = (s) => { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
export const addr = (r, c) => colName(c) + (r + 1);
export function parseAddr(a) {
  const m = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(a);
  return m ? { r: +m[2] - 1, c: colIndex(m[1]) } : null;
}

function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"') { let j = i + 1, s = ""; while (j < src.length) { if (src[j] === '"') { if (src[j + 1] === '"') { s += '"'; j += 2; continue; } break; } s += src[j++]; } out.push({ t: "str", v: s }); i = j + 1; continue; }
    const num = /^\d+(\.\d+)?([eE][+-]?\d+)?%?/.exec(src.slice(i));
    if (num) { out.push({ t: "num", v: num[0].endsWith("%") ? parseFloat(num[0]) / 100 : parseFloat(num[0]) }); i += num[0].length; continue; }
    const ref = /^((?:'[^']+'|[A-Za-z_][\w.]*)!)?\$?[A-Za-z]{1,3}\$?\d{1,7}(:\$?[A-Za-z]{1,3}\$?\d{1,7})?/.exec(src.slice(i));
    if (ref && !/^[A-Za-z_][\w.]*\(/.test(src.slice(i))) { out.push({ t: "ref", v: ref[0] }); i += ref[0].length; continue; }
    const id = /^[A-Za-z_][\w.]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0].toUpperCase() }); i += id[0].length; continue; }
    const op = /^(<=|>=|<>|[-+*/^&=<>(),:;])/.exec(src.slice(i));
    if (op) { out.push({ t: "op", v: op[0] === ";" ? "," : op[0] }); i += op[0].length; continue; }
    fail("#NAME?");
  }
  return out;
}

// Parses a formula (without the leading =) into a tree.
export function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p], next = () => toks[p++];
  const expect = (v) => { const t = next(); if (!t || t.v !== v) fail("#NAME?"); };
  const binary = (sub, ops) => () => { let left = sub(); while (peek() && peek().t === "op" && ops.includes(peek().v)) { const op = next().v; left = { k: "bin", op, a: left, b: sub() }; } return left; };
  const primary = () => {
    const t = next();
    if (!t) fail("#NAME?");
    if (t.t === "num") return { k: "num", v: t.v };
    if (t.t === "str") return { k: "str", v: t.v };
    if (t.t === "ref") return { k: "ref", v: t.v };
    if (t.t === "op" && t.v === "(") { const e = compare(); expect(")"); return e; }
    if (t.t === "op" && (t.v === "-" || t.v === "+")) { const e = power(); return t.v === "-" ? { k: "neg", a: e } : e; }
    if (t.t === "id") {
      if (t.v === "TRUE" || t.v === "FALSE") return { k: "bool", v: t.v === "TRUE" };
      expect("(");
      const args = [];
      if (!(peek() && peek().v === ")")) { do { args.push(compare()); } while (peek() && peek().v === "," && next()); }
      expect(")");
      return { k: "call", f: t.v, args };
    }
    fail("#NAME?");
  };
  const power = binary(primary, ["^"]);
  const mul = binary(power, ["*", "/"]);
  const add = binary(mul, ["+", "-"]);
  const join = binary(add, ["&"]);
  const compare = binary(join, ["=", "<>", "<", ">", "<=", ">="]);
  const tree = compare();
  if (p < toks.length) fail("#NAME?");
  return tree;
}

const num = (v) => {
  if (v instanceof FormulaError) throw v;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v === "" || v == null) return 0;
  const n = Number(v);
  if (Number.isNaN(n)) fail("#VALUE!");
  return n;
};
const str = (v) => (v == null ? "" : typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : String(v));
const flat = (args) => args.flatMap((a) => (Array.isArray(a) ? a.flat() : [a]));
const nums = (args) => flat(args).filter((v) => typeof v === "number" || (typeof v === "string" && v !== "" && !Number.isNaN(Number(v)))).map(Number);
function criterion(c) {
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/.exec(str(c));
  const op = m[1] || "=", target = m[2], n = Number(target);
  return (v) => {
    const a = typeof v === "number" || (v !== "" && !Number.isNaN(Number(v))) ? Number(v) : str(v).toLowerCase();
    const b = target !== "" && !Number.isNaN(n) ? n : target.toLowerCase();
    return { "=": a === b, "<>": a !== b, "<": a < b, ">": a > b, "<=": a <= b, ">=": a >= b }[op];
  };
}

const FUNCS = {
  SUM: (a) => nums(a).reduce((s, x) => s + x, 0),
  PRODUCT: (a) => nums(a).reduce((s, x) => s * x, 1),
  AVERAGE: (a) => { const n = nums(a); if (!n.length) fail("#DIV/0!"); return n.reduce((s, x) => s + x, 0) / n.length; },
  MEDIAN: (a) => { const n = nums(a).sort((x, y) => x - y); if (!n.length) fail("#NUM!"); const m = n.length >> 1; return n.length % 2 ? n[m] : (n[m - 1] + n[m]) / 2; },
  MIN: (a) => { const n = nums(a); return n.length ? Math.min(...n) : 0; },
  MAX: (a) => { const n = nums(a); return n.length ? Math.max(...n) : 0; },
  COUNT: (a) => nums(a).length,
  COUNTA: (a) => flat(a).filter((v) => v !== "" && v != null).length,
  COUNTBLANK: (a) => flat(a).filter((v) => v === "" || v == null).length,
  ABS: ([x]) => Math.abs(num(x)),
  SQRT: ([x]) => { const n = num(x); if (n < 0) fail("#NUM!"); return Math.sqrt(n); },
  POWER: ([x, y]) => Math.pow(num(x), num(y)),
  MOD: ([x, y]) => { const d = num(y); if (!d) fail("#DIV/0!"); const n = num(x); return n - d * Math.floor(n / d); },
  INT: ([x]) => Math.floor(num(x)),
  ROUND: ([x, d]) => { const f = 10 ** num(d || 0); return Math.round(num(x) * f) / f; },
  ROUNDUP: ([x, d]) => { const f = 10 ** num(d || 0), n = num(x); return (n < 0 ? -Math.ceil(-n * f) : Math.ceil(n * f)) / f; },
  ROUNDDOWN: ([x, d]) => { const f = 10 ** num(d || 0); return Math.trunc(num(x) * f) / f; },
  PI: () => Math.PI,
  RAND: () => Math.random(),
  IF: ([c, a, b]) => (num(c) ? a : b === undefined ? false : b),
  IFERROR: ([v, alt]) => (v instanceof FormulaError ? alt : v),
  AND: (a) => flat(a).every((v) => num(v)),
  OR: (a) => flat(a).some((v) => num(v)),
  NOT: ([v]) => !num(v),
  LEN: ([s]) => str(s).length,
  UPPER: ([s]) => str(s).toUpperCase(),
  LOWER: ([s]) => str(s).toLowerCase(),
  TRIM: ([s]) => str(s).trim().replace(/\s+/g, " "),
  LEFT: ([s, n]) => str(s).slice(0, n === undefined ? 1 : num(n)),
  RIGHT: ([s, n]) => { const t = str(s), k = n === undefined ? 1 : num(n); return k ? t.slice(-k) : ""; },
  MID: ([s, a, n]) => str(s).substr(num(a) - 1, num(n)),
  CONCAT: (a) => flat(a).map(str).join(""),
  CONCATENATE: (a) => flat(a).map(str).join(""),
  TODAY: () => Math.floor(Date.now() / 86400000) + 25569,
  NOW: () => Date.now() / 86400000 + 25569,
  SUMIF: ([range, c, sum]) => { const r = flat([range]), s = sum ? flat([sum]) : r, ok = criterion(c); return r.reduce((t, v, i) => (ok(v) ? t + num(s[i] || 0) : t), 0); },
  COUNTIF: ([range, c]) => { const ok = criterion(c); return flat([range]).filter(ok).length; },
  AVERAGEIF: ([range, c, sum]) => { const r = flat([range]), s = sum ? flat([sum]) : r, ok = criterion(c); const hit = r.map((v, i) => (ok(v) ? num(s[i] || 0) : null)).filter((x) => x !== null); if (!hit.length) fail("#DIV/0!"); return hit.reduce((a, b) => a + b, 0) / hit.length; },
  VLOOKUP: ([key, table, col, approx]) => {
    if (!Array.isArray(table)) fail("#REF!");
    const k = num(col) - 1;
    const exact = approx !== undefined && !num(approx);
    let best = null;
    for (const row of table) {
      const v = row[0];
      if (str(v).toLowerCase() === str(key).toLowerCase()) return row[k] ?? fail("#REF!");
      if (!exact && typeof v === "number" && typeof key === "number" && v <= key) best = row;
    }
    if (best) return best[k];
    fail("#N/A");
  },
  INDEX: ([table, r, c]) => { if (!Array.isArray(table)) return table; const row = table[num(r) - 1]; if (!row) fail("#REF!"); const v = row[(c === undefined ? 1 : num(c)) - 1]; if (v === undefined) fail("#REF!"); return v; },
  MATCH: ([key, range]) => { const list = flat([range]); const i = list.findIndex((v) => str(v).toLowerCase() === str(key).toLowerCase()); if (i < 0) fail("#N/A"); return i + 1; },
};
export const FUNCTION_NAMES = Object.keys(FUNCS);

// Evaluates a tree. `ref(text)` returns a value for a cell and a 2D array for a range.
export function evaluate(tree, ref) {
  const ev = (n) => {
    switch (n.k) {
      case "num": case "str": case "bool": return n.v;
      case "ref": return ref(n.v);
      case "neg": return -num(ev(n.a));
      case "call": {
        const f = FUNCS[n.f];
        if (!f) fail("#NAME?");
        if (n.f === "IF") return num(ev(n.args[0])) ? (n.args[1] ? ev(n.args[1]) : true) : n.args[2] ? ev(n.args[2]) : false;
        const lazy = n.f === "IFERROR";
        const args = n.args.map((a) => { if (!lazy) return ev(a); try { return ev(a); } catch (e) { if (e instanceof FormulaError) return e; throw e; } });
        return f(args);
      }
      case "bin": {
        const a = ev(n.a), b = ev(n.b);
        if (a instanceof FormulaError) throw a;
        if (b instanceof FormulaError) throw b;
        switch (n.op) {
          case "+": return num(a) + num(b);
          case "-": return num(a) - num(b);
          case "*": return num(a) * num(b);
          case "/": { const d = num(b); if (!d) fail("#DIV/0!"); return num(a) / d; }
          case "^": return Math.pow(num(a), num(b));
          case "&": return str(a) + str(b);
          default: {
            const x = typeof a === "number" || typeof b === "number" ? num(a) : str(a).toLowerCase();
            const y = typeof a === "number" || typeof b === "number" ? num(b) : str(b).toLowerCase();
            return { "=": x === y, "<>": x !== y, "<": x < y, ">": x > y, "<=": x <= y, ">=": x >= y }[n.op];
          }
        }
      }
    }
    fail("#VALUE!");
  };
  const v = ev(tree);
  return Array.isArray(v) ? v[0] && v[0][0] : v;
}

// Moves the relative references in a formula by (dr, dc), as copying or filling does.
export function shift(formula, dr, dc) {
  return formula.replace(/("[^"]*")|((?:'[^']+'|[A-Za-z_][\w.]*)!)?(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?![\w(])/g, (m, s, sheet, ca, col, ra, row) => {
    if (s) return s;
    if (/^[A-Za-z_][\w.]*$/.test(col + row) && FUNCTION_NAMES.includes((col + row).toUpperCase())) return m;
    const c = ca ? colIndex(col) : colIndex(col) + dc, r = ra ? +row - 1 : +row - 1 + dr;
    if (c < 0 || r < 0) return "#REF!";
    return (sheet || "") + ca + colName(c) + ra + (r + 1);
  });
}
