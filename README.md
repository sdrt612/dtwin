# 纯 Three.js 3D 组态化数字孪生 — MVP（v2.0 架构第一阶段验证）

按方案文档「五、分阶段实施路线 → 第一阶段」落地：**1 套 SDK + 1 个微内核底座 + 1 场景 + 1 设备 + 1 交互 + 1 逻辑服务**，跑通跨独立服务的完整交互闭环。

## 快速开始

```bash
npm install          # 仅装 ws（逻辑服务）与 puppeteer-core（e2e）
npm run dev          # 启动 5 个独立服务
```

### 部署到 1200–1300 端口

```bash
npm run deploy       # 12 个服务全部部署到 1200–1211
```

完整运行时入口：`http://127.0.0.1:1200/?portBase=1200`。
`portBase` 会把 manifest 中的旧 38900–38911 地址映射到同序号的 1200–1211 地址；
无需修改 manifest 文件。启动器也会输出各服务的实际地址。

| 入口 | 地址 |
| --- | --- |
| 完整运行时 | http://127.0.0.1:38900/ |
| 设备 Sandbox | http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/hv-cabinet/v1/index.js |
| 场景 Sandbox | http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/power-room/v1/index.js |
| 第二场景（复用验证） | http://127.0.0.1:38900/?manifest=./manifests/relay.manifest.json |
| 逻辑健康检查 | http://127.0.0.1:38904/health |

```bash
npm run test:logic   # 逻辑服务 #1 无头单测（42 项，不需要浏览器）
npm run test:flow    # flow 引擎无头单测（76 项）
npm run test:drill   # 逻辑服务 #2 无头单测（46 项）
npm run test:e2e     # 端到端验收（101 项，需要 npm run dev 在跑）
```

## 独立开发一个设备插件

这是本架构最常用的工作流：**只起内核宿主 + 设备服务，不依赖场景/交互/逻辑**。

```bash
# 1. 生成骨架（契约齐全，可直接进 Sandbox）
npm run new:device -- transformer --label="10kV 油浸式变压器"

# 2. 只启动内核宿主 + 设备服务
npm run dev:device

# 3. 浏览器打开 Sandbox（按 meta 自动生成全部控件）
#    http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/transformer/v1/index.js

# 4. 命令行跑准入体检（无需 GUI）
node tools/check-device.mjs http://127.0.0.1:38902/transformer/v1/index.js
```

脚手架生成的插件**开箱即通过全部 12 项 Quality Gate**（实测：872 面 / 4 DrawCall / 显存增量 0），
你只需按文件内的 `TODO` 填真实部件、动作与状态。

### 开发环境需要什么

| 项 | 说明 |
| --- | --- |
| 依赖 | **仅 Node.js**。设备插件是纯 ESM，零构建、零打包，改完刷新即生效 |
| 必读 | `packages/sdk/src/protocol.js`（协议常量）+ 骨架文件头部红线清单 |
| 参考实现 | `plugins/device/hv-cabinet/v1/index.js`（含动态 Canvas 仪表、引用计数共享资源） |
| 调试 | Sandbox 面板：视角切换 / 动作触发 / 拖拽滑块 / 状态监视 / 一键体检 |
| 发布 | Quality Gate 全绿 → 改 `meta.version` → 路径 `v2/index.js` 即新版本 |

### 契约必填字段（内核加载前强制校验）

`type` / `name` / `version` / `label` / `engineCompatibility` 缺一不可；
`capabilities.{parts,actions,states}` 与 `viewpoints` 决定 Sandbox 面板生成什么控件。

### 脚手架已内置的正确做法

- 共享几何体/材质走**模块级引用计数**，批量实例共用，末实例卸载时释放
- 会变色的指示灯材质走**实例级克隆**，防止操作一台导致全员变色
- 交互打标用 `tagInteractive()`，不写 Raycaster
- 2D 标签走 `ctx.ui.createAnchorLabel()`，不碰宿主 DOM
- `seq` 校验丢弃过期包，但**重连快照（`instant && source==='logic'`）无条件接受**
- `unmount()` 彻底释放实例级资源 + 归还共享资源引用，保证显存增量归零

## 插件能否直接复制到别的目录/仓库？

**能。** 实测把插件整个文件夹复制到任意目录、起任意端口，12 项 Quality Gate 全绿。

之所以成立，是因为插件只依赖两样东西，都由**底座宿主**提供、不随插件走：

