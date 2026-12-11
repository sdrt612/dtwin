# 10kV 油浸式变压器（transformer）

独立设备插件。通过 `@twin/sdk` 契约接入微内核底座，不依赖任何其他插件。

## 开发

```bash
# 在仓库根目录
npm run dev:device      # 只起 kernel 宿主 + 本插件服务
```

打开 Sandbox（把 `<name>` 换成实际插件名）：

```
http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/transformer/v1/index.js
```

Sandbox 会按 `meta` 自动生成视角按钮、动作按钮、拖拽滑块与状态监视面板。

## 发布前必过 Quality Gate

在 Sandbox 面板底部点「▶ 一键体检」，以下硬指标必须全绿：

| 检查项 | 要求 |
| --- | --- |
| 三角面数 | ≤ 120,000 |
| DrawCall | ≤ 60 |
| 贴图最大尺寸 | ≤ 2048px |
| 贴图显存 | ≤ 16 MB |
| 违规实时光源 | 0 个（告警灯用 emissive，不加 PointLight/SpotLight） |
| 直接操作 DOM | 0 处（标签走 `ctx.ui.createAnchorLabel()`） |
| update(dt) 耗时 | avg ≤ 2ms |
| 卸载后显存增量 | geometries / textures 增量必须为 0 |

## 红线清单

- 不写 Raycaster（拾取归 Interaction 插件）
- 不私加实时动态光源
- 不直接碰 DOM
- 不调用其他设备
- 不做业务裁决（只把权威状态演出来）
- 不私自开 `requestAnimationFrame`
- `update(dt)` 中不 `new` 对象
- 跨层只传 JSON，不传 Three.js 实例

## 版本发布

路径即版本：`plugins/device/transformer/v2/index.js`。
改版本号时同步更新 `meta.version`；若依赖的 three 版本变化，一并改 `meta.engineCompatibility`。
