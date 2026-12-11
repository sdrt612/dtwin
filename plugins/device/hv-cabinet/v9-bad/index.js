/**
 * 故意不兼容的设备插件版本：验证底座「版本兼容校验强制拦截」。
 * 声明需要 three >= 0.180.0，而底座提供 0.170.0 → 应被拦截并降级为报错占位盒，不崩溃。
 */

import { meta as v1Meta, createPlugin as createV1 } from '../v1/index.js';

export const meta = {
  ...v1Meta,
  version: '9.0.0',
  label: '10kV 高压开关柜（不兼容版本，用于拦截测试）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.180.0' // 底座是 0.170.0，必然不满足
  }
};

export function createPlugin() {
  return createV1();
}
