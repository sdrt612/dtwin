/**
 * 采集网关 —— 主体
 *
 * 职责：
 *   1. 按点位映射表调度各协议驱动，周期性读取现场数据
 *   2. 把现场点表翻译成孪生设备字段
 *   3. 通过 WebSocket 以 telemetry.report 事件上报逻辑服务
 *   4. 断线重连、采集失败如实上报 quality、写入节流
 *
 * ── 严格边界 ──────────────────────────────────────────────────────
 *   ✗ 不做业务裁决（越限、联锁由逻辑服务负责）
 *   ✗ 不直接接触孪生设备插件（只上报事件，与交互插件地位对等）
 *   ✗ 不依赖 Three.js / DOM（纯 Node 无头）
 *
 * ── 端点 ──────────────────────────────────────────────────────────
 *   GET  /health   健康检查 + 各驱动运行统计
 *   POST /reload   热加载映射表
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDriver, DriverState, listDrivers } from './driver.mjs';
import { validateMappings, applyMapping, applyActionMapping, requiredDrivers } from './mapping.mjs';

const DEFAULT_PORT = 38912;
const DEFAULT_LOGIC = 'ws://127.0.0.1:38904/ws';

/**
 * 启动采集网关。
 * @param {object} o
 * @param {number} [o.port] 自身 HTTP 端口（健康检查用）
 * @param {string} [o.logicUrl] 逻辑服务 WebSocket 地址
 * @param {object} o.config 网关配置 { drivers, mappings, intervalMs, ... }
 * @param {boolean} [o.quiet]
 */
