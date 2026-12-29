// Copyright (C) 2026 Piers Finlayson <piers@piers.rocks>
//
// MIT License

// Tests airfrog.js against a fake Airfrog, directly and through a fake bridge
// window.
//
// Usage: node tests/js/airfrog.test.mjs

import {
    FakeAirfrog, FakeWebSocket, TARGETS, AIRFROG_CMD, CLAIM, RELEASE, TARGET_CMD, IDENTIFY, EXT_CMD, EXT_NOTIFY,
    RESPONSE, PICOBOOT_RP2350_SWD, TEST_KEY, TEST_MANIFEST,
} from './fake-airfrog.mjs';

import crypto from 'node:crypto';

globalThis.WebSocket = FakeWebSocket;

const {
    Airfrog, AirfrogError, Service, Operation, Firmware, IdentifyFlag, IdentifyResult, Interface, PinLevel, ExtensionFlag,
    SetExtensionFlag,
} = await import('../../js/airfrog.js');
const schema = await import('../../js/schema.js');
const { BRIDGE, ERRORS } = await import('../../js/messages.js');

console.log = () => {};
console.debug = () => {};
console.warn = () => {};

let failures = 0;
const check = (ok, what) => {
    if (!ok) failures++;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${what}\n`);
};
const rejects = async (promise) => {
    try { await promise; } catch (e) { return e; }
    return null;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const throwsType = (fn) => {
    try { fn(); } catch (e) { return e instanceof TypeError; }
    return false;
};

let hosts = 0;
function serve(config) {
    const fake = new FakeAirfrog(config);
    const host = `airfrog${++hosts}.test`;
    FakeWebSocket.hosts.set(host, fake);
    return { fake, host };
}

// Connect and HELLO
{
    const { fake, host } = serve();
    const airfrog = await Airfrog.connect(host);
    check(airfrog.getRevision() === 1 && airfrog.getMaxTransfer() === 4096, 'connect reads HELLO');
    check(airfrog.getInterface() === Interface.STATION && airfrog.getManifestUrl() === TEST_MANIFEST
        && airfrog.getReleaseKeys().length === 1 && Buffer.from(airfrog.getReleaseKeys()[0]).equals(TEST_KEY)
        && !airfrog.hasPassword(), 'connect reads HELLO\'s interface, manifest_url and keys');
    check(airfrog.getHost() === host, 'getHost()');
    const t = airfrog.getTarget();
    check(t.identified() && !t.running() && t.offers(Service.PICOBOOT_RP2350_SWD)
        && t.supports(Service.RESET, Operation.RESET_RESET_BOOT) && t.firmware === Firmware.ONE_ROM
        && t.targetid === 0x00040927, 'connect reads the first TARGET');
    check(FakeWebSocket.opened.at(-1).url === `ws://${host}/api/ws`, 'endpoint is ws://HOST/api/ws');
    airfrog.close();
    check(airfrog.isClosed(), 'close() closes');
    check(fake.closes.length === 0, 'fake saw no protocol errors');
}

// An unknown message type before the LOGIN response
{
    const { fake, host } = serve({ password: 'frog' });
    fake.beforeNext = { type: 0x0042, payload: Buffer.alloc(3) };
    const airfrog = await Airfrog.connect(host, 'frog').catch(e => e);
    check(airfrog instanceof Airfrog && fake.closes.length === 0, 'an unknown type during login is ignored');
    airfrog.close?.();
}

// HELLO and TARGET in one task
{
    const { host } = serve({ burst: true });
    const airfrog = await Airfrog.connect(host);
    check(airfrog.getTarget().identified(), 'a TARGET that arrives with HELLO is the first TARGET');
    airfrog.close();
}

// Login
{
    const { fake, host } = serve({ password: 'frog', iterations: 100001 });
    const airfrog = await Airfrog.connect(host, 'frog');
    await airfrog.claim(1000);
    const r = await airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
        new Uint8Array(0), 1000);
    airfrog.release();
    await sleep(20);
    check(r.length === 0 && fake.closes.length === 0, 'login signs every message and checks Airfrog\'s');
    check(fake.received.map(m => m.type).join() === [2, CLAIM, TARGET_CMD, RELEASE].join(), 'LOGIN, CLAIM, TARGET_CMD, RELEASE');
    airfrog.close();

    let e = await rejects(Airfrog.connect(host));
    check(e instanceof AirfrogError && e.code === 'PASSWORD_REQUIRED', `no password: PASSWORD_REQUIRED (${e?.code})`);
    check(e?.detail?.interface === Interface.STATION, "PASSWORD_REQUIRED's detail is HELLO");
    e = await rejects(Airfrog.connect(host, 'toad'));
    check(e?.code === 'LOGIN_FAILED' && e.message === 'Incorrect password.', `wrong password: LOGIN_FAILED (${e?.code})`);
}
{
    const { host } = serve({ password: 'frog', blockSeconds: 30 });
    const e = await rejects(Airfrog.connect(host, 'frog'));
    check(e?.code === 'LOGIN_BLOCKED' && e.detail === 30
        && e.message === 'Too many failed login attempts. Retry in 30 seconds.', `4007: ${e?.message}`);
}
{
    const e = await rejects(Airfrog.connect('nowhere.test'));
    check(e?.code === 'CONNECT', `unreachable host: CONNECT (${e?.code})`);
}

// BUSY while an extension holds the claim
{
    const { host } = serve({ busyClaims: 1, busyHolder: 'watchdog' });
    const airfrog = await Airfrog.connect(host);
    const e = await rejects(airfrog.claim(1000));
    check(e?.code === 'BUSY' && e.detail === 'watchdog' &&
        e.message === 'Target in use by extension "watchdog". Try again later.', `BUSY for an extension (${e?.message})`);
    airfrog.close();
}

