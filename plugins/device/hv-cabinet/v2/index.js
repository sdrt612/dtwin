/**
 * 设备插件 v2：验证「设备版本热升级」。
 * 与 v1 完全相同的协议契约（parts / actions / states / sockets / viewpoints 不变），
 * 仅改变外观（配色 + 顶部状态灯柱）与版本号。
 * 底座刷新后应无痛切换，其余模块零改动。
 */

import * as THREE from 'three';
import { Layers } from '@twin/sdk';
import { meta as v1Meta, createPlugin as createV1 } from '../v1/index.js';

export const meta = {
  ...v1Meta,
  version: '2.0.0',
  label: '10kV 高压开关柜（v2 配色 + 状态灯柱）',
  engineCompatibility: {
    sdk: '^1.0.0',
    three: '>=0.165.0 <0.175.0'
  }
};

export function createPlugin() {
  const inner = createV1();
  const own = { geos: [], mats: [] };

  return {
    ownsTransform: true,

    async mount(ctx, config) {
      await inner.mount(ctx, config);

      // v2 外观：柜体改深蓝灰涂装
      ctx.group.traverse((o) => {
        if (!o.isMesh) return;
        if (o.name === 'cab_body') {
          o.material.color.setHex(0x3d5a80);
          o.material.metalness = 0.55;
          o.material.roughness = 0.38;
        }
        if (o.name === 'cab_door') {
          o.material.color.setHex(0x4a6fa5);
        }
      });

      // v2 新增：柜顶状态灯柱（自发光，不占光源配额）
      const poleGeo = new THREE.CylinderGeometry(0.02, 0.02, 0.16, 12);
      poleGeo.translate(0, 0.08, 0);
      const poleMat = new THREE.MeshStandardMaterial({ color: 0x2b3038, roughness: 0.4, metalness: 0.8 });
      const beaconGeo = new THREE.CylinderGeometry(0.045, 0.045, 0.09, 20);
      beaconGeo.translate(0, 0.205, 0);
      const beaconMat = new THREE.MeshStandardMaterial({
        color: 0x0a2a12, emissive: 0x22ff66, emissiveIntensity: 2.2, roughness: 0.3
      });
      own.geos.push(poleGeo, beaconGeo);
      own.mats.push(poleMat, beaconMat);

      const pole = new THREE.Mesh(poleGeo, poleMat);
      pole.name = 'cab_v2_beacon_pole';
      pole.position.set(0.28, 2.0, 0.28);
      pole.layers.set(Layers.STATIC);
      ctx.group.add(pole);

      const beacon = new THREE.Mesh(beaconGeo, beaconMat);
      beacon.name = 'cab_v2_beacon';
      beacon.position.set(0.28, 2.0, 0.28);
      beacon.layers.set(Layers.STATIC);
      ctx.group.add(beacon);

      ctx.log('info', 'v2 外观已应用（深蓝涂装 + 状态灯柱）');
    },

    update(dt, elapsed) {
      inner.update(dt, elapsed);
    },

    onCommand(cmd) {
      inner.onCommand(cmd);
    },

    async unmount() {
      await inner.unmount();
      for (const g of own.geos) g.dispose();
      for (const m of own.mats) m.dispose();
      own.geos.length = 0;
      own.mats.length = 0;
    }
  };
}