| 依赖 | 来源 | 说明 |
| --- | --- | --- |
| `three` | 内核宿主 Import Maps | 插件**不得**打包 three |
| `@twin/sdk` | 内核宿主 Import Maps | 同上 |

插件自身是纯 ESM、零构建、零打包，所以换目录、换端口、换仓库都不用改任何代码。

### 三个前提条件

1. **外部资源必须用 `import.meta.url` 解析** —— 这是唯一会踩的坑

   ```js
   // ✅ 正确：跟着插件走，复制到哪都能加载
   const url = new URL('./tex.png', import.meta.url).href;

   // ❌ 错误：相对宿主页面解析，插件一换目录就 404
   const url = './tex.png';
   ```

   贴图、`.glb`、`.ktx2`、音频等所有外部文件都适用。

2. **插件服务必须开 CORS** —— `tools/serve.mjs` 已内置；自建服务需自行加
   `Access-Control-Allow-Origin: *`。

3. **进完整运行时要在 `manifest.json` 里登记** —— Sandbox 调试不需要，运行时必须：

   ```json
   {
     "id": "tx_01",
     "slotId": "slot_cab_01",
     "url": "http://127.0.0.1:38902/transformer/v1/index.js",
     "params": { "switchOn": true }
   }
   ```

   `id` 与 `url` 必填；`slotId` 决定吸附到场景哪个锚点；`params` 是初始状态。

### 复制后先跑体检

```bash
node tools/check-device.mjs http://127.0.0.1:<端口>/<插件名>/v1/index.js
```

体检会当场抓出"复制能用但不合格"的情况。实测中它就抓到一个例子：
贴图跨目录加载成功，但插件 `unmount()` 漏了 `geometry.dispose()`，
**geometries 增量 1 → 判定不通过**。这类问题肉眼看不出，只有体检能发现。

## 独立部署形态（各服务独立端口 = 独立发版）

| 服务 | 端口 | 目录 | 说明 |
| --- | --- | --- | --- |
| kernel | 38900 | `packages/kernel` | 微内核底座 + Sandbox + vendor three |
| scene | 38901 | `plugins/scene` | 场景插件服务 |
| device | 38902 | `plugins/device` | 设备插件服务 |
| interaction | 38903 | `plugins/interaction` | 交互插件服务 |
| logic | 38904 | `services/logic/server.mjs` | 逻辑微服务 #1：实时监控（WebSocket） |
| poison | 38905 | — | 故障注入专用：返回会 throw 的模块 |
| connector | 38906 | `plugins/connector` | 连线/特效插件服务 |
| drill | 38907 | `services/logic/drill.mjs` | 逻辑微服务 #2：故障应急演练 |
| flow | 38908 | `services/logic/flow.mjs` | 逻辑微服务 #3：flow.json 图谱执行 |
| studio | 38909 | `packages/studio` | 2D 无限画布 Flow 编辑器 |
| registry | 38910 | `services/registry` | 资产注册中心 |
| assembler | 38911 | `packages/assembler` | 3D 可视化装配台 |

## 目录结构

```
packages/
  sdk/            @twin/sdk 公共契约层（协议常量、信封、semver、总线、打标工具）
  kernel/         @twin/kernel 微内核底座
    src/kernel.js       渲染器、唯一主循环、ctx 注入、指令路由、异常隔离
    src/assembler.js    manifest 顺序装配、热替换、故障占位盒
    src/gateway.js      WebSocket 网关、interact 桥接、断线重连
    src/sandbox.js      单插件调试壳（device / scene 模式）
    src/quality-gate.js 准入体检（面数/显存/光源/DOM/耗时/泄漏）
    vendor/three/       共享 three + 白名单 addons（Import Maps 统一提供）
plugins/
  scene/power-room/v1   10kV 配电室（2 个锚点）
  scene/relay-room/v1   继保小室（验证跨场景复用）
  device/hv-cabinet/v1  10kV 高压开关柜
  device/hv-cabinet/v2  同契约新版（验证热升级）
  device/hv-cabinet/v9-bad  故意不兼容（验证拦截）
  device/transformer/v1 脚手架生成的示例设备
  connector/bus-flow/v1 母线电流流动（第二阶段）
  interaction/pc-orbit/v1   PC 键鼠交互
services/logic/
  server.mjs        无头逻辑服务 #1：实时监控（5 条联锁规则）
  drill.mjs         无头逻辑服务 #2：故障应急演练（3 步流程 + 评分）
manifests/          装配清单（mvp / relay / drill 三份 + schema）
tools/              dev / serve / new-device / check-device / e2e / test-logic / test-drill / shot / probe
```

