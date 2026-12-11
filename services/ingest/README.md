# 采集网关框架

把现场设备的真实数值传给孪生设备。**纯 Node 无头，不依赖 Three.js。**

---

## 架构定位

```
现场设备 → 采集网关 → 逻辑服务 → 3D 底座 → 孪生设备插件
         (协议转换)   (业务裁决)  (指令下发)  (只做表现)
```

采集网关与**交互插件地位对等**：都只上报事件，不做裁决。

| 职责 | 归属 |
| --- | --- |
| 协议解析、点位换算、断线重连 | 采集网关 |
| 越限判定、联锁规则、告警等级 | 逻辑服务 |
| 动画、发光、标签显示 | 孪生设备插件 |

**孪生设备插件一行代码都不用改** —— 它本来就是被动收 `setReading` 指令的。

---

## 快速上手

```bash
# 1. 起环境
npm run dev

# 2. 起采集网关（用内置 mock 驱动，无需真实现场设备）
INGEST_CONFIG=./services/ingest/ingest.config.example.json node services/ingest/ingest.mjs

# 3. 看效果
http://127.0.0.1:38900/?manifest=./manifests/telemetry.manifest.json
```

跑测试：

```bash
node tools/test-ingest.mjs          # 87 项无头单测
node tools/test-telemetry-e2e.mjs   # 18 项端到端
```

---

## 文件结构

```
services/ingest/
├── driver.mjs      协议驱动接口 + 注册表 + 内置 mock 驱动
├── mapping.mjs     点位映射表（现场点表 → 孪生字段）
├── ingest.mjs      网关主体（调度、重连、节流、上报）
└── ingest.config.example.json   配置示例
services/logic/
└── telemetry.mjs   遥测接入（状态写入、越限裁决、陈旧检测）
```

---

## 驱动接口

现场协议可能有很多种，框架只定义统一契约：

```js
export class MyDriver extends BaseDriver {
  async _connect() { /* 建立连接 */ }

  async _read() {
    return {
      values: { '40001': 246, '40002': 560 },  // 驱动内部的点位标识
      quality: 'good'                          // good | bad | uncertain
    };
  }

  async _disconnect() { /* 释放资源 */ }
}
```

注册后即可在配置里按 `type` 引用：

```js
import { registerDriver } from './driver.mjs';
registerDriver('modbus-tcp', (name, config) => new ModbusDriver(name, config));
```

### 驱动红线

- **不做业务裁决** —— 越限、联锁由逻辑服务负责
- **不直接接触孪生设备插件** —— 只上报 `telemetry.report`
- **`read()` 不得阻塞超过 `readTimeoutMs`** —— 否则拖慢采集周期
- **采集失败必须返回 `quality: 'bad'`** —— 不得静默返回旧值

### 已内置驱动

| type | 说明 |
| --- | --- |
| `mock` | 模拟现场设备，无需真实硬件即可跑通全链路 |

待实现的驱动（接口已就绪）：`modbus-tcp` / `opcua` / `mqtt` / `http`

---

## 点位映射表

现场点表（寄存器地址 / NodeId / topic）与孪生字段名通常不同，映射表负责翻译：

