/**
 * 零依赖插件体检（SDK 自带）
 *
 * 不需要 puppeteer / playwright：启动一个本地服务，浏览器打开 Sandbox 页面
 * 自动跑 Quality Gate，报告通过 HTTP POST 回传，Node 端打印结果后退出。
 *
 * 用法：
 *   node tools/check.mjs <type> <pluginUrl>
 *
 *   type: scene | device | connector | interaction
 *
 * 示例：
 *   node tools/check.mjs device http://127.0.0.1:38902/transformer/v1/index.js
 *
 * 前提：node start.mjs 已在运行（提供 38900 内核宿主 + 各类型插件服务）
 *
 * 工作方式：
 *   1. 起一个临时 HTTP 服务（端口 38990）接收报告
 *   2. 打印一个 URL，用浏览器打开它
 *   3. 页面自动加载插件 → 跑体检 → POST 报告回来
 *   4. Node 打印结果并以对应退出码结束
 */

import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const type = process.argv[2];
const pluginUrl = process.argv[3];

const VALID = ['scene', 'device', 'connector', 'interaction'];
if (!type || !pluginUrl || !VALID.includes(type)) {
  console.error('用法：node tools/check.mjs <type> <pluginUrl>');
  console.error(`  type: ${VALID.join(' | ')}`);
  console.error('示例：node tools/check.mjs device http://127.0.0.1:38902/transformer/v1/index.js');
  process.exit(1);
}

const KERNEL = process.env.KERNEL_URL || 'http://127.0.0.1:38900';
const REPORT_PORT = Number(process.env.CHECK_PORT || 38990);
const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT || 180000);

console.log(`\n体检：${type} ← ${pluginUrl}`);
console.log('');