## MVP 已实现的架构要点

| 文档要求 | 实现位置 |
| --- | --- |
| 唯一 `THREE` 实例 + 依赖白名单 | `index.html` Import Maps；`DEPENDENCY_WHITELIST` 声明；插件零打包直接跑 ESM |
| 版本兼容强制校验 | `meta.engineCompatibility` → `sdk/semver.js` `checkCompatibility()` |
| 原点锁定（磁吸前提） | 设备原点=底面几何中心；场景 `slot_*` 空节点导出锚点表 |
| 统一视觉校准 | 内核锁定 SRGB / ACES / 曝光 / PCFSoft / Bloom 阈值 |
| 禁私加动态光源 | 设备插件零光源；场景插件走 `ctx.lighting` 配额；Quality Gate 校验 |
| 2D 标注托管 | `ctx.ui.createAnchorLabel()`；内核统一 CSS2DRenderer |
| 统一 JSON 信封 + seq + cmdId | `sdk/protocol.js` `envelope()`；总线拒绝 Three.js 实例 |
| 拖拽归一化投影 | 设备声明 `drag: {mode,axis,range}` → 交互插件投影为 `0..1` |
| 顺序装配 | 场景 → 批量设备 → 连线 → 交互 → 逻辑 |
| 故障隔离 | 加载/mount/update/onCommand 全包 try/catch；失败降级报错占位盒 |
| 逻辑服务权威状态 | 服务端状态表 + 单调 `seq` + `cmdId` + 断线重连 `instant` 快照 |
| 无头独立测试 | `tools/test-logic.mjs`（纯 JSON 输入 → 断言 JSON 输出） |

## MVP 联锁规则（逻辑服务）

| 规则 | 行为 |
| --- | --- |
| R1 | cab_01 分闸 → cab_01 失电 + cab_02 失电 + 房间应急照明 |
| R2 | cab_01 合闸 → 全线恢复带电 + 常态照明 + 告警复位 |
| R3 | 柜门打开时禁止合闸（联锁闭锁，仅告警） |
| R4 | 旋钮拖拽设定母线电压；≥11.2kV 注意、≥11.8kV 故障；失电时旋钮无效 |
| R5 | cab_02 自身分闸仅影响自身，不影响上游与照明 |

## 验收结果（对照文档第六节 7 项硬指标）

`npm run test:e2e` → **45 项全部通过**

| # | 验收维度 | 结果 | 关键数据 |
| --- | --- | --- | --- |
| 1 | 单插件独立开发 | ✅ 3/3 | Sandbox 自动生成 19 个按钮 + 1 个拖拽滑块 + 5 视角 |
| 2 | 性能与显存准入体检 | ✅ 13/13 | 1546 面 / 16 DrawCall / update 0.005ms / 卸载后显存增量 **0** |
| 3 | 跨场景无缝复用 | ✅ 6/6 | 只改 manifest 的 scene URL，设备插件零改动 |
| 4 | 版本热升级与兼容校验 | ✅ 5/5 | v1→v2 无痛切换；v9-bad 被拦截降级占位盒 |
| 5 | 故障隔离降级 | ✅ 7/7 | 404 / 脚本异常 / 运行期 update 崩溃 均隔离，主循环不中断 |
| 6 | 逻辑/交互热切换与重连 | ✅ 11/11 | 30 次高频连点无错乱；重连 instant 快照还原 |
| 7 | 无限画布闭环 | ⬜ | 属第三阶段，本 MVP 未包含 |

## 调试参数

```
?manifest=<url>              指定装配清单
?debug=device&url=<url>      单设备 Sandbox
?debug=scene&url=<url>       单场景 Sandbox（锚点可视化 + 合法性校验）
?swap=<deviceId>:<url>       启动后热替换某设备
?bloom=0 / ?shadows=0        关闭后处理 / 阴影
```

故障注入（`npm run dev` 时）：
```bash
npm run dev:device-down      # 设备服务 404
npm run dev:device-poison    # 设备脚本崩溃
npm run dev:no-logic         # 不启动逻辑服务
```

## 第二阶段已完成（资产化批量生产与解耦极限验证）

