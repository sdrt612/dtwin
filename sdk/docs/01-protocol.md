# 协议：消息、事件与序号

所有插件通过**总线**通信，不直接互相调用。

---

## 消息信封

```js
{
  type: 'device.exec',        // 消息类型（见 MsgType）
  source: 'logic',            // 发送方
  target: 'device:cab_01',    // 接收方（null = 广播）
  cmdId: 'cmd_1_a3f2',        // 指令 id（用于回执配对）
  seq: 42,                    // 序号（用于丢弃过期乱序包）
  payload: { ... },           // 业务数据
  timestamp: 1730000000000
}
```

### 字段约定

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `type` | ✓ | 消息类型 |
| `source` | ✓ | 发送方标识，如 `device:cab_01` |
| `target` | | 接收方，`null` 表示广播 |
| `cmdId` | | 指令 id，回执时原样带回 |
| `seq` | | 序号，**必须单调递增** |
| `payload` | ✓ | 业务数据，必须是纯 JSON（不能放函数 / 循环引用） |
| `timestamp` | | 毫秒时间戳 |

---

## MsgType 速查

```js
import { MsgType } from '@twin/sdk';
```

### 交互事件（交互插件 → 逻辑服务）

| 常量 | 值 | payload |
| --- | --- | --- |
| `INTERACT_CLICK` | `interact.click` | `{ deviceId, partId }` |
| `INTERACT_DOUBLE_CLICK` | `interact.doubleClick` | `{ deviceId, partId }` |
| `INTERACT_HOVER` | `interact.hover` | `{ deviceId, partId, enter }` |
| `INTERACT_DRAG` | `interact.drag` | `{ deviceId, partId, phase, value, constraint }` |

`phase` 取值：`DragPhase.START` / `MOVE` / `END`。
`value` 是 **0..1 归一化值**（用 `normalizeDrag()` 转换）。

### 控制指令（逻辑服务 → 插件）

| 常量 | 值 | 目标 | payload |
| --- | --- | --- | --- |
| `DEVICE_EXEC` | `device.exec` | 设备 | `{ deviceId, action, params, instant }` |
| `DEVICE_SET_STATE` | `device.setState` | 设备 | `{ deviceId, states, instant }` |
| `CONNECTOR_EXEC` | `connector.exec` | 连线 | `{ connectorId, action, params, instant }` |
| `SCENE_EXEC` | `scene.exec` | 场景 | `{ sceneId, action, params, instant }` |
| `CAMERA_FOCUS` | `camera.focus` | 交互 | `{ deviceId, viewpoint, duration }` |

### 回执（插件 → 逻辑服务）

| 常量 | 值 | payload |
| --- | --- | --- |
| `DEVICE_STATE_CHANGED` | `device.stateChanged` | `{ deviceId, states, instant }` |
| `CONNECTOR_STATE_CHANGED` | `connector.stateChanged` | `{ connectorId, states, instant }` |
| `SCENE_STATE_CHANGED` | `scene.stateChanged` | `{ sceneId, states, instant }` |

### 系统消息

| 常量 | 值 | 说明 |
| --- | --- | --- |
| `SYSTEM_HELLO` | `system.hello` | 客户端接入 |
| `SYSTEM_SYNC_SNAPSHOT` | `system.syncSnapshot` | 全量快照 |
| `LOGIC_TRACE` | `logic.trace` | 调试追踪 |

---

## seq 序号机制

**作用**：丢弃过期的乱序包。

### 规则

1. 逻辑服务发出的每条指令 `seq` **严格单调递增**
2. 插件收到指令时，若 `seq <= lastSeq` 则丢弃（过期包）
3. **快照不参与 seq 推进**（见下）

### 标准实现

```js
let lastSeq = -1;

onCommand(cmd) {
  const p = cmd.payload || {};
  const instant = !!p.instant;

  // 快照 = 权威终态：无条件接受，且不推进 lastSeq
  const isSnapshot = instant === true && cmd.source === 'logic';
  if (!isSnapshot && cmd.seq !== undefined && cmd.seq !== null) {
    if (cmd.seq <= lastSeq) {
      ctx?.log('warn', `丢弃过期指令 seq=${cmd.seq} <= ${lastSeq}`);
      return;
    }
    lastSeq = cmd.seq;
  }

  // ... 处理指令
}
```

### 为什么快照不推进 lastSeq

如果快照也推进 `lastSeq`，会把 `lastSeq` 推到较高值。而快照通常在重连时下发，其 `seq` 可能大于后续正常指令——那些指令就会被误判为过期包丢弃，**3D 画面不更新**。

> **这是实际踩过的坑。** 快照必须无条件接受且不参与 seq 校验。

---

## instant 快照

