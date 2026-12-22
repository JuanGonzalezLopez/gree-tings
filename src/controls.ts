// Optional services for the Airmax fork. All state comes from the bound accessory.
import type { Service } from 'homebridge';
import type { GreeACPlatform, MyPlatformAccessory } from './platform.js';
import type { DeviceConfig } from './settings.js';
import commands from './commands.js';

type Command = Record<string, number>;
type Pending = { command: Command; expected: Command; timer?: NodeJS.Timeout; finish: (ok: boolean) => void };
const { speed, quietMode, powerfulMode, mode, power, swingVertical, swingHorizontal } = commands;
const allowed = new Map(Object.values(commands).filter(field => 'value' in field)
  .map(field => [field.code, Object.values(field.value) as number[]]));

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
    private readonly clearPending: (command: Command) => void,
  ) {
    this.addSwitch(config.autoFan, 'autoFan', 'Auto Fan', [speed.code],
      () => this.automatic, on => this.fanSpeed(on ? speed.value.auto : this.manual));
    this.addSwitch(config.quietFan, 'quietFan', 'Quiet Fan', [quietMode.code, speed.code],
      () => this.quiet, on => this.override(quietMode, on));
    this.addSwitch(config.turboFan, 'turboFan', 'Turbo Fan', [powerfulMode.code, speed.code],
      () => this.turbo && !this.quiet, on => this.override(powerfulMode, on));
    this.indoorFan();
    const { cool, heat, dry } = mode.value;
    this.binary(config.displayLight, 'displayLight', 'Display Light', [commands.light]);
    this.binary(config.health, 'health', 'Health Ionizer', [commands.health]);
    this.binary(config.xFanSwitch, 'xFanSwitch', 'X Fan', [commands.xFan], [cool, dry]);
    this.binary(config.energySaving, 'energySaving', 'Energy Saving', [commands.energySaving], [cool]);
    this.binary(config.sleepMode, 'sleepMode', 'Sleep Mode', [commands.sleepMode, commands.sleep], [cool, heat, dry]);
    this.addSwitch(config.dryMode, 'dryMode', 'Dry Mode', [mode.code],
      () => this.state[mode.code] === dry, on => this.dry(on));
    this.vanes(config.verticalSwing, config.verticalAngles, 'vertical', 'Vertical', swingVertical,
      ['Highest', 'Upper', 'Middle', 'Lower', 'Lowest']);
    this.vanes(config.horizontalSwing, config.horizontalAngles, 'horizontal', 'Horizontal', swingHorizontal,
      ['Left', 'Inner Left', 'Center', 'Inner Right', 'Right']);
  }

  private binary(enabled: boolean | undefined, id: string, label: string, fields: typeof commands.light[], modes?: number[]) {
    this.addSwitch(enabled, id, label, fields.map(field => field.code),
      () => fields.every(field => this.state[field.code] === field.value.on),
      on => {
        this.require(!on || !modes || modes.includes(this.state[mode.code] as number));
        return Object.fromEntries(fields.map(field => [field.code, on ? field.value.on : field.value.off]));
      });
  }

  private dry(on: boolean) {
    const cmd: Command = { [mode.code]: on ? mode.value.dry : mode.value.cool };
    if (on) {
      for (const field of [quietMode, powerfulMode, commands.energySaving]) {
        if (this.supported([field.code]) && this.state[field.code] === field.value.on) {
          cmd[field.code] = field.value.off;
        }
      }
      if (this.config.xFanEnabled && !this.config.xFanSwitch && this.supported([commands.xFan.code]) && !this.state[commands.xFan.code]) {
        cmd[commands.xFan.code] = commands.xFan.value.on;
      }
    }
    return cmd;
  }

  private vanes(swing: boolean | undefined, angles: boolean | undefined, id: string, label: string,
    field: typeof swingVertical, names: string[]) {
    const { code, value } = field;
    this.addSwitch(swing, id + 'Swing', label + ' Swing', [code],
      () => this.state[code] === value.full || (field === swingVertical && (this.state[code] as number) >= value.swingLowest),
      on => ({ [code]: on ? value.full : value.default }));
    const vertical = field === swingVertical;
    const first = vertical ? value.fixedHighest : value.left;
    const steps = vertical ? this.config.verticalSteps : this.config.horizontalSteps;
    this.directionStep(steps, vertical ? 'Up' : 'Left', code, first, -1);
    this.directionStep(steps, vertical ? 'Down' : 'Right', code, first, 1);
    names.forEach((name, index) => {
      const position = first + index;
      this.addSwitch(angles, id + position, label + ' ' + name, [code],
        () => this.state[code] === position, on => ({ [code]: on ? position : value.default }));
    });
  }

  // The protocol reports a swing range, not the instantaneous blade position.
  // When moving out of swing or default, take one step from the center.
  private directionStep(enabled: boolean | undefined, direction: string, code: string, first: number, delta: number) {
    const service = this.service(enabled, this.platform.Service.Switch, 'air' + direction, 'Air ' + direction);
    if (!service) {
      return;
    }
    const button = service.getCharacteristic(this.platform.Characteristic.On);
    button.updateValue(false).onGet(() => false).onSet(async on => {
      if (!on) {
        return;
      }
      this.checkChange([code]);
      const current = this.state[code] as number;
      const last = first + 4;
      const base = current >= first && current <= last ? current : first + 2;
      const target = Math.min(last, Math.max(first, base + delta));
      if (target !== current) {
        await this.write({ [code]: target });
      }
      // HomeKit commits On after the setter resolves. Reset after that commit.
      setTimeout(() => button.updateValue(false), 300);
    });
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
    const fan = this.service(this.config.indoorFan, this.platform.Service.Fan, 'indoorFan', 'Fan Speed');
    if (!fan) {
      return;
    }
    const c = this.platform.Characteristic;
    // Upgrade existing tiles in place, keeping user-assigned names and service IDs.
    const oldLabel = 'Manual Fan Speed';
    if (fan.displayName === oldLabel) {
      fan.displayName = 'Fan Speed';
    }
    for (const name of [c.Name, c.ConfiguredName]) {
      const label = fan.getCharacteristic(name);
      if (!label.value || label.value === oldLabel) {
        label.updateValue('Fan Speed');
      }
    }
    const active = fan.getCharacteristic(c.On);
    const fields = [speed.code];
    const steps = this.steps;
    const rotation = fan.getCharacteristic(c.RotationSpeed).setProps({ minStep: 100 / steps.length });
    const percent = () => {
      const index = steps.indexOf(this.state[speed.code] as number);
      return this.state[power.code] && !this.quiet && !this.turbo ?
        Math.round(100 * (index + 1) / steps.length) : 0;
    };
    const isActive = () => percent() > 0;
    const select = async (value: number) => {
      this.checkChange(fields);
      if (value !== this.state[speed.code] || this.quiet || this.turbo) {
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
      this.checkChange(fields);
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
    return this.refresh.length > 0 || this.config.coolingOnly === true ||
      this.config.verticalSteps === true || this.config.horizontalSteps === true;
  }

  private get quiet() {
    return this.columns.has(quietMode.code) && this.state[quietMode.code] === quietMode.value.on;
  }

  private get turbo() {
    return this.columns.has(powerfulMode.code) && this.state[powerfulMode.code] === powerfulMode.value.on;
  }

  private get automatic() {
    return this.state[speed.code] === speed.value.auto && !this.quiet && !this.turbo;
  }

  private fanSpeed(value: number): Command {
    this.require(this.state[mode.code] !== mode.value.dry);
    const cmd: Command = {};
    for (const field of [quietMode, powerfulMode]) {
      if (this.supported([field.code]) && this.state[field.code] === field.value.on) {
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
      this.checkChange(fields);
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

  private checkChange(fields: string[]) {
    this.check(fields);
    this.require(this.state[power.code] === power.value.on);
    for (const pending of this.pending) {
      this.require(![...fields, power.code, mode.code].some(key => key in pending.command));
    }
  }

  private require(ok: boolean) {
    if (!ok) {
      const hap = this.platform.api.hap;
      throw new hap.HapStatusError(hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
  }

  private supported(fields: string[]) {
    return [power.code, mode.code, ...fields].every(key => this.columns.has(key) &&
      allowed.get(key)?.includes(this.state[key] as number));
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
    return this.confirm(expected, expected);
  }

  // Preserve upstream payloads. For a compound power/mode change confirm
  // its primary action even if firmware omits an ancillary setting.
  submit(command: Command) {
    const primary = [power.code, mode.code].filter(key => key in command);
    const keys = primary.length ? primary : Object.keys(command).filter(key => this.columns.has(key) || key === speed.code ||
      key === commands.targetTemperature.code || key === commands.units.code);
    return this.confirm(command, Object.fromEntries((keys.length ? keys : Object.keys(command)).map(key => [key, command[key]])));
  }

  private confirm(command: Command, expected: Command) {
    const keys = Object.keys(expected);
    for (const other of this.pending) {
      this.require(!Object.keys(command).some(key => key in other.command));
    }
    return new Promise<void>((resolve, reject) => {
      const entry: Pending = { command, expected, finish: (ok: boolean) => {
        if (!this.pending.delete(entry)) {
          return;
        }
        clearTimeout(entry.timer);
        this.clearPending(command);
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
        this.send({ ...command }, () => entry.finish(false));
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
    if (!this.quiet && !this.turbo && this.steps.includes(value)) {
      this.manual = value;
    }
    for (const entry of this.pending) {
      const fields = Object.keys(entry.expected);
      if (fields.every(key => keys.includes(key))) {
        const matches = fields.every(key => this.state[key] === entry.expected[key]) &&
          (entry.expected[speed.code] !== speed.value.auto || this.automatic);
        if (matches || !poll) {
          entry.finish(matches);
        }
      }
    }
    this.refresh.forEach(update => update());
  }
}
