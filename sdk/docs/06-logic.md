# 逻辑服务契约

逻辑服务是**无头 Node 进程**，持有权威状态、做业务裁决、下发指令。

**不依赖 Three.js 与 DOM**，可直接用 JSON 序列断言。

---

## 职责边界

| ✓ 该做 | ✗ 不该做 |
| --- | --- |
| 持有权威状态表 | 依赖 Three.js / DOM |
| 做业务裁决（联锁、权限、评分） | 直接操作 3D 对象 |
| 下发标准指令（device.exec 等） | 跳过协议直接调插件 |
| 维护 `seq` 单调递增 | 让 seq 重置 |
| 处理重连时下发 `instant` 快照 | 依赖前端本地状态 |

---

## 最小可用逻辑服务

需要 `ws`（SDK 已内置于 `vendor/ws/`）：

```js
import { WebSocketServer } from '../vendor/ws/wrapper.mjs';
import { createServer } from 'node:http';

const PORT = 38904;

let state = {
  scene: { lighting: 'normal' },
  devices: {
    cab_01: { switchOn: true, alarm: 'normal' },
    cab_02: { switchOn: true, alarm: 'normal' }
  }
};
let seq = 0;
let cmdCounter = 0;
const nextSeq = () => ++seq;
const nextCmdId = () => `cmd_${(++cmdCounter).toString(36)}`;

const http = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*' };
  if (req.url === '/health') {
    res.writeHead(200, { ...cors, 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, seq, state }));
    return;
  }
  res.writeHead(404, cors);
  res.end();
});

const wss = new WebSocketServer({ server: http, path: '/ws' });
const clients = new Set();

const broadcast = (env) => {
  const data = JSON.stringify(env);
  for (const c of clients) if (c.readyState === 1) c.send(data);
};

const cmd = (type, target, payload) => ({
  type, source: 'logic', target,
  cmdId: nextCmdId(), seq: nextSeq(), payload, timestamp: Date.now()
});

wss.on('connection', (ws) => {
  clients.add(ws);

  // 新客户端接入：下发全量快照（强制 instant）
  for (const [deviceId, st] of Object.entries(state.devices)) {
    ws.send(JSON.stringify(cmd('device.setState', `device:${deviceId}`, {
      deviceId, states: { ...st }, instant: true
    })));
  }

  ws.on('message', (raw) => {
    let env;
    try { env = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!env?.type?.startsWith('interact.')) return;

    const p = env.payload || {};
    const dev = state.devices[p.deviceId];
    if (!dev) return;

    // 业务裁决：这里示例「点击开关 → 翻转」
    if (p.partId === 'switch_main') {
      dev.switchOn = !dev.switchOn;
      broadcast(cmd('device.exec', `device:${p.deviceId}`, {
        deviceId: p.deviceId,
        action: 'setSwitch',
        params: { on: dev.switchOn },
        instant: false
      }));
    }
  });

  ws.on('close', () => clients.delete(ws));
});

http.listen(PORT, '127.0.0.1', () => {
  console.log(`[logic] ws://127.0.0.1:${PORT}/ws`);
});
```

---

## 状态表结构

```js
state = {
  scene: { lighting: 'normal' },
  devices: {
    cab_01: { switchOn: true, alarm: 'normal', ... },
    cab_02: { ... }
  },
  connectors: {
    bus_01: { energized: true, flow: 'forward', alarm: 'normal' }
  }
}
```

字段名必须与插件 `meta.capabilities.states` 声明的一致。

---

## seq 必须单调递增

**这是「丢弃过期乱序包」机制的硬要求。**

```js
const nextSeq = () => ++seq;   // ✓ 只增不减
```

### 绝对不要重置 seq

```js
// ✗ 错误：重置后下发的指令会被客户端当作过期包丢弃，3D 画面不更新
if (req.url === '/reset') {
  state = initialState();
  seq = 0;              // ← 不要这样做
}

