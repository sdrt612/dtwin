/**
 * 逻辑微服务（Logic Service）— 完全无头，不依赖 Three.js 与 DOM。
 *
 * MVP 联锁规则（实时监控模式）：
 *   R1  cab_01 主断路器分闸 → cab_01 失电 + cab_02 失电（下游断电）+ 房间切应急照明
 *   R2  cab_01 主断路器合闸 → cab_01 带电 + cab_02 带电 + 房间恢复常态照明
 *   R3  柜门打开时禁止合闸（联锁闭锁）
 *   R4  电压旋钮连续拖拽 → 实时设定母线电压；电压越限触发告警
 *   R5  cab_02 自身断路器分闸 → 仅自身失电，不影响 cab_01（上游不断）
 *
 * 权威职责：维护状态表、单调递增 seq、生成 cmdId、下发标准指令、断线重连快照。
 */

import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// 注意：逻辑服务是无头 Node 进程，不能 import '@twin/sdk'
// （那由浏览器 Import Maps 提供）。用相对路径引入协议常量。
import { MsgType } from '../../packages/sdk/src/protocol.js';
import { handleTelemetry, detectStale, resolveTelemetryAction } from './telemetry.mjs';

const PORT = Number(process.env.LOGIC_PORT || 38904);
const MODE = process.env.LOGIC_MODE || 'monitor'; // monitor | drill
const TRACE = process.env.LOGIC_TRACE !== '0';
/** 遥测接入开关（默认开启，无采集网关时不产生任何副作用） */
const TELEMETRY = process.env.LOGIC_TELEMETRY !== '0';
/** 陈旧判定阈值：超过此时间未收到上报即标记 stale */
const STALE_MS = Number(process.env.LOGIC_STALE_MS || 5000);

/**
 * 遥测越限规则（采集网关只上报数据，裁决集中在这里）
 * op: gt | gte | lt | lte；setAlarm: 命中后设置的告警等级
 */
const TELEMETRY_RULES = [
  { name: 'temperature-high', field: 'temperature', op: 'gt', value: 40, setAlarm: 'warn' },
  { name: 'temperature-low', field: 'temperature', op: 'lt', value: 0, setAlarm: 'warn' },
  { name: 'humidity-high', field: 'humidity', op: 'gt', value: 90, setAlarm: 'warn' },
  { name: 'voltage-high', field: 'voltage', op: 'gt', value: 11, setAlarm: 'warn' },
  { name: 'voltage-low', field: 'voltage', op: 'lt', value: 9, setAlarm: 'warn' }
];

/** 设备插件上报的能力清单：deviceId → actions[]（用于选择遥测写入动作） */
let deviceActions = {};

// ---------------------------------------------------------------------------
// 权威状态表
// ---------------------------------------------------------------------------
function initialState() {
  return {
    scene: { lighting: 'normal' },
    devices: {
      cab_01: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true },
      cab_02: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true }
    },
    // 跨设备连线状态（由逻辑服务统一裁决，Connector 插件只负责表现）
    connectors: {
      bus_01: { energized: true, flow: 'forward', alarm: 'normal' }
    }
  };
}

let state = initialState();
let seq = 0;
let cmdCounter = 0;

