/**
 * @twin/sdk — 公共契约层：协议常量、消息类型、版本兼容声明
 * 纯数据/纯函数，不包含任何渲染或业务实现。
 */

export const SDK_VERSION = '1.0.0';

/** 插件类型枚举 */
export const PluginType = Object.freeze({
  SCENE: 'scene',
  DEVICE: 'device',
  CONNECTOR: 'connector',
  INTERACTION: 'interaction'
});

/** 标准消息类型（收敛为 6 大类） */
export const MsgType = Object.freeze({
  // 1. 交互上报
  INTERACT_CLICK: 'interact.click',
  INTERACT_DOUBLE_CLICK: 'interact.doubleClick',
  INTERACT_HOVER: 'interact.hover',
  INTERACT_DRAG: 'interact.drag',

  // 2. 设备/连线控制与状态
  DEVICE_EXEC: 'device.exec',
  DEVICE_SET_STATE: 'device.setState',
  DEVICE_STATE_CHANGED: 'device.stateChanged',
  CONNECTOR_EXEC: 'connector.exec',
  CONNECTOR_STATE_CHANGED: 'connector.stateChanged',

  // 3. 场景与视角控制
  SCENE_EXEC: 'scene.exec',
  CAMERA_FOCUS: 'camera.focus',
  CAMERA_FLY_TO: 'camera.flyTo',

  // 4. 系统同步
  SYSTEM_SYNC_SNAPSHOT: 'system.syncSnapshot',

  // 5. 画布追踪（仅调试态开启）
  LOGIC_TRACE: 'logic.trace',

  // 6. 现场遥测上报（采集网关 → 逻辑服务）
  //    与 interact.* 地位对等：采集网关只上报，不做业务裁决。
  TELEMETRY_REPORT: 'telemetry.report'
});

/** 遥测数据质量（工业数据标准语义） */
export const TelemetryQuality = Object.freeze({
  GOOD: 'good',           // 采集正常
  BAD: 'bad',             // 采集失败（通信中断 / 寄存器读取错误）
  UNCERTAIN: 'uncertain', // 可疑（超出量程 / 传感器异常）
  STALE: 'stale'          // 陈旧（超过有效期未更新，由逻辑服务判定）
});

/** 拖拽阶段 */
export const DragPhase = Object.freeze({
  START: 'start',
  MOVE: 'move',
  END: 'end'
});

/** 连续交互约束模式 */
export const DragMode = Object.freeze({
  ROTATE: 'rotate',
  SLIDE: 'slide'
});

/** 底座统一视觉校准基准（插件不得私自覆盖） */
export const VisualStandard = Object.freeze({
  colorSpace: 'srgb',
  toneMapping: 'ACESFilmic',
  toneMappingExposure: 1.0,
  shadowMapType: 'PCFSoft',
  bloom: { strength: 0.55, radius: 0.6, threshold: 0.85 },
  // PBR 校准范围
  minRoughnessNonMetal: 0.15,
  // 性能准入上限（Quality Gate）
  limits: {
    maxTrianglesPerDevice: 120000,
    maxDrawCallsPerDevice: 60,
    maxTextureSize: 2048,
    maxTextureBytes: 16 * 1024 * 1024,
    maxUpdateMs: 2.0
  }
});

/** 依赖白名单：插件只允许 import 这些说明符，其余一律禁止 */
export const DEPENDENCY_WHITELIST = Object.freeze([
  'three',
  'three/addons/controls/OrbitControls.js',
  'three/addons/loaders/GLTFLoader.js',
  'three/addons/loaders/DRACOLoader.js',
  'three/addons/loaders/KTX2Loader.js',
  'three/addons/renderers/CSS2DRenderer.js',
  'three/addons/utils/BufferGeometryUtils.js',
  'three/addons/postprocessing/EffectComposer.js',
  'three/addons/postprocessing/RenderPass.js',
  'three/addons/postprocessing/UnrealBloomPass.js',
  'three/addons/postprocessing/OutputPass.js',
  'three/addons/postprocessing/OutlinePass.js',
  'three/addons/postprocessing/ShaderPass.js',
  'three/addons/postprocessing/MaskPass.js',
  'three/addons/postprocessing/Pass.js',
  'three/addons/environments/RoomEnvironment.js',
  '@twin/sdk'
]);

