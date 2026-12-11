# Twin Plugin SDK

3D 组态数字孪生插件开发套件。**零 npm 依赖**——拷到任何装了 Node 18+ 的电脑即可开发。

---

## 30 秒上手

```bash
# 1. 起环境（不用 npm install）
node start.mjs

# 2. 生成插件骨架
node tools/new-plugin.mjs device my-cabinet --label="我的开关柜"

# 3. 浏览器打开调试页（改完刷新即生效）
http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/my-cabinet/v1/index.js
```

就这么简单。插件是**纯 ESM 零构建**，不用打包、不用重启服务。

---

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | ≥ 18（推荐 20+） |
| 浏览器 | Chrome / Edge（需 WebGL2） |
| npm 依赖 | **无** |

不需要 `npm install`。three.js 已内置在 `runtime/vendor/`，SDK 源码在 `runtime/sdk/`。

---

## 目录结构

```
sdk/
├── start.mjs              一键启动开发环境
├── package.json           零依赖，只有 scripts
├── runtime/               运行时宿主（不要改）
│   ├── index.html         内核入口页（含 Import Maps）
│   ├── src/               微内核 + Sandbox
│   ├── sdk/               @twin/sdk 源码（协议常量、工具函数）
│   └── vendor/three/      three.js r170 + addons
├── tools/
│   ├── new-plugin.mjs     脚手架（四类插件）
│   ├── check.mjs          零依赖体检
│   └── serve.mjs          静态服务
├── plugins/               ← 你的插件放这里
│   ├── scene/<name>/v1/index.js
│   ├── device/<name>/v1/index.js
│   ├── connector/<name>/v1/index.js
│   └── interaction/<name>/v1/index.js
├── docs/                  文档
└── vendor/ws/             逻辑服务用（可选）
```

---

## 四类插件

| 类型 | 职责 | 文档 |
| --- | --- | --- |
| **scene** 场景 | 建筑壳体、灯光、**导出锚点** | [02-scene.md](docs/02-scene.md) |
| **device** 设备 | 自身几何、动画、**声明 parts/actions/states** | [03-device.md](docs/03-device.md) |
| **connector** 连线 | 跨设备连线与特效 | [04-connector.md](docs/04-connector.md) |
| **interaction** 交互 | 把物理操作翻译成 `interact.*` 事件 | [05-interaction.md](docs/05-interaction.md) |

另有 [逻辑服务](docs/06-logic.md)（Node 端，无头）。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [00-quickstart.md](docs/00-quickstart.md) | 完整上手流程 + 常见问题 |
| [01-protocol.md](docs/01-protocol.md) | 协议：消息信封、MsgType、seq、快照 |
| [02-scene.md](docs/02-scene.md) | 场景插件契约 |
| [03-device.md](docs/03-device.md) | 设备插件契约 |
| [04-connector.md](docs/04-connector.md) | 连线插件契约 |
| [05-interaction.md](docs/05-interaction.md) | 交互插件契约 |
| [06-logic.md](docs/06-logic.md) | 逻辑服务契约 |
| [07-quality-gate.md](docs/07-quality-gate.md) | 性能与显存准入标准 |
| [08-redlines.md](docs/08-redlines.md) | **红线清单**（写之前必读） |

---

## 核心概念

### 插件只依赖两样东西

```js
import * as THREE from 'three';        // 由宿主 Import Maps 提供
import { MsgType, Layers } from '@twin/sdk';  // 同上
```

**插件不得打包 three**。宿主保证全局唯一实例，插件之间共享。

### 一切通过总线

插件之间不直接调用，只通过 `ctx.bus` 发消息：

```js
// 上报事件（设备 → 逻辑）
ctx.bus.publish({ type: MsgType.INTERACT_CLICK, source: '...', payload: {...} });

// 接收指令（逻辑 → 设备）
onCommand(cmd) { /* cmd.type / cmd.payload */ }
```

### 编排层只认抽象能力

插件通过 `meta.capabilities` 声明能力，外部只能操作这些：

```js
capabilities: {
  parts:   [{ id: 'switch_main', events: ['click'] }],  // 可交互部件
  actions: [{ id: 'setSwitch', params: {...} }],       // 可调用动作
  states:  { switchOn: { type: 'boolean' } }            // 可同步状态
}
```

**不暴露** Mesh 旋转角、材质 RGB 等底层 3D 操作——这是红线。

---

## 常用命令

```bash
node start.mjs                                    # 起全部服务
node start.mjs --only=kernel,device               # 只起部分
node tools/new-plugin.mjs <type> <name>           # 生成骨架
node tools/check.mjs <type> <pluginUrl>           # 体检
```

---

## 调试入口

| 类型 | 地址 |
| --- | --- |
| 场景 | `http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/<name>/v1/index.js` |
| 设备 | `http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/<name>/v1/index.js` |
| 连线 | `http://127.0.0.1:38900/?debug=connector&url=http://127.0.0.1:38906/<name>/v1/index.js` |
| 交互 | `http://127.0.0.1:38900/?debug=interaction&url=http://127.0.0.1:38903/<name>/v1/index.js` |

Sandbox 会自动：
- 按 `meta.capabilities` 生成全部控件（按钮 / 滑块 / 开关）
- 按 `meta.viewpoints` 生成视角切换
- 渲染锚点占位（场景插件）
- 提供一键体检

**写好 meta 就等于写好调试 UI。**

---

## 遇到问题

1. 插件加载失败 → 看浏览器 Console，通常是 import 路径或 meta 字段缺失
2. 控件没生成 → 检查 `meta.capabilities` 声明
3. 显存泄漏 → 跑体检，`unmount()` 必须释放全部资源
4. 交互无响应 → 检查 `tagInteractive()` 打标与图层（`Layers.INTERACTIVE`）

详见 [00-quickstart.md](docs/00-quickstart.md) 的「常见问题」。
