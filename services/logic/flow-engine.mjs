/**
 * 无头 flow.json 解释执行引擎
 *
 * 完全不依赖 Three.js 与 DOM，可直接用 JSON 序列断言输出指令。
 *
 * ── 支持的节点类型 ────────────────────────────────────────────────
 *   触发类（无输入口，产出事件）：
 *     deviceEvent   设备交互事件触发（parts 声明的 click / drag）
 *     onStart       流程启动时触发一次
 *   逻辑类：
 *     condition     条件判断（对设备 states 做比较）
 *     gate          逻辑门 AND / OR / NOT
 *     delay         延时器
 *     setVar        状态变量读写（流程内部变量）
 *   动作类（消费事件，产出标准指令）：
 *     deviceAction  设备动作（对应 meta.capabilities.actions）
 *     connectorAction 连线动作
 *     sceneAction   场景动作
 *     cameraFocus   视角对焦（对应 meta.viewpoints）
 *
 * ── 编排层红线 ────────────────────────────────────────────────────
 *   严禁暴露修改 Mesh 旋转角、材质 RGB 等底层 3D 操作节点。
 *   动作节点只能引用插件声明的抽象 actions / states / viewpoints，
 *   校验器会拒绝任何未在能力清单中声明的操作。
 */

export const NodeType = Object.freeze({
  DEVICE_EVENT: 'deviceEvent',
  ON_START: 'onStart',
  CONDITION: 'condition',
  GATE: 'gate',
  DELAY: 'delay',
  SET_VAR: 'setVar',
  DEVICE_ACTION: 'deviceAction',
  CONNECTOR_ACTION: 'connectorAction',
  SCENE_ACTION: 'sceneAction',
  CAMERA_FOCUS: 'cameraFocus'
});

/** 节点分类：决定端口形态与求值方式 */
export const NodeCategory = Object.freeze({
  TRIGGER: 'trigger',
  LOGIC: 'logic',
  ACTION: 'action'
});

export const NODE_SPECS = Object.freeze({
  [NodeType.DEVICE_EVENT]: {
    category: NodeCategory.TRIGGER,
    label: '设备事件',
    outputs: ['out'],
    config: { deviceId: 'string', partId: 'string', event: 'click|drag|doubleClick' }
  },
  [NodeType.ON_START]: {
    category: NodeCategory.TRIGGER,
    label: '流程启动',
    outputs: ['out'],
    config: {}
  },
  [NodeType.CONDITION]: {
    category: NodeCategory.LOGIC,
    label: '条件判断',
    inputs: ['in'],
    outputs: ['true', 'false'],
    config: { deviceId: 'string', state: 'string', op: 'eq|ne|gt|gte|lt|lte', value: 'any' }
  },
  [NodeType.GATE]: {
    category: NodeCategory.LOGIC,
    label: '逻辑门',
    inputs: ['a', 'b'],
    outputs: ['out'],
    config: { op: 'and|or|not' }
  },
  [NodeType.DELAY]: {
    category: NodeCategory.LOGIC,
    label: '延时器',
    inputs: ['in'],
    outputs: ['out'],
    config: { ms: 'number' }
  },
  [NodeType.SET_VAR]: {
    category: NodeCategory.LOGIC,
    label: '状态变量',
    inputs: ['in'],
    outputs: ['out'],
    config: { name: 'string', value: 'any', mode: 'set|inc|toggle' }
  },
  [NodeType.DEVICE_ACTION]: {
    category: NodeCategory.ACTION,
    label: '设备动作',
    inputs: ['in'],
    outputs: ['done'],
    config: { deviceId: 'string', action: 'string', params: 'object', instant: 'boolean' }
  },
  [NodeType.CONNECTOR_ACTION]: {
    category: NodeCategory.ACTION,
    label: '连线动作',
    inputs: ['in'],
    outputs: ['done'],
    config: { connectorId: 'string', action: 'string', params: 'object', instant: 'boolean' }
  },
  [NodeType.SCENE_ACTION]: {
    category: NodeCategory.ACTION,
    label: '场景动作',
    inputs: ['in'],
    outputs: ['done'],
    config: { sceneId: 'string', action: 'string', params: 'object', instant: 'boolean' }
  },
  [NodeType.CAMERA_FOCUS]: {
    category: NodeCategory.ACTION,
    label: '视角对焦',
    inputs: ['in'],
    outputs: ['done'],
    config: { deviceId: 'string', viewpoint: 'string', duration: 'number' }
  }
});

