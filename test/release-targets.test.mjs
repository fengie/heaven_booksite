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

test('Windows candidate checks skip the desktop README and cover source and workflow changes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/booksite-windows.yml', import.meta.url), 'utf8');
  const pullRequestPaths = workflow.match(/^  pull_request:\r?\n[\s\S]*?^    paths:\r?\n((?:^      - [^\r\n]+\r?\n)+)/m);
  assert.ok(pullRequestPaths, 'Expected an explicit Windows pull request path filter.');
  assert.deepEqual(pullRequestPaths[1].trim().split(/\r?\n/).map(line => line.trim()), [
    "- 'desktop/**'",
    "- '!desktop/README.md'",
    "- '.github/workflows/booksite-windows.yml'",
    "- '.github/workflows/booksite.yml'",
  ]);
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
