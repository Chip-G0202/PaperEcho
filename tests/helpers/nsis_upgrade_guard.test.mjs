import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setupConfiguration } from '../../desktop/electron/package-setup.mjs';

test('NSIS keeps the published installation identity and guards user data', async () => {
  const configuration = setupConfiguration('/fixture', 'Setup.exe');
  assert.equal(configuration.appId, 'com.electron.paperecho');
  assert.equal(configuration.productName, 'PaperEcho');
  assert.equal(configuration.nsis.perMachine, false);
  assert.equal(configuration.nsis.deleteAppDataOnUninstall, false);
  const script = await readFile(configuration.nsis.include, 'utf8');
  assert.match(script, /ReadRegStr \$R0 HKLM "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"/);
  assert.match(script, /ReadRegStr \$R1 HKCU "\$\{INSTALL_REGISTRY_KEY\}" "InstallLocation"/);
  assert.match(script, /\$\{VersionCompare\} "\$R2" "\$\{VERSION\}" \$R3/);
  assert.match(script, /GetFullPathName \$R3 "\$INSTDIR"/);
  assert.match(script, /\$\{If\} \$R2 != \$R3[\s\S]+?Quit/);
  assert.match(script, /\$\{IfNot\} \$\{isUpdated\}/);
});

test('process preflight uses a non-mutating check before an existing installation is updated', async () => {
  const script = await readFile(setupConfiguration('/fixture', 'Setup.exe').nsis.include, 'utf8');
  const guard = script.match(/!macro customCheckAppRunning\b([\s\S]+?)!macroend/)?.[1];
  assert.ok(guard);
  assert.match(guard, /\$\{nsProcess::FindProcess\} "\$\{APP_EXECUTABLE_FILENAME\}" \$R0/);
  assert.match(guard, /\$\{If\} \$R0 != 603[\s\S]+?SetErrorLevel 2[\s\S]+?Quit/);
  assert.doesNotMatch(guard, /taskkill|Stop-Process|KillProcess|CloseProcess|powershell\.exe/i);
});
