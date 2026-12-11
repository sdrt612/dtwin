/**
 * 资产注册中心（Asset Registry）
 *
 * 纯数据服务，不依赖 Three.js 与 DOM。
 *
 * ── 职责 ──────────────────────────────────────────────────────────
 *   1. 扫描 plugins/ 目录，汇总各版本插件的 URL、meta 摘要、能力说明书
 *   2. 构建版本兼容矩阵（插件声明的 engineCompatibility × 内核实际版本）
 *   3. 托管 Quality Gate 体检报告与缩略图
 *   4. 提供检索 API：按类型、按能力关键字、按兼容性筛选
 *
 * ── 端点 ──────────────────────────────────────────────────────────
 *   GET  /assets                      全部资产（含版本列表与兼容矩阵）
 *   GET  /assets?type=device          按类型筛选
 *   GET  /assets?q=断路器              按能力/名称关键字检索
 *   GET  /assets?compatible=1         只返回与当前内核兼容的版本
 *   GET  /assets/:type/:name          单个资产详情
 *   GET  /assets/:type/:name/:version 单个版本详情（含报告与缩略图）
 *   POST /report/:type/:name/:version 上传 Quality Gate 报告
 *   POST /thumb/:type/:name/:version  上传缩略图（data URL）
 *   POST /rescan                      重新扫描目录
 *   GET  /health                      健康检查
 */