// SWD_MEMORY
{
    const { fake, host } = serve({ target: TARGETS.running });
    const airfrog = await Airfrog.connect(host);
    const write = (address, width, data, flags = 0) =>
        airfrog.targetCmd(Service.SWD_MEMORY, Operation.SWD_MEMORY_WRITE,
            schema.encodeSwdWrite({ address, width, flags, data: Uint8Array.from(data) }), 1000);
    const read = (address, length, width) =>
        airfrog.targetCmd(Service.SWD_MEMORY, Operation.SWD_MEMORY_READ,
            schema.encodeSwdRead({ address, length, width, flags: 0 }), 1000);
    check(schema.SWD_WRITE_HEAD === 8 && schema.encodeSwdWrite({ address: 0x20000000, width: 4, flags: 1,
        data: Uint8Array.of(1, 2, 3, 4) }).join() === [0, 0, 0, 0x20, 4, 0, 1, 0, 1, 2, 3, 4].join(),
        'SWD_MEMORY WRITE\'s fields');
    check(schema.decodeSwdWrite(schema.encodeSwdWrite({ address: 8, width: 2, flags: 0,
        data: Uint8Array.of(9, 9) })).data.join() === '9,9', 'WRITE decodes');

    check((await read(0x20000000, 4, 4)).join() === '0,1,2,3', 'READ needs no claim');
    let e = await rejects(write(0x20000000, 4, [1, 2, 3, 4]));
    check(e?.code === 'NOT_CLAIMED', 'WRITE needs the claim');

    await airfrog.claim(1000);
    const r = await write(0x20000000, 4, [0xde, 0xad, 0xbe, 0xef]);
    check(r.length === 0 && (await read(0x20000000, 4, 1)).join() === '222,173,190,239', 'WRITE writes');
    e = await rejects(write(0x20000001, 4, [1, 2, 3, 4]));
    check(e?.code === 'OUT_OF_RANGE', 'a misaligned WRITE is OUT_OF_RANGE');
    e = await rejects(write(0x20000000, 2, [1]));
    check(e?.code === 'OUT_OF_RANGE', 'a WRITE of a partial width is OUT_OF_RANGE');
    fake.memoryFaultFrom = 0x20000004;
    e = await rejects(write(0x20000000, 1, [1, 2, 3, 4, 5, 6]));
    check(e?.code === 'MEMORY_FAULT' && fake.memory.get(0x20000003) === 4 && !fake.memory.has(0x20000004),
        'a faulting WRITE is MEMORY_FAULT, with the bytes before it written');
    airfrog.release();
    airfrog.close();
}

// Requests and errors
{
    const { fake, host } = serve({ busyClaims: 1 });
    const airfrog = await Airfrog.connect(host);
    let e = await rejects(airfrog.claim(1000));
    check(e?.code === 'BUSY' && e.detail === '' && e.message === 'Target in use. Try again later.',
        `BUSY for a client (${e?.message})`);
    e = await rejects(airfrog.targetCmd(Service.PICOBOOT_ORICP, Operation.PICOBOOT_ORICP_COMMAND,
        new Uint8Array(0), 1000));
    check(e?.code === 'NOT_OFFERED', 'NOT_OFFERED');
    e = await rejects(airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
        new Uint8Array(0), 1000));
    check(e?.code === 'NOT_CLAIMED', 'NOT_CLAIMED without a claim');

    await airfrog.claim(1000);
    fake.endClaimBeforeNext = true;
    fake.received = [];
    await airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
        new Uint8Array(0), 1000);
    check(fake.received.map(m => m.type).join() === [TARGET_CMD, CLAIM, TARGET_CMD].join(),
        'a claim Airfrog ended is claimed again and the command sent again');

    fake.received = [];
    const both = await Promise.all([
        airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
            new Uint8Array(0), 1000),
        airfrog.airfrogCmd(7, new Uint8Array([1, 2]), 1000),
    ]);
    check(new TextDecoder().decode(both[1].subarray(0, 3)) === 'cmd' && both[1][3] === 7 && both[1][5] === 1,
        'airfrogCmd() returns the response fields');
    check(fake.received.length === 2, 'requests made together are sent one at a time');
    airfrog.release();

    const targets = [];
    airfrog.addEventListener('target', ev => targets.push(ev.detail));
    await airfrog.resetBoot();
    check(!airfrog.getTarget().identified(), 'resetBoot(): TARGET IDENTIFYING before the response');
    const found = await airfrog.waitForTarget(2000, t => t.identified());
    check(found?.offers(Service.PICOBOOT_RP2350_SWD) && targets.length === 2, 'waitForTarget() and the target event');
    check(await airfrog.waitForTarget(50, t => t.offers(Service.PICOBOOT_ORICP)) === null, 'waitForTarget() times out with null');

    const results = await airfrog.identify(IdentifyFlag.NO_SWD, [Firmware.ONE_ROM, Firmware.ONE_ROM_LAB]);
    check(results.join() === [IdentifyResult.MATCHED, IdentifyResult.NOT_CHECKED].join(), 'identify() results');
    const id = fake.received.find(m => m.type === IDENTIFY).payload;
    check(id.length === 12 && id.readUInt16LE(0) === 1 && id.readUInt32LE(8) === 2, 'IDENTIFY request fields');

    fake.received = [];
    e = await rejects(airfrog.resetPins({
        resetPin: 'J1-4-TOOLONG', resetLevel: PinLevel.LOW, resetMs: 20, bootPin: null,
    }));
    check(e?.code === 'PIN_NAME' && fake.received.length === 0, 'a long pin name fails without sending');
    await airfrog.resetPins({ resetPin: 'J1-4', resetLevel: PinLevel.LOW, resetMs: 20, bootPin: 'J1-6',
        bootLevel: PinLevel.LOW, bootDelayMs: 10, bootHoldMs: 100 });
    const pins = fake.received.find(m => m.type === TARGET_CMD).payload.subarray(4);
    check(pins.length === 28 && pins.subarray(0, 4).toString() === 'J1-4' && pins.readUInt16LE(10) === 20
        && pins.subarray(12, 16).toString() === 'J1-6' && pins.readUInt16LE(24) === 100, 'RESET_PINS fields');

    let closed = null;
    airfrog.addEventListener('close', ev => { closed = ev.detail; });
    fake.dropNext = true;
    e = await rejects(airfrog.airfrogCmd(1, new Uint8Array(0), 100));
    check(e?.code === 'TIMEOUT' && airfrog.isClosed() && closed === e, 'a timeout closes the connection');
    e = await rejects(airfrog.airfrogCmd(1, new Uint8Array(0), 100));
    check(e === closed, 'a request after close fails with the reason');
}
{
    const { fake, host } = serve({ password: 'frog' });
    const airfrog = await Airfrog.connect(host, 'frog');
    fake.corruptNext = true;
    const e = await rejects(airfrog.airfrogCmd(1, new Uint8Array(0), 1000));
    await sleep(10);
    check(e?.code === 'INVALID_MESSAGE' && FakeWebSocket.opened.at(-1).closeCode === 4001,
        `a bad hmac closes with 4001 (${e?.message})`);
}
{
    const { fake, host } = serve();
    const airfrog = await Airfrog.connect(host);
    let closed = null;
    airfrog.addEventListener('close', ev => { closed = ev.detail; });
    fake.sessions.values().next().value.close(4003);
    await sleep(10);
    check(closed?.code === 'PASSWORD_CHANGED', 'Airfrog\'s close code reaches the close event');
}

