/**
 * 一键启动全部独立服务（各自独立端口 = 独立部署形态）。
 *
 *   kernel       38900  微内核底座宿主（含 vendor three + sandbox）
 *   scene        38901  场景插件服务
 *   device       38902  设备插件服务
 *   interaction  38903  交互插件服务
 *   logic        38904  逻辑微服务（ws）
 *
 * 开关：
 *   --only=kernel,device              只启动指定服务（独立开发时用）
 *   --down=device|scene|interaction   模拟某插件服务 404
 *   --poison=device|scene             模拟某插件脚本崩溃
 *   --down=logic                      不启动逻辑服务（验证纯本地回环）
 *
 * 独立开发设备插件：
 *   node tools/dev.mjs --only=kernel,device
 */

import { fileURLToPath } from 'node:url';
import { startStatic } from './serve.mjs';
import { startLogicServer } from '../services/logic/server.mjs';
import { startDrillServer } from '../services/logic/drill.mjs';
import { startFlowServer } from '../services/logic/flow.mjs';
import { startRegistryServer } from '../services/registry/registry.mjs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    return m ? [m[1], m[2] ?? '1'] : [a, '1'];
  })
);

// 用 fileURLToPath 正确解码中文路径（不能直接用 .pathname，会留下 %E5%8F%AF... 编码）
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const requestedBase = args['port-base'];
const PORT_BASE = requestedBase === undefined ? 38900 : Number(requestedBase);
if (!Number.isInteger(PORT_BASE) || PORT_BASE < 1200 || PORT_BASE > 1289) {
  console.error('端口基址必须是 1200–1289 的整数，确保全部 12 个服务均落在 1200–1300');
  process.exit(1);
}

const PORTS = {
  kernel: PORT_BASE,
  scene: PORT_BASE + 1,
  device: PORT_BASE + 2,
  interaction: PORT_BASE + 3,
  logic: PORT_BASE + 4,
  poison: PORT_BASE + 5, // 返回会 throw 的模块，用于验证「脚本异常隔离」
  connector: PORT_BASE + 6, // 连线/特效插件服务
  drill: PORT_BASE + 7, // 第二套逻辑服务（故障应急演练），用于验证逻辑热替换
  flow: PORT_BASE + 8, // 第三套逻辑服务：flow.json 图谱执行
  studio: PORT_BASE + 9, // 2D 无限画布 Flow 编辑器
  registry: PORT_BASE + 10, // 资产注册中心
  assembler: PORT_BASE + 11 // 3D 可视化装配台
};

const down = (args.down || '').split(',').filter(Boolean);
const poison = (args.poison || '').split(',').filter(Boolean);
// --only=kernel,device → 只起这些服务（独立开发单类插件时用）
const only = args.only ? args.only.split(',').filter(Boolean) : null;
const want = (name) => !only || only.includes(name);

const services = [];

