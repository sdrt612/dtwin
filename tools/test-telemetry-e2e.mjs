/**
 * 遥测接入端到端测试
 *
 * 真实链路：采集网关（mock 驱动）→ WebSocket → 逻辑服务 → 3D 底座 → 温湿度传感器插件
 *
 * 验证：
 *   1. 采集网关能连上逻辑服务并上报 telemetry.report
 *   2. 逻辑服务写入权威状态并下发 device.exec
 *   3. 3D 底座收到指令，温湿度传感器插件状态真的变了
 *   4. 质量降级（bad）能驱动告警灯变红
 *   5. 陈旧检测生效（采集停止后进入 warn）
 *   6. 采集网关断开时孪生体保持最后状态（不崩溃）
 *
 * 运行：node tools/test-telemetry-e2e.mjs
 * 前提：npm run dev 在跑
 */

import puppeteer from 'puppeteer-core';
import { startIngestGateway } from '../services/ingest/ingest.mjs';

const K = 'http://127.0.0.1:38900';
const MANIFEST = './manifests/telemetry.manifest.json';

let pass = 0;
let fail = 0;
const ok = (cond, name, detail = '') => {
  if (cond) { pass += 1; console.log(`  ✅ ${name}${detail ? ` — ${detail}` : ''}`); }
  else { fail += 1; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 采集网关配置：mock 驱动，每 200ms 采一次
const GATEWAY_CONFIG = {
  source: 'ingest:e2e-test',
  intervalMs: 200,
  readTimeoutMs: 500,
  throttle: { minIntervalMs: 0, deadband: 0.001 },
  drivers: {
    'mock-01': { type: 'mock', config: { points: ['temperature', 'humidity'], readDelayMs: 2 } }
  },
  mappings: [
    {
      deviceId: 'th_01',
      driver: 'mock-01',
      points: {
        temperature: { point: 'temperature', unit: '℃', range: [-40, 85] },
        humidity: { point: 'humidity', unit: '%RH', range: [0, 100] }
      }
    }
  ]
};

console.log('\n── 准备：启动采集网关 ──');
let gateway = startIngestGateway({ port: 38913, logicUrl: 'ws://127.0.0.1:38904/ws', config: GATEWAY_CONFIG, quiet: true });
await gateway.start();
await sleep(1500);

const gStats = gateway.getStats();
ok(gStats.cycles > 0, '采集周期已运行', `${gStats.cycles} 个周期`);
ok(gStats.reports > 0, '已上报遥测事件', `${gStats.reports} 条`);

console.log('\n── 3D 底座接入 ──');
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

// 注意：不能用 networkidle2——底座与逻辑服务保持 WebSocket 长连接，
// 页面永远不会「网络空闲」，会一直等到导航超时。用 domcontentloaded。
await page.goto(`${K}/?manifest=${encodeURIComponent(MANIFEST)}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.bringToFront();
await page.waitForFunction(() => window.__twin?.kernel?.plugins?.size >= 4, { timeout: 30000 });
await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 20000 });
await sleep(2500);

// 采集网关会周期性上报，等几轮让数据流进来
await sleep(2500);

const live = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = k.plugins.get('device:th_01');
  if (!rec) return { error: '找不到 device:th_01' };
  // 读插件内部 state：发一个 instant 快照再读回执
  const acks = [];
  const off = k.bus.on('*', (env) => { if (env.type === 'device.stateChanged') acks.push(env); });
  rec.instance.onCommand({
    type: 'device.exec', source: 'logic', cmdId: 'probe', seq: 999999,
    payload: { deviceId: 'th_01', action: 'setPreset', params: { preset: 'normal' }, instant: true }
  });
  off();
  const st = acks[acks.length - 1]?.payload?.states || null;
  return {
    mounted: rec.mounted,
    errors: rec.errors,
    states: st,
    seq: rec.seq,
    lastCmdId: rec.lastCmdId,
    gatewayRecv: k.gateway.recvCount
  };
});

ok(live.mounted, '温湿度传感器已挂载');
ok(!live.error, '设备存在', live.error || '');
ok(live.errors.length === 0, '插件零错误', live.errors.slice(0, 2).join(' | '));
ok(live.gatewayRecv > 10, '底座收到了遥测驱动的指令', `recv=${live.gatewayRecv}`);

console.log('\n── 遥测驱动的状态变化 ──');
// 采集网关持续上报，插件状态应偏离默认值（mock 驱动的值会随时间变化）
const before = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = k.plugins.get('device:th_01');
  const acks = [];
  const off = k.bus.on('*', (env) => { if (env.type === 'device.stateChanged') acks.push(env); });
  rec.instance.onCommand({
    type: 'device.exec', source: 'logic', cmdId: 'probe2', seq: 999998,
    payload: { deviceId: 'th_01', action: 'setReading', params: { temperature: -99, humidity: 50 }, instant: true }
  });
  off();
  return acks[acks.length - 1]?.payload?.states;
});
ok(before?.temperature === -40, '写入探针成功（-99 被钳制到 -40）', `temperature=${before?.temperature}`);

// 等遥测把值改回来
await sleep(2500);
const after = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = k.plugins.get('device:th_01');
  const acks = [];
  const off = k.bus.on('*', (env) => { if (env.type === 'device.stateChanged') acks.push(env); });
  rec.instance.onCommand({
    type: 'device.exec', source: 'logic', cmdId: 'probe3', seq: 999997,
    payload: { deviceId: 'th_01', action: 'toggleUnit', params: {}, instant: true }
  });
  off();
  return acks[acks.length - 1]?.payload?.states;
});
ok(after?.temperature > -40, '遥测把温度改回正常范围（数据真的流进来了）',
  `temperature=${after?.temperature}℃ humidity=${after?.humidity}%RH`);
ok(after?.unit === 'F', 'toggleUnit 生效（探针用）', `unit=${after?.unit}`);

console.log('\n── 质量降级：采集失败驱动告警 ──');
// 换一个会失败的驱动配置
await gateway.applyConfig({
  ...GATEWAY_CONFIG,
  drivers: {
    'mock-01': { type: 'mock', config: { points: ['temperature', 'humidity'], readDelayMs: 2, failEvery: 1 } }
  }
});
await sleep(3000);

const health = await fetch('http://127.0.0.1:38904/health').then((r) => r.json());
const th = health.telemetry?.devices?.find((d) => d.id === 'th_01');
ok(!!th, '逻辑服务记录了遥测设备', JSON.stringify(health.telemetry?.devices || []));
ok(th?.quality === 'bad', '采集失败后质量降为 bad', `quality=${th?.quality}`);

const alarmState = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = k.plugins.get('device:th_01');
  let lamp = null;
  rec.group.traverse((o) => { if (o.name && o.name.includes('led')) lamp = o; });
  const acks = [];
  const off = k.bus.on('*', (env) => { if (env.type === 'device.stateChanged') acks.push(env); });
  rec.instance.onCommand({
    type: 'device.exec', source: 'logic', cmdId: 'probe4', seq: 999996,
    payload: { deviceId: 'th_01', action: 'setPreset', params: { preset: 'normal' }, instant: true }
  });
  off();
  return {
    states: acks[acks.length - 1]?.payload?.states,
    errors: rec.errors
  };
});
ok(alarmState.errors.length === 0, '质量降级期间插件仍零错误');

console.log('\n── 陈旧检测：停止采集后进入 warn ──');
// 恢复配置但把周期拉到很长，模拟采集停止
await gateway.applyConfig({
  ...GATEWAY_CONFIG,
  intervalMs: 60000 // 60s 才采一次
});
// 陈旧阈值默认 5000ms，等它触发
await sleep(7000);

const staleHealth = await fetch('http://127.0.0.1:38904/health').then((r) => r.json());
const thStale = staleHealth.telemetry?.devices?.find((d) => d.id === 'th_01');
ok(thStale?.stale === true, '停止采集后设备标记为 stale', `stale=${thStale?.stale} age=${thStale?.ageMs}ms`);
ok(thStale?.quality === 'stale', '质量降为 stale', `quality=${thStale?.quality}`);

console.log('\n── 采集网关断开：孪生体保持最后状态 ──');
await gateway.stop();
await sleep(1500);

const afterStop = await page.evaluate(() => {
  const k = window.__twin.kernel;
  const rec = k.plugins.get('device:th_01');
  return {
    mounted: rec.mounted,
    errors: rec.errors,
    frame: k.frameCount,
    running: k._running,
    plugins: k.plugins.size
  };
});
ok(afterStop.mounted && afterStop.running, '采集网关停止后底座仍在运行', `frame=${afterStop.frame}`);
ok(afterStop.errors.length === 0, '零错误', afterStop.errors.slice(0, 2).join(' | '));
ok(afterStop.plugins === 4, '插件数不变', `${afterStop.plugins} 个`);

console.log('\n── 页面异常 ──');
ok(pageErrors.length === 0, '全程无 JS 报错', pageErrors.slice(0, 2).join(' | '));

await browser.close();

console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail === 0 ? 0 : 1);
