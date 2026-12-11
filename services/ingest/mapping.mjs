/**
 * 点位映射表 —— 现场点表 → 孪生设备字段
 *
 * 现场点表（PLC 寄存器地址 / OPC UA NodeId / MQTT topic）与孪生设备的字段名
 * 通常完全不同，映射表负责这个翻译。
 *
 * ── 映射配置示例 ──────────────────────────────────────────────────
 * {
 *   "deviceId": "th_01",              // 孪生设备 id（manifest 里的 id）
 *   "driver": "modbus-tcp-01",        // 用哪个驱动采集
 *   "points": {
 *     "temperature": { "point": "40001", "scale": 0.1, "offset": 0, "unit": "℃" },
 *     "humidity":    { "point": "40002", "scale": 0.1, "offset": 0, "unit": "%RH" }
 *   }
 * }
 *
 * ── 字段说明 ──────────────────────────────────────────────────────
 *   point    驱动内部的点位标识（寄存器地址 / NodeId / topic）
 *   scale    线性缩放：孪生值 = 原始值 × scale + offset
 *   offset   线性偏移
 *   unit     单位（仅用于校验与调试展示）
 *   range    可选 [min, max]；超出则把 quality 降为 uncertain
 *   type     可选 'number' | 'boolean' | 'string'（默认按值推断）
 *
 * ── 动作映射（反向控制，可选）──────────────────────────────────
 *   "actions": {
 *     "setBreaker": { "point": "40101", "valueMap": { "true": 1, "false": 0 } }
 *   }
 */

/**
 * 归一化一条映射配置，做结构校验并填充默认值。
 * @param {object} raw 原始映射配置
 * @returns {{ok: boolean, error?: string, mapping?: object}}
 */
export function normalizeMapping(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: '映射配置不是对象' };
  }
  if (!raw.deviceId || typeof raw.deviceId !== 'string') {
    return { ok: false, error: '映射配置缺少 deviceId' };
  }
  if (!raw.driver || typeof raw.driver !== 'string') {
    return { ok: false, error: `设备 ${raw.deviceId} 的映射缺少 driver` };
  }
  if (!raw.points || typeof raw.points !== 'object' || Object.keys(raw.points).length === 0) {
    return { ok: false, error: `设备 ${raw.deviceId} 的映射缺少 points` };
  }

  const points = {};
  for (const [field, spec] of Object.entries(raw.points)) {
    const p = typeof spec === 'string' ? { point: spec } : spec;
    if (!p?.point) {
      return { ok: false, error: `设备 ${raw.deviceId} 字段 ${field} 缺少 point` };
    }
    const scale = p.scale === undefined ? 1 : Number(p.scale);
    const offset = p.offset === undefined ? 0 : Number(p.offset);
    if (!Number.isFinite(scale) || !Number.isFinite(offset)) {
      return { ok: false, error: `设备 ${raw.deviceId} 字段 ${field} 的 scale/offset 不是有限数` };
    }
    let range = null;
    if (p.range) {
      if (!Array.isArray(p.range) || p.range.length !== 2 || p.range[0] >= p.range[1]) {
        return { ok: false, error: `设备 ${raw.deviceId} 字段 ${field} 的 range 必须是 [min, max] 且 min < max` };
      }
      range = [Number(p.range[0]), Number(p.range[1])];
    }
    points[field] = {
      point: String(p.point),
      scale,
      offset,
      unit: p.unit || null,
      range,
      type: p.type || null
    };
  }

  const actions = {};
  for (const [actionId, spec] of Object.entries(raw.actions || {})) {
    if (!spec?.point) {
      return { ok: false, error: `设备 ${raw.deviceId} 动作 ${actionId} 缺少 point` };
    }
    actions[actionId] = {
      point: String(spec.point),
      valueMap: spec.valueMap || null
    };
  }

  return {
    ok: true,
    mapping: {
      deviceId: raw.deviceId,
      driver: raw.driver,
      points,
      actions
    }
  };
}

/**
 * 把驱动读到的原始值翻译成孪生设备字段。
 *
 * @param {object} mapping 归一化后的映射
 * @param {object} rawValues 驱动返回的原始值 { pointId: value }
 * @returns {{ readings: object, quality: string, issues: string[] }}
 */
