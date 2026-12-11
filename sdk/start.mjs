/**
 * SDK 开发环境一键启动（零依赖）
 *
 * 用法：
 *   node start.mjs                  起全部服务
 *   node start.mjs --only=kernel,device   只起部分
 *   node start.mjs --down=device    模拟某服务不可用
 *
 * 端口：
 *   38900  kernel  内核宿主 + Sandbox（调试入口）
 *   38901  scene   场景插件
 *   38902  device  设备插件
 *   38903  interaction  交互插件
 *   38906  connector  连线插件
 *
 * 不需要 npm install —— 全部用 Node 内置模块。
 */

import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { startStatic } from './tools/serve.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));

const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => {
    const i = a.indexOf('=');
    return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)];
  })
);

const only = args.only ? String(args.only).split(',') : null;
const down = args.down ? String(args.down).split(',') : [];
const want = (name) => !only || only.includes(name);

const PORTS = {
  kernel: 38900,
  scene: 38901,
  device: 38902,
  interaction: 38903,
  connector: 38906
};

// 服务定义：目录不存在就跳过（允许只开发某一种插件）
const SERVICES = [
  { name: 'kernel', dir: 'runtime', label: '内核宿主 + Sandbox' },
  { name: 'scene', dir: 'plugins/scene', label: '场景插件' },
  { name: 'device', dir: 'plugins/device', label: '设备插件' },
  { name: 'interaction', dir: 'plugins/interaction', label: '交互插件' },
  { name: 'connector', dir: 'plugins/connector', label: '连线插件' }
];

console.log('');
console.log('  Twin Plugin SDK — 开发环境');
console.log('  ────────────────────────────────');
console.log('');

const started = [];
const skipped = [];

for (const s of SERVICES) {
  if (!want(s.name)) { skipped.push({ ...s, why: '未在 --only 中' }); continue; }
  if (down.includes(s.name)) { skipped.push({ ...s, why: '按 --down 跳过' }); continue; }
  const dir = join(ROOT, s.dir);
  if (!existsSync(dir)) { skipped.push({ ...s, why: `目录不存在 ${s.dir}/` }); continue; }

  try {
    // 内核宿主需要挂载 SDK（import map 指向 ./sdk/src/index.js）
    const mounts = s.name === 'kernel'
      ? [{ prefix: '/sdk/', dir: join(dir, 'sdk') }]
      : [];
    await startStatic(dir, PORTS[s.name], { mounts, quiet: true });
    started.push(s);
  } catch (e) {
    console.error(`  ❌ ${s.label}（${PORTS[s.name]}）启动失败：${e.message}`);
    if (e.code === 'EADDRINUSE') {
      console.error(`     端口被占用。可改用其他端口，或先关掉占用进程。`);
    }
    process.exit(1);
  }
}

for (const s of started) {
  console.log(`  ✅ ${String(PORTS[s.name]).padEnd(6)} ${s.label}`);
}
for (const s of skipped) {
  console.log(`  ⬜ ${String(PORTS[s.name] || '-').padEnd(6)} ${s.label} — ${s.why}`);
}

console.log('');
console.log('  调试入口（把 <type>/<name> 换成你的插件）：');
console.log('');

const URLS = {
  scene: `http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/<name>/v1/index.js`,
  device: `http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/<name>/v1/index.js`,
  connector: `http://127.0.0.1:38900/?debug=connector&url=http://127.0.0.1:38906/<name>/v1/index.js`,
  interaction: `http://127.0.0.1:38900/?debug=interaction&url=http://127.0.0.1:38903/<name>/v1/index.js`
};
for (const [t, u] of Object.entries(URLS)) {
  if (started.some((s) => s.name === t)) console.log(`    ${t.padEnd(12)} ${u}`);
}

console.log('');
console.log('  常用命令：');
console.log('    node tools/new-plugin.mjs <type> <name> --label="中文名"   生成插件骨架');
console.log('    node tools/check.mjs <type> <pluginUrl>                   零依赖体检');
console.log('');
console.log('  按 Ctrl+C 停止');
console.log('');

// 保活
process.on('SIGINT', () => {
  console.log('\n  正在停止…');
  process.exit(0);
});
setInterval(() => {}, 1 << 30);
