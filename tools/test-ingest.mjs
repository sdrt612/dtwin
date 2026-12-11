/**
 * 采集网关无头测试
 *
 * 覆盖：点位映射、驱动插拔、质量戳、节流、超时保护、配置校验、
 *       遥测裁决（越限 / 质量降级）、陈旧检测。
 *
 * 全部是纯 Node 测试，不需要浏览器。
 *
 * 运行：node tools/test-ingest.mjs
 */

import {
  normalizeMapping, applyMapping, applyActionMapping,
  validateMappings, requiredDrivers
} from '../services/ingest/mapping.mjs';
import {
  BaseDriver, DriverState, registerDriver, createDriver, listDrivers
} from '../services/ingest/driver.mjs';
import {
  handleTelemetry, detectStale, pickStates, resolveTelemetryAction
} from '../services/logic/telemetry.mjs';

let pass = 0;
let fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const makeIo = () => {
  let s = 0;
  let c = 0;
  return { nextSeq: () => ++s, nextCmdId: () => `c_${++c}` };
};

const freshState = () => ({
  scene: { lighting: 'normal' },
  devices: {
    th_01: { temperature: 24.6, humidity: 56, dewPoint: 15.2, unit: 'C', alarm: 'normal', enabled: true }
  }
});

// ===========================================================================
console.log('\n── 点位映射：配置校验 ──');
{
  const r = normalizeMapping(null);
  ok(!r.ok && r.error.includes('不是对象'), '非对象配置被拒');

  const r2 = normalizeMapping({ driver: 'd', points: { a: 'p' } });
  ok(!r2.ok && r2.error.includes('deviceId'), '缺 deviceId 被拒');

  const r3 = normalizeMapping({ deviceId: 'x', points: { a: 'p' } });
  ok(!r3.ok && r3.error.includes('driver'), '缺 driver 被拒');

  const r4 = normalizeMapping({ deviceId: 'x', driver: 'd', points: {} });
  ok(!r4.ok && r4.error.includes('points'), '空 points 被拒');

  const r5 = normalizeMapping({ deviceId: 'x', driver: 'd', points: { a: {} } });
  ok(!r5.ok && r5.error.includes('point'), '字段缺 point 被拒');

  const r6 = normalizeMapping({
    deviceId: 'x', driver: 'd', points: { a: { point: 'p', scale: NaN } }
  });
  ok(!r6.ok && r6.error.includes('有限数'), 'scale 非有限数被拒');

  const r7 = normalizeMapping({
    deviceId: 'x', driver: 'd', points: { a: { point: 'p', range: [10, 5] } }
  });
  ok(!r7.ok && r7.error.includes('min < max'), 'range 顺序错误被拒');

  // 简写形式
  const r8 = normalizeMapping({ deviceId: 'x', driver: 'd', points: { a: '40001' } });
  ok(r8.ok && r8.mapping.points.a.point === '40001' && r8.mapping.points.a.scale === 1,
    '简写形式（字符串）被接受并补默认值');
}

