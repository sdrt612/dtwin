/**
 * 调试探针：打开指定 URL，打印所有 console / pageerror / 网络失败。
 * 用法：node tools/probe.mjs "<url>" [waitMs]
 */
import puppeteer from 'puppeteer-core';

const url = process.argv[2];
const waitMs = Number(process.argv[3] || 6000);
const chromePath = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: 'new',
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1440,900']
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });

page.on('console', (m) => console.log(`[console.${m.type()}]`, m.text()));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('requestfailed', (r) => console.log('[requestfailed]', r.url(), r.failure()?.errorText));
page.on('response', (r) => {
  if (r.status() >= 400) console.log(`[http ${r.status()}]`, r.url());
});

await page.goto(url, { waitUntil: 'networkidle2' });
await new Promise((r) => setTimeout(r, waitMs));

const state = await page.evaluate(() => ({
  hasTwin: !!window.__twin,
  plugins: window.__twin?.kernel ? [...window.__twin.kernel.plugins.keys()] : null,
  frame: window.__twin?.kernel?.frameCount,
  status: document.getElementById('topbar-status')?.textContent,
  sandboxStatus: document.getElementById('sandbox-status')?.textContent,
  sandboxRec: !!window.__twin?.sandbox?.rec,
  webgl: (() => {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch (e) { return String(e); }
  })()
}));
console.log('\n[state]', JSON.stringify(state, null, 2));

await browser.close();