// ── 接收报告的服务 ────────────────────────────────────────────────
const result = await new Promise((ok, fail) => {
  let settled = false;
  const finish = (v) => { if (!settled) { settled = true; ok(v); } };

  const server = createServer((req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': '*'
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    if (req.url === '/__report' && req.method === 'POST') {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', () => {
        res.writeHead(200, { ...cors, 'content-type': 'application/json' });
        res.end('{"ok":true}');
        try { finish(JSON.parse(buf)); } catch (e) { finish({ error: '报告解析失败：' + e.message }); }
      });
      return;
    }

    if (req.url === '/__error' && req.method === 'POST') {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', () => {
        res.writeHead(200, cors); res.end('{"ok":true}');
        finish({ error: buf });
      });
      return;
    }

    // 体检驱动页：加载 Sandbox → 自动跑 gate → 回传
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { ...cors, 'content-type': 'text/html; charset=utf-8' });
      res.end(driverPage());
      return;
    }

    res.writeHead(404, cors);
    res.end();
  });

  server.listen(REPORT_PORT, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${REPORT_PORT}/`;
    console.log('请用浏览器打开下面这个地址（会自动跑体检并回传结果）：');
    console.log('');
    console.log(`  ${url}`);
    console.log('');
    console.log('提示：Chrome 无头模式可用：');
    console.log(`  chrome --headless=new --use-angle=swiftshader --enable-unsafe-swiftshader "${url}"`);
    console.log('');
    console.log(`等待报告中（超时 ${TIMEOUT_MS / 1000}s）…`);
  });

  setTimeout(() => {
    server.close();
    fail(new Error('等待报告超时。请确认浏览器已打开上面的地址，且 38900 内核宿主在运行。'));
  }, TIMEOUT_MS);

  // 结果到手后关服务
  const origFinish = finish;
  void origFinish;
}).finally(() => {});

// ── 打印结果 ──────────────────────────────────────────────────────
if (result.error) {
  console.error(`\n❌ 体检失败：${result.error}`);
  process.exit(1);
}

const checks = result.checks || [];
let fail = 0;
for (const c of checks) {
  const mark = c.pass ? '✅' : '❌';
  const lim = c.limit ? `（要求 ${c.limit}）` : '';
  console.log(`  ${mark} ${c.name} — ${c.value}${c.pass ? '' : lim}`);
  if (!c.pass) fail += 1;
}

if (result.errors?.length) {
  console.log(`\n  ⚠️ 插件运行期错误 ${result.errors.length} 条：`);
  for (const e of result.errors.slice(0, 5)) console.log(`     · ${e}`);
  fail += 1;
}
if (result.stats) {
  console.log(`\n  统计  ${result.stats}`);
}

console.log('');
if (fail === 0) {
  console.log('✅ 体检通过，可发布入库');
  process.exit(0);
} else {
  console.log(`❌ ${fail} 项未通过`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 驱动页
// ---------------------------------------------------------------------------
function driverPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>插件体检驱动</title>
<style>
  body { margin:0; background:#0d1117; color:#c9d1d9; font:13px/1.7 -apple-system,"Segoe UI","PingFang SC",sans-serif; padding:20px; }
  h1 { font-size:15px; margin:0 0 12px; }
  #log { font-family:ui-monospace,Consolas,monospace; font-size:12px; white-space:pre-wrap; }
  .ok { color:#3fb950; } .err { color:#f85149; } .dim { color:#8b949e; }
  iframe { width:100%; height:520px; border:1px solid #30363d; border-radius:8px; margin-top:12px; }
</style>
</head>
<body>
<h1>插件体检驱动 · ${type}</h1>
<div id="log">⏳ 正在加载 Sandbox…</div>
<iframe id="frame"></iframe>
<script>
const KERNEL = ${JSON.stringify(KERNEL)};
const PLUGIN = ${JSON.stringify(pluginUrl)};
const TYPE = ${JSON.stringify(type)};
const log = (t, cls) => {
  const el = document.getElementById('log');
  el.innerHTML += '\\n' + (cls ? '<span class="' + cls + '">' + t + '</span>' : t);
};

async function report(path, data) {
  try {
    await fetch(path, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(data) });
  } catch (e) {
    console.error('回传失败', e);
  }
}

(async () => {
  const frame = document.getElementById('frame');
  const sandboxUrl = KERNEL + '/?debug=' + TYPE + '&url=' + encodeURIComponent(PLUGIN) + '&autocheck=1';
  frame.src = sandboxUrl;
  log('Sandbox 地址：' + sandboxUrl, 'dim');

  // 等待 Sandbox 就绪
  let rec = null;
  for (let i = 0; i < 120; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      rec = frame.contentWindow.__twin?.sandbox?.rec;
      if (rec && rec.mounted) break;
    } catch (e) {
      // 跨域时读不到，改用同源判断
    }
    if (i % 10 === 9) log('  等待 Sandbox 就绪… (' + ((i+1)/2) + 's)', 'dim');
  }

  if (!rec) {
    log('❌ Sandbox 未就绪。请确认 38900 内核宿主在运行。', 'err');
    await report('/__error', 'Sandbox 未就绪（38900 内核宿主可能未运行）');
    return;
  }

  log('✅ 插件已挂载，等待 Quality Gate…', 'ok');

  // 监听 Sandbox 的 gate 结果（Sandbox 会把它写到 window.__twin.sandbox.lastGate）
  let gate = null;
  for (let i = 0; i < 240; i++) {
    await new Promise(r => setTimeout(r, 500));
    gate = frame.contentWindow.__twin?.sandbox?.lastGate;
    if (gate) break;
    if (i % 10 === 9) log('  等待体检结果… (' + ((i+1)/2) + 's)', 'dim');
  }

  if (!gate) {
    log('❌ 未拿到体检结果', 'err');
    await report('/__error', '未拿到 Quality Gate 结果（可能 Sandbox 未支持 autocheck）');
    return;
  }

  log('✅ 体检完成，回传中…', 'ok');
  await report('/__report', {
    checks: gate.checks || [],
    errors: rec.errors || [],
    stats: gate.stats || null
  });
  log('已回传。可以关闭本页。', 'ok');
})();
</script>
</body>
</html>`;
}
