/**
 * 单插件独立体检（CLI 版 Quality Gate）
 * 无需打开浏览器 GUI，直接对某个设备插件跑完整准入体检并输出报告。
 *
 * 用法：
 *   node tools/check-device.mjs <pluginUrl>
 *   node tools/check-device.mjs http://127.0.0.1:38902/transformer/v1/index.js
 *
 * 前提：npm run dev:device 已在运行（需要 38900 内核宿主 + 38902 设备服务）
 */

import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';

const pluginUrl = process.argv[2];
if (!pluginUrl) {
  console.error('用法：node tools/check-device.mjs <pluginUrl>');
  console.error('示例：node tools/check-device.mjs http://127.0.0.1:38902/transformer/v1/index.js');
  process.exit(1);
}

const chromePath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`
].filter(Boolean).find((p) => existsSync(p));

if (!chromePath) {
  console.error('找不到 Chrome/Edge，请设置 CHROME_PATH');
  process.exit(1);
}

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: 'new',
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1440,900']
});

const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

const sandboxUrl = `http://127.0.0.1:38900/?debug=device&url=${encodeURIComponent(pluginUrl)}`;
await page.goto(sandboxUrl, { waitUntil: 'networkidle2' });

// 等待挂载结果（成功或失败都要给出结论）
const mounted = await page.waitForFunction(() => {
  const sb = window.__twin?.sandbox;
  return sb && (sb.rec || document.getElementById('sandbox-status')?.textContent.includes('失败'));
}, { timeout: 20000 }).then(() => true).catch(() => false);

if (!mounted) {
  console.error('❌ Sandbox 未在 20s 内给出结果');
  await browser.close();
  process.exit(1);
}

const status = await page.evaluate(() => document.getElementById('sandbox-status')?.textContent || '');
const meta = await page.evaluate(() => {
  const r = window.__twin?.sandbox?.rec;
  if (!r) return null;
  const m = r.meta;
  return {
    name: m.name, version: m.version, label: m.label,
    parts: (m.capabilities?.parts || []).map((p) => p.id),
    actions: (m.capabilities?.actions || []).map((a) => a.id),
    states: Object.keys(m.capabilities?.states || {}),
    viewpoints: Object.keys(m.viewpoints || {}),
    sockets: (m.sockets || []).map((s) => s.id)
  };
});

console.log('');
console.log('════════ 设备插件独立体检 ════════');
console.log(`插件  ${pluginUrl}`);
console.log(`状态  ${status}`);

if (!meta) {
  console.log('');
  console.log('❌ 挂载失败，契约或版本校验未通过。');
  console.log('   常见原因：');
  console.log('     · meta 必填字段缺失（type / name / version / label / engineCompatibility）');
  console.log('     · engineCompatibility 与底座版本不兼容（three 需 >=0.165.0 <0.175.0）');
  console.log('     · 未导出 createPlugin() 函数');
  console.log('     · 插件 URL 404 或跨域未开 CORS');
  await browser.close();
  process.exit(1);
}

console.log('');
console.log(`契约  ${meta.name}@${meta.version}  ${meta.label}`);
console.log(`  parts      ${meta.parts.join(', ') || '(无)'}`);
console.log(`  actions    ${meta.actions.join(', ') || '(无)'}`);
console.log(`  states     ${meta.states.join(', ') || '(无)'}`);
console.log(`  viewpoints ${meta.viewpoints.join(', ') || '(无)'}`);
console.log(`  sockets    ${meta.sockets.join(', ') || '(无)'}`);

// 面板自动生成情况
const panel = await page.evaluate(() => {
  const p = document.getElementById('sandbox-panel');
  return {
    buttons: p.querySelectorAll('.sb-btn').length,
    sliders: p.querySelectorAll('.sb-slider').length
  };
});
console.log('');
console.log(`Sandbox 面板  ${panel.buttons} 个按钮 / ${panel.sliders} 个拖拽滑块`);

// Quality Gate
console.log('');
console.log('⏳ 运行 Quality Gate（150 帧采样 + 显存泄漏测试）…');
await page.evaluate(() => window.__twin.sandbox.runGate());
const gate = await page.waitForFunction(() => window.__twin.sandbox.lastGate, { timeout: 90000 })
  .then(() => true).catch(() => false);

if (!gate) {
  console.error('❌ Quality Gate 超时');
  await browser.close();
  process.exit(1);
}

const result = await page.evaluate(() => window.__twin.sandbox.lastGate);
console.log('');
for (const c of result.checks) {
  const icon = c.pass ? '✅' : c.level === 'warn' ? '⚠️' : '❌';
  console.log(`  ${icon} ${c.label} — ${c.detail}`);
}

const s = result.stats;
console.log('');
console.log(`统计  面数 ${s.triangles} / DrawCall ${s.drawCalls} / 贴图 ${s.textureCount} 张 ${s.textureMB}MB / update avg ${s.updateAvgMs}ms`);
console.log(`显存  geometries ${s.memBefore.geometries}→${s.memAfter.geometries}  textures ${s.memBefore.textures}→${s.memAfter.textures}`);

const hardFail = result.checks.filter((c) => !c.pass && c.level !== 'warn');
console.log('');
if (hardFail.length === 0) {
  console.log('✅ 体检通过，可发布入库');
} else {
  console.log(`❌ ${hardFail.length} 项硬指标未通过：`);
  for (const c of hardFail) console.log(`   · ${c.label} — ${c.detail}`);
}

if (pageErrors.length) {
  console.log('');
  console.log(`⚠️ 页面未捕获异常 ${pageErrors.length} 条：`);
  for (const e of pageErrors.slice(0, 3)) console.log(`   · ${e}`);
}

await browser.close();
process.exit(hardFail.length === 0 ? 0 : 1);
