/**
 * Twin Studio — 2D 无限画布 Flow 编辑器
 *
 * 职责：
 *   1. 自动读取 manifest 与各插件 meta.capabilities，生成带类型校验端口的节点
 *   2. 拖拽连线 + 端口兼容性校验
 *   3. 导出 flow.json
 *   4. 热发布到逻辑服务（3D 底座无需重启）
 *   5. 作为只读旁路客户端订阅 logic.trace，实时高亮执行路径
 *
 * 编排层红线：动作节点只能引用插件声明的 actions / states / viewpoints，
 * 不暴露任何底层 3D 操作（Mesh 旋转角、材质 RGB 等）。
 */

const params = new URLSearchParams(location.search);
const LOGIC_HTTP = params.get('logic') || 'http://127.0.0.1:38908';
const LOGIC_WS = params.get('ws') || LOGIC_HTTP.replace(/^http/, 'ws') + '/ws';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// 节点规格（与服务端 flow-engine.mjs 的 NODE_SPECS 保持一致）
// ---------------------------------------------------------------------------
const NODE_SPECS = {
  deviceEvent: { category: 'trigger', label: '设备事件', outputs: ['out'], desc: '监听部件 click / drag' },
  onStart: { category: 'trigger', label: '流程启动', outputs: ['out'], desc: '流程加载时触发一次' },
  condition: { category: 'logic', label: '条件判断', inputs: ['in'], outputs: ['true', 'false'], desc: '比较设备状态' },
  gate: { category: 'logic', label: '逻辑门', inputs: ['a', 'b'], outputs: ['out'], desc: 'AND / OR / NOT' },
  delay: { category: 'logic', label: '延时器', inputs: ['in'], outputs: ['out'], desc: '延迟指定毫秒' },
  setVar: { category: 'logic', label: '状态变量', inputs: ['in'], outputs: ['out'], desc: '流程内部变量' },
  deviceAction: { category: 'action', label: '设备动作', inputs: ['in'], outputs: ['done'], desc: '调用设备声明的动作' },
  connectorAction: { category: 'action', label: '连线动作', inputs: ['in'], outputs: ['done'], desc: '调用连线声明的动作' },
  sceneAction: { category: 'action', label: '场景动作', inputs: ['in'], outputs: ['done'], desc: '调用场景声明的动作' },
  cameraFocus: { category: 'action', label: '视角对焦', inputs: ['in'], outputs: ['done'], desc: '切到设备声明的视角' }
};

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const state = {
  flow: { name: '未命名流程', version: '1.0.0', nodes: [], edges: [] },
  caps: { devices: {}, connectors: {}, scenes: {} },
  selected: null,       // { kind: 'node'|'edge', id }
  view: { x: 0, y: 0, k: 1 },
  traceOn: true,
  ws: null,
  connecting: null,     // { nodeId, port, isOutput, startX, startY }
  idSeq: 0
};

const nextId = (prefix) => `${prefix}_${Date.now().toString(36)}_${(state.idSeq++).toString(36)}`;

