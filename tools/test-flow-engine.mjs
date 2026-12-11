/**
 * flow.json 解释执行引擎无头测试。
 * 不需要浏览器，直接用 JSON 序列断言输出指令与 trace。
 *
 * 运行：node tools/test-flow-engine.mjs
 */

import { FlowEngine, validateFlow, NodeType, NODE_SPECS } from '../services/logic/flow-engine.mjs';

let pass = 0;
let fail = 0;

function ok(cond, name, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

function makeIo() {
  let s = 0;
  let c = 0;
  return { nextSeq: () => ++s, nextCmdId: () => `cmd_${++c}` };
}

function freshState() {
  return {
    scene: { lighting: 'normal' },
    devices: {
      cab_01: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true },
      cab_02: { doorOpen: false, breakerClosed: true, voltage: 10, alarm: 'normal', energized: true }
    },
    connectors: { bus_01: { energized: true, flow: 'forward', alarm: 'normal' } }
  };
}

// 能力清单（来自设备/连线/场景插件的 meta）
const CAPS = {
  devices: {
    cab_01: {
      viewpoints: { front: {}, panel: {} },
      capabilities: {
        parts: [
          { id: 'door_front', events: ['click'] },
          { id: 'breaker_main', events: ['click'] },
          { id: 'voltage_knob', events: ['drag'], drag: { mode: 'rotate', axis: 'z', range: [0, 270] } }
        ],
        actions: [
          { id: 'setBreaker', params: { closed: { type: 'boolean' } } },
          { id: 'setDoor', params: { open: { type: 'boolean' } } },
          { id: 'setAlarm', params: { level: { type: 'enum', values: ['normal', 'warn', 'fault'] } } },
          { id: 'setVoltage', params: { value: { type: 'number' } } },
          { id: 'setEnergized', params: { energized: { type: 'boolean' } } }
        ],
        states: {
          doorOpen: { type: 'boolean' },
          breakerClosed: { type: 'boolean' },
          voltage: { type: 'number' },
          alarm: { type: 'string' },
          energized: { type: 'boolean' }
        }
      }
    },
    cab_02: {
      viewpoints: { front: {} },
      capabilities: {
        parts: [{ id: 'breaker_main', events: ['click'] }],
        actions: [{ id: 'setEnergized', params: { energized: { type: 'boolean' } } }],
        states: { energized: { type: 'boolean' } }
      }
    }
  },
  connectors: {
    bus_01: { capabilities: { actions: [{ id: 'setFlow', params: {} }] } }
  },
  scenes: {
    'power-room': { capabilities: { actions: [{ id: 'setLighting', params: { mode: { type: 'enum', values: ['normal', 'emergency'] } } }] } }
  }
};

const click = (deviceId, partId) => ({
  type: 'interact.click', source: 'interaction', payload: { deviceId, partId }
});

// ===========================================================================
console.log('\n── 图谱校验：结构合法性 ──');
{
  const r = validateFlow({ nodes: 'bad', edges: [] });
  ok(!r.ok && r.errors.some((e) => e.includes('nodes')), 'nodes 非数组被拒');

  const r2 = validateFlow({
    nodes: [{ id: 'a', type: 'deviceEvent' }, { id: 'a', type: 'condition' }],
    edges: []
  }, CAPS);
  ok(!r2.ok && r2.errors.some((e) => e.includes('重复')), '重复节点 id 被拒');

  const r3 = validateFlow({ nodes: [{ id: 'a', type: 'unknownType' }], edges: [] }, CAPS);
  ok(!r3.ok && r3.errors.some((e) => e.includes('类型未知')), '未知节点类型被拒');
}

