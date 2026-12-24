'use strict';

// Checks that the main tablet offers its private-VPN address, for devices outside the store, in
// Settings > POS. ci-smoke.sh gives the device the address and runs this on the store that
// cdp-self-update.cjs set up.
// Usage: node cdp-vpn-address.cjs <forwarded-devtools-port> <vpn-address> <screenshot.png>
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { connect } = require('./cdp.cjs');

const OWNER = { email: 'owner@ci.example', password: 'CiUpdate123' };
const [port, address, screenshot] = process.argv.slice(2);
const url = `http://${address}:3001`;

async function main() {
  const { evaluate, check, failures, close } = await connect(port, 'http://127.0.0.1:3001');
  await check(
    'the owner signs in',
    `fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(OWNER))} })
      .then((r) => r.json())
      .then((d) => { localStorage.setItem('token', d.access_token); localStorage.setItem('tenant', JSON.stringify(d.tenants[0])); return !!d.access_token; })`,
    true,
  );
  const info = await evaluate("fetch('/api/pos-info', { headers: { Authorization: 'Bearer ' + localStorage.getItem('token') } }).then((r) => r.json()).then((i) => ({ main: i.ip_url, all: i.ips_data.map((e) => e.url) }))");
  console.log(`addresses: ${JSON.stringify(info)}`);
  await check('the Wi-Fi address stays the main one', `${info.main !== url && !info.main.includes('127.0.0.1')}`, true);

  await evaluate("location.href = '/settings/?tab=pos'; true");
  const link = `[...document.querySelectorAll('a')].find((a) => a.href.startsWith(${JSON.stringify(url)}))`;
  const load = `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === "Load POS Info")?.click()`;
  for (let waited = 0; waited < 30; waited++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (await evaluate(`${load}; !!${link}`).catch(() => false)) break;
  }
  await check('Settings > POS shows the VPN address', `!!${link}`, true);
  await check('the VPN address has a QR code to scan', `!!document.querySelector('img[alt="QR Code for ${address}"]')?.naturalWidth`, true);
  await evaluate(`${link}?.scrollIntoView({ block: 'center' }); true`);
  await new Promise((resolve) => setTimeout(resolve, 2000));
  fs.writeFileSync(screenshot, spawnSync('adb', ['exec-out', 'screencap', '-p']).stdout);
  close();
  process.exit(failures() === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