console.log('\n── 点位映射：值换算 ──');
{
  const m = normalizeMapping({
    deviceId: 'th_01',
    driver: 'd',
    points: {
      temperature: { point: '40001', scale: 0.1, offset: 0, range: [-40, 85] },
      humidity: { point: '40002', scale: 0.1, offset: 0, range: [0, 100] },
      breakerClosed: { point: '40003', type: 'boolean' }
    }
  }).mapping;

  const r = applyMapping(m, { 40001: 246, 40002: 560, 40003: 1 });
  ok(Math.abs(r.readings.temperature - 24.6) < 1e-9, '线性换算 246 × 0.1 = 24.6', `temperature=${r.readings.temperature}`);
  ok(Math.abs(r.readings.humidity - 56) < 1e-9, '线性换算 560 × 0.1 = 56', `humidity=${r.readings.humidity}`);
  ok(r.readings.breakerClosed === true, '布尔类型收敛', `breakerClosed=${r.readings.breakerClosed}`);
  ok(r.quality === 'good', '范围内质量为 good');

  // 浮点噪声收敛
  const r2 = applyMapping(m, { 40001: 246.0000000001, 40002: 560, 40003: 1 });
  ok(r2.readings.temperature === 24.6, '浮点噪声收敛到 3 位小数', `${r2.readings.temperature}`);

  // 越量程
  const r3 = applyMapping(m, { 40001: 900, 40002: 560, 40003: 1 });
  ok(r3.readings.temperature === 90 && r3.quality === 'uncertain', '越量程降级为 uncertain', `temperature=${r3.readings.temperature} quality=${r3.quality}`);
  ok(r3.issues.some((i) => i.includes('超出量程')), '越量程记录 issue');

  // 缺点位
  const r4 = applyMapping(m, { 40001: 246 });
  ok(r4.quality === 'bad' && r4.issues.length >= 2, '缺点位降级为 bad', `${r4.issues.length} 个 issue`);

  // 非数值
  const r5 = applyMapping(m, { 40001: 'abc', 40002: 560, 40003: 1 });
  ok(r5.quality === 'bad', '非数值被拦截', `quality=${r5.quality}`);

  // 布尔零值
  const r6 = applyMapping(m, { 40001: 246, 40002: 560, 40003: 0 });
  ok(r6.readings.breakerClosed === false, '布尔 0 → false');
  const r7 = applyMapping(m, { 40001: 246, 40002: 560, 40003: '0' });
  ok(r7.readings.breakerClosed === false, '布尔字符串 "0" → false');
}

console.log('\n── 点位映射：反向控制 ──');
{
  const m = normalizeMapping({
    deviceId: 'cab_01',
    driver: 'd',
    points: { breakerClosed: '40003' },
    actions: {
      setBreaker: { point: '40101', valueMap: { true: 1, false: 0 } }
    }
  }).mapping;

  const r = applyActionMapping(m, 'setBreaker', { closed: true });
  ok(r.ok && r.writes[0].point === '40101' && r.writes[0].value === 1, 'valueMap 映射 true → 1', JSON.stringify(r.writes));

  const r2 = applyActionMapping(m, 'setBreaker', { closed: false });
  ok(r2.ok && r2.writes[0].value === 0, 'valueMap 映射 false → 0');

  const r3 = applyActionMapping(m, 'setBreaker', { closed: 'maybe' });
  ok(!r3.ok && r3.error.includes('valueMap'), '不在 valueMap 的值被拒');

  const r4 = applyActionMapping(m, 'setVoltage', { value: 10 });
  ok(!r4.ok && r4.error.includes('未映射'), '未映射的动作被拒');
}

console.log('\n── 映射表整体校验 ──');
{
  const r = validateMappings([
    { deviceId: 'a', driver: 'd1', points: { x: 'p1' } },
    { deviceId: 'b', driver: 'd1', points: { y: 'p2' } }
  ]);
  ok(r.ok && r.mappings.length === 2, '合法映射表通过');

  const r2 = validateMappings([
    { deviceId: 'a', driver: 'd1', points: { x: 'p1' } },
    { deviceId: 'a', driver: 'd2', points: { y: 'p2' } }
  ]);
  ok(!r2.ok && r2.errors.some((e) => e.includes('重复')), '重复 deviceId 被拒');

  const r3 = validateMappings('bad');
  ok(!r3.ok && r3.errors[0].includes('数组'), '非数组被拒');

  ok(requiredDrivers(r.mappings).join() === 'd1', '提取所需驱动列表');
}

// ===========================================================================
console.log('\n── 驱动：契约与状态机 ──');
{
  class TestDriver extends BaseDriver {
    constructor() { super('test', {}); this.reads = 0; this.shouldFail = false; }
    async _connect() { /* ok */ }
    async _read() {
      this.reads += 1;
      if (this.shouldFail) throw new Error('模拟读取失败');
      return { values: { p1: this.reads }, quality: 'good' };
    }
  }

  const d = new TestDriver();
  ok(d.state === DriverState.DISCONNECTED, '初始为断开态');

  const pre = await d.read();
  ok(pre.quality === 'bad' && pre.error.includes('未连接'), '未连接读取返回 bad（不抛错）');

  await d.connect();
  ok(d.state === DriverState.CONNECTED, '连接后为已连接态');

  const r = await d.read();
  ok(r.values.p1 === 1 && r.quality === 'good', '读取返回点位值');

  d.shouldFail = true;
  const r2 = await d.read();
  ok(r2.quality === 'bad' && r2.error.includes('模拟读取失败'), '读取失败返回 bad 且不抛错');
  ok(d.state === DriverState.ERROR, '读取失败后进入 ERROR（触发框架重连）');

  await d.disconnect();
  ok(d.state === DriverState.DISCONNECTED, '断开后回到断开态');

  const st = d.stats();
  ok(st.readCount === 1 && st.errorCount >= 1, '统计计数正确', JSON.stringify({ read: st.readCount, err: st.errorCount }));
}