| 文档要求 | 状态 | 落地内容 |
| --- | --- | --- |
| 高频设备资产化 + 复杂特性 | ✅ | 动态 Canvas 仪表、2D 托管标签、引用计数共享资源、实例级材质克隆 |
| 首款 Connector 插件 | ✅ | `plugins/connector/bus-flow/v1` 母线电流流动 |
| 第 2 个空场景 | ✅ | `relay-room`（跨场景零改动复用） |
| 第 2 套逻辑服务 | ✅ | `services/logic/drill.mjs` 故障应急演练 |
| 反向迭代补强 SDK/kernel | ✅ | connector 端口、`connector.exec` 路由、`/reset` 端点、CLI 中文路径修复 |

### Connector 插件（母线电流流动）

```json
"connectors": [
  {
    "id": "bus_01",
    "url": "http://127.0.0.1:38906/bus-flow/v1/index.js",
    "from": "cab_01:bus_out",
    "to": "cab_02:bus_in",
    "params": { "energized": true, "flow": "forward", "alarm": "normal" }
  }
]
```

- 按 `deviceId:socketId` 向内核查询两端世界坐标，自动生成「进线口 → 上行 → 横向跨越 → 出线口」管道
- 自定义 ShaderMaterial 用 UV 滚动表现电流流向，**自发光不占光源配额**
- 响应 `connector.exec` 切换 energized / flow（forward·reverse·stop）/ alarm
- 不读设备内部状态、不做业务裁决；不可拾取（静态图层）

### 第二套逻辑服务（故障应急演练）

同一套场景、设备、连线，**只改 manifest 的 logic 地址**（38904 → 38907）即可热替换业务规则：

| | monitor（实时监控） | drill（故障演练） |
| --- | --- | --- |
| 开局 | 全线带电 | 自动注入故障：失电 + 应急照明 |
| 点击断路器 | 直接执行分合闸 | 必须先开门，否则拒绝并扣分 |
| 规则 | 5 条联锁规则 | 3 步演练流程 + 评分 |

演练模式入口：`http://127.0.0.1:38900/?manifest=./manifests/drill.manifest.json`

### 验收结果

| # | 验收维度 | 结果 |
| --- | --- | --- |
| 1–6 | 第一阶段六项硬指标 | ✅ 45/45 |
| 8 | 第二阶段：Connector 跨设备连线 | ✅ 10/10 |
| 9 | 第二阶段：逻辑服务热替换 | ✅ 6/6 |

合计 **61 项全部通过**；逻辑服务无头单测 monitor 42 项 + drill 46 项全绿。

```bash
npm run test:e2e      # 61 项端到端验收
npm run test:logic    # monitor 42 项
npm run test:drill    # drill 46 项
```

## 第三阶段已完成（无限画布 Flow 编排与执行引擎接入）

| 文档要求 | 状态 | 落地内容 |
| --- | --- | --- |
| 无头 flow.json 解释执行引擎 | ✅ | `services/logic/flow-engine.mjs`（10 种节点类型） |
| 事件触发/条件/延时/状态读写/并发派发/seq 管理 | ✅ | 全部实现，76 项无头单测 |
| 调试态 `logic.trace` 推送 | ✅ | 节点级 + 连线级 trace |
| 2D 无限画布 Flow 编辑器 | ✅ | `packages/studio` |
| 自动读取 meta 生成带类型端口节点 | ✅ | 能力清单由底座上报 |
| 拖拽连线校验 → 导出 → 热加载 → 旁路追踪 | ✅ | 全链路打通 |

### 图谱引擎（10 种节点）

| 类别 | 节点 | 说明 |
| --- | --- | --- |
| 触发 | `deviceEvent` / `onStart` | 监听部件 click/drag；流程启动触发一次 |
| 逻辑 | `condition` / `gate` / `delay` / `setVar` | 条件比较（6 种运算符）、AND/OR/NOT、延时、流程变量 |
| 动作 | `deviceAction` / `connectorAction` / `sceneAction` / `cameraFocus` | 只能引用插件声明的抽象能力 |

**编排层红线**（引擎加载时强制校验，8 类拒绝）：
未声明的动作 / 参数 / 部件事件 / 状态 / 视角 / 未知设备 / 参数类型不符 / 枚举越界 —— 全部拒绝。
例如尝试 `setMeshRotationY` 会被拦截：`设备 cab_01 未声明动作「setMeshRotationY」，可用：setBreaker|setDoor|setAlarm|setVoltage|setEnergized`。

