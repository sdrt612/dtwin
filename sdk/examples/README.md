# 示例

`plugins/` 目录为空时，这里说明如何快速得到可运行的示例。

## 生成示例插件

```bash
node tools/new-plugin.mjs scene my-room --label="我的机房"
node tools/new-plugin.mjs device my-cabinet --label="我的开关柜"
node tools/new-plugin.mjs connector my-flow --label="电流流动"
node tools/new-plugin.mjs interaction my-input --label="我的交互"
node start.mjs
```

## 单独调试

| 类型 | 地址 |
| --- | --- |
| 场景 | `http://127.0.0.1:38900/?debug=scene&url=http://127.0.0.1:38901/my-room/v1/index.js` |
| 设备 | `http://127.0.0.1:38900/?debug=device&url=http://127.0.0.1:38902/my-cabinet/v1/index.js` |

## 装配调试（连线 / 交互需要）

连线与交互插件依赖其他插件，写一份 manifest 装配起来：

```json
{
  "name": "示例装配",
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

存为 `manifests/demo.manifest.json`，打开：

```
http://127.0.0.1:38900/?manifest=./manifests/demo.manifest.json
```

## 逻辑服务示例

见 [../docs/06-logic.md](../docs/06-logic.md) 的「最小可用逻辑服务」。