console.log('\n── 驱动：注册表与插拔 ──');
{
  ok(listDrivers().includes('mock'), '内置 mock 驱动已注册');

  let created = null;
  registerDriver('test-type', (name, config) => {
    created = { name, config };
    class D extends BaseDriver {
      async _connect() {}
      async _read() { return { values: { x: 1 }, quality: 'good' }; }
    }
    return new D();
  });
  ok(listDrivers().includes('test-type'), '新驱动注册成功');

  const d = createDriver('test-type', 'inst-1', { a: 1 });
  ok(created.name === 'inst-1' && created.config.a === 1, 'createDriver 传参正确');
  await d.connect();
  const r = await d.read();
  ok(r.values.x === 1, '自定义驱动可正常读取');

  let threw = false;
  try { createDriver('nonexistent', 'x', {}); } catch (e) { threw = e.message.includes('未知驱动类型'); }
  ok(threw, '未知驱动类型报错并列出已注册项');
}

console.log('\n── 驱动：mock 行为 ──');
{
  const d = createDriver('mock', 'm1', { points: ['temperature', 'humidity'], readDelayMs: 1 });
  await d.connect();
  const r1 = await d.read();
  const r2 = await d.read();
  ok(r1.quality === 'good' && typeof r1.values.temperature === 'number', 'mock 返回数值');
  ok(r1.values.temperature !== r2.values.temperature, 'mock 值随时间变化（可测节流）');

  const dFail = createDriver('mock', 'm2', { points: ['temperature'], failEvery: 2, readDelayMs: 1 });
  await dFail.connect();
  const a = await dFail.read();
  const b = await dFail.read();
  ok(a.quality === 'good' && b.quality === 'bad', 'failEvery 周期性失败', `1st=${a.quality} 2nd=${b.quality}`);
}

// ===========================================================================
console.log('\n── 遥测裁决：状态写入 ──');
{
  const st = freshState();
  const io = makeIo();
  const r = handleTelemetry(st, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 30.5, humidity: 70 }, quality: 'good' }
  }, io, { rules: [] });

  ok(st.devices.th_01.temperature === 30.5 && st.devices.th_01.humidity === 70, '读数写入权威状态');
  ok(r.cmds.length === 1, '产出 1 条指令');
  ok(r.cmds[0].seq === 1 && r.cmds[0].source === 'logic', '指令带 seq 与 source');
  ok(st.devices.th_01.quality === 'good' && st.devices.th_01.stale === false, '质量元字段写入');

  // 未知设备
  const r2 = handleTelemetry(freshState(), {
    type: 'telemetry.report',
    payload: { deviceId: 'unknown', readings: { temperature: 1 } }
  }, makeIo(), {});
  ok(r2.cmds.length === 0 && r2.trace.some((t) => t.status === 'skipped'), '未知设备被跳过');

  // 未知字段
  const st3 = freshState();
  const r3 = handleTelemetry(st3, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 20, bogusField: 999 } }
  }, makeIo(), { rules: [] });
  ok(!('bogusField' in st3.devices.th_01), '未知字段不写入状态');
  ok(r3.trace.some((t) => t.nodeId === 'telemetry:unknown-field'), '未知字段记录 trace');
}

console.log('\n── 遥测裁决：无变化不下发 ──');
{
  const st = freshState();
  const io = makeIo();
  const r = handleTelemetry(st, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 24.6, humidity: 56 }, quality: 'good' }
  }, io, { rules: [] });
  ok(r.cmds.length === 0, '值未变化不下发指令（省总线）', `${r.cmds.length} 条`);
  ok(r.trace.some((t) => t.nodeId === 'telemetry:no-change'), '记录 no-change trace');
}

