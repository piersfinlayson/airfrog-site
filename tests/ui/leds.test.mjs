// Copyright (C) 2026 Piers Finlayson <piers@piers.rocks>
//
// MIT License

// The fake Airfrog's status LED and RGB LED commands, and the status LED
// setting, against websocket-protocol.md.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { serve, until } from './helpers.mjs';
import { Airfrog } from '../../js/airfrog.js';
import {
    Command, ERROR_INTERNAL_ERROR, ERROR_NO_SPACE, RgbFlag, SettingsFlag, StatusLedMode, decodeRgb, decodeSettings,
    decodeStatusLed, encodeSetRgb, encodeSetStatusLed, encodeSettings,
} from '../../js/schema.js';
import { RGB_MAX } from './fake-airfrog.mjs';

const EMPTY = new Uint8Array(0);
const rgb = (...colours) => colours.map(([red, green, blue]) => ({ red, green, blue }));

async function connect(config) {
    const { fake, host } = serve(config);
    return { fake, airfrog: await Airfrog.connect(host) };
}

async function rejects(promise) {
    try {
        await promise;
    } catch (e) {
        return e;
    }
    assert.fail('resolved');
}

test('GET_STATUS_LED and SET_STATUS_LED', async () => {
    const { fake, airfrog } = await connect();
    assert.deepEqual(decodeStatusLed(await airfrog.airfrogCmd(Command.GET_STATUS_LED, EMPTY, 1000)),
        { mode: StatusLedMode.AUTO });
    for (const mode of [StatusLedMode.ON, StatusLedMode.OFF, StatusLedMode.AUTO]) {
        assert.equal((await airfrog.airfrogCmd(Command.SET_STATUS_LED, encodeSetStatusLed({ mode }), 1000)).length, 0);
        assert.equal(decodeStatusLed(await airfrog.airfrogCmd(Command.GET_STATUS_LED, EMPTY, 1000)).mode, mode);
    }
    const e = await rejects(airfrog.airfrogCmd(Command.SET_STATUS_LED, encodeSetStatusLed({ mode: 3 }), 1000));
    assert.equal(e.code, 'OUT_OF_RANGE');
    assert.equal(fake.statusLedMode, StatusLedMode.AUTO, 'mode 3 is not set');
    airfrog.close();
});

test('LOCATE', async () => {
    const { fake, airfrog } = await connect();
    await airfrog.airfrogCmd(Command.LOCATE, EMPTY, 1000);
    await airfrog.airfrogCmd(Command.LOCATE, EMPTY, 1000);
    assert.equal(fake.locates, 2);
    airfrog.close();
});

test('GET_RGB at boot: the default boot colours, one colour off, or the stored boot colours', async () => {
    const { airfrog } = await connect();
    assert.deepEqual(decodeRgb(await airfrog.airfrogCmd(Command.GET_RGB, EMPTY, 1000)),
        { maxCount: RGB_MAX, count: 1, colours: rgb([0, 0, 0]), bootCount: 1, bootColours: rgb([0, 0, 0]) });
    airfrog.close();
    const booted = await connect({ bootColours: [[1, 2, 3], [4, 5, 6]] });
    assert.deepEqual(decodeRgb(await booted.airfrog.airfrogCmd(Command.GET_RGB, EMPTY, 1000)),
        { maxCount: RGB_MAX, count: 2, colours: rgb([1, 2, 3], [4, 5, 6]), bootCount: 2,
            bootColours: rgb([1, 2, 3], [4, 5, 6]) });
    booted.airfrog.close();
});

test('SET_RGB: count is the most LEDs set since boot, and LEDs after count keep their colours', async () => {
    const { airfrog } = await connect();
    const set = (flags, colours) => airfrog.airfrogCmd(Command.SET_RGB, encodeSetRgb({ flags, colours }), 1000);
    const get = async () => decodeRgb(await airfrog.airfrogCmd(Command.GET_RGB, EMPTY, 1000));
    await set(RgbFlag.CURRENT, rgb([10, 20, 30], [40, 50, 60], [70, 80, 90]));
    await set(RgbFlag.CURRENT, rgb([1, 1, 1]));
    assert.deepEqual(await get(), { maxCount: RGB_MAX, count: 3, colours: rgb([1, 1, 1], [40, 50, 60], [70, 80, 90]),
        bootCount: 1, bootColours: rgb([0, 0, 0]) });
    await set(RgbFlag.BOOT, rgb([9, 9, 9]));
    assert.deepEqual((await get()).bootColours, rgb([9, 9, 9]));
    assert.equal((await get()).colours[0].red, 1, 'BOOT alone leaves the current colours');
    await set(RgbFlag.CURRENT | RgbFlag.BOOT, rgb([2, 2, 2], [3, 3, 3]));
    const both = await get();
    assert.deepEqual([both.colours, both.bootColours], [rgb([2, 2, 2], [3, 3, 3], [70, 80, 90]), rgb([2, 2, 2], [3, 3, 3])]);
    await set(RgbFlag.CURRENT, rgb(...Array.from({ length: RGB_MAX }, () => [5, 5, 5])));
    assert.equal((await get()).count, RGB_MAX, 'max_count colours are set');
    airfrog.close();
});

