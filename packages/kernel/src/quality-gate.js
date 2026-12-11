/**
 * @twin/kernel — Quality Gate 自动化准入体检
 * 校验项：① 三角面数与 DrawCall  ② 贴图尺寸与显存  ③ 违规实时光源 / 直接操作 DOM
 *        ④ update(dt) 耗时  ⑤ 挂载→触发全部动作→卸载→显存增量归零
 */

import * as THREE from 'three';
import { VisualStandard, Layers } from '@twin/sdk';

const DYNAMIC_LIGHT_TYPES = ['PointLight', 'SpotLight', 'DirectionalLight', 'RectAreaLight'];

/** 统计一棵子树里的三角面数、网格数、贴图字节、动态光源等 */
export function measureSubtree(root, { renderer = null } = {}) {
  const out = {
    meshes: 0,
    triangles: 0,
    drawCalls: 0,
    materials: new Set(),
    geometries: new Set(),
    textures: new Map(),
    textureBytes: 0,
    maxTextureSize: 0,
    dynamicLights: [],
    domMutations: [],
    interactiveMeshes: 0,
    layersUsage: new Set()
  };

  root.traverse((o) => {
    if (o.isMesh || o.isLine || o.isPoints) {
      out.meshes += 1;
      out.drawCalls += 1;
      out.layersUsage.add(o.layers.mask);
      const g = o.geometry;
      if (g) {
        out.geometries.add(g);
        if (g.index) out.triangles += g.index.count / 3;
        else if (g.attributes?.position) out.triangles += g.attributes.position.count / 3;
      }
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) {
        if (!m) continue;
        out.materials.add(m);
        for (const key of ['map', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap']) {
          const t = m[key];
          if (t && t.isTexture && !out.textures.has(t)) out.textures.set(t, key);
        }
      }
      if (o.userData?.interactive) out.interactiveMeshes += 1;
    }
    if (o.isLight) {
      const t = o.type || o.constructor?.name;
      if (DYNAMIC_LIGHT_TYPES.includes(t) && !o.userData?.kernelGranted) {
        out.dynamicLights.push({ type: t, name: o.name || '(unnamed)' });
      }
    }
  });

  for (const t of out.textures.keys()) {
    const w = t.image?.width || 0;
    const h = t.image?.height || 0;
    // RGBA8 + mipmap 近似 1.33 倍
    const bytes = Math.round(w * h * 4 * 1.333);
    out.textureBytes += bytes;
    out.maxTextureSize = Math.max(out.maxTextureSize, w, h);
  }

  return {
    meshes: out.meshes,
    triangles: Math.round(out.triangles),
    drawCalls: out.drawCalls,
    materialCount: out.materials.size,
    geometryCount: out.geometries.size,
    textureCount: out.textures.size,
    textureBytes: out.textureBytes,
    maxTextureSize: out.maxTextureSize,
    dynamicLights: out.dynamicLights,
    interactiveMeshes: out.interactiveMeshes,
    layersUsage: [...out.layersUsage],
    _materials: out.materials,
    _geometries: out.geometries,
    _textures: out.textures
  };
}

/**
 * DOM 违规监测：记录插件 mount 期间对宿主 DOM 的直接写入。
 * 插件只允许通过 ctx.ui.createAnchorLabel() 创建标签。
 */
export class DomGuard {
  constructor(target) {
    this.target = target;
    this.violations = [];
    this._observer = null;
    this._active = false;
  }

  start() {
    this.violations = [];
    this._active = true;
    this._observer = new MutationObserver((records) => {
      if (!this._active) return;
      for (const r of records) {
        const el = r.target;
        if (!el || !this.target.contains(el)) continue;
        // 允许内核自己管理的 CSS2D 标签容器
        if (el.getAttribute?.('data-twin-labels') === '1') continue;
        if (el.closest?.('[data-twin-labels="1"]')) continue;
        if (r.type === 'childList') {
          for (const n of r.addedNodes) {
            if (n.nodeType === 1 && n.closest?.('[data-twin-labels="1"]')) continue;
            this.violations.push({
              kind: 'dom-write',
              detail: `added <${n.nodeName?.toLowerCase()}> into <${el.nodeName?.toLowerCase()}>`
            });
          }
        }
      }
    });
    this._observer.observe(this.target, { childList: true, subtree: true });
  }

  stop() {
    this._active = false;
    if (this._observer) {
      this._observer.disconnect();
      this._observer = null;
    }
    return this.violations;
  }
}

