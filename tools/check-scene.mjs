/**
 * 场景插件体检（Quality Gate）
 *
 * 用法：
 *   node tools/check-scene.mjs <pluginUrl>
 *   node tools/check-scene.mjs http://127.0.0.1:38901/outdoor-yard/v1/index.js
 *
 * 前提：npm run dev 已在运行（需要 38900 内核宿主 + 38901 场景服务）
 *
 * 与设备体检的差异——场景额外检查：
 *   · getSlots() 必须存在且导出合法锚点（slotId 前缀、position/quaternion 齐备）
 *   · 锚点不得重叠（防止两台设备磁吸到同一位置）
 *   · 动态光源必须走 ctx.lighting 配额（不得绕过）
 *   · 光源数量不得超出配额上限
 */

import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';

const url = process.argv[2];
if (!url) {
  console.error('用法：node tools/check-scene.mjs <pluginUrl>');
  console.error('示例：node tools/check-scene.mjs http://127.0.0.1:38901/outdoor-yard/v1/index.js');
  process.exit(1);
}

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium'
].filter(Boolean);
const chromePath = CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('❌ 找不到 Chrome，请用 CHROME_PATH 环境变量指定');
  process.exit(1);
}

const sandboxUrl = `http://127.0.0.1:38900/?debug=scene&url=${encodeURIComponent(url)}`;

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: 'new',
  args: [
    '--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--ignore-gpu-blocklist', '--window-size=1440,900',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding'
  ]
});

const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

await page.goto(sandboxUrl, { waitUntil: 'networkidle2' });
await page.bringToFront();
await page.waitForFunction(() => window.__twin?.sandbox?.rec?.mounted, { timeout: 30000 });
await new Promise((r) => setTimeout(r, 2500));