### Studio 无限画布编辑器

`http://127.0.0.1:38909/`

- 自动读取 manifest 与各插件 `meta.capabilities`，生成**实例化节点**（如「cab_01 · 主断路器把手 · click 事件」）
- 拖拽连线 + 端口兼容性实时高亮（绿色可连 / 红色不可连）
- 节点按类型着色（触发蓝 / 逻辑紫 / 动作绿），属性面板按能力清单生成下拉选项
- 一键**热发布**到逻辑服务，3D 底座无需重启
- 作为**只读旁路客户端**订阅 `logic.trace`，实时高亮执行路径（节点脉冲 + 连线流动）

### 验收结果

| # | 验收维度 | 结果 |
| --- | --- | --- |
| 1–6 | 第一阶段六项硬指标 | ✅ 45/45 |
| 7 | **无限画布闭环** | ✅ 14/14 |
| 8 | 第二阶段：Connector 跨设备连线 | ✅ 10/10 |
| 9 | 第二阶段：逻辑服务热替换 | ✅ 6/6 |

合计 **75 项全部通过**；逻辑服务无头单测 monitor 42 + drill 46 + flow 76 全绿。

```bash
npm run test:e2e      # 101 项端到端验收
npm run test:logic    # monitor 42 项
npm run test:drill    # drill 46 项
npm run test:flow     # flow 引擎 76 项
```

## 第四阶段已完成（3D 组态装配台、资产中心与多终端扩展）

| 文档要求 | 状态 | 落地内容 |
| --- | --- | --- |
| 资产注册中心（版本兼容矩阵 / 缩略图 / 体检报告 / 能力检索） | ✅ | `services/registry` |
| 3D 可视化装配台（磁吸锚点 / 拖端口连线 / 导出 manifest） | ✅ | `packages/assembler` |
| 多终端扩展（移动端触控交互插件） | ✅ | `plugins/interaction/touch-orbit` |

### 资产注册中心

`http://127.0.0.1:38910/assets`

扫描 `plugins/` 目录，汇总资产清单。**不执行插件代码**——用 data: URL 替身注入
`three` / `@twin/sdk` / `three/addons/*` 后动态 import 提取 `meta`，
这样既能处理 `...v1Meta` 展开语法，也能处理引用了 import 常量的 meta。

```bash
GET /assets                      # 全部资产 + 版本兼容矩阵
GET /assets?type=device          # 按类型筛选
GET /assets?q=断路器              # 按能力关键字检索（部件/动作/状态/视角/socket）
GET /assets?compatible=1         # 只返回与当前内核兼容的版本
GET /assets/:type/:name/:version # 单版本详情（含体检报告与缩略图）
POST /report/:type/:name/:version # 上传 Quality Gate 报告
POST /thumb/:type/:name/:version  # 上传缩略图
POST /rescan                      # 重新扫描
```

兼容矩阵自动识别不兼容版本，例如 `hv-cabinet@9.0.0`：
`three 需要 >=0.180.0，内核是 0.170.0`。

### 3D 可视化装配台

`http://127.0.0.1:38911/`

- 加载场景插件，在 3D 视图渲染锚点占位盒（线框 + 坐标轴 + 朝向箭头 + 标签）
- 从资产目录拖出设备，移近锚点时**自动磁吸**对齐坐标与朝向（实时预览 + 提示）
- 拖设备 socket 到另一设备 socket 建立连线（绑定 Connector 插件）
- 配置设备 id / slotId / 初始参数，**导出 manifest.json**
- 拦截不兼容版本（资产中心兼容矩阵）

### 移动端触控交互插件

与 `pc-orbit` 同协议、同事件语义，换 manifest 的 `interaction.url` 即可热插拔。

| 手势 | 事件 |
| --- | --- |
| 单指轻点 | `interact.click` |
| 单指双击 | `interact.doubleClick` |
| 单指按住拖拽 | 命中 drag 部件 → `interact.drag`；否则旋转视角 |
| 双指捏合 / 平移 | 缩放 / 平移视角 |
| 长按 500ms | `interact.hover`（触屏无悬停） |

`unmount()` 注销全部 DOM 监听并还原 canvas 的 `touch-action` / `user-select`。

### 验收结果

