/**
 * @twin/sdk — 极简 semver 范围校验（零依赖）
 * 支持：'1.2.3' 精确 | '^1.0.0' | '~1.2.0' | '>=0.165.0 <0.175.0' 空格区间 | '*'
 */

function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || '' };
}

function cmp(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre === b.pre) return 0;
  if (a.pre === '') return 1; // 正式版 > 预发布
  if (b.pre === '') return -1;
  return a.pre < b.pre ? -1 : 1;
}

function satisfiesSingle(version, range) {
  const r = range.trim();
  if (r === '' || r === '*') return true;
  const v = parse(version);
  if (!v) return false;

  if (r.startsWith('^')) {
    const base = parse(r.slice(1));
    if (!base) return false;
    if (cmp(v, base) < 0) return false;
    if (base.major > 0) return v.major === base.major;
    if (base.minor > 0) return v.major === 0 && v.minor === base.minor;
    return v.major === 0 && v.minor === 0 && v.patch === base.patch;
  }

  if (r.startsWith('~')) {
    const base = parse(r.slice(1));
    if (!base) return false;
    if (cmp(v, base) < 0) return false;
    return v.major === base.major && v.minor === base.minor;
  }

  const opMatch = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(r);
  if (!opMatch) return false;
  const op = opMatch[1] || '=';
  const target = parse(opMatch[2]);
  if (!target) return false;
  const c = cmp(v, target);
  switch (op) {
    case '>=': return c >= 0;
    case '<=': return c <= 0;
    case '>': return c > 0;
    case '<': return c < 0;
    case '=': return c === 0;
    default: return false;
  }
}

/**
 * @param {string} version 实际版本，如 '0.170.0'
 * @param {string} range 范围声明，如 '>=0.165.0 <0.175.0'
 */
export function satisfies(version, range) {
  const ranges = String(range).trim().split(/\s+/).filter(Boolean);
  if (ranges.length === 0) return true;
  return ranges.every((r) => satisfiesSingle(version, r));
}

/** 版本兼容检查，返回 { ok, reasons[] } */
export function checkCompatibility(compat, actual) {
  const reasons = [];
  if (!compat || typeof compat !== 'object') {
    return { ok: false, reasons: ['meta.engineCompatibility missing'] };
  }
  if (compat.sdk && actual.sdk && !satisfies(actual.sdk, compat.sdk)) {
    reasons.push(`sdk: need ${compat.sdk}, runtime is ${actual.sdk}`);
  }
  if (compat.three && actual.three && !satisfies(actual.three, compat.three)) {
    reasons.push(`three: need ${compat.three}, runtime is ${actual.three}`);
  }
  return { ok: reasons.length === 0, reasons };
}