console.log('\n── 图谱校验：端口存在性 ──');
{
  const r = validateFlow({
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'cond', type: 'condition', config: { deviceId: 'cab_01', state: 'breakerClosed', op: 'eq', value: true } }
    ],
    edges: [{ from: 'ev:badPort', to: 'cond:in' }]
  }, CAPS);
  ok(!r.ok && r.errors.some((e) => e.includes('无输出口')), '不存在的输出口被拒');

  const r2 = validateFlow({
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } }
    ],
    edges: [{ from: 'ev:out', to: 'act:badPort' }]
  }, CAPS);
  ok(!r2.ok && r2.errors.some((e) => e.includes('无输入口')), '不存在的输入口被拒');

  // 触发节点不接受输入
  const r3 = validateFlow({
    nodes: [
      { id: 'ev1', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'ev2', type: 'deviceEvent', config: { deviceId: 'cab_02', partId: 'breaker_main' } }
    ],
    edges: [{ from: 'ev1:out', to: 'ev2:out' }]
  }, CAPS);
  ok(!r3.ok && r3.errors.some((e) => e.includes('触发节点')), '触发节点不接受输入');
}

console.log('\n── 编排层红线：只能操作声明过的抽象能力 ──');
{
  // 未声明的动作
  const r = validateFlow({
    nodes: [{ id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setMeshRotation', params: {} } }],
    edges: []
  }, CAPS);
  ok(!r.ok && r.errors.some((e) => e.includes('未声明动作')), '未声明的动作被拒（禁止底层 3D 操作）');

  // 未声明的参数
  const r2 = validateFlow({
    nodes: [{ id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { meshColor: '#f00' } } }],
    edges: []
  }, CAPS);
  ok(!r2.ok && r2.errors.some((e) => e.includes('无参数')), '未声明的参数被拒');

  // 参数类型不符
  const r3 = validateFlow({
    nodes: [{ id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: 'yes' } } }],
    edges: []
  }, CAPS);
  ok(!r3.ok && r3.errors.some((e) => e.includes('boolean')), '参数类型不符被拒');

  // 枚举越界
  const r4 = validateFlow({
    nodes: [{ id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'explode' } } }],
    edges: []
  }, CAPS);
  ok(!r4.ok && r4.errors.some((e) => e.includes('之一')), '枚举越界被拒');

  // 未声明的部件事件
  const r5 = validateFlow({
    nodes: [{ id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main', event: 'drag' } }],
    edges: []
  }, CAPS);
  ok(!r5.ok && r5.errors.some((e) => e.includes('不支持事件')), '部件不支持的事件被拒');

  // 未声明的状态
  const r6 = validateFlow({
    nodes: [{ id: 'c', type: 'condition', config: { deviceId: 'cab_01', state: 'meshRotationY', op: 'eq', value: 1 } }],
    edges: []
  }, CAPS);
  ok(!r6.ok && r6.errors.some((e) => e.includes('未声明状态')), '未声明的状态被拒（禁止读底层变换）');

  // 未声明的视角
  const r7 = validateFlow({
    nodes: [{ id: 'cam', type: 'cameraFocus', config: { deviceId: 'cab_01', viewpoint: 'insideMesh' } }],
    edges: []
  }, CAPS);
  ok(!r7.ok && r7.errors.some((e) => e.includes('未声明视角')), '未声明的视角被拒');

  // 未知设备
  const r8 = validateFlow({
    nodes: [{ id: 'act', type: 'deviceAction', config: { deviceId: 'cab_99', action: 'setBreaker', params: {} } }],
    edges: []
  }, CAPS);
  ok(!r8.ok && r8.errors.some((e) => e.includes('不在能力清单')), '未知设备被拒');
}

console.log('\n── 图谱校验：环检测 ──');
{
  const r = validateFlow({
    nodes: [
      { id: 'a', type: 'condition', config: { deviceId: 'cab_01', state: 'doorOpen', op: 'eq', value: true } },
      { id: 'b', type: 'condition', config: { deviceId: 'cab_01', state: 'doorOpen', op: 'eq', value: false } }
    ],
    edges: [{ from: 'a:true', to: 'b:in' }, { from: 'b:true', to: 'a:in' }]
  }, CAPS);
  ok(!r.ok && r.errors.some((e) => e.includes('环')), '环被检测并拒绝');
}

console.log('\n── 合法图谱通过校验 ──');
{
  const r = validateFlow({
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'cond', type: 'condition', config: { deviceId: 'cab_01', state: 'breakerClosed', op: 'eq', value: true } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } }
    ],
    edges: [{ from: 'ev:out', to: 'cond:in' }, { from: 'cond:true', to: 'act:in' }]
  }, CAPS);
  ok(r.ok, '合法图谱通过', r.errors.join('; '));
}

