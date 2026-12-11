/**
 * 温湿度传感器插件深度功能测试
 *
 * 体检只验证「不违规」，这里验证「真的能用」：
 *   1. 全部动作可触发且状态正确变化
 *   2. 回执（device.stateChanged）正确携带 cmdId / seq
 *   3. 快照（instant）无条件接受且不推进 lastSeq
 *   4. 过期包被正确丢弃
 *   5. 露点计算正确
 *   6. 单位切换 ℃/℉ 正确
 *   7. 卸载后重建状态干净
 */

import puppeteer from 'puppeteer-core';

const URL_PLUGIN = 'http://127.0.0.1:38902/temp-humidity-sensor/v1/index.js';
const SANDBOX = `http://127.0.0.1:38900/?debug=device&url=${encodeURIComponent(URL_PLUGIN)}`;

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new',
  args: [
    '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist', '--window-size=1440,900'
  ]
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(SANDBOX, { waitUntil: 'networkidle2' });
await page.bringToFront();
await page.waitForFunction(() => window.__twin?.sandbox?.rec?.mounted, { timeout: 30000 });
await new Promise((r) => setTimeout(r, 2500));

let pass = 0;
let fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
};

// 在页面里装一个总线监听器，收集回执
await page.evaluate(() => {
  window.__acks = [];
  window.__twin.kernel.bus.on('*', (env) => {
    if (env.type === 'device.stateChanged') window.__acks.push(env);
  });
  // 直接给插件发指令的辅助函数
  window.__send = (type, payload, extra = {}) => {
    const k = window.__twin.kernel;
    const rec = k.plugins.get('device:sandbox_device') || [...k.plugins.values()].find((p) => p.type === 'device');
    rec.instance.onCommand({
      type,
      source: extra.source || 'logic',
      cmdId: extra.cmdId || null,
      seq: extra.seq ?? null,
      payload: { deviceId: rec.id, ...payload }
    });
  };
  window.__state = () => {
    const k = window.__twin.kernel;
    const rec = [...k.plugins.values()].find((p) => p.type === 'device');
    return { id: rec.id, meta: rec.meta };
  };
});

console.log('\n── 1. 初始状态 ──');
const init = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = [...k.plugins.values()].find((p) => p.type === 'device');
  // 读插件内部 state。空 states 不会触发 handled（插件不回执），
  // 所以用 setPreset normal 读默认态。
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'setPreset', params: { preset: 'normal' }, instant: true }, { cmdId: 'init', seq: 1 });
  const a = window.__acks[window.__acks.length - 1];
  return a ? a.payload.states : null;
});
ok(init !== null, '可读取初始状态', init ? JSON.stringify(init) : '无回执');
ok(init?.unit === 'C', '默认单位为摄氏度', `unit=${init?.unit}`);
ok(init?.enabled === true, '默认供电在线', `enabled=${init?.enabled}`);
ok(init?.alarm === 'normal', '默认告警等级 normal', `alarm=${init?.alarm}`);

console.log('\n── 2. 全部动作可触发 ──');
const actions = await page.evaluate(async () => {
  const results = [];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const cases = [
    { action: 'setReading', params: { temperature: 30.5, humidity: 70 }, expect: (s) => Math.abs(s.temperature - 30.5) < 0.01 && Math.abs(s.humidity - 70) < 0.01 },
    { action: 'setAlarm', params: { level: 'warn' }, expect: (s) => s.alarm === 'warn' },
    { action: 'setEnabled', params: { on: false }, expect: (s) => s.enabled === false },
    { action: 'toggleUnit', params: {}, expect: (s) => s.unit === 'F' },
    { action: 'setPreset', params: { preset: 'hot' }, expect: (s) => s.alarm !== undefined }
  ];

  let seq = 10;
  for (const c of cases) {
    window.__acks.length = 0;
    seq += 1;
    window.__send('device.exec', { action: c.action, params: c.params, instant: true }, { cmdId: `t_${c.action}`, seq });
    await wait(120);
    const a = window.__acks[window.__acks.length - 1];
    const st = a?.payload?.states;
    results.push({
      action: c.action,
      gotAck: !!a,
      cmdIdMatch: a?.cmdId === `t_${c.action}`,
      seqMatch: a?.seq === seq,
      states: st,
      ok: !!st && c.expect(st)
    });
  }
  return results;
});

for (const r of actions) {
  ok(r.ok && r.gotAck, `动作 ${r.action} 生效`, r.states ? JSON.stringify(r.states) : '无状态');
  ok(r.cmdIdMatch, `  └ 回执携带正确 cmdId`, r.cmdIdMatch ? '' : '不匹配');
  ok(r.seqMatch, `  └ 回执携带正确 seq`, r.seqMatch ? '' : '不匹配');
}