/** 锚点空节点命名前缀 */
export const SLOT_PREFIX = 'slot_';

/**
 * 图层约定。
 * 注意：相机必须开启全部图层（内核已 enableAll），
 * 图层只用于「射线检测只扫交互层」，不能用来做渲染剔除，否则静态物体会整体消失。
 */
export const Layers = Object.freeze({
  DEFAULT: 0,
  INTERACTIVE: 1, // 可交互网格（Raycaster 只扫这一层）
  STATIC: 2 // 纯静态不交互网格（渲染照常，仅对拾取不可见）
});

/** 落地设备原点：底面几何中心 */
export const DEVICE_ORIGIN = Object.freeze({
  FLOOR: 'floor', // (0,0,0) = 底面几何中心
  WALL: 'wall', // (0,0,0) = 背面中心
  CEILING: 'ceiling' // (0,0,0) = 顶面中心
});

let _seqCounter = 0;

/** 生成客户端本地唯一 cmdId（用于无逻辑服务时的本地回环调试） */
export function makeCmdId(prefix = 'cmd') {
  _seqCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${_seqCounter.toString(36)}${rand}`;
}

/**
 * 构造统一 JSON 消息信封。严禁放入任何 Three.js 对象实例。
 * @param {object} o
 * @param {string} o.type 标准消息类型
 * @param {string} o.source 来源标识（plugin 名 / 'logic' / 'kernel'）
 * @param {string} [o.target] 目标标识，如 'device:cab_01'
 * @param {object} [o.payload]
 * @param {string} [o.cmdId] 异步动画回执匹配用
 * @param {number} [o.seq] 单调递增序号（由逻辑服务维护）
 * @param {number} [o.timestamp]
 */
export function envelope({ type, source, target = null, payload = {}, cmdId = null, seq = null, timestamp = null }) {
  if (!type) throw new Error('[sdk] envelope: type is required');
  if (!source) throw new Error('[sdk] envelope: source is required');
  const env = { type, source, target, payload };
  if (cmdId !== null && cmdId !== undefined) env.cmdId = cmdId;
  if (seq !== null && seq !== undefined) env.seq = seq;
  env.timestamp = timestamp ?? Date.now();
  return env;
}

/** 校验信封结构合法性（内核收到任何消息前必过） */
export function validateEnvelope(env) {
  if (!env || typeof env !== 'object') return 'envelope is not an object';
  if (typeof env.type !== 'string' || !env.type) return 'envelope.type missing';
  if (typeof env.source !== 'string' || !env.source) return 'envelope.source missing';
  if (env.payload !== undefined && (typeof env.payload !== 'object' || env.payload === null)) {
    return 'envelope.payload must be an object';
  }
  if (env.seq !== undefined && env.seq !== null && !Number.isInteger(env.seq)) {
    return 'envelope.seq must be an integer';
  }
  return null; // null = 通过
}

/** 断言 payload 中不含 Three.js 对象（防止跨层传递实例） */
export function assertPlainPayload(payload, path = 'payload') {
  if (payload === null || payload === undefined) return;
  const t = typeof payload;
  if (t === 'string' || t === 'number' || t === 'boolean') return;
  if (Array.isArray(payload)) {
    payload.forEach((v, i) => assertPlainPayload(v, `${path}[${i}]`));
    return;
  }
  if (t === 'object') {
    // 拒绝任何带 Three.js 特征的实例
    if (payload.isObject3D || payload.isVector3 || payload.isMaterial || payload.isBufferGeometry || payload.isTexture) {
      throw new Error(`[sdk] ${path} contains a Three.js instance (${payload.type || payload.constructor?.name}); only plain JSON is allowed`);
    }
    for (const k of Object.keys(payload)) assertPlainPayload(payload[k], `${path}.${k}`);
  }
}