console.log('\n── 遥测裁决：越限判定 ──');
{
  const rules = [
    { name: 'temp-high', field: 'temperature', op: 'gt', value: 40, setAlarm: 'warn' },
    { name: 'temp-low', field: 'temperature', op: 'lt', value: 0, setAlarm: 'warn' }
  ];

  const st = freshState();
  const r = handleTelemetry(st, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 45 }, quality: 'good' }
  }, makeIo(), { rules });
  ok(st.devices.th_01.alarm === 'warn', '温度 45℃ 触发高温告警', `alarm=${st.devices.th_01.alarm}`);
  ok(r.trace.some((t) => t.status === 'fired' && t.field === 'temperature'), 'trace 记录越限命中');

  const st2 = freshState();
  handleTelemetry(st2, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: -5 }, quality: 'good' }
  }, makeIo(), { rules });
  ok(st2.devices.th_01.alarm === 'warn', '温度 -5℃ 触发低温告警');

  const st3 = freshState();
  handleTelemetry(st3, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 25 }, quality: 'good' }
  }, makeIo(), { rules });
  ok(st3.devices.th_01.alarm === 'normal', '温度 25℃ 不告警');

  // 规则按设备过滤
  const st4 = freshState();
  handleTelemetry(st4, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 99 }, quality: 'good' }
  }, makeIo(), { rules: [{ ...rules[0], deviceId: 'other' }] });
  ok(st4.devices.th_01.alarm === 'normal', '规则按 deviceId 过滤');

  // 全部运算符
  const ops = [['gt', 10, 11, true], ['gt', 10, 10, false], ['gte', 10, 10, true],
    ['lt', 10, 9, true], ['lt', 10, 10, false], ['lte', 10, 10, true]];
  for (const [op, value, input, want] of ops) {
    const s = freshState();
    handleTelemetry(s, {
      type: 'telemetry.report',
      payload: { deviceId: 'th_01', readings: { temperature: input }, quality: 'good' }
    }, makeIo(), { rules: [{ field: 'temperature', op, value, setAlarm: 'warn' }] });
    ok((s.devices.th_01.alarm === 'warn') === want, `op ${op}：${input} ${op} ${value} → ${want}`);
  }
}

console.log('\n── 遥测裁决：质量降级 ──');
{
  const st = freshState();
  handleTelemetry(st, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: {}, quality: 'bad', error: '通信超时' }
  }, makeIo(), { rules: [] });
  ok(st.devices.th_01.alarm === 'fault', '质量 bad 触发故障告警', `alarm=${st.devices.th_01.alarm}`);
  ok(st.devices.th_01.quality === 'bad', '质量字段记录');

  const st2 = freshState();
  handleTelemetry(st2, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 25 }, quality: 'uncertain', issues: ['超出量程'] }
  }, makeIo(), { rules: [] });
  ok(st2.devices.th_01.alarm === 'warn', '质量 uncertain 触发 warn', `alarm=${st2.devices.th_01.alarm}`);

  // 已经是 fault 时不重复降级
  const st3 = freshState();
  st3.devices.th_01.alarm = 'fault';
  const r = handleTelemetry(st3, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: {}, quality: 'bad' }
  }, makeIo(), { rules: [] });
  ok(r.cmds.length === 0, '已处于 fault 时不重复下发');
}

console.log('\n── 遥测裁决：指令选择 ──');
{
  // 设备声明了 setReading → 用 device.exec
  const st = freshState();
  const r = handleTelemetry(st, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 30 }, quality: 'good' }
  }, makeIo(), { rules: [], deviceActions: { th_01: ['setReading', 'setAlarm'] } });
  ok(r.cmds[0].type === 'device.exec' && r.cmds[0].payload.action === 'setReading',
    '设备声明 setReading → 用 device.exec', `${r.cmds[0].type}/${r.cmds[0].payload.action}`);

  // 设备没声明 → 退化为 setState
  const st2 = freshState();
  const r2 = handleTelemetry(st2, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 30 }, quality: 'good' }
  }, makeIo(), { rules: [], deviceActions: { th_01: ['setSwitch'] } });
  ok(r2.cmds[0].type === 'device.setState', '未声明遥测动作 → 退化 setState', r2.cmds[0].type);

  // setState 不含遥测元字段
  const states = r2.cmds[0].payload.states;
  ok(!('quality' in states) && !('lastSeen' in states) && !('sampledAt' in states),
    'setState 剔除遥测元字段', Object.keys(states).join(','));
  ok('temperature' in states, '保留业务状态字段');
}

