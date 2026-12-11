/**
 * 截图工具：打开指定 URL 并截图，用于人工确认视觉效果。
 * 用法：node tools/shot.mjs "<url>" <out.png> [waitMs] [evalJs]
 */
import puppeteer from 'puppeteer-core';

const [url, out, waitMs = '4000', evalJs = ''] = process.argv.slice(2);
const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new',
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1440,900']
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(url, { waitUntil: 'networkidle2' });
// headless Chrome 会节流后台页面的 requestAnimationFrame，导致内核主循环停摆、
// 动画不推进。必须把页面切到前台。
await page.bringToFront();
await new Promise((r) => setTimeout(r, Number(waitMs)));
if (evalJs) {
  await page.evaluate(evalJs);
  await new Promise((r) => setTimeout(r, 1800));
}
await page.screenshot({ path: out });
console.log('saved', out);
await browser.close();