// ---------------------------------------------------------------------------
// 节点库
// ---------------------------------------------------------------------------
function buildPalette() {
  const groups = { trigger: $('palette-triggers'), logic: $('palette-logic'), action: $('palette-actions') };
  for (const g of Object.values(groups)) g.innerHTML = '';

  for (const [type, spec] of Object.entries(NODE_SPECS)) {
    const el = document.createElement('div');
    el.className = `palette__item palette__item--${spec.category}`;
    el.innerHTML = `${escapeHtml(spec.label)}<small>${escapeHtml(spec.desc)}</small>`;
    el.draggable = true;
    el.ondragstart = (e) => e.dataTransfer.setData('twin/nodeType', type);
    el.onclick = () => addNode(type, 200 + Math.random() * 200, 120 + Math.random() * 200);
    groups[spec.category].appendChild(el);
  }

  // 从能力清单自动生成的实例化节点（这是「自动读取 meta 生成节点」的关键）
  for (const [devId, meta] of Object.entries(state.caps.devices || {})) {
    for (const part of meta.capabilities?.parts || []) {
      for (const ev of part.events || ['click']) {
        const el = document.createElement('div');
        el.className = 'palette__item palette__item--trigger';
        el.innerHTML = `${escapeHtml(devId)} · ${escapeHtml(part.label || part.id)}<small>${escapeHtml(ev)} 事件</small>`;
        el.draggable = true;
        el.ondragstart = (e) => e.dataTransfer.setData('twin/nodeType', 'deviceEvent');
        el.ondragstart = (e) => {
          e.dataTransfer.setData('twin/nodeType', 'deviceEvent');
          e.dataTransfer.setData('twin/preset', JSON.stringify({ deviceId: devId, partId: part.id, event: ev }));
        };
        el.onclick = () => addNode('deviceEvent', 120 + Math.random() * 300, 100 + Math.random() * 300, {
          deviceId: devId, partId: part.id, event: ev
        });
        groups.trigger.appendChild(el);
      }
    }
  }
  for (const [devId, meta] of Object.entries(state.caps.devices || {})) {
    for (const a of meta.capabilities?.actions || []) {
      const el = document.createElement('div');
      el.className = 'palette__item palette__item--action';
      el.innerHTML = `${escapeHtml(devId)} · ${escapeHtml(a.label || a.id)}<small>action: ${escapeHtml(a.id)}</small>`;
      el.onclick = () => addNode('deviceAction', 400 + Math.random() * 400, 100 + Math.random() * 400, {
        deviceId: devId, action: a.id, params: defaultParams(a.params)
      });
      groups.action.appendChild(el);
    }
  }
  for (const [connId, meta] of Object.entries(state.caps.connectors || {})) {
    for (const a of meta.capabilities?.actions || []) {
      const el = document.createElement('div');
      el.className = 'palette__item palette__item--action';
      el.innerHTML = `${escapeHtml(connId)} · ${escapeHtml(a.label || a.id)}<small>connector action</small>`;
      el.onclick = () => addNode('connectorAction', 400 + Math.random() * 400, 300 + Math.random() * 300, {
        connectorId: connId, action: a.id, params: defaultParams(a.params)
      });
      groups.action.appendChild(el);
    }
  }
  for (const [sceneId, meta] of Object.entries(state.caps.scenes || {})) {
    for (const a of meta.capabilities?.actions || []) {
      const el = document.createElement('div');
      el.className = 'palette__item palette__item--action';
      el.innerHTML = `${escapeHtml(sceneId)} · ${escapeHtml(a.label || a.id)}<small>scene action</small>`;
      el.onclick = () => addNode('sceneAction', 400 + Math.random() * 400, 500 + Math.random() * 300, {
        sceneId, action: a.id, params: defaultParams(a.params)
      });
      groups.action.appendChild(el);
    }
  }
}

function defaultParams(spec = {}) {
  const out = {};
  for (const [k, v] of Object.entries(spec)) {
    if (v.type === 'enum') out[k] = v.values?.[0];
    else if (v.type === 'boolean') out[k] = v.default ?? false;
    else if (v.type === 'number') out[k] = v.default ?? 0;
    else out[k] = v.default ?? '';
  }
  return out;
}

// ---------------------------------------------------------------------------
// 节点增删改
// ---------------------------------------------------------------------------
function addNode(type, x, y, config = null) {
  const spec = NODE_SPECS[type];
  if (!spec) return null;
  const node = {
    id: nextId(type),
    type,
    label: spec.label,
    position: [Math.round(x), Math.round(y)],
    config: config || defaultConfigFor(type)
  };
  state.flow.nodes.push(node);
  render();
  select({ kind: 'node', id: node.id });
  return node;
}

function defaultConfigFor(type) {
  const devIds = Object.keys(state.caps.devices || {});
  const connIds = Object.keys(state.caps.connectors || {});
  const sceneIds = Object.keys(state.caps.scenes || {});
  const firstDev = devIds[0] || '';
  switch (type) {
    case 'deviceEvent': {
      const meta = state.caps.devices?.[firstDev];
      const part = meta?.capabilities?.parts?.[0];
      return { deviceId: firstDev, partId: part?.id || '', event: part?.events?.[0] || 'click' };
    }
    case 'onStart': return {};
    case 'condition': {
      const meta = state.caps.devices?.[firstDev];
      const st = Object.keys(meta?.capabilities?.states || {})[0] || '';
      return { deviceId: firstDev, state: st, op: 'eq', value: true };
    }
    case 'gate': return { op: 'and' };
    case 'delay': return { ms: 500 };
    case 'setVar': return { name: 'flag', value: true, mode: 'set' };
    case 'deviceAction': {
      const meta = state.caps.devices?.[firstDev];
      const a = meta?.capabilities?.actions?.[0];
      return { deviceId: firstDev, action: a?.id || '', params: defaultParams(a?.params) };
    }
    case 'connectorAction': {
      const meta = state.caps.connectors?.[connIds[0]];
      const a = meta?.capabilities?.actions?.[0];
      return { connectorId: connIds[0] || '', action: a?.id || 'setFlow', params: defaultParams(a?.params) };
    }
    case 'sceneAction': {
      const meta = state.caps.scenes?.[sceneIds[0]];
      const a = meta?.capabilities?.actions?.[0];
      return { sceneId: sceneIds[0] || '', action: a?.id || '', params: defaultParams(a?.params) };
    }
    case 'cameraFocus': {
      const meta = state.caps.devices?.[firstDev];
      return { deviceId: firstDev, viewpoint: Object.keys(meta?.viewpoints || {})[0] || 'front', duration: 0.8 };
    }
    default: return {};
  }
}

