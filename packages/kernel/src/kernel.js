/**
 * @twin/kernel — 微内核底座
 * 职责：WebGL 画布、唯一渲染主循环、共享 THREE 与依赖白名单、动态加载、
 *       2D 标注托管、通信网关、异常隔离。
 * 严格边界：不写死任何场景、设备型号或业务逻辑。
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

import {
  SDK_VERSION,
  PluginType,
  MsgType,
  VisualStandard,
  Layers,
  EventBus,
  validateMeta,
  checkCompatibility,
  validateEnvelope,
  envelope
} from '@twin/sdk';

export const KERNEL_VERSION = '0.1.0';

/** 内核运行态：实际提供给插件的版本号（版本兼容校验依据） */
export const RUNTIME = Object.freeze({
  sdk: SDK_VERSION,
  // THREE.REVISION 是纯数字（如 '170'），补齐为 semver 三段
  three: `0.${THREE.REVISION}.0`,
  kernel: KERNEL_VERSION
});

export class Kernel {
  /**
   * @param {HTMLElement} container
   * @param {object} [opts]
   * @param {object} [opts.assetBase] 资源根路径（loader 相对基准）
   * @param {string} [opts.dracoPath]
   * @param {string} [opts.ktx2Path]
   * @param {boolean} [opts.bloom]
   * @param {boolean} [opts.shadows]
   * @param {(level:string,msg:string,extra?:object)=>void} [opts.onLog]
   */
  constructor(container, opts = {}) {
    this.container = container;
    this.opts = {
      assetBase: './vendor/three/addons/',
      dracoPath: null,
      ktx2Path: null,
      bloom: true,
      shadows: true,
      ...opts
    };

    this.log = this.opts.onLog || ((level, msg, extra) => {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`[kernel] ${msg}`, extra ?? '');
    });

    // ---- 插件注册表 ----
    /** @type {Map<string, object>} */
    this.plugins = new Map(); // key: `${type}:${id}`
    this.scenePlugin = null;
    this.interactionPlugin = null;

    // ---- 事件总线 ----
    this.bus = new EventBus({
      name: 'kernel',
      onError: (msg, env) => this.log('error', `bus: ${msg}`, env)
    });

    // ---- 通信网关 ----
    this.gateway = null;

    // ---- 主循环 ----
    this._rafId = 0;
    this._lastTime = 0;
    this._elapsed = 0;
    this.frameCount = 0;
    this._running = false;
    this._fps = 0;
    this._fpsAcc = 0;
    this._fpsFrames = 0;
    this._lastStats = { calls: 0, triangles: 0 };
    this._updateStats = new Map(); // pluginKey -> { total, max, avg, n }

    this._disposables = [];
    this._tmpVec = new THREE.Vector3();
    /** 实例级帧末钩子与 2D 标签句柄集合 */
    this._frameHooks = new Set();
    this._labelHandles = new Set();

