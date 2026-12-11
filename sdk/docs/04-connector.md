# 连线插件契约

连线插件负责**跨设备的连线与特效**（母线电流、电缆、管线流向等）。

---

## 职责边界

| ✓ 该做 | ✗ 不该做 |
| --- | --- |
| 按 manifest 绑定的 socket 生成几何 | 读设备内部状态 |
| 响应 `connector.exec` 做表现 | 做业务裁决（是否带电由逻辑服务决定） |
| 用自发光 Shader 做流动效果 | 私加实时光源 |
| 2D 标签走 `ctx.ui.createAnchorLabel` | 直接碰宿主 DOM |
| 几何放静态图层 | 可拾取（连线不该被点中） |

---

## 工作方式

1. `mount` 时按 `config.from` / `config.to`（形如 `deviceId:socketId`）向内核查两端世界坐标
2. 生成一条沿「进线口 → 上方桥 → 出线口」的管道
3. 自定义 `ShaderMaterial` 用 UV 滚动表现流向，emissive 交给宿主 Bloom
4. 响应 `connector.exec` 切换 energized / flow / alarm

---

## 最小可用连线

```js
import * as THREE from 'three';
import { MsgType, Layers } from '@twin/sdk';

export const meta = {
  type: 'connector',
  name: 'my-flow',
  version: '1.0.0',
  label: '电流流动',
  engineCompatibility: { sdk: '^1.0.0', three: '>=0.165.0 <0.175.0' },
  capabilities: {
    actions: [{
      id: 'setFlow',
      label: '流动状态',
      params: {
        energized: { type: 'boolean', default: true },
        flow: { type: 'enum', values: ['forward', 'reverse', 'stop'], default: 'forward' },
        alarm: { type: 'enum', values: ['normal', 'warn', 'fault'], default: 'normal' }
      }
    }],
    states: {
      energized: { type: 'boolean', label: '带电' },
      flow: { type: 'string', label: '流向' },
      alarm: { type: 'string', label: '告警等级' }
    }
  }
};

const PIPE_RADIUS = 0.035;

export function createPlugin() {
  let ctx = null, group = null, connectorId = 'unknown';
  const owned = { geos: [], mats: [], labels: [] };
  let shaderMat = null;
  let phase = 0;

  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      group = ctx.group;
      connectorId = config.id || meta.name;

      // 按 manifest 绑定关系查两端 socket 世界坐标
      const [fromDev, fromSock] = String(config.from || '').split(':');
      const [toDev, toSock] = String(config.to || '').split(':');
      if (!fromDev || !fromSock || !toDev || !toSock) {
        throw new Error(`connector ${connectorId}: from/to 必须形如 'deviceId:socketId'`);
      }

      const a = ctx.kernel.getSocketWorldPosition(fromDev, fromSock);
      const b = ctx.kernel.getSocketWorldPosition(toDev, toSock);
      if (!a) throw new Error(`connector ${connectorId}: 找不到 ${fromDev}:${fromSock}`);
      if (!b) throw new Error(`connector ${connectorId}: 找不到 ${toDev}:${toSock}`);

      // 路径：进线口 → 上行 → 横向跨越 → 下行 → 出线口
      const topY = Math.max(a.y, b.y) + 0.35;
      const curve = new THREE.CatmullRomCurve3([
        a.clone(),
        new THREE.Vector3(a.x, topY, a.z),
        new THREE.Vector3(b.x, topY, b.z),
        b.clone()
      ], false, 'catmullrom', 0.02);

      const geo = new THREE.TubeGeometry(curve, 48, PIPE_RADIUS, 12, false);
      owned.geos.push(geo);

      shaderMat = new THREE.ShaderMaterial({
        uniforms: {
          uPhase: { value: 0 },
          uIntensity: { value: 1 },
          uColor: { value: new THREE.Color(0x35c8ff) },
          uStripe: { value: 14 }
        },
        vertexShader: `
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uPhase;
          uniform float uIntensity;
          uniform vec3 uColor;
          uniform float uStripe;
          varying vec2 vUv;
          void main() {
            float s = fract(vUv.x * uStripe - uPhase);
            float stripe = smoothstep(0.0, 0.25, s) * smoothstep(0.85, 0.45, s);
            vec3 col = uColor * 0.16 + uColor * stripe * uIntensity * 2.4;
            gl_FragColor = vec4(col, 1.0);
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
          }
        `
      });
      owned.mats.push(shaderMat);

      const tube = new THREE.Mesh(geo, shaderMat);
      tube.name = `conn_${connectorId}`;
      tube.layers.set(Layers.STATIC);   // 不可拾取
      group.add(tube);
    },

    update(dt) {
      if (!shaderMat) return;
      phase += dt * 1.6;
      if (phase > 1e4) phase -= 1e4;   // 避免长时间运行后浮点精度劣化
      shaderMat.uniforms.uPhase.value = phase;
    },

    onCommand(cmd) {
      const p = cmd.payload || {};
      if (cmd.type === MsgType.CONNECTOR_EXEC && p.action === 'setFlow') {
        const params = p.params || {};
        if (typeof params.energized === 'boolean') shaderMat.uniforms.uIntensity.value = params.energized ? 1 : 0;
        if (params.alarm) shaderMat.uniforms.uColor.value.setHex(
          { normal: 0x35c8ff, warn: 0xffb020, fault: 0xff2d2d }[params.alarm] || 0x35c8ff
        );
      }
    },

    unmount() {
      for (const g of owned.geos) g.dispose();
      for (const m of owned.mats) m.dispose();
      for (const l of owned.labels) l.dispose();
      owned.geos.length = owned.mats.length = owned.labels.length = 0;
      if (group) { group.removeFromParent(); group.clear(); }
      shaderMat = null;
      ctx = null;
      group = null;
    }
  };
}
```

