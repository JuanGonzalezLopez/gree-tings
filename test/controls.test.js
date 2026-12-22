import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { GreeAirConditioner } from '../dist/platformAccessory.js';
import { DEFAULT_DEVICE_CONFIG, PLUGIN_NAME, PLATFORM_NAME } from '../dist/settings.js';
import crypto from '../dist/crypto.js';

const api = new HomebridgeAPI();
const { Characteristic: C, Service: S, uuid } = api.hap;
const base = { Pow: 1, Mod: 1, WdSpd: 3, Quiet: 0, Tur: 0, TemSen: 65, TemUn: 0, SetTem: 23, SwUpDn: 0 };

function setup(options = {}, initial = {}, cached) {
  const accessory = cached ?? new api.platformAccessory('Test AC', uuid.generate('mock'));
  accessory.context.device = { mac: '000000000000', address: '192.0.2.1', port: 7000, encryptionVersion: 1 };
  accessory.bound = true;
  accessory.registered = !!cached;
  const noop = () => {};
  const platform = {
    Characteristic: C, Service: S, log: { info: noop, debug: noop, warn: noop, error: noop },
    api: { hap: api.hap, registerPlatformAccessories: noop, updatePlatformAccessories: noop },
  };
  const sent = [];
  const socket = {
    send(message, port, address, callback) {
      const { pack } = JSON.parse(message);
      const { t, opt, p } = crypto.decrypt_v1(pack);
      assert.equal(t, 'cmd');
      sent.push(Object.fromEntries(opt.map((key, i) => [key, p[i]])));
      callback?.(null);
    },
  };
  const ac = new GreeAirConditioner(platform, accessory, { ...DEFAULT_DEVICE_CONFIG, ...options }, '', socket);
  ac.initAccessory();
  const receive = data => ac.handleMessage(Buffer.from(JSON.stringify({ i: 1, pack: crypto.encrypt_v1(data) })), accessory.context.device);
  const poll = values => {
    const state = { ...base, ...values };
    receive({ t: 'dat', r: 200, cols: Object.keys(state), dat: Object.values(state) });
  };
  const reply = (values = sent.at(-1), r = 200) => receive({ t: 'res', r, opt: Object.keys(values), p: Object.values(values) });
  const toggle = id => accessory.getServiceById(S.Switch, 'gree-' + id)?.getCharacteristic(C.On);
  poll(initial);
  return { ac, socket, sent, toggle, poll, reply, receive, accessory, hc: accessory.getService(S.HeaterCooler) };
}

test('COOL with Auto Fan sends only WdSpd and restores the last manual step', async () => {
  const { ac, sent, toggle, reply, hc } = setup({ autoFan: true }, { WdSpd: 4 });
  const auto = toggle('autoFan');
  const change = auto.handleSetRequest(true);
  assert.deepEqual(sent, [{ WdSpd: 0 }]);
  assert.equal(auto.value, false);
  reply();
  await change;
  assert.equal(ac.mode, 1);
  assert.equal(ac.power, true);
  assert.equal(hc.getCharacteristic(C.RotationSpeed).value, 2);
  const manual = auto.handleSetRequest(false);
  assert.deepEqual(sent[1], { WdSpd: 4 });
  reply();
  await manual;
});

test('poll and partial response update Auto Fan, overrides are cleared in one datagram', async () => {
  const { sent, toggle, poll, reply } = setup({ autoFan: true });
  const auto = toggle('autoFan');
  poll({ WdSpd: 0 });
  assert.equal(auto.value, true);
  reply({ Quiet: 2 });
  assert.equal(auto.value, false);
  const change = auto.handleSetRequest(true);
  assert.deepEqual(sent, [{ Quiet: 0, WdSpd: 0 }]);
  poll({ WdSpd: 0 });
  await change;
  assert.equal(auto.value, true);
});

test('off, dry, missing and stale data never cause writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const { sent, poll, toggle } = setup({ autoFan: true }, { Pow: 0 });
  const set = () => toggle('autoFan').handleSetRequest(true);
  await assert.rejects(set());
  poll({ Mod: 2 });
  await assert.rejects(set());
  poll({ WdSpd: undefined });
  await assert.rejects(set());
  poll({});
  t.mock.timers.tick(30000);
  await assert.rejects(set());
  assert.deepEqual(sent, []);
});

