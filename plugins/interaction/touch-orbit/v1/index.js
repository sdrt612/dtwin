/**
 * 交互插件：移动端触控（单指点击拾取 / 单指拖拽部件 / 双指平移缩放视角）
 *
 * 与 pc-orbit **同协议、同事件语义**，可热插拔切换：
 * 换 manifest 的 interaction.url 即可，3D 底座与设备插件零改动。
 *
 * ── 手势映射 ──────────────────────────────────────────────────────
 *   单指轻点        → interact.click（拾取可交互部件）
 *   单指双击        → interact.doubleClick
 *   单指按住拖拽    → 命中 drag 部件：interact.drag；否则：旋转视角
 *   双指捏合        → 缩放视角
 *   双指平移        → 平移视角
 *   长按 500ms      → interact.hover（触屏没有悬停，用长按替代）
 *
 * ── 边界 ──────────────────────────────────────────────────────────
 *   只把物理操作翻译成标准 interact.* 事件上报总线；
 *   不写任何业务规则，不直接调用设备方法。
 *   unmount() 注销全部 DOM 监听与 touch-action 样式，不留残留。
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  MsgType, DragPhase, Layers, findInteractiveAncestor, normalizeDrag
} from '@twin/sdk';

export const meta = {
  type: 'interaction',
  name: 'touch-orbit',
  version: '1.0.0',
  label: '移动端触控交互（单指拾取 / 双指视角）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  },
  capabilities: {
    inputs: ['touch'],
    events: [MsgType.INTERACT_CLICK, MsgType.INTERACT_DOUBLE_CLICK, MsgType.INTERACT_HOVER, MsgType.INTERACT_DRAG]
  }
};

// 手感参数
const TAP_MAX_MOVE = 12;      // px，超过则视为拖拽
const TAP_MAX_TIME = 400;     // ms
const DOUBLE_TAP_GAP = 320;   // ms
const LONG_PRESS_MS = 500;    // 长按触发 hover
const DRAG_PIXELS_PER_UNIT = 200;
const PINCH_MIN_DIST = 20;    // px，双指间距小于此值不处理

export function createPlugin() {
  let ctx = null;
  let controls = null;
  let highlight = null;

  const _ndc = new THREE.Vector2();
  const _ray = new THREE.Raycaster();
  const _v3 = new THREE.Vector3();
  const _q = new THREE.Quaternion();

  const listeners = [];
  let interactiveRoot = null;
  let prevTouchAction = '';
  let prevUserSelect = '';

  // 单指状态
  const pointer = {
    id: null, x: 0, y: 0, downX: 0, downY: 0,
    downTime: 0, moved: false, isDown: false
  };
  let lastTapTime = 0;
  let lastTapKey = '';
  let longPressTimer = null;
  let hovered = null;

  // 连续拖拽状态
  let drag = null;

  // 双指状态
  const gesture = {
    active: false,
    startDist: 0,
    startMid: { x: 0, y: 0 },
    startZoom: 1,
    startTarget: null
  };

  // 相机运镜（与 pc-orbit 一致，响应 camera.focus 指令）
  let fly = null;

  function addListener(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    listeners.push(() => target.removeEventListener(type, fn, opts));
  }

  // -------------------------------------------------------------------------
  // 拾取（与 pc-orbit 完全一致的逻辑，保证两个终端语义相同）
  // -------------------------------------------------------------------------
  function setNdc(clientX, clientY) {
    const rect = ctx.canvas.getBoundingClientRect();
    _ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    _ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  }

  function pick(clientX, clientY) {
    setNdc(clientX, clientY);
    _ray.setFromCamera(_ndc, ctx.camera);
    _ray.layers.set(Layers.INTERACTIVE);
    if (!interactiveRoot) return null;
    const hits = _ray.intersectObject(interactiveRoot, true);
    for (const h of hits) {
      // findInteractiveAncestor 返回 { node, deviceId, partId, drag, cursor }
      const info = findInteractiveAncestor(h.object);
      if (info) return { ...info, point: h.point };
    }
    return null;
  }

  /** 命中结果直接携带 deviceId / partId，无需再向上找 */
  function partInfo(hit) {
    if (!hit?.deviceId || !hit?.partId) return null;
    return { deviceId: hit.deviceId, partId: hit.partId };
  }

  function emit(type, info, extra = {}) {
    ctx.bus.publish({
      type,
      source: `interaction:${meta.name}`,
      target: 'logic',
      payload: { deviceId: info.deviceId, partId: info.partId, ...extra }
    });
  }

  // -------------------------------------------------------------------------
  // 高亮（触屏没有 hover，用点击后的短暂高亮给出反馈）
  // -------------------------------------------------------------------------
  function setHighlight(node) {
    if (highlight === node) return;
    clearHighlight();
    if (!node) return;
    highlight = node;
    node.traverse((o) => {
      if (o.isMesh && o.material?.emissive) {
        o.userData.__asmPrevEmissive = o.material.emissive.getHex();
        o.userData.__asmPrevIntensity = o.material.emissiveIntensity;
        o.material.emissive.setHex(0x2a5d9f);
        o.material.emissiveIntensity = 0.6;
      }
    });
  }

  function clearHighlight() {
    if (!highlight) return;
    highlight.traverse((o) => {
      if (o.isMesh && o.material?.emissive && o.userData.__asmPrevEmissive !== undefined) {
        o.material.emissive.setHex(o.userData.__asmPrevEmissive);
        o.material.emissiveIntensity = o.userData.__asmPrevIntensity ?? 1;
        delete o.userData.__asmPrevEmissive;
        delete o.userData.__asmPrevIntensity;
      }
    });
    highlight = null;
  }

  // -------------------------------------------------------------------------
  // 连续拖拽（单指）
  // -------------------------------------------------------------------------
  function startDrag(hit, clientX, clientY) {
    const constraint = hit.drag;
    if (!constraint) return false;
    const info = partInfo(hit);
    if (!info) return false;
    drag = {
      node: hit.node,
      info,
      constraint,
      startX: clientX,
      startY: clientY,
      startValue: constraint.range ? constraint.range[0] : 0,
      value: constraint.range ? constraint.range[0] : 0
    };
    controls.enabled = false;
    emit(MsgType.INTERACT_DRAG, info, {
      phase: DragPhase.START,
      value: normalizeDrag(drag.startValue, constraint.range),
      constraint: { mode: constraint.mode, axis: constraint.axis, range: constraint.range }
    });
    return true;
  }

  function moveDrag(clientX, clientY) {
    if (!drag) return;
    const d = drag.constraint;
    let delta;
    if (d.axis === 'y') delta = (drag.startY - clientY) / DRAG_PIXELS_PER_UNIT;
    else if (d.axis === 'x') delta = (clientX - drag.startX) / DRAG_PIXELS_PER_UNIT;
    else delta = (clientX - drag.startX) / DRAG_PIXELS_PER_UNIT; // rotate 走水平位移
    const span = (d.range?.[1] ?? 1) - (d.range?.[0] ?? 0);
    const value = Math.min(Math.max(drag.startValue + delta * span, d.range?.[0] ?? 0), d.range?.[1] ?? 1);
    drag.value = value;
    emit(MsgType.INTERACT_DRAG, drag.info, {
      phase: DragPhase.MOVE,
      value: normalizeDrag(value, d.range),
      constraint: { mode: d.mode, axis: d.axis, range: d.range }
    });
  }

  function endDrag() {
    if (!drag) return;
    const d = drag.constraint;
    emit(MsgType.INTERACT_DRAG, drag.info, {
      phase: DragPhase.END,
      value: normalizeDrag(drag.value, d.range),
      constraint: { mode: d.mode, axis: d.axis, range: d.range }
    });
    drag = null;
    controls.enabled = true;
  }

  // -------------------------------------------------------------------------
  // 双指手势（缩放 + 平移）
  // -------------------------------------------------------------------------
  function twoFingerInfo(touches) {
    const [a, b] = [touches[0], touches[1]];
    return {
      dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
      mid: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }
    };
  }

  function startGesture(touches) {
    const info = twoFingerInfo(touches);
    if (info.dist < PINCH_MIN_DIST) return;
    gesture.active = true;
    gesture.startDist = info.dist;
    gesture.startMid = info.mid;
    gesture.startZoom = cameraDistance();
    gesture.startTarget = controls.target.clone();
    // 双指开始时取消单指操作
    clearLongPress();
    if (drag) endDrag();
    pointer.isDown = false;
    controls.enabled = false;
  }

  function moveGesture(touches) {
    if (!gesture.active) return;
    const info = twoFingerInfo(touches);
    if (info.dist < PINCH_MIN_DIST) return;

    // 缩放：按捏合比例改变相机到 target 的距离
    const ratio = gesture.startDist / info.dist;
    const cur = cameraDistance();
    const want = gesture.startZoom * ratio;
    const dir = _v3.copy(ctx.camera.position).sub(controls.target).normalize();
    ctx.camera.position.copy(controls.target).addScaledVector(dir, want);

    // 平移：双指中点位移 → 沿相机右/上方向移动 target
    const dx = info.mid.x - gesture.startMid.x;
    const dy = info.mid.y - gesture.startMid.y;
    const right = new THREE.Vector3().setFromMatrixColumn(ctx.camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(ctx.camera.matrixWorld, 1);
    const scale = cur * 0.0016;
    controls.target.copy(gesture.startTarget)
      .addScaledVector(right, -dx * scale)
      .addScaledVector(up, dy * scale);
    ctx.camera.position.copy(controls.target).addScaledVector(dir, want);
    controls.update();
  }

  function endGesture() {
    gesture.active = false;
    controls.enabled = true;
  }

  function cameraDistance() {
    return ctx.camera.position.distanceTo(controls.target);
  }

  // -------------------------------------------------------------------------
  // 长按 → hover
  // -------------------------------------------------------------------------
  function clearLongPress() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  }

  function startLongPress(clientX, clientY) {
    clearLongPress();
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      if (!pointer.isDown || pointer.moved) return;
      const hit = pick(clientX, clientY);
      if (!hit) return;
      const info = partInfo(hit);
      if (!info) return;
      setHighlight(hit.node);
      hovered = hit.node;
      emit(MsgType.INTERACT_HOVER, info, { enter: true });
    }, LONG_PRESS_MS);
  }

  // -------------------------------------------------------------------------
  // 触屏事件
  // -------------------------------------------------------------------------
  function onTouchStart(e) {
    if (e.touches.length === 2) {
      startGesture(e.touches);
      return;
    }
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    pointer.id = t.identifier;
    pointer.isDown = true;
    pointer.moved = false;
    pointer.x = pointer.downX = t.clientX;
    pointer.y = pointer.downY = t.clientY;
    pointer.downTime = performance.now();

    const hit = pick(t.clientX, t.clientY);
    if (hit && startDrag(hit, t.clientX, t.clientY)) {
      // 已进入部件拖拽
      return;
    }
    startLongPress(t.clientX, t.clientY);
  }

  function onTouchMove(e) {
    if (e.touches.length >= 2) {
      moveGesture(e.touches);
      e.preventDefault();
      return;
    }
    if (!pointer.isDown || drag) {
      if (drag) {
        const t = e.touches[0];
        if (t) { moveDrag(t.clientX, t.clientY); e.preventDefault(); }
      }
      return;
    }
    const t = e.touches[0];
    if (!t) return;
    pointer.x = t.clientX;
    pointer.y = t.clientY;
    if (Math.hypot(t.clientX - pointer.downX, t.clientY - pointer.downY) > TAP_MAX_MOVE) {
      pointer.moved = true;
      clearLongPress();
    }
  }

  function onTouchEnd(e) {
    if (gesture.active && e.touches.length < 2) { endGesture(); return; }
    if (drag) { endDrag(); pointer.isDown = false; return; }
    if (!pointer.isDown) return;
    pointer.isDown = false;
    clearLongPress();

    const elapsed = performance.now() - pointer.downTime;
    if (pointer.moved || elapsed > TAP_MAX_TIME) return;

    const hit = pick(pointer.x, pointer.y);
    if (!hit) { setHighlight(null); return; }
    const info = partInfo(hit);
    if (!info) return;

    const key = `${info.deviceId}:${info.partId}`;
    const now = performance.now();
    setHighlight(hit.node);
    if (now - lastTapTime < DOUBLE_TAP_GAP && lastTapKey === key) {
      emit(MsgType.INTERACT_DOUBLE_CLICK, info);
      lastTapTime = 0;
      lastTapKey = '';
    } else {
      emit(MsgType.INTERACT_CLICK, info);
      lastTapTime = now;
      lastTapKey = key;
    }
  }

  function onTouchCancel() {
    clearLongPress();
    if (drag) endDrag();
    if (gesture.active) endGesture();
    pointer.isDown = false;
  }

  // -------------------------------------------------------------------------
  // 相机运镜（响应 camera.focus 指令，与 pc-orbit 一致）
  // -------------------------------------------------------------------------
  function focusCamera(cmd) {
    const p = cmd.payload || {};
    const rec = ctx.kernel?.plugins?.get(`device:${p.deviceId}`);
    const vp = rec?.meta?.viewpoints?.[p.viewpoint];
    if (!vp) return;
    const base = rec.group;
    base.updateWorldMatrix(true, false);
    const pos = new THREE.Vector3().fromArray(vp.position).applyMatrix4(base.matrixWorld);
    const tgt = new THREE.Vector3().fromArray(vp.target || [0, 0, 0]).applyMatrix4(base.matrixWorld);
    fly = {
      fromPos: ctx.camera.position.clone(),
      toPos: pos,
      fromTgt: controls.target.clone(),
      toTgt: tgt,
      t: 0,
      dur: Math.max(0.05, p.duration ?? 0.8)
    };
  }

  function updateFly(dt) {
    if (!fly) return;
    fly.t = Math.min(fly.t + dt / fly.dur, 1);
    const k = fly.t * fly.t * (3 - 2 * fly.t);
    ctx.camera.position.lerpVectors(fly.fromPos, fly.toPos, k);
    controls.target.lerpVectors(fly.fromTgt, fly.toTgt, k);
    controls.update();
    if (fly.t >= 1) fly = null;
  }

  // -------------------------------------------------------------------------
  // 插件接口
  // -------------------------------------------------------------------------
  return {
    async mount(_ctx) {
      ctx = _ctx;

      interactiveRoot = ctx.kernel?.root || ctx.scene;
      controls = new OrbitControls(ctx.camera, ctx.canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.12;
      controls.maxPolarAngle = Math.PI / 2 - 0.02;
      controls.minDistance = 0.6;
      controls.maxDistance = 60;
      // 单指交给本插件处理（旋转/拾取），双指由本插件接管缩放平移
      controls.touches = { ONE: null, TWO: null };
      controls.enablePan = false;
      controls.enableZoom = false;

      // 触屏必须禁用浏览器默认手势，否则会滚动/缩放页面
      prevTouchAction = ctx.canvas.style.touchAction;
      prevUserSelect = ctx.canvas.style.userSelect;
      ctx.canvas.style.touchAction = 'none';
      ctx.canvas.style.userSelect = 'none';

      const opts = { passive: false };
      addListener(ctx.canvas, 'touchstart', onTouchStart, opts);
      addListener(ctx.canvas, 'touchmove', onTouchMove, opts);
      addListener(ctx.canvas, 'touchend', onTouchEnd, opts);
      addListener(ctx.canvas, 'touchcancel', onTouchCancel, opts);

      ctx.log('info', `触控交互就绪（单指拾取 / 双指视角 / 长按 hover）`);
    },

    update(dt) {
      updateFly(dt);
    },

    onCommand(cmd) {
      if (cmd.type === MsgType.CAMERA_FOCUS) focusCamera(cmd);
    },

    unmount() {
      clearLongPress();
      clearHighlight();
      if (drag) { drag = null; }
      for (const off of listeners) off();
      listeners.length = 0;

      // 还原 canvas 样式，不留残留
      if (ctx?.canvas) {
        ctx.canvas.style.touchAction = prevTouchAction;
        ctx.canvas.style.userSelect = prevUserSelect;
      }
      try { controls?.dispose(); } catch (e) { /* noop */ }

      controls = null;
      highlight = null;
      hovered = null;
      drag = null;
      fly = null;
      interactiveRoot = null;
      ctx = null;
    }
  };
}
