// Optional services for the Airmax fork. All state comes from the bound accessory.
import type { Service } from 'homebridge';
import type { GreeACPlatform, MyPlatformAccessory } from './platform.js';
import type { DeviceConfig } from './settings.js';
import commands from './commands.js';

type Command = Record<string, number>;
type Pending = { expected: Command; timer?: NodeJS.Timeout; finish: (ok: boolean) => void };
const { speed, quietMode, powerfulMode, mode, power } = commands;

export class Controls {
  private readonly refresh: (() => void)[] = [];
  private readonly pending = new Set<Pending>();
  private columns = new Set<string>();
  private lastPoll = 0;
  private manual = speed.value.medium;

  constructor(
    private readonly platform: GreeACPlatform,
    private readonly accessory: MyPlatformAccessory,
    private readonly config: DeviceConfig,
    private readonly state: Record<string, unknown>,
    private readonly send: (command: Command, failed: () => void) => void,
  ) {
    this.addSwitch(config.autoFan, 'autoFan', 'Auto Fan', [speed.code],
      () => this.automatic, on => this.fanSpeed(on ? speed.value.auto : this.manual));
    this.addSwitch(config.quietFan, 'quietFan', 'Quiet Fan', [quietMode.code, speed.code],
      () => this.state[quietMode.code] === quietMode.value.on, on => this.override(quietMode, on));
    this.addSwitch(config.turboFan, 'turboFan', 'Turbo Fan', [powerfulMode.code, speed.code],
      () => this.state[powerfulMode.code] === powerfulMode.value.on && !this.state[quietMode.code], on => this.override(powerfulMode, on));
    this.indoorFan();
  }

  private override(field: typeof quietMode, on: boolean) {
    if (!on) {
      return this.fanSpeed(this.manual);
    }
    this.require([mode.value.cool, mode.value.heat].includes(this.state[mode.code] as number));
    const cmd = this.fanSpeed(field === quietMode ? speed.value.low : speed.value.high);
    cmd[field.code] = field.value.on;
    return cmd;
  }

  private get steps() {
    const values = speed.value;
    return this.config.speedSteps === 3 ? [values.low, values.medium, values.high] :
      [values.low, values.mediumLow, values.medium, values.mediumHigh, values.high];
  }

  // Use Fan (On) so upstream's unsubtyped Fanv2 is unambiguous even on rollback.
  // On means manual override. Releasing it restores automatic speed.
  // Home may send On and RotationSpeed in the same write request.
  private indoorFan() {
    const fan = this.service(this.config.indoorFan, this.platform.Service.Fan, 'indoorFan', 'Manual Fan Speed');
    if (!fan) {
      return;
    }
    const c = this.platform.Characteristic;
    const active = fan.getCharacteristic(c.On);
    const rotation = fan.getCharacteristic(c.RotationSpeed).setProps({ minStep: 1 });
    const fields = [speed.code];
    const steps = this.steps;
    const percent = () => {
      const index = steps.indexOf(this.state[speed.code] as number);
      return this.state[power.code] && !this.state[quietMode.code] && !this.state[powerfulMode.code] ?
        Math.round(100 * (index + 1) / steps.length) : 0;
    };
    const isActive = () => percent() > 0;
    const select = async (value: number) => {
      this.check(fields);
      this.require(this.state[power.code] === power.value.on);
      if (value !== this.state[speed.code] || this.state[quietMode.code] || this.state[powerfulMode.code]) {
        await this.write(this.fanSpeed(value));
      }
    };
    let slider: Promise<void> | undefined;
    active.onGet(() => {
      this.check(fields);
      return isActive();
    }).onSet(async value => {
      await Promise.resolve();
      if (slider) {
        return slider;
      }
      if (value !== isActive()) {
        await select(value ? this.manual : speed.value.auto);
      }
    });
    rotation.onGet(() => {
      this.check(fields);
      return percent();
    }).onSet(async value => {
      const index = Math.max(1, Math.round(Number(value) * steps.length / 100)) - 1;
      const task = select(value ? steps[index] : speed.value.auto);
      slider = task;
      try {
        await task;
      } finally {
        if (slider === task) {
          slider = undefined;
        }
      }
    });
    this.refresh.push(() => {
      if (this.supported(fields)) {
        active.updateValue(isActive());
        rotation.updateValue(percent());
      }
    });
  }

