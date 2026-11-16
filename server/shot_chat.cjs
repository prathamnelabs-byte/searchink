const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const API = 'http://127.0.0.1:8790';
const PORT = 9488;
const OUT = 'C:/Users/Pratham Ramnani/Downloads/SearchInk_Screenshots/assistant_chat.png';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJSON = (url) => new Promise((res, rej) =>
  http.get(url, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }).on('error', rej));

(async () => {
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run',
    `--remote-debugging-port=${PORT}`, '--remote-allow-origins=*', '--window-size=1500,1050',
    `--user-data-dir=${process.env.TEMP}/pse_shot_chat`, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(1000);
    try { target = (await getJSON(`http://127.0.0.1:${PORT}/json/list`)).find((t) => t.type === 'page'); } catch {}
  }
  if (!target) { console.log('FAIL'); chrome.kill(); process.exit(1); }
  const ws = new WebSocket(target.webSocketDebuggerUrl, { maxPayload: 32 * 1024 * 1024 });
  await new Promise((r) => ws.on('open', r));
  let id = 0; const pending = new Map();
  ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const cmd = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (e) => (await cmd('Runtime.evaluate', { expression: e, returnByValue: true })).result?.result?.value;

  await cmd('Page.enable'); await cmd('Runtime.enable');
  await cmd('Page.navigate', { url: `${API}/auth/login?next=%2F` });
  await sleep(4000);
  await cmd('Page.navigate', { url: `${API}/#ask` });
  await sleep(7000);
  await ev("(function(){var i=document.querySelectorAll('.hitem'); if(i[1]) i[1].click(); return 1})()");
  await sleep(7000);

  const shot = await cmd('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  if (shot.result?.data) {
    fs.mkdirSync('C:/Users/Pratham Ramnani/Downloads/SearchInk_Screenshots', { recursive: true });
    fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
    console.log('screenshot:', OUT, fs.statSync(OUT).size, 'bytes');
  }
  ws.close(); chrome.kill(); process.exit(0);
})().catch((e) => { console.log('ERROR', e && e.message); process.exit(1); });