test('negative reply, mismatched value, packet loss, overlap and UDP errors fail the write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { toggle, socket, reply, receive } = setup({ autoFan: true });
  const set = () => toggle('autoFan').handleSetRequest(true);
  const negative = set();
  reply(undefined, 500);
  await assert.rejects(negative);
  const mismatch = set();
  receive({ t: 'res', r: 200, opt: ['WdSpd'], p: [0], val: [3] });
  await assert.rejects(mismatch);
  const lost = set();
  await assert.rejects(set());
  reply({ Lig: 1 });
  t.mock.timers.tick(2600);
  await assert.rejects(lost);
  socket.send = (msg, port, host, cb) => cb(new Error('UDP error'));
  await assert.rejects(set());
  assert.equal(toggle('autoFan').value, false);
});

test('default setup preserves upstream slider, temperature and service identity', async () => {
  const { ac, accessory, sent, hc } = setup();
  assert.equal(accessory.getService(S.Switch), undefined);
  assert.equal(accessory.getService(S.Fanv2), undefined);
  assert.equal(ac.currentTemperature, 25);
  assert.equal(ac.targetTemperature, 23);
  await hc.getCharacteristic(C.RotationSpeed).handleSetRequest(2);
  assert.deepEqual(sent, [{ WdSpd: 0, Quiet: 0, Tur: 0 }]);
  assert.equal(setup({ autoFan: true }, {}, accessory).hc, hc);
  setup({}, {}, accessory);
  assert.equal(accessory.getService(S.Switch), undefined);
});

test('Quiet, Turbo, Auto and manual speed replace each other without changing COOL', async () => {
  const { sent, toggle, reply, hc } = setup({ autoFan: true, quietFan: true, turboFan: true });
  for (const [id, command, position] of [
    ['quietFan', { Quiet: 2, WdSpd: 1 }, 1],
    ['turboFan', { Quiet: 0, Tur: 1, WdSpd: 5 }, 8],
    ['autoFan', { Tur: 0, WdSpd: 0 }, 2],
  ]) {
    const change = toggle(id).handleSetRequest(true);
    assert.deepEqual(sent.at(-1), command);
    reply();
    await change;
    assert.equal(hc.getCharacteristic(C.RotationSpeed).value, position);
    for (const other of ['autoFan', 'quietFan', 'turboFan']) {
      assert.equal(toggle(other).value, other === id);
    }
  }
  reply({ Tur: 1 });
  reply({ Tur: 0 });
  assert.equal(hc.getCharacteristic(C.RotationSpeed).value, 2);
});

for (const speedSteps of [3, 5]) {
  test('indoor slider remains separate from cached fan-only mode, ' + speedSteps + ' steps', async () => {
    const config = { indoorFan: true, speedSteps };
    const { accessory } = setup(config);
    const manual = accessory.getServiceById(S.Fan, 'gree-indoorFan');
    const { sent, reply, poll } = setup({ ...config, fanControlEnabled: true }, { WdSpd: 0 }, accessory);
    const legacy = accessory.services.find(s => s.UUID === S.Fanv2.UUID && !s.subtype);
    assert.ok(legacy);
    const active = manual.getCharacteristic(C.On);
    const slider = manual.getCharacteristic(C.RotationSpeed);
    const both = Promise.all([active.handleSetRequest(true), slider.handleSetRequest(80)]);
    assert.deepEqual(sent, [{ WdSpd: speedSteps === 3 ? 3 : 4 }]);
    reply();
    await both;
    assert.equal(legacy.getCharacteristic(C.Active).value, 0);
    const release = active.handleSetRequest(false);
    await Promise.resolve();
    assert.deepEqual(sent[1], { WdSpd: 0 });
    reply();
    await release;
    poll({ Mod: 3, WdSpd: 5 });
    assert.equal(slider.value, 100);
    assert.equal(legacy.getCharacteristic(C.Active).value, 1);
    setup({ fanControlEnabled: true }, {}, accessory);
    assert.equal(accessory.getService(S.Fanv2), legacy);
    assert.equal(accessory.getServiceById(S.Fan, 'gree-indoorFan'), undefined);
  });
}

test('paired Sleep and auxiliary switches use supported fields and independent acknowledgments', async () => {
  const config = { displayLight: true, sleepMode: true, energySaving: true, health: true, xFanSwitch: true };
  const { toggle, sent, reply, poll } = setup(config, { Lig: 0, SwhSlp: 0, SlpMod: 0, SvSt: 0, Health: 0, Blo: 0 });
  const results = Object.keys(config).map(id => toggle(id).handleSetRequest(true));
  assert.deepEqual(sent, [{ Lig: 1 }, { SwhSlp: 1, SlpMod: 1 }, { SvSt: 1 }, { Health: 1 }, { Blo: 1 }]);
  for (const values of [...sent].reverse()) {
    reply(values);
  }
  await Promise.all(results);
  poll({ Mod: 3, Lig: 0, Blo: 0, Health: -1 });
  assert.equal(toggle('displayLight').value, false);
  await assert.rejects(toggle('xFanSwitch').handleSetRequest(true));
  await assert.rejects(toggle('health').handleSetRequest(true));
  await assert.rejects(toggle('sleepMode').handleSetRequest(true));
  assert.equal(sent.length, 5);
});

