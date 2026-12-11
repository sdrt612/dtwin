/**
 * @twin/sdk — 事件总线与标准 userData 打标工具
 */

import { envelope, validateEnvelope, assertPlainPayload } from './protocol.js';

/**
 * 轻量事件总线。所有跨层通信必须走这里，禁止模块间直接函数调用。
 */
export class EventBus {
  constructor({ name = 'bus', onError = null } = {}) {
    this.name = name;
    this._handlers = new Map();
    this._wildcards = new Set();
    this._onError = onError;
  }

  /** 订阅标准消息类型；handler(env) */
  on(type, handler) {
    if (type === '*') {
      this._wildcards.add(handler);
      return () => this._wildcards.delete(handler);
    }
    if (!this._handlers.has(type)) this._handlers.set(type, new Set());
    this._handlers.get(type).add(handler);
    return () => this.off(type, handler);
  }

  off(type, handler) {
    if (type === '*') {
      this._wildcards.delete(handler);
      return;
    }
    const set = this._handlers.get(type);
    if (set) {
      set.delete(handler);
      if (set.size === 0) this._handlers.delete(type);
    }
  }

  /**
   * 发布标准信封。发布前强制校验 JSON 合法性，防止 Three.js 实例混入。
   */
  emit(env) {
    const err = validateEnvelope(env);
    if (err) {
      this._report(err, env);
      return false;
    }
    try {
      assertPlainPayload(env.payload);
    } catch (e) {
      this._report(e.message, env);
      return false;
    }

    const sets = [];
    if (this._handlers.has(env.type)) sets.push(this._handlers.get(env.type));
    if (this._wildcards.size) sets.push(this._wildcards);
    for (const set of sets) {
      for (const handler of [...set]) {
        try {
          handler(env);
        } catch (e) {
          this._report(`handler error on ${env.type}: ${e.message}`, env);
        }
      }
    }
    return true;
  }

  /** 便捷方法：构造信封并发布 */
  publish(partial) {
    return this.emit(envelope(partial));
  }

  /** 清空全部订阅（主要用于测试） */
  clear() {
    this._handlers.clear();
    this._wildcards.clear();
  }

  _report(msg, env) {
    if (this._onError) this._onError(msg, env);
    else console.error(`[${this.name}] ${msg}`, env);
  }
}

/**
 * 给可操作网格写入标准 userData。
 * @param {object} mesh Three.js Mesh/Object3D
 * @param {object} tag { deviceId, partId, cursor?, drag? }
 */
export function tagInteractive(mesh, tag) {
  if (!mesh || !mesh.userData) throw new Error('[sdk] tagInteractive: invalid target');
  if (!tag.deviceId) throw new Error('[sdk] tagInteractive: deviceId required');
  if (!tag.partId) throw new Error('[sdk] tagInteractive: partId required');
  mesh.userData = {
    ...mesh.userData,
    interactive: true,
    deviceId: tag.deviceId,
    partId: tag.partId,
    cursor: tag.cursor || 'pointer',
    ...(tag.drag ? { drag: { ...tag.drag } } : {})
  };
  return mesh;
}

/**
 * 沿 parent 链向上查找首个 userData.interactive === true 的节点。
 * 屏蔽底层美术节点命名差异。
 * @returns {{node: object, deviceId: string, partId: string, drag: object|null}|null}
 */
export function findInteractiveAncestor(object) {
  let node = object;
  while (node) {
    const ud = node.userData;
    if (ud && ud.interactive === true && ud.deviceId && ud.partId) {
      return {
        node,
        deviceId: ud.deviceId,
        partId: ud.partId,
        drag: ud.drag || null,
        cursor: ud.cursor || 'pointer'
      };
    }
    node = node.parent;
  }
  return null;
}

/** 校验 meta 完整性（内核加载前强制执行） */
export function validateMeta(meta, expectedType) {
  const errors = [];
  if (!meta || typeof meta !== 'object') {
    return { ok: false, errors: ['meta missing'] };
  }
  const required = ['type', 'name', 'version', 'label', 'engineCompatibility'];
  for (const k of required) {
    if (meta[k] === undefined || meta[k] === null || meta[k] === '') {
      errors.push(`meta.${k} missing`);
    }
  }
  if (expectedType && meta.type !== expectedType) {
    errors.push(`meta.type must be '${expectedType}', got '${meta.type}'`);
  }
  if (meta.version && !/^\d+\.\d+\.\d+/.test(meta.version)) {
    errors.push(`meta.version must be semver, got '${meta.version}'`);
  }
  if (meta.viewpoints && typeof meta.viewpoints !== 'object') {
    errors.push('meta.viewpoints must be an object');
  }
  if (meta.sockets && !Array.isArray(meta.sockets)) {
    errors.push('meta.sockets must be an array');
  }
  const cap = meta.capabilities;
  if (cap) {
    if (cap.parts && !Array.isArray(cap.parts)) errors.push('capabilities.parts must be an array');
    if (cap.actions && !Array.isArray(cap.actions)) errors.push('capabilities.actions must be an array');
    for (const p of cap.parts || []) {
      if (!p.id) errors.push('capabilities.parts[].id missing');
      if (p.drag) {
        if (!['rotate', 'slide'].includes(p.drag.mode)) {
          errors.push(`parts[${p.id}].drag.mode must be 'rotate' | 'slide'`);
        }
        if (!Array.isArray(p.drag.range) || p.drag.range.length !== 2) {
          errors.push(`parts[${p.id}].drag.range must be [min, max]`);
        }
      }
    }
    for (const a of cap.actions || []) {
      if (!a.id) errors.push('capabilities.actions[].id missing');
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 归一化拖拽值换算工具（交互插件与 Sandbox 共用，保证两端手感一致）
 * @param {number} value 当前物理量（角度/位移）
 * @param {number[]} range [min, max]
 * @returns {number} 0..1
 */
export function normalizeDrag(value, range) {
  const [min, max] = range;
  if (max === min) return 0;
  const v = Math.min(Math.max(value, Math.min(min, max)), Math.max(min, max));
  return (v - min) / (max - min);
}

/** 反向：归一化 0..1 → 物理量 */
export function denormalizeDrag(norm, range) {
  const [min, max] = range;
  const n = Math.min(Math.max(norm, 0), 1);
  return min + (max - min) * n;
}
