/**
 * @twin/kernel — 装配器
 * 解析 manifest.json，按 场景 → 批量设备 → 跨设备连线 → 交互 → 逻辑连接 的顺序装配。
 * 任何单点失败都降级为报错占位盒，绝不拖垮主循环。
 */

import { PluginType, MsgType, envelope } from '@twin/sdk';
import { Gateway } from './gateway.js';

export class Assembler {
  /**
   * @param {import('./kernel.js').Kernel} kernel
   * @param {object} [opts]
   * @param {(status:{phase:string, total:number, done:number, message?:string})=>void} [opts.onProgress]
   */
  constructor(kernel, opts = {}) {
    this.kernel = kernel;
    this.onProgress = opts.onProgress || (() => {});
    this.errorBoxes = new Map(); // deviceId -> errorBox
    this.manifest = null;
  }

  /** 解析 URL（支持相对当前页面） */
  _resolve(url) {
    return new URL(url, document.baseURI).href;
  }

  /**
   * 装配一份 manifest。
   * @param {object} manifest
   */
  async assemble(manifest) {
    const k = this.kernel;
    this.manifest = manifest;

    const steps = [];
    if (manifest.scene) steps.push('scene');
    if (manifest.devices?.length) steps.push('devices');
    if (manifest.connectors?.length) steps.push('connectors');
    if (manifest.interaction) steps.push('interaction');
    if (manifest.logic) steps.push('logic');
    const total = steps.length;
    let done = 0;
    const progress = (phase, message) => {
      this.onProgress({ phase, total, done, message });
    };

    // ---------- 1. 场景 ----------
    if (manifest.scene) {
      progress('scene', '加载场景插件');
      try {
        const rec = await k.mountPlugin({
          type: PluginType.SCENE,
          id: manifest.scene.id || manifest.scene.name || 'scene',
          url: this._resolve(manifest.scene.url),
          config: manifest.scene.config || {}
        });
        k.scenePlugin = rec;
        // 场景注册锚点表（3D 磁吸基准）
        rec.slots = rec.instance.getSlots ? rec.instance.getSlots() : [];
        k.log('info', `scene registered ${rec.slots.length} slot(s): ${rec.slots.map((s) => s.slotId).join(', ')}`);
      } catch (e) {
        k.log('error', `scene plugin failed: ${e.message}`);
        k.createErrorBox('scene', e.message, [0, 0, 0], [8, 3, 6]);
      }
      done += 1;
    }

    // ---------- 2. 批量设备（并发加载，独立失败） ----------
    if (manifest.devices?.length) {
      progress('devices', `加载 ${manifest.devices.length} 台设备`);
      const results = await Promise.allSettled(
        manifest.devices.map((d) => this._mountDevice(d))
      );
      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          const d = manifest.devices[i];
          k.log('error', `device ${d.id} failed: ${r.reason?.message || r.reason}`);
          this._makeDeviceErrorBox(d, r.reason?.message || String(r.reason));
        }
      });
      done += 1;
    }

    // ---------- 3. 跨设备连线（按需） ----------
    if (manifest.connectors?.length) {
      progress('connectors', `加载 ${manifest.connectors.length} 条连线`);
      await Promise.allSettled(
        manifest.connectors.map((c) => k.mountPlugin({
          type: PluginType.CONNECTOR,
          id: c.id,
          url: this._resolve(c.url),
          config: c
        }))
      );
      done += 1;
    }

    // ---------- 4. 交互 ----------
    if (manifest.interaction) {
      progress('interaction', '加载交互插件');
      try {
        const rec = await k.mountPlugin({
          type: PluginType.INTERACTION,
          id: manifest.interaction.id || 'interaction',
          url: this._resolve(manifest.interaction.url),
          config: manifest.interaction.config || {}
        });
        k.interactionPlugin = rec;
      } catch (e) {
        k.log('error', `interaction plugin failed: ${e.message}`);
        k.createErrorBox('interaction', e.message, null, [0.6, 0.6, 0.6]);
      }
      done += 1;
    }

    // ---------- 5. 逻辑连接 ----------
    if (manifest.logic?.url) {
      progress('logic', `连接逻辑服务 ${manifest.logic.url}`);
      k.gateway = new Gateway({
        kernel: k,
        url: manifest.logic.url,
        onStatus: (connected, reason) => {
          k.log('info', `gateway status: ${reason}`);
          k.bus.publish({
            type: 'kernel.gatewayStatus',
            source: 'kernel',
            payload: { connected, reason }
          });
        }
      });
      k.gateway.connect();
      done += 1;
    }

    progress('ready', '装配完成');
    // 装配完成后上报能力清单（flow 引擎据此做红线校验）
    if (k.gateway?.reportCaps) k.gateway.reportCaps();
    k.bus.publish({
      type: 'kernel.assembled',
      source: 'kernel',
      payload: {
        deviceCount: manifest.devices?.length || 0,
        slots: k.getSlots().length
      }
    });
  }

  async _mountDevice(d) {
    const k = this.kernel;
    const slot = d.slotId ? k.getSlot(d.slotId) : null;
    if (d.slotId && !slot) {
      throw new Error(`slot '${d.slotId}' not found in scene`);
    }
    const rec = await k.mountPlugin({
      type: PluginType.DEVICE,
      id: d.id,
      url: this._resolve(d.url),
      config: { ...d, slot: slot || null }
    });
    // 设备自身负责把 group 摆到锚点；内核只做兜底校验
    if (slot && rec.group.position.lengthSq() === 0 && !rec.instance.ownsTransform) {
      rec.group.position.fromArray(slot.position);
      if (slot.quaternion) rec.group.quaternion.fromArray(slot.quaternion);
    }
    return rec;
  }

  _makeDeviceErrorBox(d, reason) {
    const k = this.kernel;
    const slot = d.slotId ? k.getSlot(d.slotId) : null;
    const pos = slot ? slot.position : [0, 0, 0];
    const size = d.errorBoxSize || [0.8, 2.0, 0.8];
    const box = k.createErrorBox(d.id, reason, pos, size);
    this.errorBoxes.set(d.id, box);
  }

  /** 运行时热替换单台设备（保留其余全部模块） */
  async hotSwapDevice(deviceId, newSpec) {
    const k = this.kernel;
    const spec = this.manifest.devices.find((d) => d.id === deviceId);
    if (!spec) throw new Error(`device ${deviceId} not in manifest`);
    const old = this.errorBoxes.get(deviceId);
    if (old) {
      old.dispose();
      this.errorBoxes.delete(deviceId);
    }
    const merged = { ...spec, ...newSpec };
    try {
      await k.hotSwapPlugin({
        type: PluginType.DEVICE,
        id: deviceId,
        url: this._resolve(merged.url),
        config: { ...merged, slot: k.getSlot(merged.slotId) }
      });
      // 同步 manifest，供后续再次热替换
      Object.assign(spec, merged);
      // 能力清单可能变化，重新上报
      if (k.gateway?.reportCaps) k.gateway.reportCaps();
      return { ok: true };
    } catch (e) {
      this._makeDeviceErrorBox(merged, e.message);
      return { ok: false, reason: e.message };
    }
  }

  dispose() {
    for (const box of this.errorBoxes.values()) box.dispose();
    this.errorBoxes.clear();
  }
}

export { MsgType, envelope };