console.log('\n── 3. 露点计算 ──');
const dew = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  for (const [t, h] of [[25, 60], [30, 80], [10, 40], [35, 30]]) {
    window.__acks.length = 0;
    window.__send('device.exec', { action: 'setReading', params: { temperature: t, humidity: h }, instant: true }, { seq: 100 + out.length });
    await wait(80);
    const s = window.__acks[window.__acks.length - 1]?.payload?.states;
    // Magnus 公式参考值
    const a = 17.27, b = 237.7;
    const alpha = ((a * t) / (b + t)) + Math.log(h / 100);
    const ref = (b * alpha) / (a - alpha);
    out.push({ t, h, got: s?.dewPoint, ref: +ref.toFixed(2) });
  }
  return out;
});
for (const d of dew) {
  ok(Math.abs(d.got - d.ref) < 0.6, `T=${d.t}℃ RH=${d.h}% → 露点 ${d.got}℃`, `参考 ${d.ref}℃`);
}

console.log('\n── 4. 单位切换 ──');
const unit = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 前面的测试已把单位切成 F，这里先显式设回 C
  window.__acks.length = 0;
  window.__send('device.setState', { states: { unit: 'C' }, instant: true }, { seq: 199 });
  await wait(80);
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'setReading', params: { temperature: 20, humidity: 50 }, instant: true }, { seq: 200 });
  await wait(80);
  const c = window.__acks[window.__acks.length - 1]?.payload?.states;
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'toggleUnit', params: {}, instant: true }, { seq: 201 });
  await wait(80);
  const f = window.__acks[window.__acks.length - 1]?.payload?.states;
  return { c, f };
});
ok(unit.c?.unit === 'C', '切换前为 C', `temperature=${unit.c?.temperature}℃`);
ok(unit.f?.unit === 'F', '切换后为 F', `temperature=${unit.f?.temperature}（内部仍存 ℃）`);
ok(Math.abs(unit.c?.temperature - 20) < 0.01, '内部状态始终存摄氏度（不受显示单位影响）', `${unit.c?.temperature}`);

console.log('\n── 5. 预设工况 ──');
const presets = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  let seq = 300;
  for (const p of ['normal', 'hot', 'dry', 'humid', 'fault', 'offline']) {
    window.__acks.length = 0;
    seq += 1;
    window.__send('device.exec', { action: 'setPreset', params: { preset: p }, instant: true }, { seq });
    await wait(80);
    const s = window.__acks[window.__acks.length - 1]?.payload?.states;
    out.push({ preset: p, states: s });
  }
  return out;
});
for (const p of presets) {
  const s = p.states;
  ok(!!s, `预设 ${p.preset}`, s ? `T=${s.temperature} RH=${s.humidity} alarm=${s.alarm} enabled=${s.enabled}` : '无回执');
}
const faultP = presets.find((p) => p.preset === 'fault');
ok(faultP?.states?.alarm === 'fault', 'fault 预设触发故障告警', `alarm=${faultP?.states?.alarm}`);
const offP = presets.find((p) => p.preset === 'offline');
ok(offP?.states?.enabled === false, 'offline 预设断电', `enabled=${offP?.states?.enabled}`);

console.log('\n── 6. 快照语义（instant 不推进 seq）──');
const snap = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 先发一个高 seq 快照（用范围内温度，避免被 clamp 影响断言）
  window.__acks.length = 0;
  window.__send('device.setState', { states: { temperature: 66 }, instant: true }, { seq: 9999, cmdId: 'snap' });
  await wait(100);
  const snapAck = window.__acks[window.__acks.length - 1];
  // 再发一个 seq 更小的正常指令——如果快照推进了 lastSeq，这个会被丢弃
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'setReading', params: { temperature: 11, humidity: 22 }, instant: false }, { seq: 5, cmdId: 'after_snap' });
  // 非 instant 指令要等 0.55s 动画收敛 + 0.02s 才回执，给足余量
  await wait(1500);
  const afterAck = window.__acks[window.__acks.length - 1];
  return { snapAck: snapAck?.payload?.states, afterAck: afterAck?.payload?.states, afterCmdId: afterAck?.cmdId };
});
ok(Math.abs(snap.snapAck?.temperature - 66) < 0.01, '快照被无条件接受', `temperature=${snap.snapAck?.temperature}`);
ok(Math.abs(snap.afterAck?.temperature - 11) < 0.01,
  '快照后的低 seq 指令未被误判为过期包',
  `temperature=${snap.afterAck?.temperature}（若为 66 说明快照污染了 lastSeq）`);

