/**
 * 逻辑微服务无头测试：不需要浏览器与 3D 画面，
 * 直接用输入事件 JSON 序列断言输出指令 JSON（含 cmdId 与 seq 顺序）。
 *
 * 运行：node tools/test-logic.mjs
 */

import { handleInteract, buildSnapshot, expandSnapshot } from '../services/logic/server.mjs';

let pass = 0;
let fail = 0;

function ok(cond, name, detail = '') {
  if (cond) { pass += 1; console.log(`  ✅ ${name}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
}

function makeIo() {
  let s = 0;
  let c = 0;
  return { nextSeq: () => ++s, nextCmdId: () => `cmd_${++c}`, _seq: () => s };
}

function freshState() {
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

const click = (deviceId, partId) => ({
  type: 'interact.click', source: 'interaction:pc-orbit', payload: { deviceId, partId }
});
const drag = (deviceId, partId, physical, phase = 'move') => ({
  type: 'interact.drag', source: 'interaction:pc-orbit',
  payload: { deviceId, partId, value: physical / 270, physical, phase }
});

console.log('\n── R1 上游分闸 → 下游失电 + 应急照明 ──');
{
  const st = freshState();
  const io = makeIo();
  const { cmds } = handleInteract(st, click('cab_01', 'breaker_main'), io);
  const byType = (t) => cmds.filter((c) => c.type === t);
  ok(cmds.length > 0, '产生了指令');
  ok(byType('device.exec').some((c) => c.payload.deviceId === 'cab_01' && c.payload.action === 'setBreaker' && c.payload.params.closed === false), 'cab_01 分闸指令');
  ok(byType('device.exec').some((c) => c.payload.deviceId === 'cab_02' && c.payload.action === 'setEnergized' && c.payload.params.energized === false), 'cab_02 失电指令');
  ok(byType('scene.exec').some((c) => c.payload.action === 'setLighting' && c.payload.params.mode === 'emergency'), '房间切应急照明');
  ok(byType('connector.exec').some((c) => c.payload.connectorId === 'bus_01' && c.payload.params.energized === false && c.payload.params.flow === 'stop'), '母线停流指令');
  ok(st.devices.cab_01.energized === false && st.devices.cab_02.energized === false, '权威状态：两台均失电');
  ok(st.scene.lighting === 'emergency', '权威状态：应急照明');
  ok(st.connectors.bus_01.energized === false && st.connectors.bus_01.flow === 'stop', '权威状态：母线停流');
  // seq 单调递增
  const seqs = cmds.map((c) => c.seq);
  ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]), 'seq 严格单调递增', JSON.stringify(seqs));
  ok(cmds.every((c) => typeof c.cmdId === 'string' && c.cmdId.length > 0), '每条指令携带 cmdId');
  ok(cmds.every((c) => c.source === 'logic'), 'source 均为 logic');
  ok(cmds.every((c) => c.payload.instant === false), '默认非 instant（走动画）');
}

console.log('\n── R2 上游合闸 → 全线恢复 ──');
{
  const st = freshState();
  st.devices.cab_01.breakerClosed = false;
  st.devices.cab_01.energized = false;
  st.devices.cab_02.energized = false;
  st.scene.lighting = 'emergency';
  const io = makeIo();
  const { cmds } = handleInteract(st, click('cab_01', 'breaker_main'), io);
  ok(cmds.some((c) => c.payload.action === 'setBreaker' && c.payload.params.closed === true), 'cab_01 合闸');
  ok(cmds.some((c) => c.payload.deviceId === 'cab_02' && c.payload.action === 'setEnergized' && c.payload.params.energized === true), 'cab_02 恢复带电');
  ok(cmds.some((c) => c.type === 'scene.exec' && c.payload.params.mode === 'normal'), '照明恢复常态');
  ok(st.devices.cab_01.alarm === 'normal' && st.devices.cab_02.alarm === 'normal', '告警复位');
}

console.log('\n── R3 联锁闭锁：柜门打开时禁止合闸 ──');
{
  const st = freshState();
  st.devices.cab_01.breakerClosed = false;
  st.devices.cab_01.doorOpen = true;
  const io = makeIo();
  const { cmds, trace } = handleInteract(st, click('cab_01', 'breaker_main'), io);
  ok(!cmds.some((c) => c.payload.action === 'setBreaker'), '未下发合闸指令');
  ok(st.devices.cab_01.breakerClosed === false, '状态仍为分闸');
  ok(cmds.some((c) => c.payload.action === 'setAlarm' && c.payload.params.level === 'warn'), '下发注意级告警');
  ok(trace.some((t) => t.nodeId === 'interlock:door-blocked' && t.status === 'blocked'), 'trace 记录联锁闭锁');
}

console.log('\n── R4 电压旋钮拖拽 + 越限告警 ──');
{
  const st = freshState();
  const io = makeIo();
  handleInteract(st, drag('cab_01', 'voltage_knob', 216), io); // 216/270*12 ≈ 9.6kV
  ok(Math.abs(st.devices.cab_01.voltage - 216) < 0.01, '物理值直接作为电压（0..270° 映射 0..12kV）', String(st.devices.cab_01.voltage));
  const { cmds } = handleInteract(st, drag('cab_01', 'voltage_knob', 265, 'end'), io);
  ok(cmds.some((c) => c.payload.action === 'setVoltage'), '下发 setVoltage');
  ok(st.devices.cab_01.alarm === 'fault', '越上限触发故障告警', st.devices.cab_01.alarm);
}

console.log('\n── R4b 失电时旋钮无效 ──');
{
  const st = freshState();
  st.devices.cab_01.energized = false;
  const io = makeIo();
  const { cmds, trace } = handleInteract(st, drag('cab_01', 'voltage_knob', 100), io);
  ok(cmds.length === 0, '无指令下发');
  ok(trace.some((t) => t.nodeId === 'rule:knob-ignored'), 'trace 记录忽略原因');
}

console.log('\n── R5 下游柜分闸不影响上游 ──');
{
  const st = freshState();
  const io = makeIo();
  const { cmds } = handleInteract(st, click('cab_02', 'breaker_main'), io);
  ok(cmds.every((c) => c.payload.deviceId !== 'cab_01'), '无 cab_01 指令');
  ok(!cmds.some((c) => c.type === 'scene.exec'), '房间照明不受影响');
  ok(cmds.some((c) => c.type === 'connector.exec' && c.payload.params.flow === 'stop'), '母线因无回路而停流');
  ok(st.devices.cab_01.energized === true, '上游仍带电');
  ok(st.devices.cab_02.energized === false, '下游自身失电');
}

console.log('\n── 带电开门 → 注意级告警 ──');
{
  const st = freshState();
  const io = makeIo();
  const { cmds } = handleInteract(st, click('cab_01', 'door_front'), io);
  ok(cmds.some((c) => c.payload.action === 'setDoor' && c.payload.params.open === true), '柜门打开');
  ok(st.devices.cab_01.alarm === 'warn', '带电开门触发注意级告警');
}

console.log('\n── 未知设备 / 未知部件容错 ──');
{
  const st = freshState();
  const io = makeIo();
  const r1 = handleInteract(st, click('cab_99', 'breaker_main'), io);
  ok(r1.cmds.length === 0 && r1.trace.some((t) => t.status === 'skipped'), '未知设备被跳过');
  const r2 = handleInteract(st, { type: 'interact.hover', payload: { deviceId: 'cab_01', partId: null } }, io);
  ok(r2.cmds.length === 0, 'hover 不产生指令');
}

console.log('\n── 快照同步（断线重连） ──');
{
  const st = freshState();
  st.devices.cab_01.breakerClosed = false;
  st.devices.cab_01.energized = false;
  st.devices.cab_02.energized = false;
  st.scene.lighting = 'emergency';
  const io = makeIo();
  const snap = buildSnapshot(st, io);
  ok(snap.length === 1 && snap[0].type === 'system.syncSnapshot', '生成单条快照消息');
  ok(snap[0].payload.instant === true, '快照强制 instant=true');
  ok(snap[0].payload.devices.cab_02.energized === false, '快照携带权威终态');
  const expanded = expandSnapshot(st, io);
  ok(expanded.every((c) => c.payload.instant === true), '展开指令全部 instant（瞬间还原，不重播动画）');
  ok(expanded.some((c) => c.type === 'device.setState' && c.payload.deviceId === 'cab_01'), '覆盖 cab_01');
  ok(expanded.some((c) => c.type === 'scene.exec'), '覆盖场景照明');
  const seqs = expanded.map((c) => c.seq);
  ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]), '展开指令 seq 单调递增');
}

console.log('\n── 确定性：同一输入序列产生同一输出序列 ──');
{
  const run = () => {
    const st = freshState();
    const io = makeIo();
    const out = [];
    for (const ev of [click('cab_01', 'breaker_main'), click('cab_02', 'door_front'), drag('cab_01', 'voltage_knob', 200)]) {
      const { cmds } = handleInteract(st, ev, io);
      out.push(...cmds.map((c) => `${c.type}|${c.payload.deviceId || c.payload.sceneId || ''}|${c.payload.action || ''}|${c.seq}`));
    }
    return out;
  };
  const a = run();
  const b = run();
  ok(JSON.stringify(a) === JSON.stringify(b), '两次执行输出完全一致');
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