// K is computed without a connection open, and LOGIN follows HELLO at once
{
    const { fake, host } = serve({ password: 'Frog pond 1' });
    const airfrog = await Airfrog.connect(host, 'Frog pond 1');
    const sessions = [...new Set(fake.received.map(m => m.session))];
    check(fake.opened === 2 && !fake.received.some(m => m.session === 1)
        && fake.received.find(m => m.session === 2)?.type === 2,
    'without K: the first connection is closed after HELLO, and the next sends LOGIN first');
    airfrog.close();
    const again = await Airfrog.connect(host, 'Frog pond 1');
    check(fake.opened === 3 && fake.received.filter(m => m.session === 3)[0]?.type === 2,
        `with K kept for HELLO's salt and iterations: one connection (${sessions})`);
    again.close();
    fake.salt = crypto.randomBytes(16);
    fake.key = crypto.pbkdf2Sync('Frog pond 1', fake.salt, fake.config.iterations, 32, 'sha256');
    const changed = await Airfrog.connect(host, 'Frog pond 1');
    check(!changed.isClosed() && fake.opened === 5, 'a new salt: K is computed again');
    changed.close();
}

// Iterations below MIN_ITERATIONS
{
    const { fake, host } = serve({ password: 'frog', iterations: schema.MIN_ITERATIONS - 1 });
    let e = await rejects(Airfrog.connect(host, 'frog'));
    check(e?.code === 'ITERATIONS_TOO_LOW' && e.detail === schema.MIN_ITERATIONS - 1
        && e.message === ERRORS.ITERATIONS_TOO_LOW(), `iterations below MIN_ITERATIONS: ${e?.message}`);
    check(!fake.received.some(m => m.type === 2), 'below MIN_ITERATIONS LOGIN isn\'t sent');
    e = await rejects(Airfrog.connect(host));
    check(e?.code === 'ITERATIONS_TOO_LOW', 'below MIN_ITERATIONS fails before the password is asked for');
    const open = serve({ iterations: 1 });
    const airfrog = await Airfrog.connect(open.host);
    check(!airfrog.isClosed(), 'without a password the iterations don\'t matter');
    airfrog.close();
}

// checkHello
{
    const { fake, host } = serve({ password: 'frog' });
    let seen = null;
    const refused = new AirfrogError('OTHER_FIRMWARE', 'x', 'other firmware');
    const e = await rejects(Airfrog.connect(host, 'frog', { checkHello: (hello) => { seen = hello; return refused; } }));
    check(e === refused && seen?.manifestUrl === TEST_MANIFEST && !fake.received.some(m => m.type === 2),
        'checkHello() sees HELLO, and its error ends the connection before LOGIN');
    const airfrog = await Airfrog.connect(host, 'frog', { checkHello: () => null });
    check(!airfrog.isClosed(), 'checkHello() returning null logs in');
    airfrog.close();
}

// setPassword()
{
    const { fake, host } = serve({ iterations: 100002 });
    let airfrog = await Airfrog.connect(host);
    let closed = null;
    airfrog.addEventListener('close', ev => { closed = ev.detail; });
    await airfrog.setPassword('newfrog');
    await sleep(10);
    const fields = fake.received.at(-1).payload.subarray(2);
    const salt = fields.subarray(32);
    check(fields.length === 48 && salt.some(b => b !== 0)
        && fields.subarray(0, 32).equals(crypto.pbkdf2Sync('newfrog', salt, 100002, 32, 'sha256')),
        'setPassword() without a password sends K in the clear, from a random salt and HELLO\'s iterations');
    check(closed?.code === 'PASSWORD_CHANGED' && airfrog.isClosed(), 'the close event reports PASSWORD_CHANGED');
    let e = await rejects(Airfrog.connect(host));
    check(e?.code === 'PASSWORD_REQUIRED', 'the new password is required');
    airfrog = await Airfrog.connect(host, 'newfrog');
    const s = fake.sessions.values().next().value.key;
    await airfrog.setPassword('Toad2026x');
    await sleep(10);
    const changed = fake.received.at(-1).payload.subarray(2);
    const k = crypto.pbkdf2Sync('Toad2026x', changed.subarray(32), 100002, 32, 'sha256');
    const pad = crypto.createHmac('sha256', s).update('password').update(changed.subarray(32)).digest();
    check(!changed.subarray(0, 32).equals(k) && changed.subarray(0, 32).equals(Buffer.from(k.map((b, i) => b ^ pad[i]))),
        'logged in, setPassword() sends K XOR HMAC-SHA256(S, "password" ‖ salt)');
    airfrog = await Airfrog.connect(host, 'Toad2026x');
    check(!airfrog.isClosed(), 'Airfrog decrypts the key: the new password logs in');
    const s2 = fake.sessions.values().next().value.key;
    await airfrog.setPassword('');
    await sleep(10);
    const removal = fake.received.at(-1).payload.subarray(2);
    const zeroPad = crypto.createHmac('sha256', s2).update('password').update(Buffer.alloc(16)).digest();
    check(removal.subarray(0, 32).equals(zeroPad) && removal.subarray(32).every(b => b === 0),
        'logged in, an empty password sends K = 0 and salt = 0, K XORed with the pad');
    airfrog = await Airfrog.connect(host);
    check(!airfrog.isClosed(), 'an empty password removes it');
    airfrog.close();
}