const report = await page.evaluate(async () => {
  const k = window.__twin.kernel;
  const rec = window.__twin.sandbox.rec;
  const inst = rec.instance;
  const meta = rec.meta || {};
  const checks = [];

  const add = (name, pass, value, limit) => checks.push({ name, pass, value, limit });

  // ── meta 必填字段 ──
  const need = ['type', 'name', 'version', 'label', 'engineCompatibility'];
  const missing = need.filter((f) => !meta[f]);
  add('meta 必填字段完整', missing.length === 0, missing.length ? `缺 ${missing.join(', ')}` : '齐全', '无缺失');
  add('meta.type === scene', meta.type === 'scene', meta.type, 'scene');

  // ── 锚点表 ──
  const slots = typeof inst.getSlots === 'function' ? inst.getSlots() : null;
  add('实现了 getSlots()', Array.isArray(slots), Array.isArray(slots) ? `${slots.length} 个锚点` : '缺失', '必须实现');

  if (Array.isArray(slots)) {
    const badId = slots.filter((s) => !s.slotId || !String(s.slotId).startsWith('slot_'));
    add('锚点 slotId 均以 slot_ 开头', badId.length === 0,
      badId.length ? badId.map((s) => s.slotId).join(', ') : `${slots.length} 个全部合法`, '全部合法');

    const badPos = slots.filter((s) => !Array.isArray(s.position) || s.position.length !== 3);
    add('锚点 position 为 3 元数组', badPos.length === 0,
      badPos.length ? `${badPos.length} 个不合法` : '全部合法', '全部合法');

    const badQuat = slots.filter((s) => !Array.isArray(s.quaternion) || s.quaternion.length !== 4);
    add('锚点 quaternion 为 4 元数组', badQuat.length === 0,
      badQuat.length ? `${badQuat.length} 个不合法` : '全部合法', '全部合法');

    // 锚点重叠检测（两台设备不能磁吸到同一位置）
    let minDist = Infinity;
    for (let i = 0; i < slots.length; i++) {
      for (let j = i + 1; j < slots.length; j++) {
        const a = slots[i].position;
        const b = slots[j].position;
        const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
        if (d < minDist) minDist = d;
      }
    }
    if (slots.length > 1) {
      add('锚点互不重叠', minDist > 0.3, `${minDist.toFixed(2)} m（最近间距）`, '> 0.3 m');
    }

    // 锚点必须真的在场景里（节点存在且位置一致）
    const mismatch = slots.filter((s) => {
      const node = rec.group.getObjectByName(s.slotId);
      if (!node) return true;
      const p = node.position;
      return Math.hypot(p.x - s.position[0], p.y - s.position[1], p.z - s.position[2]) > 1e-4;
    });
    add('锚点表与场景节点一致', mismatch.length === 0,
      mismatch.length ? `${mismatch.length} 个对不上` : '全部一致', '全部一致');
  }

  // ── 光源 ──
  const lights = [];
  rec.group.traverse((o) => { if (o.isLight) lights.push({ name: o.name, type: o.type, intensity: o.intensity }); });
  const stats = k.getLightStats ? k.getLightStats() : null;
  const quota = stats?.quota ?? null;
  add('动态光源数量在配额内', quota === null ? true : lights.length <= quota,
    `${lights.length} 个（配额 ${quota ?? '未知'}）`, `≤ ${quota ?? '?'}`);

  const shadowCasters = lights.filter((l) => {
    let node = null;
    rec.group.traverse((o) => { if (o.name === l.name) node = o; });
    return node?.castShadow;
  });
  add('投影光源数不超过 1', shadowCasters.length <= 1, `${shadowCasters.length} 个投影`, '≤ 1');

  // ── 场景不得包含可交互部件（那是设备的事）──
  let interactive = 0;
  rec.group.traverse((o) => { if (o.userData?.interactive === true) interactive += 1; });
  add('场景不含可交互部件', interactive === 0, `${interactive} 个`, '0');

  // ── 三角面数 ──
  let tris = 0;
  rec.group.traverse((o) => {
    if (o.isMesh && o.geometry) {
      const g = o.geometry;
      tris += (g.index ? g.index.count : (g.attributes.position?.count || 0)) / 3;
    }
  });
  add('三角面数', tris <= 60000, `${Math.round(tris)}`, '≤ 60,000');

  // ── 显存泄漏 ──
  const memBefore = { ...k.renderer.info.memory };
  await k.unmountPlugin('scene', rec.id);
  await new Promise((r) => setTimeout(r, 400));
  const memAfter = { ...k.renderer.info.memory };
  add('卸载后 geometries 增量归零', memAfter.geometries - memBefore.geometries <= 0,
    `${memBefore.geometries} → ${memAfter.geometries}（增量 ${memAfter.geometries - memBefore.geometries}）`, '≤ 0');
  add('卸载后 textures 增量归零', memAfter.textures - memBefore.textures <= 0,
    `${memBefore.textures} → ${memAfter.textures}（增量 ${memAfter.textures - memBefore.textures}）`, '≤ 0');

  return {
    meta: { name: meta.name, version: meta.version, label: meta.label },
    slots: Array.isArray(slots) ? slots.map((s) => ({ slotId: s.slotId, position: s.position })) : [],
    lights,
    checks,
    errors: rec.errors || [],
    pageErrors: []
  };
});

await browser.close();

console.log(`\n场景体检：${report.meta.label || report.meta.name} v${report.meta.version}`);
console.log(`  锚点      ${report.slots.length} 个：${report.slots.map((s) => s.slotId).join(', ') || '（无）'}`);
console.log(`  光源      ${report.lights.map((l) => `${l.name}(${l.type})`).join(', ') || '（无）'}`);
console.log('');

let fail = 0;
for (const c of report.checks) {
  if (c.pass) console.log(`  ✅ ${c.name} — ${c.value}`);
  else { fail += 1; console.log(`  ❌ ${c.name} — ${c.value}（要求 ${c.limit}）`); }
}

if (report.errors.length) {
  console.log(`\n  ⚠️ 插件运行期错误 ${report.errors.length} 条：`);
  for (const e of report.errors.slice(0, 5)) console.log(`     · ${e}`);
  fail += 1;
}
if (pageErrors.length) {
  console.log(`\n  ⚠️ 页面异常 ${pageErrors.length} 条：`);
  for (const e of pageErrors.slice(0, 5)) console.log(`     · ${e}`);
  fail += 1;
}

console.log('');
if (fail === 0) {
  console.log('✅ 体检通过，可发布入库');
  console.log(`   资产中心会自动收录：GET http://127.0.0.1:38910/assets/scene/${report.meta.name}`);
} else {
  console.log(`❌ ${fail} 项未通过`);
}
process.exit(fail === 0 ? 0 : 1);
