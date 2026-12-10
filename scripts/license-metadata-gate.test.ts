// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const AUTHOR = 'Sythos (https://www.sythos.net)';
const manifest = { license: 'MIT', author: AUTHOR, spdxLicenseIdentifier: 'MIT' };

// Runs the check that the workflow contains for one file, so the test cannot drift from it.
async function runGate(fileName: string, content: unknown): Promise<number | null> {
  const workflow = await readFile('.github/workflows/quality-gates.yml', 'utf8');
  const prefix = `node -e "const p=require('./${fileName}'); `;
  const line = workflow.split('\n').map((entry) => entry.trim()).find((entry) => entry.startsWith(prefix));
  assert.ok(line, `The workflow has no check for ${fileName}.`);

  const directory = await mkdtemp(join(tmpdir(), 'license-gate-'));
  try {
    await writeFile(join(directory, fileName), JSON.stringify(content));
    return spawnSync(process.execPath, ['-e', line.slice('node -e "'.length, -1)], { cwd: directory }).status;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('license gate accepts a lockfile root entry with only the license', async () => {
  assert.equal(await runGate('package-lock.json', { packages: { '': { license: 'MIT' } } }), 0);
});

test('license gate rejects a lockfile without the MIT license', async () => {
  assert.equal(await runGate('package-lock.json', { packages: { '': { license: 'Apache-2.0' } } }), 1);
  assert.equal(await runGate('package-lock.json', { packages: { '': {} } }), 1);
  assert.equal(await runGate('package-lock.json', { packages: {} }), 1);
});

test('license gate requires the license, author, and SPDX metadata in package.json', async () => {
  assert.equal(await runGate('package.json', manifest), 0);
  assert.equal(await runGate('package.json', { ...manifest, license: 'Apache-2.0' }), 1);
  assert.equal(await runGate('package.json', { ...manifest, author: undefined }), 1);
  assert.equal(await runGate('package.json', { ...manifest, spdxLicenseIdentifier: undefined }), 1);
});