function removeNode(id) {
  state.flow.nodes = state.flow.nodes.filter((n) => n.id !== id);
  state.flow.edges = state.flow.edges.filter((e) => {
    const [f] = String(e.from).split(':');
    const [t] = String(e.to).split(':');
    return f !== id && t !== id;
  });
  if (state.selected?.id === id) state.selected = null;
  render();
}

function addEdge(from, to) {
  // 去重
  if (state.flow.edges.some((e) => e.from === from && e.to === to)) return false;
  const err = checkEdge(from, to);
  if (err) {
    setStatus(`❌ 连线不合法：${err}`);
    return false;
  }
  state.flow.edges.push({ id: nextId('e'), from, to });
  render();
  return true;
}

function removeEdge(id) {
  state.flow.edges = state.flow.edges.filter((e) => e.id !== id);
  if (state.selected?.id === id) state.selected = null;
  render();
}

// ---------------------------------------------------------------------------
// 端口兼容性校验（本地预检，服务端还会再校验一次）
// ---------------------------------------------------------------------------
function checkEdge(from, to) {
  const [fromId, fromPort = 'out'] = String(from).split(':');
  const [toId, toPort = 'in'] = String(to).split(':');
  const src = state.flow.nodes.find((n) => n.id === fromId);
  const dst = state.flow.nodes.find((n) => n.id === toId);
  if (!src) return `源节点不存在：${fromId}`;
  if (!dst) return `目标节点不存在：${toId}`;
  if (fromId === toId) return '不能连到自己';
  const ss = NODE_SPECS[src.type];
  const ds = NODE_SPECS[dst.type];
  if (!ss.outputs?.includes(fromPort)) return `${src.label} 无输出口「${fromPort}」`;
  if (!ds.inputs?.includes(toPort)) return `${dst.label} 无输入口「${toPort}」`;
  if (ds.category === 'trigger') return '触发节点不接受输入';
  return null;
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------
function render() {
  renderNodes();
  renderEdges();
  renderInspector();
  applyView();
}

function renderNodes() {
  const wrap = $('nodes');
  wrap.innerHTML = '';
  for (const n of state.flow.nodes) {
    const spec = NODE_SPECS[n.type];
    const el = document.createElement('div');
    el.className = `node node--${spec.category}${state.selected?.kind === 'node' && state.selected.id === n.id ? ' is-selected' : ''}`;
    el.style.left = `${n.position[0]}px`;
    el.style.top = `${n.position[1]}px`;
    el.dataset.nodeId = n.id;

    el.innerHTML = `
      <div class="node__head">
        <span class="node__type">${escapeHtml(n.type)}</span>
        <span class="node__title" title="${escapeHtml(n.label)}">${escapeHtml(n.label)}</span>
        <button class="node__del" title="删除节点">×</button>
      </div>
      <div class="node__body">${describeConfig(n)}</div>
      <div class="node__ports">
        <div class="node__ports-col">
          ${(spec.inputs || []).map((p) => `
            <div class="port port--in"><span class="port__dot" data-node="${n.id}" data-port="${p}" data-dir="in"></span><span>${p}</span></div>
          `).join('')}
        </div>
        <div class="node__ports-col">
          ${(spec.outputs || []).map((p) => `
            <div class="port port--out"><span>${p}</span><span class="port__dot port__dot--${p === 'true' ? 'true' : p === 'false' ? 'false' : ''}" data-node="${n.id}" data-port="${p}" data-dir="out"></span></div>
          `).join('')}
        </div>
      </div>`;

    // 拖拽移动
    el.onmousedown = (e) => {
      if (e.target.closest('.port__dot') || e.target.closest('.node__del')) return;
      e.stopPropagation();
      select({ kind: 'node', id: n.id });
      const startX = e.clientX;
      const startY = e.clientY;
      const orig = [...n.position];
      const onMove = (mv) => {
        n.position[0] = Math.round(orig[0] + (mv.clientX - startX) / state.view.k);
        n.position[1] = Math.round(orig[1] + (mv.clientY - startY) / state.view.k);
        el.style.left = `${n.position[0]}px`;
        el.style.top = `${n.position[1]}px`;
        renderEdges();
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    };

    el.querySelector('.node__del').onclick = (e) => {
      e.stopPropagation();
      removeNode(n.id);
    };

    // 端口连线
    el.querySelectorAll('.port__dot').forEach((dot) => {
      dot.onmousedown = (e) => {
        e.stopPropagation();
        e.preventDefault();
        startConnect(dot, e);
      };
    });

    wrap.appendChild(el);
  }
}

function describeConfig(n) {
  const c = n.config || {};
  const b = (s) => `<b>${escapeHtml(String(s))}</b>`;
  switch (n.type) {
    case 'deviceEvent': return `${b(c.deviceId)} · ${b(c.partId)}<br>事件 ${b(c.event || 'click')}`;
    case 'onStart': return '流程加载时触发一次';
    case 'condition': return `${b(c.deviceId)}.${b(c.state)}<br>${b(c.op)} ${b(JSON.stringify(c.value))}`;
    case 'gate': return `op = ${b(c.op)}`;
    case 'delay': return `延时 ${b(c.ms)} ms`;
    case 'setVar': return `${b(c.name)} ${b(c.mode || 'set')} ${b(JSON.stringify(c.value))}`;
    case 'deviceAction': return `${b(c.deviceId)} → ${b(c.action)}<br>${escapeHtml(JSON.stringify(c.params || {}))}`;
    case 'connectorAction': return `${b(c.connectorId)} → ${b(c.action)}<br>${escapeHtml(JSON.stringify(c.params || {}))}`;
    case 'sceneAction': return `${b(c.sceneId)} → ${b(c.action)}<br>${escapeHtml(JSON.stringify(c.params || {}))}`;
    case 'cameraFocus': return `${b(c.deviceId)} → ${b(c.viewpoint)}`;
    default: return escapeHtml(JSON.stringify(c));
  }
}

/**
 * 计算端口在画布局部坐标系中的中心点。
 * 注意：#edges 这个 SVG 位于 #canvas 内，会跟着 #canvas 的 transform 一起缩放平移，
 * 所以必须把屏幕坐标换算回「未变换的画布局部坐标」，否则连线会飞出画布。
 */
function nodePortCenter(nodeId, port, dir) {
  const dot = document.querySelector(`.port__dot[data-node="${nodeId}"][data-port="${port}"][data-dir="${dir}"]`);
  if (!dot) return null;
  const r = dot.getBoundingClientRect();
  const wrapRect = $('canvas-wrap').getBoundingClientRect();
  return {
    x: (r.left + r.width / 2 - wrapRect.left - state.view.x) / state.view.k,
    y: (r.top + r.height / 2 - wrapRect.top - state.view.y) / state.view.k
  };
}

function renderEdges() {
  const svg = $('edges');
  svg.innerHTML = '';
  for (const e of state.flow.edges) {
    const [fromId, fromPort = 'out'] = String(e.from).split(':');
    const [toId, toPort = 'in'] = String(e.to).split(':');
    const a = nodePortCenter(fromId, fromPort, 'out');
    const b = nodePortCenter(toId, toPort, 'in');
    if (!a || !b) continue;

    const dx = Math.max(Math.abs(b.x - a.x) * 0.5, 40);
    const d = `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', `edge${state.selected?.kind === 'edge' && state.selected.id === e.id ? ' is-selected' : ''}`);
    path.dataset.edgeId = e.id;
    path.onclick = (ev) => {
      ev.stopPropagation();
      select({ kind: 'edge', id: e.id });
    };
    svg.appendChild(path);
  }
}

// ---------------------------------------------------------------------------
// 连线交互
// ---------------------------------------------------------------------------
function startConnect(dot, e) {
  const nodeId = dot.dataset.node;
  const port = dot.dataset.port;
  const dir = dot.dataset.dir;
  state.connecting = { nodeId, port, dir, x: e.clientX, y: e.clientY };

  // 高亮兼容端口
  document.querySelectorAll('.port__dot').forEach((d) => {
    const dDir = d.dataset.dir;
    if (dDir === dir) return;
    const from = dir === 'out' ? `${nodeId}:${port}` : `${d.dataset.node}:${d.dataset.port}`;
    const to = dir === 'out' ? `${d.dataset.node}:${d.dataset.port}` : `${nodeId}:${port}`;
    const err = checkEdge(from, to);
    d.classList.toggle('is-compatible', !err);
    d.classList.toggle('is-incompatible', !!err);
  });

  const temp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  temp.setAttribute('class', 'edge');
  temp.style.pointerEvents = 'none';
  $('edges').appendChild(temp);

  const start = nodePortCenter(nodeId, port, dir);

  const onMove = (mv) => {
    const wrapRect = $('canvas-wrap').getBoundingClientRect();
    const cx = (mv.clientX - wrapRect.left - state.view.x) / state.view.k;
    const cy = (mv.clientY - wrapRect.top - state.view.y) / state.view.k;
    if (!start) return;
    const dx = Math.max(Math.abs(cx - start.x) * 0.5, 40);
    const d = dir === 'out'
      ? `M ${start.x} ${start.y} C ${start.x + dx} ${start.y}, ${cx - dx} ${cy}, ${cx} ${cy}`
      : `M ${cx} ${cy} C ${cx + dx} ${cy}, ${start.x - dx} ${start.y}, ${start.x} ${start.y}`;
    temp.setAttribute('d', d);
  };

  const onUp = (up) => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    temp.remove();
    document.querySelectorAll('.port__dot').forEach((d) => {
      d.classList.remove('is-compatible', 'is-incompatible');
    });
    const target = up.target.closest?.('.port__dot');
    if (target && target.dataset.dir !== dir) {
      const from = dir === 'out' ? `${nodeId}:${port}` : `${target.dataset.node}:${target.dataset.port}`;
      const to = dir === 'out' ? `${target.dataset.node}:${target.dataset.port}` : `${nodeId}:${port}`;
      addEdge(from, to);
    }
    state.connecting = null;
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

// ---------------------------------------------------------------------------
// 属性面板
// ---------------------------------------------------------------------------
function select(sel) {
  state.selected = sel;
  render();
}

function renderInspector() {
  const body = $('insp-body');
  if (!state.selected || state.selected.kind !== 'node') {
    body.innerHTML = state.selected?.kind === 'edge'
      ? `<div class="insp__empty">连线 <b>${escapeHtml(state.selected.id)}</b><br>${escapeHtml(state.flow.edges.find((e) => e.id === state.selected.id)?.from || '')} → ${escapeHtml(state.flow.edges.find((e) => e.id === state.selected.id)?.to || '')}</div>`
      : '<div class="insp__empty">选中一个节点以编辑属性</div>';
    return;
  }

  const n = state.flow.nodes.find((x) => x.id === state.selected.id);
  if (!n) { body.innerHTML = '<div class="insp__empty">节点已删除</div>'; return; }
  const c = n.config || {};

  let html = `
    <div class="field">
      <label>节点 id（只读）</label>
      <input type="text" value="${escapeHtml(n.id)}" readonly />
    </div>
    <div class="field">
      <label>显示名称</label>
      <input type="text" data-key="label" value="${escapeHtml(n.label)}" />
    </div>`;

  const devIds = Object.keys(state.caps.devices || {});
  const connIds = Object.keys(state.caps.connectors || {});
  const sceneIds = Object.keys(state.caps.scenes || {});

  const selectField = (key, label, options, cur, hint = '') => `
    <div class="field">
      <label>${label}</label>
      <select data-key="${key}">
        ${options.map((o) => `<option value="${escapeHtml(o)}"${o === cur ? ' selected' : ''}>${escapeHtml(o)}</option>`).join('')}
      </select>
      ${hint ? `<div class="field__hint">${hint}</div>` : ''}
    </div>`;

  switch (n.type) {
    case 'deviceEvent': {
      const meta = state.caps.devices?.[c.deviceId];
      const parts = meta?.capabilities?.parts || [];
      const curPart = parts.find((p) => p.id === c.partId);
      html += selectField('deviceId', '设备', devIds, c.deviceId);
      html += selectField('partId', '部件（仅声明过的）', parts.map((p) => p.id), c.partId);
      html += selectField('event', '事件', curPart?.events || ['click'], c.event || 'click');
      break;
    }
    case 'condition': {
      const meta = state.caps.devices?.[c.deviceId];
      const states = Object.keys(meta?.capabilities?.states || {});
      html += selectField('deviceId', '设备', devIds, c.deviceId);
      html += selectField('state', '状态（仅声明过的）', states, c.state);
      html += selectField('op', '比较', ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'], c.op);
      html += `<div class="field"><label>比较值（JSON）</label><input type="text" data-key="value" value='${escapeHtml(JSON.stringify(c.value))}' /></div>`;
      break;
    }
    case 'gate':
      html += selectField('op', '逻辑门', ['and', 'or', 'not'], c.op, 'NOT 收到信号即阻断下游');
      break;
    case 'delay':
      html += `<div class="field"><label>延时（毫秒）</label><input type="number" data-key="ms" value="${c.ms}" min="0" step="50" /></div>`;
      break;
    case 'setVar':
      html += `<div class="field"><label>变量名</label><input type="text" data-key="name" value="${escapeHtml(c.name)}" /></div>`;
      html += selectField('mode', '模式', ['set', 'inc', 'toggle'], c.mode || 'set');
      html += `<div class="field"><label>值（JSON）</label><input type="text" data-key="value" value='${escapeHtml(JSON.stringify(c.value))}' /></div>`;
      break;
    case 'deviceAction': {
      const meta = state.caps.devices?.[c.deviceId];
      const actions = meta?.capabilities?.actions || [];
      const curAction = actions.find((a) => a.id === c.action);
      html += selectField('deviceId', '设备', devIds, c.deviceId);
      html += selectField('action', '动作（仅声明过的）', actions.map((a) => a.id), c.action, '不暴露任何底层 3D 操作');
      html += `<div class="field"><label>参数（JSON）</label><textarea data-key="params">${escapeHtml(JSON.stringify(c.params || {}, null, 2))}</textarea>
        <div class="field__hint">可用参数：${escapeHtml(Object.entries(curAction?.params || {}).map(([k, v]) => `${k}:${v.type}`).join(' ') || '无')}</div></div>`;
      html += `<div class="field"><label><input type="checkbox" data-key="instant" ${c.instant ? 'checked' : ''} /> instant（跳过过渡动画）</label></div>`;
      break;
    }
    case 'connectorAction': {
      const meta = state.caps.connectors?.[c.connectorId];
      const actions = meta?.capabilities?.actions || [];
      html += selectField('connectorId', '连线', connIds, c.connectorId);
      html += selectField('action', '动作（仅声明过的）', actions.map((a) => a.id), c.action);
      html += `<div class="field"><label>参数（JSON）</label><textarea data-key="params">${escapeHtml(JSON.stringify(c.params || {}, null, 2))}</textarea></div>`;
      html += `<div class="field"><label><input type="checkbox" data-key="instant" ${c.instant ? 'checked' : ''} /> instant</label></div>`;
      break;
    }
    case 'sceneAction': {
      const meta = state.caps.scenes?.[c.sceneId];
      const actions = meta?.capabilities?.actions || [];
      html += selectField('sceneId', '场景', sceneIds, c.sceneId);
      html += selectField('action', '动作（仅声明过的）', actions.map((a) => a.id), c.action);
      html += `<div class="field"><label>参数（JSON）</label><textarea data-key="params">${escapeHtml(JSON.stringify(c.params || {}, null, 2))}</textarea></div>`;
      html += `<div class="field"><label><input type="checkbox" data-key="instant" ${c.instant ? 'checked' : ''} /> instant</label></div>`;
      break;
    }
    case 'cameraFocus': {
      const meta = state.caps.devices?.[c.deviceId];
      const vps = Object.keys(meta?.viewpoints || {});
      html += selectField('deviceId', '设备', devIds, c.deviceId);
      html += selectField('viewpoint', '视角（仅声明过的）', vps, c.viewpoint, '防止穿模：只能选插件声明的视角锚点');
      html += `<div class="field"><label>运镜时长（秒）</label><input type="number" data-key="duration" value="${c.duration ?? 0.8}" min="0" step="0.1" /></div>`;
      break;
    }
    default:
      break;
  }

  body.innerHTML = html;

  body.querySelectorAll('[data-key]').forEach((input) => {
    const key = input.dataset.key;
    const handler = () => {
      if (key === 'label') { n.label = input.value; render(); return; }
      let v;
      if (input.type === 'checkbox') v = input.checked;
      else if (key === 'params' || key === 'value') {
        try { v = JSON.parse(input.value); }
        catch (e) { input.style.borderColor = 'var(--err)'; return; }
        input.style.borderColor = '';
      } else if (key === 'ms' || key === 'duration') v = Number(input.value);
      else v = input.value;
      n.config = n.config || {};
      n.config[key] = v;
      // 换设备/动作后重置依赖项
      if (key === 'deviceId' || key === 'connectorId' || key === 'sceneId') {
        n.config = { ...defaultConfigFor(n.type), ...{ [key]: v } };
        render();
        return;
      }
      renderNodes();
      renderEdges();
    };
    input.onchange = handler;
    if (input.tagName === 'INPUT' && input.type !== 'checkbox') input.oninput = handler;
  });
}

// ---------------------------------------------------------------------------
// 视图（平移 / 缩放）
// ---------------------------------------------------------------------------
function applyView() {
  const { x, y, k } = state.view;
  $('canvas').style.transform = `translate(${x}px, ${y}px) scale(${k})`;
}

function fitView() {
  if (state.flow.nodes.length === 0) { state.view = { x: 40, y: 40, k: 1 }; applyView(); return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of state.flow.nodes) {
    minX = Math.min(minX, n.position[0]);
    minY = Math.min(minY, n.position[1]);
    maxX = Math.max(maxX, n.position[0] + 220);
    maxY = Math.max(maxY, n.position[1] + 130);
  }
  const wrap = $('canvas-wrap').getBoundingClientRect();
  const pad = 50;
  const k = Math.min(
    (wrap.width - pad * 2) / (maxX - minX),
    (wrap.height - pad * 2) / (maxY - minY),
    1.2
  );
  // 缩放太小时节点文字不可读：限制下限，并从左上角开始排布（而非居中），
  // 这样超宽流程图会从起点开始显示，用户可横向平移浏览。
  const kk = Math.max(k, 0.55);
  state.view = {
    k: kk,
    x: k < 0.55 ? pad - minX * kk : (wrap.width - (maxX - minX) * kk) / 2 - minX * kk,
    y: k < 0.55 ? pad - minY * kk : (wrap.height - (maxY - minY) * kk) / 2 - minY * kk
  };
  applyView();
  renderEdges();
}

// ---------------------------------------------------------------------------
// 服务端交互：校验 / 导出 / 热发布 / trace
// ---------------------------------------------------------------------------
async function loadFromServer() {
  try {
    const r = await fetch(`${LOGIC_HTTP}/flow`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.caps && Object.keys(data.caps.devices || {}).length) {
      state.caps = data.caps;
    }
    if (data.flow?.nodes?.length) {
      state.flow = data.flow;
      // 归一化 position
      for (const n of state.flow.nodes) {
        if (!Array.isArray(n.position)) n.position = [100 + Math.random() * 600, 100 + Math.random() * 300];
      }
    }
    buildPalette();
    render();
    fitView();
    showValidation(data.validation);
    setStatus(`✅ 已加载流程「${state.flow.name}」：${state.flow.nodes.length} 节点 / ${state.flow.edges.length} 连线（flowVersion ${data.flowVersion}）`);
  } catch (e) {
    setStatus(`⚠️ 无法连接逻辑服务（${e.message}），可离线编辑后手动导出`);
    buildPalette();
    render();
  }
}

async function validateOnServer() {
  try {
    const r = await fetch(`${LOGIC_HTTP}/reload`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(state.flow)
    });
    const data = await r.json();
    if (data.ok) {
      showValidation({ ok: true, errors: [], warnings: data.warnings || [] });
      setStatus(`✅ 校验通过并已生效（flowVersion ${data.flowVersion}）`);
    } else {
      showValidation({ ok: false, errors: data.errors || [], warnings: data.warnings || [] });
      setStatus(`❌ 校验未通过：${(data.errors || [])[0] || ''}`);
    }
    return data;
  } catch (e) {
    setStatus(`❌ 校验请求失败：${e.message}`);
    return { ok: false, errors: [e.message] };
  }
}

function showValidation(v) {
  const el = $('insp-validation');
  if (!v) { el.innerHTML = '<div class="insp__empty">未校验</div>'; return; }
  const rows = [];
  for (const e of v.errors || []) rows.push(`<div class="v-err">❌ ${escapeHtml(e)}</div>`);
  for (const w of v.warnings || []) rows.push(`<div class="v-warn">⚠️ ${escapeHtml(w)}</div>`);
  if (rows.length === 0) rows.push('<div class="v-ok">✅ 图谱合法，未发现红线违规</div>');
  el.innerHTML = rows.join('');
}

function exportFlow() {
  const blob = new Blob([JSON.stringify(state.flow, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.flow.name || 'flow'}.flow.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus('✅ 已导出 flow.json');
}

async function publish() {
  setStatus('⏳ 热发布中…');
  const r = await validateOnServer();
  if (r.ok) {
    setStatus(`✅ 已热发布：3D 底座无需重启，新流程立即生效（flowVersion ${r.flowVersion}）`);
  }
  return r;
}

// ---------------------------------------------------------------------------
// 旁路追踪：订阅 logic.trace 实时高亮
// ---------------------------------------------------------------------------
function connectTrace() {
  try {
    const ws = new WebSocket(LOGIC_WS);
    state.ws = ws;
    ws.onopen = () => {
      // 声明自己是只读旁路客户端：只收 logic.trace，不接收控制指令
      ws.send(JSON.stringify({ type: 'system.observe', source: 'studio', payload: {}, timestamp: Date.now() }));
      setStatus('🟢 已连接逻辑服务（只读旁路追踪）');
    };
    ws.onmessage = (ev) => {
      let env;
      try { env = JSON.parse(ev.data); } catch (e) { return; }
      if (env.type === 'logic.trace') handleTrace(env.payload || {});
      else if (env.type === 'logic.flowReloaded') {
        setStatus(`🔄 服务端流程已更新（flowVersion ${env.payload?.flowVersion}）`);
        loadFromServer();
      }
    };
    ws.onclose = () => {
      setStatus('🔴 与逻辑服务断开，5s 后重连…');
      setTimeout(connectTrace, 5000);
    };
    ws.onerror = () => {};
  } catch (e) {
    setStatus(`⚠️ 追踪连接失败：${e.message}`);
  }
}

let traceCount = 0;
function handleTrace(p) {
  if (!state.traceOn) return;
  traceCount += 1;

  // 高亮节点
  if (p.nodeId) {
    const el = document.querySelector(`.node[data-node-id="${p.nodeId}"]`);
    if (el) {
      el.classList.remove('is-firing');
      void el.offsetWidth; // 强制重排以重启动画
      el.classList.add('is-firing');
    }
  }
  // 高亮连线（edgeId 或 nodeId 形如 xxx:port->yyy:port）
  const edgeId = p.edgeId || (p.status === 'edge-flow' ? null : null);
  if (edgeId) {
    const path = document.querySelector(`.edge[data-edge-id="${edgeId}"]`);
    if (path) {
      path.classList.add('is-flowing');
      setTimeout(() => path.classList.remove('is-flowing'), 900);
    }
  }
  // edge-flow 的 trace 里 nodeId 就是 edgeId
  if (p.status === 'edge-flow' && p.nodeId) {
    const path = document.querySelector(`.edge[data-edge-id="${p.nodeId}"]`);
    if (path) {
      path.classList.add('is-flowing');
      setTimeout(() => path.classList.remove('is-flowing'), 900);
    }
  }

  // 追踪面板
  const box = $('insp-trace');
  const cls = p.status === 'edge-flow' ? 'trace-row trace-row--edge'
    : (p.status === 'penalized' || p.status === 'unmatched') ? 'trace-row trace-row--meta'
    : 'trace-row';
  const row = document.createElement('div');
  row.className = cls;
  row.innerHTML = `<b>${escapeHtml(p.nodeId || '-')}</b> ${escapeHtml(p.status || '')}${p.message ? ` — ${escapeHtml(p.message)}` : ''}`;
  box.insertBefore(row, box.firstChild);
  while (box.children.length > 60) box.removeChild(box.lastChild);
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------
function bindEvents() {
  $('btn-fit').onclick = fitView;
  $('btn-validate').onclick = validateOnServer;
  $('btn-export').onclick = exportFlow;
  $('btn-publish').onclick = publish;
  $('btn-trace').onclick = () => {
    state.traceOn = !state.traceOn;
    $('btn-trace').textContent = `追踪：${state.traceOn ? '开' : '关'}`;
    $('btn-trace').classList.toggle('is-off', !state.traceOn);
  };

  // 画布拖放
  const wrap = $('canvas-wrap');
  wrap.ondragover = (e) => e.preventDefault();
  wrap.ondrop = (e) => {
    e.preventDefault();
    const type = e.dataTransfer.getData('twin/nodeType');
    if (!type) return;
    const preset = e.dataTransfer.getData('twin/preset');
    const r = wrap.getBoundingClientRect();
    const x = (e.clientX - r.left - state.view.x) / state.view.k;
    const y = (e.clientY - r.top - state.view.y) / state.view.k;
    addNode(type, x, y, preset ? JSON.parse(preset) : null);
  };

  // 平移 / 缩放
  wrap.onmousedown = (e) => {
    if (e.target.closest('.node') || e.target.closest('.edge')) return;
    select(null);
    const sx = e.clientX;
    const sy = e.clientY;
    const orig = { x: state.view.x, y: state.view.y };
    const onMove = (mv) => {
      state.view.x = orig.x + (mv.clientX - sx);
      state.view.y = orig.y + (mv.clientY - sy);
      applyView();
      renderEdges();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  wrap.onwheel = (e) => {
    e.preventDefault();
    const r = wrap.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    const k = Math.min(Math.max(state.view.k * factor, 0.2), 3);
    state.view.x = mx - (mx - state.view.x) * (k / state.view.k);
    state.view.y = my - (my - state.view.y) * (k / state.view.k);
    state.view.k = k;
    applyView();
    renderEdges();
  };

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (!state.selected) return;
      e.preventDefault();
      if (state.selected.kind === 'node') removeNode(state.selected.id);
      else removeEdge(state.selected.id);
    }
    if (e.key === 'f' || e.key === 'F') fitView();
  });

  window.addEventListener('resize', () => renderEdges());
}

function setStatus(text) {
  $('tb-status').textContent = text;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
window.__studio = { state, NODE_SPECS, addNode, addEdge, validateOnServer, publish, fitView };

bindEvents();
loadFromServer();
connectTrace();