// ✓ 正确：只重置状态，seq 保持
if (req.url === '/reset') {
  state = initialState();
  cmdCounter = 0;
  // seq 不动
}
```

> **这是实际踩过的坑。** 客户端已应用的 seq 可能更大，重置后下发的快照会被丢弃。

---

## 快照下发

客户端接入或重连时，下发全量快照，**强制 `instant: true`**：

```js
function expandSnapshot() {
  const cmds = [];
  for (const [deviceId, st] of Object.entries(state.devices)) {
    cmds.push(cmd('device.setState', `device:${deviceId}`, {
      deviceId, states: { ...st }, instant: true
    }));
  }
  for (const [connectorId, st] of Object.entries(state.connectors || {})) {
    cmds.push(cmd('connector.exec', `connector:${connectorId}`, {
      connectorId, action: 'setFlow', params: { ...st }, instant: true
    }));
  }
  cmds.push(cmd('scene.exec', 'scene:my-room', {
    sceneId: 'my-room', action: 'setLighting',
    params: { mode: state.scene.lighting }, instant: true
  }));
  return cmds;
}
```

`instant: true` 让插件**跳过过渡动画直接落位**——重连时不该重播动画。

---

## 处理交互事件

```js
ws.on('message', (raw) => {
  let env;
  try { env = JSON.parse(raw.toString()); } catch (e) { return; }
  if (!env || typeof env.type !== 'string') return;

  if (env.type === 'system.hello') return;
  if (!env.type.startsWith('interact.')) return;

  const p = env.payload || {};
  // p.deviceId / p.partId / (drag 时) p.phase / p.value
  handleInteract(env);
});
```

### 交互事件的 payload

| 事件 | payload |
| --- | --- |
| `interact.click` | `{ deviceId, partId }` |
| `interact.doubleClick` | `{ deviceId, partId }` |
| `interact.hover` | `{ deviceId, partId, enter }` |
| `interact.drag` | `{ deviceId, partId, phase, value, constraint }` |

`drag` 的 `value` 是 **0..1 归一化值**，`constraint.range` 给出原始区间。

---

## 业务裁决示例：联锁规则

```js
function handleInteract(env) {
  const p = env.payload || {};
  const dev = state.devices[p.deviceId];
  if (!dev) return;

  // R1：上游柜分闸 → 下游柜失电 + 房间切应急照明
  if (p.deviceId === 'cab_01' && p.partId === 'breaker_main') {
    const wantClosed = !dev.breakerClosed;
    dev.breakerClosed = wantClosed;
    dev.energized = wantClosed;
    state.devices.cab_02.energized = wantClosed;
    state.scene.lighting = wantClosed ? 'normal' : 'emergency';

    broadcast(cmd('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setBreaker', params: { closed: wantClosed }, instant: false
    }));
    broadcast(cmd('device.exec', 'device:cab_01', {
      deviceId: 'cab_01', action: 'setEnergized', params: { energized: wantClosed }, instant: false
    }));
    broadcast(cmd('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setEnergized', params: { energized: wantClosed }, instant: false
    }));
    broadcast(cmd('scene.exec', 'scene:my-room', {
      sceneId: 'my-room', action: 'setLighting',
      params: { mode: state.scene.lighting }, instant: false
    }));
  }

  // R2：下游柜自身分闸，不影响上游
  else if (p.deviceId === 'cab_02' && p.partId === 'breaker_main') {
    const wantClosed = !dev.breakerClosed;
    dev.breakerClosed = wantClosed;
    dev.energized = wantClosed;
    broadcast(cmd('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setBreaker', params: { closed: wantClosed }, instant: false
    }));
    broadcast(cmd('device.exec', 'device:cab_02', {
      deviceId: 'cab_02', action: 'setEnergized', params: { energized: wantClosed }, instant: false
    }));
  }
}
```

---

## 调试追踪

下发 `logic.trace` 供调试面板与旁路画布消费：

```js
broadcast({
  type: 'logic.trace',
  source: 'logic',
  payload: { nodeId: 'rule:interlock', status: 'pass', message: '联锁校验通过' },
  timestamp: Date.now()
});
```

---

## 无头测试

逻辑服务不依赖浏览器，可以直接测：

```js
import { handleInteract, initialState } from './logic.mjs';

const st = initialState();
const cmds = handleInteract(st, {
  type: 'interact.click',
  payload: { deviceId: 'cab_01', partId: 'breaker_main' }
});

console.assert(cmds.some((c) => c.payload.action === 'setBreaker'));
console.assert(st.devices.cab_02.energized === false);
```

**把 `handleInteract` 写成纯函数**（接收 state + env，返回指令列表），测试就很容易。

---

## 逻辑服务热替换

同一套场景与设备，**只改 manifest 的 `logic.url`** 就能换掉业务规则：

```json
"logic": { "url": "ws://127.0.0.1:38904/ws" }   // 实时监控
"logic": { "url": "ws://127.0.0.1:38907/ws" }   // 故障演练
```

这是「逻辑与表现彻底解耦」的直接验证。

---

## 检查清单

- [ ] 不依赖 Three.js / DOM（可无头测试）
- [ ] 持有权威状态表
- [ ] `seq` 严格单调递增，**任何情况下都不重置**
- [ ] 客户端接入时下发 `instant: true` 全量快照
- [ ] 只处理 `interact.*` 事件
- [ ] 下发标准指令（不跳过协议）
- [ ] 提供 `/health` 端点便于排查
- [ ] `handleInteract` 写成纯函数便于测试
