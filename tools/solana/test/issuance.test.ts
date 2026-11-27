import test from 'node:test';
import assert from 'node:assert/strict';
import { TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import { SOLANA_MAINNET } from 'tilcai-core/experimental/solana';
import { inspectIssuance, prepareIssuance } from '../../../src/modules/accounts/solana/issuance.ts';

import { fixture, publicKey } from './fixtures.ts';

test('preparation derives distinct SCA roles and an unsigned create+ATA transaction, without RPC submission', async () => {
  const f = fixture();
  const result = await prepareIssuance(f.rpc, f.input);
  assert.equal(result.state, 'ABSENT');
  assert.equal(result.identity.provider, 'squads-v4');
  assert.equal(new Set([result.identity.settingsAddress, result.identity.vaultAddress, result.identity.usdcTokenAccount]).size, 3);
  assert.equal(result.creationFeeLamports, '5000');
  const transaction = VersionedTransaction.deserialize(Buffer.from(result.transaction!, 'base64'));
  assert.ok(transaction.signatures.every(signature => signature.every(byte => byte === 0)));
  assert.deepEqual(new Set(result.requiredSigners), new Set([f.sponsor.toBase58(), f.createKey.toBase58()]));
  const message = TransactionMessage.decompile(transaction.message);
  assert.equal(message.instructions.length, 2);
  assert.equal(message.instructions[0].programId.toBase58(), squads.PROGRAM_ADDRESS);
  const [create] = squads.generated.multisigCreateV2Struct.deserialize(message.instructions[0].data);
  assert.equal(create.args.configAuthority, null);
  assert.equal(create.args.threshold, 1);
  assert.equal(create.args.members[0].key.toBase58(), f.owner.toBase58());
  assert.equal(create.args.members[0].permissions.mask, 7);
  assert.equal(message.instructions[1].programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58());
  assert.equal(message.instructions[1].keys[2].pubkey.toBase58(), result.identity.vaultAddress);
  assert.equal(message.instructions[1].keys[3].pubkey.toBase58(), result.identity.mint);
});

test('valid onchain settings and ATA are required, and completed issuance prepares no new transaction', async () => {
  const f = fixture();
  f.accounts.set(f.identity.settingsAddress, f.settings());
  assert.equal((await inspectIssuance(f.rpc, f.input)).state, 'AWAITING_ATA');
  const pending = await prepareIssuance(f.rpc, f.input);
  assert.equal(TransactionMessage.decompile(VersionedTransaction.deserialize(Buffer.from(pending.transaction!, 'base64')).message).instructions.length, 1);
  assert.deepEqual(pending.requiredSigners, [f.sponsor.toBase58()]);
  f.accounts.set(f.identity.usdcTokenAccount, f.token());
  const active = await prepareIssuance(f.rpc, f.input);
  assert.equal(active.state, 'ACTIVE');
  assert.equal(active.transaction, null);
  assert.deepEqual(active.requiredSigners, []);
});

test('reject mismatched cluster, network, key roles, program configuration and creation fee', async () => {
  const f = fixture();
  await assert.rejects(prepareIssuance(f.rpc, { ...f.input, network: SOLANA_MAINNET }), /restricted/);
  await assert.rejects(prepareIssuance({ ...f.rpc, getGenesisHash: async () => 'mainnet' }, f.input), /cluster/);
  await assert.rejects(prepareIssuance(f.rpc, { ...f.input, sponsor: f.input.owner }), /distinct/);
  await assert.rejects(prepareIssuance(f.rpc, { ...f.input, owner: f.identity.vaultAddress }), /external Ed25519/);
  await assert.rejects(prepareIssuance(f.rpc, { ...f.input, maxCreationFeeLamports: '4999' }), /ceiling/);
  const config = f.accounts.get(f.configAddress)!;
  f.accounts.set(f.configAddress, { ...config, owner: publicKey() });
  await assert.rejects(prepareIssuance(f.rpc, f.input), /owner or discriminator/);
  f.accounts.set(f.configAddress, { ...config, data: Buffer.from(config.data).fill(0, 0, 8) });
  await assert.rejects(prepareIssuance(f.rpc, f.input), /owner or discriminator/);
});

test('reject takeover, changed threshold/timelock, wrong PDA configuration and executable settings', async () => {
  const f = fixture();
  const badSettings = [
    f.settings({ configAuthority: f.sponsor }), f.settings({ threshold: 2 }), f.settings({ timeLock: 1 }),
    f.settings({ createKey: publicKey() }), f.settings({ members: [{ key: f.sponsor, permissions: squads.types.Permissions.all() }] }),
    f.settings({ members: [{ key: f.owner, permissions: squads.types.Permissions.fromPermissions([squads.types.Permission.Vote]) }] }),
    { ...f.settings(), executable: true }, { ...f.settings(), owner: publicKey() },
  ];
  for (const settings of badSettings) {
    f.accounts.set(f.identity.settingsAddress, settings);
    await assert.rejects(inspectIssuance(f.rpc, f.input));
  }
});

test('reject wrong USDC mint/vault, delegate, freeze, close authority and token program', async () => {
  const f = fixture();
  f.accounts.set(f.identity.settingsAddress, f.settings());
  for (const token of [f.token({ mint: publicKey() }), f.token({ owner: f.sponsor }), f.token({ state: 2 }),
    f.token({ delegateOption: 1, delegate: f.sponsor }), f.token({ closeAuthorityOption: 1, closeAuthority: f.sponsor }),
    { ...f.token(), owner: publicKey() }]) {
    f.accounts.set(f.identity.usdcTokenAccount, token);
    await assert.rejects(inspectIssuance(f.rpc, f.input));
  }
});
