/**
 * 第二套逻辑服务（故障应急演练）无头测试。
 * 验证：与 monitor 同协议、规则不同、可确定性断言。
 *
 * 运行：node tools/test-drill.mjs
 */

import { handleDrill, initialDrillState, buildSnapshot, expandSnapshot, STEPS } from '../services/logic/drill.mjs';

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

const click = (deviceId, partId) => ({
  type: 'interact.click', source: 'interaction:pc-orbit', payload: { deviceId, partId }
});

console.log('\n── D1 开局故障注入 ──');
{
  const st = initialDrillState();
  ok(st.devices.cab_01.energized === false, 'cab_01 开局失电');
  ok(st.devices.cab_01.alarm === 'fault', 'cab_01 开局故障告警');
  ok(st.scene.lighting === 'emergency', '开局应急照明');
  ok(st.connectors.bus_01.energized === false, '母线开局失电');
  ok(st.drill.step === 0 && st.drill.score === 100, '演练从第 0 步、满分开始');
}

console.log('\n── D2 正确流程（按序三步） ──');
{
  const st = initialDrillState();
  const io = makeIo();

  const r1 = handleDrill(st, click('cab_01', 'door_front'), io);
  ok(r1.cmds.some((c) => c.payload.action === 'setDoor' && c.payload.params.open === true), '步骤① 下发开门');
  ok(st.drill.step === 1, '推进到步骤 2');
  ok(st.drill.score === 100, '正确操作不扣分');

  const r2 = handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(r2.cmds.some((c) => c.payload.action === 'setBreaker' && c.payload.params.closed === false), '步骤② 下发分闸');
  ok(st.drill.step === 2, '推进到步骤 3');

  const r3 = handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(st.drill.finished === true, '步骤③ 后演练结束');
  ok(st.devices.cab_01.energized === true, '恢复送电');
  ok(st.devices.cab_02.energized === true, '下游恢复带电');
  ok(st.scene.lighting === 'normal', '照明恢复常态');
  ok(st.connectors.bus_01.energized === true && st.connectors.bus_01.flow === 'forward', '母线恢复送电');
  ok(r3.cmds.some((c) => c.type === 'connector.exec'), '下发母线指令');
  ok(r3.cmds.some((c) => c.type === 'scene.exec'), '下发照明指令');
  ok(r3.cmds.some((c) => c.type === 'logic.trace' && c.payload.nodeId === 'drill:complete'), '下发完成汇总');
}

console.log('\n── D3 顺序错误扣分且不推进 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  // 当前应「开门」，却直接拉断路器
  const r = handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(st.drill.step === 0, '流程不推进');
  ok(st.drill.score === 90, '扣 10 分', String(st.drill.score));
  ok(st.drill.mistakes === 1, '记录 1 次失误');
  ok(!r.cmds.some((c) => c.type === 'device.exec'), '不下发设备动作');
  ok(r.cmds.some((c) => c.type === 'logic.trace' && c.payload.status === 'penalized'), '下发扣分提示');
  ok(st.devices.cab_01.breakerClosed === true, '设备状态未被错误改变');
}

console.log('\n── D3b 连续失误分数下限为 0 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  for (let i = 0; i < 15; i++) handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(st.drill.score === 0, '分数下限 0', String(st.drill.score));
  ok(st.drill.mistakes === 15, '失误次数累计');
}

console.log('\n── D4 演练结束后不再响应 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  handleDrill(st, click('cab_01', 'door_front'), io);
  handleDrill(st, click('cab_01', 'breaker_main'), io);
  handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(st.drill.finished === true, '已完成');
  const r = handleDrill(st, click('cab_01', 'door_front'), io);
  ok(r.cmds.length === 0, '结束后无指令');
  ok(r.trace.some((t) => t.nodeId === 'drill:finished'), 'trace 记录已结束');
}

console.log('\n── 非演练对象与无关事件被忽略 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  const r1 = handleDrill(st, click('cab_02', 'breaker_main'), io);
  ok(r1.cmds.length === 0 && st.drill.step === 0, 'cab_02 操作被忽略');
  const r2 = handleDrill(st, { type: 'interact.hover', payload: { deviceId: 'cab_01', partId: 'door_front' } }, io);
  ok(r2.cmds.length === 0, 'hover 被忽略');
  const r3 = handleDrill(st, click('cab_99', 'door_front'), io);
  ok(r3.cmds.length === 0, '未知设备被忽略');
}

console.log('\n── 快照同步 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  const snap = buildSnapshot(st, io);
  ok(snap[0].payload.mode === 'drill', '快照标记 drill 模式');
  ok(snap[0].payload.instant === true, '强制 instant');
  ok(snap[0].payload.drill.score === 100, '携带演练进度');
  const exp = expandSnapshot(st, io);
  ok(exp.every((c) => c.payload.instant === true), '展开指令全部 instant');
  ok(exp.some((c) => c.type === 'connector.exec'), '覆盖母线连线');
  ok(exp.some((c) => c.type === 'scene.exec'), '覆盖场景照明');
  ok(exp.some((c) => c.type === 'device.setState' && c.payload.deviceId === 'cab_01'), '覆盖 cab_01');
}

console.log('\n── seq 单调递增与 cmdId 完整性 ──');
{
  const st = initialDrillState();
  const io = makeIo();
  const all = [];
  for (const part of ['door_front', 'breaker_main', 'breaker_main']) {
    const { cmds } = handleDrill(st, click('cab_01', part), io);
    all.push(...cmds);
  }
  const seqs = all.map((c) => c.seq);
  ok(seqs.every((v, i) => i === 0 || v > seqs[i - 1]), 'seq 严格单调递增', JSON.stringify(seqs));
  ok(all.every((c) => typeof c.cmdId === 'string' && c.cmdId.length > 0), '每条指令携带 cmdId');
  ok(all.every((c) => c.source === 'logic'), 'source 均为 logic');
}

console.log('\n── 确定性：同一输入序列产生同一输出 ──');
{
  const run = () => {
    const st = initialDrillState();
    const io = makeIo();
    const out = [];
    for (const part of ['breaker_main', 'door_front', 'breaker_main', 'breaker_main']) {
      const { cmds } = handleDrill(st, click('cab_01', part), io);
      out.push(...cmds.map((c) => `${c.type}|${c.payload.action || c.payload.nodeId || ''}|${c.seq}`));
    }
    return out;
  };
  ok(JSON.stringify(run()) === JSON.stringify(run()), '两次执行输出完全一致');
}

console.log('\n── 与 monitor 模式的规则差异（关键验证） ──');
{
  // 同一操作「cab_01 拉开断路器」：monitor 直接执行，drill 因顺序错误拒绝
  const st = initialDrillState();
  const io = makeIo();
  const r = handleDrill(st, click('cab_01', 'breaker_main'), io);
  ok(!r.cmds.some((c) => c.type === 'device.exec'), 'drill 拒绝（需先开门）');
  ok(st.drill.mistakes === 1, '记为失误');
  ok(STEPS.length === 3, '演练共 3 步');
}

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