// resetPassword()
{
    const { fake, host } = serve({ password: 'frog', interface: Interface.AP_BUTTON });
    await Airfrog.resetPassword(host, 'Newt2026x');
    await sleep(10);
    check(fake.opened === 2 && fake.received.length === 1 && fake.received[0].session === 2,
        'resetPassword(): a connection reads HELLO, K is computed, and the next sends SET_PASSWORD first');
    check(fake.received.map(m => m.type).join() === String(AIRFROG_CMD) && fake.sentKey
        .equals(crypto.pbkdf2Sync('Newt2026x', fake.salt, schema.MIN_ITERATIONS, 32, 'sha256')),
        'resetPassword() sends SET_PASSWORD before LOGIN, its key in the clear');
    const airfrog = await Airfrog.connect(host, 'Newt2026x');
    check(!airfrog.isClosed(), 'resetPassword(): the new password logs in');
    airfrog.close();
    const station = serve({ password: 'frog' });
    const e = await rejects(Airfrog.resetPassword(station.host, 'Newt2026x'));
    check(e?.code === 'NOT_PERMITTED' && e.message === ERRORS.NOT_PERMITTED(),
        `resetPassword() elsewhere: NOT_PERMITTED (${e?.message})`);
}

// setWifiAp() and getWifiAp()
{
    const { fake, host } = serve({ interface: Interface.AP });
    const airfrog = await Airfrog.connect(host);
    await airfrog.setWifiAp('bench-ap', 'apsecret1');
    check(fake.received.at(-1).payload.readUInt16LE(0) === schema.Command.SET_WIFI_AP
        && fake.wifiAp?.ssid === 'bench-ap' && fake.wifiAp.password === 'apsecret1', 'setWifiAp(): SET_WIFI_AP');
    const ap = await airfrog.getWifiAp();
    check(fake.received.at(-1).payload.readUInt16LE(0) === schema.Command.GET_WIFI_AP && ap.state === schema.AP_ON
        && ap.stations === 1 && ap.ssid === 'bench-ap' && Array.from(ap.ipv4).join('.') === '192.168.4.1',
    'getWifiAp(): GET_WIFI_AP decoded');
    airfrog.close();
}

// ERROR codes this client names, and one it doesn't
for (const [code, name] of [[16, 'IMAGE_INVALID'], [20, 'NOT_PERMITTED'], [21, 'SIGNATURE_INVALID'], [17, 'RESTARTING'],
    [8, 'CODE']]) {
    const { host } = serve({ airfrogCmdError: code });
    const airfrog = await Airfrog.connect(host);
    const e = await rejects(airfrog.airfrogCmd(0x10, new Uint8Array(0), 1000));
    check(e?.code === name && e.message === ERRORS[name](code) && !airfrog.isClosed(), `ERROR ${code} is ${name} (${e?.message})`);
    airfrog.close();
}

// Extension errors and their texts
for (const [code, name] of [[10, 'INSTALL_IN_PROGRESS'], [11, 'EXTENSION_INVALID'], [12, 'EXTENSION_UNSUPPORTED'],
    [13, 'NO_SPACE']]) {
    const { host } = serve({ airfrogCmdError: code });
    const airfrog = await Airfrog.connect(host);
    const e = await rejects(airfrog.installExtension(new Uint8Array(8), 0));
    check(e?.code === name && e.message === ERRORS[name]() && !airfrog.isClosed(), `ERROR ${code} is ${name} (${e?.message})`);
    airfrog.close();
}
check(new AirfrogError('NOT_OFFERED').message === ERRORS.NOT_OFFERED(null)
    && new AirfrogError('NOT_RUNNING').message === ERRORS.NOT_RUNNING(null), 'NOT_OFFERED and NOT_RUNNING without a name');

// Responses are matched by RESPONSE
{
    const { fake, host } = serve();
    const airfrog = await Airfrog.connect(host);
    fake.beforeNext = { type: EXT_NOTIFY, payload: Buffer.from([3, 0, 0x61, 0x62, 0x63, 9]) };
    const r = await airfrog.airfrogCmd(7, new Uint8Array(0), 1000);
    check(r.length === 5 && !airfrog.isClosed(), 'EXT_NOTIFY before a response doesn\'t close the connection');

    await airfrog.claim(1000);
    fake.beforeNext = { type: TARGET_CMD, payload: Buffer.alloc(0) };
    const e = await rejects(airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
        new Uint8Array(0), 1000));
    await sleep(10);
    check(e?.code === 'INVALID_MESSAGE' && FakeWebSocket.opened.at(-1).closeCode === 4000,
        `a message of the request's type without RESPONSE closes with 4000 (${e?.detail})`);
}
{
    const { fake, host } = serve();
    const airfrog = await Airfrog.connect(host);
    fake.beforeNext = { type: 0x0042, payload: Buffer.alloc(2) };
    await airfrog.claim(1000);
    airfrog.release();
    await sleep(10);
    check(!airfrog.isClosed(), 'an unknown type is ignored');
    airfrog.close();
}