test('Dry clears incompatible overrides and returns to COOL with no power command', async () => {
  const { sent, reply, toggle, hc } = setup({ dryMode: true }, { Tur: 1, SvSt: 1, Blo: 0 });
  const dry = toggle('dryMode');
  const start = dry.handleSetRequest(true);
  assert.deepEqual(sent[0], { Mod: 2, Tur: 0, SvSt: 0, Blo: 1 });
  reply();
  await start;
  assert.equal(hc.getCharacteristic(C.Active).value, 0);
  assert.equal(hc.getCharacteristic(C.CurrentHeaterCoolerState).value, 0);
  const stop = dry.handleSetRequest(false);
  assert.deepEqual(sent[1], { Mod: 1 });
  reply();
  await stop;
  assert.equal(hc.getCharacteristic(C.Active).value, 1);
});

test('vanes have independent named presets and remote updates clear old selections', async () => {
  const { toggle, sent, reply, poll, hc } = setup({
    verticalSwing: true, horizontalSwing: true, verticalAngles: true, horizontalAngles: true,
  }, { SwUpDn: 9, SwingLfRig: 1 });
  assert.equal(toggle('verticalSwing').value, true);
  const vertical = toggle('vertical2').handleSetRequest(true);
  const horizontal = toggle('horizontal6').handleSetRequest(true);
  assert.deepEqual(sent, [{ SwUpDn: 2 }, { SwingLfRig: 6 }]);
  reply(sent[0]);
  reply(sent[1]);
  await Promise.all([vertical, horizontal]);
  assert.equal(hc.getCharacteristic(C.SwingMode).value, 0);
  assert.equal(toggle('horizontalSwing').value, false);
  poll({ SwUpDn: 1, SwingLfRig: 4 });
  assert.equal(toggle('vertical2').value, false);
  assert.equal(toggle('horizontal6').value, false);
  assert.equal(toggle('horizontal4').value, true);
});

test('cooling-only removes Heat and Auto, ignores remote Heat and restores cached capabilities', async () => {
  const { accessory, hc } = setup({}, { Mod: 4 });
  const { ac, poll, sent } = setup({ coolingOnly: true }, { Mod: 4 }, accessory);
  const target = hc.getCharacteristic(C.TargetHeaterCoolerState);
  assert.deepEqual(target.props.validValues, [2]);
  assert.equal(await ac.getTargetHeaterCoolerState(), 2);
  assert.equal(await ac.getActive(), 0);
  assert.equal(await ac.getCurrentHeaterCoolerState(), 0);
  assert.equal(ac.targetTemperature, 23);
  poll({ Mod: 0 });
  assert.equal(hc.testCharacteristic(C.HeatingThresholdTemperature), false);
  for (const mode of [0, 1]) {
    await assert.rejects(ac.setTargetHeaterCoolerState(mode));
  }
  assert.deepEqual(sent, []);
  poll({ Mod: 4, Pow: 0 });
  const start = ac.setActive(1);
  assert.equal(sent[0].Mod, 1);
  assert.equal(sent[0].Pow, 1);
  poll({ Mod: 1, Pow: 1 });
  await start;
  setup({}, { Mod: 4 }, accessory);
  assert.deepEqual(target.props.validValues, [0, 1, 2]);
  assert.equal(hc.testCharacteristic(C.HeatingThresholdTemperature), true);
  assert.equal(target.value, 1);
});

const flags = [
  'autoFan', 'indoorFan', 'quietFan', 'turboFan', 'displayLight', 'xFanSwitch', 'sleepMode', 'health', 'energySaving',
  'dryMode', 'verticalSwing', 'horizontalSwing', 'verticalAngles', 'horizontalAngles', 'verticalSteps', 'horizontalSteps', 'coolingOnly', 'fanControlEnabled',
];

