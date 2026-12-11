/**
 * 逻辑微服务 #2：故障应急演练（drill）
 *
 * 与 monitor 同协议、同状态表结构，但业务规则完全不同，用于验证
 * 「保持场景与设备不变，仅切换 logic WebSocket 地址即可热替换业务逻辑」。
 *
 * ── 演练规则 ──────────────────────────────────────────────────────
 *   D1  开局自动注入故障：cab_01 失电 + 告警灯故障 + 房间切应急照明
 *   D2  学员操作流程（必须按序，顺序错误扣分并提示）：
 *         ① 打开 cab_01 柜门（验电前准备）
 *         ② 拉开 cab_01 主断路器（隔离故障点）
 *         ③ 合上 cab_01 主断路器（恢复送电）
 *       cab_02 与照明随 cab_01 带电状态自动联动
 *   D3  评分：每步 30 分，顺序错误扣 10 分，超时（默认 180s）扣 20 分
 *   D4  演练结束（恢复送电）后下发 logic.trace 汇总与 device.setState 复位
 *
 * 无头：不依赖 Three.js 与 DOM，可直接用 JSON 序列断言输出指令。
 */

import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.DRILL_PORT || 38907);
const TRACE = process.env.DRILL_TRACE !== '0';

// 演练步骤定义（确定性状态机）
export const STEPS = [
  { id: 'open_door', label: '打开 1 号柜门', partId: 'door_front', expect: 'doorOpen', points: 30 },
  { id: 'open_breaker', label: '拉开 1 号主断路器', partId: 'breaker_main', expect: 'breakerClosed=false', points: 30 },
  { id: 'close_breaker', label: '合上 1 号主断路器', partId: 'breaker_main', expect: 'breakerClosed=true', points: 40 }
];

export function initialDrillState() {
  return {
    scene: { lighting: 'emergency' },
    devices: {
      cab_01: { doorOpen: false, breakerClosed: true, voltage: 0, alarm: 'fault', energized: false },
      cab_02: { doorOpen: false, breakerClosed: true, voltage: 0, alarm: 'fault', energized: false }
    },
    connectors: { bus_01: { energized: false, flow: 'stop', alarm: 'fault' } },
    drill: {
      step: 0,
      score: 100,
      finished: false,
      mistakes: 0,
      log: []
    }
  };
}

let state = initialDrillState();
let seq = 0;
let cmdCounter = 0;

const nextSeq = () => ++seq;
const nextCmdId = () => `dcmd_${(++cmdCounter).toString(36)}_${Date.now().toString(36)}`;

/**
 * 处理交互事件，返回要下发的指令列表（纯函数式，便于无头测试）。
 * @param {object} state 权威状态（就地修改）
 * @param {object} env 交互事件信封
 * @param {object} io { nextSeq, nextCmdId }
 */
export function handleDrill(state, env, io) {
  const cmds = [];
  const trace = [];
  const p = env.payload || {};
  const d = state.drill;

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

  if (d.finished) {
    mark('drill:finished', 'ignored');
    return { cmds, trace };
  }

  const dev = state.devices[p.deviceId];
  if (!dev) {
    mark('drill:unknown-device', 'skipped', { deviceId: p.deviceId });
    return { cmds, trace };
  }

  // 只有 cab_01 是演练操作对象
  if (p.deviceId !== 'cab_01') {
    mark('drill:not-target', 'skipped', { deviceId: p.deviceId });
    return { cmds, trace };
  }

  if (env.type !== 'interact.click') {
    mark(`drill:unhandled:${env.type}`, 'skipped');
    return { cmds, trace };
  }

  const current = STEPS[d.step];
  const isExpected = current && current.partId === p.partId;

  // 顺序错误：扣分 + 提示，不推进流程
  if (!isExpected) {
    d.mistakes += 1;
    d.score = Math.max(0, d.score - 10);
    d.log.push({ step: current?.id, got: p.partId, ok: false });
    mark('drill:wrong-order', 'penalized', { expected: current?.label, got: p.partId, score: d.score });
    // 保持设备状态不变，只回一个提示事件
    cmds.push({
      type: 'logic.trace',
      source: 'logic',
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: {
        nodeId: 'drill:wrong-order',
        status: 'penalized',
        message: `顺序错误：当前应「${current?.label || '无'}」`,
        score: d.score
      },
      timestamp: Date.now()
    });
    return { cmds, trace };
  }

  // 正确操作：执行动作并推进
  d.log.push({ step: current.id, got: p.partId, ok: true });
  mark(`drill:${current.id}`, 'done', { score: d.score });

  if (current.id === 'open_door') {
    dev.doorOpen = true;
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setDoor', params: { open: true }, instant: false
    });
  } else if (current.id === 'open_breaker') {
    dev.breakerClosed = false;
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setBreaker', params: { closed: false }, instant: false
    });
  } else if (current.id === 'close_breaker') {
    dev.breakerClosed = true;
    dev.doorOpen = false;
    dev.energized = true;
    dev.voltage = 10;
    dev.alarm = 'normal';
    state.devices.cab_02.energized = true;
    state.devices.cab_02.voltage = 10;
    state.devices.cab_02.alarm = 'normal';
    state.scene.lighting = 'normal';
    state.connectors.bus_01 = { energized: true, flow: 'forward', alarm: 'normal' };

    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setBreaker', params: { closed: true }, instant: false
    });
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setDoor', params: { open: false }, instant: false
    });
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setEnergized', params: { energized: true }, instant: false
    });
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setVoltage', params: { value: 10 }, instant: false
    });
    push('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setAlarm', params: { level: 'normal' }, instant: false
    });
    push('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setEnergized', params: { energized: true }, instant: false
    });
    push('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setVoltage', params: { value: 10 }, instant: false
    });
    push('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setAlarm', params: { level: 'normal' }, instant: false
    });
    push('connector.exec', 'connector:bus_01', {
      connectorId: 'bus_01',
      action: 'setFlow',
      params: { energized: true, flow: 'forward', alarm: 'normal' },
      instant: false
    });
    push('scene.exec', 'scene:power-room', {
      sceneId: 'power-room', action: 'setLighting', params: { mode: 'normal' }, instant: false
    });
  }

  d.step += 1;

  // 演练结束
  if (d.step >= STEPS.length) {
    d.finished = true;
    mark('drill:complete', 'finished', { score: d.score, mistakes: d.mistakes });
    cmds.push({
      type: 'logic.trace',
      source: 'logic',
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: {
        nodeId: 'drill:complete',
        status: 'finished',
        message: `演练完成：得分 ${d.score}，失误 ${d.mistakes} 次`,
        score: d.score,
        mistakes: d.mistakes
      },
      timestamp: Date.now()
    });
  } else {
    mark('drill:next', STEPS[d.step].id, { score: d.score });
    cmds.push({
      type: 'logic.trace',
      source: 'logic',
      cmdId: io.nextCmdId(),
      seq: io.nextSeq(),
      payload: {
        nodeId: 'drill:next',
        status: 'prompt',
        message: `下一步：${STEPS[d.step].label}`,
        score: d.score
      },
      timestamp: Date.now()
    });
  }

  return { cmds, trace };
}