// Extension commands
{
    // GET_EXTENSIONS's response as websocket-protocol.md lays it out: one
    // entry with TAB, state stopped, reason crashed, and its image header.
    const header = Buffer.concat([Buffer.from('AFXI'), Buffer.from([1, 0, 0, 0, 2, 4, 5, 0]),
        Buffer.from([40, 0, 0, 0, 10, 0, 0, 0, 50, 0, 0, 0, 0, 1, 0, 0]), Buffer.from([8, 0]), Buffer.from('watchdog')]);
    // A list entry or an embedded structure: its bytes after their 2-byte length.
    const sized = (...parts) => {
        const b = Buffer.concat(parts.map(p => Buffer.from(p)));
        return Buffer.concat([Buffer.from([b.length, 0]), b]);
    };
    const state = [1, 0, 2, 0, 2, 0];
    const extensions = Buffer.concat([Buffer.from([1, 0]), sized(state, sized(header))]);
    const { fake, host } = serve({ extensions, metadata: Buffer.from('{"name":"watchdog"}') });
    const live = await Airfrog.connect(host);
    const fields = () => new Uint8Array(fake.received.at(-1).payload.subarray(2));
    const command = () => fake.received.at(-1).payload.readUInt16LE(0);

    const list = await live.getExtensions();
    check(command() === schema.Command.GET_EXTENSIONS && JSON.stringify(list) === JSON.stringify([{ name: 'watchdog',
        flags: ExtensionFlag.TAB, wasmState: 2, wasmReason: 2, model: 1, wamr: '2.4.5' }]),
    'getExtensions() decodes the entries');

    fake.config.extensions = Buffer.concat([Buffer.from([2, 0]), sized(state, sized(header, 'new'), 'new'),
        sized(state, sized(header))]);
    check((await live.getExtensions()).map(x => x.name).join() === 'watchdog,watchdog',
        "getExtensions() skips bytes after an entry's and a header's fields");

    // A second entry follows each short one, so its bytes are there to read.
    for (const short of [sized(state, sized(header).subarray(0, -1)), sized(state, sized(header.subarray(0, -1)))]) {
        const bad = serve({ extensions: Buffer.concat([Buffer.from([2, 0]), short, sized(state, sized(header))]) });
        const other = await Airfrog.connect(bad.host);
        const failed = await rejects(other.getExtensions());
        check(failed.code === 'INVALID_MESSAGE', 'getExtensions() fails on a short entry or header');
        other.close();
    }

    fake.received = [];
    const image = Uint8Array.from({ length: 9000 }, (_, i) => i & 0xff);
    const signature = Uint8Array.from({ length: schema.SIGNATURE_LEN }, (_, i) => i + 1);
    await live.installExtension(image, SetExtensionFlag.TAB, signature);
    const install = fake.received.map(m => m.payload.readUInt16LE(0));
    check(install.join() === [schema.Command.EXT_BEGIN, schema.Command.EXT_WRITE, schema.Command.EXT_WRITE, schema.Command.EXT_WRITE,
        schema.Command.EXT_FINISH].join(), 'install: EXT_BEGIN, EXT_WRITE per max_transfer, EXT_FINISH');
    const begin = fake.received[0].payload.subarray(2);
    check(begin.length === schema.EXT_BEGIN_LEN && begin.readUInt32LE(schema.EXT_BEGIN_SIZE_OFFSET) === 9000
        && begin.subarray(schema.EXT_BEGIN_SHA256_OFFSET, schema.EXT_BEGIN_SHA256_OFFSET + 32)
            .equals(crypto.createHash('sha256').update(image).digest())
        && begin.readUInt16LE(schema.EXT_BEGIN_FLAGS_OFFSET) === SetExtensionFlag.TAB && begin.readUInt16LE(38) === 0
        && begin.subarray(schema.EXT_BEGIN_SIGNATURE_OFFSET).equals(Buffer.from(signature)),
        'EXT_BEGIN: size, SHA-256, flags, signature');
    const writes = fake.received.slice(1, 4).map(m => m.payload.subarray(2));
    check(writes.map(w => w.readUInt32LE(schema.OTA_WRITE_OFFSET_OFFSET)).join() === '0,4096,8192'
        && Buffer.concat(writes.map(w => w.subarray(schema.OTA_WRITE_HEAD))).equals(Buffer.from(image)),
        'EXT_WRITE: offset and data');
    check(fake.received[4].payload.length === 2, 'EXT_FINISH has no fields');
    fake.received = [];
    const installing = live.installExtension(image, 0);
    const other = live.airfrogCmd(schema.Command.GET_HW_INFO, new Uint8Array(0), 1000);
    await Promise.all([installing, other]);
    check(fake.received[0].payload.subarray(2 + schema.EXT_BEGIN_SIGNATURE_OFFSET).every(b => b === 0)
        && fake.received[0].payload.length === 2 + schema.EXT_BEGIN_LEN,
        'EXT_BEGIN without a signature: 74 zero bytes');
    check(fake.received.map(m => m.payload.readUInt16LE(0)).join() === [schema.Command.EXT_BEGIN, schema.Command.EXT_WRITE,
        schema.Command.EXT_WRITE, schema.Command.EXT_WRITE, schema.Command.EXT_FINISH, schema.Command.GET_HW_INFO].join(),
    'a request made during an install is sent after EXT_FINISH');

    await live.removeExtension('watchdog');
    check(command() === schema.Command.EXT_REMOVE && Buffer.from(fields()).equals(Buffer.from([8, 0, ...Buffer.from('watchdog')])),
        'EXT_REMOVE: the name');
    const meta = await live.getExtensionMetadata('watchdog');
    check(command() === schema.Command.GET_EXTENSION_METADATA && schema.decodeExtensionName(fields())?.name === 'watchdog'
        && meta.name === 'watchdog', 'GET_EXTENSION_METADATA: the name, and the metadata parsed');
    fake.config.metadata = Buffer.from('{');
    const notJson = await rejects(live.getExtensionMetadata('watchdog'));
    check(notJson.code === 'INVALID_MESSAGE' && !live.isClosed(),
        "metadata that isn't JSON fails with INVALID_MESSAGE and the connection stays open");
    await live.setExtensions([{ name: 'b', flags: ExtensionFlag.TAB }, { name: 'aa', flags: 0 }]);
    const b = [1, 0, 0, 0, 1, 0, 0x62];
    const aa = [0, 0, 0, 0, 2, 0, 0x61, 0x61];
    check(command() === schema.Command.SET_EXTENSIONS
        && Buffer.from(fields()).equals(Buffer.concat([Buffer.from([2, 0]), sized(b), sized(aa)])),
        'SET_EXTENSIONS: count, then a length, flags, reserved and name per entry');
    const names = (p) => schema.decodeSetExtensions(new Uint8Array(p))?.entries.map(e => e.name).join();
    check(names(Buffer.concat([Buffer.from([2, 0]), sized(b, 'new'), sized(aa)])) === 'b,aa',
        "decodeSetExtensions() skips bytes after an entry's fields");
    check(names(Buffer.concat([Buffer.from([2, 0]), sized(b.slice(0, -1)), sized(aa)])) === undefined,
        'decodeSetExtensions() returns null for a short entry');

    // EXT_CMD and EXT_NOTIFY
    const watchdog = live.extension('watchdog');
    check(live.extension('watchdog') === watchdog, 'extension() returns the same Extension for a name');
    const reply = await watchdog.command(new Uint8Array([1, 2, 3]), 1000);
    const sent = fake.received.at(-1);
    check(sent.type === EXT_CMD && sent.payload.equals(Buffer.from([8, 0, ...Buffer.from('watchdog'), 1, 2, 3]))
        && Buffer.from(reply).equals(Buffer.from([...Buffer.from('watchdog'), 1, 2, 3])),
        'command() sends the name and data and returns the reply');
    fake.received = [];
    let e = await rejects(watchdog.command(new Uint8Array(4097), 1000));
    check(e?.code === 'TRANSFER_TOO_LARGE' && fake.received.length === 0 && !live.isClosed(),
        `data over 4,096 bytes isn't sent (${e?.message})`);

    const notes = [], others = [];
    watchdog.addEventListener('notify', ev => notes.push(ev.detail));
    live.extension('other').addEventListener('notify', ev => others.push(ev.detail));
    fake.notify('watchdog', [7, 8]);
    fake.notify('unknown', [1]);
    fake.notify('other', []);
    await sleep(10);
    check(notes.length === 1 && notes[0] instanceof Uint8Array && notes[0].join() === '7,8'
        && others.length === 1 && others[0].length === 0 && !live.isClosed(),
        'EXT_NOTIFY reaches its Extension only, and one for no Extension is dropped');

    fake.extErrors = { watchdog: 5, other: 3, gone: 7 };
    e = await rejects(watchdog.command(new Uint8Array(0), 1000));
    check(e?.code === 'NOT_RUNNING' && e.detail === 'watchdog' && e.message === 'Extension watchdog not running.',
        `NOT_RUNNING (${e?.message})`);
    e = await rejects(live.extension('other').command(new Uint8Array(0), 1000));
    check(e?.code === 'NOT_OFFERED' && e.message === 'Extension other doesn\'t handle commands.',
        `NOT_OFFERED for EXT_CMD (${e?.message})`);
    e = await rejects(live.extension('gone').command(new Uint8Array(0), 1000));
    check(e?.code === 'OUT_OF_RANGE' && e.detail === 'gone' && e.message === 'Extension gone not installed.'
        && !live.isClosed(), `an extension not installed is OUT_OF_RANGE (${e?.message})`);
    check(throwsType(() => live.extension()), 'extension() requires a name outside an extension UI');
    live.close();
}