export function startIngestGateway({ port = DEFAULT_PORT, logicUrl = DEFAULT_LOGIC, config, quiet = false }) {
  const log = (...a) => { if (!quiet) console.log('[ingest]', ...a); };

  let cfg = normalizeConfig(config);
  let mappings = [];
  let drivers = new Map();
  let ws = null;
  let wsConnected = false;
  let reconnectTimer = null;
  let cycleTimer = null;
  let running = false;

  const stats = {
    startedAt: Date.now(),
    cycles: 0,
    reports: 0,
    throttled: 0,
    errors: 0,
    reconnects: 0
  };

  /** 每个设备的节流状态 */
  const throttle = new Map();

  // -------------------------------------------------------------------------
  // 配置
  // -------------------------------------------------------------------------
  function normalizeConfig(raw) {
    const c = raw || {};
    return {
      intervalMs: Number(c.intervalMs || 1000),
      readTimeoutMs: Number(c.readTimeoutMs || 800),
      // 节流：值变化小于 deadband 或距上次上报小于 minIntervalMs 就跳过
      throttle: {
        minIntervalMs: Number(c.throttle?.minIntervalMs ?? 300),
        deadband: Number(c.throttle?.deadband ?? 0.01)
      },
      // 采集失败后的重连退避
      reconnect: {
        baseMs: Number(c.reconnect?.baseMs ?? 1000),
        maxMs: Number(c.reconnect?.maxMs ?? 30000)
      },
      drivers: c.drivers || {},
      mappings: c.mappings || [],
      source: c.source || 'ingest'
    };
  }

  function buildDrivers() {
    drivers.clear();
    const need = requiredDrivers(mappings);
    for (const name of need) {
      const spec = cfg.drivers[name];
      if (!spec) {
        throw new Error(`映射表引用了驱动「${name}」，但配置里没有 drivers.${name}`);
      }
      drivers.set(name, createDriver(spec.type, name, spec.config || {}));
    }
  }

  // -------------------------------------------------------------------------
  // 与逻辑服务的连接
  // -------------------------------------------------------------------------
  function connectLogic() {
    if (!running) return;
    try {
      ws = new WebSocket(logicUrl);
    } catch (e) {
      log(`❌ 无法创建 WebSocket：${e.message}`);
      scheduleReconnect();
      return;
    }

    ws.onopen = () => {
      wsConnected = true;
      stats.reconnects = 0;
      log(`✅ 已连接逻辑服务 ${logicUrl}`);
      ws.send(JSON.stringify({
        type: 'system.hello',
        source: cfg.source,
        payload: { clientTime: Date.now(), role: 'ingest' },
        timestamp: Date.now()
      }));
    };

    ws.onmessage = (ev) => {
      // 逻辑服务可能下发反向控制指令（写回现场）
      let env;
      try { env = JSON.parse(ev.data); } catch (e) { return; }
      if (env?.type === 'ingest.write') handleWrite(env);
    };

    ws.onclose = () => {
      wsConnected = false;
      if (running) {
        log('🔴 与逻辑服务断开，重连中…');
        scheduleReconnect();
      }
    };

    ws.onerror = () => { /* onclose 会接管 */ };
  }

  function scheduleReconnect() {
    if (!running || reconnectTimer) return;
    stats.reconnects += 1;
    const base = cfg.reconnect.baseMs;
    const max = cfg.reconnect.maxMs;
    // 指数退避，封顶 maxMs
    const delay = Math.min(base * 2 ** Math.min(stats.reconnects - 1, 6), max);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectLogic();
    }, delay);
  }

  function report(payload) {
    if (!wsConnected || !ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({
        type: 'telemetry.report',
        source: cfg.source,
        target: 'logic',
        payload,
        timestamp: Date.now()
      }));
      stats.reports += 1;
      return true;
    } catch (e) {
      stats.errors += 1;
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // 反向控制：逻辑服务要求写回现场
  // -------------------------------------------------------------------------
  async function handleWrite(env) {
    const p = env.payload || {};
    const mapping = mappings.find((m) => m.deviceId === p.deviceId);
    if (!mapping) return;
    const r = applyActionMapping(mapping, p.action, p.params);
    if (!r.ok) {
      log(`⚠️ ${p.deviceId}.${p.action} 映射失败：${r.error}`);
      return;
    }
    const drv = drivers.get(mapping.driver);
    for (const w of r.writes) {
      try {
        await drv.write(w.point, w.value);
        log(`📤 写回 ${p.deviceId}.${p.action} → ${w.point}=${w.value}`);
      } catch (e) {
        log(`❌ 写回失败 ${w.point}：${e.message}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 采集周期
  // -------------------------------------------------------------------------
  async function runCycle() {
    if (!running) return;
    stats.cycles += 1;

    // 按驱动分组：一次读取服务多台设备，减少现场通信次数
    const byDriver = new Map();
    for (const m of mappings) {
      if (!byDriver.has(m.driver)) byDriver.set(m.driver, []);
      byDriver.get(m.driver).push(m);
    }

    for (const [driverName, deviceMappings] of byDriver) {
      const drv = drivers.get(driverName);
      if (!drv) continue;

      // 未连接 → 尝试连接（失败不抛错，下个周期再试）
      if (drv.state !== DriverState.CONNECTED) {
        try {
          await drv.connect();
          log(`✅ 驱动 ${driverName} 已连接`);
        } catch (e) {
          stats.errors += 1;
          // 连接失败也要如实上报：设备进入 bad 质量
          for (const m of deviceMappings) {
            report({
              deviceId: m.deviceId,
              readings: {},
              quality: 'bad',
              error: `驱动未连接：${e.message}`,
              sampledAt: Date.now()
            });
          }
          continue;
        }
      }

      // 带超时读取，避免慢驱动拖慢整个周期
      const result = await readWithTimeout(drv, cfg.readTimeoutMs);

      for (const m of deviceMappings) {
        const { readings, quality, issues } = applyMapping(m, result.values);
        // 驱动整体失败时，即使部分字段有值也降级为 bad
        const finalQuality = result.quality === 'bad' ? 'bad' : quality;
        if (!shouldReport(m.deviceId, readings, finalQuality)) {
          stats.throttled += 1;
          continue;
        }
        report({
          deviceId: m.deviceId,
          readings,
          quality: finalQuality,
          ...(result.error ? { error: result.error } : {}),
          ...(issues.length ? { issues } : {}),
          sampledAt: Date.now()
        });
      }
    }
  }

  /** 读取带超时保护。超时返回 bad 质量，不阻塞周期。 */
  async function readWithTimeout(drv, timeoutMs) {
    let timer = null;
    const timeout = new Promise((ok) => {
      timer = setTimeout(() => ok({ values: {}, quality: 'bad', error: `读取超时（>${timeoutMs}ms）` }), timeoutMs);
    });
    try {
      const r = await Promise.race([drv.read(), timeout]);
      clearTimeout(timer);
      return r;
    } catch (e) {
      clearTimeout(timer);
      return { values: {}, quality: 'bad', error: e.message };
    }
  }

  /**
   * 写入节流：避免高频采集淹没总线与动画。
   * 规则：质量变化必上报；值变化超过 deadband 或距上次超过 minIntervalMs 才上报。
   */
  function shouldReport(deviceId, readings, quality) {
    const now = Date.now();
    const prev = throttle.get(deviceId);
    if (!prev) {
      throttle.set(deviceId, { at: now, readings, quality });
      return true;
    }

    // 质量变化必须立即上报（good → bad 是重要事件）
    if (prev.quality !== quality) {
      throttle.set(deviceId, { at: now, readings, quality });
      return true;
    }

    const elapsed = now - prev.at;
    let changed = false;
    for (const [k, v] of Object.entries(readings)) {
      const old = prev.readings[k];
      if (typeof v === 'number' && typeof old === 'number') {
        if (Math.abs(v - old) >= cfg.throttle.deadband) { changed = true; break; }
      } else if (v !== old) {
        changed = true;
        break;
      }
    }

    if (!changed) return false;
    if (elapsed < cfg.throttle.minIntervalMs) return false;

    throttle.set(deviceId, { at: now, readings, quality });
    return true;
  }

  // -------------------------------------------------------------------------
  // HTTP 端点
  // -------------------------------------------------------------------------
  const http = createServer(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': '*'
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

    if (req.url === '/health') {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: running,
        connected: wsConnected,
        logicUrl,
        stats: { ...stats, uptimeMs: Date.now() - stats.startedAt },
        config: {
          intervalMs: cfg.intervalMs,
          throttle: cfg.throttle,
          deviceCount: mappings.length,
          driverCount: drivers.size,
          registeredDrivers: listDrivers()
        },
        drivers: [...drivers.values()].map((d) => d.stats()),
        devices: mappings.map((m) => ({ deviceId: m.deviceId, driver: m.driver, fields: Object.keys(m.points) }))
      }, null, 2));
      return;
    }

    if (req.url === '/reload' && req.method === 'POST') {
      let buf = '';
      req.on('data', (d) => { buf += d; });
      req.on('end', async () => {
        try {
          const next = JSON.parse(buf || '{}');
          const r = applyConfig(next);
          res.writeHead(r.ok ? 200 : 400, { ...cors, 'content-type': 'application/json' });
          res.end(JSON.stringify(r));
        } catch (e) {
          res.writeHead(400, { ...cors, 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, errors: [e.message] }));
        }
      });
      return;
    }

    res.writeHead(404, cors);
    res.end();
  });

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------
  function applyConfig(rawConfig) {
    const v = validateMappings(rawConfig?.mappings || []);
    if (!v.ok) return { ok: false, errors: v.errors };

    const nextCfg = normalizeConfig(rawConfig);
    const need = requiredDrivers(v.mappings);
    const missing = need.filter((n) => !nextCfg.drivers[n]);
    if (missing.length) {
      return { ok: false, errors: [`配置缺少驱动：${missing.join(', ')}`] };
    }

    // 先断开旧驱动
    for (const d of drivers.values()) {
      d.disconnect().catch(() => {});
    }
    throttle.clear();

    cfg = nextCfg;
    mappings = v.mappings;
    buildDrivers();

    if (cycleTimer) clearInterval(cycleTimer);
    if (running) {
      cycleTimer = setInterval(() => { runCycle().catch((e) => { stats.errors += 1; log(`周期异常：${e.message}`); }); }, cfg.intervalMs);
    }

    log(`配置已应用：${mappings.length} 台设备 / ${drivers.size} 个驱动，周期 ${cfg.intervalMs}ms`);
    return { ok: true, deviceCount: mappings.length, driverCount: drivers.size };
  }

  async function start() {
    const r = applyConfig(cfg);
    if (!r.ok) throw new Error(`配置无效：${r.errors.join('; ')}`);

    running = true;
    await new Promise((ok) => http.listen(port, '127.0.0.1', ok));
    log(`listening on http://127.0.0.1:${port}，上报目标 ${logicUrl}`);

    connectLogic();
    cycleTimer = setInterval(() => {
      runCycle().catch((e) => { stats.errors += 1; log(`周期异常：${e.message}`); });
    }, cfg.intervalMs);
    // 立即跑一次，不等第一个周期
    runCycle().catch(() => {});
  }

  async function stop() {
    running = false;
    if (cycleTimer) clearInterval(cycleTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    cycleTimer = null;
    reconnectTimer = null;
    for (const d of drivers.values()) await d.disconnect().catch(() => {});
    if (ws) { try { ws.close(); } catch (e) { /* noop */ } }
    await new Promise((r) => http.close(r));
    log('已停止');
  }

  return {
    start,
    stop,
    applyConfig,
    getStats: () => ({ ...stats }),
    getMappings: () => mappings,
    getDrivers: () => [...drivers.values()],
    // 测试钩子：直接跑一个采集周期
    runCycle: () => runCycle()
  };
}

// 直接运行
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const cfgFile = process.env.INGEST_CONFIG;
  if (!cfgFile) {
    console.error('用法：INGEST_CONFIG=./services/ingest/ingest.config.json node services/ingest/ingest.mjs');
    process.exit(1);
  }
  readFile(resolve(cfgFile), 'utf8')
    .then((t) => startIngestGateway({ config: JSON.parse(t) }))
    .then((g) => g.start())
    .catch((e) => {
      console.error('❌ 启动失败：', e.message);
      process.exit(1);
    });
}