// ===========================================================================
console.log('\n── 执行：事件触发 → 条件判断 → 设备动作 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'cond', type: 'condition', config: { deviceId: 'cab_01', state: 'breakerClosed', op: 'eq', value: true } },
      { id: 'open', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } },
      { id: 'alarm', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'fault' } } }
    ],
    edges: [
      { from: 'ev:out', to: 'cond:in' },
      { from: 'cond:true', to: 'open:in' },
      { from: 'open:done', to: 'alarm:in' }
    ]
  };
  const st = freshState();
  const io = makeIo();
  const eng = new FlowEngine({ flow, state: st, io });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));

  ok(r.cmds.length === 2, '产出 2 条指令', String(r.cmds.length));
  ok(r.cmds[0].type === 'device.exec' && r.cmds[0].payload.action === 'setBreaker', '第 1 条是分闸');
  ok(r.cmds[1].type === 'device.exec' && r.cmds[1].payload.action === 'setAlarm', '第 2 条是告警（动作链继续）');
  ok(st.devices.cab_01.breakerClosed === false, '权威状态已同步');
  ok(st.devices.cab_01.alarm === 'fault', '告警状态已同步');
  ok(r.trace.some((t) => t.nodeId === 'ev' && t.status === 'fired'), 'trace 记录触发');
  ok(r.trace.some((t) => t.nodeId === 'cond' && t.status === 'true'), 'trace 记录条件为真');
  ok(r.trace.some((t) => t.status === 'edge-flow'), 'trace 记录连线流动');

  // seq 单调
  const seqs = r.cmds.map((c) => c.seq);
  ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]), 'seq 单调递增', JSON.stringify(seqs));
  ok(r.cmds.every((c) => c.source === 'logic' && c.cmdId), 'source 与 cmdId 完整');
}

console.log('\n── 执行：条件为假走 false 分支 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'cond', type: 'condition', config: { deviceId: 'cab_01', state: 'doorOpen', op: 'eq', value: true } },
      { id: 't', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'fault' } } },
      { id: 'f', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
    ],
    edges: [
      { from: 'ev:out', to: 'cond:in' },
      { from: 'cond:true', to: 't:in' },
      { from: 'cond:false', to: 'f:in' }
    ]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.cmds.length === 1 && r.cmds[0].payload.params.level === 'warn', '只走 false 分支');
  ok(r.trace.some((t) => t.nodeId === 'cond' && t.status === 'false'), 'trace 记录条件为假');
}

console.log('\n── 执行：条件比较运算符 ──');
{
  const ops = [
    ['eq', 10, 10, true], ['eq', 10, 9, false],
    ['ne', 10, 9, true], ['ne', 10, 10, false],
    ['gt', 11, 10, true], ['gt', 10, 10, false],
    ['gte', 10, 10, true], ['lt', 9, 10, true], ['lte', 10, 10, true]
  ];
  for (const [op, actual, expected, want] of ops) {
    const flow = {
      nodes: [
        { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
        { id: 'c', type: 'condition', config: { deviceId: 'cab_01', state: 'voltage', op, value: expected } },
        { id: 'a', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
      ],
      edges: [{ from: 'ev:out', to: 'c:in' }, { from: 'c:true', to: 'a:in' }]
    };
    const st = freshState();
    st.devices.cab_01.voltage = actual;
    const eng = new FlowEngine({ flow, state: st, io: makeIo() });
    const r = eng.handleEvent(click('cab_01', 'breaker_main'));
    ok(r.cmds.length === 1 === want, `op ${op}：${actual} ${op} ${expected} → ${want}`);
  }
}

console.log('\n── 执行：逻辑门 AND / OR / NOT ──');
{
  // OR：任一分支到达即通过
  const orFlow = {
    nodes: [
      { id: 'evA', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'evB', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'door_front' } },
      { id: 'gate', type: 'gate', config: { op: 'or' } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
    ],
    edges: [
      { from: 'evA:out', to: 'gate:a' },
      { from: 'evB:out', to: 'gate:b' },
      { from: 'gate:out', to: 'act:in' }
    ]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow: orFlow, state: st, io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.cmds.length === 1, 'OR：单路到达即触发');

  // AND：需两路都到
  const andFlow = {
    ...orFlow,
    nodes: orFlow.nodes.map((n) => (n.id === 'gate' ? { ...n, config: { op: 'and' } } : n))
  };
  const st2 = freshState();
  const eng2 = new FlowEngine({ flow: andFlow, state: st2, io: makeIo() });
  const r2 = eng2.handleEvent(click('cab_01', 'breaker_main'));
  ok(r2.cmds.length === 0, 'AND：单路到达不触发');
  ok(r2.trace.some((t) => t.nodeId === 'gate' && t.status === 'false'), 'AND：trace 记录未满足');

  // NOT：收到信号即阻断
  const notFlow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'gate', type: 'gate', config: { op: 'not' } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'fault' } } }
    ],
    edges: [{ from: 'ev:out', to: 'gate:a' }, { from: 'gate:out', to: 'act:in' }]
  };
  const st3 = freshState();
  const eng3 = new FlowEngine({ flow: notFlow, state: st3, io: makeIo() });
  const r3 = eng3.handleEvent(click('cab_01', 'breaker_main'));
  ok(r3.cmds.length === 0, 'NOT：收到信号即阻断下游');
}