// ---------------------------------------------------------------------------
// 图谱校验
// ---------------------------------------------------------------------------

/**
 * 校验 flow.json 结构与连线合法性。
 * @param {object} flow
 * @param {object} [caps] 能力清单 { devices: { id: meta }, connectors: { id: meta }, scenes: { id: meta } }
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
export function validateFlow(flow, caps = {}) {
  const errors = [];
  const warnings = [];

  if (!flow || typeof flow !== 'object') {
    return { ok: false, errors: ['flow 不是对象'], warnings };
  }
  if (!Array.isArray(flow.nodes)) {
    return { ok: false, errors: ['flow.nodes 必须是数组'], warnings };
  }
  if (!Array.isArray(flow.edges)) {
    return { ok: false, errors: ['flow.edges 必须是数组'], warnings };
  }

  const nodeMap = new Map();
  for (const n of flow.nodes) {
    if (!n.id) { errors.push('节点缺少 id'); continue; }
    if (nodeMap.has(n.id)) { errors.push(`节点 id 重复：${n.id}`); continue; }
    if (!NODE_SPECS[n.type]) { errors.push(`节点 ${n.id} 类型未知：${n.type}`); continue; }
    nodeMap.set(n.id, n);
  }

  // 连线校验：端点存在、端口存在、类型兼容
  for (const [i, e] of flow.edges.entries()) {
    if (!e.from || !e.to) { errors.push(`连线 #${i} 缺少 from/to`); continue; }
    const [fromId, fromPort = 'out'] = String(e.from).split(':');
    const [toId, toPort = 'in'] = String(e.to).split(':');
    const src = nodeMap.get(fromId);
    const dst = nodeMap.get(toId);
    if (!src) { errors.push(`连线 #${i} 源节点不存在：${fromId}`); continue; }
    if (!dst) { errors.push(`连线 #${i} 目标节点不存在：${toId}`); continue; }

    const srcSpec = NODE_SPECS[src.type];
    const dstSpec = NODE_SPECS[dst.type];

    if (srcSpec.outputs && !srcSpec.outputs.includes(fromPort)) {
      errors.push(`连线 #${i}：节点 ${fromId}(${src.type}) 无输出口「${fromPort}」，可用：${srcSpec.outputs.join('|')}`);
    }
    if (dstSpec.inputs && !dstSpec.inputs.includes(toPort)) {
      errors.push(`连线 #${i}：节点 ${toId}(${dst.type}) 无输入口「${toPort}」，可用：${dstSpec.inputs.join('|')}`);
    }
    if (dstSpec.category === NodeCategory.TRIGGER) {
      errors.push(`连线 #${i}：触发节点 ${toId} 不接受输入`);
    }
    if (srcSpec.category === NodeCategory.ACTION) {
      warnings.push(`连线 #${i}：从动作节点 ${fromId} 的「${fromPort}」继续连线，动作链一般是终点`);
    }
  }

  // 编排层红线：动作只能引用能力清单里声明的抽象操作
  const devices = caps.devices || {};
  const connectors = caps.connectors || {};
  const scenes = caps.scenes || {};

  for (const n of flow.nodes) {
    const c = n.config || {};
    if (n.type === NodeType.DEVICE_ACTION) {
      const meta = devices[c.deviceId];
      if (!meta) {
        errors.push(`节点 ${n.id}：设备 ${c.deviceId} 不在能力清单中`);
        continue;
      }
      const actions = meta.capabilities?.actions || [];
      const a = actions.find((x) => x.id === c.action);
      if (!a) {
        errors.push(`节点 ${n.id}：设备 ${c.deviceId} 未声明动作「${c.action}」，可用：${actions.map((x) => x.id).join('|') || '无'}`);
        continue;
      }
      // 参数类型校验
      for (const [k, v] of Object.entries(c.params || {})) {
        const spec = a.params?.[k];
        if (!spec) {
          errors.push(`节点 ${n.id}：动作 ${c.action} 无参数「${k}」`);
          continue;
        }
        const err = checkParamType(spec, v);
        if (err) errors.push(`节点 ${n.id}：参数 ${k} ${err}`);
      }
    }
    if (n.type === NodeType.DEVICE_EVENT) {
      const meta = devices[c.deviceId];
      if (!meta) { errors.push(`节点 ${n.id}：设备 ${c.deviceId} 不在能力清单中`); continue; }
      const parts = meta.capabilities?.parts || [];
      const p = parts.find((x) => x.id === c.partId);
      if (!p) {
        errors.push(`节点 ${n.id}：设备 ${c.deviceId} 未声明部件「${c.partId}」，可用：${parts.map((x) => x.id).join('|') || '无'}`);
        continue;
      }
      const ev = c.event || 'click';
      if (!p.events?.includes(ev)) {
        errors.push(`节点 ${n.id}：部件 ${c.partId} 不支持事件「${ev}」，可用：${(p.events || []).join('|')}`);
      }
    }
    if (n.type === NodeType.CONDITION) {
      const meta = devices[c.deviceId];
      if (!meta) { errors.push(`节点 ${n.id}：设备 ${c.deviceId} 不在能力清单中`); continue; }
      const states = meta.capabilities?.states || {};
      if (!(c.state in states)) {
        errors.push(`节点 ${n.id}：设备 ${c.deviceId} 未声明状态「${c.state}」，可用：${Object.keys(states).join('|') || '无'}`);
      }
    }
    if (n.type === NodeType.CAMERA_FOCUS) {
      const meta = devices[c.deviceId];
      if (!meta) { errors.push(`节点 ${n.id}：设备 ${c.deviceId} 不在能力清单中`); continue; }
      const vps = meta.viewpoints || {};
      if (!(c.viewpoint in vps)) {
        errors.push(`节点 ${n.id}：设备 ${c.deviceId} 未声明视角「${c.viewpoint}」，可用：${Object.keys(vps).join('|') || '无'}`);
      }
    }
    if (n.type === NodeType.CONNECTOR_ACTION) {
      const meta = connectors[c.connectorId];
      if (!meta) { errors.push(`节点 ${n.id}：连线 ${c.connectorId} 不在能力清单中`); continue; }
      const actions = meta.capabilities?.actions || [];
      if (!actions.find((x) => x.id === c.action)) {
        errors.push(`节点 ${n.id}：连线 ${c.connectorId} 未声明动作「${c.action}」，可用：${actions.map((x) => x.id).join('|') || '无'}`);
      }
    }
    if (n.type === NodeType.SCENE_ACTION) {
      const meta = scenes[c.sceneId];
      if (!meta) { errors.push(`节点 ${n.id}：场景 ${c.sceneId} 不在能力清单中`); continue; }
      const actions = meta.capabilities?.actions || [];
      if (!actions.find((x) => x.id === c.action)) {
        errors.push(`节点 ${n.id}：场景 ${c.sceneId} 未声明动作「${c.action}」，可用：${actions.map((x) => x.id).join('|') || '无'}`);
      }
    }
    if (n.type === NodeType.GATE && !['and', 'or', 'not'].includes(c.op)) {
      errors.push(`节点 ${n.id}：逻辑门 op 必须是 and|or|not，收到 ${c.op}`);
    }
    if (n.type === NodeType.CONDITION && !['eq', 'ne', 'gt', 'gte', 'lt', 'lte'].includes(c.op)) {
      errors.push(`节点 ${n.id}：条件 op 必须是 eq|ne|gt|gte|lt|lte，收到 ${c.op}`);
    }
    if (n.type === NodeType.DELAY && !(typeof c.ms === 'number' && c.ms >= 0)) {
      errors.push(`节点 ${n.id}：延时 ms 必须是非负数，收到 ${c.ms}`);
    }
  }

  // 环检测（仅对逻辑链，避免死循环）
  const cycle = detectCycle(flow, nodeMap);
  if (cycle) errors.push(`图谱存在环：${cycle.join(' → ')}`);

  return { ok: errors.length === 0, errors, warnings };
}

function checkParamType(spec, v) {
  switch (spec.type) {
    case 'boolean':
      return typeof v === 'boolean' ? null : `应为 boolean，收到 ${typeof v}`;
    case 'number':
      return typeof v === 'number' ? null : `应为 number，收到 ${typeof v}`;
    case 'string':
      return typeof v === 'string' ? null : `应为 string，收到 ${typeof v}`;
    case 'enum':
      return spec.values?.includes(v) ? null : `应为 ${spec.values.join('|')} 之一，收到 ${JSON.stringify(v)}`;
    default:
      return null;
  }
}

function detectCycle(flow, nodeMap) {
  const adj = new Map();
  for (const n of nodeMap.keys()) adj.set(n, []);
  for (const e of flow.edges) {
    const [fromId] = String(e.from).split(':');
    const [toId] = String(e.to).split(':');
    if (adj.has(fromId) && nodeMap.has(toId)) adj.get(fromId).push(toId);
  }
  const state = new Map(); // 0=未访问 1=访问中 2=完成
  const path = [];
  const dfs = (id) => {
    state.set(id, 1);
    path.push(id);
    for (const nx of adj.get(id) || []) {
      if (state.get(nx) === 1) return [...path.slice(path.indexOf(nx)), nx];
      if (!state.get(nx)) {
        const r = dfs(nx);
        if (r) return r;
      }
    }
    path.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of adj.keys()) {
    if (!state.get(id)) {
      const r = dfs(id);
      if (r) return r;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 执行引擎
// ---------------------------------------------------------------------------

export class FlowEngine {
  /**
   * @param {object} o
   * @param {object} o.flow flow.json
   * @param {object} o.state 权威状态表（会被就地修改）
   * @param {object} o.io { nextSeq, nextCmdId }
   * @param {boolean} [o.trace] 是否推送 logic.trace
   */
  constructor({ flow, state, io, trace = true }) {
    this.flow = flow;
    this.state = state;
    this.io = io;
    this.trace = trace;
    this.vars = {}; // 流程内部变量
    this._gateState = {}; // 逻辑门批次状态（每次 handleEvent/runStart 重置）
    this.nodeMap = new Map(flow.nodes.map((n) => [n.id, n]));
    // 邻接表：nodeId:port → [{toId, toPort}]
    this.adj = new Map();
    for (const e of flow.edges) {
      const [fromId, fromPort = 'out'] = String(e.from).split(':');
      const [toId, toPort = 'in'] = String(e.to).split(':');
      const key = `${fromId}:${fromPort}`;
      if (!this.adj.has(key)) this.adj.set(key, []);
      this.adj.get(key).push({ toId, toPort, edgeId: e.id || `${fromId}:${fromPort}->${toId}:${toPort}` });
    }
    this.pendingTimers = [];
  }

  /** 启动时执行 onStart 触发节点 */
  runStart() {
    const out = { cmds: [], trace: [] };
    this._gateState = {};
    for (const n of this.flow.nodes) {
      if (n.type === NodeType.ON_START) {
        this._emitTrace(out, n.id, 'fired', { type: n.type });
        this._propagate(n.id, 'out', out, { depth: 0 });
      }
    }
    return out;
  }

  /**
   * 处理一条交互事件。
   * @param {object} env 标准信封
   * @returns {{cmds: object[], trace: object[]}}
   */
  handleEvent(env) {
    const out = { cmds: [], trace: [] };
    this._gateState = {}; // 每个事件批次重置逻辑门累积状态
    const p = env.payload || {};

    // 找到匹配的 deviceEvent 触发节点
    const matched = this.flow.nodes.filter((n) => {
      if (n.type !== NodeType.DEVICE_EVENT) return false;
      const c = n.config || {};
      if (c.deviceId !== p.deviceId) return false;
      if (c.partId && c.partId !== p.partId) return false;
      const ev = c.event || 'click';
      // interact.click 也要能响应 doubleClick 吗？默认严格匹配
      return env.type === `interact.${ev}`;
    });

    if (matched.length === 0) {
      out.trace.push({ nodeId: null, status: 'unmatched', deviceId: p.deviceId, partId: p.partId, event: env.type });
      return out;
    }

    for (const n of matched) {
      this._emitTrace(out, n.id, 'fired', { deviceId: p.deviceId, partId: p.partId, event: env.type });
      this._propagate(n.id, 'out', out, { depth: 0, event: env });
    }
    return out;
  }

  /** 推进延时器（由外部按时间驱动，无头测试可手动调用） */
  tick(nowMs) {
    const out = { cmds: [], trace: [] };
    this._gateState = {};
    const due = [];
    this.pendingTimers = this.pendingTimers.filter((t) => {
      if (t.due <= nowMs) { due.push(t); return false; }
      return true;
    });
    for (const t of due) {
      const n = this.nodeMap.get(t.nodeId);
      if (!n) continue;
      this._emitTrace(out, n.id, 'delay-fired', { ms: n.config?.ms });
      this._propagate(n.id, 'out', out, { depth: t.depth });
    }
    return out;
  }

  /** 取消全部挂起的延时器 */
  dispose() {
    this.pendingTimers = [];
  }

  // -------------------------------------------------------------------------

  _emitTrace(out, nodeId, status, extra = {}) {
    if (!this.trace) return;
    out.trace.push({ nodeId, status, ...extra });
  }

  /**
   * 沿连线向下游传播。
   * @param {string} nodeId 当前节点
   * @param {string} port 当前输出口
   * @param {object} out 累积输出
   * @param {object} ctx { depth, event, visited }
   */
  _propagate(nodeId, port, out, ctx = {}) {
    const depth = ctx.depth || 0;
    if (depth > 64) {
      this._emitTrace(out, nodeId, 'depth-exceeded', { port });
      return;
    }
    const key = `${nodeId}:${port}`;
    const nexts = this.adj.get(key) || [];
    for (const { toId, toPort, edgeId } of nexts) {
      this._emitTrace(out, edgeId, 'edge-flow', { from: key, to: `${toId}:${toPort}` });
      this._evaluate(toId, toPort, out, { ...ctx, depth: depth + 1 });
    }
  }

  _evaluate(nodeId, inPort, out, ctx) {
    const n = this.nodeMap.get(nodeId);
    if (!n) return;
    const c = n.config || {};

    switch (n.type) {
      case NodeType.CONDITION: {
        const dev = this.state.devices?.[c.deviceId];
        const actual = dev ? dev[c.state] : undefined;
        const pass = compare(actual, c.op, c.value);
        this._emitTrace(out, n.id, pass ? 'true' : 'false', { actual, expected: c.value, op: c.op });
        this._propagate(n.id, pass ? 'true' : 'false', out, ctx);
        break;
      }

      case NodeType.GATE: {
        const result = this._evalGate(n, inPort);
        this._emitTrace(out, n.id, result ? 'true' : 'false', { op: c.op, port: inPort });
        if (result) this._propagate(n.id, 'out', out, ctx);
        break;
      }

      case NodeType.DELAY: {
        this.pendingTimers.push({
          nodeId: n.id,
          due: Date.now() + (c.ms || 0),
          depth: ctx.depth || 0
        });
        this._emitTrace(out, n.id, 'delay-scheduled', { ms: c.ms });
        break;
      }

      case NodeType.SET_VAR: {
        if (c.mode === 'inc') this.vars[c.name] = (this.vars[c.name] || 0) + 1;
        else if (c.mode === 'toggle') this.vars[c.name] = !this.vars[c.name];
        else this.vars[c.name] = c.value;
        this._emitTrace(out, n.id, 'var-set', { name: c.name, value: this.vars[c.name] });
        this._propagate(n.id, 'out', out, ctx);
        break;
      }

      case NodeType.DEVICE_ACTION: {
        // 同步更新权威状态表
        const dev = this.state.devices?.[c.deviceId];
        if (dev) applyActionToState(dev, c.action, c.params || {});
        this._emitTrace(out, n.id, 'action', { deviceId: c.deviceId, action: c.action });
        out.cmds.push(this._mkCmd('device.exec', `device:${c.deviceId}`, {
          deviceId: c.deviceId,
          action: c.action,
          params: c.params || {},
          instant: !!c.instant
        }));
        this._propagate(n.id, 'done', out, ctx);
        break;
      }

      case NodeType.CONNECTOR_ACTION: {
        const conn = this.state.connectors?.[c.connectorId];
        if (conn && c.params) Object.assign(conn, c.params);
        this._emitTrace(out, n.id, 'action', { connectorId: c.connectorId, action: c.action });
        out.cmds.push(this._mkCmd('connector.exec', `connector:${c.connectorId}`, {
          connectorId: c.connectorId,
          action: c.action,
          params: c.params || {},
          instant: !!c.instant
        }));
        this._propagate(n.id, 'done', out, ctx);
        break;
      }

      case NodeType.SCENE_ACTION: {
        if (c.action === 'setLighting' && c.params?.mode) {
          this.state.scene = this.state.scene || {};
          this.state.scene.lighting = c.params.mode;
        }
        this._emitTrace(out, n.id, 'action', { sceneId: c.sceneId, action: c.action });
        out.cmds.push(this._mkCmd('scene.exec', `scene:${c.sceneId}`, {
          sceneId: c.sceneId,
          action: c.action,
          params: c.params || {},
          instant: !!c.instant
        }));
        this._propagate(n.id, 'done', out, ctx);
        break;
      }

      case NodeType.CAMERA_FOCUS: {
        this._emitTrace(out, n.id, 'action', { deviceId: c.deviceId, viewpoint: c.viewpoint });
        out.cmds.push(this._mkCmd('camera.focus', `device:${c.deviceId}`, {
          deviceId: c.deviceId,
          viewpoint: c.viewpoint,
          duration: c.duration ?? 0.8
        }));
        this._propagate(n.id, 'done', out, ctx);
        break;
      }

      default:
        this._emitTrace(out, n.id, 'unhandled', { type: n.type });
    }
  }

  /**
   * 逻辑门求值。
   * 状态按「事件批次」累积：同一事件触发的多条分支汇入同一个门时，
   * AND 需要 a、b 都在本批次到过；OR 任一到过即通过；NOT 收到信号即阻断（取反）。
   */
  _evalGate(n, inPort) {
    const c = n.config || {};
    if (c.op === 'not') return false; // NOT：收到信号 → 输出 false（阻断下游）

    const g = this._gateState[n.id] || (this._gateState[n.id] = { a: false, b: false });
    g[inPort] = true;
    if (c.op === 'and') return g.a && g.b;
    if (c.op === 'or') return g.a || g.b;
    return false;
  }

  _mkCmd(type, target, payload) {
    return {
      type,
      source: 'logic',
      target,
      cmdId: this.io.nextCmdId(),
      seq: this.io.nextSeq(),
      payload,
      timestamp: Date.now()
    };
  }
}

function compare(actual, op, expected) {
  switch (op) {
    case 'eq': return actual === expected;
    case 'ne': return actual !== expected;
    case 'gt': return Number(actual) > Number(expected);
    case 'gte': return Number(actual) >= Number(expected);
    case 'lt': return Number(actual) < Number(expected);
    case 'lte': return Number(actual) <= Number(expected);
    default: return false;
  }
}

/**
 * 把动作结果同步到权威状态表（与设备插件的 actions 语义保持一致）。
 * 未知动作保持状态不变，由 validateFlow 在加载时拦截。
 */
function applyActionToState(dev, action, params) {
  switch (action) {
    case 'setBreaker': dev.breakerClosed = !!params.closed; break;
    case 'setDoor': dev.doorOpen = !!params.open; break;
    case 'setAlarm': dev.alarm = params.level || 'normal'; break;
    case 'setVoltage': dev.voltage = Number(params.value) || 0; break;
    case 'setEnergized': dev.energized = !!params.energized; break;
    default: break;
  }
}

export { compare, applyActionToState };