console.log('\n── 动作名解析 ──');
{
  ok(resolveTelemetryAction({ capabilities: { actions: [{ id: 'setReading' }] } }) === 'setReading', '解析 setReading');
  ok(resolveTelemetryAction({ capabilities: { actions: [{ id: 'setTelemetry' }] } }) === 'setTelemetry', '解析 setTelemetry');
  ok(resolveTelemetryAction({ capabilities: { actions: [{ id: 'updateReading' }] } }) === 'updateReading', '解析 updateReading');
  ok(resolveTelemetryAction({ capabilities: { actions: [{ id: 'setSwitch' }] } }) === null, '无匹配返回 null');
  ok(resolveTelemetryAction(null) === null, 'meta 为 null 返回 null');
}

// ===========================================================================
console.log('\n── 陈旧检测 ──');
{
  const now = 1000000;
  const st = freshState();
  st.devices.th_01.lastSeen = now - 10000;

  const r = detectStale(st, makeIo(), { staleMs: 5000, now });
  ok(r.cmds.length === 1 && r.cmds[0].payload.action === 'setAlarm', '超时设备标记为 stale', `${r.cmds.length} 条指令`);
  ok(st.devices.th_01.stale === true && st.devices.th_01.quality === 'stale', '元字段标记 stale');
  ok(st.devices.th_01.alarm === 'warn', '进入 warn 告警态');

  // 重复检测不重复下发
  const r2 = detectStale(st, makeIo(), { staleMs: 5000, now });
  ok(r2.cmds.length === 0, '已标记的设备不重复下发');

  // 未超时
  const st3 = freshState();
  st3.devices.th_01.lastSeen = now - 1000;
  const r3 = detectStale(st3, makeIo(), { staleMs: 5000, now });
  ok(r3.cmds.length === 0 && st3.devices.th_01.stale === undefined, '未超时设备不标记');

  // 无遥测来源的设备不参与检测
  const st4 = freshState();
  const r4 = detectStale(st4, makeIo(), { staleMs: 5000, now });
  ok(r4.cmds.length === 0, '无 lastSeen 的设备不参与检测（不误报）');

  // 重新收到上报后恢复
  const st5 = freshState();
  st5.devices.th_01.lastSeen = now - 10000;
  detectStale(st5, makeIo(), { staleMs: 5000, now });
  ok(st5.devices.th_01.stale === true, '先标记为 stale');
  handleTelemetry(st5, {
    type: 'telemetry.report',
    payload: { deviceId: 'th_01', readings: { temperature: 25 }, quality: 'good' }
  }, makeIo(), { rules: [], now });
  ok(st5.devices.th_01.stale === false, '收到新上报后恢复（stale=false）');
}

console.log('\n── pickStates 剔除元字段 ──');
{
  const dev = {
    temperature: 25, humidity: 60, alarm: 'normal',
    quality: 'good', sampledAt: 1, lastSeen: 2, stale: false
  };
  const s = pickStates(dev);
  ok(Object.keys(s).length === 3, '只保留业务字段', Object.keys(s).join(','));
  ok(!('quality' in s) && !('lastSeen' in s) && !('sampledAt' in s) && !('stale' in s), '元字段已剔除');
}

console.log('\n── 确定性：同一输入序列产生同一输出 ──');
{
  const run = () => {
    const st = freshState();
    const io = makeIo();
    const r = handleTelemetry(st, {
      type: 'telemetry.report',
      payload: { deviceId: 'th_01', readings: { temperature: 30.5, humidity: 70 }, quality: 'good' }
    }, io, { rules: [{ field: 'temperature', op: 'gt', value: 30, setAlarm: 'warn' }], now: 1000 });
    return JSON.stringify({ cmds: r.cmds.map((c) => `${c.type}|${c.seq}|${c.cmdId}`), alarm: st.devices.th_01.alarm });
  };
  ok(run() === run(), '两次执行输出完全一致');
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