console.log('\n── 执行：延时器 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'd', type: 'delay', config: { ms: 100 } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
    ],
    edges: [{ from: 'ev:out', to: 'd:in' }, { from: 'd:out', to: 'act:in' }]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.cmds.length === 0, '延时未到不产出指令');
  ok(r.trace.some((t) => t.status === 'delay-scheduled'), 'trace 记录延时已排程');
  ok(eng.pendingTimers.length === 1, '存在挂起的延时器');

  const r2 = eng.tick(Date.now() + 500);
  ok(r2.cmds.length === 1 && r2.cmds[0].payload.action === 'setAlarm', '延时到点后触发');
  ok(r2.trace.some((t) => t.status === 'delay-fired'), 'trace 记录延时触发');
  ok(eng.pendingTimers.length === 0, '延时器已清空');
}

console.log('\n── 执行：状态变量 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'v1', type: 'setVar', config: { name: 'count', mode: 'inc' } },
      { id: 'v2', type: 'setVar', config: { name: 'flag', value: 'done', mode: 'set' } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
    ],
    edges: [
      { from: 'ev:out', to: 'v1:in' },
      { from: 'v1:out', to: 'v2:in' },
      { from: 'v2:out', to: 'act:in' }
    ]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(eng.vars.count === 1, 'inc 变量自增');
  ok(eng.vars.flag === 'done', 'set 变量赋值');
  eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(eng.vars.count === 2, '跨事件累积');
}

console.log('\n── 执行：连线动作 / 场景动作 / 视角对焦 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'conn', type: 'connectorAction', config: { connectorId: 'bus_01', action: 'setFlow', params: { energized: false, flow: 'stop', alarm: 'fault' } } },
      { id: 'scene', type: 'sceneAction', config: { sceneId: 'power-room', action: 'setLighting', params: { mode: 'emergency' } } },
      { id: 'cam', type: 'cameraFocus', config: { deviceId: 'cab_01', viewpoint: 'panel', duration: 0.5 } }
    ],
    edges: [
      { from: 'ev:out', to: 'conn:in' },
      { from: 'conn:done', to: 'scene:in' },
      { from: 'scene:done', to: 'cam:in' }
    ]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.cmds.some((c) => c.type === 'connector.exec'), '产出连线指令');
  ok(r.cmds.some((c) => c.type === 'scene.exec'), '产出场景指令');
  ok(r.cmds.some((c) => c.type === 'camera.focus'), '产出视角指令');
  ok(st.connectors.bus_01.energized === false, '连线权威状态已同步');
  ok(st.scene.lighting === 'emergency', '场景权威状态已同步');
  ok(r.cmds.find((c) => c.type === 'camera.focus').payload.viewpoint === 'panel', '视角名称正确');
}