| # | 验收维度 | 结果 |
| --- | --- | --- |
| 1–6 | 第一阶段六项硬指标 | ✅ 45/45 |
| 7 | 无限画布闭环 | ✅ 14/14 |
| 8 | Connector 跨设备连线 | ✅ 10/10 |
| 9 | 逻辑服务热替换 | ✅ 6/6 |
| 10 | **资产注册中心** | ✅ 9/9 |
| 11 | **3D 可视化装配台** | ✅ 8/8 |
| 12 | **交互插件终端热切换** | ✅ 9/9 |

合计 **101 项全部通过**。

## 开发一个新场景

场景插件与设备插件的**契约不同**，但工作流一样：脚手架 → 独立调试 → 体检 → 入库。

```bash
# 1. 生成骨架（已含壳体、锚点、光源配额、照明切换、完整卸载）
npm run new:scene -- outdoor-yard --label="户外配电场地"

# 2. 起服务
npm run dev

# 3. 独立调试（Sandbox 自动渲染锚点占位、生成能力控件）
http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/outdoor-yard/v1/index.js

# 4. 体检
npm run check:scene -- http://127.0.0.1:38901/outdoor-yard/v1/index.js
```

场景是**纯 ESM 零构建**，改完刷新浏览器即生效，不用重启服务。

### 场景与设备的契约差异

| | 设备插件 | 场景插件 |
| --- | --- | --- |
| 必实现 | `mount` / `update` / `onCommand` / `unmount` | 额外**必须**有 `getSlots()` |
| 动态光源 | 禁止（用自发光） | **唯一合法角色**，走 `ctx.lighting.request()` |
| 交互部件 | `tagInteractive()` 打标 | 不得包含（设备的事） |
| 磁吸基准 | 被动接受 slot | **主动导出** slot 表 |

### 脚手架生成的文件结构

改这几个地方就够了（都在文件顶部）：

```js
const ROOM = { w: 9, d: 7, h: 3.6 };   // 房间尺寸（米）

const SLOT_DEFS = [                     // 锚点：设备磁吸的基准
  { slotId: 'slot_cab_01', position: [-1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] },
  { slotId: 'slot_cab_02', position: [1.4, 0, 0], rotationY: 0, bounds: [0.8, 2.0, 0.8] }
];
```

- `slotId` 必须以 `slot_` 开头
- `position` 是设备落脚点（地面 y=0），`rotationY` 是朝向
- `bounds` 是占位盒尺寸，装配台用它画磁吸预览

### 场景体检的额外检查项

`check-scene.mjs` 比设备体检多查这些：

- `getSlots()` 必须存在且导出合法锚点（前缀 / position / quaternion 齐备）
- **锚点不得重叠**（防止两台设备磁吸到同一位置，要求间距 > 0.3 m）
- 锚点表与场景里的实际节点一致
- 动态光源数量在配额内、投影光源 ≤ 1
- 场景不含可交互部件
- 卸载后显存增量归零（会真的卸载一次验证）

### 场景入库后

资产中心 `POST /rescan` 或重启后自动收录，装配台左侧场景列表即可选用：

```bash
curl -X POST http://127.0.0.1:38910/rescan
curl http://127.0.0.1:38910/assets?type=scene
```

### 场景红线

- **不包含可交互设备本体** —— 设备是独立插件，场景只提供锚点
- **动态光源必须走 `ctx.lighting.request()`** —— 不能 `scene.add(light)` 绕过配额
- **不写 Raycaster** —— 那是交互插件的职责
- **`unmount()` 必须归还光源配额**并释放全部几何体 / 材质 / 阴影贴图

## 已知边界

- **WebXR / VR 手柄交互插件**：交互插件契约已按终端热插拔验证（pc-orbit ↔ touch-orbit 零残留），未实现具体 XR 包。
- **资产中心缩略图**：接口已就绪（`POST /thumb/...`），但未自动生成——需在 Quality Gate 流程里补一次离屏截图。
- **装配台「验证运行」**：目前退化为导出 manifest，未做写回 manifests 目录的闭环。
- **真实 GLB 资产**：设备用程序化几何体建模，未走 Draco/KTX2 压缩链路（加载器已挂好，`ctx.loaders.gltf` 可用）。
- **音效**：设备插件预留了 `owned.timers` 释放位，未实现 `ctx.audio` 接口。
- **逻辑门跨事件累积**：AND/OR 目前按「单次事件批次」累积输入，跨事件的时序门需后续扩展。