/**
 * 一键准入体检。
 * @param {object} o
 * @param {import('./kernel.js').Kernel} o.kernel
 * @param {object} o.mountFn  () => Promise<record>  挂载入口
 * @param {object} o.pluginInstance
 * @param {object} o.meta
 * @param {(line:string)=>void} [o.onLine]
 */
export async function runQualityGate({ kernel, mountFn, meta, onLine = () => {} }) {
  const limits = VisualStandard.limits;
  const checks = [];
  const add = (id, label, pass, detail, level = 'fail') => {
    checks.push({ id, label, pass, detail, level: pass ? 'ok' : level });
    onLine(`${pass ? '✅' : level === 'warn' ? '⚠️' : '❌'} ${label} — ${detail}`);
  };

  const memBefore = {
    geometries: kernel.renderer.info.memory.geometries,
    textures: kernel.renderer.info.memory.textures
  };

  const guard = new DomGuard(kernel.container);
  guard.start();

  // ---- 挂载 ----
  let rec;
  try {
    rec = await mountFn();
  } catch (e) {
    guard.stop();
    add('mount', '挂载', false, e.message);
    return { pass: false, checks, error: e.message };
  }

  const stats = measureSubtree(rec.group);
  const renderStats = kernel.getRenderStats();

  // ① 面数与 DrawCall
  add('triangles', '三角面数', stats.triangles <= limits.maxTrianglesPerDevice,
    `${stats.triangles.toLocaleString()} / 上限 ${limits.maxTrianglesPerDevice.toLocaleString()}`);
  add('drawcalls', 'DrawCall（设备自身网格数）', stats.drawCalls <= limits.maxDrawCallsPerDevice,
    `${stats.drawCalls} / 上限 ${limits.maxDrawCallsPerDevice}`);

  // ② 贴图
  add('texSize', '贴图最大尺寸', stats.maxTextureSize <= limits.maxTextureSize,
    stats.textureCount === 0 ? '无贴图' : `${stats.maxTextureSize}px / 上限 ${limits.maxTextureSize}px`);
  const mb = stats.textureBytes / 1024 / 1024;
  add('texMem', '贴图显存估算', mb <= limits.maxTextureBytes / 1024 / 1024,
    `${mb.toFixed(2)} MB（${stats.textureCount} 张）/ 上限 ${(limits.maxTextureBytes / 1024 / 1024).toFixed(0)} MB`);

  // ③ 光源与 DOM 红线
  add('lights', '无违规实时动态光源', stats.dynamicLights.length === 0,
    stats.dynamicLights.length === 0
      ? '通过（未发现 PointLight/SpotLight/DirectionalLight）'
      : `发现 ${stats.dynamicLights.length} 个：${stats.dynamicLights.map((l) => `${l.type}(${l.name})`).join(', ')}`);

  // ④ update 耗时（预热 30 帧后统计 120 帧）
  const upd = await measureUpdateCost(kernel, rec, 150);
  add('updateCost', 'update(dt) 单帧耗时', upd.avg <= limits.maxUpdateMs,
    `avg ${upd.avg.toFixed(3)} ms / max ${upd.max.toFixed(3)} ms / 上限 ${limits.maxUpdateMs} ms`,
    'warn');

  // ⑤ 动作遍历 + 显存泄漏
  const actionResults = [];
  const actions = meta.capabilities?.actions || [];
  for (const a of actions) {
    try {
      const t0 = performance.now();
      rec.instance.onCommand?.({
        type: 'device.exec',
        source: 'quality-gate',
        cmdId: `qg_${a.id}`,
        payload: { deviceId: rec.id, action: a.id, params: defaultParams(a.params), instant: true }
      });
      actionResults.push({ id: a.id, ok: true, ms: performance.now() - t0 });
      onLine(`▶ 动作 ${a.id} 触发成功`);
    } catch (e) {
      actionResults.push({ id: a.id, ok: false, error: e.message });
      onLine(`❌ 动作 ${a.id} 失败：${e.message}`);
    }
    await nextFrames(kernel, 4);
  }
  add('actions', '全部动作可触发', actionResults.every((r) => r.ok),
    `${actionResults.filter((r) => r.ok).length}/${actionResults.length} 成功`);

  // 拖拽约束自检：连续拖拽部件必须声明合法 range
  const dragParts = (meta.capabilities?.parts || []).filter((p) => p.drag);
  add('dragDecl', '连续拖拽约束声明', dragParts.every((p) => Array.isArray(p.drag.range) && p.drag.range.length === 2),
    dragParts.length === 0 ? '无连续拖拽部件' : `${dragParts.map((p) => `${p.id}[${p.drag.range.join('~')}]`).join(', ')}`);

  // 交互图层自检：可交互网格必须落在交互图层
  const wrongLayer = [];
  rec.group.traverse((o) => {
    if (o.isMesh && o.userData?.interactive) {
      if ((o.layers.mask & (1 << Layers.INTERACTIVE)) === 0) wrongLayer.push(o.name || o.uuid.slice(0, 6));
    }
  });
  add('layers', '可交互网格位于交互图层', wrongLayer.length === 0,
    wrongLayer.length === 0 ? `${stats.interactiveMeshes} 个可交互网格均在 Layer ${Layers.INTERACTIVE}` : `未设置：${wrongLayer.join(', ')}`);

  // 卸载并断言显存归零
  const memMid = {
    geometries: kernel.renderer.info.memory.geometries,
    textures: kernel.renderer.info.memory.textures
  };
  await kernel.unmountPlugin(rec.type, rec.id);
  await nextFrames(kernel, 3);
  const memAfter = {
    geometries: kernel.renderer.info.memory.geometries,
    textures: kernel.renderer.info.memory.textures
  };
  const dGeo = memAfter.geometries - memBefore.geometries;
  const dTex = memAfter.textures - memBefore.textures;
  add('leakGeo', '卸载后 geometries 增量归零', dGeo === 0,
    `挂载前 ${memBefore.geometries} → 挂载后 ${memMid.geometries} → 卸载后 ${memAfter.geometries}（增量 ${dGeo}）`);
  add('leakTex', '卸载后 textures 增量归零', dTex === 0,
    `挂载前 ${memBefore.textures} → 挂载后 ${memMid.textures} → 卸载后 ${memAfter.textures}（增量 ${dTex}）`);

  // DOM 红线（卸载后统一结算）
  const domViolations = guard.stop();
  add('dom', '未直接操作宿主 DOM', domViolations.length === 0,
    domViolations.length === 0 ? '通过（仅经 ctx.ui.createAnchorLabel 创建标签）' : `发现 ${domViolations.length} 处：${domViolations.slice(0, 3).map((v) => v.detail).join('; ')}`);

  const pass = checks.every((c) => c.pass || c.level === 'warn');
  const hardFail = checks.filter((c) => !c.pass && c.level !== 'warn').length;

  return {
    pass: hardFail === 0,
    checks,
    stats: {
      triangles: stats.triangles,
      drawCalls: stats.drawCalls,
      textureCount: stats.textureCount,
      textureMB: Number(mb.toFixed(2)),
      maxTextureSize: stats.maxTextureSize,
      updateAvgMs: Number(upd.avg.toFixed(4)),
      updateMaxMs: Number(upd.max.toFixed(4)),
      renderCalls: renderStats.calls,
      memBefore,
      memMid,
      memAfter,
      actionResults
    }
  };
}