const nextSeq = () => ++seq;
const nextCmdId = () => `cmd_${(++cmdCounter).toString(36)}_${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// 规则引擎（确定性状态机；后续可替换为 flow.json 解释执行）
// ---------------------------------------------------------------------------
const VOLTAGE_WARN = 11.2;
const VOLTAGE_FAULT = 11.8;

/**
 * 处理交互事件，返回要下发的指令列表（纯函数式，便于无头测试）。
 * @param {object} state 权威状态（会被就地修改）
 * @param {object} env 交互事件信封
 * @param {object} io { nextSeq, nextCmdId }
 * @returns {{cmds: object[], trace: object[]}}
 */
export function handleInteract(state, env, io) {
  const cmds = [];
  const trace = [];
  const p = env.payload || {};
  const push = (type, target, payload, opts = {}) => {
    cmds.push({
      type,
      source: 'logic',
      target,
      cmdId: opts.cmdId || io.nextCmdId(),
      seq: opts.seq || io.nextSeq(),
      payload,
      timestamp: Date.now()
    });
  };
  const mark = (nodeId, status, extra = {}) => trace.push({ nodeId, status, ...extra });

  const dev = state.devices[p.deviceId];
  if (!dev) {
    mark('rule:unknown-device', 'skipped', { deviceId: p.deviceId });
    return { cmds, trace };
  }

  // ---- 点击：断路器 ----
  if (env.type === 'interact.click' && p.partId === 'breaker_main') {
    mark(`event:${p.deviceId}.breaker_main`, 'fired');
    const wantClosed = !dev.breakerClosed;

    // R3 联锁闭锁：柜门打开时禁止合闸
    if (wantClosed && dev.doorOpen) {
      mark('interlock:door-blocked', 'blocked');
      dev.alarm = 'warn';
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setAlarm', params: { level: 'warn' }, instant: false
      });
      return { cmds, trace };
    }

    dev.breakerClosed = wantClosed;
    mark('rule:breaker', wantClosed ? 'closed' : 'opened');

    push('device.exec', `device:${p.deviceId}`, {
      deviceId: p.deviceId,
      action: 'setBreaker',
      params: { closed: wantClosed },
      instant: false
    });

    if (p.deviceId === 'cab_01') {
      // R1 / R2：上游柜联动下游柜与房间照明
      const downstream = state.devices.cab_02;
      const energized = wantClosed;
      dev.energized = energized;
      downstream.energized = energized && downstream.breakerClosed;
      state.scene.lighting = energized ? 'normal' : 'emergency';

      mark('rule:downstream', energized ? 'energize' : 'de-energize');
      mark('rule:lighting', state.scene.lighting);

      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setEnergized', params: { energized }, instant: false
      });
      push('device.exec', 'device:cab_02', {
        deviceId: 'cab_02', action: 'setEnergized', params: { energized: downstream.energized }, instant: false
      });
      push('scene.exec', 'scene:power-room', {
        sceneId: 'power-room', action: 'setLighting', params: { mode: state.scene.lighting }, instant: false
      });

      // 母线连线跟随上下游带电状态
      const bus = state.connectors.bus_01;
      bus.energized = energized;
      bus.flow = energized ? 'forward' : 'stop';
      bus.alarm = energized ? 'normal' : 'fault';
      mark('rule:bus-flow', bus.flow);
      push('connector.exec', 'connector:bus_01', {
        connectorId: 'bus_01',
        action: 'setFlow',
        params: { ...bus },
        instant: false
      });

      if (!energized) {
        dev.alarm = 'fault';
        downstream.alarm = 'fault';
        push('device.exec', `device:${p.deviceId}`, {
          deviceId: p.deviceId, action: 'setAlarm', params: { level: 'fault' }, instant: false
        });
        push('device.exec', 'device:cab_02', {
          deviceId: 'cab_02', action: 'setAlarm', params: { level: 'fault' }, instant: false
        });
      } else {
        dev.alarm = 'normal';
        downstream.alarm = 'normal';
        push('device.exec', `device:${p.deviceId}`, {
          deviceId: p.deviceId, action: 'setAlarm', params: { level: 'normal' }, instant: false
        });
        push('device.exec', 'device:cab_02', {
          deviceId: 'cab_02', action: 'setAlarm', params: { level: 'normal' }, instant: false
        });
      }
    } else {
      // R5：下游柜自身分闸，不影响上游
      dev.energized = wantClosed && dev.energized;
      mark('rule:self-only', 'isolated');
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setEnergized', params: { energized: dev.energized }, instant: false
      });
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setAlarm', params: { level: dev.energized ? 'normal' : 'warn' }, instant: false
      });
      dev.alarm = dev.energized ? 'normal' : 'warn';

      // 母线：上游带电但下游断开 → 停流（无回路电流）
      const bus = state.connectors.bus_01;
      const upstream = state.devices.cab_01.energized;
      bus.energized = upstream && dev.energized;
      bus.flow = bus.energized ? 'forward' : 'stop';
      bus.alarm = bus.energized ? 'normal' : 'warn';
      mark('rule:bus-flow', bus.flow);
      push('connector.exec', 'connector:bus_01', {
        connectorId: 'bus_01',
        action: 'setFlow',
        params: { ...bus },
        instant: false
      });
    }
    return { cmds, trace };
  }

  // ---- 点击：柜门 ----
  if (env.type === 'interact.click' && p.partId === 'door_front') {
    mark(`event:${p.deviceId}.door_front`, 'fired');
    dev.doorOpen = !dev.doorOpen;
    mark('rule:door', dev.doorOpen ? 'opened' : 'closed');

    push('device.exec', `device:${p.deviceId}`, {
      deviceId: p.deviceId,
      action: 'setDoor',
      params: { open: dev.doorOpen },
      instant: false
    });

    // 柜门打开且仍带电 → 注意级告警（带电开门是危险操作）
    if (dev.doorOpen && dev.energized) {
      dev.alarm = 'warn';
      mark('rule:live-door-warning', 'fired');
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setAlarm', params: { level: 'warn' }, instant: false
      });
    } else if (!dev.doorOpen && dev.alarm === 'warn' && dev.energized) {
      dev.alarm = 'normal';
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setAlarm', params: { level: 'normal' }, instant: false
      });
    }
    return { cmds, trace };
  }

  // ---- 连续拖拽：调压旋钮 ----
  if (env.type === 'interact.drag' && p.partId === 'voltage_knob') {
    mark(`event:${p.deviceId}.voltage_knob`, 'fired', { value: p.value });
    if (!dev.energized) {
      mark('rule:knob-ignored', 'de-energized');
      return { cmds, trace };
    }
    const value = Math.round((p.physical ?? 0) * 100) / 100;
    dev.voltage = value;

    // R4：电压越限告警
    const level = value >= VOLTAGE_FAULT ? 'fault' : value >= VOLTAGE_WARN ? 'warn' : 'normal';
    const alarmChanged = level !== dev.alarm;
    dev.alarm = level;

    push('device.exec', `device:${p.deviceId}`, {
      deviceId: p.deviceId,
      action: 'setVoltage',
      params: { value },
      instant: p.phase === 'end' ? false : true
    });
    if (alarmChanged) {
      mark('rule:voltage-alarm', level, { value });
      push('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId, action: 'setAlarm', params: { level }, instant: false
      });
    }
    return { cmds, trace };
  }

  mark(`unhandled:${env.type}`, 'skipped');
  return { cmds, trace };
}

// ---------------------------------------------------------------------------
// 全量快照（断线重连 / 新端接入时下发，强制 instant）
// ---------------------------------------------------------------------------
export function buildSnapshot(state, io) {
  const s = io.nextSeq();
  const cmdId = io.nextCmdId();
  const cmds = [{
    type: 'system.syncSnapshot',
    source: 'logic',
    target: null,
    cmdId,
    seq: s,
    payload: {
      instant: true,
      scene: { ...state.scene },
      devices: JSON.parse(JSON.stringify(state.devices)),
      connectors: JSON.parse(JSON.stringify(state.connectors))
    },
    timestamp: Date.now()
  }];
  return cmds;
}

/** 把快照展开成逐设备的 instant 指令（前端逐条执行更稳） */
export function expandSnapshot(state, io) {
  const cmds = [];
  for (const [deviceId, st] of Object.entries(state.devices)) {
    cmds.push({
      type: 'device.setState',
      source: 'logic',
      target: `device:${deviceId}`,
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: { deviceId, states: { ...st }, instant: true },
      timestamp: Date.now()
    });
  }
  for (const [connectorId, st] of Object.entries(state.connectors || {})) {
    cmds.push({
      type: 'connector.exec',
      source: 'logic',
      target: `connector:${connectorId}`,
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: { connectorId, action: 'setFlow', params: { ...st }, instant: true },
      timestamp: Date.now()
    });
  }
  cmds.push({
    type: 'scene.exec',
    source: 'logic',
    target: 'scene:power-room',
    cmdId: io.nextCmdId(),
    seq: io.nextSeq(),
    payload: {
      sceneId: 'power-room',
      action: 'setLighting',
      params: { mode: state.scene.lighting },
      instant: true
    },
    timestamp: Date.now()
  });
  return cmds;
}

// ---------------------------------------------------------------------------
// 服务启动
// ---------------------------------------------------------------------------
export function startLogicServer({ port = PORT, mode = MODE, quiet = false } = {}) {
  const clients = new Set();
  const io = { nextSeq, nextCmdId };
  const log = (...a) => { if (!quiet) console.log('[logic]', ...a); };

  const http = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*' };
    if (req.url === '/health') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, mode, seq, clients: clients.size, state,
        telemetry: {
          enabled: TELEMETRY,
          staleMs: STALE_MS,
          rules: TELEMETRY_RULES.length,
          // 有遥测来源的设备及其质量状态
          devices: Object.entries(state.devices || {})
            .filter(([, d]) => d.lastSeen)
            .map(([id, d]) => ({
              id, quality: d.quality, stale: !!d.stale,
              ageMs: Date.now() - d.lastSeen
            }))
        }
      }));
      return;
    }
    // 测试用：重置权威状态（验收脚本每个用例前调用，保证用例间互不污染）
    // 注意：seq 不能重置为 0——客户端已应用的 seq 可能更大，
    // 重置后下发的指令会被 seq 校验当作过期包丢弃。seq 必须始终单调递增。
    if (req.url === '/reset') {
      state = initialState();
      cmdCounter = 0;
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state, seq }));
      log(`state reset (seq 保持 ${seq})`);
      return;
    }
    res.writeHead(404, cors);
    res.end();
  });

  const wss = new WebSocketServer({ server: http, path: '/ws' });

  const broadcast = (env) => {
    const data = JSON.stringify(env);
    for (const c of clients) {
      if (c.readyState === 1) c.send(data);
    }
  };

  wss.on('connection', (ws) => {
    clients.add(ws);
    log(`client connected (${clients.size})`);

    // 新端接入：立即下发全量快照（instant 瞬间还原终态，不重播历史动画）
    const snap = buildSnapshot(state, io)[0];
    ws.send(JSON.stringify(snap));
    for (const c of expandSnapshot(state, io)) ws.send(JSON.stringify(c));

    ws.on('message', (raw) => {
      let env;
      try {
        env = JSON.parse(raw.toString());
      } catch (e) {
        log('malformed JSON, dropped');
        return;
      }
      if (!env || typeof env.type !== 'string') return;

      if (env.type === 'system.hello') {
        log('hello from kernel, snapshot already sent');
        return;
      }

      // 底座上报能力清单：记录各设备支持的动作，用于选择遥测写入方式；
      // 同时把 manifest 里的设备补进状态表——逻辑服务不应硬编码设备清单，
      // 否则 manifest 换了设备（如同一个机房加装温湿度传感器）遥测会被当未知设备丢弃。
      if (env.type === 'system.reportCaps') {
        const caps = env.payload?.caps || {};
        deviceActions = {};
        const added = [];
        for (const [devId, meta] of Object.entries(caps.devices || {})) {
          deviceActions[devId] = (meta.capabilities?.actions || []).map((a) => a.id);
          // 按 meta.capabilities.states 的默认值补建状态条目
          if (!state.devices[devId]) {
            const entry = {};
            for (const [field, spec] of Object.entries(meta.capabilities?.states || {})) {
              if (spec.type === 'boolean') entry[field] = false;
              else if (spec.type === 'number') entry[field] = 0;
              else entry[field] = '';
            }
            if ('alarm' in entry) entry.alarm = 'normal';
            state.devices[devId] = entry;
            added.push(devId);
          }
        }
        log(`caps reported: ${Object.keys(deviceActions).length} 设备${added.length ? `，新增状态条目 ${added.join(', ')}` : ''}`);
        return;
      }

      // ── 现场遥测上报（采集网关 → 这里）──────────────────────────
      // 与 interact.* 地位对等：采集网关只上报数据，越限裁决在这里做。
      if (TELEMETRY && env.type === MsgType.TELEMETRY_REPORT) {
        const { cmds, trace } = handleTelemetry(state, env, io, {
          rules: TELEMETRY_RULES,
          deviceActions
        });
        for (const c of cmds) broadcast(c);
        if (TRACE) {
          for (const t of trace) {
            broadcast({
              type: 'logic.trace',
              source: 'logic',
              payload: { nodeId: t.nodeId, status: t.status, ...t },
              timestamp: Date.now()
            });
          }
        }
        const p = env.payload || {};
        log(`telemetry ${p.deviceId} q=${p.quality} fields=${Object.keys(p.readings || {}).join(',')} → ${cmds.length} cmds`);
        return;
      }

      if (!env.type.startsWith('interact.')) return;

      const { cmds, trace } = handleInteract(state, env, io);
      for (const c of cmds) broadcast(c);
      if (TRACE) {
        for (const t of trace) {
          broadcast({
            type: 'logic.trace',
            source: 'logic',
            payload: { nodeId: t.nodeId, status: t.status, ...t },
            timestamp: Date.now()
          });
        }
      }
      log(`${env.type} ${env.payload?.deviceId || ''}.${env.payload?.partId || ''} → ${cmds.length} cmds, seq=${seq}`);
    });

    ws.on('close', () => {
      clients.delete(ws);
      log(`client disconnected (${clients.size})`);
    });

    ws.on('error', () => clients.delete(ws));
  });

  // ── 陈旧看门狗 ──────────────────────────────────────────────────
  // 采集网关挂掉后，孪生体不能一直显示旧值。超过 STALE_MS 未收到上报的设备
  // 标记为 stale 并进入 warn 告警态，让运维一眼看出数据已过期。
  let staleTimer = null;
  if (TELEMETRY) {
    staleTimer = setInterval(() => {
      const { cmds, trace } = detectStale(state, io, { staleMs: STALE_MS });
      if (cmds.length === 0) return;
      for (const c of cmds) broadcast(c);
      if (TRACE) {
        for (const t of trace) {
          broadcast({
            type: 'logic.trace',
            source: 'logic',
            payload: { nodeId: t.nodeId, status: t.status, ...t },
            timestamp: Date.now()
          });
        }
      }
      for (const c of cmds) log(`watchdog: ${c.payload.deviceId} 数据陈旧（>${STALE_MS}ms）`);
    }, Math.max(1000, Math.floor(STALE_MS / 2)));
  }

  return new Promise((resolve) => {
    http.listen(port, '127.0.0.1', () => {
      log(`listening on ws://127.0.0.1:${port}/ws  mode=${mode}  telemetry=${TELEMETRY ? 'on' : 'off'}`);
      resolve({
        http, wss, clients, io,
        close: () => new Promise((r) => {
          if (staleTimer) clearInterval(staleTimer);
          wss.close();
          http.close(r);
        })
      });
    });
  });
}

// 直接运行
// 注意：不能用字符串拼 'file://' + argv[1] 判断——中文路径下 import.meta.url 是
// URL 编码的，与未编码的 argv[1] 永远不相等。必须用 pathToFileURL 规范化比较。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startLogicServer();
}
