/**
 * @twin/kernel — 通信网关
 * 负责与逻辑微服务的 WebSocket 连接、消息收发、断线重连与本地回环。
 * 严格只传 JSON，不传任何 Three.js 实例。
 */

import { envelope, validateEnvelope, MsgType } from '@twin/sdk';

export class Gateway {
  /**
   * @param {object} o
   * @param {import('./kernel.js').Kernel} o.kernel
   * @param {string|null} o.url 逻辑服务 ws 地址；null = 纯本地回环模式
   * @param {(connected:boolean)=>void} [o.onStatus]
   */
  constructor({ kernel, url = null, onStatus = null }) {
    this.kernel = kernel;
    this.url = url;
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.connected = false;
    this._manualClose = false;
    this._retry = 0;
    this._retryTimer = 0;
    this._pendingQueue = [];
    this.sentCount = 0;
    this.recvCount = 0;
  }

  connect() {
    if (!this.url) {
      this.onStatus(false, 'local-loopback');
      return;
    }
    this._manualClose = false;
    this._open();
    this._bridgeInteract();
  }

  /**
   * 把本地总线上的 interact.* 事件桥接到逻辑服务。
   * 这是「输入翻译 → 业务裁决」的唯一通道：插件只发总线事件，
   * 由网关统一转发，插件不接触 WebSocket。
   */
  _bridgeInteract() {
    if (this._offBridge) return;
    const forward = (env) => {
      if (!env.type.startsWith('interact.')) return;
      this.send(env);
    };
    this._offBridge = this.kernel.bus.on('*', forward);
  }

  _open() {
    try {
      this.ws = new WebSocket(this.url);
    } catch (e) {
      this.kernel.log('error', `gateway: invalid url ${this.url}: ${e.message}`);
      this._scheduleRetry();
      return;
    }

    this.ws.addEventListener('open', () => {
      this.connected = true;
      this._retry = 0;
      this.kernel.log('info', `gateway connected: ${this.url}`);
      this.onStatus(true, 'connected');
      // 冲刷离线期间积压的上报事件
      for (const env of this._pendingQueue) this._sendRaw(env);
      this._pendingQueue = [];
      // 告知逻辑服务：我是新接入的客户端，需要全量快照
      this.send(envelope({
        type: 'system.hello',
        source: 'kernel',
        payload: { clientTime: Date.now() }
      }));

      // 上报能力清单：flow 引擎据此校验图谱只操作声明过的抽象能力
      if (this.kernel.collectCapabilities) {
        this.send(envelope({
          type: 'system.reportCaps',
          source: 'kernel',
          payload: { caps: this.kernel.collectCapabilities() }
        }));
      }
    });

    this.ws.addEventListener('message', (ev) => {
      let env;
      try {
        env = JSON.parse(ev.data);
      } catch (e) {
        this.kernel.log('error', 'gateway: malformed JSON from logic', ev.data);
        return;
      }
      const err = validateEnvelope(env);
      if (err) {
        this.kernel.log('error', `gateway: invalid envelope from logic: ${err}`, env);
        return;
      }
      this.recvCount += 1;
      this.kernel.dispatchCommand(env);
      // 同时投到本地总线（便于旁路画布与调试面板监听）
      this.kernel.bus.emit(env);
    });

    this.ws.addEventListener('close', () => {
      const was = this.connected;
      this.connected = false;
      if (was) this.kernel.log('warn', 'gateway disconnected');
      this.onStatus(false, 'disconnected');
      if (!this._manualClose) this._scheduleRetry();
    });

    this.ws.addEventListener('error', () => {
      // close 事件会随后触发，这里不重复处理
    });
  }

  _scheduleRetry() {
    clearTimeout(this._retryTimer);
    this._retry += 1;
    const delay = Math.min(1000 * Math.pow(1.6, this._retry - 1), 8000);
    this.kernel.log('warn', `gateway retry in ${Math.round(delay)}ms (attempt ${this._retry})`);
    this._retryTimer = setTimeout(() => this._open(), delay);
  }

  _sendRaw(env) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(env));
      this.sentCount += 1;
      return true;
    }
    return false;
  }

  /** 上报事件到逻辑服务；未连接时进入积压队列 */
  send(env) {
    if (!this.url) return false;
    if (this._sendRaw(env)) return true;
    if (this._pendingQueue.length < 256) this._pendingQueue.push(env);
    return false;
  }

  /** 重新上报能力清单（插件热替换/挂载变化后调用） */
  reportCaps() {
    if (!this.kernel.collectCapabilities) return false;
    return this.send(envelope({
      type: 'system.reportCaps',
      source: 'kernel',
      payload: { caps: this.kernel.collectCapabilities() }
    }));
  }

  /** 主动断开（用于验证重连快照同步） */
  disconnect() {
    this._manualClose = true;
    clearTimeout(this._retryTimer);
    if (this._offBridge) {
      this._offBridge();
      this._offBridge = null;
    }
    if (this.ws) this.ws.close();
  }

  /** 重新连接（测试用：模拟断线重连） */
  reconnect() {
    this._manualClose = false;
    this._retry = 0;
    clearTimeout(this._retryTimer);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
    this._open();
    this._bridgeInteract();
  }

  close() {
    this._manualClose = true;
    clearTimeout(this._retryTimer);
    if (this._offBridge) {
      this._offBridge();
      this._offBridge = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch (e) { /* noop */ }
      this.ws = null;
    }
    this.connected = false;
  }
}

/**
 * 本地回环网关：无逻辑服务时，把交互事件原样转成本地指令（仅用于单插件调试）
 */
export class LocalLoopbackGateway {
  constructor({ kernel }) {
    this.kernel = kernel;
    this.connected = false;
    this.url = null;
    this.sentCount = 0;
    this.recvCount = 0;
  }

  connect() { this.connected = true; }
  disconnect() { this.connected = false; }
  reconnect() { this.connected = true; }
  close() { this.connected = false; }
  send() { return false; }
}

export { MsgType };
