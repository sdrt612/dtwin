/**
 * 遥测接入 —— 逻辑服务侧
 *
 * 采集网关上报 telemetry.report 后，由这里：
 *   1. 写入权威状态
 *   2. 做业务裁决（越限判定、质量降级）
 *   3. 下发标准指令（走原有链路，孪生设备插件零改动）
 *
 * ── 设计约束 ──────────────────────────────────────────────────────
 *   · 纯函数风格：handleTelemetry(state, env, io) → { cmds, trace }
 *     不依赖 WebSocket / DOM，可直接用 JSON 序列断言
 *   · 不依赖 Three.js
 *   · 不 import '@twin/sdk'——那是浏览器 Import Maps 提供的，Node 端不可解析。
 *     逻辑服务必须无头，所以这里用相对路径引入协议常量。
 *   · 采集网关不做裁决，所有规则集中在这里
 */

import { MsgType, TelemetryQuality } from '../../packages/sdk/src/protocol.js';

/** 设备的质量/陈旧元字段（与插件声明的 states 字段分开存放） */
export const TELEMETRY_META = ['quality', 'sampledAt', 'lastSeen', 'stale'];

/**
 * 处理一条遥测上报。
 *
 * @param {object} state 权威状态（会被就地修改）
 * @param {object} env telemetry.report 信封
 * @param {object} io { nextSeq, nextCmdId }
 * @param {object} [opts] { rules: 越限规则, now: 覆盖当前时间（测试用） }
 * @returns {{cmds: object[], trace: object[]}}
 */
export function handleTelemetry(state, env, io, opts = {}) {
  const cmds = [];
  const trace = [];
  const p = env.payload || {};
  const now = opts.now ?? Date.now();

  const push = (type, target, payload) => {
    cmds.push({
      type,
      source: 'logic',
      target,
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload,
      timestamp: now
    });
  };
  const mark = (nodeId, status, extra = {}) => trace.push({ nodeId, status, ...extra });

  const dev = state.devices?.[p.deviceId];
  if (!dev) {
    mark('telemetry:unknown-device', 'skipped', { deviceId: p.deviceId });
    return { cmds, trace };
  }

  const readings = p.readings || {};
  const quality = p.quality || TelemetryQuality.GOOD;

  // ── 1. 写入权威状态 ────────────────────────────────────────────
  const changed = [];
  for (const [k, v] of Object.entries(readings)) {
    if (!(k in dev)) {
      mark('telemetry:unknown-field', 'skipped', { deviceId: p.deviceId, field: k });
      continue;
    }
    if (dev[k] !== v) {
      dev[k] = v;
      changed.push(k);
    }
  }

  // 元字段：质量与时间戳不进插件的 states，但要记录用于陈旧检测
  dev.quality = quality;
  dev.sampledAt = p.sampledAt || now;
  dev.lastSeen = now;
  dev.stale = false;

  // ── 2. 业务裁决：质量降级 ──────────────────────────────────────
  if (quality === TelemetryQuality.BAD) {
    // 采集失败：设备进入告警态，孪生体应置灰而非显示旧值
    if (dev.alarm !== 'fault') {
      dev.alarm = 'fault';
      changed.push('alarm');
    }
    mark('rule:telemetry-bad', 'fired', { deviceId: p.deviceId, error: p.error || '采集失败' });
  } else if (quality === TelemetryQuality.UNCERTAIN) {
    if (dev.alarm === 'normal') {
      dev.alarm = 'warn';
      changed.push('alarm');
    }
    mark('rule:telemetry-uncertain', 'fired', {
      deviceId: p.deviceId,
      issues: p.issues || []
    });
  }

  // ── 3. 业务裁决：越限判定 ──────────────────────────────────────
  const rules = opts.rules || [];
  for (const rule of rules) {
    if (rule.deviceId && rule.deviceId !== p.deviceId) continue;
    const v = dev[rule.field];
    if (typeof v !== 'number') continue;

    let hit = false;
    if (rule.op === 'gt') hit = v > rule.value;
    else if (rule.op === 'gte') hit = v >= rule.value;
    else if (rule.op === 'lt') hit = v < rule.value;
    else if (rule.op === 'lte') hit = v <= rule.value;

    if (hit && rule.setAlarm && dev.alarm !== rule.setAlarm) {
      dev.alarm = rule.setAlarm;
      changed.push('alarm');
      mark(`rule:${rule.name || rule.field}`, 'fired', {
        deviceId: p.deviceId,
        field: rule.field,
        value: v,
        threshold: rule.value
      });
    }
  }

  // ── 4. 下发标准指令 ────────────────────────────────────────────
  // 采集网关只上报数据，具体用哪个 action 由设备插件的 meta 决定。
  // 优先用设备声明的「遥测写入」动作；没有则退化为 setState。
  if (changed.length === 0) {
    mark('telemetry:no-change', 'skipped', { deviceId: p.deviceId });
    return { cmds, trace };
  }

  const telemetryAction = opts.telemetryAction || 'setReading';
  const usesTelemetryAction = opts.deviceActions?.[p.deviceId]?.includes(telemetryAction);

  if (usesTelemetryAction) {
    // 只下发该 action 声明的参数（避免把设备不认识的状态塞进去）
    const params = {};
    for (const [k, v] of Object.entries(readings)) {
      params[k] = v;
    }
    if (changed.includes('alarm')) params.alarm = dev.alarm;
    push(MsgType.DEVICE_EXEC, `device:${p.deviceId}`, {
      deviceId: p.deviceId,
      action: telemetryAction,
      params,
      instant: false
    });
  } else {
    // 兜底：整状态下发（设备插件会按 meta.states 过滤未知字段）
    push(MsgType.DEVICE_SET_STATE, `device:${p.deviceId}`, {
      deviceId: p.deviceId,
      states: pickStates(dev),
      instant: false
    });
  }

  mark('telemetry:applied', 'applied', {
    deviceId: p.deviceId,
    fields: changed,
    quality
  });

  return { cmds, trace };
}