test('SET_RGB: OUT_OF_RANGE', async () => {
    const { fake, airfrog } = await connect();
    const cases = [
        ['neither flag', 0, rgb([1, 1, 1])],
        ['a reserved flag', RgbFlag.CURRENT | 4, rgb([1, 1, 1])],
        ['CURRENT with count 0', RgbFlag.CURRENT, []],
        ['BOOT with count 0', RgbFlag.BOOT, []],
        ['CURRENT and BOOT with count 0', RgbFlag.CURRENT | RgbFlag.BOOT, []],
        ['a reserved flag with count 0', 4, []],
        ['count over max_count', RgbFlag.BOOT, rgb(...Array.from({ length: RGB_MAX + 1 }, () => [1, 1, 1]))],
    ];
    for (const [what, flags, colours] of cases) {
        const e = await rejects(airfrog.airfrogCmd(Command.SET_RGB, encodeSetRgb({ flags, colours }), 1000));
        assert.equal(e.code, 'OUT_OF_RANGE', what);
    }
    assert.deepEqual([fake.colours, fake.bootColours], [[[0, 0, 0]], [[0, 0, 0]]], 'nothing is set');
    airfrog.close();
});

test('SET_RGB: storing the boot colours fails before the current colours are set', async () => {
    for (const [code, name] of [[ERROR_NO_SPACE, 'NO_SPACE'], [ERROR_INTERNAL_ERROR, 'CODE']]) {
        const { fake, airfrog } = await connect({ rgbStoreError: code });
        const e = await rejects(airfrog.airfrogCmd(Command.SET_RGB,
            encodeSetRgb({ flags: RgbFlag.CURRENT | RgbFlag.BOOT, colours: rgb([1, 2, 3]) }), 1000));
        assert.equal(e.code, name);
        assert.deepEqual([fake.colours, fake.bootColours], [[[0, 0, 0]], [[0, 0, 0]]]);
        airfrog.close();
    }
});

test('a restart clears the override and applies the boot colours', async () => {
    const { fake, airfrog } = await connect({ restartMs: 10 });
    await airfrog.airfrogCmd(Command.SET_STATUS_LED, encodeSetStatusLed({ mode: StatusLedMode.ON }), 1000);
    await airfrog.airfrogCmd(Command.SET_RGB, encodeSetRgb({ flags: RgbFlag.BOOT, colours: rgb([7, 7, 7]) }), 1000);
    await airfrog.airfrogCmd(Command.SET_RGB,
        encodeSetRgb({ flags: RgbFlag.CURRENT, colours: rgb([1, 1, 1], [2, 2, 2]) }), 1000);
    fake.restart(false);
    await until(() => !fake.restarting);
    assert.equal(fake.statusLedMode, StatusLedMode.AUTO);
    assert.deepEqual(fake.colours, [[7, 7, 7]]);
    airfrog.close();
});

test('a wrong length closes with 4000', async () => {
    const cases = [
        [Command.GET_STATUS_LED, new Uint8Array(1)],
        [Command.SET_STATUS_LED, new Uint8Array(3)],
        [Command.LOCATE, new Uint8Array(1)],
        [Command.GET_RGB, new Uint8Array(1)],
        [Command.SET_RGB, new Uint8Array(3)],
        [Command.SET_RGB, new Uint8Array([1, 0, 2, 0, 1, 2, 3])],
    ];
    for (const [command, fields] of cases) {
        const { fake, airfrog } = await connect();
        const e = await rejects(airfrog.airfrogCmd(command, fields, 1000));
        assert.equal(e.code, 'PROTOCOL_ERROR', `command ${command}, ${fields.length} bytes`);
        assert.deepEqual(fake.closes, [4000]);
    }
});

test('SET_SETTINGS keeps STATUS_LED_DISABLED, and a reserved flag is OUT_OF_RANGE', async () => {
    const { fake, airfrog } = await connect();
    const s = decodeSettings(await airfrog.airfrogCmd(Command.GET_SETTINGS, EMPTY, 1000));
    await airfrog.airfrogCmd(Command.SET_SETTINGS, encodeSettings({ ...s, flags: SettingsFlag.STATUS_LED_DISABLED }), 1000);
    assert.equal(decodeSettings(await airfrog.airfrogCmd(Command.GET_SETTINGS, EMPTY, 1000)).flags,
        SettingsFlag.STATUS_LED_DISABLED);
    const e = await rejects(airfrog.airfrogCmd(Command.SET_SETTINGS, encodeSettings({ ...s, flags: 8 }), 1000));
    assert.equal(e.code, 'OUT_OF_RANGE');
    assert.equal(fake.settings.flags, SettingsFlag.STATUS_LED_DISABLED);
    airfrog.close();
});
