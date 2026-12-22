# Airmax implementation plan

Base the fork on npm's homebridge-gree-ac@2.3.2 gitHead da8cedd, a descendant of the v2.3.2 tag. Keep the platform alias, MAC-derived UUID, plugin name, legacy Fanv2 and HeaterCooler. Pin the development environment to Node 24.24.0 and Homebridge 2.6.0.

1. Add an opt-in Auto Fan switch. Send speed and necessary override clears through the bound accessory. Confirm new writes from existing device replies and polls. Test COOL, off, stale state and lost replies with a mock socket.
2. Reuse this path for Quiet, Turbo and a separate manual indoor fan speed. Keep fan-only operation on the original service.
3. Add optional named functions, Dry, vane controls and Cool-only targets. Reconcile cached services by stable subtype. Use the existing status columns for remote and app changes.
4. Expose per-device flags in every schema. Verify service restoration, command failures and disabled defaults. Build, lint, test, pack and smoke-test the tarball.
5. Document device limitations, upstream maintenance, APT backup, single-instance rollout and rollback. Reserve physical checks for an approved deployment.
