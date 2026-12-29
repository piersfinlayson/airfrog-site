// Copyright (C) 2026 Piers Finlayson <piers@piers.rocks>
//
// MIT License

// Airfrog's home page in headless Chrome: Airfrog's full user interface
// (build/test-deps/ui/ui.js) and Airfrog's setup, with Airfrog's internal JS setup
// module (build/test-deps/setup/setup.js), against tests/ui's fake Airfrog. Checks the
// tabs, the Target card, Reset target, the pin tables' width, the engineering
// detail on Advanced, the connector drawings' labels, the recovery setting,
// the firmware manifest's offer, the check of a chosen firmware file, the reason Airfrog's setup displays, the tooltips,
// the System tab's order and Model, its factory app and bootloader rows, the header's
// model, the browser tab title, the header pill, Restart, the rescan settings, a failed join's status,
// the saved static settings while Airfrog isn't connected, the Status LED
// card, the page loading again when Airfrog requires the password, and the
// login card's message after a password changed elsewhere.
//
// Run ci/test-deps.sh first.
//
// Usage: node tests/js/chrome/pages.test.mjs
//   CHROME  Chrome's path (default: macOS's)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cdp, startChrome } from './harness.mjs';
import { CONNECTION, ERRORS, SETTINGS, STATUS_LED, UPDATE } from '../../../js/messages.js';
import { IMAGE_MODEL_OFFSET, MODELS, Model } from '../../../build/test-deps/schema/js/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PORT = 18767;
const PAGE = `http://127.0.0.1:${PORT}/tests/ui/browser/`;
/** The test model that isn't released (ci/schema.py --test). */
const UNRELEASED = Number(Object.keys(MODELS).find(n => MODELS[n].key === null));