export function applyMapping(mapping, rawValues) {
  const readings = {};
  const issues = [];
  let quality = 'good';

  for (const [field, spec] of Object.entries(mapping.points)) {
    const raw = rawValues[spec.point];
    if (raw === undefined || raw === null) {
      issues.push(`字段 ${field}：点位 ${spec.point} 无数据`);
      quality = 'bad';
      continue;
    }

    let v = raw;

    // 数值期望判定：配置了换算或量程的字段必须拿到数值。
    // 注意：'abc' * 0.1 会静默得到 NaN 而不是报错，所以必须先判类型再换算；
    // 而非数值（如字符串）会跳过换算与下面的有限数校验，必须在这里显式拦截。
    const expectsNumber = spec.type === 'number'
      || spec.scale !== 1 || spec.offset !== 0 || spec.range !== null;
    if (expectsNumber && typeof v !== 'number') {
      issues.push(`字段 ${field}：期望数值但拿到 ${typeof v}（原始 ${JSON.stringify(raw)}）`);
      quality = 'bad';
      continue;
    }

    // 线性换算（仅对数值）
    if (typeof v === 'number' && (spec.scale !== 1 || spec.offset !== 0)) {
      v = v * spec.scale + spec.offset;
    }

    // 类型收敛
    if (spec.type === 'number') v = Number(v);
    else if (spec.type === 'boolean') v = Boolean(v) && v !== 0 && v !== '0';
    else if (spec.type === 'string') v = String(v);

    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        issues.push(`字段 ${field}：换算后非有限数（原始 ${raw}）`);
        quality = 'bad';
        continue;
      }
      // 量程校验：超出不报错，但把质量降级
      if (spec.range && (v < spec.range[0] || v > spec.range[1])) {
        issues.push(`字段 ${field}：${v} 超出量程 [${spec.range[0]}, ${spec.range[1]}]`);
        if (quality === 'good') quality = 'uncertain';
      }
      // 浮点噪声收敛：避免 24.600000000000001 这类值抖动
      v = Math.round(v * 1000) / 1000;
    }

    readings[field] = v;
  }

  return { readings, quality, issues };
}

/**
 * 反向映射：把孪生动作参数翻译成现场点位写入。
 * @param {object} mapping 归一化后的映射
 * @param {string} actionId 动作 id（如 'setBreaker'）
 * @param {object} params 动作参数
 * @returns {{ok: boolean, error?: string, writes?: Array<{point:string, value:any}>}}
 */
export function applyActionMapping(mapping, actionId, params) {
  const spec = mapping.actions?.[actionId];
  if (!spec) {
    return { ok: false, error: `设备 ${mapping.deviceId} 未映射动作 ${actionId}` };
  }

  const writes = [];
  for (const [k, v] of Object.entries(params || {})) {
    let out = v;
    if (spec.valueMap) {
      const mapped = spec.valueMap[String(v)];
      if (mapped === undefined) {
        return { ok: false, error: `动作 ${actionId} 参数 ${k}=${v} 不在 valueMap 中` };
      }
      out = mapped;
    }
    // 约定：多参数时点位名后缀参数名；单参数时直接用 point
    const point = Object.keys(params).length > 1 ? `${spec.point}.${k}` : spec.point;
    writes.push({ point, value: out });
  }

  return { ok: true, writes };
}

/**
 * 校验整份映射表。
 * @param {Array} rawMappings
 * @returns {{ok: boolean, errors: string[], mappings: object[]}}
 */
export function validateMappings(rawMappings) {
  const errors = [];
  const mappings = [];
  const seenDevices = new Set();

  if (!Array.isArray(rawMappings)) {
    return { ok: false, errors: ['映射表必须是数组'], mappings };
  }

  for (const [i, raw] of rawMappings.entries()) {
    const r = normalizeMapping(raw);
    if (!r.ok) {
      errors.push(`映射 #${i}：${r.error}`);
      continue;
    }
    if (seenDevices.has(r.mapping.deviceId)) {
      errors.push(`映射 #${i}：设备 ${r.mapping.deviceId} 重复`);
      continue;
    }
    seenDevices.add(r.mapping.deviceId);
    mappings.push(r.mapping);
  }

  return { ok: errors.length === 0, errors, mappings };
}

/** 列出映射表引用的全部驱动名（用于校验驱动是否已配置） */
export function requiredDrivers(mappings) {
  return [...new Set(mappings.map((m) => m.driver))];
}