// The bridge, with a fake bridge window
const AIRFROG_ORIGIN = 'http://airfrog.test';

class FakeWindow {
    constructor(origin) {
        this.origin = origin;
        this.listeners = { message: [], pagehide: [] };
        this.closed = false;
    }
    addEventListener(type, fn) { this.listeners[type].push(fn); }
    removeEventListener(type, fn) { this.listeners[type] = this.listeners[type].filter(f => f !== fn); }
    deliver(data, origin, source) {
        const event = { data: structuredClone(data), origin, source };
        setTimeout(() => this.listeners.message.forEach(fn => fn(event)), 0);
    }
}

/** The bridge window: logs in after loginMs and relays to fake. */
class FakeBridge {
    constructor(site, fake, loginMs = 10) {
        this.site = site;
        this.fake = fake;
        this.posted = [];
        this.closed = false;
        setTimeout(() => {
            if (this.closed) return;
            this.session = fake.connect(false,
                (message) => this.post(message),
                (code) => this.post({ close: { code: 'CLOSED', detail: code, message: `closed ${code}` } }));
            const hello = Buffer.alloc(50);
            hello.writeUInt16LE(1, 0);
            hello.writeUInt32LE(4096, 4);
            hello.writeUInt16LE(0, 44);
            this.post({ type: 1, flags: 0, payload: new Uint8Array(hello) });
            this.post({ type: 3, flags: 0,
                payload: new Uint8Array((fake.target === TARGETS.bootRom ? bootRomPayload : null)) });
        }, loginMs);
    }
    post(message, origin = AIRFROG_ORIGIN, source = this) {
        this.site.deliver({ airfrogBridge: message }, origin, source);
    }
    postMessage(data, targetOrigin) {
        if (targetOrigin !== AIRFROG_ORIGIN) return;
        this.posted.push(structuredClone(data.airfrogBridge));
        const m = data.airfrogBridge;
        if (m.close) {
            // Handled later, as a browser delivers it. A bridge window that
            // has posted closes the WebSocket with the page's code, then
            // closes itself. One closed first closes it with its own reason.
            setTimeout(() => {
                if (this.closed) {
                    return;
                }
                this.closeCode = m.close.closeCode;
                this.session?.ended();
                if (this.session) {
                    this.closedItself = true;
                    this.closed = true;
                }
            }, 0);
        } else {
            setTimeout(() => this.session.receive(structuredClone(m)), 0);
        }
    }
    close() {
        if (!this.closed) {
            this.closedByPage = true;
        }
        this.closed = true;
    }
}

