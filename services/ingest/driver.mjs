/**
 * 采集网关 —— 协议驱动接口
 *
 * 现场协议可能有很多种（Modbus TCP / OPC UA / MQTT / HTTP / 私有协议）。
 * 本文件只定义**统一驱动契约**，具体协议由各驱动实现。
 *
 * ── 驱动契约 ──────────────────────────────────────────────────────
 *   createDriver(config) → {
 *     connect()            建立连接（可抛错，由框架捕获并重试）
 *     read()               读取一批点位 → { values, quality }
 *     write?(point, value) 写入（可选，反向控制用）
 *     disconnect()         断开连接并释放资源
 *     name                 驱动标识
 *   }
 *
 * ── read() 返回值 ────────────────────────────────────────────────
 *   {
 *     values: { <pointId>: number | boolean | string },
 *     quality: 'good' | 'bad' | 'uncertain'
 *   }
 *   pointId 是驱动内部的点位标识，由点位映射表翻译成孪生设备的字段。
 *
 * ── 驱动红线 ──────────────────────────────────────────────────────
 *   ✗ 不做业务裁决（越限、联锁由逻辑服务负责）
 *   ✗ 不直接接触孪生设备插件（只上报 telemetry.report 事件）
 *   ✗ read() 不得阻塞超过 timeoutMs（否则会拖慢采集周期）
 *   ✓ 采集失败时必须返回 quality: 'bad'，不得静默返回旧值
 */

export const DriverState = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  ERROR: 'error'
});

/**
 * 驱动基类：提供默认实现与统一的状态管理。
 * 各协议驱动继承它并实现 _connect / _read / _disconnect。
 */
export class BaseDriver {
  constructor(name, config = {}) {
    this.name = name;
    this.config = config;
    this.state = DriverState.DISCONNECTED;
    this.lastError = null;
    this.connectedAt = null;
    this.readCount = 0;
    this.errorCount = 0;
  }

  /** 子类实现：建立连接 */
  async _connect() { throw new Error('未实现 _connect()'); }

  /** 子类实现：读取一批点位 */
  async _read() { throw new Error('未实现 _read()'); }

  /** 子类实现：断开连接（可选） */
  async _disconnect() {}

  /** 子类实现：写入点位（可选） */
  async _write(_point, _value) {
    throw new Error(`驱动 ${this.name} 不支持写入`);
  }

  async connect() {
    if (this.state === DriverState.CONNECTED) return true;
    this.state = DriverState.CONNECTING;
    try {
      await this._connect();
      this.state = DriverState.CONNECTED;
      this.lastError = null;
      this.connectedAt = Date.now();
      return true;
    } catch (e) {
      this.state = DriverState.ERROR;
      this.lastError = e.message;
      this.errorCount += 1;
      throw e;
    }
  }

  /**
   * 读取点位。失败时**不抛错**，而是返回 quality: 'bad'，
   * 让框架把「采集失败」这个事实如实上报给逻辑服务。
   */
  async read() {
    if (this.state !== DriverState.CONNECTED) {
      return { values: {}, quality: 'bad', error: '未连接' };
    }
    try {
      const out = await this._read();
      this.readCount += 1;
      return {
        values: out.values || {},
        quality: out.quality || 'good',
        error: out.error || null
      };
    } catch (e) {
      this.errorCount += 1;
      this.lastError = e.message;
      // 通信异常通常意味着连接已断，标记为 ERROR 触发框架重连
      this.state = DriverState.ERROR;
      return { values: {}, quality: 'bad', error: e.message };
    }
  }

  async write(point, value) {
    if (this.state !== DriverState.CONNECTED) throw new Error('未连接');
    return this._write(point, value);
  }

  async disconnect() {
    if (this.state === DriverState.DISCONNECTED) return;
    try {
      await this._disconnect();
    } catch (e) {
      this.lastError = e.message;
    }
    this.state = DriverState.DISCONNECTED;
    this.connectedAt = null;
  }

  /** 驱动运行统计（供 /health 与运维面板使用） */
  stats() {
    return {
      name: this.name,
      state: this.state,
      readCount: this.readCount,
      errorCount: this.errorCount,
      lastError: this.lastError,
      uptimeMs: this.connectedAt ? Date.now() - this.connectedAt : 0
    };
  }
}

/**
 * 驱动注册表：按名字取驱动构造函数。
 * 新协议只需在此注册，采集网关本体不用改。
 */
const REGISTRY = new Map();

export function registerDriver(type, factory) {
  if (typeof factory !== 'function') throw new Error(`registerDriver(${type}): factory 必须是函数`);
  REGISTRY.set(type, factory);
}

export function createDriver(type, name, config) {
  const factory = REGISTRY.get(type);
  if (!factory) {
    const known = [...REGISTRY.keys()].join(', ') || '（无）';
    throw new Error(`未知驱动类型「${type}」，已注册：${known}`);
  }
  return factory(name, config);
}

export function listDrivers() {
  return [...REGISTRY.keys()];
}

// ---------------------------------------------------------------------------
// 内置驱动：Mock（用于开发与测试，无需真实现场设备）
// ---------------------------------------------------------------------------
registerDriver('mock', (name, config = {}) => {
  class MockDriver extends BaseDriver {
    constructor() {
      super(name, config);
      this._t = 0;
      this._failEvery = Number(config.failEvery || 0); // 每 N 次读失败一次
      this._points = config.points || ['temperature', 'humidity'];
    }

    async _connect() {
      // 模拟连接耗时
      await new Promise((r) => setTimeout(r, Number(config.connectDelayMs || 10)));
    }

    async _read() {
      await new Promise((r) => setTimeout(r, Number(config.readDelayMs || 5)));
      this._t += 1;

      // 模拟周期性采集失败
      if (this._failEvery > 0 && this._t % this._failEvery === 0) {
        throw new Error('模拟通信超时');
      }

      const values = {};
      for (const p of this._points) {
        if (p === 'temperature') values[p] = 24.6 + Math.sin(this._t / 20) * 2.5;
        else if (p === 'humidity') values[p] = 56 + Math.cos(this._t / 30) * 6;
        else if (p === 'voltage') values[p] = 10 + Math.sin(this._t / 50) * 0.2;
        else if (p === 'breakerClosed') values[p] = Math.floor(this._t / 200) % 2 === 0;
        else if (p === 'doorOpen') values[p] = false;
        else values[p] = this._t;
      }
      return { values, quality: 'good' };
    }

    async _write(point, value) {
      return { point, value, written: true };
    }
  }
  return new MockDriver();
});