/**
 * 陈旧检测：超过 staleMs 未收到上报的设备标记为 stale。
 * 由逻辑服务定时调用（看门狗）。
 *
 * @param {object} state 权威状态（会被就地修改）
 * @param {object} io { nextSeq, nextCmdId }
 * @param {object} [opts] { staleMs, now, deviceIds }
 * @returns {{cmds: object[], trace: object[]}}
 */
export function detectStale(state, io, opts = {}) {
  const cmds = [];
  const trace = [];
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? 5000;
  const mark = (nodeId, status, extra = {}) => trace.push({ nodeId, status, ...extra });

  for (const [deviceId, dev] of Object.entries(state.devices || {})) {
    // 只检查有遥测来源的设备
    if (!dev.lastSeen) continue;
    if (opts.deviceIds && !opts.deviceIds.includes(deviceId)) continue;

    const age = now - dev.lastSeen;
    if (age <= staleMs) continue;
    if (dev.stale === true) continue; // 已标记过，不重复下发

    dev.stale = true;
    dev.quality = TelemetryQuality.STALE;
    if (dev.alarm !== 'warn') dev.alarm = 'warn';

    cmds.push({
      type: MsgType.DEVICE_EXEC,
      source: 'logic',
      target: `device:${deviceId}`,
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: {
        deviceId,
        action: 'setAlarm',
        params: { level: 'warn' },
        instant: false
      },
      timestamp: now
    });

    mark('watchdog:stale', 'fired', { deviceId, ageMs: age, thresholdMs: staleMs });
  }

  return { cmds, trace };
}

/** 剔除遥测元字段，只保留插件声明的状态字段 */
export function pickStates(dev) {
  const out = {};
  for (const [k, v] of Object.entries(dev)) {
    if (TELEMETRY_META.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * 从设备插件 meta 里提取「遥测写入」动作名。
 * 约定：动作 id 为 setReading / setTelemetry / updateReading 之一。
 */
export function resolveTelemetryAction(meta) {
  const actions = meta?.capabilities?.actions || [];
  const candidates = ['setReading', 'setTelemetry', 'updateReading'];
  for (const c of candidates) {
    if (actions.some((a) => a.id === c)) return c;
  }
  return null;
}
