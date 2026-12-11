/**
 * 逻辑微服务 #3：flow.json 图谱执行服务
 *
 * 与 monitor / drill 同协议，但业务规则完全由 flow.json 数据驱动。
 * 支持运行期热加载新流程图（无需重启前端 3D 底座）。
 *
 * ── 端点 ──────────────────────────────────────────────────────────
 *   ws://127.0.0.1:38908/ws      WebSocket 网关
 *   GET  /health                 健康检查 + 当前图谱摘要
 *   GET  /flow                   当前 flow.json
 *   POST /reload                 热加载新 flow.json（body 为 flow.json）
 *   POST /reload?file=<path>     从磁盘文件热加载
 *   POST /reset                  重置权威状态与序号
 *   POST /caps                   更新能力清单（Studio 生成节点时用）
 *
 * ── 能力清单 ──────────────────────────────────────────────────────
 *   flow.json 的校验需要设备/连线/场景插件的 meta。
 *   底座在装配完成后会把各插件 meta 汇总上报（system.reportCaps），
 *   引擎据此做「编排层红线」校验：拒绝未声明的动作/状态/部件/视角。
 */

import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FlowEngine, validateFlow } from './flow-engine.mjs';

const PORT = Number(process.env.FLOW_PORT || 38908);
const TRACE = process.env.FLOW_TRACE !== '0';
const FLOW_FILE = process.env.FLOW_FILE || null;

export function initialFlowState() {
  return {
    scene: { lighting: 'normal' },
    devices: {
      cab_01: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true },
      cab_02: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true }
    },
    connectors: {
      bus_01: { energized: true, flow: 'forward', alarm: 'normal' }
    }
  };
}

// 默认图谱：等价于 monitor 的 R1（上游分闸 → 下游失电 + 应急照明）
export const DEFAULT_FLOW = {
  name: '默认联锁流程',
  version: '1.0.0',
  nodes: [
    { id: 'ev_breaker', type: 'deviceEvent', label: '1 号柜断路器点击', position: [60, 200],
      config: { deviceId: 'cab_01', partId: 'breaker_main', event: 'click' } },
    { id: 'cond_closed', type: 'condition', label: '当前是否合闸', position: [330, 120],
      config: { deviceId: 'cab_01', state: 'breakerClosed', op: 'eq', value: true } },
    { id: 'act_open', type: 'deviceAction', label: '1 号柜分闸', position: [600, 60],
      config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } },
    { id: 'act_deenergize', type: 'deviceAction', label: '1 号柜失电', position: [600, 160],
      config: { deviceId: 'cab_01', action: 'setEnergized', params: { energized: false } } },
    { id: 'act_cab2', type: 'deviceAction', label: '2 号柜失电', position: [600, 260],
      config: { deviceId: 'cab_02', action: 'setEnergized', params: { energized: false } } },
    { id: 'act_bus', type: 'connectorAction', label: '母线停流', position: [600, 360],
      config: { connectorId: 'bus_01', action: 'setFlow', params: { energized: false, flow: 'stop', alarm: 'fault' } } },
    { id: 'act_scene', type: 'sceneAction', label: '切应急照明', position: [600, 460],
      config: { sceneId: 'power-room', action: 'setLighting', params: { mode: 'emergency' } } },
    { id: 'act_alarm', type: 'deviceAction', label: '1 号柜故障告警', position: [600, 560],
      config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'fault' } } },
    { id: 'act_cab2_alarm', type: 'deviceAction', label: '2 号柜故障告警', position: [600, 660],
      config: { deviceId: 'cab_02', action: 'setAlarm', params: { level: 'fault' } } },
    { id: 'cond_open', type: 'condition', label: '当前是否分闸', position: [330, 300],
      config: { deviceId: 'cab_01', state: 'breakerClosed', op: 'eq', value: false } },
    { id: 'act_close', type: 'deviceAction', label: '1 号柜合闸', position: [900, 300],
      config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: true } } },
    { id: 'act_energize', type: 'deviceAction', label: '1 号柜带电', position: [900, 400],
      config: { deviceId: 'cab_01', action: 'setEnergized', params: { energized: true } } },
    { id: 'act_cab2_on', type: 'deviceAction', label: '2 号柜带电', position: [900, 500],
      config: { deviceId: 'cab_02', action: 'setEnergized', params: { energized: true } } },
    { id: 'act_bus_on', type: 'connectorAction', label: '母线送电', position: [900, 600],
      config: { connectorId: 'bus_01', action: 'setFlow', params: { energized: true, flow: 'forward', alarm: 'normal' } } },
    { id: 'act_scene_on', type: 'sceneAction', label: '恢复常态照明', position: [900, 700],
      config: { sceneId: 'power-room', action: 'setLighting', params: { mode: 'normal' } } },
    { id: 'act_alarm_off', type: 'deviceAction', label: '1 号柜告警复位', position: [900, 800],
      config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'normal' } } },
    { id: 'act_cab2_alarm_off', type: 'deviceAction', label: '2 号柜告警复位', position: [900, 900],
      config: { deviceId: 'cab_02', action: 'setAlarm', params: { level: 'normal' } } }
  ],
  edges: [
    { id: 'e1', from: 'ev_breaker:out', to: 'cond_closed:in' },
    { id: 'e2', from: 'cond_closed:true', to: 'act_open:in' },
    { id: 'e3', from: 'act_open:done', to: 'act_deenergize:in' },
    { id: 'e4', from: 'act_deenergize:done', to: 'act_cab2:in' },
    { id: 'e5', from: 'act_cab2:done', to: 'act_bus:in' },
    { id: 'e6', from: 'act_bus:done', to: 'act_scene:in' },
    { id: 'e7', from: 'act_scene:done', to: 'act_alarm:in' },
    { id: 'e8', from: 'act_alarm:done', to: 'act_cab2_alarm:in' },
    { id: 'e9', from: 'cond_closed:false', to: 'cond_open:in' },
    { id: 'e10', from: 'cond_open:true', to: 'act_close:in' },
    { id: 'e11', from: 'act_close:done', to: 'act_energize:in' },
    { id: 'e12', from: 'act_energize:done', to: 'act_cab2_on:in' },
    { id: 'e13', from: 'act_cab2_on:done', to: 'act_bus_on:in' },
    { id: 'e14', from: 'act_bus_on:done', to: 'act_scene_on:in' },
    { id: 'e15', from: 'act_scene_on:done', to: 'act_alarm_off:in' },
    { id: 'e16', from: 'act_alarm_off:done', to: 'act_cab2_alarm_off:in' }
  ]
};

