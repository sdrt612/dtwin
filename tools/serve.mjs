/**
 * 极简静态文件服务（零依赖），供各插件独立部署。
 * 必须开启 CORS，因为插件通过跨域 ESM URL 被底座动态 import。
 *
 * 用法：node tools/serve.mjs <root> <port> [--down] [--poison]
 *   --down    模拟服务不可用：所有请求返回 404（验证故障隔离降级）
 *   --poison  模拟脚本异常：.js 请求返回一段会抛错的模块（验证异常隔离）
 *
 * mounts：允许把 URL 前缀映射到 root 之外的目录（仅内核宿主需要，用来提供 @twin/sdk）。
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ktx2': 'image/ktx2',
  '.hdr': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.map': 'application/json'
};

export function startStatic(rootDir, port, { down = false, poison = false, quiet = false, mounts = [] } = {}) {
  const root = resolve(rootDir);
  // mounts: [{ prefix: '/sdk/', dir: '<abs path>' }]，按前缀长度降序匹配
  const mountList = mounts
    .map((m) => ({ prefix: m.prefix, dir: resolve(m.dir) }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const log = (...a) => { if (!quiet) console.log(`[static:${port}]`, ...a); };

  const server = createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': '*'
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (down) {
      res.writeHead(404, { ...cors, 'content-type': 'text/plain' });
      res.end('simulated service down');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch (e) {
      res.writeHead(400, cors);
      res.end('bad request');
      return;
    }

    // 先匹配挂载点，再回落到 root
    let baseDir = root;
    let relPath = pathname;
    for (const m of mountList) {
      if (pathname === m.prefix.replace(/\/$/, '') || pathname.startsWith(m.prefix)) {
        baseDir = m.dir;
        relPath = pathname.slice(m.prefix.length);
        break;
      }
    }

    let filePath = normalize(join(baseDir, relPath));
    if (filePath !== baseDir && !filePath.startsWith(baseDir + sep)) {
      res.writeHead(403, cors);
      res.end('forbidden');
      return;
    }

    try {
      const st = await stat(filePath);
      if (st.isDirectory()) {
        filePath = join(filePath, 'index.html');
        await stat(filePath);
      }
    } catch (e) {
      res.writeHead(404, { ...cors, 'content-type': 'text/plain' });
      res.end(`not found: ${pathname} (base ${baseDir})`);
      return;
    }

    if (poison && filePath.endsWith('.js')) {
      res.writeHead(200, { ...cors, 'content-type': MIME['.js'] });
      res.end(`throw new Error('injected plugin crash (poison mode)');\n`);
      return;
    }

    try {
      const buf = await readFile(filePath);
      res.writeHead(200, {
        ...cors,
        'content-type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store'
      });
      res.end(buf);
    } catch (e) {
      res.writeHead(500, cors);
      res.end('read error');
    }
  });

  return new Promise((ok, fail) => {
    server.on('error', fail);
    server.listen(port, '127.0.0.1', () => {
      log(`serving ${root}${mountList.length ? ` + mounts ${mountList.map((m) => m.prefix).join(',')}` : ''}${down ? '  (DOWN: 404)' : ''}${poison ? '  (POISON: crash)' : ''}`);
      ok({ server, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

// CLI
// 注意：不能用字符串拼 'file://' + argv[1] 判断——import.meta.url 里的中文路径是
// URL 编码的（%E5%8F%AF…），而 argv[1] 是未编码的原生路径，中文目录下永远不相等。
// 必须用 pathToFileURL 做规范化比较。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [rootDir, portStr, ...flags] = process.argv.slice(2);
  if (!rootDir || !portStr) {
    console.error('usage: node tools/serve.mjs <root> <port> [--down] [--poison]');
    process.exit(1);
  }
  startStatic(rootDir, Number(portStr), {
    down: flags.includes('--down'),
    poison: flags.includes('--poison')
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