    this._initRenderer();
    this._initScene();
    this._initLoaders();
    this._initUI();
    this._initComposer();
    this._bindResize();
  }

  // =========================================================================
  // 初始化
  // =========================================================================

  _initRenderer() {
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance'
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(this.container.clientWidth || 1280, this.container.clientHeight || 720);

    // 统一视觉校准（全局锁定，插件不得覆盖）
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = VisualStandard.toneMappingExposure;
    renderer.shadowMap.enabled = this.opts.shadows;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.info.autoReset = false; // 由内核统一 reset，便于统计整帧 DrawCall

    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.setAttribute('data-twin-canvas', '1');
    this.container.appendChild(renderer.domElement);
    this.renderer = renderer;
  }

  _initScene() {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0d1117);

    this.camera = new THREE.PerspectiveCamera(
      50,
      (this.container.clientWidth || 1280) / (this.container.clientHeight || 720),
      0.05,
      500
    );
    this.camera.position.set(6, 4, 8);
    this.camera.lookAt(0, 1, 0);
    // 相机必须渲染全部图层：图层只用于射线检测过滤，不做渲染剔除
    this.camera.layers.enableAll();

    // 全局根容器：所有插件挂载到自己的专属 Group 下
    this.root = new THREE.Group();
    this.root.name = 'twin_root';
    this.scene.add(this.root);

    // 统一环境光基底（插件不得私加动态光源；场景插件可申请受限配额）
    this._baseAmbient = new THREE.HemisphereLight(0xffffff, 0x30363d, 0.35);
    this._baseAmbient.name = 'kernel_base_hemi';
    this.scene.add(this._baseAmbient);

    // 统一环境贴图（PMREM），金属材质反射依赖它
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this.envRT = pmrem.fromScene(roomEnv, 0.04);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.55;
    roomEnv.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        if (Array.isArray(o.material)) o.material.forEach((m) => m.dispose());
        else o.material.dispose();
      }
    });
    pmrem.dispose();

    // 动态光源配额（场景插件申请，设备插件禁止）
    this.lighting = {
      used: 0,
      max: 6,
      _lights: [],
      /**
       * 场景插件申请受限动态光源配额。
       * @returns {{ok:boolean, reason?:string}}
       */
      request: (light) => {
        if (this.lighting.used >= this.lighting.max) {
          return { ok: false, reason: `dynamic light quota exhausted (${this.lighting.max})` };
        }
        this.lighting.used += 1;
        this.lighting._lights.push(light);
        return { ok: true };
      },
      release: (light) => {
        const i = this.lighting._lights.indexOf(light);
        if (i >= 0) {
          this.lighting._lights.splice(i, 1);
          this.lighting.used -= 1;
        }
      }
    };
  }

  _initLoaders() {
    const base = new URL(this.opts.assetBase, document.baseURI).href;
    const dracoPath = this.opts.dracoPath || `${base}libs/draco/`;
    const ktx2Path = this.opts.ktx2Path || `${base}libs/basis/`;

    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath(dracoPath);
    this.dracoLoader.setDecoderConfig({ type: 'js' });

    this.ktx2Loader = new KTX2Loader();
    this.ktx2Loader.setTranscoderPath(ktx2Path);
    this.ktx2Loader.detectSupport(this.renderer);

    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
    this.gltfLoader.setKTX2Loader(this.ktx2Loader);

    this.loaders = {
      gltf: this.gltfLoader,
      draco: this.dracoLoader,
      ktx2: this.ktx2Loader
    };
  }

  _initUI() {
    // 2D 标注托管：统一维护 CSS2DRenderer，严禁插件私自操作宿主 DOM
    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.setSize(
      this.container.clientWidth || 1280,
      this.container.clientHeight || 720
    );
    this.labelRenderer.domElement.style.position = 'absolute';
    this.labelRenderer.domElement.style.top = '0';
    this.labelRenderer.domElement.style.left = '0';
    this.labelRenderer.domElement.style.pointerEvents = 'none';
    this.labelRenderer.domElement.style.overflow = 'hidden';
    this.labelRenderer.domElement.setAttribute('data-twin-labels', '1');
    // 宿主容器需为定位上下文
    if (getComputedStyle(this.container).position === 'static') {
      this.container.style.position = 'relative';
    }
    this.container.appendChild(this.labelRenderer.domElement);
  }

  _initComposer() {
    this.composer = null;
    if (!this.opts.bloom) return;
    try {
      const w = this.container.clientWidth || 1280;
      const h = this.container.clientHeight || 720;
      const composer = new EffectComposer(this.renderer);
      composer.addPass(new RenderPass(this.scene, this.camera));
      // 统一 Bloom 阈值：插件自发光材质依赖此阈值
      this.bloomPass = new UnrealBloomPass(
        new THREE.Vector2(w, h),
        VisualStandard.bloom.strength,
        VisualStandard.bloom.radius,
        VisualStandard.bloom.threshold
      );
      composer.addPass(this.bloomPass);
      composer.addPass(new OutputPass());
      this.composer = composer;
    } catch (e) {
      this.log('warn', `post-processing disabled: ${e.message}`);
      this.composer = null;
    }
  }

  _bindResize() {
    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);
  }

  resize() {
    const w = this.container.clientWidth || 1280;
    const h = this.container.clientHeight || 720;
    this.renderer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
    if (this.composer) this.composer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // =========================================================================
  // 受控上下文注入
  // =========================================================================

  /**
   * 构造插件专属上下文。插件只能通过 ctx 接触系统。
   * @param {string} type 插件类型
   * @param {string} id 插件实例 id
   * @param {THREE.Group} group 插件专属父级 Group
   */
  _createContext(type, id, group) {
    const kernel = this;
    const key = `${type}:${id}`;
    return {
      THREE,
      kernelVersion: KERNEL_VERSION,
      runtime: RUNTIME,
      /** 插件专属父级 Group（已加入 root） */
      group,
      /** 根场景（只读引用） */
      scene: this.scene,
      /** 只读相机引用（禁止插件改写投影矩阵） */
      camera: this.camera,
      canvas: this.renderer.domElement,
      /** 内核只读引用：供插件查询已挂载插件与锚点（禁止插件直接调用内核写接口） */
      kernel: this,
      bus: this.bus,
      loaders: this.loaders,
      /** 动态光源配额（仅场景插件可用） */
      lighting: this.lighting,
      layers: Layers,
      visual: VisualStandard,
      pluginKey: key,
      log: (level, msg, extra) => this.log(level, `[${key}] ${msg}`, extra),
      /** 2D 标注托管接口 */
      ui: {
        /**
         * 创建跟随 3D 锚点的 2D 标签。宿主 DOM 由内核统一管理。
         * @param {THREE.Object3D} parent 挂载父节点（局部坐标）
         * @param {object} o { position:[x,y,z], html?, className?, maxDistance? }
         */
        createAnchorLabel(parent, o = {}) {
          const el = document.createElement('div');
          el.className = `twin-label ${o.className || ''}`.trim();
          if (o.html !== undefined) el.innerHTML = o.html;
          const obj = new THREE.Object3D();
          // 直接复用官方 CSS2DObject，由内核统一持有，插件只拿句柄
          const label = new CSS2DObject(el);
          label.name = o.name || 'anchor_label';
          if (o.position) label.position.fromArray(o.position);
          if (o.center) label.center.set(o.center[0], o.center[1]);
          label.userData = { maxDistance: o.maxDistance ?? null, twinLabel: true };
          (parent || group).add(label);
          const handle = {
            object: label,
            element: el,
            setHTML(html) { el.innerHTML = html; },
            setText(text) { el.textContent = text; },
            setVisible(v) { label.visible = !!v; },
            dispose() {
              if (label.parent) label.parent.remove(label);
              if (el.parentNode) el.parentNode.removeChild(el);
            }
          };
          kernel._labelHandles.add(handle);
          return handle;
        }
      }
    };
  }

  // =========================================================================
  // 插件加载与生命周期
  // =========================================================================

  /**
   * 动态加载并挂载插件。失败时抛出异常，由调用方决定是否降级占位盒。
   * @param {object} spec { type, id, url, config }
   */
  async mountPlugin({ type, id, url, config = {} }) {
    const key = `${type}:${id}`;
    if (this.plugins.has(key)) {
      await this.unmountPlugin(type, id);
    }

    this.log('info', `loading ${key} from ${url}`);

    // 1. 动态 import（跨域 ESM）
    let mod;
    try {
      mod = await import(/* @vite-ignore */ url);
    } catch (e) {
      throw new Error(`load failed: ${e.message}`);
    }

    // 2. meta 校验
    const metaCheck = validateMeta(mod.meta, type);
    if (!metaCheck.ok) {
      throw new Error(`meta invalid: ${metaCheck.errors.join('; ')}`);
    }

    // 3. 版本兼容校验（强制拦截）
    const compat = checkCompatibility(mod.meta.engineCompatibility, RUNTIME);
    if (!compat.ok) {
      throw new Error(`incompatible: ${compat.reasons.join('; ')}`);
    }

    if (typeof mod.createPlugin !== 'function') {
      throw new Error('createPlugin() export missing');
    }

    const instance = mod.createPlugin();
    const group = new THREE.Group();
    group.name = `plugin_${type}_${id}`;
    group.userData = { pluginType: type, pluginId: id };
    this.root.add(group);

    const ctx = this._createContext(type, id, group);

    const record = {
      key,
      type,
      id,
      url,
      meta: mod.meta,
      instance,
      ctx,
      group,
      mounted: false,
      seq: 0, // 已应用的最新 seq（丢弃过期包）
      lastCmdId: null,
      errors: []
    };
    this.plugins.set(key, record);

    // 4. mount
    try {
      await instance.mount(ctx, config);
      record.mounted = true;
    } catch (e) {
      this.plugins.delete(key);
      this.root.remove(group);
      throw new Error(`mount failed: ${e.message}`);
    }

    this.log('info', `mounted ${key} (${mod.meta.name}@${mod.meta.version})`);
    this.bus.publish({
      type: 'kernel.pluginMounted',
      source: 'kernel',
      payload: { pluginType: type, pluginId: id, version: mod.meta.version, url }
    });
    return record;
  }

  /** 卸载插件并释放其 Group */
  async unmountPlugin(type, id) {
    const key = `${type}:${id}`;
    const rec = this.plugins.get(key);
    if (!rec) return false;

    try {
      if (rec.mounted && typeof rec.instance.unmount === 'function') {
        await rec.instance.unmount();
      }
    } catch (e) {
      this.log('warn', `unmount error on ${key}: ${e.message}`);
    }

    // 兜底：清掉该插件 Group 下所有残留标签
    for (const h of [...this._labelHandles]) {
      let p = h.object.parent;
      let inside = false;
      while (p) {
        if (p === rec.group) { inside = true; break; }
        p = p.parent;
      }
      if (inside) {
        h.dispose();
        this._labelHandles.delete(h);
      }
    }

    this.root.remove(rec.group);
    this.plugins.delete(key);
    this._updateStats.delete(key);
    // 清掉内核持有的类型级引用，避免卸载后仍指向已失效实例
    if (rec.type === PluginType.SCENE && this.scenePlugin === rec) this.scenePlugin = null;
    if (rec.type === PluginType.INTERACTION && this.interactionPlugin === rec) this.interactionPlugin = null;
    this.log('info', `unmounted ${key}`);
    this.bus.publish({
      type: 'kernel.pluginUnmounted',
      source: 'kernel',
      payload: { pluginType: type, pluginId: id }
    });
    return true;
  }

  /** 运行时热替换某插件版本（卸载 → 重新加载） */
  async hotSwapPlugin({ type, id, url, config = {} }) {
    await this.unmountPlugin(type, id);
    return this.mountPlugin({ type, id, url, config });
  }

  /** 故障隔离：生成醒目的报错线框占位盒 */
  createErrorBox(id, reason, position = null, size = [1, 1.8, 0.8]) {
    const group = new THREE.Group();
    group.name = `errorbox_${id}`;
    const geo = new THREE.BoxGeometry(size[0], size[1], size[2]);
    geo.translate(0, size[1] / 2, 0);
    const edges = new THREE.EdgesGeometry(geo);
    const mat = new THREE.LineBasicMaterial({ color: 0xff3b30 });
    const wire = new THREE.LineSegments(edges, mat);
    wire.layers.set(Layers.STATIC);
    group.add(wire);

    const fillMat = new THREE.MeshBasicMaterial({
      color: 0xff3b30,
      transparent: true,
      opacity: 0.12,
      depthWrite: false
    });
    const fill = new THREE.Mesh(geo, fillMat);
    fill.layers.set(Layers.STATIC);
    group.add(fill);

    if (position) group.position.fromArray(position);

    const label = this._createKernelLabel(group, id, reason);
    this.root.add(group);

    this.bus.publish({
      type: 'kernel.error',
      source: 'kernel',
      payload: { pluginId: id, reason }
    });
    this.log('error', `error box for ${id}: ${reason}`);

    return {
      group,
      label,
      dispose: () => {
        if (label) label.dispose();
        this.root.remove(group);
        geo.dispose();
        edges.dispose();
        mat.dispose();
        fillMat.dispose();
      }
    };
  }

  _createKernelLabel(parent, id, reason) {
    const el = document.createElement('div');
    el.className = 'twin-label twin-label--error';
    el.innerHTML = `<div class="twin-label__title">⚠ ${escapeHtml(id)}</div><div class="twin-label__desc">${escapeHtml(reason)}</div>`;
    const label = new CSS2DObject(el);
    label.position.set(0, 2.1, 0);
    parent.add(label);
    const handle = {
      object: label,
      element: el,
      dispose() {
        if (label.parent) label.parent.remove(label);
        if (el.parentNode) el.parentNode.removeChild(el);
      }
    };
    this._labelHandles.add(handle);
    return handle;
  }

  // =========================================================================
  // 指令分发（内核侧）
  // =========================================================================

  /** 把标准指令路由到目标插件，包裹异常隔离 */
  dispatchCommand(env) {
    const err = validateEnvelope(env);
    if (err) {
      this.log('error', `drop invalid envelope: ${err}`, env);
      return;
    }

    const { type, payload = {} } = env;

    if (type === MsgType.CAMERA_FOCUS || type === MsgType.CAMERA_FLY_TO) {
      const rec = this.interactionPlugin;
      if (rec && rec.mounted) {
        this._safeCall(rec, () => rec.instance.onCommand?.(env));
      } else {
        this.log('warn', 'camera command ignored: no interaction plugin');
      }
      return;
    }

    if (type === MsgType.SCENE_EXEC) {
      const rec = this.scenePlugin;
      if (rec && rec.mounted) {
        this._safeCall(rec, () => rec.instance.onCommand?.(env));
      } else {
        this.log('warn', 'scene.exec ignored: no scene plugin');
      }
      return;
    }

    if (type === MsgType.DEVICE_EXEC || type === MsgType.DEVICE_SET_STATE) {
      const deviceId = payload.deviceId;
      const rec = this.plugins.get(`${PluginType.DEVICE}:${deviceId}`);
      if (!rec || !rec.mounted) {
        this.log('warn', `${type} ignored: device '${deviceId}' not mounted`);
        return;
      }
      // seq 校验：丢弃过期乱序包。
      // 快照（instant + 来自 logic）是权威终态，必须无条件接受；
      // 且快照不推进 rec.seq——否则会把 rec.seq 推到较高值，
      // 导致后续正常指令（seq 可能更小）被误判为过期包。
      const isSnapshot = payload.instant === true && env.source === 'logic';
      if (!isSnapshot && env.seq !== undefined && env.seq !== null) {
        if (env.seq <= rec.seq) {
          this.log('warn', `drop stale command for ${deviceId}: seq ${env.seq} <= ${rec.seq}`);
          return;
        }
        rec.seq = env.seq;
      }
      rec.lastCmdId = env.cmdId || null;
      this._safeCall(rec, () => rec.instance.onCommand?.(env));
      return;
    }

    if (type === MsgType.CONNECTOR_EXEC) {
      const connectorId = payload.connectorId;
      const rec = this.plugins.get(`${PluginType.CONNECTOR}:${connectorId}`);
      if (!rec || !rec.mounted) {
        this.log('warn', `connector.exec ignored: '${connectorId}' not mounted`);
        return;
      }
      if (env.seq !== undefined && env.seq !== null) {
        if (env.seq <= rec.seq) return;
        rec.seq = env.seq;
      }
      this._safeCall(rec, () => rec.instance.onCommand?.(env));
      return;
    }

    // 以下消息只是通知，不需要路由到插件：
    //   - 快照：逐设备的 instant 指令由逻辑服务另行展开下发
    //   - trace：仅供调试面板与旁路画布消费
    //   - flowReloaded：通知画布流程图已变更
    if (
      type === MsgType.SYSTEM_SYNC_SNAPSHOT ||
      type === MsgType.LOGIC_TRACE ||
      type === 'logic.flowReloaded' ||
      type === 'scene.stateChanged' ||
      type === 'kernel.pluginMounted' ||
      type === 'kernel.pluginUnmounted' ||
      type === 'kernel.error' ||
      type === 'kernel.gatewayStatus' ||
      type === 'kernel.assembled'
    ) {
      return;
    }

    this.log('warn', `unhandled message type: ${type}`);
  }

  _safeCall(rec, fn) {
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') {
        r.catch((e) => this._pluginError(rec, e));
      }
    } catch (e) {
      this._pluginError(rec, e);
    }
  }

  _pluginError(rec, e) {
    rec.errors.push(e.message || String(e));
    this.log('error', `${rec.key} runtime error: ${e.message}`, e.stack);
    this.bus.publish({
      type: 'kernel.error',
      source: 'kernel',
      payload: { pluginKey: rec.key, reason: e.message || String(e) }
    });
  }

  // =========================================================================
  // 场景锚点查询（供设备装配与 Connector 使用）
  // =========================================================================

  /** @returns {Array<{slotId:string, position:number[], quaternion:number[], bounds:number[]|null}>} */
  getSlots() {
    return this.scenePlugin?.slots ? [...this.scenePlugin.slots] : [];
  }

  getSlot(slotId) {
    return this.getSlots().find((s) => s.slotId === slotId) || null;
  }

  /** 查询设备某 socket 的世界坐标 */
  getSocketWorldPosition(deviceId, socketId, out = null) {
    const rec = this.plugins.get(`${PluginType.DEVICE}:${deviceId}`);
    if (!rec) return null;
    const sockets = rec.meta.sockets || [];
    const s = sockets.find((x) => x.id === socketId);
    if (!s) return null;
    const v = out || new THREE.Vector3();
    v.fromArray(s.position);
    rec.group.updateWorldMatrix(true, false);
    return v.applyMatrix4(rec.group.matrixWorld);
  }

  /**
   * 汇总已挂载插件的能力清单（供 flow 引擎做「编排层红线」校验）。
   * 只暴露抽象的 parts / actions / states / viewpoints / sockets，
   * 不暴露任何 Mesh 变换或材质属性。
   */
  collectCapabilities() {
    const caps = { devices: {}, connectors: {}, scenes: {} };
    for (const rec of this.plugins.values()) {
      if (!rec.mounted) continue;
      const m = rec.meta;
      const entry = {
        name: m.name,
        version: m.version,
        label: m.label,
        viewpoints: m.viewpoints || {},
        sockets: m.sockets || [],
        capabilities: {
          parts: m.capabilities?.parts || [],
          actions: m.capabilities?.actions || [],
          states: m.capabilities?.states || {}
        }
      };
      if (rec.type === PluginType.DEVICE) caps.devices[rec.id] = entry;
      else if (rec.type === PluginType.CONNECTOR) caps.connectors[rec.id] = entry;
      else if (rec.type === PluginType.SCENE) caps.scenes[rec.id] = entry;
    }
    return caps;
  }

  // =========================================================================
  // 主循环
  // =========================================================================

  start() {
    if (this._running) return;
    this._running = true;
    this._lastTime = performance.now();
    const tick = (now) => {
      if (!this._running) return;
      this._rafId = requestAnimationFrame(tick);
      this._frame(now);
    };
    this._rafId = requestAnimationFrame(tick);
    this.log('info', 'render loop started');
  }

  stop() {
    this._running = false;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = 0;
  }

  _frame(now) {
    const dtRaw = (now - this._lastTime) / 1000;
    this._lastTime = now;
    const dt = Math.min(Math.max(dtRaw, 0), 0.1); // 防切后台后 dt 爆炸
    this._elapsed += dt;
    this.frameCount += 1;

    // FPS 统计
    this._fpsAcc += dtRaw;
    this._fpsFrames += 1;
    if (this._fpsAcc >= 0.5) {
      this._fps = this._fpsFrames / this._fpsAcc;
      this._fpsAcc = 0;
      this._fpsFrames = 0;
    }

    // 1. 分发 update 给所有已挂载插件（异常隔离）
    for (const rec of this.plugins.values()) {
      if (!rec.mounted) continue;
      if (typeof rec.instance.update !== 'function') continue;
      const t0 = performance.now();
      try {
        rec.instance.update(dt, this._elapsed);
      } catch (e) {
        this._pluginError(rec, e);
      }
      const cost = performance.now() - t0;
      this._recordUpdateCost(rec.key, cost);
    }

    // 2. 渲染（统一唯一主循环）
    // info.autoReset=false 时需手动 reset；后处理会多次 render，
    // 因此在整帧结束后统一读取，统计才完整。
    this.renderer.info.reset();
    if (this.composer) {
      this.composer.render(dt);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
    this.labelRenderer.render(this.scene, this.camera);
    this._lastStats = {
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles
    };

    // 3. 帧末钩子（调试面板等）
    for (const fn of this._frameHooks) {
      try { fn(dt, this._elapsed); } catch (e) { this.log('error', `frame hook: ${e.message}`); }
    }
  }

  _recordUpdateCost(key, cost) {
    let s = this._updateStats.get(key);
    if (!s) {
      s = { total: 0, max: 0, n: 0, last: 0 };
      this._updateStats.set(key, s);
    }
    s.total += cost;
    s.max = Math.max(s.max, cost);
    s.n += 1;
    s.last = cost;
  }

  /** 注册帧末回调（返回注销函数） */
  onFrame(fn) {
    this._frameHooks.add(fn);
    return () => this._frameHooks.delete(fn);
  }

  get fps() { return this._fps; }
  get elapsed() { return this._elapsed; }
  get frame() { return this.frameCount; }
  get canvas() { return this.renderer.domElement; }

  /** 采集渲染统计（Quality Gate 与调试面板用） */
  getRenderStats() {
    const info = this.renderer.info;
    return {
      fps: this._fps,
      calls: this._lastStats.calls,
      triangles: this._lastStats.triangles,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      programs: info.programs ? info.programs.length : 0
    };
  }

  getUpdateStats(key = null) {
    if (key) {
      const s = this._updateStats.get(key);
      if (!s) return null;
      return { ...s, avg: s.n ? s.total / s.n : 0 };
    }
    const out = {};
    for (const [k, s] of this._updateStats) {
      out[k] = { ...s, avg: s.n ? s.total / s.n : 0 };
    }
    return out;
  }

  // =========================================================================
  // 销毁
  // =========================================================================

  async dispose() {
    this.stop();
    window.removeEventListener('resize', this._onResize);
    for (const key of [...this.plugins.keys()]) {
      const [type, ...rest] = key.split(':');
      await this.unmountPlugin(type, rest.join(':'));
    }
    for (const h of [...this._labelHandles]) h.dispose();
    this._labelHandles.clear();
    if (this.gateway) this.gateway.close();
    if (this.composer) {
      this.composer.passes.forEach((p) => p.dispose?.());
      this.composer.renderTarget1.dispose();
      this.composer.renderTarget2.dispose();
    }
    if (this.envRT) this.envRT.dispose();
    this.dracoLoader.dispose();
    this.ktx2Loader.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode) {
      this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    }
    if (this.labelRenderer.domElement.parentNode) {
      this.labelRenderer.domElement.parentNode.removeChild(this.labelRenderer.domElement);
    }
  }
}

// ---- 内部工具 ----

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

export { THREE, CSS2DObject };
