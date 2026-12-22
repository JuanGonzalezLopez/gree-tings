# Raspberry Pi APT deployment and rollback

**Prepared for review. Deployment requires separate approval.** Target is Raspberry Pi 4, Raspberry Pi OS Trixie ARM64, Homebridge 2.6.0 and UI 5.31.0, Node 24.24.0 and an existing HAP child bridge. The commands assume the [Homebridge APT layout](https://github.com/homebridge/homebridge/wiki/Install-Homebridge-on-Debian-or-Ubuntu-Linux#configuration-reference). Verify the actual host before proceeding. No live AC or Pi testing has been performed.

## Before the outage

1. Download a complete backup from Homebridge UI and store it privately off the Pi. It contains credentials. Record which three accessories, rooms, scenes and automations work. Keep the existing child bridge identity and configuration. Do not unpair it, remove devices, clear caches, or start a development Homebridge on the same network.
2. In Windows PowerShell use the approved Pi SSH destination in place of `USER@HOST`. Verify the host key. Transfer only the built archive.

```powershell
$package = 'homebridge-gree-ac-2.3.2-airmax.2.tgz'
Get-FileHash -Algorithm SHA256 $package
scp $package USER@HOST:~/
ssh USER@HOST
```

3. Run the following read-only checks on the Pi in Bash. Compare the digest with the local hash. Confirm a single installation of the original plugin at the expected location and no active Unified or other GREE instance. Stop here for a layout mismatch, a symlinked plugin, inadequate space or unexpected version. Check the UI logs for alternate plugin paths.

```bash
pkg="$HOME/homebridge-gree-ac-2.3.2-airmax.2.tgz"
sha256sum "$pkg"
uname -m
/opt/homebridge/bin/node -v
systemctl is-active homebridge
sudo find /var/lib/homebridge/node_modules /opt/homebridge/lib/node_modules /usr/local/lib/node_modules \
  -maxdepth 1 -name 'homebridge-gree*' -print
sudo /opt/homebridge/bin/node -p "require('/var/lib/homebridge/node_modules/homebridge-gree-ac/package.json').version"
sudo du -sh /var/lib/homebridge
df -h /var/lib/homebridge /var/backups
```

## Approved cutover

Schedule downtime for all bridges and avoid unrelated configuration changes until verification is complete. Run this block from the same Pi shell. It stages the package outside Homebridge's search path. The fork has the same runtime dependency declarations as the original release. An offline swap avoids changing unrelated plugins or APT's runtime. The old package is retained. The UI or a later npm reconciliation can replace this local version, so retain the archive and verify the version after maintenance.

```bash
sudo bash -s -- "$pkg" <<'CUTOVER'
set -euo pipefail
store=/var/lib/homebridge
plugin="$store/node_modules/homebridge-gree-ac"
node=/opt/homebridge/bin/node
test -d "$plugin" && test ! -L "$plugin" || exit 1
test "$("$node" -p "require('$plugin/package.json').version")" = 2.3.2
backup=$(mktemp -d /var/backups/gree.XXXXXXXX)
echo "Keep this private rollback path $backup"
mkdir "$backup/staged"
tar -xzf "$1" --no-same-owner -C "$backup/staged" --strip-components=1
"$node" - "$plugin" "$backup/staged" <<'CHECK'
const assert = require('node:assert/strict')
const original = require(process.argv[2] + '/package.json')
const staged = require(process.argv[3] + '/package.json')
assert.equal(staged.name, 'homebridge-gree-ac')
assert.equal(staged.version, '2.3.2-airmax.2')
assert.deepEqual(staged.dependencies, original.dependencies)
CHECK
test -f "$backup/staged/dist/index.js"
hb-service stop
if systemctl is-active --quiet homebridge; then exit 1; fi
tar -C /var/lib -cpf "$backup/homebridge.tar" homebridge
tar -tf "$backup/homebridge.tar" >/dev/null
if test -d "$plugin/node_modules"; then
  cp -a "$plugin/node_modules" "$backup/staged/"
fi
chown -R --reference="$plugin" "$backup/staged"
mv "$plugin" "$backup/original"
mv "$backup/staged" "$plugin"
hb-service start
CUTOVER
```

If the block fails, check the service and both directories before restarting. If the original is still in place and no configuration changed, start it with `sudo hb-service start`. If it was moved, restore it from the recorded backup before starting. Never start with a missing or partially installed plugin.

## Physical acceptance checklist

- Follow `sudo hb-service logs` or the UI. Confirm the fork version, a single child bridge and three existing units bound with the same names, rooms and automations. Verify their temperatures against the original readings and Ewpe Smart. Stop for timeouts, duplicates, missing accessories or unexpected pairing prompts. Keep debug logs private because upstream can log binding material.
- With new options off, check normal power, temperature, swing and mode on each unit. Confirm recovery after one child bridge restart.
- In the existing configuration enable only `autoFan` for one unit. In Cool select a manual speed, then enable Auto Fan. Verify Cool, power and set point stay unchanged, the fan indicates Auto and no power cycle occurs. Turn Auto Fan off and check the previous manual speed. Change speed on the remote and in Ewpe Smart, allowing a full poll after each change. Check Home updates without sending another command.
- Add `indoorFan` and check three or five manual steps, off to Auto, and separation from fan-only mode. Try Quiet and Turbo one at a time. Verify the display, vane movement, Sleep, X-Fan, Health and energy saving only where supported. Test Dry to Cool, cooling-only targets and off-state rejection. Disable any unsupported option. Repeat on the other two units individually. Verify a HomePod automation and remote access.
- Keep the rollback snapshot until all checks pass. A device echo alone does not verify mechanical movement.

## Rollback

For an immediate failed trial, restore the complete stopped-service snapshot to bring back the original package, configuration, persistence and matching cached services together. This reverts **all** Homebridge changes since the backup. For later rollback after unrelated edits, first plan a selective restore. Do not overwrite newer pairing state. The following assumes the standard storage directory is a real directory, not a mount point or symlink. Replace `BACKUP_PATH` with the exact path printed during cutover.

```bash
sudo bash -s -- BACKUP_PATH <<'ROLLBACK'
set -euo pipefail
backup=$1
store=/var/lib/homebridge
test -d "$store" && test ! -L "$store" || exit 1
if mountpoint -q "$store"; then exit 1; fi
tar -tf "$backup/homebridge.tar" >/dev/null
restore=$(mktemp -d /var/lib/gree-restore.XXXXXXXX)
tar -xpf "$backup/homebridge.tar" -C "$restore"
test -f "$restore/homebridge/config.json"
test "$(/opt/homebridge/bin/node -p "require('$restore/homebridge/node_modules/homebridge-gree-ac/package.json').version")" = 2.3.2
hb-service stop
if systemctl is-active --quiet homebridge; then exit 1; fi
mv "$store" "$restore/trial"
mv "$restore/homebridge" "$store"
echo "Trial state preserved under $restore"
hb-service start
ROLLBACK
```

Confirm 2.3.2, three existing accessories, status, controls and a known automation. If any restore step fails leave Homebridge stopped until the complete original directory is back at its original path. Keep snapshots private.