> 完整版（含两端接线端子、2D 标签、告警闪烁、动画收敛回执）用 `node tools/new-plugin.mjs connector <name>` 生成。

---

## manifest 绑定

连线在 manifest 里这样声明：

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

`from` / `to` 形如 `deviceId:socketId`，`socketId` 必须是设备 `meta.sockets` 里声明的。

---

## 查询 socket 世界坐标

```js
const pos = ctx.kernel.getSocketWorldPosition(deviceId, socketId);
// 返回 THREE.Vector3 或 null（设备 / socket 不存在）
```

内核内部会 `updateWorldMatrix` 后应用设备的 `matrixWorld`，所以返回的是**世界坐标**——已经考虑了设备的磁吸位置与朝向。

---

## 自发光流动 Shader

### 为什么用 Shader 而不是光源

连线不该占用光源配额。用 UV 滚动 + emissive，交给宿主统一 Bloom：

```glsl
float s = fract(vUv.x * uStripe - uPhase);
float stripe = smoothstep(0.0, 0.25, s) * smoothstep(0.85, 0.45, s);
vec3 glow = uColor * stripe * uIntensity * 2.4;
```

`vUv.x` 沿管道长度方向，`uPhase` 随时间推进 → 条纹向前流动。

### 流向反转

```js
phase += dt * FLOW_SPEED * anim.dir;   // dir = -1 时反向流动
```

### 停流

```js
if (anim.intensity > 0.01) phase += dt * FLOW_SPEED * anim.dir;
```

### 相位溢出保护

长时间运行后浮点精度会劣化，需要回绕：

```js
if (phase > 1e4) phase -= 1e4;
if (phase < -1e4) phase += 1e4;
```

### 必须包含的着色器片段

```glsl
#include <tonemapping_fragment>
#include <colorspace_fragment>
```

否则颜色会与场景其他部分不一致。

---

## 不可拾取

连线放静态图层，交互插件的 Raycaster 只扫 `Layers.INTERACTIVE`：

```js
tube.layers.set(Layers.STATIC);
```

---

## 性能预算

| 指标 | 上限 |
| --- | --- |
| 三角面数 | 120,000 |
| DrawCall | 60 |
| `update(dt)` 单帧耗时 | 2 ms |

管道分段数按长度自适应：`Math.max(24, Math.round(curve.getLength() * 40))`。

---

## 调试

连线插件需要**两台设备**才能调试，不能在 Sandbox 里单独跑。做法：

1. 先开发好设备插件
2. 写一份临时 manifest 把场景 + 两台设备 + 连线装配起来
3. 打开 `http://127.0.0.1:38900/?manifest=./manifests/test.manifest.json`

---

## 检查清单

- [ ] `meta.type === 'connector'`
- [ ] 不读设备内部状态（只查 socket 世界坐标）
- [ ] 不做业务裁决（是否带电由 `connector.exec` 决定）
- [ ] 不私加实时光源（用自发光 Shader）
- [ ] 几何放静态图层（不可拾取）
- [ ] Shader 包含 `tonemapping_fragment` 与 `colorspace_fragment`
- [ ] 相位有溢出保护
- [ ] 快照（`instant`）不参与 seq 推进
- [ ] 处理完指令有回执
- [ ] `unmount()` 释放全部资源
- [ ] 体检通过
