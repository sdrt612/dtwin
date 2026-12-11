/**
 * 端到端验收脚本：用本机 Chrome（headless + WebGL）验证文档「六、架构落地核心验收标准」。
 *
 * 运行前提：node tools/dev.mjs 已启动（38900~38904）
 * 运行：node tools/e2e.mjs [--only=1,2,3]
 */

import puppeteer from 'puppeteer-core';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 默认流程图文件（用于每个用例前重置图谱） */
const DEFAULT_FLOW_FILE = fileURLToPath(new URL('../manifests/default.flow.json', import.meta.url));

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`
].filter(Boolean);

const chromePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!chromePath) {
  console.error('找不到 Chrome/Edge，请设置 CHROME_PATH');
  process.exit(1);
}

const K = 'http://127.0.0.1:38900';
const SCENE = 'http://127.0.0.1:38901';
const DEVICE = 'http://127.0.0.1:38902';
const INTER = 'http://127.0.0.1:38903';

const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? new Set(onlyArg.split('=')[1].split(',')) : null;

const results = [];
let browser;

function record(id, name, pass, detail = '') {
  results.push({ id, name, pass, detail });
  console.log(`  ${pass ? '✅' : '❌'} [${id}] ${name}${detail ? ` — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等待某个条件成立（不依赖固定延时）。
 * 软件渲染（SwiftShader）帧率可能低至 2~5 FPS，且新增 Connector 的 Shader 后更低，
 * 固定 sleep 会导致「动画还没播完就断言」而误判失败。
 */
async function waitUntil(page, fn, arg, timeout = 20000) {
  return page.waitForFunction(fn, arg, { timeout }).then(() => true).catch(() => false);
}

/** 重置逻辑服务权威状态，保证各验收用例之间互不污染 */
async function resetLogic() {
  try {
    await fetch('http://127.0.0.1:38904/reset', { signal: AbortSignal.timeout(3000) });
  } catch (e) {
    console.log(`  ⚠️ 逻辑服务重置失败：${e.message}`);
  }
}

async function newPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  const errors = [];      // 未捕获异常（真正的崩溃）
  const kernelErrors = []; // 内核主动上报的错误（故障隔离场景下属预期行为）
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    // 内核的故障上报走 console.error，属预期；资源 404 也属预期（故障注入）
    if (t.includes('[twin]') || t.includes('Failed to load resource')) kernelErrors.push(t);
    else errors.push(`console.error: ${t}`);
  });
  page._errors = errors;
  page._kernelErrors = kernelErrors;

  // headless Chrome 会节流不可见页面的 requestAnimationFrame，导致内核主循环停摆、
  // 动画不推进。禁用后台节流并强制页面保持可见。
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
    Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
  });
  return page;
}

/** 等待内核装配完成 */
async function waitAssembled(page, timeout = 20000) {
  await page.waitForFunction(
    () => window.__twin?.kernel?.plugins?.size >= 4 && window.__twin.kernel.frameCount > 5,
    { timeout }
  );
}

/** 读取某设备的权威表现态（通过 device.stateChanged 最新回执 + 内部状态） */
async function readDevice(page, id) {
  return page.evaluate((devId) => {
    const rec = window.__twin.kernel.plugins.get(`device:${devId}`);
    if (!rec) return null;
    const g = rec.group;
    const find = (n) => {
      let r = null;
      g.traverse((o) => { if (o.name === n) r = o; });
      return r;
    };
    const door = find('cab_door_pivot');
    const breaker = find('cab_breaker_pivot');
    const knob = find('cab_knob_pivot');
    const lamp = find('cab_alarm_lamp');
    return {
      doorAngleDeg: door ? +(door.rotation.y * 180 / Math.PI).toFixed(1) : null,
      breakerAngleDeg: breaker ? +(breaker.rotation.x * 180 / Math.PI).toFixed(1) : null,
      knobAngleDeg: knob ? +(-knob.rotation.z * 180 / Math.PI).toFixed(1) : null,
      lampColor: lamp ? `#${lamp.material.emissive.getHexString()}` : null,
      lampIntensity: lamp ? +lamp.material.emissiveIntensity.toFixed(2) : null,
      position: g.position.toArray().map((v) => +v.toFixed(3)),
      seq: rec.seq,
      errors: rec.errors.length
    };
  }, id);
}

async function readSceneLighting(page) {
  return page.evaluate(() => {
    const sc = window.__twin.kernel.scenePlugin;
    if (!sc) return null;
    let main = null, emerg = null;
    sc.group.traverse((o) => {
      if (o.name === 'room_key_light') main = o;
      if (o.name === 'room_emergency_light') emerg = o;
    });
    return {
      main: main ? +main.intensity.toFixed(2) : null,
      emergency: emerg ? +emerg.intensity.toFixed(2) : null
    };
  });
}

/** 通过总线直接注入标准交互事件（等价于真实点击，绕过像素坐标不确定性） */
async function injectInteract(page, env) {
  return page.evaluate((e) => {
    window.__twin.kernel.bus.publish({
      type: e.type,
      source: 'e2e-inject',
      target: 'logic',
      payload: e.payload
    });
    return true;
  }, env);
}

/** 真实鼠标点击：把设备某部件的世界坐标投影到屏幕后点击 */
async function clickPart(page, deviceId, partName) {
  const pt = await page.evaluate(async (devId, part) => {
    const k = window.__twin.kernel;
    const rec = k.plugins.get(`device:${devId}`);
    if (!rec) return null;
    let node = null;
    rec.group.traverse((o) => { if (o.name === part) node = o; });
    if (!node) return null;
    node.updateWorldMatrix(true, false);

    // 复用内核已加载的 THREE（通过 ctx.THREE）
    const THREE = rec.ctx.THREE;
    const center = new THREE.Vector3();
    if (node.geometry) {
      node.geometry.computeBoundingBox();
      node.geometry.boundingBox.getCenter(center);
      center.applyMatrix4(node.matrixWorld);
    } else {
      node.getWorldPosition(center);
    }
    const ndc = center.clone().project(k.camera);
    const canvas = k.renderer.domElement;
    const rect = canvas.getBoundingClientRect();
    return {
      x: rect.left + (ndc.x * 0.5 + 0.5) * rect.width,
      y: rect.top + (-ndc.y * 0.5 + 0.5) * rect.height
    };
  }, deviceId, partName);
  if (!pt) return false;
  await page.mouse.move(pt.x, pt.y);
  await sleep(120);
  await page.mouse.down();
  await sleep(60);
  await page.mouse.up();
  return true;
}