/** 全量快照（强制 instant） */
export function buildSnapshot(state, io) {
  return [{
    type: 'system.syncSnapshot',
    source: 'logic',
    target: null,
    cmdId: io.nextCmdId(),
    seq: io.nextSeq(),
    payload: {
      instant: true,
      mode: 'drill',
      scene: { ...state.scene },
      devices: JSON.parse(JSON.stringify(state.devices)),
      connectors: JSON.parse(JSON.stringify(state.connectors)),
      drill: { step: state.drill.step, score: state.drill.score, finished: state.drill.finished }
    },
    timestamp: Date.now()
  }];
}

/** 展开成逐设备的 instant 指令 */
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
  for (const [connectorId, st] of Object.entries(state.connectors)) {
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
    payload: { sceneId: 'power-room', action: 'setLighting', params: { mode: state.scene.lighting }, instant: true },
    timestamp: Date.now()
  });
  return cmds;
}

// ---------------------------------------------------------------------------
// 服务启动
// ---------------------------------------------------------------------------
export function startDrillServer({ port = PORT, quiet = false } = {}) {
  const clients = new Set();
  const io = { nextSeq, nextCmdId };
  const log = (...a) => { if (!quiet) console.log('[drill]', ...a); };

  const http = createServer((req, res) => {
    const cors = { 'access-control-allow-origin': '*' };
    if (req.url === '/health') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'drill', seq, clients: clients.size, state }));
      return;
    }
    if (req.url === '/reset') {
      state = initialDrillState();
      // 注意：seq 不能重置为 0——客户端已应用的 seq 可能更大，
      // 重置后下发的指令会被 seq 校验当作过期包丢弃。seq 必须始终单调递增。
      cmdCounter = 0;
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state, seq }));
      log(`drill state reset (seq 保持 ${seq})`);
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

    for (const c of buildSnapshot(state, io)) ws.send(JSON.stringify(c));
    for (const c of expandSnapshot(state, io)) ws.send(JSON.stringify(c));

    ws.on('message', (raw) => {
      let env;
      try { env = JSON.parse(raw.toString()); } catch (e) { return; }
      if (!env || typeof env.type !== 'string') return;
      if (env.type === 'system.hello') return;
      if (!env.type.startsWith('interact.')) return;

      const { cmds, trace } = handleDrill(state, env, io);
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
      log(`${env.type} ${env.payload?.deviceId || ''}.${env.payload?.partId || ''} → ${cmds.length} cmds, step=${state.drill.step}, score=${state.drill.score}`);
    });

    ws.on('close', () => {
      clients.delete(ws);
      log(`client disconnected (${clients.size})`);
    });
    ws.on('error', () => clients.delete(ws));
  });

  return new Promise((resolve_) => {
    http.listen(port, '127.0.0.1', () => {
      log(`listening on ws://127.0.0.1:${port}/ws  mode=drill`);
      resolve_({ http, wss, clients, io, close: () => new Promise((r) => { wss.close(); http.close(r); }) });
    });
  });
}

// 直接运行
// 注意：中文路径下 import.meta.url 是 URL 编码的，必须用 pathToFileURL 规范化比较。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startDrillServer();
}
