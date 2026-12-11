/**
 * 交互插件：PC 键鼠（轨道相机 + 射线拾取 + 连续拖拽归一化投影）
 * 严格边界：不硬编码网格名，不决定点击后的业务后果。
 *           只把物理操作翻译成标准 interact.* 事件上报总线。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  MsgType, DragPhase, Layers, findInteractiveAncestor, normalizeDrag
} from '@twin/sdk';

export const meta = {
  type: 'interaction',
  name: 'pc-orbit',
  version: '1.0.0',
  label: 'PC 键鼠交互（轨道 + 拾取 + 拖拽）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  capabilities: {
    // 交互插件不声明业务能力，只声明自己支持的输入形态
    inputs: ['mouse', 'wheel', 'keyboard'],
    events: [MsgType.INTERACT_CLICK, MsgType.INTERACT_DOUBLE_CLICK, MsgType.INTERACT_HOVER, MsgType.INTERACT_DRAG]
  }
};

// 手感参数
const CLICK_MAX_MOVE = 5; // px，超过则视为拖拽视角
const CLICK_MAX_TIME = 350; // ms
const DOUBLE_CLICK_GAP = 300; // ms
const HOVER_THROTTLE = 50; // ms
const DRAG_PIXELS_PER_UNIT = 220; // 拖满整个 range 需要的像素数

export function createPlugin() {
  let ctx = null;
  let controls = null;
  let highlight = null;

  // 预分配临时对象
  const _ndc = new THREE.Vector2();
  const _ray = new THREE.Raycaster();
  const _v3 = new THREE.Vector3();
  const _v3b = new THREE.Vector3();
  const _q = new THREE.Quaternion();

  const listeners = [];
  let interactiveRoot = null;

  // 拾取状态
  const pointer = { x: 0, y: 0, downX: 0, downY: 0, downTime: 0, isDown: false, moved: false };
  let lastClickTime = 0;
  let lastClickKey = '';
  let hovered = null;
  let lastHoverCheck = 0;

  // 连续拖拽状态
  let drag = null;

  // 相机运镜
  let fly = null;

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    listeners.push(() => target.removeEventListener(type, fn, opts));
  }

  // -------------------------------------------------------------------------
  // 拾取
  // -------------------------------------------------------------------------
  function setNdc(clientX, clientY) {
    const rect = ctx.canvas.getBoundingClientRect();
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  }

  /** 只扫描交互图层，命中后沿 parent 链找首个 interactive 节点 */
  function pick(clientX, clientY) {
    setNdc(clientX, clientY);
    _ray.setFromCamera(_ndc, ctx.camera);
    _ray.layers.set(Layers.INTERACTIVE);
    const hits = _ray.intersectObjects(interactiveRoot ? interactiveRoot.children : [], true);
    for (const h of hits) {
      const info = findInteractiveAncestor(h.object);
      if (info) return { ...info, point: h.point };
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // 高亮（描边指示器，不篡改设备自身业务材质）
  // -------------------------------------------------------------------------
  function buildHighlight() {
    // 悬停指示：发光外框线框，跟随命中节点包围盒
    const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
    const mat = new THREE.LineBasicMaterial({ color: 0x58a6ff, depthTest: false, transparent: true, opacity: 0.95 });
    const wire = new THREE.LineSegments(geo, mat);
    wire.name = 'interaction_hover_outline';
    wire.layers.set(Layers.STATIC);
    wire.renderOrder = 999;
    wire.visible = false;
    wire.userData.ownGeo = geo;
    wire.userData.ownMat = mat;
    ctx.group.add(wire);
    highlight = wire;
  }

  function updateHighlight(info) {
    if (!highlight) return;
    if (!info) {
      highlight.visible = false;
      return;
    }
    const node = info.node;
    node.updateWorldMatrix(true, false);
    const box = new THREE.Box3().setFromObject(node);
    if (box.isEmpty()) {
      highlight.visible = false;
      return;
    }
    box.getCenter(_v3);
    box.getSize(_v3b);
    highlight.position.copy(_v3);
    highlight.scale.copy(_v3b).addScalar(0.02);
    highlight.quaternion.copy(node.getWorldQuaternion(_q));
    highlight.visible = true;
  }

  function setCursor(cursor) {
    if (ctx.canvas.style.cursor !== cursor) ctx.canvas.style.cursor = cursor;
  }

  // -------------------------------------------------------------------------
  // 上报
  // -------------------------------------------------------------------------
  function report(type, payload) {
    ctx.bus.publish({
      type,
      source: `interaction:${meta.name}`,
      target: 'logic',
      payload
    });
  }

  // -------------------------------------------------------------------------
  // 连续拖拽：屏幕位移 → 归一化 0..1
  // -------------------------------------------------------------------------
  function startDrag(info, clientX, clientY) {
    const d = info.drag;
    const startValue = dragStartValue(info);
    drag = {
      info,
      constraint: d,
      startX: clientX,
      startY: clientY,
      startValue,
      value: startValue
    };
    controls.enabled = false;
    setCursor('grabbing');
    report(MsgType.INTERACT_DRAG, {
      deviceId: info.deviceId,
      partId: info.partId,
      value: normalizeDrag(startValue, d.range),
      physical: startValue,
      phase: DragPhase.START
    });
  }

  /**
   * 拖拽起点：读取部件当前姿态作为基准。
   * 交互插件不理解设备内部结构，只从 userData 与节点变换读初始值。
   */
  function dragStartValue(info) {
    const d = info.drag;
    if (d.mode === 'rotate') {
      const e = new THREE.Euler().setFromQuaternion(info.node.getWorldQuaternion(_q), 'XYZ');
      const axis = d.axis || 'y';
      let deg = THREE.MathUtils.radToDeg(e[axis]);
      // 归一化到 range 附近
      while (deg < d.range[0]) deg += 360;
      while (deg > d.range[1] + 180) deg -= 360;
      return Math.min(Math.max(deg, d.range[0]), d.range[1]);
    }
    // slide：沿 axis 的世界位移
    const pos = info.node.getWorldPosition(_v3);
    return pos[d.axis || 'x'] ?? d.range[0];
  }

  function moveDrag(clientX, clientY) {
    if (!drag) return;
    const d = drag.constraint;
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    // 旋转：水平拖动为主；slide：按轴向取主分量
    const delta = d.mode === 'rotate' ? dx : (d.axis === 'y' ? -dy : dx);
    const span = d.range[1] - d.range[0];
    let value = drag.startValue + (delta / DRAG_PIXELS_PER_UNIT) * span;
    value = Math.min(Math.max(value, Math.min(d.range[0], d.range[1])), Math.max(d.range[0], d.range[1]));
    drag.value = value;
    report(MsgType.INTERACT_DRAG, {
      deviceId: drag.info.deviceId,
      partId: drag.info.partId,
      value: normalizeDrag(value, d.range),
      physical: value,
      phase: DragPhase.MOVE
    });
  }

  function endDrag() {
    if (!drag) return;
    report(MsgType.INTERACT_DRAG, {
      deviceId: drag.info.deviceId,
      partId: drag.info.partId,
      value: normalizeDrag(drag.value, drag.constraint.range),
      physical: drag.value,
      phase: DragPhase.END
    });
    drag = null;
    if (controls) controls.enabled = true;
    setCursor('default');
  }

  // -------------------------------------------------------------------------
  // 相机运镜（响应 camera.focus）
  // -------------------------------------------------------------------------
  function flyTo(pos, target, duration = 0.8) {
    const cam = ctx.camera;
    fly = {
      fromPos: cam.position.clone(),
      toPos: pos.clone(),
      fromT: controls.target.clone(),
      toT: target.clone(),
      t: 0,
      duration: Math.max(duration, 0.01)
    };
  }

  function handleCameraCommand(cmd) {
    const p = cmd.payload || {};
    if (cmd.type === MsgType.CAMERA_FOCUS) {
      const rec = ctx.kernel?.plugins?.get(`device:${p.deviceId}`);
      if (!rec) {
        ctx.log('warn', `camera.focus: 设备 ${p.deviceId} 未挂载`);
        return;
      }
      const vpName = p.viewpoint || 'front';
      const vp = rec.meta.viewpoints?.[vpName];
      if (!vp) {
        ctx.log('warn', `camera.focus: 设备 ${p.deviceId} 无视角 ${vpName}`);
        return;
      }
      rec.group.updateWorldMatrix(true, false);
      const pos = new THREE.Vector3().fromArray(vp.position).applyMatrix4(rec.group.matrixWorld);
      const tgt = new THREE.Vector3().fromArray(vp.target).applyMatrix4(rec.group.matrixWorld);
      flyTo(pos, tgt, p.duration ?? 0.8);
      ctx.log('info', `camera.focus → ${p.deviceId}:${vpName}`);
    } else if (cmd.type === MsgType.CAMERA_FLY_TO) {
      flyTo(
        new THREE.Vector3().fromArray(p.position || [0, 3, 6]),
        new THREE.Vector3().fromArray(p.target || [0, 1, 0]),
        p.duration ?? 0.8
      );
    }
  }

  // -------------------------------------------------------------------------
  // 插件接口
  // -------------------------------------------------------------------------
  return {
    async mount(_ctx, config) {
      ctx = _ctx;
      interactiveRoot = ctx.kernel?.root || ctx.scene;

      controls = new OrbitControls(ctx.camera, ctx.canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.target.set(0, 1.1, 0);
      controls.minDistance = 0.8;
      controls.maxDistance = 40;
      controls.maxPolarAngle = Math.PI / 2 - 0.02;
      controls.update();

      const init = config?.camera;
      if (init?.position) ctx.camera.position.fromArray(init.position);
      if (init?.target) controls.target.fromArray(init.target);
      controls.update();

      buildHighlight();

      const cv = ctx.canvas;
      addListener(cv, 'pointerdown', onPointerDown);
      addListener(cv, 'pointermove', onPointerMove);
      addListener(cv, 'pointerup', onPointerUp);
      addListener(cv, 'pointercancel', onPointerUp);
      addListener(cv, 'pointerleave', onPointerLeave);
      addListener(cv, 'dblclick', onDblClick);
      addListener(window, 'keydown', onKeyDown);
      addListener(cv, 'contextmenu', (e) => e.preventDefault());

      // 订阅相机控制指令
      const offFocus = ctx.bus.on(MsgType.CAMERA_FOCUS, handleCameraCommand);
      const offFly = ctx.bus.on(MsgType.CAMERA_FLY_TO, handleCameraCommand);
      listeners.push(offFocus, offFly);

      ctx.log('info', 'PC 键鼠交互就绪');
    },

    update(dt) {
      if (controls) controls.update();

      if (fly) {
        fly.t += dt / fly.duration;
        const k = Math.min(fly.t, 1);
        const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        ctx.camera.position.lerpVectors(fly.fromPos, fly.toPos, e);
        controls.target.lerpVectors(fly.fromT, fly.toT, e);
        controls.update();
        if (k >= 1) fly = null;
      }

      // 悬停指示器跟随
      if (hovered && highlight?.visible) updateHighlight(hovered);
    },

    onCommand(cmd) {
      handleCameraCommand(cmd);
    },

    unmount() {
      // 注销全部 DOM 监听，保证切换交互模式零残留
      for (const off of listeners) {
        try { off(); } catch (e) { /* noop */ }
      }
      listeners.length = 0;

      if (controls) {
        controls.dispose();
        controls = null;
      }
      if (highlight) {
        highlight.removeFromParent();
        highlight.userData.ownGeo?.dispose();
        highlight.userData.ownMat?.dispose();
        highlight = null;
      }
      if (ctx?.canvas) ctx.canvas.style.cursor = '';
      drag = null;
      fly = null;
      hovered = null;
      ctx = null;
    }
  };

  // -------------------------------------------------------------------------
  // 事件处理
  // -------------------------------------------------------------------------
  function onPointerDown(e) {
    pointer.isDown = true;
    pointer.moved = false;
    pointer.downX = e.clientX;
    pointer.downY = e.clientY;
    pointer.downTime = performance.now();

    if (e.button !== 0) return;
    const hit = pick(e.clientX, e.clientY);
    if (hit && hit.drag) {
      startDrag(hit, e.clientX, e.clientY);
      pointer.dragStarted = true;
    } else {
      pointer.dragStarted = false;
    }
  }

  function onPointerMove(e) {
    pointer.x = e.clientX;
    pointer.y = e.clientY;

    if (pointer.isDown) {
      const dx = e.clientX - pointer.downX;
      const dy = e.clientY - pointer.downY;
      if (Math.hypot(dx, dy) > CLICK_MAX_MOVE) pointer.moved = true;
    }

    if (drag) {
      moveDrag(e.clientX, e.clientY);
      return;
    }

    // 悬停检测节流
    const now = performance.now();
    if (now - lastHoverCheck < HOVER_THROTTLE) return;
    lastHoverCheck = now;
    if (pointer.isDown && pointer.moved) return;

    const hit = pick(e.clientX, e.clientY);
    const key = hit ? `${hit.deviceId}:${hit.partId}` : '';
    if (key === (hovered ? `${hovered.deviceId}:${hovered.partId}` : '')) {
      if (hovered) updateHighlight(hovered);
      return;
    }
    hovered = hit;
    updateHighlight(hit);
    setCursor(hit ? hit.cursor : 'default');
    report(MsgType.INTERACT_HOVER, {
      deviceId: hit?.deviceId ?? null,
      partId: hit?.partId ?? null
    });
  }

  function onPointerUp(e) {
    const wasDrag = !!drag;
    if (wasDrag) {
      endDrag();
      pointer.isDown = false;
      pointer.dragStarted = false;
      return;
    }

    const moved = pointer.moved;
    const dt = performance.now() - pointer.downTime;
    const wasDown = pointer.isDown;
    pointer.isDown = false;
    pointer.dragStarted = false;

    if (!wasDown || e.button !== 0) return;
    if (moved || dt > CLICK_MAX_TIME) return; // 视为拖拽视角，不算单击

    const hit = pick(e.clientX, e.clientY);
    if (!hit) return;

    const now = performance.now();
    const key = `${hit.deviceId}:${hit.partId}`;
    if (key === lastClickKey && now - lastClickTime < DOUBLE_CLICK_GAP) {
      report(MsgType.INTERACT_DOUBLE_CLICK, { deviceId: hit.deviceId, partId: hit.partId });
      lastClickTime = 0;
      lastClickKey = '';
      return;
    }
    lastClickTime = now;
    lastClickKey = key;
    report(MsgType.INTERACT_CLICK, { deviceId: hit.deviceId, partId: hit.partId });
  }

  function onPointerLeave() {
    if (drag) return;
    if (hovered) {
      hovered = null;
      updateHighlight(null);
      report(MsgType.INTERACT_HOVER, { deviceId: null, partId: null });
    }
    setCursor('default');
  }

  function onDblClick(e) {
    // 双击部件已由单击时序判定处理；这里只处理双击空白处 → 复位相机
    const hit = pick(e.clientX, e.clientY);
    if (hit) return;
    flyTo(new THREE.Vector3(0, 3.2, 7.5), new THREE.Vector3(0, 1.1, 0), 0.7);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape') {
      if (drag) endDrag();
      return;
    }
    // 数字键快速对焦设备（纯视角操作，不含业务）
    const n = Number(e.key);
    if (n >= 1 && n <= 9 && ctx?.kernel) {
      const ids = [...ctx.kernel.plugins.values()]
        .filter((r) => r.type === 'device')
        .map((r) => r.id)
        .sort();
      const id = ids[n - 1];
      if (id) handleCameraCommand({ type: MsgType.CAMERA_FOCUS, payload: { deviceId: id, viewpoint: 'front' } });
    }
  }
}