const { targetPayload } = await import('./fake-airfrog.mjs');
const bootRomPayload = targetPayload(TARGETS.bootRom);

function bridgeSite(fake, options = {}) {
    const site = new FakeWindow('https://onerom.org');
    site.opens = [];
    site.open = (url, name, features) => {
        site.opens.push({ url, name, features });
        if (options.blocked) return null;
        site.bridge = new FakeBridge(site, fake, options.loginMs);
        return site.bridge;
    };
    globalThis.window = site;
    globalThis.location = { origin: 'https://onerom.org' };
    return site;
}

{
    const fake = new FakeAirfrog();
    const site = bridgeSite(fake);
    const airfrog = await Airfrog.connectBridge('airfrog.test');
    check(site.opens[0].url === 'http://airfrog.test/#bridge=https://onerom.org' && site.opens[0].name === '_blank'
        && /popup/.test(site.opens[0].features), 'connectBridge() opens Airfrog\'s page with #bridge=ORIGIN');
    check(airfrog.getMaxTransfer() === 4096 && airfrog.getTarget().offers(Service.PICOBOOT_RP2350_SWD),
        'HELLO and TARGET through the bridge');

    await airfrog.claim(1000);
    await airfrog.targetCmd(Service.PICOBOOT_RP2350_SWD, Operation.PICOBOOT_RP2350_SWD_INTERFACE_RESET,
        new Uint8Array(0), 1000);
    airfrog.release();
    check(fake.closes.length === 0, 'a target command through the bridge');
    check(site.bridge.posted.every(m => m.close || (Number.isInteger(m.type) && m.payload instanceof Uint8Array)),
        'the page posts types and payloads');

    // Messages from elsewhere are ignored
    site.deliver({ airfrogBridge: { close: { code: 'CLOSED' } } }, 'https://evil.test', site.bridge);
    site.deliver({ airfrogBridge: { close: { code: 'CLOSED' } } }, AIRFROG_ORIGIN, {});
    await sleep(10);
    check(!airfrog.isClosed(), 'messages from another origin or window are ignored');

    let closed = null;
    airfrog.addEventListener('close', ev => { closed = ev.detail; });
    site.bridge.post({ close: { code: 'CLOSED', detail: null, message: 'The airfrog.test window ended the connection.' } });
    await sleep(10);
    check(airfrog.isClosed() && closed?.code === 'CLOSED' && closed.message === 'The airfrog.test window ended the connection.',
        'Disconnect in Airfrog\'s window reaches the close event');
    check(site.listeners.message.length === 0, 'the page stops listening');
}
{
    const fake = new FakeAirfrog();
    const site = bridgeSite(fake);
    const airfrog = await Airfrog.connectBridge('airfrog.test');
    airfrog.close();
    await sleep(10);
    check(site.bridge.closedItself && !site.bridge.closedByPage && site.bridge.posted.at(-1).close && airfrog.isClosed(),
        'close() tells Airfrog\'s window, which closes itself');
}
{
    const site = bridgeSite(new FakeAirfrog(), { loginMs: 100000 });
    const pending = Airfrog.connectBridge('airfrog.test');
    site.listeners.pagehide.forEach(fn => fn());
    const e = await rejects(pending);
    check(e?.code === 'CLOSED' && site.bridge.closedByPage, 'leaving the page before login closes Airfrog\'s window');
}
{
    const site = bridgeSite(new FakeAirfrog());
    const airfrog = await Airfrog.connectBridge('airfrog.test');
    site.bridge.postMessage = () => {};
    site.listeners.pagehide.forEach(fn => fn());
    check(site.bridge.closedByPage && airfrog.isClosed(), 'leaving the page closes Airfrog\'s window');
}
{
    const site = bridgeSite(new FakeAirfrog(), { loginMs: 100000 });
    const pending = Airfrog.connectBridge('airfrog.test');
    site.bridge.closed = true;
    const e = await rejects(pending);
    check(e?.code === 'CLOSED' && e.message === 'The airfrog.test window was closed.',
        'closing Airfrog\'s window before login rejects');
}
{
    const site = bridgeSite(new FakeAirfrog(), { loginMs: 100000 });
    const pending = Airfrog.connectBridge('airfrog.test');
    site.bridge.post({ close: { code: 'ACCESS_POINT', detail: null } });
    const e = await rejects(pending);
    check(e?.code === 'ACCESS_POINT' && e.message === BRIDGE.ON_AP('onerom.org', 'airfrog.test'),
        `a bridge window over the access point rejects with ACCESS_POINT (${e?.message})`);
}
{
    bridgeSite(new FakeAirfrog(), { blocked: true });
    const e = await rejects(Airfrog.connectBridge('airfrog.test'));
    check(e?.code === 'CONNECT' && e.message === 'Connecting to airfrog.test opens a pop-up window which the '
        + 'browser blocked. Allow pop-ups for onerom.org, then retry.',
        'a window the browser didn\'t open rejects with CONNECT');
    globalThis.location = { origin: 'http://onerom.org:8000' };
    const plain = await rejects(Airfrog.connectBridge('airfrog.test'));
    check(/Allow pop-ups for http:\/\/onerom.org:8000, then retry/.test(plain?.message),
        'a website not on https by its full address');
}
{
    const fake = new FakeAirfrog();
    const site = bridgeSite(fake);
    const airfrog = await Airfrog.connectBridge('airfrog.test');
    site.bridge.post({ type: 0x0042, flags: 0, payload: new Uint8Array(3) });
    await airfrog.claim(1000);
    airfrog.release();
    site.bridge.post({ type: CLAIM, flags: RESPONSE, payload: new Uint8Array(0) });
    await sleep(10);
    check(airfrog.isClosed() && site.bridge.closeCode === 4000, 'an unrequested response closes with 4000 and an unknown type doesn\'t');
}