```json
{
  "deviceId": "th_01",
  "driver": "modbus-tcp-01",
  "points": {
    "temperature": {
      "point": "40001",
      "scale": 0.1,
      "offset": 0,
      "unit": "℃",
      "range": [-40, 85]
    },
    "humidity": {
      "point": "40002",
      "scale": 0.1,
      "range": [0, 100]
    }
  },
  "actions": {
    "setBreaker": { "point": "40101", "valueMap": { "true": 1, "false": 0 } }
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `point` | 驱动内部的点位标识（寄存器地址 / NodeId / topic） |
| `scale` / `offset` | 线性换算：孪生值 = 原始值 × scale + offset |
| `range` | 可选量程；超出则把 quality 降为 `uncertain` |
| `type` | 可选 `number` / `boolean` / `string`（默认按值推断） |
| `actions` | 可选反向控制：逻辑服务下发 `ingest.write` 时写回现场 |

### 简写形式

```json
{ "deviceId": "th_01", "driver": "d", "points": { "temperature": "40001" } }
```

### 自动校验

映射表加载时校验：缺 `deviceId` / `driver` / `points`、重复 `deviceId`、
`scale`/`offset` 非有限数、`range` 顺序错误 —— 全部拒绝并给出明确原因。

---

## 质量语义

工业数据的标准质量概念，**采集失败不静默丢弃，而是如实上报**：

| quality | 含义 | 逻辑服务动作 |
| --- | --- | --- |
| `good` | 采集正常 | 正常写入 |
| `uncertain` | 可疑（超出量程等） | 告警降为 `warn` |
| `bad` | 采集失败（通信中断等） | 告警降为 `fault` |
| `stale` | 陈旧（超时未更新） | 由逻辑服务看门狗判定 |

---

## 陈旧检测

采集网关挂了，孪生体不能一直显示旧值。逻辑服务内置看门狗：

```js
// 超过 STALE_MS（默认 5000ms）未收到上报 → 标记 stale + warn 告警
detectStale(state, io, { staleMs: 5000 });
```

- 只检查有遥测来源的设备（`lastSeen` 存在），不误报
- 已标记的不重复下发
- 收到新上报后自动恢复（`stale = false`）

环境变量 `LOGIC_STALE_MS` 可调阈值，`LOGIC_TELEMETRY=0` 可关闭遥测接入。

---

## 写入节流

高频采集不能直接驱动 60fps 动画。网关内置节流：

```json
"throttle": { "minIntervalMs": 300, "deadband": 0.01 }
```

规则：
- **质量变化必上报**（`good` → `bad` 是重要事件，不能被节流吃掉）
- 值变化 ≥ `deadband` **且** 距上次 ≥ `minIntervalMs` 才上报

---

## 端点

| 端点 | 说明 |
| --- | --- |
| `GET /health` | 健康检查 + 各驱动运行统计 + 设备质量状态 |
| `POST /reload` | 热加载映射表（无需重启网关） |

逻辑服务侧：

```bash
curl http://127.0.0.1:38904/health | jq .telemetry
```

返回每个遥测设备的质量、陈旧标记、数据年龄。

---

## 断线重连

网关与逻辑服务之间用指数退避重连：

```json
"reconnect": { "baseMs": 1000, "maxMs": 30000 }
```

驱动自身连接失败时，下个周期重试；**连接失败期间也会上报 `quality: 'bad'`**，
让孪生体如实反映"当前没数据"。

---

## 逻辑服务侧接入

`services/logic/telemetry.mjs` 保持纯函数风格，便于无头测试：

```js
import { handleTelemetry, detectStale } from './telemetry.mjs';

const { cmds, trace } = handleTelemetry(state, env, io, {
  rules: [
    { name: 'temp-high', field: 'temperature', op: 'gt', value: 40, setAlarm: 'warn' }
  ],
  deviceActions          // 底座上报的能力清单，用于选择遥测写入动作
});
```

### 指令选择

- 设备 `meta.capabilities.actions` 里有 `setReading` / `setTelemetry` / `updateReading` → 用 `device.exec`
- 没有 → 退化为 `device.setState`（自动剔除 `quality` / `lastSeen` 等元字段）

---

## 接入新协议

1. 在 `driver.mjs` 写驱动类，继承 `BaseDriver` 实现 `_connect` / `_read` / `_disconnect`
2. `registerDriver('your-type', factory)` 注册
3. 配置里 `drivers` 加上实例，`mappings` 引用该驱动
4. 跑 `node tools/test-ingest.mjs` 确认映射与裁决逻辑

**不需要改采集网关本体，也不改任何孪生设备插件。**

---

## 常见问题

| 现象 | 排查 |
| --- | --- |
| 遥测上报被丢弃 | `deviceId` 必须是 manifest 里的设备 id；查 `/health` 的 `telemetry.devices` |
| 数值不对 | 检查 `scale` / `offset` 换算；`range` 是否把值判成越限 |
| 孪生体不更新 | 查 `/health` 的 `quality`；节流是否把变化吃掉了 |
| 一直显示 stale | 采集网关是否在跑；`LOGIC_STALE_MS` 是否太小 |
| 底座报未知设备 | 逻辑服务会按 `system.reportCaps` 自动补建状态条目，确认底座已连上 |