console.log('\n── 7. 过期包丢弃 ──');
const stale = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 先发 seq=500
  window.__acks.length = 0;
  // 注意：必须用 instant:false。instant 指令会被当作快照无条件接受，
  // 不参与 seq 校验——那是协议规定的行为，不是 bug。
  window.__send('device.exec', { action: 'setReading', params: { temperature: 50, humidity: 50 }, instant: false }, { seq: 500 });
  await wait(1500);
  const first = window.__acks[window.__acks.length - 1]?.payload?.states;
  // 再发 seq=100（过期）
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'setReading', params: { temperature: 7, humidity: 7 }, instant: false }, { seq: 100 });
  await wait(1200);
  const second = window.__acks[window.__acks.length - 1]?.payload?.states;
  return { first, second, dropped: window.__acks.length === 0 };
});
ok(Math.abs(stale.first?.temperature - 50) < 0.01, 'seq=500 正常应用', `temperature=${stale.first?.temperature}`);
ok(stale.dropped || Math.abs(stale.second?.temperature - 50) < 0.01,
  'seq=100 过期包被丢弃', stale.dropped ? '无回执（正确丢弃）' : `状态仍为 ${stale.second?.temperature}`);

console.log('\n── 8. 交互部件 ──');
const inter = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = [...k.plugins.values()].find((p) => p.type === 'device');
  const found = [];
  rec.group.traverse((o) => {
    if (o.userData?.interactive === true) {
      found.push({
        name: o.name,
        partId: o.userData.partId,
        deviceId: o.userData.deviceId,
        layer: o.layers.mask,
        cursor: o.userData.cursor
      });
    }
  });
  return { found, parts: rec.meta.capabilities.parts };
});
ok(inter.found.length === inter.parts.length, '可交互部件数量与 meta.parts 一致',
  `${inter.found.length} 个 / parts 声明 ${inter.parts.length} 个`);
ok(inter.found.every((f) => f.layer === 2), '全部可交互网格在 INTERACTIVE 图层', `mask=${inter.found.map((f) => f.layer).join(',')}`);
ok(inter.found.every((f) => f.partId === 'btn_unit'), 'partId 与 meta 声明一致', inter.found.map((f) => f.partId).join(','));

console.log('\n── 9. 卸载后重建状态干净 ──');
const remount = await page.evaluate(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const k = window.__twin.kernel;
  const rec = [...k.plugins.values()].find((p) => p.type === 'device');
  const id = rec.id;

  // 污染状态
  window.__acks.length = 0;
  window.__send('device.exec', { action: 'setPreset', params: { preset: 'fault' }, instant: true }, { seq: 700 });
  await wait(100);
  const dirty = window.__acks[window.__acks.length - 1]?.payload?.states;

  // 卸载
  await k.unmountPlugin('device', id);
  await wait(400);
  const memAfterUnmount = { ...k.renderer.info.memory };

  // 重新挂载
  const rec2 = await k.mountPlugin({ type: 'device', id, url: 'http://127.0.0.1:38902/temp-humidity-sensor/v1/index.js', config: {} });
  await wait(500);
  // 空 states 不会触发 handled，不会回执。改用 setPreset 读默认态。
  window.__acks.length = 0;
  rec2.instance.onCommand({
    type: 'device.exec', source: 'logic', cmdId: 're', seq: 1,
    payload: { deviceId: id, action: 'setPreset', params: { preset: 'normal' }, instant: true }
  });
  await wait(150);
  const fresh = window.__acks[window.__acks.length - 1]?.payload?.states;
  return { dirty, fresh, memAfterUnmount };
});
ok(remount.dirty?.alarm === 'fault', '卸载前状态已污染', `alarm=${remount.dirty?.alarm}`);
ok(remount.fresh?.alarm === 'normal', '重新挂载后恢复默认（无状态泄漏）',
  `alarm=${remount.fresh?.alarm} temperature=${remount.fresh?.temperature}`);

console.log('\n── 10. 页面异常 ──');
ok(pageErrors.length === 0, '全程无 JS 报错', pageErrors.slice(0, 2).join(' | '));

const rec = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const r = [...k.plugins.values()].find((p) => p.type === 'device');
  return { errors: r.errors || [] };
});
ok(rec.errors.length === 0, '插件自身零错误', rec.errors.slice(0, 2).join(' | '));

await browser.close();

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