// The fake's status LED and RGB LED commands, and the status LED setting
{
    const { fake, host } = serve({ bootColours: [[1, 2, 3]] });
    const airfrog = await Airfrog.connect(host);
    const EMPTY = new Uint8Array(0);
    const cmd = (command, fields = EMPTY) => airfrog.airfrogCmd(command, fields, 1000);
    const rgb = (...colours) => colours.map(([red, green, blue]) => ({ red, green, blue }));
    const { Command: C, RgbFlag, SettingsFlag, StatusLedMode } = schema;
    check(schema.decodeStatusLed(await cmd(C.GET_STATUS_LED)).mode === StatusLedMode.AUTO, 'GET_STATUS_LED: AUTO at boot');
    await cmd(C.SET_STATUS_LED, schema.encodeSetStatusLed({ mode: StatusLedMode.OFF }));
    check(schema.decodeStatusLed(await cmd(C.GET_STATUS_LED)).mode === StatusLedMode.OFF, 'SET_STATUS_LED sets the override');
    check((await rejects(cmd(C.SET_STATUS_LED, schema.encodeSetStatusLed({ mode: 3 }))))?.code === 'OUT_OF_RANGE'
        && fake.statusLedMode === StatusLedMode.OFF, 'SET_STATUS_LED mode 3: OUT_OF_RANGE');
    await cmd(C.LOCATE);
    check(fake.locates === 1, 'LOCATE');
    const get = async () => schema.decodeRgb(await cmd(C.GET_RGB));
    const boot = await get();
    check(boot.maxCount === 64 && boot.count === 1 && boot.colours[0].blue === 3 && boot.bootCount === 1,
        'GET_RGB at boot: max_count 64 and the boot colours');
    await cmd(C.SET_RGB, schema.encodeSetRgb({ flags: RgbFlag.CURRENT, colours: rgb([4, 4, 4], [5, 5, 5], [6, 6, 6]) }));
    await cmd(C.SET_RGB, schema.encodeSetRgb({ flags: RgbFlag.CURRENT, colours: rgb([7, 7, 7]) }));
    const current = await get();
    check(current.count === 3 && current.colours.map(c => c.red).join() === '7,5,6',
        'SET_RGB: count is the most LEDs set since boot, and LEDs after count keep their colours');
    const outOfRange = [];
    for (const [flags, colours] of [[0, rgb([1, 1, 1])], [RgbFlag.CURRENT | 4, rgb([1, 1, 1])], [RgbFlag.CURRENT, []],
        [RgbFlag.BOOT, []], [RgbFlag.CURRENT | RgbFlag.BOOT, []], [4, []],
        [RgbFlag.BOOT, rgb(...Array.from({ length: 65 }, () => [1, 1, 1]))]]) {
        outOfRange.push((await rejects(cmd(C.SET_RGB, schema.encodeSetRgb({ flags, colours }))))?.code);
    }
    check(outOfRange.every(c => c === 'OUT_OF_RANGE') && fake.bootColours.join() === '1,2,3',
        `SET_RGB's OUT_OF_RANGE cases, count 0 with any flags among them, and the boot colours kept (${outOfRange})`);
    const s = schema.decodeSettings(await cmd(C.GET_SETTINGS));
    await cmd(C.SET_SETTINGS, schema.encodeSettings({ ...s, flags: SettingsFlag.STATUS_LED_DISABLED }));
    check(schema.decodeSettings(await cmd(C.GET_SETTINGS)).flags === SettingsFlag.STATUS_LED_DISABLED,
        'SET_SETTINGS keeps STATUS_LED_DISABLED');
    check((await rejects(cmd(C.SET_SETTINGS, schema.encodeSettings({ ...s, flags: 8 }))))?.code === 'OUT_OF_RANGE',
        'SET_SETTINGS with a reserved flag: OUT_OF_RANGE');
    check(fake.closes.length === 0, 'fake saw no protocol errors');
    airfrog.close();
}
{
    const { fake, host } = serve({ rgbStoreError: 13 });
    const airfrog = await Airfrog.connect(host);
    const e = await rejects(airfrog.airfrogCmd(schema.Command.SET_RGB, schema.encodeSetRgb({
        flags: schema.RgbFlag.CURRENT | schema.RgbFlag.BOOT, colours: [{ red: 1, green: 1, blue: 1 }] }), 1000));
    check(e?.code === 'NO_SPACE' && fake.colours[0][0] === 0 && fake.bootColours.join() === '0,0,0',
        'SET_RGB: storing the boot colours fails before the current colours are set');
    airfrog.close();
}
{
    const { host } = serve();
    const airfrog = await Airfrog.connect(host);
    const rgb = schema.decodeRgb(await airfrog.airfrogCmd(schema.Command.GET_RGB, new Uint8Array(0), 1000));
    check(rgb.count === 1 && rgb.bootCount === 1 && [...rgb.colours, ...rgb.bootColours].every(c => !c.red && !c.green && !c.blue),
        'GET_RGB at boot without stored boot colours: the default, one colour off');
    airfrog.close();
}
for (const [command, length] of [[0x25, 1], [0x26, 3], [0x27, 1], [0x28, 1], [0x29, 3], [0x29, 7]]) {
    const { fake, host } = serve();
    const airfrog = await Airfrog.connect(host);
    const fields = new Uint8Array(length);
    fields[0] = 1;
    fields[2] = 2;
    await rejects(airfrog.airfrogCmd(command, fields, 1000));
    check(fake.closes.join() === '4000', `command 0x${command.toString(16)} with ${length} bytes closes with 4000`);
}

process.stdout.write(failures ? `${failures} FAILED\n` : 'all passed\n');
process.exit(failures ? 1 : 0);