  get enabled() {
    return this.refresh.length > 0;
  }

  private get automatic() {
    return this.state[speed.code] === speed.value.auto && !this.state[quietMode.code] && !this.state[powerfulMode.code];
  }

  private fanSpeed(value: number): Command {
    this.require(this.state[mode.code] !== mode.value.dry);
    const cmd: Command = {};
    for (const field of [quietMode, powerfulMode]) {
      if (this.state[field.code]) {
        cmd[field.code] = field.value.off;
      }
    }
    cmd[speed.code] = value;
    return cmd;
  }

  private service(enabled: boolean | undefined, type: typeof Service.Switch | typeof Service.Fan, id: string, label: string) {
    const subtype = 'gree-' + id;
    const existing = this.accessory.getServiceById(type, subtype);
    if (enabled !== true) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }
    const service = existing ?? this.accessory.addService(type, label, subtype);
    if (!existing) {
      service.addOptionalCharacteristic(this.platform.Characteristic.ConfiguredName);
      service.setCharacteristic(this.platform.Characteristic.ConfiguredName, label);
    }
    return service;
  }

  private addSwitch(enabled: boolean | undefined, id: string, label: string, fields: string[],
    read: () => boolean, change: (on: boolean) => Command) {
    const service = this.service(enabled, this.platform.Service.Switch, id, label);
    if (!service) {
      return;
    }
    const characteristic = service.getCharacteristic(this.platform.Characteristic.On);
    const current = () => this.state[power.code] === power.value.on && read();
    characteristic.onGet(() => {
      this.check(fields);
      return current();
    }).onSet(async value => {
      this.check(fields);
      this.require(this.state[power.code] === power.value.on);
      if (current() !== Boolean(value)) {
        await this.write(change(Boolean(value)));
      }
    });
    this.refresh.push(() => {
      if (this.supported(fields)) {
        characteristic.updateValue(current());
      }
    });
  }

  private require(ok: boolean) {
    if (!ok) {
      const hap = this.platform.api.hap;
      throw new hap.HapStatusError(hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
  }

  private supported(fields: string[]) {
    return [power.code, mode.code, ...fields].every(key => this.columns.has(key) && Number.isInteger(this.state[key]));
  }

  private check(fields: string[]) {
    if (Date.now() - this.lastPoll > (this.config.statusUpdateInterval * 2 + 3) * 1000 || !this.supported(fields)) {
      throw this.failure();
    }
  }

  private failure() {
    const hap = this.platform.api.hap;
    return new hap.HapStatusError(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  // GREE has no per-write transaction ID. Allow independent switches in a
  // scene, but never let one response confirm two overlapping commands.
  private write(expected: Command) {
    const keys = Object.keys(expected);
    this.check(keys);
    for (const other of this.pending) {
      this.require(!keys.some(key => key in other.expected));
    }
    return new Promise<void>((resolve, reject) => {
      const entry: Pending = { expected, finish: (ok: boolean) => {
        if (!this.pending.delete(entry)) {
          return;
        }
        clearTimeout(entry.timer);
        if (ok) {
          resolve();
        } else {
          this.platform.log.warn('Unconfirmed GREE command for %s (%s)', this.accessory.displayName, keys.join(', '));
          reject(this.failure());
        }
      } };
      entry.timer = setTimeout(() => entry.finish(false), 2500);
      this.pending.add(entry);
      try {
        this.send({ ...expected }, () => entry.finish(false));
      } catch {
        entry.finish(false);
      }
    });
  }

  rejectResponse(keys?: string[]) {
    for (const entry of this.pending) {
      if (!keys?.length || keys.some(key => key in entry.expected)) {
        entry.finish(false);
      }
    }
  }

  observe(keys: string[], poll: boolean) {
    if (poll) {
      this.columns = new Set(keys);
      this.lastPoll = Date.now();
    }
    const value = this.state[speed.code] as number;
    if (!this.state[quietMode.code] && !this.state[powerfulMode.code] && this.steps.includes(value)) {
      this.manual = value;
    }
    for (const entry of this.pending) {
      const fields = Object.keys(entry.expected);
      if (fields.every(key => keys.includes(key))) {
        const matches = fields.every(key => this.state[key] === entry.expected[key]);
        if (matches || !poll) {
          entry.finish(matches);
        }
      }
    }
    this.refresh.forEach(update => update());
  }
}
