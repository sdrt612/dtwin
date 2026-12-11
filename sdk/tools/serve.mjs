/**
 * 零依赖静态文件服务（SDK 自带）
 *
 * 只用 Node 内置模块，不需要 npm install。
 * 自动给所有响应加 CORS 头（ESM 跨域加载插件必需）。
 *
 * 用法：
 *   import { startStatic } from './serve.mjs';
 *   await startStatic('./plugins', 38901);
 */

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.ktx2': 'image/ktx2',
  '.bin': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

/** 允许的跨域头：ESM 插件跨端口加载必需 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-max-age': '86400'
};

/**
 * 启动静态服务。
 * @param {string} rootDir 服务根目录
 * @param {number} port 端口
 * @param {object} [opts]
 * @param {Array<{prefix:string,dir:string}>} [opts.mounts] 额外挂载点
 * @param {boolean} [opts.quiet] 静默模式
 * @param {Function} [opts.onRequest] 自定义处理（返回 true 表示已处理）
 */
export function startStatic(rootDir, port, opts = {}) {
  const root = resolve(rootDir);
  const mounts = (opts.mounts || []).map((m) => ({ prefix: m.prefix, dir: resolve(m.dir) }));
  const log = (...a) => { if (!opts.quiet) console.log(`[static:${port}]`, ...a); };

  const server = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      res.end();
      return;
    }

    // 自定义处理优先（体检回传等）
    if (opts.onRequest) {
      const handled = await opts.onRequest(req, res);
      if (handled) return;
    }

    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch (e) {
      res.writeHead(400, CORS);
      res.end('bad request');
      return;
    }

    // 挂载点优先
    let base = root;
    let rel = urlPath;
    for (const m of mounts) {
      if (urlPath.startsWith(m.prefix)) {
        base = m.dir;
        rel = urlPath.slice(m.prefix.length) || '/';
        break;
      }
    }

    let filePath = normalize(join(base, rel));
    // 目录穿越防护
    if (filePath !== base && !filePath.startsWith(base + sep)) {
      res.writeHead(403, CORS);
      res.end('forbidden');
      return;
    }

    try {
      const st = await stat(filePath);
      if (st.isDirectory()) {
        // 目录 → 找 index.html
        filePath = join(filePath, 'index.html');
        await stat(filePath);
      }
      const buf = await readFile(filePath);
      const type = MIME[extname(filePath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, {
        ...CORS,
        'content-type': type,
        'content-length': buf.length,
        // 开发期禁用缓存，改完刷新即生效
        'cache-control': 'no-store'
      });
      res.end(buf);
    } catch (e) {
      res.writeHead(404, { ...CORS, 'content-type': 'text/plain; charset=utf-8' });
      res.end(`404 ${urlPath}`);
    }
  });

  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      log(`serving ${root} → http://127.0.0.1:${port}`);
      ok({
        server,
        port,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

// 直接运行：node serve.mjs <dir> <port>
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = process.argv[2] || '.';
  const port = Number(process.argv[3] || 38901);
  startStatic(dir, port).catch((e) => {
    console.error(`❌ 启动失败：${e.message}`);
    process.exit(1);
  });
}
