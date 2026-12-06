// Copyright (C) 2026 Piers Finlayson <piers@piers.rocks>
//
// MIT License

// The Hostname card in headless Chrome: Airfrog's full user interface
// (build/test-deps/ui/ui.js) with Airfrog's internal JS setup module
// (build/test-deps/setup/setup.js) against tests/ui's fake Airfrog. During a
// clash the header displays the hostname in use, the field the configured
// hostname and the card a warning. Saving a hostname another device uses
// requires confirmation.
//
// Run ci/test-deps.sh first.
//
// Usage: node tests/js/chrome/hostname.test.mjs
//   CHROME  Chrome's path (default: macOS's)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cdp, startChrome } from './harness.mjs';
import { NETWORK } from '../../../js/messages.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 18767;

let failures = 0;
const check = (ok, what) => {
    if (!ok) failures++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`);
};

const server = spawn(process.execPath, [path.join(ROOT, 'tests/ui/browser/serve.mjs'), String(PORT)],
    { stdio: 'ignore' });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hostname-'));
const { chrome, port } = await startChrome(profile, ['--headless=new',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', 'about:blank']);
const cdp = await Cdp.connect(`ws://127.0.0.1:${port[0]}${port[1]}`);
const text = `document.querySelector('main').innerText`;
const field = `document.querySelector('input[name=hostname]')`;
const card = `${field}.closest('.card')`;
const save = (name) => `(() => { const i = ${field}; i.value = '${name}'; i.dispatchEvent(new Event('input', { bubbles: true }));
    [...${card}.querySelectorAll('button')].find(b => b.textContent === 'Save').click(); return true; })()`;
const prompt = `${card}.querySelector('.prompt')`;
const sets = `window.fake.received.filter(m => m.type === 0x10 && m.payload[0] === 0x08).length`;

try {
    // During a clash.
    let page = await cdp.open(`http://127.0.0.1:${PORT}/tests/ui/browser/?inuse=airfrog-2&others=bench@192.168.0.145#network`);
    await page.until(`${field}?.value === 'airfrog'`, 15000);
    check(true, 'the field contains the configured hostname');
    check(await page.eval(`document.querySelector('.bar .host').textContent`) === 'airfrog-2.local',
        'the header displays the hostname in use');
    const warning = NETWORK.HOSTNAME_CLASH('airfrog', 'airfrog-2');
    check(await page.eval(`[...${card}.querySelectorAll('.msg.warn')].some(m => m.textContent === ${JSON.stringify(warning)})`),
        `the card displays the warning (${warning})`);

    // A hostname in use requires confirmation.
    await page.eval(save('bench'));
    await page.until(`!${prompt}.hidden`, 10000);
    const asked = await page.eval(`${prompt}.firstChild.textContent`);
    check(asked === NETWORK.HOSTNAME_IN_USE('bench', '192.168.0.145'), `the confirmation (${asked})`);
    check(await page.eval(sets) === 0, 'nothing is saved before confirmation');
    await page.eval(`[...${prompt}.querySelectorAll('button')].find(b => b.textContent === 'Cancel').click(); true`);
    check(await page.eval(`${prompt}.hidden`) && await page.eval(sets) === 0, 'Cancel saves nothing');
    await page.eval(save('bench'));
    await page.until(`!${prompt}.hidden`, 10000);
    await page.eval(`[...${prompt}.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(NETWORK.CONTINUE)}).click(); true`);
    await page.until(`window.fake.hostname === 'bench'`, 10000);
    check(true, 'Continue saves it');
    // The connection closes, so the status is the reconnect message, with
    // Airfrog's IP address in place of bench.local.
    const expected = NETWORK.HOSTNAME_RECONNECT_IN_USE('bench', 'http://192.168.1.50/').map(p => p.url ?? p).join('');
    await page.until(`document.body.innerText.includes(${JSON.stringify(expected)})`, 10000);
    check(true, `the status after Continue (${expected})`);
    check(page.console.every(l => !l.startsWith('EXCEPTION')), `no exceptions ${page.console.join(' | ')}`);

    // Over the access point the page reconnects through Airfrog's address
    // there. The fake reconnects at once, so the message is seen only briefly.
    page = await cdp.open(`http://127.0.0.1:${PORT}/tests/ui/browser/?via=2&ap&others=bench@192.168.0.145#network`);
    await page.until(`${field}?.value === 'airfrog'`, 15000);
    await page.eval(save('bench'));
    await page.until(`!${prompt}.hidden`, 10000);
    await page.eval(`window.seen = []; new MutationObserver(() => window.seen.push(document.body.textContent))
        .observe(document.body, { subtree: true, childList: true, characterData: true }); true`);
    await page.eval(`[...${prompt}.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(NETWORK.CONTINUE)}).click(); true`);
    const overAp = NETWORK.HOSTNAME_RECONNECT_IN_USE('bench', 'http://192.168.4.1/').map(p => p.url ?? p).join('');
    await page.until(`window.seen.some(t => t.includes(${JSON.stringify(overAp)}))`, 10000);
    check(true, `over the access point, the status after Continue (${overAp})`);
    check(page.console.every(l => !l.startsWith('EXCEPTION')), `no exceptions ${page.console.join(' | ')}`);

    // A free hostname saves without confirmation, and without a warning.
    page = await cdp.open(`http://127.0.0.1:${PORT}/tests/ui/browser/?others=bench@192.168.0.145#network`);
    await page.until(`${field}?.value === 'airfrog'`, 15000);
    check(await page.eval(`[...${card}.querySelectorAll('.msg.warn')].every(m => m.textContent === '')`),
        'no warning without a clash');
    await page.eval(save('workshop'));
    await page.until(`window.fake.hostname === 'workshop'`, 10000);
    check(await page.eval(`${prompt}.hidden`) && await page.eval('window.fake.lookups') === 1,
        'a free hostname is looked up, then saved without confirmation');
    check(page.console.every(l => !l.startsWith('EXCEPTION')), `no exceptions ${page.console.join(' | ')}`);
} catch (e) {
    failures++;
    process.stdout.write(`FAIL ${e.message}\n`);
} finally {
    cdp.close();
    chrome.kill();
    server.kill();
    await new Promise(r => setTimeout(r, 300));
    fs.rmSync(profile, { recursive: true, force: true });
}
process.stdout.write(failures ? `${failures} FAILED\n` : 'all passed\n');
process.exit(failures ? 1 : 0);
