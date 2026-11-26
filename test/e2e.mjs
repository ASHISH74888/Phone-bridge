/**
 * End-to-end test with two real browser windows talking WebRTC through the real server.
 * Usage: node test/e2e.mjs   (needs Google Chrome or Microsoft Edge installed)
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startServer } from './helpers.mjs';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const executablePath = CANDIDATES.find((p) => fs.existsSync(p));
if (!executablePath) throw new Error('No Chrome/Edge found. Set CHROME_PATH.');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p2p-e2e-'));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function makeFile(name, size) {
  const file = path.join(tmp, name);
  const fd = fs.openSync(file, 'w');
  const block = crypto.randomBytes(Math.min(size, 4 * 1024 * 1024));
  for (let written = 0; written < size; ) {
    const n = Math.min(block.length, size - written);
    fs.writeSync(fd, block, 0, n);
    written += n;
  }
  fs.closeSync(fd);
  return file;
}

let passed = 0;
async function check(name, fn) {
  const t = performance.now();
  await fn();
  passed++;
  console.log(`  ✔ ${name} (${Math.round(performance.now() - t)} ms)`);
}

const server = await startServer();
const browser = await chromium.launch({ executablePath, headless: true });
const errors = [];

async function newPage(label) {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && errors.push(`${label} console: ${m.text()}`));
  return page;
}

/** Download a received file through the real "Download" button and return its path. */
async function downloadReceived(page, name) {
  const row = page.locator('#inList li', { hasText: name });
  await row.locator('.sub', { hasText: 'Received' }).waitFor({ timeout: 120_000 });
  const [download] = await Promise.all([page.waitForEvent('download'), row.getByRole('button', { name: 'Download' }).click()]);
  const target = path.join(tmp, `dl-${Date.now()}-${name}`);
  await download.saveAs(target);
  return target;
}

