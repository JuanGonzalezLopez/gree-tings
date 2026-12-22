import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { GreeAirConditioner } from '../dist/platformAccessory.js';
import { DEFAULT_DEVICE_CONFIG } from '../dist/settings.js';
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