let failures = 0;
const check = (ok, what) => {
    if (!ok) failures++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`);
};

const server = spawn(process.execPath, [path.join(ROOT, 'tests/ui/browser/serve.mjs'), String(PORT)],
    { stdio: 'ignore' });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-'));
const { chrome, port } = await startChrome(profile, ['--headless=new',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', 'about:blank']);
const cdp = await Cdp.connect(`ws://127.0.0.1:${port[0]}${port[1]}`);
const text = `document.querySelector('main').innerText`;
const ready = `(c => c && !c.hidden && !c.inert)(document.querySelector('.content'))
    && /^v/.test(document.getElementById('firmware-version')?.textContent ?? '')`;
const tabs = `[...document.querySelectorAll('nav button')].map(b => b.textContent).join()`;
const visible = (selector) => `[...document.querySelectorAll(${JSON.stringify(selector)})]
    .filter(e => e.offsetParent).map(e => e.textContent.trim())`;
/**
 * Chooses an Airfrog firmware file of project for model: an ESP-IDF app
 * image of size bytes with one segment, signed by tests/ui/browser/serve.mjs
 * when signed.
 */
const choose = (project, model = Model.MINI, { signed = false, version = '0.2.9', size = 2000 } = {}) => `(async () => {
    let image = new Uint8Array(${size});
    image[0] = 0xE9;
    image[1] = 1;
    new DataView(image.buffer).setUint32(28, ${size} - 48, true);
    new DataView(image.buffer).setUint16(${IMAGE_MODEL_OFFSET}, ${model}, true);
    new DataView(image.buffer).setUint32(32, 0xABCD5432, true);
    image.set(new TextEncoder().encode(${JSON.stringify(version)}), 48);
    image.set(new TextEncoder().encode(${JSON.stringify(project)}), 80);
    if (${signed}) {
        image = new Uint8Array(await (await fetch('/sign-file', { method: 'POST', body: image })).arrayBuffer());
    }
    const files = new DataTransfer();
    files.items.add(new File([image], 'airfrog-mini.bin'));
    const input = document.querySelector('input[type=file]');
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
    return true;
})()`;
const click = (label) => `[...document.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)}
    && b.offsetParent).click(), true`;

try {
    const ui = await cdp.open(PAGE);
    await ui.until(ready, 15000);
    check(await ui.eval(tabs) === 'Target,Network,System,Advanced,Extensions',
        'tabs Target, Network, System, Advanced, Extensions: the Target tab is titled Target');
    const header = await ui.eval(`document.querySelector('.bar .sub').textContent`);
    check(/ · Airfrog Mini · firmware v0\.2\.0/.test(header), `Airfrog Mini in the header (${header})`);
    const targetTab = await ui.eval(visible('section h2'));
    check(targetTab.join() === 'Target', `the Target tab holds the Target card (${targetTab})`);
    check(await ui.eval(`document.querySelector('dl.kv dt').textContent + ':' + document.querySelector('dl.kv dd').textContent`)
        === 'Connected:One ROM', 'the Target card identifies the firmware');
    // The fake holds the reset so its progress can be read.
    await ui.eval('window.fake.config.resetMs = 1500');
    await ui.eval(click('Reset target'));
    await ui.until(`/Resetting/.test(${text})`, 5000);
    await ui.eval('window.fake.config.resetMs = 0');
    await ui.until(`!/Resetting/.test(${text}) && document.querySelector('dl.kv dd').textContent === 'One ROM'`, 10000);
    check(true, 'Reset target resets the target and Airfrog identifies it again');
    await ui.eval(click('Advanced'));
    const advanced = await ui.eval(visible('section h2'));
    check(advanced.join() === 'Target,Airfrog pins,Target settings', `Advanced holds the engineering detail (${advanced})`);
    const clipped = await ui.eval(`[...document.querySelectorAll('svg.connector')].flatMap(svg => {
        const box = svg.getBoundingClientRect();
        return [...svg.querySelectorAll('text')].map(t => t.getBoundingClientRect())
            .filter(r => r.left < box.left || r.right > box.right || r.top < box.top || r.bottom > box.bottom)
            .map(r => svg.getAttribute('aria-label'));
    })`);
    check(clipped.length === 0, `each connector drawing contains its labels (${clipped})`);
    const board = await ui.eval(`[...document.querySelectorAll('dt')].find(d => d.textContent === 'Board' && d.offsetParent)
        ?.nextElementSibling.firstChild.textContent`);
    check(/^One ROM fire-/.test(board), `the Board row is named from GET_BOARDS (${board})`);
    const option = await ui.eval(`document.getElementById('board').options[0].textContent`);
    check(/^Automatic( \(One ROM fire-24-[a-z]\))?$/.test(option), `Board type's Automatic (${option})`);
    const services = await ui.eval(`[...document.querySelectorAll('ul.plain li')].filter(l => l.offsetParent)
        .map(l => l.firstChild.textContent + '|' + (l.querySelector('.tip-box')?.textContent ?? '')).join('/')`);
    check(services.includes("RESET|Resets the target using Airfrog's GPIOs."),
        `each service with a description has it as a tooltip (${services})`);
    check(await ui.eval(`document.querySelectorAll('.connector-row table').length`) === 2,
        'one table per connector');
    check(await ui.eval(`[...document.querySelectorAll('.connector-row th')].map(t => t.textContent).join()`)
        === 'Pin,Name,Pin,Name', 'the tables have Pin and Name');
    const pinWidths = await ui.eval(`[...document.querySelectorAll('.connector-row table')].map(t => {
        const width = t.getBoundingClientRect().width;
        t.style.width = 'max-content';
        const content = t.getBoundingClientRect().width;
        t.style.width = '';
        return Math.abs(width - content) < 1;
    })`);
    check(pinWidths.every(Boolean), `each pin table is as wide as its contents (${pinWidths})`);
    check(await ui.eval(`/Airfrog recovery/.test(${text})`), 'bootloader 1: the recovery setting');
    await ui.eval(click('System'));
    await ui.until(`document.getElementById('firmware-offer').offsetParent !== null`, 5000);
    check(await ui.eval(`document.getElementById('firmware-offer').textContent`) === 'Update to v0.2.1 (5e6f7a8b)',
        "the firmware manifest's latest release is offered");
    check(await ui.eval(`[...document.querySelectorAll('dt')].find(d => d.textContent === 'Model')
        ?.nextElementSibling.textContent`) === 'Mini', "the System tab's Model is Mini");
    // A chosen firmware file is checked at once.
    const updateButton = `[...document.querySelectorAll('button')].find(b => b.textContent === 'Update').disabled`;
    const fileCheck = `document.querySelector('.file-check').textContent`;
    await ui.eval(choose('other'));
    await ui.until(`document.querySelector('.file-check .cross') !== null`, 5000);
    check(await ui.eval(`document.querySelector('.file-check').textContent`) === 'Invalid firmware file.'
        && await ui.eval(updateButton), 'another project\'s file: a cross, Invalid firmware file., and Update disabled');
    await ui.eval(choose('airfrog', Model.PRO));
    await ui.until(`/model/.test(document.querySelector('.file-check').textContent)`, 5000);
    check(await ui.eval(`document.querySelector('.file-check').textContent`)
        === 'Invalid firmware file (incorrect Airfrog model).' && await ui.eval(updateButton),
    'Pro firmware on a Mini: a cross, the model message, and Update disabled');
    await ui.eval(choose('airfrog'));
    await ui.until(`${fileCheck} === ${JSON.stringify(UPDATE.UNSIGNED_NOT_HERE)}`, 5000);
    check(await ui.eval(`document.querySelector('.file-check .cross') !== null && ${fileCheck}`)
        === UPDATE.UNSIGNED_NOT_HERE
        && await ui.eval(updateButton), 'unsigned firmware over the home network: a cross, why, and Update disabled');
    await ui.eval(choose('airfrog', Model.MINI, { signed: true, version: '0.1.9' }));
    await ui.until(`${fileCheck} === ${JSON.stringify(UPDATE.OLDER_NOT_HERE('v0.2.0'))}`, 5000);
    check(await ui.eval(`document.querySelector('.file-check .cross') !== null && ${fileCheck}`)
        === UPDATE.OLDER_NOT_HERE('v0.2.0') && await ui.eval(updateButton), 'signed older firmware: a cross, why, and Update disabled');
    await ui.eval(choose('airfrog', Model.MINI, { signed: true, version: '0.2.0' }));
    await ui.until(`document.querySelector('.file-check .tick') !== null`, 5000);
    check(await ui.eval(fileCheck) === '' && !await ui.eval(updateButton),
        'signed firmware of the running version: a tick and Update enabled');
    const fileHelp = await ui.eval(`[...document.querySelectorAll('label')].find(l => /New firmware file/.test(l.textContent))
        .querySelector('.tip-box').textContent`);
    check(fileHelp === 'Airfrog firmware image airfrog-mini.bin from airfrog.org.', `the file tooltip (${fileHelp})`);
    const system = await ui.eval(visible('section h2'));
    check(system.join() === 'About,Firmware,Password,Authorised websites,Status LED',
        `System: About, Firmware, Password, Authorised websites, Status LED (${system})`);
    check(await ui.eval('document.title') === 'airfrog.local', 'the browser tab title is the header title');
    check(await ui.eval(`document.querySelector('.bar .pill').textContent`) === 'One ROM: Running',
        'the header target state is a pill');
    check(await ui.eval(`[...document.querySelectorAll('dt')].some(d => d.textContent === 'Airfrog UI' && d.offsetParent)`),
        'the About card has the Airfrog UI row');

    await ui.eval(click('Restart'));
    check(await ui.eval(`document.activeElement.textContent === 'Cancel' && document.activeElement.className === 'cancel'`)
        && await ui.eval(`/Are you sure you want to restart Airfrog\\?/.test(${text})`),
    'Restart is confirmed, with Cancel focused');
    await ui.eval(`[...document.querySelectorAll('.prompt button')].find(b => b.textContent === 'Restart').click(), true`);
    await ui.until(`/Airfrog restarting\\. Reconnecting/.test(${text})`, 5000);
    check(await ui.eval(`[...document.querySelectorAll('.msg')].filter(m => /Airfrog restarting/.test(m.textContent))
        .every(m => !m.classList.contains('bad'))`), 'the restart is displayed as progress, not as a failure');
    await ui.until(ready, 15000);
    check(await ui.eval('window.fake.restarts.join()') === '0', 'Restart sends a graceful RESTART and reconnects');

    await ui.eval(click('Network'));
    const rescan = await ui.eval(`[...document.querySelectorAll('input[name^=wifiRescan]')].map(i => i.value).join()`);
    check(rescan === '3600,10', `the WiFi card displays the rescan settings (${rescan})`);
    await ui.eval(`(() => { const i = document.querySelector('input[name=wifiRescanS]'); i.value = '600';
        i.dispatchEvent(new Event('input', { bubbles: true })); i.form.requestSubmit(); return true; })()`);
    await ui.until(`window.fake.settings.wifiRescanS === 600`, 5000);
    check(await ui.until(`/Saved\\./.test(${text})`, 5000) !== false, 'the rescan interval is saved');
    const saveAndConnect = await ui.eval(`(() => { const box = document.querySelector('input[name=staticIpv4]');
        box.click(); box.click();
        return [...document.querySelectorAll('button')].find(b => b.textContent === 'Save and connect').disabled; })()`);
    check(saveAndConnect, 'Save and connect stays disabled after Static IP address is ticked and unticked');

    const wifiPill = `[...document.querySelectorAll('section')].find(s => s.querySelector('h2')?.textContent === 'WiFi')
        .querySelector('.pill')`;
    for (const [reason, pill] of [[1, 'Network not found'], [2, 'Wrong password'], [3, 'Connection failed']]) {
        const failed = await cdp.open(`${PAGE}?sta=3&reason=${reason}#network`);
        await failed.until(ready, 15000);
        const shown = await failed.eval(`(p => [p.textContent, p.className])(${wifiPill})`);
        check(shown[0] === pill && shown[1] === 'pill bad', `a failed join, reason ${reason}: ${shown.join(', ')}`);
    }
    const saved = await cdp.open(`${PAGE}?sta=1&static#network`);
    await saved.until(ready, 15000);
    const form = await saved.eval(`(f => [f.staticIpv4.checked, f.address.value, f.netmask.value, f.gateway.value,
        f.dns.value].join())(document.querySelector('input[name=address]').form.elements)`);
    check(form === 'true,192.168.1.60,255.255.255.0,192.168.1.254,',
        `connecting: the form displays the saved static settings (${form})`);

    const tip = await cdp.open(`${PAGE}#advanced`);
    await tip.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 800, deviceScaleFactor: 1, mobile: true });
    await tip.until(ready, 15000);
    const box = await tip.eval(`(() => { const t = [...document.querySelectorAll('.tip')].filter(t => t.offsetParent).at(-1);
        t.scrollIntoView({ block: 'center' }); t.click(); const r = t.querySelector('.tip-box').getBoundingClientRect();
        return [r.width > 0, r.left >= 0, r.right <= innerWidth]; })()`);
    check(box.every(v => v), `a tapped tooltip opens inside the window (${box})`);
    const closed = await tip.eval(`(() => { const t = [...document.querySelectorAll('.tip.open')][0];
        t.click(); return !t.classList.contains('open') && getComputedStyle(t.querySelector('.tip-box')).display === 'none'; })()`);
    check(closed, 'a second tap closes it');

    // A file the page's own check accepts, because the device reports its model, which the device's firmware
    // refuses: the device's failure is displayed after Update.
    const refusing = await cdp.open(`${PAGE}?chip=9&model=${Model.PRO}&otamodel=${Model.MINI}#advanced`);
    await refusing.until(ready, 15000);
    await refusing.eval(click('System'));
    await refusing.eval(choose('airfrog', Model.PRO, { signed: true, size: 5008 }));
    await refusing.until(`document.querySelector('.file-check .tick') !== null`, 5000);
    check(await refusing.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Update').disabled`)
        === false, "Pro firmware on a Pro: the page's own check accepts it");
    await refusing.eval(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Update').click(), true`);
    await refusing.until(`/Firmware update failed/.test(document.querySelector('main').innerText)`, 5000);
    const failure = await refusing.eval(`[...document.querySelectorAll('.msg')].map(m => m.textContent)
        .find(t => /Firmware update failed/.test(t))`);
    check(failure === 'Firmware update failed. Invalid firmware file.',
        `the device refusing the image displays its failure (${failure})`);

    const recovery = await cdp.open(`${PAGE}?bootloader=2#advanced`);
    await recovery.until(ready, 15000);
    check(await recovery.eval(`/Airfrog recovery/.test(${text})`),
        'bootloader 2: the recovery setting');

    // The header, the board render, About's Model and the file tooltip of
    // each other model: Pro, a test model whose name has a space, and a
    // test model not released.
    const model = async (chip, number) => {
        const page = await cdp.open(`${PAGE}?chip=${chip}&model=${number}#advanced`);
        await page.until(ready, 15000);
        const header = await page.eval(`document.querySelector('.bar .sub').textContent`);
        const render = await page.eval(`document.querySelector('.board-render').children.length > 0`);
        await page.eval(click('System'));
        const about = await page.eval(`[...document.querySelectorAll('dt')].find(d => d.textContent === 'Model')
            ?.nextElementSibling.textContent`);
        const tip = await page.eval(`(t => (t.hidden ? null : t.querySelector('.tip-box').textContent))(
            [...document.querySelectorAll('label')].find(l => /New firmware file/.test(l.textContent)).querySelector('.tip'))`);
        return { header, render, about, tip };
    };
    const pro = await model(9, Model.PRO);
    check(pro.header.includes('Airfrog Pro') && pro.render && pro.about === 'Pro'
        && pro.tip === 'Airfrog firmware image airfrog-pro.bin from airfrog.org.',
    `Pro: Airfrog Pro in the header, its board render, Pro in About and its file in the tooltip (${JSON.stringify(pro)})`);
    const spaced = await model(5, Model.MINI_V2);
    check(spaced.header.includes('Airfrog Mini v2') && spaced.about === 'Mini v2'
        && spaced.tip === 'Airfrog firmware image airfrog-mini-v2.bin from airfrog.org.',
    `a name with a space: Airfrog Mini v2 in the header, Mini v2 in About, airfrog-mini-v2.bin in the tooltip (${
        JSON.stringify(spaced)})`);
    const other = await model(9, UNRELEASED);
    check(/^[\d.]+ · firmware v[^·]+$/.test(other.header) && !other.render
        && other.about === `Model ${UNRELEASED}` && other.tip === null,
    `a model not released: no model in the header, no board render, Model ${UNRELEASED} in `
        + `About and no file tooltip (${JSON.stringify(other)})`);

    const fwInvalid = await cdp.open(`${PAGE}?fwinvalid#system`);
    await fwInvalid.until(ready, 15000);
    check(await fwInvalid.eval(`/Latest release unknown\\. Invalid firmware manifest\\./.test(${text})`)
        && !await fwInvalid.eval(`document.getElementById('firmware-offer').offsetParent`),
    'a signed firmware manifest that breaks its rules: Invalid firmware manifest. under Version');
    // A chosen file is checked from its own signature, without the firmware manifest.
    await fwInvalid.eval(choose('airfrog', Model.MINI, { signed: true }), true);
    await fwInvalid.until(`document.querySelector('.file-check .tick, .file-check .cross') !== null`, 5000);
    const signed = await fwInvalid.eval(`document.querySelector('.file-check .tick') !== null
        ? document.querySelector('.file-check').textContent : 'cross: ' + document.querySelector('.file-check').textContent`);
    check(signed === '', `with an invalid firmware manifest a signed file is accepted (${signed})`);

    const saving = await cdp.open(`${PAGE}#network`);
    await saving.until(ready, 15000);
    const powerSave = `document.querySelector('input[name=wifiPowerSave]')`;
    await saving.eval(`(() => { ${powerSave}.click(); return true; })()`);
    await saving.eval('window.fake.config.saveMs = 1500');
    await saving.eval(`(() => { ${powerSave}.form.querySelector('button').click(); return true; })()`);
    await saving.until(`/Saving/.test(${text})`, 5000);
    check(await saving.eval(`${powerSave}.form.querySelector('button').disabled`), 'Save is disabled while it saves');
    await saving.until(`!/Saving/.test(${text})`, 10000);

    // The Status LED card
    const ledCard = `[...document.querySelectorAll('section.card')].find(c => c.querySelector('h2')?.textContent
        === ${JSON.stringify(STATUS_LED.TITLE)})`;
    const ledBox = `${ledCard}.querySelector('input[name=statusLed]')`;
    const ledSave = `${ledCard}.querySelector('button.primary')`;
    const ledMsg = `${ledCard}.querySelector('.msg')`;
    const identify = `[...${ledCard}.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(STATUS_LED.IDENTIFY)})`;
    const led = await cdp.open(`${PAGE}?recovery#system`);
    await led.until(ready, 15000);
    const ledTips = await led.eval(`[...${ledCard}.querySelectorAll('.tip-box')].map(t => t.textContent)`);
    check(await led.eval(`${ledBox}.checked && ${ledSave}.disabled`)
        && ledTips.join('|') === `${STATUS_LED.ENABLED_TIP}|${STATUS_LED.IDENTIFY_TIP}`,
    `Status LED: Enabled ticked with STATUS_LED_DISABLED clear, Save disabled, and both tips (${ledTips})`);
    await led.eval(`(() => { ${ledBox}.click(); return true; })()`);
    check(!await led.eval(`${ledSave}.disabled`), 'Status LED: unticking Enabled enables Save');
    await led.eval('window.fake.config.saveMs = 1500');
    await led.eval(`(() => { ${ledSave}.click(); return true; })()`);
    await led.until(`${ledMsg}.textContent === ${JSON.stringify(SETTINGS.SAVING)}`, 5000);
    check(await led.eval(`${ledSave}.disabled`), 'Status LED: Save is disabled while it saves');
    await led.until(`${ledMsg}.textContent === ${JSON.stringify(SETTINGS.SAVED)}`, 10000);
    await led.eval('window.fake.config.saveMs = 0');
    check(await led.eval('JSON.stringify(window.fake.settings)') === JSON.stringify({ board: 0, bootWindowMs: 0xFFFF,
        changeCheckMs: 1000, flags: 5, wifiRescanS: 3600, wifiRescanDb: 10 })
        && await led.eval(`${ledSave}.disabled && !${ledBox}.checked`)
        && await led.eval(`${ledMsg}.className`) === 'msg ok',
    'Status LED: Save sets STATUS_LED_DISABLED and keeps the other settings, then Saved.');
    await led.eval(`(() => { ${identify}.click(); return true; })()`);
    await led.until('window.fake.locates === 1', 5000);
    check(await led.until(`${ledMsg}.textContent === ''`, 5000) !== false, 'Identify sends LOCATE and clears the message');
    await led.eval('window.fake.config.otaErrors[0x27] = 8');
    await led.eval(`(() => { ${identify}.click(); return true; })()`);
    await led.until(`${ledMsg}.classList.contains('bad')`, 5000);
    check(await led.eval(`${ledMsg}.textContent`) === `${STATUS_LED.IDENTIFY_FAILED} ${ERRORS.CODE(8)}`
        && !await led.eval(`${identify}.disabled`),
    `Identify failing: IDENTIFY_FAILED with the reason, and Identify enabled again (${await led.eval(`${ledMsg}.textContent`)})`);
    await led.eval('delete window.fake.config.otaErrors[0x27]; window.fake.config.otaErrors[0x0D] = 8');
    await led.eval(`(() => { ${ledBox}.click(); ${ledSave}.click(); return true; })()`);
    const saveFailed = JSON.stringify(`${SETTINGS.SAVE_FAILED} ${ERRORS.CODE(8)}`);
    await led.until(`${ledMsg}.textContent === ${saveFailed}`, 5000);
    check(await led.eval('window.fake.settings.flags') === 5 && !await led.eval(`${ledSave}.disabled`),
    `Status LED: a failed save, with Save enabled again (${await led.eval(`${ledMsg}.textContent`)})`);
    const ledOff = await cdp.open(`${PAGE}?ledoff#system`);
    await ledOff.until(ready, 15000);
    check(await ledOff.eval(`!${ledBox}.checked && ${ledSave}.disabled`), 'Status LED: Enabled clear with STATUS_LED_DISABLED set');
    const ledSetup = await cdp.open(`${PAGE}?fallback=Reason.&tab=system`);
    await ledSetup.until(ready, 15000);
    await ledSetup.eval(`(() => { ${identify}.click(); return true; })()`);
    check(await ledSetup.until('window.fake.locates === 1', 5000) !== false, "Airfrog's setup: Identify sends LOCATE");

    // The rows after Version in the System tab's Firmware card.
    const appRows = `[...document.getElementById('firmware-version').parentElement.children].slice(2)
        .map(e => e.textContent).join('|')`;
    for (const [query, expected, what] of [
        ['#system', 'Factory app|v0.2.0 (098ec77)|Bootloader|v1', 'the factory app and the bootloader'],
        ['?nofactory&bootloader=2#system', 'Factory app|Unknown|Bootloader|v2', 'a factory app Airfrog can\'t read'],
        ['?bootloader=2&bootcommit=f68aae5#system', 'Factory app|v0.2.0 (098ec77)|Bootloader|v2 (f68aae5)',
            'a bootloader with a commit'],
        ['?bootloader=2&bootcommit=f68aae5&fallback=Reason.&tab=system',
            'Factory app|v0.2.0 (098ec77)|Bootloader|v2 (f68aae5)', 'Airfrog\'s setup with a bootloader with a commit'],
        ['?fallback=Reason.&tab=system', 'Factory app|v0.2.0 (098ec77)|Bootloader|v1', 'Airfrog\'s setup'],
        ['?nofactory&fallback=Reason.&tab=system', 'Factory app|Unknown|Bootloader|v1',
            'Airfrog\'s setup with a factory app Airfrog can\'t read'],
    ]) {
        const page = await cdp.open(`${PAGE}${query}`);
        await page.until(ready, 15000);
        const found = await page.eval(appRows);
        check(found === expected, `${what}: the rows under Version (${found})`);
    }

    const fwError = await cdp.open(`${PAGE}?fwerror#system`);
    await fwError.until(ready, 15000);
    check(await fwError.eval(`/Latest release unknown\\. Invalid firmware manifest signature\\./.test(${text})`),
        "the firmware manifest's failure under Version");

    const reason = "Check this browser's internet access.";
    const fallback = await cdp.open(`${PAGE}?fallback=${encodeURIComponent(reason)}`);
    await fallback.until(ready, 15000);
    check(await fallback.eval(tabs) === 'Network,System,Advanced', "Airfrog's setup: Network, System, Advanced");
    check(await fallback.eval(`document.getElementById('reason').hidden === false
        && document.getElementById('reason').textContent`) === `Full Airfrog UI not loaded. ${reason}`,
    'on a network: the reason');
    check(await fallback.eval(`document.getElementById('reason').getAttribute('role')`) === 'status',
        'the reason is a status line');
    check(await fallback.eval(`[...document.querySelectorAll('section.card.warn')].find(s => s.id !== 'reason'
        && s.textContent.startsWith('No password set')).getAttribute('role')`) === 'status',
        'the no-password notice is a status line');

    await fallback.eval(click('System'));
    await fallback.eval(choose('airfrog', Model.MINI, { signed: true }));
    await fallback.until(`document.querySelector('.file-check .tick') !== null`, 5000);
    check(await fallback.eval(`document.querySelector('.file-check').textContent`) === '',
        "Airfrog's setup: a signed file is accepted");

    const ap = await cdp.open(`${PAGE}?fallback=${encodeURIComponent(reason)}&sta=0&ap&open&ssid=`);
    await ap.until(ready, 15000);
    check(await ap.eval(`document.getElementById('reason').hidden`), 'in AP mode: no reason');

    const newer = await cdp.open(`${PAGE}?fallback=Newer%20firmware%20required.%20Update%20firmware.&tab=system`);
    await newer.until(ready, 15000);
    check(await newer.eval(`[...document.querySelectorAll('nav button')].find(b => b.getAttribute('aria-selected') === 'true')
        .textContent`) === 'System', 'newer firmware required: opens on System with the offer');

    // When Airfrog requires the password, the page loads again and displays
    // only the login card.
    const loginCard = `[...document.querySelectorAll('section.card')].find(c => c.querySelector('h2')?.textContent === 'Log in')`;
    const loginShown = `(c => c && !c.hidden)(${loginCard})`;
    const logIn = (password) => `(i => { i.value = ${JSON.stringify(password)}; i.dispatchEvent(new Event('input'));
        i.form.requestSubmit(); return true; })(document.querySelector('input[name=password]'))`;
    const loginPage = `({ reloads: window.reloads, message: ${loginCard}.querySelector('.msg').textContent,
        tabs: document.querySelector('nav.tabs').hidden, content: document.querySelector('.content').hidden,
        host: document.querySelector('.bar .host').textContent, sub: document.querySelector('.bar .sub').textContent,
        footer: document.querySelector('footer span').textContent })`;
    const loginOnly = (s, message) => s.reloads === 1 && s.message === message && s.tabs && s.content
        && s.host === '127.0.0.1' && s.sub === '' && s.footer === 'Airfrog';
    // Changes the fake Airfrog's password to toad, as another connection would.
    const changePassword = `(async () => { const { pbkdf2HmacSha256 } = await import('/js/sha256.js');
        const f = window.fake;
        f.key = pbkdf2HmacSha256(new TextEncoder().encode('toad'), f.salt, f.config.iterations);
        f.closeAll(4003); return true; })()`;

    const changed = await cdp.open(`${PAGE}?fallback=x&password=frog`);
    await changed.until(loginShown, 15000);
    await changed.eval(logIn('frog'));
    await changed.until(ready, 15000);
    await changed.eval(changePassword);
    await changed.until(`window.reloads === 1 && ${loginShown}`, 15000);
    const afterChange = await changed.eval(loginPage);
    check(loginOnly(afterChange, CONNECTION.LOG_IN_AGAIN),
        `password changed elsewhere: the page loads again with the login card alone (${JSON.stringify(afterChange)})`);
    await changed.eval(logIn('toad'));
    await changed.until(`${ready} && document.querySelector('.bar .host').textContent === 'airfrog.local'`, 15000);
    check(/firmware v0\.2\.0/.test(await changed.eval(`document.querySelector('.bar .sub').textContent`)),
        "logged in with the new password: the tabs and Airfrog's settings");

    // Through AP mode after Airfrog joined its network. The page displays the
    // AP mode notice and records that the connection closes when AP mode stops.
    const onAp = await cdp.open(`${PAGE}?fallback=x&via=2&ap&password=frog`);
    await onAp.until(loginShown, 15000);
    await onAp.eval(logIn('frog'));
    await onAp.until(`${ready} && !document.getElementById('ap-notice').hidden`, 15000);
    await onAp.eval(changePassword);
    await onAp.until(`window.reloads === 1 && ${loginShown}`, 15000);
    const afterAp = await onAp.eval(loginPage);
    check(loginOnly(afterAp, CONNECTION.LOG_IN_AGAIN),
        `through AP mode: the password changed, not an incorrect password (${JSON.stringify(afterAp)})`);
    check(!await onAp.eval(`window.fake.closes.includes(4002)`), "through AP mode: the old password isn't sent");

    // The connection lost, then the password changed: the stored password fails.
    const slept = await cdp.open(`${PAGE}?fallback=x&password=frog`);
    await slept.until(loginShown, 15000);
    await slept.eval(logIn('frog'));
    await slept.until(ready, 15000);
    await slept.eval(changePassword.replace('f.closeAll(4003)', 'f.closeAll(1006)'));
    await slept.until(`window.reloads === 1 && ${loginShown}`, 15000);
    const afterSleep = await slept.eval(loginPage);
    check(loginOnly(afterSleep, CONNECTION.LOG_IN_AGAIN),
        `connection lost, then the password changed: the password changed (${JSON.stringify(afterSleep)})`);
    await slept.eval(logIn('newt'));
    await slept.until(`${loginCard}.querySelector('.msg').textContent === ${JSON.stringify(ERRORS.LOGIN_FAILED())}`, 15000);
    check(await slept.eval('window.reloads') === 1, 'a wrong password entered: Incorrect password., without loading again');

    const first = await cdp.open(`${PAGE}?fallback=x&via=3&sta=0&ap&open&ssid=`);
    await first.until(`(c => c && !c.hidden)(document.getElementById('first-setup'))`, 15000);
    await first.eval(`(f => { for (const n of ['password', 'repeat']) { f.elements[n].value = 'Frog pond 1';
        f.elements[n].dispatchEvent(new Event('input', { bubbles: true })); } f.requestSubmit(); return true; })(
        document.querySelector('#first-setup form'))`);
    await first.until(`window.reloads === 1 && ${loginShown}`, 15000);
    const afterFirst = await first.eval(loginPage);
    check(loginOnly(afterFirst, CONNECTION.PASSWORD_SAVED),
        `after first setup: the page loads again with the login card alone (${JSON.stringify(afterFirst)})`);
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
