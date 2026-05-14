// Playwright pipeline -- captures every slide as a PNG into ./screenshots/
// Spawns the Bun static server, navigates to each slide via the URL hash,
// hides the HUD, waits for fonts + charts, and saves the file.
//
// Run with: bun run screenshot.ts
//   ENV:
//     WIDTH=1600    viewport width
//     HEIGHT=900    viewport height
//     SLIDES=...    comma-separated 1-based slide numbers (default: all)

import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { existsSync, mkdirSync, rmSync } from "node:fs";

const ROOT = resolve(import.meta.dir);
const PORT = 4321;
const W = Number(process.env.WIDTH ?? 1600);
const H = Number(process.env.HEIGHT ?? 1000);
const TOTAL = 12;
const wanted = (process.env.SLIDES ?? "")
  .split(",").map(s => s.trim()).filter(Boolean).map(Number);
const slides = wanted.length ? wanted : Array.from({ length: TOTAL }, (_, i) => i + 1);

const outDir = resolve(ROOT, "screenshots");
if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// boot server
const srv = spawn("bun", ["run", "server.ts"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
srv.stdout.on("data", d => process.stdout.write(`[srv] ${d}`));
srv.stderr.on("data", d => process.stderr.write(`[srv:err] ${d}`));

// wait for server
async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/`);
      if (r.ok) return;
    } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("server did not start");
}

try {
  await waitForServer();

  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: W, height: H },
    deviceScaleFactor: 2,  // crisp screenshots
  });
  const page = await ctx.newPage();

  page.on("console", msg => {
    const t = msg.type();
    if (t === "error" || t === "warning") {
      console.log(`[page:${t}]`, msg.text());
    }
  });

  for (const n of slides) {
    await page.goto(`http://localhost:${PORT}/#${n}`, { waitUntil: "networkidle" });
    await page.evaluate(() => document.body.classList.add("screenshot-mode"));
    // ensure correct slide is active (URL hash + JS go())
    await page.evaluate((idx) => {
      // @ts-ignore
      if (window.__granite) window.__granite.go(idx - 1, false);
    }, n);
    // wait for fonts + chart render
    await page.evaluate(() => (document as any).fonts?.ready);
    await page.waitForTimeout(900);
    if (n === 11) {
      // donut may not have rendered before this slide was first activated
      await page.evaluate(() => (window as any).__granite?.rebuild?.());
      await page.waitForTimeout(600);
    }
    const file = resolve(outDir, `slide-${String(n).padStart(2, "0")}.png`);
    await page.screenshot({ path: file, fullPage: false });
    console.log(`+ ${file}`);
  }

  await browser.close();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  srv.kill("SIGINT");
}