function defaultParams(paramSpec = {}) {
  const out = {};
  for (const [k, v] of Object.entries(paramSpec || {})) {
    if (v.type === 'enum') out[k] = v.values?.[0];
    else if (v.type === 'boolean') out[k] = v.default ?? true;
    else if (v.type === 'number') out[k] = v.default ?? 0;
    else if (v.default !== undefined) out[k] = v.default;
  }
  return out;
}

function nextFrames(kernel, n) {
  return new Promise((resolve) => {
    let left = n;
    const off = kernel.onFrame(() => {
      left -= 1;
      if (left <= 0) {
        off();
        resolve();
      }
    });
  });
}

async function measureUpdateCost(kernel, rec, frames) {
  const off = kernel._updateStats; // 直接读取内核统计
  const key = rec.key;
  const before = off.get(key) ? { ...off.get(key) } : { total: 0, max: 0, n: 0 };
  await nextFrames(kernel, 30); // 预热
  const warm = off.get(key) ? { ...off.get(key) } : { total: 0, max: 0, n: 0 };
  await nextFrames(kernel, frames);
  const end = off.get(key) ? { ...off.get(key) } : { total: 0, max: 0, n: 0 };
  const n = Math.max(end.n - warm.n, 1);
  return {
    avg: (end.total - warm.total) / n,
    max: end.max,
    _before: before
  };
}

export { THREE };