async function boot() {
  console.log('── Twin MVP 开发环境 ─────────────────────────────');
  if (only) console.log(`只启动：${only.join(', ')}`);

  // 内核宿主额外挂载：/sdk/ → packages/sdk（Import Maps 的 '@twin/sdk'）、/manifests/ → manifests
  if (want('kernel')) {
    services.push(await startStatic(`${ROOT}packages/kernel`, PORTS.kernel, {
      mounts: [
        { prefix: '/sdk/', dir: `${ROOT}packages/sdk` },
        { prefix: '/manifests/', dir: `${ROOT}manifests` }
      ]
    }));
  }
  if (want('scene')) {
    services.push(await startStatic(`${ROOT}plugins/scene`, PORTS.scene, { down: down.includes('scene'), poison: poison.includes('scene') }));
  }
  if (want('device')) {
    services.push(await startStatic(`${ROOT}plugins/device`, PORTS.device, { down: down.includes('device'), poison: poison.includes('device') }));
  }
  if (want('interaction')) {
    services.push(await startStatic(`${ROOT}plugins/interaction`, PORTS.interaction, { down: down.includes('interaction') }));
  }
  if (want('connector')) {
    services.push(await startStatic(`${ROOT}plugins/connector`, PORTS.connector, { down: down.includes('connector') }));
  }

  // 故障注入专用：与设备服务同目录，但所有 .js 返回会抛错的模块
  if (want('poison')) {
    services.push(await startStatic(`${ROOT}plugins/device`, PORTS.poison, { poison: true, quiet: true }));
  }

  if (want('logic') && !down.includes('logic')) {
    const logic = await startLogicServer({ port: PORTS.logic, mode: args.mode || 'monitor' });
    services.push(logic);
  } else if (down.includes('logic')) {
    console.log('[logic] 已按 --down=logic 跳过启动');
  }

  // 第二套逻辑服务：故障应急演练。与 monitor 同协议、规则完全不同，
  // 用于验证「保持场景与设备不变，仅切 logic WebSocket 地址即可热替换业务逻辑」。
  if (want('drill') && !down.includes('drill')) {
    const drill = await startDrillServer({ port: PORTS.drill });
    services.push(drill);
  }

  // 第三套逻辑服务：flow.json 图谱执行（业务规则完全数据驱动，支持热加载）
  if (want('flow') && !down.includes('flow')) {
    const flow = await startFlowServer({ port: PORTS.flow });
    services.push(flow);
  }

  // 2D 无限画布 Flow 编辑器（只读旁路客户端 + 热发布入口）
  if (want('studio')) {
    services.push(await startStatic(`${ROOT}packages/studio`, PORTS.studio));
  }

  // 资产注册中心：扫描插件目录，汇总版本兼容矩阵、能力说明书、Quality Gate 报告
  if (want('registry')) {
    services.push(await startRegistryServer({ port: PORTS.registry, pluginsRoot: `${ROOT}plugins` }));
  }

  // 3D 可视化装配台：拖拽磁吸生成 manifest.json
  if (want('assembler')) {
    services.push(await startStatic(`${ROOT}packages/assembler`, PORTS.assembler, {
      mounts: [
        { prefix: '/sdk/', dir: `${ROOT}packages/sdk` },
        { prefix: '/kernel/', dir: `${ROOT}packages/kernel` }
      ]
    }));
  }

  console.log('');
  if (want('kernel')) {
    console.log(`  运行时（完整闭环）  http://127.0.0.1:${PORTS.kernel}/?portBase=${PORT_BASE}`);
    console.log(`  设备 Sandbox        http://127.0.0.1:${PORTS.kernel}/?debug=device&url=http://127.0.0.1:${PORTS.device}/hv-cabinet/v1/index.js`);
    console.log(`  场景 Sandbox        http://127.0.0.1:${PORTS.kernel}/?debug=scene&url=http://127.0.0.1:${PORTS.scene}/power-room/v1/index.js`);
  }
  if (want('logic') && !down.includes('logic')) {
    console.log(`  逻辑健康检查        http://127.0.0.1:${PORTS.logic}/health`);
  }
  if (want('studio')) {
    console.log(`  Flow 编辑器         http://127.0.0.1:${PORTS.studio}/`);
  }
  if (want('registry')) {
    console.log(`  资产注册中心        http://127.0.0.1:${PORTS.registry}/assets`);
  }
  if (want('assembler')) {
    console.log(`  3D 装配台           http://127.0.0.1:${PORTS.assembler}/`);
  }
  if (want('flow') && !down.includes('flow')) {
    console.log(`  flow 运行时         http://127.0.0.1:${PORTS.kernel}/?manifest=./manifests/flow.manifest.json&portBase=${PORT_BASE}`);
  }
  if (only) {
    console.log('');
    console.log('  提示：只启动了部分服务，manifest 里的其他插件 URL 会 404（属预期，底座会降级占位盒）。');
  }
  console.log('');
  console.log('  Ctrl+C 结束');
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n关闭全部服务…');
  for (const s of services.reverse()) {
    try { await s.close(); } catch (e) { /* noop */ }
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

boot().catch((e) => {
  console.error('启动失败：', e.message);
  process.exit(1);
});