`instant: true` 表示**跳过过渡动画直接落位**，用于：

- 页面重连时的全量状态同步
- 页面刷新后的初始状态
- 测试断言的确定性

```js
function applyState(instant) {
  anim.target = state.switchOn ? 0 : 1;
  if (instant) {
    anim.current = anim.target;   // 直接落位
    applyPose();
    refreshLabel();
  }
}
```

非 `instant` 时由 `update(dt)` 做平滑过渡，并在动画收敛后回执。

---

## 回执约定

插件处理完指令后**必须回执**，逻辑服务据此确认状态已落地。

### 立即回执（instant）

```js
if (instant) {
  ack(cmd.cmdId, cmd.seq, true);
}
```

### 动画收敛后回执（非 instant）

```js
let pendingCmds = [];
let settleTimer = 0;

function ack(cmdId, seq, instant) {
  ctx.bus.publish({
    type: MsgType.DEVICE_STATE_CHANGED,
    source: `device:${deviceId}`,
    target: 'logic',
    cmdId: cmdId || null,
    seq: seq ?? null,
    payload: { deviceId, states: { ...state }, instant: !!instant }
  });
}

// onCommand 里
pendingCmds.push({ cmdId: cmd.cmdId || null, seq: cmd.seq ?? null });
settleTimer = 0;

// update(dt) 里
const settled = Math.abs(anim.current - anim.target) <= 0.0005;
if (pendingCmds.length && settled) {
  settleTimer += dt;
  if (settleTimer >= 0.02) {
    const batch = pendingCmds;
    pendingCmds = [];
    settleTimer = 0;
    for (const c of batch) ack(c.cmdId, c.seq, false);
  }
}
```

---

## 图层（Layers）

```js
import { Layers } from '@twin/sdk';

Layers.DEFAULT      // 0  默认
Layers.INTERACTIVE  // 1  可交互（Raycaster 只扫这一层）
Layers.STATIC       // 2  静态（不可拾取）
```

```js
mesh.layers.set(Layers.INTERACTIVE);  // 可交互部件
mesh.layers.set(Layers.STATIC);       // 装饰、连线
```

交互插件的拾取只扫 `Layers.INTERACTIVE`，所以把装饰物放静态图层即可避免误拾取。

---

## 工具函数

```js
import {
  tagInteractive,          // 打交互标
  findInteractiveAncestor, // 沿 parent 链找 interactive 节点
  normalizeDrag,           // 原始值 → 0..1
  denormalizeDrag,         // 0..1 → 原始值
  envelope,                // 构造标准信封
  validateEnvelope,        // 校验信封
  satisfies                // semver 区间判断
} from '@twin/sdk';
```

### tagInteractive

```js
tagInteractive(mesh, { deviceId, partId: 'switch_main', cursor: 'pointer' });
// 写入 userData.interactive / deviceId / partId / cursor / drag
```

### findInteractiveAncestor

```js
const info = findInteractiveAncestor(hit.object);
// 返回 { node, deviceId, partId, drag, cursor } 或 null
```

> **注意**：`userData` 是**扁平结构**（`userData.deviceId`），不是 `userData.part.deviceId`。

### normalizeDrag

```js
// 声明：drag: { mode: 'rotate', axis: 'z', range: [0, 270] }
normalizeDrag(135, [0, 270]);  // → 0.5
denormalizeDrag(0.5, [0, 270]); // → 135
```

---

## 插件 ctx 上下文

`mount(ctx, config)` 收到的 `ctx`：

| 字段 | 说明 |
| --- | --- |
| `ctx.group` | 插件的根 Group（已挂到场景） |
| `ctx.scene` | THREE.Scene |
| `ctx.camera` | THREE.PerspectiveCamera |
| `ctx.canvas` | 渲染 canvas |
| `ctx.bus` | 事件总线（`publish` / `on` / `off`） |
| `ctx.kernel` | 内核实例（`getSocketWorldPosition` 等） |
| `ctx.loaders` | 加载器（`gltf` / `draco` / `ktx2`） |
| `ctx.lighting` | 光源配额（**仅场景插件可用**） |
| `ctx.ui.createAnchorLabel` | 创建 2D 托管标签 |
| `ctx.log(level, msg)` | 日志 |

`config` 是 manifest 里该插件的配置（`id` / `slotId` / `params` / `from` / `to`）。

---

## 版本兼容声明

```js
export const meta = {
  type: 'device',
  name: 'my-cabinet',
  version: '1.0.0',
  label: '我的开关柜',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  // ...
};
```

内核挂载前会校验，不兼容则拒绝并显示错误占位盒。**不会让整个场景崩溃。**

当前运行时版本：`sdk 1.0.0` / `three 0.170.0`。