test('all configuration languages expose every option exactly once and default to disabled', () => {
  for (const file of ['config.schema.json', ...readdirSync('schemas').map(f => 'schemas/' + f)]) {
    const config = JSON.parse(readFileSync(file));
    assert.equal(config.pluginAlias, PLATFORM_NAME);
    const fields = config.schema.properties.devices.items.properties;
    const ui = config.layout.find(x => x.key === 'devices').items[0].items;
    for (const flag of flags) {
      assert.equal(fields[flag].type, 'boolean', file + flag);
      assert.ok(!fields[flag].default);
      assert.equal(ui.filter(x => x.key === 'devices[].' + flag && x.title).length, 1);
    }
  }
});

test('Homebridge cache round trip preserves original identity and reuses every service', () => {
  const config = Object.fromEntries(flags.map(key => [key, true]));
  const { accessory } = setup(config);
  accessory._associatedPlugin = PLUGIN_NAME;
  accessory._associatedPlatform = PLATFORM_NAME;
  const ids = acc => acc.services.map(s => [s.UUID, s.subtype]);
  const saved = JSON.parse(JSON.stringify(api.platformAccessory.serialize(accessory)));
  const restored = api.platformAccessory.deserialize(saved);
  setup(config, {}, restored);
  assert.equal(restored.UUID, accessory.UUID);
  assert.deepEqual(ids(restored), ids(accessory));
  assert.equal(restored.services.filter(s => s.UUID === S.Switch.UUID).length, 25);
  assert.equal(restored.getService(S.HeaterCooler).isPrimaryService, true);
  setup({}, {}, restored);
  assert.deepEqual(ids(restored), ids(setup().accessory));
});

test('opted-in units also confirm original power, speed and set point writes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { hc, sent, reply, poll } = setup({ autoFan: true });
  const shutdown = hc.getCharacteristic(C.Active).handleSetRequest(0);
  assert.deepEqual(sent[0], { Pow: 0 });
  t.mock.timers.tick(2600);
  await assert.rejects(shutdown);
  const retry = hc.getCharacteristic(C.Active).handleSetRequest(0);
  assert.deepEqual(sent[1], { Pow: 0 });
  reply();
  await retry;
  poll({});
  const temp = hc.getCharacteristic(C.CoolingThresholdTemperature).handleSetRequest(22);
  reply();
  await temp;
  const fan = hc.getCharacteristic(C.RotationSpeed).handleSetRequest(2);
  reply(undefined, 500);
  await assert.rejects(fan);
});

test('invalid messages cannot confirm a write or crash the bound handler', async () => {
  const { ac, toggle, reply, receive, accessory } = setup({ autoFan: true });
  const change = toggle('autoFan').handleSetRequest(true);
  ac.handleMessage(Buffer.from('{'), accessory.context.device);
  receive({ t: 'res', r: 200, opt: ['WdSpd'], p: [] });
  await assert.rejects(change);
  assert.equal(ac.speed, 3);
  const retry = toggle('autoFan').handleSetRequest(true);
  reply();
  await retry;
});

test('an unsupported Turbo sentinel does not block automatic speed or send Turbo', async () => {
  const { sent, toggle, reply } = setup({ autoFan: true, turboFan: true }, { Tur: -1 });
  await assert.rejects(toggle('turboFan').handleSetRequest(true));
  const change = toggle('autoFan').handleSetRequest(true);
  assert.deepEqual(sent[0], { WdSpd: 0 });
  reply();
  await change;
});

test('bridged v2 unit keeps its upstream envelope, silent window and response flow', async () => {
  const { ac, accessory, socket, toggle } = setup({ autoFan: true });
  const device = accessory.context.device;
  device.encryptionVersion = 2;
  device.mac = '01@000000000000';
  ac.isSilentTime = () => true;
  const packets = [];
  socket.send = msg => packets.push(JSON.parse(msg));
  const write = toggle('autoFan').handleSetRequest(true);
  assert.equal(packets.length, 1);
  const message = packets[0];
  assert.equal(message.tcid, '000000000000');
  assert.deepEqual(crypto.decrypt_v2(message.pack, message.tag), {
    t: 'cmd', sub: '01', opt: ['WdSpd', 'Buzzer_ON_OFF'], p: [0, 1],
  });
  const response = crypto.encrypt_v2({ t: 'res', r: 200, opt: ['WdSpd'], val: [0] });
  ac.handleMessage(Buffer.from(JSON.stringify(response)), device);
  await write;
  assert.equal(ac.speed, 0);
});

test('fan-only operation uses the upstream Fanv2 and leaves the manual slider independent', async () => {
  const { accessory, sent, reply, ac } = setup({ fanControlEnabled: true, indoorFan: true });
  const fan = accessory.getService(S.Fanv2);
  const start = fan.getCharacteristic(C.Active).handleSetRequest(1);
  assert.deepEqual(sent[0], { Mod: 3, Quiet: 0, Tur: 0 });
  reply();
  await start;
  assert.equal(ac.mode, 3);
  const stop = fan.getCharacteristic(C.Active).handleSetRequest(0);
  assert.deepEqual(sent[1], { Pow: 0 });
  reply();
  await stop;
  assert.equal(ac.power, false);
});

