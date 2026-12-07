import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const readJson = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));

test('published Windows desktop project and web app are declared release targets', () => {
  const desktop = readFileSync(new URL('../desktop/HeavenBooksite.Desktop.csproj', import.meta.url), 'utf8');
  assert.match(desktop, /<RuntimeIdentifier>win-x64<\/RuntimeIdentifier>/);
  const spec = readJson('../booksite.app.json');
  assert.deepEqual(spec.targets, ['web', 'windows']);
});

test('mandatory update policy covers every declared release target', () => {
  const spec = readJson('../booksite.app.json');
  const policy = readJson('../.heaven/app-update-policy.json');
  assert.equal(policy.mode, 'required');
  assert.equal(policy.capability, 'release.autoupdate');
  assert.equal(policy.enabledByDefault, true);
  assert.deepEqual(policy.targets.map(target => target.target), spec.targets);
  // These are required release obligations, not installed implementation receipts.
  assert.deepEqual(policy.targets, [
    { target: 'web', delivery: 'atomic-deployment', checkOnStartup: false,
      backgroundChecks: false, manualCheck: false, settingsToggle: false },
    { target: 'windows', delivery: 'transactional-self-update', checkOnStartup: true,
      backgroundChecks: true, manualCheck: true, settingsToggle: true }
  ]);
  assert.equal(policy.integrity.artifactDigest, true);
  assert.equal(policy.transaction.rollbackRequired, true);
  assert.equal(policy.transaction.installedIdentityVerification, true);
});