export function startFlowServer({ port = PORT, quiet = false, flow = DEFAULT_FLOW } = {}) {
  let state = initialFlowState();
  let seq = 0;
  let cmdCounter = 0;
  let currentFlow = flow;
  let caps = { devices: {}, connectors: {}, scenes: {} };
  let flowVersion = 0;

  const io = {
    nextSeq: () => ++seq,
    nextCmdId: () => `fcmd_${(++cmdCounter).toString(36)}_${Date.now().toString(36)}`
  };
  const clients = new Set();
  const log = (...a) => { if (!quiet) console.log('[flow]', ...a); };

  let engine = new FlowEngine({ flow: currentFlow, state, io, trace: TRACE });
  let validation = validateFlow(currentFlow, caps);

  /**
   * 广播控制指令。
   * 只发给「运行时客户端」；旁路只读客户端（Studio 画布）只应收到 logic.trace，
   * 否则会与 3D 底座争抢指令，破坏「画布作为只读旁路」的架构约定。
   */
  const broadcast = (env) => {
    const data = JSON.stringify(env);
    for (const c of clients) {
      if (c.readyState === 1 && !c.isObserver) c.send(data);
    }
  };

  /** 广播追踪事件：运行时与旁路客户端都要收到 */
  const broadcastTraceAll = (env) => {
    const data = JSON.stringify(env);
    for (const c of clients) {
      if (c.readyState === 1) c.send(data);
    }
  };

  const broadcastTrace = (trace) => {
    if (!TRACE) return;
    for (const t of trace) {
      broadcastTraceAll({
        type: 'logic.trace',
        source: 'logic',
        payload: { ...t, flowVersion },
        timestamp: Date.now()
      });
    }
  };

  /** 热加载新流程图 */
  const reloadFlow = (newFlow) => {
    const v = validateFlow(newFlow, caps);
    if (!v.ok) {
      return { ok: false, errors: v.errors, warnings: v.warnings };
    }
    engine.dispose();
    currentFlow = newFlow;
    flowVersion += 1;
    engine = new FlowEngine({ flow: currentFlow, state, io, trace: TRACE });
    validation = v;
    log(`flow reloaded: ${newFlow.name || '未命名'} v${newFlow.version || '?'}（${newFlow.nodes.length} 节点 / ${newFlow.edges.length} 连线），flowVersion=${flowVersion}`);
    // 通知所有客户端：流程图已变更（画布据此刷新）
    broadcast({
      type: 'logic.flowReloaded',
      source: 'logic',
      payload: { flowVersion, name: newFlow.name, nodeCount: newFlow.nodes.length, edgeCount: newFlow.edges.length },
      timestamp: Date.now()
    });
    // 新图谱的 onStart 立即生效
    const r = engine.runStart();
    for (const c of r.cmds) broadcast(c);
    broadcastTrace(r.trace);
    return { ok: true, flowVersion, warnings: v.warnings };
  };

  const buildSnapshot = () => [{
    type: 'system.syncSnapshot',
    source: 'logic',
    target: null,
    cmdId: io.nextCmdId(),
    seq: io.nextSeq(),
    payload: {
      instant: true,
      mode: 'flow',
      flowVersion,
      scene: { ...state.scene },
      devices: JSON.parse(JSON.stringify(state.devices)),
      connectors: JSON.parse(JSON.stringify(state.connectors))
    },
    timestamp: Date.now()
  }];

  const expandSnapshot = () => {
    const cmds = [];
    for (const [deviceId, st] of Object.entries(state.devices)) {
      cmds.push({
        type: 'device.setState', source: 'logic', target: `device:${deviceId}`,
        cmdId: io.nextCmdId(), seq: io.nextSeq(),
        payload: { deviceId, states: { ...st }, instant: true }, timestamp: Date.now()
      });
    }
    for (const [connectorId, st] of Object.entries(state.connectors)) {
      cmds.push({
        type: 'connector.exec', source: 'logic', target: `connector:${connectorId}`,
        cmdId: io.nextCmdId(), seq: io.nextSeq(),
        payload: { connectorId, action: 'setFlow', params: { ...st }, instant: true }, timestamp: Date.now()
      });
    }
    cmds.push({
      type: 'scene.exec', source: 'logic', target: 'scene:power-room',
      cmdId: io.nextCmdId(), seq: io.nextSeq(),
      payload: { sceneId: 'power-room', action: 'setLighting', params: { mode: state.scene.lighting }, instant: true },
      timestamp: Date.now()
    });
    return cmds;
  };

  // 延时器驱动
  const tickTimer = setInterval(() => {
    const r = engine.tick(Date.now());
    for (const c of r.cmds) broadcast(c);
    broadcastTrace(r.trace);
  }, 50);

  const readBody = (req) => new Promise((ok) => {
    let buf = '';
    req.on('data', (d) => { buf += d; });
    req.on('end', () => ok(buf));
  });

  const http = createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': '*'
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    const url = new URL(req.url, 'http://x');

    if (url.pathname === '/health') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, mode: 'flow', seq, clients: clients.size, flowVersion,
        flow: { name: currentFlow.name, version: currentFlow.version, nodes: currentFlow.nodes.length, edges: currentFlow.edges.length },
        validation: { ok: validation.ok, errors: validation.errors, warnings: validation.warnings },
        state
      }));
      return;
    }

    if (url.pathname === '/flow') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ flowVersion, flow: currentFlow, caps, validation }));
      return;
    }

    if (url.pathname === '/reload' && req.method === 'POST') {
      const file = url.searchParams.get('file');
      try {
        const body = await readBody(req);
        const newFlow = file
          ? JSON.parse(await readFile(resolve(file), 'utf8'))
          : JSON.parse(body || '{}');
        const r = reloadFlow(newFlow);
        res.writeHead(r.ok ? 200 : 400, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.writeHead(400, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errors: [e.message] }));
      }
      return;
    }

    if (url.pathname === '/reset' && req.method === 'POST') {
      state = initialFlowState();
      // 注意：seq 不能重置为 0。客户端已应用的 seq 可能更大，
      // 重置后下发的快照会被 seq 校验当作过期包丢弃，导致 3D 画面不更新。
      // 保持 seq 单调递增是「丢弃过期乱序包」机制的硬要求。
      cmdCounter = 0;
      engine.dispose();
      engine = new FlowEngine({ flow: currentFlow, state, io, trace: TRACE });
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, state, seq }));
      log(`state reset (seq 保持 ${seq})`);
      // 主动向所有在线客户端下发重置后的快照，避免它们继续显示旧状态
      for (const c of buildSnapshot()) broadcast(c);
      for (const c of expandSnapshot()) broadcast(c);
      return;
    }

    if (url.pathname === '/caps' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        caps = JSON.parse(body || '{}');
        // 能力清单变化后重新校验当前图谱
        validation = validateFlow(currentFlow, caps);
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, validation }));
        log(`caps updated: ${Object.keys(caps.devices || {}).length} 设备 / ${Object.keys(caps.connectors || {}).length} 连线 / ${Object.keys(caps.scenes || {}).length} 场景`);
      } catch (e) {
        res.writeHead(400, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, errors: [e.message] }));
      }
      return;
    }

    res.writeHead(404, cors);
    res.end();
  });

  const wss = new WebSocketServer({ server: http, path: '/ws' });

  wss.on('connection', (ws) => {
    clients.add(ws);
    log(`client connected (${clients.size})`);

    for (const c of buildSnapshot()) ws.send(JSON.stringify(c));
    for (const c of expandSnapshot()) ws.send(JSON.stringify(c));

    ws.on('message', (raw) => {
      let env;
      try { env = JSON.parse(raw.toString()); } catch (e) { return; }
      if (!env || typeof env.type !== 'string') return;

      if (env.type === 'system.hello') return;

      // 旁路只读客户端（Studio 画布）：只收 logic.trace，不接收控制指令
      if (env.type === 'system.observe') {
        ws.isObserver = true;
        log('observer client registered（只读旁路，不下发控制指令）');
        ws.send(JSON.stringify({
          type: 'logic.flowReloaded',
          source: 'logic',
          payload: { flowVersion, name: currentFlow.name, nodeCount: currentFlow.nodes.length, edgeCount: currentFlow.edges.length, validation },
          timestamp: Date.now()
        }));
        return;
      }

      // 底座上报能力清单
      if (env.type === 'system.reportCaps') {
        caps = env.payload?.caps || caps;
        validation = validateFlow(currentFlow, caps);
        log(`caps reported: ${Object.keys(caps.devices || {}).length} 设备 / ${Object.keys(caps.connectors || {}).length} 连线 / ${Object.keys(caps.scenes || {}).length} 场景`);
        ws.send(JSON.stringify({
          type: 'logic.flowReloaded',
          source: 'logic',
          payload: { flowVersion, name: currentFlow.name, nodeCount: currentFlow.nodes.length, edgeCount: currentFlow.edges.length, validation },
          timestamp: Date.now()
        }));
        return;
      }

      if (!env.type.startsWith('interact.')) return;

      const r = engine.handleEvent(env);
      for (const c of r.cmds) broadcast(c);
      broadcastTrace(r.trace);
      log(`${env.type} ${env.payload?.deviceId || ''}.${env.payload?.partId || ''} → ${r.cmds.length} cmds, seq=${seq}`);
    });

    ws.on('close', () => { clients.delete(ws); log(`client disconnected (${clients.size})`); });
    ws.on('error', () => clients.delete(ws));
  });

  return new Promise((ok) => {
    http.listen(port, '127.0.0.1', () => {
      log(`listening on ws://127.0.0.1:${port}/ws  mode=flow  flowVersion=${flowVersion}`);
      if (!validation.ok) log(`⚠️ 当前图谱校验未通过：${validation.errors.join('; ')}`);
      ok({
        http, wss, clients, io,
        reloadFlow,
        getFlow: () => currentFlow,
        getCaps: () => caps,
        getState: () => state,
        close: () => new Promise((r) => { clearInterval(tickTimer); wss.close(); http.close(r); })
      });
    });
  });
}

// 直接运行
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startFlowServer().then(async (srv) => {
    if (FLOW_FILE) {
      try {
        const f = JSON.parse(await readFile(resolve(FLOW_FILE), 'utf8'));
        const r = srv.reloadFlow(f);
        console.log('[flow] 从文件加载：', r.ok ? '成功' : `失败 ${r.errors.join('; ')}`);
      } catch (e) {
        console.error('[flow] 读取 FLOW_FILE 失败：', e.message);
      }
    }
  });
}
