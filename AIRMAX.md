# Airmax controls

For **Cool with automatic fan speed**, leave the main accessory in Cool and enable **Auto Fan** in the plugin settings for one device. Restart its child bridge, wait for a status update and turn on the new Auto Fan switch. The AC must already be on. This sets `WdSpd=0`, clearing an active Quiet or Turbo override in the same packet. It sends neither `Mod` nor `Pow`. It does not change the set point.

In Homebridge UI, edit the existing device under GREE Air Conditioner. For a device already in the configuration, merge these properties into its object and keep its existing MAC and other settings.

```json
{
  "autoFan": true,
  "indoorFan": true
}
```

For a discovered device without an entry, use its existing MAC from the UI or device information. A `default` entry affects all inheriting units. A per-device false overrides an inherited true. All additions are optional. Verify each feature for each unit before sharing defaults. Leave device discovery, port, sensor offset, speed steps and poll interval as they were.

## Choosing services

| Device option | Apple Home behavior | Protocol |
| --- | --- | --- |
| `autoFan` | Auto Fan off restores the last observed manual speed since startup, initially medium. | WdSpd 0 |
| `indoorFan` | Fan Speed adjusts speed in the current mode. Its On switch selects manual speed. Off or zero releases manual control to Auto. It shows off during Quiet, Turbo or Auto. | WdSpd 1, 3, 5 or all five steps |
| `quietFan` / `turboFan` | Separate switches for Cool and Heat. Turning off an override restores manual speed. | Quiet 2 with low, Tur 1 with high |
| `fanControlEnabled` | Existing fan-only service. Can power on and stop cooling. Turning it off in fan-only mode powers down. | Mod 3 |
| `displayLight` | Display indicators | Lig |
| `xFanSwitch` | Coil drying after shutdown. Enable in Cool or Dry. Takes precedence over upstream automatic `xFanEnabled`. | Blo |
| `sleepMode` | Sleep in Cool, Heat or Dry. Both fields must be available. | SwhSlp and SlpMod together |
| `health` | Only for units with ionizer hardware | Health |
| `energySaving` | Enable in Cool | SvSt |
| `dryMode` | Switch a running unit to Dry. Turning Dry off selects Cool. Dry clears active Quiet, Turbo and energy saving. HeaterCooler appears inactive in Dry. | Mod 2 or 1 |
| `verticalSwing` / `horizontalSwing` | Independent full swing switches. Off selects the default position. Partial vertical oscillation also reads as on. | SwUpDn / SwingLfRig 1 or 0 |
| `verticalSteps` / `horizontalSteps` | Adds Air Up and Air Down or Air Left and Air Right. Each press selects an adjacent fixed position and resets the button. The first press during swing or default starts one step from center. Further presses stop at the end positions. | SwUpDn / SwingLfRig 2 through 6 |
| `verticalAngles` / `horizontalAngles` | Vertical adds Top, Up, Middle, Low, Bottom. Horizontal adds Left, Mid Left, Center, Mid Right, Right. Selecting one replaces swing or the previous position. Off returns to default. | Same vane fields, 2 through 6 |
| `coolingOnly` | Only Cool is offered on HeaterCooler. Removes the heating threshold and operating-mode Auto, which could call for heat. Auto Fan remains available. Remote Heat or Auto appears inactive. Selecting climate power again requests Cool. | No hardware change just from enabling the option |

The new switch and slider writes require fresh status from a running unit. Fan speed changes are blocked in Dry. The original power, fan-only, swing and climate slider remain available. Fan Speed advertises equal steps (20%, 40%, 60%, 80%, 100% on five-speed units) and rounds writes to the nearest supported speed. Home chooses slider orientation and whether to show a caption. The plugin updates the default service name in place, but Home may cache a local name. Power on first and wait for confirmation before changing optional settings in a scene. Avoid requesting opposing changes together.

All services share one accessory per AC with HeaterCooler primary. Where Home offers **Show as Separate Tiles** in accessory settings, use that choice for faster access. Home controls layout, names, slider placement and grouping. This plugin cannot move controls into the native HeaterCooler screen. New service names are English and can be renamed in Home. UI configuration labels follow the selected plugin language.

## Compatibility and feedback

The command table in [src/commands.ts](src/commands.ts) matches the fan and mode mapping in the [community GREE protocol notes](https://github.com/tomikaa87/gree-remote#reading-status-of-a-device). Firmware differs. The fork follows upstream's Quiet value 2 and Cool/Heat Turbo behavior even though community reports include Quiet 1 and other Turbo modes. It uses upstream's paired Sleep fields. [Unified](https://github.com/martinheywebteam/homebridge-gree-unified) was a reference for secondary switches only. No networking or temperature code was imported.

- [Controls](src/controls.ts) creates stable `gree-*` subtypes and updates them from the existing `dat` polls and `res` replies. The manual slider uses HAP Fan so the original unsubtyped Fanv2 remains unambiguous. No new socket, status request, background timer for polling or runtime dependency was added. App and remote changes appear on the next successful poll, normally within 10 seconds.
- An omitted or invalid required field prevents use of that control. Status older than two polling periods plus three seconds blocks new optional changes. Some firmware echoes unsupported fields or returns zero regardless of physical capability. Disable any option that fails physical verification. A reply confirms protocol state only.
- On units with any new flag enabled, sent commands wait up to 2.5 seconds for matching data. A send error, negative or mismatched response, or timeout returns a HomeKit error. Power and mode packets confirm their primary fields even when firmware omits secondary settings. Disjoint writes may proceed together. There are no transaction IDs, so a delayed matching packet cannot be distinguished from a new one. Lost replies may cause an error even when the AC acted. Check the next poll before retrying. With all new flags off, original writes retain upstream timing.
- The package name `homebridge-gree-ac`, alias `GREEAirConditioner`, MAC-based UUIDs and original service IDs stay unchanged. Renaming the package risks a different cached plugin association, and changing the child bridge identity can require pairing again. Compatibility cannot guarantee every Home automation will survive a service change. Removing a new service can break automation references to it.

## Build and maintenance

The baseline is [da8cedd](https://github.com/eibenp/homebridge-gree-airconditioner/commit/da8ceddf81cdcacebdb074bb11bf74cb9fc54223), the npm 2.3.2 gitHead. The earlier v2.3.2 tag has a stale lockfile. The development dependency pins Homebridge 2.6.0. Use Node 24.24.0 and npm 11.

```sh
npm ci
npm run lint
npm test
npm pack
```

The test script compiles and runs Node's test runner using Homebridge's HAP implementation and an in-memory UDP substitute. Upstream's initial temperature threshold clamp can emit a warning during setup. The tests exercise protocol responses, failures, cache restoration and localized schema consistency. They do not run discovery on a live LAN, exercise Apple Home, or prove Airmax hardware support. Use [the deployment checklist](DEPLOYMENT.md) for those checks.

For an upstream update, fetch `upstream`, compare the published gitHead, branch from `airmax` and merge the chosen upstream commit there. Review changes in the command table, accessory setters and packet handlers. Preserve the service IDs. Reapply UI fields to every schema if upstream regenerated translations. Run the checks above and repeat staged verification. The private package flag guards against publishing. An ordinary UI plugin update can overwrite this local build with upstream.
