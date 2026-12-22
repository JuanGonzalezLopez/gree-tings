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

  private service(enabled: boolean | undefined, type: typeof Service.Switch | typeof Service.Fanv2, id: string, label: string) {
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
    if (!this.state[quietMode.code] && !this.state[powerfulMode.code] && [1, 2, 3, 4, 5].includes(value)) {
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