try {
  console.log(`Browser: ${path.basename(executablePath)}  Server: ${server.url}`);
  const a = await newPage('A');
  const b = await newPage('B');
  let link;

  await check('home page creates a link with a QR code', async () => {
    await a.goto(server.url);
    await a.getByRole('button', { name: 'Create a link' }).click();
    await a.locator('#connText', { hasText: 'Waiting for the other device' }).waitFor();
    link = await a.locator('#link').textContent();
    assert.match(link, /\/#r=[A-Za-z0-9_-]{22}$/);
    const qrOk = await a.locator('#qr').evaluate((img) => img.complete && img.naturalWidth > 0);
    assert.ok(qrOk, 'QR image loaded');
  });

  await check('second device opens the link and both connect with the same check code', async () => {
    await b.goto(link);
    await a.locator('#connText', { hasText: 'Connected' }).waitFor({ timeout: 20_000 });
    await b.locator('#connText', { hasText: 'Connected' }).waitFor({ timeout: 20_000 });
    await a.locator('#code').filter({ hasText: /\d{3} \d{3}/ }).waitFor();
    const [ca, cb] = [await a.locator('#code').textContent(), await b.locator('#code').textContent()];
    assert.equal(ca, cb);
    console.log(`    check code ${ca}, route: ${await a.locator('#route').textContent()}`);
    assert.ok(await a.locator('#invite').isHidden(), 'invite collapses once connected');
  });

  await check('A sends 3 files (incl. empty and HEIC with no MIME), B downloads identical bytes', async () => {
    const files = [makeFile('photo.jpg', 2_345_678), makeFile('IMG_0001.HEIC', 777_777), makeFile('empty.png', 0)];
    await a.locator('#pickMedia').setInputFiles(files);
    for (const f of files) {
      const got = await downloadReceived(b, path.basename(f));
      assert.equal(sha(got), sha(f), path.basename(f));
    }
    await a.locator('#outList li .sub', { hasText: 'Sent ✓' }).nth(2).waitFor();
  });

  await check('both directions at the same time', async () => {
    const fa = makeFile('from-a.mp4', 12_000_000);
    const fb = makeFile('from-b.mov', 9_000_000);
    await Promise.all([a.locator('#pickMedia').setInputFiles([fa]), b.locator('#pickMedia').setInputFiles([fb])]);
    const [gotB, gotA] = await Promise.all([downloadReceived(b, 'from-a.mp4'), downloadReceived(a, 'from-b.mov')]);
    assert.equal(sha(gotB), sha(fa));
    assert.equal(sha(gotA), sha(fb));
  });

  await check('300 MB video: speed', async () => {
    const big = makeFile('big.mp4', 300 * 1024 * 1024);
    const t = performance.now();
    await a.locator('#pickMedia').setInputFiles([big]);
    const got = await downloadReceived(b, 'big.mp4');
    const secs = (performance.now() - t) / 1000;
    assert.equal(sha(got), sha(big));
    console.log(`    300 MB in ${secs.toFixed(1)} s (${(300 / secs).toFixed(0)} MB/s incl. download/hash)`);
    fs.rmSync(big);
    fs.rmSync(got);
  });

  await check('receiver cancels a file mid-way; next file still arrives', async () => {
    const slow = makeFile('cancel-me.mp4', 200 * 1024 * 1024);
    const after = makeFile('after.jpg', 1_000_000);
    await a.locator('#pickMedia').setInputFiles([slow, after]);
    const row = b.locator('#inList li', { hasText: 'cancel-me.mp4' });
    await row.locator('.sub', { hasText: /Receiving [1-9]/ }).waitFor();
    await row.getByRole('button', { name: 'Cancel' }).click();
    await row.locator('.sub', { hasText: 'Cancelled' }).waitFor();
    await a.locator('#outList li', { hasText: 'cancel-me.mp4' }).locator('.sub', { hasText: 'Cancelled' }).waitFor();
    assert.equal(sha(await downloadReceived(b, 'after.jpg')), sha(after));
    fs.rmSync(slow);
  });

  await check('receiver reloads mid-transfer: reconnects and the file is resent in full', async () => {
    const f = makeFile('resume.mp4', 150 * 1024 * 1024);
    await a.locator('#pickMedia').setInputFiles([f]);
    await b.locator('#inList li', { hasText: 'resume.mp4' }).locator('.sub', { hasText: /Receiving [1-9]/ }).waitFor();
    await b.reload();
    await a.locator('#outList li', { hasText: 'resume.mp4' }).locator('.sub', { hasText: /Queued|Waiting|Sending/ }).waitFor();
    await b.locator('#connText', { hasText: 'Connected' }).waitFor({ timeout: 30_000 });
    assert.equal(sha(await downloadReceived(b, 'resume.mp4')), sha(f));
    fs.rmSync(f);
  });

  await check('a third device is turned away', async () => {
    const c = await newPage('C');
    await c.goto(link);
    await c.locator('#problemText', { hasText: 'already connected' }).waitFor();
    await c.context().close();
  });

  await check('files queued before the other side joins are sent when it arrives', async () => {
    const solo = await newPage('D');
    await solo.goto(server.url);
    await solo.getByRole('button', { name: 'Create a link' }).click();
    const link2 = await solo.locator('#link').textContent();
    const f = makeFile('queued.jpg', 3_000_000);
    await solo.locator('#pickMedia').setInputFiles([f]);
    await solo.locator('#queueHint').waitFor();
    const e = await newPage('E');
    await e.goto(link2);
    assert.equal(sha(await downloadReceived(e, 'queued.jpg')), sha(f));
  });

  await check('iPhone-style browser: Save opens the share sheet with the file', async () => {
    const ctx = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await ctx.addInitScript(() => {
      window.__shared = [];
      navigator.canShare = (d) => Array.isArray(d?.files) && d.files.length > 0;
      navigator.share = async (d) => {
        window.__shared.push(...(d.files ?? []).map((f) => ({ name: f.name, type: f.type, size: f.size })));
      };
    });
    const phone = await ctx.newPage();
    phone.on('pageerror', (e) => errors.push(`phone: ${e.message}`));
    const pc = await newPage('PC2');
    await pc.goto(server.url);
    await pc.getByRole('button', { name: 'Create a link' }).click();
    await phone.goto(await pc.locator('#link').textContent());
    await phone.locator('#connText', { hasText: 'Connected' }).waitFor({ timeout: 20_000 });
    const f = makeFile('IMG_1234.HEIC', 1_500_000);
    await pc.locator('#pickMedia').setInputFiles([f]);
    const row = phone.locator('#inList li', { hasText: 'IMG_1234.HEIC' });
    await row.locator('.sub', { hasText: 'Received' }).waitFor();
    assert.match(await phone.locator('#saveHint').textContent(), /Save Image/);
    await row.getByRole('button', { name: 'Save' }).click();
    await row.locator('.sub', { hasText: 'Saved ✓' }).waitFor();
    const shared = await phone.evaluate(() => window.__shared);
    assert.deepEqual(shared, [{ name: 'IMG_1234.HEIC', type: 'image/heic', size: 1_500_000 }]);
    assert.ok(await phone.locator('#shareBtn').isVisible() === false, 'share-link button hidden after connect (invite collapsed)');
  });

  assert.deepEqual(errors, [], 'no page errors');
  console.log(`\nAll ${passed} checks passed.`);
} catch (err) {
  console.error('\nFAILED:', err);
  if (errors.length) console.error('Page errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
