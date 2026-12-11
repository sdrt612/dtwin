# 快速上手

---

## 环境准备

| 项目 | 要求 |
| --- | --- |
| Node.js | ≥ 18（推荐 20+） |
| 浏览器 | Chrome / Edge（需 WebGL2） |

**不需要 `npm install`。** three.js 已内置。

验证环境：

```bash
node -v          # 应 ≥ v18
node start.mjs   # 应看到服务列表
```

---

## 第一个设备插件

### 1. 生成骨架

```bash
node tools/new-plugin.mjs device my-cabinet --label="我的开关柜"
```

生成 `plugins/device/my-cabinet/v1/index.js`，已含完整生命周期与资源管理。

### 2. 起环境

```bash
node start.mjs
```

看到：

```
  ✅ 38900  内核宿主 + Sandbox
  ✅ 38901  场景插件
  ✅ 38902  设备插件
  ✅ 38903  交互插件
  ✅ 38906  连线插件
```

### 3. 打开调试页

```
http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/my-cabinet/v1/index.js
```

Sandbox 会自动：
- 渲染你的设备（白展台 + 三点照明 + 轨道相机）
- 按 `meta.capabilities` 生成全部控件
- 按 `meta.viewpoints` 生成视角切换
- 按 `meta.sockets` 渲染接线口标记
- 提供一键体检

### 4. 改代码 → 刷新浏览器

插件是**纯 ESM 零构建**，不用打包、不用重启服务。

### 5. 体检

```bash
node tools/check.mjs device http://127.0.0.1:38902/my-cabinet/v1/index.js
```

会打印一个 URL，用浏览器打开它，体检自动跑完并回传结果。

---

## 开发流程建议

```
改 meta.capabilities  →  刷新看 Sandbox 控件是否正确
     ↓
写几何建模            →  刷新看模型
     ↓
写 onCommand 表现     →  点 Sandbox 按钮验证
     ↓
写 unmount 释放       →  跑体检确认无泄漏
```

**先写 meta，再写实现。** meta 决定 Sandbox 面板长什么样，写好 meta 就等于写好调试 UI。

---

## 四类插件的开发顺序

如果你要开发一整套（场景 + 设备 + 连线 + 交互），建议这个顺序：

1. **场景** —— 先有锚点，设备才有地方放
2. **设备** —— 核心资产
3. **连线** —— 需要两台设备 + 场景锚点
4. **交互** —— 需要设备有可交互部件

连线与交互插件**不能在 Sandbox 里单独调试**（它们依赖其他插件），需要写临时 manifest 装配起来。

---

## 临时 manifest（调试连线 / 交互）

创建 `manifests/test.manifest.json`：

```json
{
  "name": "调试用",
  "version": "1.0.0",
  "scene": {
    "id": "my-room",
    "url": "http://127.0.0.1:38901/my-room/v1/index.js",
    "config": { "params": { "lighting": "normal" } }
  },
  "devices": [
    { "id": "cab_01", "slotId": "slot_cab_01",
      "url": "http://127.0.0.1:38902/my-cabinet/v1/index.js", "params": {} },
    { "id": "cab_02", "slotId": "slot_cab_02",
      "url": "http://127.0.0.1:38902/my-cabinet/v1/index.js", "params": {} }
  ],
  "connectors": [
    { "id": "bus_01", "url": "http://127.0.0.1:38906/my-flow/v1/index.js",
      "from": "cab_01:bus_out", "to": "cab_02:bus_in",
      "params": { "energized": true, "flow": "forward", "alarm": "normal" } }
  ],
  "interaction": {
    "id": "my-input",
    "url": "http://127.0.0.1:38903/my-input/v1/index.js",
    "config": { "camera": { "position": [0, 3.4, 7.6], "target": [0, 1.1, 0] } }
  }
}
```

打开 `http://127.0.0.1:38900/?manifest=./manifests/test.manifest.json`

---

## 常见问题

### 插件加载失败

看浏览器 Console。常见原因：

| 报错 | 原因 |
| --- | --- |
| `Failed to resolve module specifier "three"` | 插件用了 `import 'three'` 但没走宿主的 Import Maps |
| `meta is not defined` | 忘了 `export const meta` |
| `createPlugin is not a function` | 忘了 `export function createPlugin()` |
| 404 | 插件服务没起，或路径写错 |

### Sandbox 面板是空的

`meta.capabilities` 没声明。检查 `parts` / `actions` / `states` 是否为空数组。

### 点不动（交互无响应）

1. 部件是否 `tagInteractive()` 打标
2. 网格是否 `layers.set(Layers.INTERACTIVE)`
3. `partId` 是否与 `meta.capabilities.parts` 里声明的一致

### 显存泄漏（体检不通过）

`unmount()` 没释放全。检查：
- 几何体 → `geometry.dispose()`
- 材质 → `material.dispose()`
- 贴图 → `texture.dispose()`
- 标签 → `label.dispose()`
- 定时器 → `clearTimeout` / `clearInterval`

### 状态不更新

1. `onCommand` 是否处理了对应的 `MsgType`
2. 快照是否跳过了 seq 校验（`instant` 时必须无条件接受）
3. 是否回执了 `stateChanged`

### 外部资源 404

必须用 `import.meta.url` 解析：

```js
// ✓ 正确
const url = new URL('./tex.png', import.meta.url).href;

// ✗ 错误：相对宿主页面解析
const url = './tex.png';
```

### 端口被占用

```bash
# Windows
netstat -ano | findstr :38900
taskkill /PID <pid> /F

# macOS / Linux
lsof -i :38900
kill -9 <pid>
```

---

## 性能提示

| 做法 | 说明 |
| --- | --- |
| 共享几何体 / 材质 | 用引用计数，末实例卸载时释放 |
| 会变色的材质实例级克隆 | 否则改一台导致全部变色 |
| 贴图控制在 2048px 内 | 超出体检不通过 |
| `update(dt)` 保持轻量 | 单帧上限 2 ms |
| 三角面数 ≤ 120,000 | 超出体检不通过 |

详见 [07-quality-gate.md](07-quality-gate.md)。

---

## 下一步

- [01-protocol.md](01-protocol.md) —— 协议与事件
- [03-device.md](03-device.md) —— 设备插件完整契约
- [08-redlines.md](08-redlines.md) —— **红线清单**（写之前必读）