console.log('\n── 执行：onStart 流程启动 ──');
{
  const flow = {
    nodes: [
      { id: 'start', type: 'onStart' },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setAlarm', params: { level: 'warn' } } }
    ],
    edges: [{ from: 'start:out', to: 'act:in' }]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  const r = eng.runStart();
  ok(r.cmds.length === 1 && r.cmds[0].payload.action === 'setAlarm', '启动时触发一次');
  ok(r.trace.some((t) => t.nodeId === 'start' && t.status === 'fired'), 'trace 记录启动');
}

console.log('\n── 执行：事件不匹配 ──');
{
  const flow = {
    nodes: [{ id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } }],
    edges: []
  };
  const eng = new FlowEngine({ flow, state: freshState(), io: makeIo() });
  const r = eng.handleEvent(click('cab_02', 'breaker_main'));
  ok(r.cmds.length === 0 && r.trace.some((t) => t.status === 'unmatched'), '设备不匹配则不触发');
  const r2 = eng.handleEvent(click('cab_01', 'door_front'));
  ok(r2.cmds.length === 0, '部件不匹配则不触发');
  const r3 = eng.handleEvent({ type: 'interact.hover', payload: { deviceId: 'cab_01', partId: 'breaker_main' } });
  ok(r3.cmds.length === 0, '事件类型不匹配则不触发');
}

console.log('\n── 执行：一条连线扇出到多个动作（并发派发） ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'a1', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } },
      { id: 'a2', type: 'deviceAction', config: { deviceId: 'cab_02', action: 'setEnergized', params: { energized: false } } },
      { id: 'a3', type: 'sceneAction', config: { sceneId: 'power-room', action: 'setLighting', params: { mode: 'emergency' } } }
    ],
    edges: [
      { from: 'ev:out', to: 'a1:in' },
      { from: 'ev:out', to: 'a2:in' },
      { from: 'ev:out', to: 'a3:in' }
    ]
  };
  const st = freshState();
  const eng = new FlowEngine({ flow, state: st, io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.cmds.length === 3, '扇出 3 条并发指令', String(r.cmds.length));
  const seqs = r.cmds.map((c) => c.seq);
  ok(new Set(seqs).size === 3 && seqs.every((v, i) => i === 0 || v > seqs[i - 1]), '并发指令 seq 唯一且递增');
}

console.log('\n── 执行：深度保护（防失控递归） ──');
{
  // 构造一条超长链（无环，但深度超过 64）
  const nodes = [{ id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } }];
  const edges = [];
  for (let i = 0; i < 80; i++) {
    nodes.push({ id: `s${i}`, type: 'setVar', config: { name: 'x', value: i, mode: 'set' } });
    edges.push({ from: i === 0 ? 'ev:out' : `s${i - 1}:out`, to: `s${i}:in` });
  }
  const eng = new FlowEngine({ flow: { nodes, edges }, state: freshState(), io: makeIo() });
  const r = eng.handleEvent(click('cab_01', 'breaker_main'));
  ok(r.trace.some((t) => t.status === 'depth-exceeded'), '超深链路被截断');
}

console.log('\n── 确定性：同一输入序列产生同一输出 ──');
{
  const flow = {
    nodes: [
      { id: 'ev', type: 'deviceEvent', config: { deviceId: 'cab_01', partId: 'breaker_main' } },
      { id: 'act', type: 'deviceAction', config: { deviceId: 'cab_01', action: 'setBreaker', params: { closed: false } } }
    ],
    edges: [{ from: 'ev:out', to: 'act:in' }]
  };
  const run = () => {
    const eng = new FlowEngine({ flow, state: freshState(), io: makeIo() });
    const r = eng.handleEvent(click('cab_01', 'breaker_main'));
    return r.cmds.map((c) => `${c.type}|${c.payload.action}|${c.seq}`);
  };
  ok(JSON.stringify(run()) === JSON.stringify(run()), '两次执行输出完全一致');
}

console.log('\n── 节点规格完整性 ──');
{
  ok(Object.keys(NODE_SPECS).length === 10, '共 10 种节点类型', String(Object.keys(NODE_SPECS).length));
  for (const [type, spec] of Object.entries(NODE_SPECS)) {
    ok(!!spec.category && !!spec.label, `${type} 规格完整`);
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