test('Fan Speed migrates cached names in place and publishes five manual steps', async () => {
  const config = { indoorFan: true };
  const { accessory } = setup(config);
  const fan = accessory.getServiceById(S.Fan, 'gree-indoorFan');
  fan.displayName = 'Manual Fan Speed';
  fan.updateCharacteristic(C.Name, fan.displayName);
  fan.updateCharacteristic(C.ConfiguredName, fan.displayName);
  const { reply, sent } = setup(config, { WdSpd: 0 }, accessory);
  assert.equal(accessory.getServiceById(S.Fan, 'gree-indoorFan'), fan);
  assert.equal(fan.displayName, 'Fan Speed');
  assert.equal(fan.getCharacteristic(C.Name).value, 'Fan Speed');
  assert.equal(fan.getCharacteristic(C.ConfiguredName).value, 'Fan Speed');
  const slider = fan.getCharacteristic(C.RotationSpeed);
  assert.equal(slider.props.minStep, 20);
  for (let step = 1; step <= 5; step++) {
    const change = slider.handleSetRequest(step * 20);
    assert.deepEqual(sent.at(-1), { WdSpd: step });
    reply();
    await change;
    assert.equal(slider.value, step * 20);
  }
  fan.updateCharacteristic(C.ConfiguredName, 'My Fan');
  setup(config, {}, accessory);
  assert.equal(fan.getCharacteristic(C.ConfiguredName).value, 'My Fan');
});

test('direction buttons step out of swing, stop at limits and follow remote changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const config = { verticalSteps: true, horizontalSteps: true, verticalSwing: true, horizontalSwing: true };
  const { reply, sent, poll, toggle } = setup(config, { SwUpDn: 1, SwingLfRig: 1 });
  const tap = async (id, expected) => {
    const button = toggle(id);
    const change = button.handleSetRequest(true);
    assert.deepEqual(sent.at(-1), expected);
    reply();
    await change;
    t.mock.timers.tick(350);
    assert.equal(button.value, false);
  };
  await tap('airUp', { SwUpDn: 3 });
  assert.equal(toggle('verticalSwing').value, false);
  assert.equal(toggle('horizontalSwing').value, true);
  await tap('airUp', { SwUpDn: 2 });
  await toggle('airUp').handleSetRequest(true);
  assert.equal(sent.length, 2);
  await tap('airDown', { SwUpDn: 3 });
  await tap('airRight', { SwingLfRig: 5 });
  poll({ SwUpDn: 6, SwingLfRig: 3 });
  await tap('airLeft', { SwingLfRig: 2 });
  await tap('airUp', { SwUpDn: 5 });
});

test('vertical steps work independently and reject missing fields, off and device errors', async () => {
  const { toggle, poll, reply, sent } = setup({ verticalSteps: true }, { Pow: 0 });
  assert.equal(toggle('airRight'), undefined);
  const down = () => toggle('airDown').handleSetRequest(true);
  await assert.rejects(down());
  poll({ SwUpDn: -1 });
  await assert.rejects(down());
  assert.equal(sent.length, 0);
  poll({ SwUpDn: 4 });
  const press = down();
  reply(undefined, 500);
  await assert.rejects(press);
  assert.equal(toggle('airDown').value, false);
});

test('direct preset names and values cover the full range of each supported axis', async () => {
  const { accessory, toggle, sent, reply } = setup({ verticalAngles: true, horizontalAngles: true }, { SwingLfRig: 0 });
  for (const [axis, code, labels] of [
    ['vertical', 'SwUpDn', ['Top', 'Up', 'Middle', 'Low', 'Bottom']],
    ['horizontal', 'SwingLfRig', ['Left', 'Mid Left', 'Center', 'Mid Right', 'Right']],
  ]) {
    for (const [index, name] of labels.entries()) {
      const id = axis + (index + 2);
      assert.equal(accessory.getServiceById(S.Switch, 'gree-' + id).getCharacteristic(C.ConfiguredName).value, name);
      const change = toggle(id).handleSetRequest(true);
      assert.deepEqual(sent.at(-1), { [code]: index + 2 });
      reply();
      await change;
      assert.deepEqual(labels.map((_, i) => toggle(axis + (i + 2)).value), labels.map((_, i) => i === index));
    }
  }
});