import { createServer } from 'node:http';
import { readdir, readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { satisfies } from '../../packages/sdk/src/semver.js';

const PORT = Number(process.env.REGISTRY_PORT || 38910);

/** 各类型对应的服务端口（与 tools/dev.mjs 保持一致） */
const TYPE_PORTS = {
  scene: 38901,
  device: 38902,
  interaction: 38903,
  connector: 38906
};

/** 内核实际版本（用于兼容矩阵计算） */
const RUNTIME = {
  sdk: '1.0.0',
  three: '0.170.0',
  kernel: '0.1.0'
};

/**
 * 扫描插件目录，返回资产清单。
 * 目录约定：plugins/<type>/<name>/<version>/index.js
 */
export async function scanAssets(pluginsRoot) {
  const assets = [];
  let types;
  try {
    types = (await readdir(pluginsRoot, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (e) {
    return assets;
  }

  for (const type of types) {
    let names;
    try {
      names = (await readdir(join(pluginsRoot, type), { withFileTypes: true }))
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch (e) {
      continue;
    }

    for (const name of names) {
      let versionDirs;
      try {
        versionDirs = (await readdir(join(pluginsRoot, type, name), { withFileTypes: true }))
          .filter((d) => d.isDirectory() && /^v\d+/.test(d.name))
          .map((d) => d.name);
      } catch (e) {
        continue;
      }

      const versions = [];
      for (const vdir of versionDirs) {
        const entry = join(pluginsRoot, type, name, vdir, 'index.js');
        if (!existsSync(entry)) continue;
        const meta = await extractMeta(entry);
        if (!meta) continue;
        const version = meta.version || vdir.replace(/^v/, '');
        versions.push({
          version,
          dir: vdir,
          url: `http://127.0.0.1:${TYPE_PORTS[type] || 38900}/${name}/${vdir}/index.js`,
          meta,
          compatibility: checkCompat(meta.engineCompatibility),
          report: null,
          thumbnail: null
        });
      }

      if (versions.length === 0) continue;

      // 版本排序：semver 降序（最新在前）
      versions.sort((a, b) => cmpVersion(b.version, a.version));

      const latest = versions[0];
      assets.push({
        type,
        name,
        label: latest.meta.label || name,
        latest: latest.version,
        versions,
        // 能力说明书（取最新版本）
        capabilities: latest.meta.capabilities || {},
        viewpoints: latest.meta.viewpoints || {},
        sockets: latest.meta.sockets || []
      });
    }
  }

  return assets;
}

/**
 * 从插件入口文件提取 meta。
 *
 * 插件的 meta 是纯数据声明，但有两种写法纯静态解析处理不了：
 *   - 引用了 import 进来的常量（如 interaction 的 `events: [MsgType.INTERACT_CLICK]`）
 *   - 用展开语法继承上一版本（如 v2 的 `{ ...v1Meta, version: '2.0.0' }`）
 *
 * 因此用动态 import。插件只 import `three` 与 `@twin/sdk`，这两者由底座
 * Import Maps 提供、在 Node 下不可解析，所以先注册轻量替身模块。
 * 替身只提供「求值 meta 需要的常量」，插件的建模代码在 createPlugin() 里，
 * 未被调用，不会触碰 three 的实际功能。
 */
let _shimsReady = false;
const _shimCache = new Map();

async function ensureShims() {
  if (_shimsReady) return;
  _shimsReady = true;
  // 用 data: URL 注册替身模块，让插件的 bare specifier 能解析
  const sdkSrc = `
    export const SDK_VERSION = '1.0.0';
    export const PluginType = { SCENE:'scene', DEVICE:'device', CONNECTOR:'connector', INTERACTION:'interaction' };
    export const MsgType = new Proxy({}, { get: (_, k) => String(k) });
    export const DragPhase = { START:'start', MOVE:'move', END:'end' };
    export const DragMode = { ROTATE:'rotate', SLIDE:'slide' };
    export const Layers = { DEFAULT:0, INTERACTIVE:1, STATIC:2 };
    export const DEVICE_ORIGIN = { FLOOR:'floor', WALL:'wall', CEILING:'ceiling' };
    export const SLOT_PREFIX = 'slot_';
    export const VisualStandard = { limits:{} };
    export const DEPENDENCY_WHITELIST = [];
    export function tagInteractive(){ return null; }
    export function findInteractiveAncestor(){ return null; }
    export function normalizeDrag(){ return 0; }
    export function denormalizeDrag(){ return 0; }
    export function makeCmdId(){ return ''; }
    export function envelope(){ return {}; }
    export function validateEnvelope(){ return null; }
    export function assertPlainPayload(){}
    export function validateMeta(){ return { ok:true, errors:[] }; }
    export function checkCompatibility(){ return { ok:true, reasons:[] }; }
    export function satisfies(){ return true; }
    export class EventBus { on(){ return ()=>{}; } off(){} emit(){} publish(){} clear(){} }
    export const SDK_PACKAGE_VERSION = '1.0.0';
  `;
  // three 替身：只提供插件顶层可能用到的类（都是空壳）
  const threeSrc = `
    const noop = () => {};
    class V3 { constructor(){} set(){} copy(){} clone(){ return new V3(); } fromArray(){} toArray(){ return [0,0,0]; } applyMatrix4(){ return this; } lerp(){ return this; } add(){ return this; } }
    class Q { setFromEuler(){} toArray(){ return [0,0,0,1]; } copy(){} }
    class E { }
    class Obj { constructor(){ this.position=new V3(); this.rotation=new E(); this.quaternion=new Q(); this.scale=new V3(); this.children=[]; this.userData={}; this.layers={ set:noop, mask:1, enableAll:noop }; this.material=null; this.geometry=null; this.name=''; }
      add(){ return this; } remove(){} traverse(){} clear(){} getObjectByName(){ return null; } removeFromParent(){} updateWorldMatrix(){} updateMatrixWorld(){} getWorldPosition(){ return new V3(); } getWorldQuaternion(){ return new Q(); } lookAt(){} }
    class Mesh extends Obj {}
    class Geo { constructor(){} translate(){ return this; } rotateX(){ return this; } rotateY(){ return this; } rotateZ(){ return this; } dispose(){} computeBoundingBox(){} getCenter(){ return new V3(); } setFromObject(){ return this; } }
    class Mat { constructor(){ this.color={ setHex:noop, copy:noop, set:noop, getHexString:()=>'000000', multiplyScalar:noop }; this.emissive={ setHex:noop, copy:noop }; this.uniforms={}; } dispose(){} }
    export const Vector3 = V3; export const Vector2 = V3; export const Quaternion = Q; export const Euler = E;
    export const Object3D = Obj; export const Group = Obj; export { Mesh }; export const LineSegments = Mesh; export const Line = Mesh;
    export const BufferGeometry = Geo; export const BoxGeometry = Geo; export const PlaneGeometry = Geo; export const CircleGeometry = Geo;
    export const CylinderGeometry = Geo; export const SphereGeometry = Geo; export const EdgesGeometry = Geo; export const TubeGeometry = Geo;
    export const Material = Mat; export const MeshStandardMaterial = Mat; export const MeshBasicMaterial = Mat; export const LineBasicMaterial = Mat; export const ShaderMaterial = Mat;
    export const CatmullRomCurve3 = class { constructor(){} getLength(){ return 1; } };
    export const TextureLoader = class { loadAsync(){ return Promise.resolve({}); } };
    export const CanvasTexture = class { constructor(){ this.colorSpace=''; } dispose(){} };
    export const Raycaster = class { setFromCamera(){} intersectObjects(){ return []; } };
    export const Box3 = class { setFromObject(){ return this; } getCenter(){ return new V3(); } getSize(){ return new V3(); } isEmpty(){ return true; } };
    export const Color = class { constructor(){ this.r=0;this.g=0;this.b=0; } setHex(){ return this; } copy(){ return this; } clone(){ return new Color(); } getHexString(){ return '000000'; } multiplyScalar(){ return this; } lerp(){ return this; } };
    export const MathUtils = { degToRad:(d)=>d*Math.PI/180, radToDeg:(r)=>r*180/Math.PI, lerp:(a,b,t)=>a+(b-a)*t };
    export const REVISION = '170';
    export const SRGBColorSpace = 'srgb';
    export const AxesHelper = Obj; export const GridHelper = Obj; export const ArrowHelper = Obj;
    export const DirectionalLight = Obj; export const PointLight = Obj; export const HemisphereLight = Obj;
    export const WebGLRenderer = Obj; export const Scene = Obj; export const PerspectiveCamera = Obj;
    export const CSS2DRenderer = Obj; export const CSS2DObject = Obj;
    export const PMREMGenerator = Obj; export const RoomEnvironment = Obj;
    export const Layers = { DEFAULT:0, INTERACTIVE:1, STATIC:2 };
    export default { REVISION };
  `;
  const mk = (src) => `data:text/javascript;base64,${Buffer.from(src, 'utf8').toString('base64')}`;
  _shimCache.set('three', mk(threeSrc));
  _shimCache.set('@twin/sdk', mk(sdkSrc));
  // three/addons/* 子路径：统一映射到一个导出常用类的替身
  _shimCache.set('three/addons/', mk(`
    const noop = () => {};
    class Ctl { constructor(){ this.enabled=true; this.target={ copy:noop, clone:()=>({}), lerpVectors:noop, set:noop }; this.object={}; }
      update(){} dispose(){} }
    export const OrbitControls = Ctl;
    export class GLTFLoader { setDRACOLoader(){} setKTX2Loader(){} loadAsync(){ return Promise.resolve({ scene:{} }); } }
    export class DRACOLoader { setDecoderPath(){} setDecoderConfig(){} dispose(){} }
    export class KTX2Loader { setTranscoderPath(){} detectSupport(){} dispose(){} }
    export const CSS2DRenderer = class { constructor(){ this.domElement={ style:{}, setAttribute:noop }; } setSize(){} render(){} };
    export const CSS2DObject = class { constructor(){ this.element={ style:{}, classList:{ add:noop } }; this.center={ set:noop }; } };
    export const EffectComposer = class { constructor(){ this.passes=[]; this.renderTarget1={ dispose:noop }; this.renderTarget2={ dispose:noop }; } addPass(){} render(){} setSize(){} };
    export const RenderPass = class { constructor(){} dispose(){} };
    export const UnrealBloomPass = class { constructor(){} dispose(){} };
    export const OutputPass = class { dispose(){} };
    export const OutlinePass = class { dispose(){} };
    export const ShaderPass = class { dispose(){} };
    export const MaskPass = class { dispose(){} };
    export const Pass = class {};
    export const RoomEnvironment = class { traverse(){} };
    export const mergeGeometries = noop;
    export default {};
  `));
}

async function extractMeta(entryPath) {
  await ensureShims();
  try {
    const url = await buildModuleUrl(entryPath, new Set());
    const mod = await import(url);
    return mod.meta || null;
  } catch (e) {
    if (process.env.REGISTRY_DEBUG) console.error(`[registry] extractMeta 失败 ${entryPath}: ${e.message}`);
    return null;
  }
}

/**
 * 把插件源码改写成可 import 的 data: URL。
 * - bare specifier（three / @twin/sdk）替换成替身
 * - 相对路径 import（如 v2 的 '../v1/index.js'）递归改写，保证依赖链也能解析
 */
async function buildModuleUrl(entryPath, visited) {
  if (visited.has(entryPath)) return _shimCache.get(entryPath);
  visited.add(entryPath);

  let src = await readFile(entryPath, 'utf8');
  // 先替换最长前缀（three/addons/ 要在 three 之前处理）
  const specs = [..._shimCache.keys()].sort((a, b) => b.length - a.length);
  for (const spec of specs) {
    const url = _shimCache.get(spec);
    const esc = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (spec.endsWith('/')) {
      // 前缀匹配：three/addons/xxx/yyy.js → 替身
      src = src.replace(new RegExp(`from\\s+['"]${esc}[^'"]*['"]`, 'g'), `from '${url}'`);
      src = src.replace(new RegExp(`import\\s+['"]${esc}[^'"]*['"]`, 'g'), `import '${url}'`);
    } else {
      src = src.replace(new RegExp(`from\\s+['"]${esc}['"]`, 'g'), `from '${url}'`);
      src = src.replace(new RegExp(`import\\s+['"]${esc}['"]`, 'g'), `import '${url}'`);
    }
  }

  // 递归处理相对 import
  const dir = dirname(entryPath);
  const relMatches = [...src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)];
  for (const m of relMatches) {
    const abs = resolve(dir, m[1]);
    const sub = await buildModuleUrl(abs, visited);
    src = src.split(m[0]).join(`from '${sub}'`);
  }

  const dataUrl = `data:text/javascript;base64,${Buffer.from(src, 'utf8').toString('base64')}`;
  _shimCache.set(entryPath, dataUrl);
  return dataUrl;
}

/** 计算插件与当前内核的兼容性 */
export function checkCompat(compat) {
  const reasons = [];
  if (!compat || typeof compat !== 'object') {
    return { ok: false, reasons: ['未声明 engineCompatibility'] };
  }
  if (compat.sdk && !satisfies(RUNTIME.sdk, compat.sdk)) {
    reasons.push(`sdk 需要 ${compat.sdk}，内核是 ${RUNTIME.sdk}`);
  }
  if (compat.three && !satisfies(RUNTIME.three, compat.three)) {
    reasons.push(`three 需要 ${compat.three}，内核是 ${RUNTIME.three}`);
  }
  return { ok: reasons.length === 0, reasons, declared: compat };
}

function cmpVersion(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/** 能力关键字检索：在名称、标签、部件、动作、状态、视角里找 */
export function searchAssets(assets, q) {
  if (!q) return assets;
  const kw = q.toLowerCase();
  return assets.filter((a) => {
    const hay = [
      a.name, a.label, a.type,
      ...Object.keys(a.capabilities.states || {}),
      ...(a.capabilities.parts || []).map((p) => `${p.id} ${p.label || ''}`),
      ...(a.capabilities.actions || []).map((x) => `${x.id} ${x.label || ''}`),
      ...Object.keys(a.viewpoints || {}),
      ...(a.sockets || []).map((s) => `${s.id} ${s.label || ''}`)
    ].join(' ').toLowerCase();
    return hay.includes(kw);
  });
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------
export async function startRegistryServer({ port = PORT, pluginsRoot, quiet = false } = {}) {
  const root = pluginsRoot || resolve(new URL('../../plugins', import.meta.url).pathname);
  const dataDir = join(root, '..', '.registry');
  const log = (...a) => { if (!quiet) console.log('[registry]', ...a); };

  let assets = await scanAssets(root);
  await loadPersisted(dataDir, assets);
  log(`扫描到 ${assets.length} 个资产，共 ${assets.reduce((s, a) => s + a.versions.length, 0)} 个版本`);

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': '*'
  };

  const readBody = (req) => new Promise((ok) => {
    let buf = '';
    req.on('data', (d) => { buf += d; });
    req.on('end', () => ok(buf));
  });

  const json = (res, code, obj) => {
    res.writeHead(code, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify(obj, null, 2));
  };

  const http = createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        runtime: RUNTIME,
        assetCount: assets.length,
        versionCount: assets.reduce((s, a) => s + a.versions.length, 0)
      });
    }

    if (url.pathname === '/rescan' && req.method === 'POST') {
      assets = await scanAssets(root);
      await loadPersisted(dataDir, assets);
      return json(res, 200, { ok: true, assetCount: assets.length });
    }

    // GET /assets[...]
    if (parts[0] === 'assets' && req.method === 'GET') {
      const type = url.searchParams.get('type');
      const q = url.searchParams.get('q');
      const onlyCompatible = url.searchParams.get('compatible') === '1';

      // 单个版本详情
      if (parts.length === 4) {
        const a = assets.find((x) => x.type === parts[1] && x.name === parts[2]);
        const v = a?.versions.find((x) => x.version === parts[3] || x.dir === parts[3]);
        if (!v) return json(res, 404, { error: 'version not found' });
        return json(res, 200, { ...v, asset: { type: a.type, name: a.name, label: a.label } });
      }
      // 单个资产详情
      if (parts.length === 3) {
        const a = assets.find((x) => x.type === parts[1] && x.name === parts[2]);
        if (!a) return json(res, 404, { error: 'asset not found' });
        return json(res, 200, a);
      }

      let list = assets;
      if (type) list = list.filter((a) => a.type === type);
      if (q) list = searchAssets(list, q);
      if (onlyCompatible) {
        list = list.map((a) => ({
          ...a,
          versions: a.versions.filter((v) => v.compatibility.ok)
        })).filter((a) => a.versions.length > 0);
      }
      return json(res, 200, { runtime: RUNTIME, count: list.length, assets: list });
    }

    // POST /report/:type/:name/:version
    if (parts[0] === 'report' && req.method === 'POST' && parts.length === 4) {
      const a = assets.find((x) => x.type === parts[1] && x.name === parts[2]);
      const v = a?.versions.find((x) => x.version === parts[3] || x.dir === parts[3]);
      if (!v) return json(res, 404, { error: 'version not found' });
      try {
        const body = await readBody(req);
        v.report = JSON.parse(body || '{}');
        await persist(dataDir, parts[1], parts[2], v.version, 'report', v.report);
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    // POST /thumb/:type/:name/:version
    if (parts[0] === 'thumb' && req.method === 'POST' && parts.length === 4) {
      const a = assets.find((x) => x.type === parts[1] && x.name === parts[2]);
      const v = a?.versions.find((x) => x.version === parts[3] || x.dir === parts[3]);
      if (!v) return json(res, 404, { error: 'version not found' });
      try {
        const body = await readBody(req);
        v.thumbnail = JSON.parse(body || '{}').dataUrl || null;
        await persist(dataDir, parts[1], parts[2], v.version, 'thumb', { dataUrl: v.thumbnail });
        return json(res, 200, { ok: true });
      } catch (e) {
        return json(res, 400, { error: e.message });
      }
    }

    res.writeHead(404, cors);
    res.end();
  });

  return new Promise((ok) => {
    http.listen(port, '127.0.0.1', () => {
      log(`listening on http://127.0.0.1:${port}`);
      ok({
        http,
        getAssets: () => assets,
        rescan: async () => { assets = await scanAssets(root); await loadPersisted(dataDir, assets); return assets; },
        close: () => new Promise((r) => http.close(r))
      });
    });
  });
}

/** 持久化体检报告与缩略图到 .registry/ 目录 */
async function persist(dataDir, type, name, version, kind, data) {
  try {
    const dir = join(dataDir, type, name, version);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${kind}.json`), JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    // 持久化失败不影响服务
  }
}

/** 启动时加载已持久化的报告与缩略图 */
async function loadPersisted(dataDir, assets) {
  for (const a of assets) {
    for (const v of a.versions) {
      for (const kind of ['report', 'thumb']) {
        const f = join(dataDir, a.type, a.name, v.version, `${kind}.json`);
        if (!existsSync(f)) continue;
        try {
          const data = JSON.parse(await readFile(f, 'utf8'));
          if (kind === 'report') v.report = data;
          else v.thumbnail = data.dataUrl || null;
        } catch (e) {
          // 忽略损坏文件
        }
      }
    }
  }
}

// 直接运行
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startRegistryServer();
}
