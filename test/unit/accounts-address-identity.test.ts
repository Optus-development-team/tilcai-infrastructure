import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db/sqlite.ts';
import { SqliteSmartAccountRepository } from '../../src/modules/accounts/repository.ts';
import { IdentityChangeError } from '../../src/modules/accounts/domain.ts';
import type { AccountNetwork } from '../../src/modules/accounts/ports.ts';
import { LEGACY_TENANT_ID } from '../../src/modules/tenants/ports.ts';
import { accountEvent, newAccount, TestClock } from '../support/sca.ts';

test('upgrade preserves existing accounts and separates case-sensitive base58 identities', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    migrate(db, 9);
    const clock = new TestClock();
    const repo = new SqliteSmartAccountRepository(db, clock);
    const evm = newAccount(LEGACY_TENANT_ID, clock, { network: 'eip155:43113', address: `0x${'ab'.repeat(20)}` });
    await repo.insert(evm, accountEvent(evm, 'DEPLOYING', 'created', clock));
    const before = db.prepare('SELECT * FROM smart_accounts WHERE id=?').get(evm.id);
    migrate(db);
    migrate(db);
    assert.deepEqual(db.prepare('SELECT * FROM smart_accounts WHERE id=?').get(evm.id), before);
    assert.equal((await repo.findByAddress(evm.network, evm.address.toUpperCase()))?.id, evm.id);
    // Persistence qualification for a future network, deliberately not enabled in the production API types.
    const network = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' as AccountNetwork;
    const address = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    const different = address.replace('M', 'm');
    const a = newAccount(LEGACY_TENANT_ID, clock, { network, address });
    const b = newAccount(LEGACY_TENANT_ID, clock, { network, address: different });
    for (const account of [a, b]) await repo.insert(account, accountEvent(account, 'DEPLOYING', 'created', clock));
    assert.equal((await repo.findByAddress(network, address))?.id, a.id);
    assert.equal((await repo.findByAddress(network, different))?.id, b.id);
    assert.equal(await repo.findByAddress(network, address.toLowerCase()), undefined);
    const duplicate = newAccount(LEGACY_TENANT_ID, clock, { network, address });
    await assert.rejects(repo.insert(duplicate, accountEvent(duplicate, 'DEPLOYING', 'created', clock)));
    await assert.rejects(repo.update({ ...a, address: different }, a.version), IdentityChangeError);
    assert.throws(() => db.prepare('UPDATE smart_accounts SET address=? WHERE id=?').run(different, a.id), /identity is immutable/);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally { db.close(); }
});
