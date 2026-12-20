// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDurableRecoveryManager } from './recovery-store.ts';

const scope = { tenantId: 'tenant-a', userId: 'user-a' };

test('recovery codes survive a restart and a used code stays used', () => {
  const directory = mkdtempSync(join(tmpdir(), 'gulogulo-recovery-'));
  try {
    const path = join(directory, 'nested', 'recovery.json');
    const first = createDurableRecoveryManager({ path, clock: () => 1000 });
    const { factor, codes } = first.enroll(scope);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(first.consume({ factorId: factor.factorId, ...scope, code: codes[0] }).recovered, true);

    const second = createDurableRecoveryManager({ path, clock: () => 2000 });
    assert.equal(second.listFactorMetadata(scope).length, 1);
    assert.equal(second.consume({ factorId: factor.factorId, ...scope, code: codes[0] }).recovered, false);
    assert.equal(second.consume({ factorId: factor.factorId, ...scope, code: codes[1] }).recovered, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