// ===========================================================================
async function main() {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--window-size=1440,900',
      // 关键：禁用后台页面节流。headless Chrome 默认会节流非前台页面的
      // requestAnimationFrame，导致内核主循环停摆、动画不推进。
      // 多页面并存时（3D 底座 + Studio 画布）尤其明显。
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion'
    ]
  });

  // -------------------------------------------------------------------------
  // 验收 1 + 2：单插件独立开发 + Quality Gate
  // -------------------------------------------------------------------------
  if (!only || only.has('1') || only.has('2')) {
    console.log('\n── 验收 1/2：单插件独立开发（Sandbox）+ Quality Gate ──');
    const page = await newPage();
    await page.goto(`${K}/?debug=device&url=${encodeURIComponent(`${DEVICE}/hv-cabinet/v1/index.js`)}`, { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => window.__twin?.sandbox?.rec, { timeout: 20000 });

    const panelInfo = await page.evaluate(() => {
      const p = document.getElementById('sandbox-panel');
      return {
        buttons: p.querySelectorAll('.sb-btn').length,
        sliders: p.querySelectorAll('.sb-slider').length,
        sections: [...p.querySelectorAll('.sb-section')].map((s) => s.textContent),
        status: document.getElementById('sandbox-status').textContent
      };
    });
    record('1', 'Sandbox 自动渲染模型并生成面板',
      panelInfo.buttons > 5 && panelInfo.sliders === 1,
      `按钮 ${panelInfo.buttons} 个 / 拖拽滑块 ${panelInfo.sliders} 个 / 面板分区 ${panelInfo.sections.length}`);

    // 视角切换 + 动作触发：点击 panel 视角后等待运镜收敛（不依赖固定延时，软件渲染帧率低）
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('#sandbox-panel .sb-btn')];
      const panelBtn = btns.find((b) => b.textContent === 'panel');
      if (panelBtn) panelBtn.click();
    });
    await page.waitForFunction(() => {
      const c = window.__twin.kernel.camera.position;
      return Math.abs(c.z - 1.15) < 0.15;
    }, { timeout: 15000 }).catch(() => {});
    const camMoved = await page.evaluate(() => {
      const c = window.__twin.kernel.camera.position;
      return { x: +c.x.toFixed(2), y: +c.y.toFixed(2), z: +c.z.toFixed(2) };
    });
    record('1', '视角切换按钮生效（camera 对焦 panel）', Math.abs(camMoved.z - 1.15) < 0.2, `camera=${JSON.stringify(camMoved)}`);

    // 触发全部动作
    const actionIds = await page.evaluate(() => window.__twin.sandbox.rec.meta.capabilities.actions.map((a) => a.id));
    const actOk = await page.evaluate((ids) => {
      const sb = window.__twin.sandbox;
      const bad = [];
      for (const id of ids) {
        try {
          const a = sb.rec.meta.capabilities.actions.find((x) => x.id === id);
          const params = {};
          for (const [k, v] of Object.entries(a.params || {})) {
            params[k] = v.type === 'enum' ? v.values[0] : v.type === 'boolean' ? (v.default ?? true) : (v.default ?? 0);
          }
          sb.execAction(id, params, true);
        } catch (e) { bad.push(`${id}: ${e.message}`); }
      }
      return bad;
    }, actionIds);
    record('1', '全部动作与状态正常、无报错', actOk.length === 0 && page._errors.length === 0,
      actOk.length ? actOk.join('; ') : `${actionIds.length} 个动作全部触发；页面错误 ${page._errors.length}`);

    // Quality Gate
    console.log('  ⏳ 运行 Quality Gate（含 150 帧采样 + 显存泄漏测试）…');
    await page.evaluate(() => window.__twin.sandbox.runGate());
    await page.waitForFunction(() => window.__twin.sandbox.lastGate, { timeout: 60000 });
    const gate = await page.evaluate(() => {
      const g = window.__twin.sandbox.lastGate;
      return { pass: g.pass, checks: g.checks, stats: g.stats };
    });
    for (const c of gate.checks) {
      record('2', `Gate: ${c.label}`, c.pass || c.level === 'warn', c.detail);
    }
    record('2', 'Quality Gate 总体结论', gate.pass,
      `面数 ${gate.stats.triangles} / DrawCall ${gate.stats.drawCalls} / update avg ${gate.stats.updateAvgMs}ms / 显存增量 geo ${gate.stats.memAfter.geometries - gate.stats.memBefore.geometries} tex ${gate.stats.memAfter.textures - gate.stats.memBefore.textures}`);
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 验收 3 + 6：完整闭环 + 跨场景复用
  // -------------------------------------------------------------------------
  if (!only || only.has('3') || only.has('6')) {
    await resetLogic();
    console.log('\n── 验收 3/6：完整交互闭环 + 逻辑重连同步 ──');
    const page = await newPage();
    await page.goto(`${K}/`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });

    const slots = await page.evaluate(() => window.__twin.kernel.getSlots().map((s) => s.slotId));
    record('3', '场景暴露锚点并被设备占用', slots.length === 2, slots.join(', '));

    const pos = await readDevice(page, 'cab_01');
    record('3', '设备吸附到锚点（原点=底面中心，y=0）',
      Math.abs(pos.position[1]) < 0.001 && Math.abs(pos.position[0] + 1.4) < 0.001,
      `cab_01 position=${JSON.stringify(pos.position)}`);

    // 真实鼠标点击断路器把手 → 走完整 交互→逻辑→指令→表现 闭环
    const seqBefore = pos.seq;
    const clicked = await clickPart(page, 'cab_01', 'cab_breaker_lever');
    // 等分闸动画与照明过渡收敛（不依赖固定延时）
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null;
      rec.group.traverse((o) => { if (o.name === 'cab_breaker_pivot') lever = o; });
      return lever && lever.rotation.x * 180 / Math.PI > 50;
    });
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const sc = k.scenePlugin;
      let emerg = null;
      sc.group.traverse((o) => { if (o.name === 'room_emergency_light') emerg = o; });
      return emerg && emerg.intensity > 15;
    });
    const after = await readDevice(page, 'cab_01');
    const cab2 = await readDevice(page, 'cab_02');
    const light = await readSceneLighting(page);

    record('6', '真实鼠标点击触发拾取并上报', clicked);
    record('6', '逻辑服务裁决后 cab_01 分闸（把手旋转）',
      after.breakerAngleDeg > 30, `把手角度 ${after.breakerAngleDeg}°（原 ${pos.breakerAngleDeg}°）`);
    record('6', '下游 cab_02 联动失电（告警灯变红）',
      cab2.lampColor === '#ff2d2d', `cab_02 灯色 ${cab2.lampColor}`);
    record('6', '房间切应急照明', light.emergency > 5 && light.main < 1,
      `主光 ${light.main} / 应急光 ${light.emergency}`);
    record('6', 'seq 递增（指令时序正确）', after.seq > seqBefore, `${seqBefore} → ${after.seq}`);

    // 断线重连 → instant 快照同步
    console.log('  ⏳ 测试断线重连快照同步…');
    await page.evaluate(() => window.__twin.kernel.gateway.disconnect());
    await sleep(400);
    const offState = await page.evaluate(() => window.__twin.kernel.gateway.connected);
    record('6', '逻辑服务可主动断开', offState === false);
    await page.evaluate(() => window.__twin.kernel.gateway.reconnect());
    await page.waitForFunction(() => window.__twin.kernel.gateway.connected, { timeout: 15000 });
    await sleep(600);
    const afterReconnect = await readDevice(page, 'cab_01');
    record('6', '重连后 instant 快照还原终态（无状态错乱）',
      afterReconnect.breakerAngleDeg > 30 && afterReconnect.seq >= after.seq,
      `把手 ${afterReconnect.breakerAngleDeg}°，seq ${afterReconnect.seq}`);

    // 高频操作无状态错乱
    console.log('  ⏳ 高频操作压测（30 次连点）…');
    for (let i = 0; i < 30; i++) {
      await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_02', partId: 'door_front' } });
    }
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      return k.plugins.get('device:cab_02').seq > 30;
    });
    await sleep(800);
    const door = await readDevice(page, 'cab_02');
    const consistent = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_02');
      return { errors: rec.errors.length, seq: rec.seq };
    });
    record('6', '高频指令无状态错乱', consistent.errors === 0 && door.seq > 0,
      `cab_02 seq=${door.seq}，插件错误 ${consistent.errors}，门角度 ${door.doorAngleDeg}°`);

    record('6', '页面无 JS 报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 验收 3：跨场景无缝复用
  // -------------------------------------------------------------------------
  if (!only || only.has('3')) {
    await resetLogic();
    console.log('\n── 验收 3：跨场景无缝复用（只改 manifest 的 scene URL） ──');
    const page = await newPage();
    await page.goto(`${K}/?manifest=./manifests/relay.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await sleep(500);
    const info = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      const sceneRec = k.scenePlugin;
      return {
        sceneName: sceneRec?.meta?.name,
        slots: k.getSlots().map((s) => s.slotId),
        deviceUrl: rec?.url,
        pos: rec?.group.position.toArray().map((v) => +v.toFixed(3)),
        triangles: k.getRenderStats().triangles,
        errors: rec?.errors.length
      };
    });
    record('3', '同一设备插件在新场景自动吸附',
      info.sceneName === 'relay-room' && info.slots.includes('slot_relay_a') && info.pos[1] === 0,
      `scene=${info.sceneName} slots=${info.slots.join(',')} cab_01=${JSON.stringify(info.pos)}`);
    record('3', '设备插件 URL 完全未改', info.deviceUrl.includes('hv-cabinet/v1/index.js'), info.deviceUrl);

    // 新场景中交互与视角聚焦正常
    await page.evaluate(() => {
      window.__twin.kernel.dispatchCommand({
        type: 'camera.focus', source: 'e2e', payload: { deviceId: 'cab_01', viewpoint: 'panel', duration: 0.3 }
      });
    });
    await sleep(700);
    const cam = await page.evaluate(() => {
      const c = window.__twin.kernel.camera.position;
      return [c.x, c.y, c.z].map((v) => +v.toFixed(2));
    });
    record('3', '新场景中视角聚焦正常（无穿模）', cam[2] > -0.3, `camera=${JSON.stringify(cam)}`);
    record('3', '新场景页面无报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 验收 4：设备版本热升级与兼容校验
  // -------------------------------------------------------------------------
  if (!only || only.has('4')) {
    await resetLogic();
    console.log('\n── 验收 4：设备版本热升级 + 不兼容拦截 ──');
    const page = await newPage();
    await page.goto(`${K}/`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });

    const before = await page.evaluate(() => {
      const r = window.__twin.kernel.plugins.get('device:cab_01');
      let body = null;
      r.group.traverse((o) => { if (o.name === 'cab_body') body = o; });
      return {
        version: r.meta.version,
        color: `#${body.material.color.getHexString()}`,
        beacon: !!r.group.getObjectByName('cab_v2_beacon'),
        otherPlugins: [...window.__twin.kernel.plugins.keys()]
      };
    });

    const r = await page.evaluate(async () => {
      return window.__twin.assembler.hotSwapDevice('cab_01', {
        url: 'http://127.0.0.1:38902/hv-cabinet/v2/index.js'
      });
    });
    await sleep(900);
    const after = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let body = null;
      rec.group.traverse((o) => { if (o.name === 'cab_body') body = o; });
      return {
        version: rec.meta.version,
        color: `#${body.material.color.getHexString()}`,
        beacon: !!rec.group.getObjectByName('cab_v2_beacon'),
        otherPlugins: [...k.plugins.keys()],
        cab2Ok: !!k.plugins.get('device:cab_02')?.mounted
      };
    });
    record('4', '兼容版本热升级成功（v1 → v2）', r.ok && after.version === '2.0.0', `${before.version} → ${after.version}`);
    record('4', '新版外观与动画生效', after.color !== before.color && after.beacon && !before.beacon,
      `柜体色 ${before.color} → ${after.color}，新增灯柱=${after.beacon}`);
    record('4', '其余模块零改动', after.otherPlugins.length === before.otherPlugins.length && after.cab2Ok,
      `插件数 ${before.otherPlugins.length} → ${after.otherPlugins.length}`);

    // 不兼容版本 → 拦截降级占位盒
    const bad = await page.evaluate(async () => {
      return window.__twin.assembler.hotSwapDevice('cab_01', {
        url: 'http://127.0.0.1:38902/hv-cabinet/v9-bad/index.js'
      });
    });
    await sleep(700);
    const badState = await page.evaluate(() => {
      const k = window.__twin.kernel;
      return {
        hasPlugin: k.plugins.has('device:cab_01'),
        errorBox: k.root.getObjectByName('errorbox_cab_01') ? true : false,
        cab2Ok: !!k.plugins.get('device:cab_02')?.mounted,
        running: k._running,
        frame: k.frameCount,
        label: document.querySelector('.twin-label--error')?.textContent || ''
      };
    });
    record('4', '不兼容版本被拦截', bad.ok === false && badState.hasPlugin === false, bad.reason || '');
    record('4', '降级为报错占位盒且不崩溃',
      badState.errorBox && badState.cab2Ok && badState.running && badState.frame > 0,
      `占位盒=${badState.errorBox}，其余设备正常=${badState.cab2Ok}，标签「${badState.label.slice(0, 40)}」`);
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 验收 5：故障隔离降级（404 / 脚本异常 / 运行期异常）
  // -------------------------------------------------------------------------
  if (!only || only.has('5')) {
    await resetLogic();
    console.log('\n── 验收 5：故障隔离降级 ──');

    // 5a：设备服务 404
    const page = await newPage();
    await page.goto(`${K}/?manifest=./manifests/mvp.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    const r = await page.evaluate(async () => {
      return window.__twin.assembler.hotSwapDevice('cab_02', {
        url: 'http://127.0.0.1:38902/does-not-exist/v1/index.js'
      });
    });
    await sleep(700);
    const st = await page.evaluate(() => {
      const k = window.__twin.kernel;
      return {
        box: !!k.root.getObjectByName('errorbox_cab_02'),
        cab1: !!k.plugins.get('device:cab_01')?.mounted,
        running: k._running,
        frame: k.frameCount,
        errors: k.plugins.get('device:cab_01')?.errors.length
      };
    });
    record('5', '404 设备降级为报错占位盒', r.ok === false && st.box, r.reason || '');
    record('5', '其余设备渲染与交互不受影响', st.cab1 && st.running && st.errors === 0,
      `cab_01 正常=${st.cab1}，主循环运行=${st.running}，帧 ${st.frame}`);
    record('5', '404 期间无未捕获异常（仅内核上报）', page._errors.length === 0,
      page._errors.slice(0, 2).join(' | ') || `内核上报 ${page._kernelErrors.length} 条，属预期`);
    await page.close();

    // 5b：脚本加载即抛错（poison 服务：返回一段会 throw 的模块）
    const p2 = await newPage();
    await p2.goto(`${K}/?manifest=./manifests/mvp.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(p2);
    const poisonUrl = `http://127.0.0.1:${process.env.POISON_PORT || 38905}/hv-cabinet/v1/index.js`;
    const r2 = await p2.evaluate(async (url) => {
      return window.__twin.assembler.hotSwapDevice('cab_02', { url });
    }, poisonUrl);
    await sleep(700);
    const st2 = await p2.evaluate(() => {
      const k = window.__twin.kernel;
      return {
        box: !!k.root.getObjectByName('errorbox_cab_02'),
        cab1: !!k.plugins.get('device:cab_01')?.mounted,
        running: k._running,
        frame: k.frameCount
      };
    });
    record('5', '脚本异常被隔离为占位盒', r2.ok === false && st2.box && /injected plugin crash/.test(r2.reason || ''),
      r2.reason || '');
    record('5', '脚本异常不拖垮主循环', st2.cab1 && st2.running && st2.frame > 0,
      `cab_01 正常=${st2.cab1}，主循环运行=${st2.running}，帧 ${st2.frame}`);
    await p2.close();

    // 5c：运行期 update 抛错（指令处理与逐帧更新都包 try/catch）
    const p3 = await newPage();
    await p3.goto(`${K}/?manifest=./manifests/mvp.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(p3);
    const st3 = await p3.evaluate(async () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_02');
      // 人为破坏该实例的 update，模拟运行期崩溃
      rec.instance.update = () => { throw new Error('injected update crash'); };
      const f0 = k.frameCount;
      const t0 = performance.now();
      // 逐帧轮询：只要主循环还在推进就继续，最多等 8s
      // （软件渲染 + Connector Shader 下帧率可能低至 1~2 FPS）
      let advanced = 0;
      while (performance.now() - t0 < 8000) {
        await new Promise((r) => setTimeout(r, 400));
        advanced = k.frameCount - f0;
        if (advanced >= 3) break;
      }
      const elapsed = performance.now() - t0;
      return {
        frameAdvanced: advanced,
        elapsed,
        running: k._running,
        cab1: !!k.plugins.get('device:cab_01')?.mounted,
        cab1Errors: k.plugins.get('device:cab_01')?.errors.length,
        cab2Errors: rec.errors.length,
        lastError: rec.errors[rec.errors.length - 1] || ''
      };
    });
    // 判定依据：崩溃后主循环仍在推进（帧数持续增长）且其他插件零错误。
    record('5', '运行期 update 崩溃被隔离（主循环继续）',
      st3.frameAdvanced >= 1 && st3.running && st3.cab1 && st3.cab1Errors === 0 && st3.cab2Errors > 0,
      `崩溃后 ${Math.round(st3.elapsed)}ms 内仍推进 ${st3.frameAdvanced} 帧，cab_02 记录 ${st3.cab2Errors} 个错误「${st3.lastError}」，cab_01 零错误`);
    record('5', '故障注入全程无未捕获异常', p3._errors.length === 0, p3._errors.slice(0, 2).join(' | ') || '通过');
    await p3.close();
  }

  // -------------------------------------------------------------------------
  // 验收 6b：交互插件热切换零残留
  // -------------------------------------------------------------------------
  if (!only || only.has('6')) {
    await resetLogic();
    console.log('\n── 验收 6b：交互插件热切换零残留 ──');
    const page = await newPage();
    await page.goto(`${K}/`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);

    const before = await page.evaluate(() => {
      const cv = window.__twin.kernel.canvas;
      return { listeners: window.__twin.kernel.interactionPlugin ? 1 : 0, hasCanvas: !!cv };
    });
    void before;

    // 卸载再挂载交互插件，统计 DOM 监听残留（通过 getEventListeners 不可用，改为行为验证）
    await page.evaluate(async () => {
      await window.__twin.kernel.unmountPlugin('interaction', 'pc-orbit');
    });
    await sleep(300);
    const offState = await page.evaluate(() => ({
      hasInteraction: !!window.__twin.kernel.interactionPlugin,
      cursor: window.__twin.kernel.canvas.style.cursor,
      hoverOutline: !!window.__twin.kernel.root.getObjectByName('interaction_hover_outline')
    }));
    void offState;
    record('6', '卸载交互插件后无残留节点与光标', !offState.hasInteraction && offState.cursor === '' && !offState.hoverOutline,
      JSON.stringify(offState));

    await page.evaluate(async () => {
      const m = window.__twin.assembler.manifest;
      await window.__twin.kernel.mountPlugin({
        type: 'interaction', id: 'pc-orbit', url: m.interaction.url, config: m.interaction.config
      });
      window.__twin.kernel.interactionPlugin = window.__twin.kernel.plugins.get('interaction:pc-orbit');
    });
    await sleep(400);
    const onState = await page.evaluate(() => ({
      hasInteraction: !!window.__twin.kernel.interactionPlugin,
      running: window.__twin.kernel._running
    }));
    record('6', '重新挂载交互插件后恢复正常', onState.hasInteraction && onState.running, JSON.stringify(onState));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 第二阶段：Connector 跨设备连线
  // -------------------------------------------------------------------------
  if (!only || only.has('8')) {
    console.log('\n── 第二阶段 [8]：Connector 跨设备连线 ──');
    // 前置：重置 monitor 权威状态，保证从「带电、母线流动」的干净初始态开始
    await resetLogic();
    const page = await newPage();
    await page.goto(`${K}/`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });
    await sleep(600);

    const info = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('connector:bus_01');
      if (!rec) return null;
      let tube = null;
      rec.group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      return {
        mounted: rec.mounted,
        meta: rec.meta.name,
        hasTube: !!tube,
        tubeLayers: tube ? tube.layers.mask : null,
        isShader: tube ? !!tube.material.isShaderMaterial : null,
        intensity: tube ? +tube.material.uniforms.uIntensity.value.toFixed(2) : null,
        color: tube ? `#${tube.material.uniforms.uColor.value.getHexString()}` : null,
        terminals: ['bus_terminal_from', 'bus_terminal_to'].map((n) => !!rec.group.getObjectByName(n)),
        label: document.querySelector('.twin-label--device')?.textContent || '',
        dynamicLights: (() => {
          let n = 0;
          rec.group.traverse((o) => { if (o.isLight) n += 1; });
          return n;
        })()
      };
    });
    record('8', 'Connector 插件按 manifest 绑定装配', info && info.mounted && info.meta === 'bus-flow', info ? `${info.meta} 已挂载` : '未找到');
    record('8', '跨设备管道几何已生成', info && info.hasTube, info ? `管线图层 mask=${info.tubeLayers}` : '');
    record('8', '使用自发光 Shader（非实时光源）', info && info.isShader && info.dynamicLights === 0,
      info ? `ShaderMaterial=${info.isShader}，动态光源 ${info.dynamicLights} 个` : '');
    record('8', '带电时母线流动（青色）', info && info.intensity > 0.5 && info.color === '#35c8ff',
      info ? `intensity=${info.intensity} color=${info.color}` : '');
    record('8', '连线不可拾取（在静态图层）', info && info.tubeLayers === 4, info ? `mask=${info.tubeLayers}` : '');

    // 触发 cab_01 分闸 → 母线应停流变红
    await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId: 'breaker_main' } });
    // 等颜色过渡收敛（软件渲染帧率低，不依赖固定延时）
    await page.waitForFunction(() => {
      const rec = window.__twin.kernel.plugins.get('connector:bus_01');
      let tube = null;
      rec.group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      const c = tube.material.uniforms.uColor.value;
      // 目标 #ff2d2d：要求已收敛到红色主导（r 明显大于 g/b）
      return c.r > 0.9 && c.g < 0.4 && c.b < 0.45;
    }, { timeout: 20000 }).catch(() => {});
    const off = await page.evaluate(() => {
      const rec = window.__twin.kernel.plugins.get('connector:bus_01');
      let tube = null;
      rec.group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      return {
        intensity: +tube.material.uniforms.uIntensity.value.toFixed(2),
        color: `#${tube.material.uniforms.uColor.value.getHexString()}`,
        isRed: (() => {
          const c = tube.material.uniforms.uColor.value;
          return c.r > 0.9 && c.g < 0.4 && c.b < 0.45;
        })(),
        errors: rec.errors.length,
        label: [...document.querySelectorAll('.twin-label--device')].map((e) => e.textContent).join(' | ')
      };
    });
    record('8', '分闸后母线停流（响应 connector.exec）', off.intensity < 0.05, `intensity=${off.intensity}`);
    record('8', '分闸后母线转故障红色', off.isRed, `color=${off.color}（红色主导，已离开青色）`);
    record('8', 'Connector 插件零运行错误', off.errors === 0, `错误 ${off.errors}`);

    // 卸载后显存归零（不要求严格为 0：设备插件的共享几何体按引用计数释放，
    // 可能出现负增量，说明释放比挂载多，属正常；关键是不得为正增量即泄漏）
    const mem = await page.evaluate(async () => {
      const k = window.__twin.kernel;
      const before = { ...k.renderer.info.memory };
      await k.unmountPlugin('connector', 'bus_01');
      await new Promise((r) => setTimeout(r, 300));
      const after = { ...k.renderer.info.memory };
      return { dGeo: after.geometries - before.geometries, dTex: after.textures - before.textures };
    });
    record('8', '卸载后无显存泄漏（增量 ≤ 0）', mem.dGeo <= 0 && mem.dTex <= 0, `geo ${mem.dGeo} / tex ${mem.dTex}`);
    record('8', '页面无 JS 报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 第二阶段：逻辑服务热替换（monitor ↔ drill）
  // -------------------------------------------------------------------------
  if (!only || only.has('9')) {
    console.log('\n── 第二阶段 [9]：逻辑服务热替换（monitor ↔ drill） ──');
    // 重置 drill 权威状态，保证从「开局故障注入」的干净初始态开始
    await fetch('http://127.0.0.1:38907/reset').catch(() => {});
    await resetLogic();

    // 同一套场景/设备/连线，只换 logic 地址
    const page = await newPage();
    await page.goto(`${K}/?manifest=./manifests/drill.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });
    await sleep(800);

    const init = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const cab1 = k.plugins.get('device:cab_01');
      let lamp = null, tube = null;
      cab1.group.traverse((o) => { if (o.name === 'cab_alarm_lamp') lamp = o; });
      k.plugins.get('connector:bus_01').group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      return {
        wsUrl: k.gateway.url,
        lampColor: `#${lamp.material.emissive.getHexString()}`,
        tubeColor: `#${tube.material.uniforms.uColor.value.getHexString()}`,
        tubeIntensity: +tube.material.uniforms.uIntensity.value.toFixed(2),
        pluginCount: k.plugins.size,
        sceneName: k.scenePlugin?.meta?.name
      };
    });
    record('9', '仅切换 logic 地址，场景与设备不变',
      init.wsUrl.includes('38907') && init.sceneName === 'power-room' && init.pluginCount === 5,
      `ws=${init.wsUrl}，scene=${init.sceneName}，插件数 ${init.pluginCount}`);
    record('9', 'drill 开局自动注入故障（与 monitor 规则不同）',
      init.lampColor === '#ff2d2d' && init.tubeIntensity < 0.05,
      `告警灯 ${init.lampColor}，母线 intensity=${init.tubeIntensity}`);

    // drill 规则：必须先开门，直接拉断路器会被拒绝并扣分
    await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId: 'breaker_main' } });
    await sleep(900);
    const wrong = await page.evaluate(async () => {
      const r = await fetch('http://127.0.0.1:38907/health').then((x) => x.json());
      const cab1 = window.__twin.kernel.plugins.get('device:cab_01');
      let lever = null;
      cab1.group.traverse((o) => { if (o.name === 'cab_breaker_pivot') lever = o; });
      return {
        score: r.state.drill.score,
        mistakes: r.state.drill.mistakes,
        step: r.state.drill.step,
        leverDeg: +(lever.rotation.x * 180 / Math.PI).toFixed(1)
      };
    });
    record('9', 'drill 拒绝乱序操作并扣分（monitor 会直接执行）',
      wrong.score === 90 && wrong.mistakes === 1 && wrong.step === 0 && wrong.leverDeg < 5,
      `score=${wrong.score} mistakes=${wrong.mistakes} step=${wrong.step} 把手=${wrong.leverDeg}°`);

    // 按正确顺序完成演练
    for (const partId of ['door_front', 'breaker_main', 'breaker_main']) {
      await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId } });
      await sleep(900);
    }
    // 等母线与告警灯过渡收敛
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('connector:bus_01');
      let tube = null;
      rec.group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      return tube && tube.material.uniforms.uIntensity.value > 0.9;
    });
    const done = await page.evaluate(async () => {
      const k = window.__twin.kernel;
      const r = await fetch('http://127.0.0.1:38907/health').then((x) => x.json());
      const cab1 = k.plugins.get('device:cab_01');
      let lamp = null, tube = null;
      cab1.group.traverse((o) => { if (o.name === 'cab_alarm_lamp') lamp = o; });
      k.plugins.get('connector:bus_01').group.traverse((o) => { if (o.name.startsWith('bus_flow')) tube = o; });
      return {
        finished: r.state.drill.finished,
        score: r.state.drill.score,
        lampColor: `#${lamp.material.emissive.getHexString()}`,
        tubeIntensity: +tube.material.uniforms.uIntensity.value.toFixed(2),
        errors: [...k.plugins.values()].reduce((s, p) => s + p.errors.length, 0)
      };
    });
    record('9', '按序完成演练后恢复送电',
      done.finished && done.lampColor === '#22ff66' && done.tubeIntensity > 0.5,
      `finished=${done.finished} score=${done.score} 告警灯 ${done.lampColor} 母线 intensity=${done.tubeIntensity}`);
    record('9', '全程插件零错误', done.errors === 0, `错误 ${done.errors}`);
    record('9', '页面无 JS 报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 第三阶段 [7]：无限画布闭环（文档第六节第 7 项硬指标）
  // 在画布中修改连线规则并热发布至逻辑服务，随后操作 3D 设备：
  // 无需重启前端 3D 底座，设备与连线立刻按新流程图执行联动，画布实时高亮执行路径。
  // -------------------------------------------------------------------------
  if (!only || only.has('7')) {
    console.log('\n── 第三阶段 [7]：无限画布闭环 ──');
    // 前置：把流程图重置为默认完整图谱（上一轮用例可能摘过连线）
    await fetch('http://127.0.0.1:38908/reload?file=' + encodeURIComponent(DEFAULT_FLOW_FILE), { method: 'POST' })
      .then((r) => r.json())
      .then((r) => { if (!r.ok) console.log(`  ⚠️ 重载默认图谱失败：${(r.errors || []).join('; ')}`); })
      .catch((e) => console.log(`  ⚠️ 重载默认图谱请求失败：${e.message}`));
    await fetch('http://127.0.0.1:38908/reset', { method: 'POST' }).catch(() => {});
    await sleep(800);

    // 3D 运行时（flow 模式）
    const page = await newPage();
    await page.goto(`${K}/?manifest=./manifests/flow.manifest.json`, { waitUntil: 'networkidle2' });
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });
    await sleep(800);

    // 页面连上后再重置一次，确保客户端拿到「全线带电」的干净起点
    // （前一轮用例可能把 cab_01 留在分闸态，那样点击会走合闸分支）
    await fetch('http://127.0.0.1:38908/reset', { method: 'POST' }).catch(() => {});
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null, lamp = null;
      rec.group.traverse((o) => {
        if (o.name === 'cab_breaker_pivot') lever = o;
        if (o.name === 'cab_alarm_lamp') lamp = o;
      });
      return lever && Math.abs(lever.rotation.x) < 0.05
        && lamp && lamp.material.emissive.getHexString() === '22ff66';
    });
    await sleep(600);

    // Studio 画布（旁路客户端）
    const studio = await newPage();
    await studio.goto('http://127.0.0.1:38909/', { waitUntil: 'networkidle2' });
    await studio.waitForFunction(() => window.__studio?.state?.flow?.nodes?.length > 0, { timeout: 15000 });
    await sleep(600);

    // 1) 画布已自动读取 manifest 与 meta.capabilities 生成带类型端口的节点
    const studioInit = await studio.evaluate(() => {
      const st = window.__studio.state;
      return {
        nodes: st.flow.nodes.length,
        edges: st.flow.edges.length,
        capsDevices: Object.keys(st.caps.devices || {}),
        capsConnectors: Object.keys(st.caps.connectors || {}),
        capsScenes: Object.keys(st.caps.scenes || {}),
        paletteItems: document.querySelectorAll('.palette__item').length,
        domNodes: document.querySelectorAll('.node').length,
        domEdges: document.querySelectorAll('.edge').length,
        // 实例化节点：由能力清单自动生成（如「cab_01 · 主断路器把手」）
        autoItems: [...document.querySelectorAll('.palette__item--trigger')]
          .map((e) => e.textContent).filter((t) => t.includes('cab_')).length
      };
    });
    record('7', '画布自动读取 meta 生成带类型端口的节点',
      studioInit.nodes > 0 && studioInit.domNodes === studioInit.nodes && studioInit.domEdges === studioInit.edges,
      `${studioInit.nodes} 节点 / ${studioInit.edges} 连线，DOM 渲染 ${studioInit.domNodes}/${studioInit.domEdges}`);
    record('7', '能力清单已从底座同步到画布',
      studioInit.capsDevices.length === 2 && studioInit.capsConnectors.length === 1 && studioInit.capsScenes.length === 1,
      `设备 ${studioInit.capsDevices.join(',')} / 连线 ${studioInit.capsConnectors.join(',')} / 场景 ${studioInit.capsScenes.join(',')}`);
    record('7', '节点库自动生成实例化节点', studioInit.autoItems >= 4,
      `节点库 ${studioInit.paletteItems} 项，其中设备实例 ${studioInit.autoItems} 项`);

    // 2) 原流程：点击 cab_01 断路器 → 分闸 + 下游失电 + 应急照明
    // 关键：必须先把 3D 页面切到前台。headless Chrome 会节流后台页面的
    // requestAnimationFrame，导致内核主循环停摆、动画不推进（与架构无关）。
    await page.bringToFront();
    // 注意：动作是链式传播的（分闸 → 失电 → 下游 → 母线 → 照明 → 告警），
    // 应急照明在链条末端，必须等整条链跑完再断言，不能只看把手到位。
    await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId: 'breaker_main' } });
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null;
      rec.group.traverse((o) => { if (o.name === 'cab_breaker_pivot') lever = o; });
      return lever && lever.rotation.x * 180 / Math.PI > 50;
    });
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      let emerg = null;
      k.scenePlugin.group.traverse((o) => { if (o.name === 'room_emergency_light') emerg = o; });
      return emerg && emerg.intensity > 10;
    });
    const afterTrip = await page.evaluate(() => {
      const k = window.__twin.kernel;
      let emerg = null;
      k.scenePlugin.group.traverse((o) => { if (o.name === 'room_emergency_light') emerg = o; });
      return { emergency: +emerg.intensity.toFixed(1) };
    });
    record('7', '原流程生效：点击断路器 → 分闸 + 应急照明', afterTrip.emergency > 10,
      `应急光 ${afterTrip.emergency}`);

    // 3) 画布追踪：订阅 logic.trace 实时高亮执行路径
    // 在 3D 侧再触发一次操作，观察画布追踪面板是否新增记录
    const traceBefore = await studio.evaluate(() => document.getElementById('insp-trace').children.length);
    await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId: 'door_front' } });
    await sleep(1500);
    const traceInfo = await studio.evaluate(() => {
      const box = document.getElementById('insp-trace');
      return {
        after: box.children.length,
        sample: [...box.children].slice(0, 3).map((c) => c.textContent),
        firing: document.querySelectorAll('.node.is-firing').length,
        flowing: document.querySelectorAll('.edge.is-flowing').length
      };
    });
    record('7', '画布实时高亮执行路径（旁路追踪）',
      traceInfo.after > traceBefore,
      `追踪行 ${traceBefore}→${traceInfo.after}，样本：${traceInfo.sample[0] || ''}`);

    // 4) 在画布中修改连线规则：把「2 号柜失电」从链路中摘掉，然后热发布
    const modified = await studio.evaluate(async () => {
      const st = window.__studio.state;
      const before = st.flow.edges.length;
      // 摘掉 act_deenergize → act_cab2 这条连线（下游不再联动失电）
      st.flow.edges = st.flow.edges.filter((e) => e.from !== 'act_deenergize:done' || e.to !== 'act_cab2:in');
      const r = await window.__studio.publish();
      return { before, after: st.flow.edges.length, ok: r.ok, flowVersion: r.flowVersion, errors: r.errors || [] };
    });
    record('7', '画布修改连线规则并热发布成功',
      modified.ok && modified.after === modified.before - 1,
      `连线 ${modified.before}→${modified.after}，flowVersion=${modified.flowVersion}${modified.errors.length ? `，错误：${modified.errors[0]}` : ''}`);

    // 热发布后图谱变更，Studio 会收到 logic.flowReloaded 并自动重新加载；
    // 等它稳定下来再继续，避免与后续操作竞争
    await sleep(1200);

    // 5) 无需重启 3D 底座：底座仍是同一个页面实例，flowVersion 已递增
    const kernelAlive = await page.evaluate(() => ({
      frame: window.__twin.kernel.frameCount,
      running: window.__twin.kernel._running,
      plugins: window.__twin.kernel.plugins.size
    }));
    record('7', '热发布无需重启前端 3D 底座',
      kernelAlive.running && kernelAlive.frame > 10 && kernelAlive.plugins === 5,
      `底座仍在运行，帧 ${kernelAlive.frame}，插件数 ${kernelAlive.plugins}`);

    // 6) 重置状态后按新流程操作：cab_01 分闸，但 cab_02 不再失电
    // 先关掉 Studio 页面：它的 WebSocket 会在 flowReloaded 时重新拉取并可能触发 /reload，
    // 与下面的重置+点击竞争，导致状态被覆盖。
    await studio.close();

    // /reset 会主动向在线客户端下发快照（instant），无需重连
    await fetch('http://127.0.0.1:38908/reset', { method: 'POST' }).catch(() => {});
    // 等重置快照落地：把手回到 0°（合闸态）且告警灯恢复绿色
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null, lamp = null;
      rec.group.traverse((o) => {
        if (o.name === 'cab_breaker_pivot') lever = o;
        if (o.name === 'cab_alarm_lamp') lamp = o;
      });
      return lever && Math.abs(lever.rotation.x) < 0.05
        && lamp && lamp.material.emissive.getHexString() === '22ff66';
    });
    await sleep(800);

    const beforeClick = await page.evaluate(() => {
      const k = window.__twin.kernel;
      let l = null;
      k.plugins.get('device:cab_01').group.traverse((o) => { if (o.name === 'cab_breaker_pivot') l = o; });
      return +(l.rotation.x * 180 / Math.PI).toFixed(1);
    });
    await injectInteract(page, { type: 'interact.click', payload: { deviceId: 'cab_01', partId: 'breaker_main' } });
    await waitUntil(page, () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null;
      rec.group.traverse((o) => { if (o.name === 'cab_breaker_pivot') lever = o; });
      return lever && lever.rotation.x * 180 / Math.PI > 50;
    });
    await sleep(1500);
    const newBehavior = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const cab2 = k.plugins.get('device:cab_02');
      let lamp = null, led = null;
      cab2.group.traverse((o) => {
        if (o.name === 'cab_alarm_lamp') lamp = o;
        if (o.name === 'cab_power_led') led = o;
      });
      let emerg = null;
      k.scenePlugin.group.traverse((o) => { if (o.name === 'room_emergency_light') emerg = o; });
      return {
        cab1Lever: (() => {
          let l = null;
          k.plugins.get('device:cab_01').group.traverse((o) => { if (o.name === 'cab_breaker_pivot') l = o; });
          return +(l.rotation.x * 180 / Math.PI).toFixed(1);
        })(),
        cab2Lamp: `#${lamp.material.emissive.getHexString()}`,
        cab2Led: `#${led.material.emissive.getHexString()}`,
        emergency: +emerg.intensity.toFixed(1),
        errors: [...k.plugins.values()].reduce((s, p) => s + p.errors.length, 0)
      };
    });
    record('7', '新流程立即生效：cab_01 分闸',
      newBehavior.cab1Lever > 50,
      `把手 ${beforeClick}° → ${newBehavior.cab1Lever}°`);
    record('7', '新流程已改变联动：cab_02 不再失电（连线已摘除）',
      newBehavior.cab2Lamp === '#22ff66' && newBehavior.cab2Led === '#22ff66',
      `cab_02 告警灯 ${newBehavior.cab2Lamp} / 带电 LED ${newBehavior.cab2Led}（原流程会变红）`);
    record('7', '下游链路断开后，房间照明不再切应急',
      newBehavior.emergency < 1, `应急光 ${newBehavior.emergency}（原流程为 18）`);
    record('7', '全程插件零错误', newBehavior.errors === 0, `错误 ${newBehavior.errors}`);

    // 7) 恢复原流程，确认可反复热发布（重新打开 Studio）
    const studio2 = await newPage();
    await studio2.goto('http://127.0.0.1:38909/', { waitUntil: 'networkidle2' });
    await studio2.waitForFunction(() => window.__studio?.state?.flow?.nodes?.length > 0, { timeout: 15000 });
    await sleep(500);
    const restored = await studio2.evaluate(async () => {
      const st = window.__studio.state;
      const has = st.flow.edges.some((e) => e.from === 'act_deenergize:done' && e.to === 'act_cab2:in');
      if (!has) st.flow.edges.push({ id: 'e_restore', from: 'act_deenergize:done', to: 'act_cab2:in' });
      const r = await window.__studio.publish();
      return { ok: r.ok, flowVersion: r.flowVersion, edges: st.flow.edges.length };
    });
    record('7', '可反复热发布（恢复原流程）', restored.ok, `flowVersion=${restored.flowVersion}，连线 ${restored.edges}`);

    // 8) 编排层红线：画布拒绝未声明的底层 3D 操作
    const redline = await studio2.evaluate(async () => {
      const st = window.__studio.state;
      st.flow.nodes.push({
        id: 'evil', type: 'deviceAction', label: '改 Mesh 旋转角', position: [100, 900],
        config: { deviceId: 'cab_01', action: 'setMeshRotationY', params: { deg: 45 } }
      });
      const r = await window.__studio.validateOnServer();
      st.flow.nodes = st.flow.nodes.filter((n) => n.id !== 'evil');
      return { ok: r.ok, errors: r.errors || [] };
    });
    record('7', '编排层红线：拒绝未声明的底层 3D 操作节点',
      redline.ok === false && redline.errors.some((e) => e.includes('未声明动作')),
      redline.errors[0] || '');

    record('7', '页面无 JS 报错',
      page._errors.length === 0 && studio._errors.length === 0 && studio2._errors.length === 0,
      [...page._errors, ...studio._errors, ...studio2._errors].slice(0, 2).join(' | '));

    await studio2.close();
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 第四阶段 [10]：资产注册中心
  // -------------------------------------------------------------------------
  if (!only || only.has('10')) {
    console.log('\n── 第四阶段 [10]：资产注册中心 ──');

    const health = await fetch('http://127.0.0.1:38910/health').then((r) => r.json());
    record('10', '资产中心已扫描全部插件',
      health.assetCount >= 7 && health.versionCount >= 9,
      `${health.assetCount} 个资产 / ${health.versionCount} 个版本`);

    const all = await fetch('http://127.0.0.1:38910/assets').then((r) => r.json());
    const types = new Set(all.assets.map((a) => a.type));
    record('10', '覆盖四种插件类型',
      ['scene', 'device', 'interaction', 'connector'].every((t) => types.has(t)),
      `类型：${[...types].join(', ')}`);

    // 版本兼容矩阵
    const cab = all.assets.find((a) => a.name === 'hv-cabinet');
    const v9 = cab?.versions.find((v) => v.version.startsWith('9'));
    const v1 = cab?.versions.find((v) => v.version.startsWith('1'));
    record('10', '版本兼容矩阵正确识别不兼容版本',
      v9 && !v9.compatibility.ok && v1 && v1.compatibility.ok,
      v9 ? `v9：${v9.compatibility.reasons[0]}` : 'v9 未找到');

    // 兼容筛选
    const compat = await fetch('http://127.0.0.1:38910/assets?compatible=1').then((r) => r.json());
    const cabCompat = compat.assets.find((a) => a.name === 'hv-cabinet');
    record('10', '按兼容性筛选可用版本',
      cabCompat && cabCompat.versions.every((v) => v.compatibility.ok) && !cabCompat.versions.some((v) => v.version.startsWith('9')),
      `hv-cabinet 可用版本：${cabCompat?.versions.map((v) => v.version).join(', ')}`);

    // 能力关键字检索
    const q = await fetch('http://127.0.0.1:38910/assets?q=' + encodeURIComponent('断路器')).then((r) => r.json());
    record('10', '按能力关键字检索',
      q.count >= 1 && q.assets.some((a) => a.name === 'hv-cabinet'),
      `「断路器」命中 ${q.count} 个：${q.assets.map((a) => a.name).join(', ')}`);

    // 按类型筛选
    const devs = await fetch('http://127.0.0.1:38910/assets?type=device').then((r) => r.json());
    record('10', '按类型筛选',
      devs.assets.every((a) => a.type === 'device') && devs.count >= 2,
      `设备资产 ${devs.count} 个`);

    // 能力说明书完整性
    const hv = devs.assets.find((a) => a.name === 'hv-cabinet');
    const caps = hv?.capabilities || {};
    record('10', '能力说明书完整（parts / actions / states / sockets / viewpoints）',
      (caps.parts?.length || 0) >= 3 && (caps.actions?.length || 0) >= 5
        && Object.keys(caps.states || {}).length >= 5
        && (hv.sockets?.length || 0) >= 2 && Object.keys(hv.viewpoints || {}).length >= 2,
      `parts ${caps.parts?.length} / actions ${caps.actions?.length} / states ${Object.keys(caps.states || {}).length} / sockets ${hv.sockets?.length} / viewpoints ${Object.keys(hv.viewpoints || {}).length}`);

    // 插件 URL 可直接加载（资产中心给的 URL 必须真实可用）
    const urlOk = await fetch(v1.url, { method: 'GET' }).then((r) => r.ok).catch(() => false);
    record('10', '资产中心给出的插件 URL 可直接加载', urlOk, v1.url);

    // 上传 Quality Gate 报告
    const report = { pass: true, checks: [{ name: '三角面数', pass: true, value: 872 }], at: new Date().toISOString() };
    const up = await fetch('http://127.0.0.1:38910/report/device/hv-cabinet/1.0.0', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report)
    }).then((r) => r.json());
    const detail = await fetch('http://127.0.0.1:38910/assets/device/hv-cabinet/1.0.0').then((r) => r.json());
    record('10', 'Quality Gate 体检报告可托管与查询',
      up.ok && detail.report?.pass === true,
      `报告已挂到 v${detail.version}：pass=${detail.report?.pass}`);
  }

  // -------------------------------------------------------------------------
  // 第四阶段 [11]：3D 可视化装配台
  // -------------------------------------------------------------------------
  if (!only || only.has('11')) {
    console.log('\n── 第四阶段 [11]：3D 可视化装配台 ──');
    const page = await newPage();
    await page.goto('http://127.0.0.1:38911/', { waitUntil: 'networkidle2' });
    await page.bringToFront();
    await page.waitForFunction(() => window.__asm?.state?.scene?.slots?.length > 0, { timeout: 20000 });
    await sleep(1200);

    const init = await page.evaluate(() => {
      const st = window.__asm.state;
      return {
        scene: st.scene?.name,
        slots: st.scene?.slots?.map((s) => s.slotId),
        assets: st.assets.length,
        assetTypes: [...new Set(st.assets.map((a) => a.type))],
        domAssets: document.querySelectorAll('.asset').length,
        manifest: window.__asm.buildManifest()
      };
    });
    record('11', '装配台加载场景并渲染锚点占位',
      !!init.scene && init.slots?.length === 2 && init.slots.every((s) => s.startsWith('slot_')),
      `场景 ${init.scene}，锚点 ${init.slots?.join(', ')}`);
    record('11', '资产目录来自资产中心',
      init.assets >= 7 && init.assetTypes.length === 4,
      `${init.assets} 个资产，类型 ${init.assetTypes.join('/')}`);

    // 放置设备并磁吸
    const placed = await page.evaluate(async () => {
      const asm = window.__asm;
      const dev = await asm.placeDevice('hv-cabinet', '1.0.0');
      const slot = asm.state.scene.slots[0];
      asm.snapToSlot(dev, slot);
      asm.select({ kind: 'device', uid: dev.uid });
      const p = dev.group.position;
      return {
        id: dev.id,
        slotId: dev.slotId,
        pos: [p.x, p.y, p.z],
        slotPos: slot.position,
        sockets: dev.meta.sockets?.length || 0,
        hasInstance: !!dev.instance
      };
    });
    record('11', '设备可放置且真实插件已挂载',
      placed.hasInstance && placed.sockets >= 2,
      `${placed.id}：sockets ${placed.sockets}，实例 ${placed.hasInstance}`);
    record('11', '磁吸对齐锚点坐标与朝向',
      placed.slotId === 'slot_cab_01'
        && Math.abs(placed.pos[0] - placed.slotPos[0]) < 1e-6
        && Math.abs(placed.pos[1] - placed.slotPos[1]) < 1e-6
        && Math.abs(placed.pos[2] - placed.slotPos[2]) < 1e-6,
      `设备 ${placed.pos.map((n) => n.toFixed(2)).join(', ')} = 锚点 ${placed.slotPos.map((n) => n.toFixed(2)).join(', ')}`);

    // 放第二台并建立连线
    const wired = await page.evaluate(async () => {
      const asm = window.__asm;
      const dev2 = await asm.placeDevice('hv-cabinet', '1.0.0');
      asm.snapToSlot(dev2, asm.state.scene.slots[1]);
      asm.addConnector(null, null, `${asm.state.devices[0].id}:bus_out`, `${dev2.id}:bus_in`);
      const m = asm.buildManifest();
      return {
        devices: m.devices?.length,
        connectors: m.connectors?.length,
        from: m.connectors?.[0]?.from,
        to: m.connectors?.[0]?.to,
        slots: m.devices?.map((d) => d.slotId),
        manifest: m
      };
    });
    record('11', '拖端口建立连线并写入 manifest',
      wired.connectors === 1 && wired.from.includes('bus_out') && wired.to.includes('bus_in'),
      `${wired.from} → ${wired.to}`);
    record('11', '导出 manifest 结构完整',
      wired.devices === 2 && wired.slots.every(Boolean)
        && wired.manifest.scene?.url && wired.manifest.interaction?.url && wired.manifest.logic?.url,
      `devices ${wired.devices}（slotId: ${wired.slots.join(', ')}）+ scene/interaction/logic 齐全`);

    // 不兼容版本被拦截
    const blocked = await page.evaluate(async () => {
      const before = window.__asm.state.devices.length;
      await window.__asm.placeDevice('hv-cabinet', '9.0.0');
      return { before, after: window.__asm.state.devices.length, status: document.getElementById('tb-status').textContent };
    });
    record('11', '装配台拦截不兼容版本',
      blocked.after === blocked.before && blocked.status.includes('不兼容'),
      blocked.status);

    record('11', '页面无 JS 报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  // -------------------------------------------------------------------------
  // 第四阶段 [12]：交互插件终端热切换（pc-orbit ↔ touch-orbit）
  // -------------------------------------------------------------------------
  if (!only || only.has('12')) {
    console.log('\n── 第四阶段 [12]：交互插件终端热切换 ──');
    await resetLogic();

    // 先用 pc-orbit 启动
    const page = await newPage();
    await page.goto(`${K}/`, { waitUntil: 'networkidle2' });
    await page.bringToFront();
    await waitAssembled(page);
    await page.waitForFunction(() => window.__twin.kernel.gateway?.connected, { timeout: 15000 });
    await sleep(600);

    const before = await page.evaluate(() => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('interaction:pc-orbit');
      const canvas = k.renderer.domElement;
      return {
        name: rec?.meta?.name,
        inputs: rec?.meta?.capabilities?.inputs,
        touchAction: canvas.style.touchAction || '(默认)',
        listeners: rec?.instance ? 'mounted' : 'none',
        plugins: k.plugins.size
      };
    });
    record('12', '初始为 PC 键鼠交互插件',
      before.name === 'pc-orbit' && before.inputs.includes('mouse'),
      `${before.name}，inputs: ${before.inputs.join('/')}`);

    // 热切换到 touch-orbit（不改场景与设备）
    // 交互插件换 id：先卸载旧的 pc-orbit，再挂载 touch-orbit
    const swapped = await page.evaluate(async () => {
      const k = window.__twin.kernel;
      await k.unmountPlugin('interaction', 'pc-orbit');
      const rec = await k.mountPlugin({
        type: 'interaction',
        id: 'touch-orbit',
        url: 'http://127.0.0.1:38903/touch-orbit/v1/index.js',
        config: {}
      });
      await new Promise((res) => setTimeout(res, 600));
      const canvas = k.renderer.domElement;
      return {
        ok: !!rec?.mounted,
        name: rec?.meta?.name,
        inputs: rec?.meta?.capabilities?.inputs,
        touchAction: canvas.style.touchAction,
        oldGone: !k.plugins.get('interaction:pc-orbit'),
        deviceCount: [...k.plugins.values()].filter((p) => p.type === 'device' && p.mounted).length,
        errors: [...k.plugins.values()].reduce((s, p) => s + p.errors.length, 0)
      };
    });
    record('12', '热切换到移动端触控插件',
      swapped.ok && swapped.name === 'touch-orbit' && swapped.inputs.includes('touch'),
      `${swapped.name}，inputs: ${swapped.inputs?.join('/')}`);
    record('12', '旧交互插件已卸载（无残留）', swapped.oldGone, 'pc-orbit 已移除');
    record('12', '触控插件接管 canvas 手势（touch-action: none）',
      swapped.touchAction === 'none', `touch-action=${swapped.touchAction}`);
    record('12', '场景与设备不受影响',
      swapped.deviceCount === 2 && swapped.errors === 0,
      `设备 ${swapped.deviceCount} 台，错误 ${swapped.errors}`);

    // 模拟真实触摸事件 → 应产生 interact.click 并驱动逻辑
    const seqBefore = await page.evaluate(() => window.__twin.kernel.gateway.sentCount);
    const touched = await page.evaluate(async () => {
      const k = window.__twin.kernel;
      const rec = k.plugins.get('device:cab_01');
      let lever = null;
      rec.group.traverse((o) => { if (o.name === 'cab_breaker_lever') lever = o; });
      if (!lever) return { error: '找不到 cab_breaker_lever' };

      // 把手可能不是 Mesh（是 Group），取其世界位置
      const pos = lever.getWorldPosition(new (k.camera.position.constructor)());
      const proj = pos.clone().project(k.camera);
      const rect = k.renderer.domElement.getBoundingClientRect();
      const cx = rect.left + (proj.x * 0.5 + 0.5) * rect.width;
      const cy = rect.top + (-proj.y * 0.5 + 0.5) * rect.height;

      const canvas = k.renderer.domElement;
      const mkTouch = (id, x, y) => new Touch({ identifier: id, target: canvas, clientX: x, clientY: y });
      canvas.dispatchEvent(new TouchEvent('touchstart', {
        touches: [mkTouch(1, cx, cy)], changedTouches: [mkTouch(1, cx, cy)], bubbles: true, cancelable: true
      }));
      canvas.dispatchEvent(new TouchEvent('touchend', {
        touches: [], changedTouches: [mkTouch(1, cx, cy)], bubbles: true, cancelable: true
      }));
      await new Promise((r) => setTimeout(r, 1200));
      return {
        cx: Math.round(cx), cy: Math.round(cy),
        sent: k.gateway.sentCount
      };
    });
    record('12', '模拟触摸产生 interact.click 事件',
      touched.sent > seqBefore, `网关发送 ${seqBefore} → ${touched.sent}（触摸点 ${touched.cx},${touched.cy}）`);

    // 切回 pc-orbit，确认可反复热切换且 touch-orbit 无残留
    // 注意：three 的 OrbitControls 构造时会自己设 touchAction='none'（见 OrbitControls.js:204），
    // 所以 pc-orbit 挂载后 canvas 本来就是 none——这是正确行为，不是 touch-orbit 的残留。
    // 这里验证的是「touch-orbit 已彻底卸载」而非样式值本身。
    const back = await page.evaluate(async () => {
      const k = window.__twin.kernel;
      await k.unmountPlugin('interaction', 'touch-orbit');
      const afterUnmount = k.renderer.domElement.style.touchAction;
      const rec = await k.mountPlugin({
        type: 'interaction',
        id: 'pc-orbit',
        url: 'http://127.0.0.1:38903/pc-orbit/v1/index.js',
        config: { camera: { position: [0, 3.4, 7.6], target: [0, 1.1, 0] } }
      });
      await new Promise((res) => setTimeout(res, 600));
      return {
        name: rec?.meta?.name,
        afterUnmount,
        touchGone: !k.plugins.get('interaction:touch-orbit'),
        pluginCount: k.plugins.size,
        errors: [...k.plugins.values()].reduce((s, p) => s + p.errors.length, 0)
      };
    });
    record('12', 'touch-orbit 卸载时还原了自己设置的 canvas 样式',
      back.afterUnmount !== 'none',
      `卸载后 touch-action=${back.afterUnmount === '' ? '(已还原为空)' : back.afterUnmount}`);
    record('12', '可切回 PC 交互且无残留',
      back.name === 'pc-orbit' && back.touchGone && back.errors === 0,
      `${back.name}，插件数 ${back.pluginCount}，错误 ${back.errors}`);
    record('12', '页面无 JS 报错', page._errors.length === 0, page._errors.slice(0, 2).join(' | '));
    await page.close();
  }

  await browser.close();

  // -------------------------------------------------------------------------
  console.log('\n════════ 验收汇总 ════════');
  const byId = {};
  for (const r of results) {
    byId[r.id] = byId[r.id] || { pass: 0, fail: 0 };
    if (r.pass) byId[r.id].pass += 1; else byId[r.id].fail += 1;
  }
  const names = {
    1: '单插件独立开发', 2: '性能与显存准入体检', 3: '跨场景无缝复用',
    4: '设备版本热升级与兼容校验', 5: '故障隔离降级', 6: '逻辑/交互热切换与重连同步',
    7: '第三阶段：无限画布闭环',
    8: '第二阶段：Connector 跨设备连线', 9: '第二阶段：逻辑服务热替换（monitor↔drill）',
    10: '第四阶段：资产注册中心', 11: '第四阶段：3D 可视化装配台', 12: '第四阶段：交互插件终端热切换'
  };
  let totalPass = 0, totalFail = 0;
  for (const id of Object.keys(names)) {
    const s = byId[id];
    if (!s) { console.log(`  ⬜ [${id}] ${names[id]} — 未执行`); continue; }
    totalPass += s.pass; totalFail += s.fail;
    console.log(`  ${s.fail === 0 ? '✅' : '❌'} [${id}] ${names[id]} — ${s.pass}/${s.pass + s.fail}`);
  }
  console.log(`\n  合计：${totalPass} 通过 / ${totalFail} 失败`);
  console.log('  注：文档第六节 7 项硬指标已全部覆盖（含无限画布闭环）。\n');
  process.exit(totalFail === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error('\n❌ e2e 失败：', e.message);
  if (browser) await browser.close().catch(() => {});
  process.exit(1);
});
