import test from 'node:test';
import assert from 'node:assert/strict';
import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { RelayerClient } from '../../../src/modules/relayer/client.ts';
import { prepareIssuance } from '../../../src/modules/accounts/solana/issuance.ts';
import { OpenZeppelinSolanaSponsor } from '../../../src/modules/accounts/solana/relayer.ts';
import { submitPreparedIssuance, reconcileIssuance, type SubmissionEvidence, type SubmissionJournal } from '../../../src/modules/accounts/solana/submission.ts';
import { fixture, publicKey } from './fixtures.ts';

function flow() {
  const f = fixture();
  const saved: SubmissionEvidence[] = [];
  let sends = 0, signs = 0, directSends = 0, ackLost = false, mutate = false;
  let receipt: 'finalized' | 'pending' | 'failed' = 'finalized';
  const metadata: Record<string, unknown> = { network_type: 'solana', network: 'devnet', address: f.input.sponsor, paused: false, system_disabled: false, policies: { fee_payment_strategy: 'relayer', max_allowed_fee_lamports: 1000000, max_signatures: 2 } };
  const journal: SubmissionJournal = { save: async ev => { saved.push(structuredClone(ev)); } };
  const client = new RelayerClient('http://relayer.test', 'test-fixture', async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'GET') return Response.json({ success: true, data: metadata });
    const body = JSON.parse(String(init?.body));
    const tx = VersionedTransaction.deserialize(Buffer.from(body.transaction, 'base64'));
    if (path.endsWith('/sign-transaction')) {
      signs++;
      if (mutate) tx.message.recentBlockhash = publicKey().toBase58();
      tx.sign([f.sponsorSigner]);
      return Response.json({ success: true, data: { transaction: Buffer.from(tx.serialize()).toString('base64'), signature: bs58.encode(tx.signatures[0]) } });
    }
    sends++;
    assert.equal(saved[0].state, 'SUBMITTING', 'durable signature must precede the POST');
    assert.equal(tx.version, 'legacy');
    f.accounts.set(f.identity.settingsAddress, f.settings());
    f.accounts.set(f.identity.usdcTokenAccount, f.token());
    if (ackLost) throw new TypeError('ACK lost');
    return Response.json({ success: true, data: { id: 'relayer-submission-1', signature: bs58.encode(tx.signatures[0]), transaction: body.transaction, status: 'pending', created_at: '2026-11-27T00:00:00Z' } });
  });
  const rpc = { ...f.rpc,
    simulateTransaction: async () => ({ context: { slot: 1 }, value: { err: null, logs: [] } }),
    getSignatureStatuses: async () => ({ context: { slot: 1 }, value: [receipt === 'pending' ? null : { slot: 1, confirmations: null, err: receipt === 'failed' ? 'BlockhashNotFound' as const : null, confirmationStatus: 'finalized' as const }] }),
    sendRawTransaction: async () => { directSends++; throw new Error('Direct RPC send is forbidden'); },
  };
  return { ...f, rpc, metadata, journal, saved, sponsorAdapter: new OpenZeppelinSolanaSponsor(client, 'solana-devnet'),
    sign: async (tx: VersionedTransaction) => { tx.sign([f.creationSigner]); },
    counters: () => ({ sends, signs, directSends }), loseAck: () => { ackLost = true; }, mutate: () => { mutate = true; }, receipt: (state: typeof receipt) => { receipt = state; },
  };
}

test('external creation signature, relayer sponsorship and durable submission finalize without any direct RPC send', async () => {
  const f = flow();
  const prepared = await prepareIssuance(f.rpc, f.input);
  const result = await submitPreparedIssuance(f.rpc, f.input, prepared, f.sign, f.sponsorAdapter, f.journal);
  assert.equal(result.state, 'FINALIZED');
  assert.equal(result.transport, 'openzeppelin-relayer');
  assert.equal(result.submissionId, 'relayer-submission-1');
  assert.deepEqual(f.saved.map(s => s.state), ['SUBMITTING', 'SUBMITTED', 'FINALIZED']);
  assert.deepEqual(f.counters(), { sends: 1, signs: 1, directSends: 0 });
  await assert.rejects(submitPreparedIssuance(f.rpc, f.input, prepared, f.sign, f.sponsorAdapter, f.journal), /already active/);
});

test('lost relayer acknowledgement reconciles using persisted public signature without signing or submitting again', async () => {
  const f = flow();
  f.loseAck();
  const prepared = await prepareIssuance(f.rpc, f.input);
  const result = await submitPreparedIssuance(f.rpc, f.input, prepared, f.sign, f.sponsorAdapter, f.journal);
  assert.equal(result.state, 'UNCERTAIN');
  assert.equal(result.reason, 'RELAYER_ACK_UNCERTAIN');
  assert.equal(result.submissionId, undefined);
  const resumed = await reconcileIssuance(f.rpc, f.input, JSON.parse(JSON.stringify(result)), f.journal);
  assert.equal(resumed.state, 'FINALIZED');
  assert.deepEqual(f.counters(), { sends: 1, signs: 1, directSends: 0 });
});

test('journal failure prevents POST and there is no direct RPC fallback', async () => {
  const f = flow();
  const prepared = await prepareIssuance(f.rpc, f.input);
  await assert.rejects(submitPreparedIssuance(f.rpc, f.input, prepared, f.sign, f.sponsorAdapter, { save: async () => { throw new Error('disk unavailable'); } }), /disk unavailable/);
  assert.deepEqual(f.counters(), { sends: 0, signs: 1, directSends: 0 });
});

test('simulation failure prevents relay POST even after sponsor signing', async () => {
  const f = flow();
  const prepared = await prepareIssuance(f.rpc, f.input);
  const rpc = { ...f.rpc, simulateTransaction: async () => ({ context: { slot: 1 }, value: { err: 'BlockhashNotFound' as const, logs: [] } }) };
  await assert.rejects(submitPreparedIssuance(rpc, f.input, prepared, f.sign, f.sponsorAdapter, f.journal), /simulation failed/);
  assert.equal(f.counters().sends, 0);
});

test('input identity cannot be swapped between preparation and external signing', async () => {
  const f = flow();
  const prepared = await prepareIssuance(f.rpc, f.input);
  await assert.rejects(submitPreparedIssuance(f.rpc, { ...f.input, owner: publicKey().toBase58() }, prepared, f.sign, f.sponsorAdapter, f.journal), /identity differs/);
  assert.deepEqual(f.counters(), { sends: 0, signs: 0, directSends: 0 });
});

test('ATA-only single-signer transactions stay preparation-only until relayer re-signature reconciliation is qualified', async () => {
  const f = flow();
  f.accounts.set(f.identity.settingsAddress, f.settings());
  const prepared = await prepareIssuance(f.rpc, f.input);
  await assert.rejects(submitPreparedIssuance(f.rpc, f.input, prepared, async () => {}, f.sponsorAdapter, f.journal), /Only co-signed creation/);
  assert.deepEqual(f.counters(), { sends: 0, signs: 0, directSends: 0 });
});

test('changed transaction by external signer or relayer is rejected before simulation/submission', async () => {
  for (const actor of ['client', 'relayer']) {
    const f = flow();
    const prepared = await prepareIssuance(f.rpc, f.input);
    if (actor === 'relayer') f.mutate();
    const sign = actor === 'client' ? async (tx: VersionedTransaction) => { tx.message.recentBlockhash = publicKey().toBase58(); } : f.sign;
    await assert.rejects(submitPreparedIssuance(f.rpc, f.input, prepared, sign, f.sponsorAdapter, f.journal), /changed/);
    assert.equal(f.counters().sends, 0);
    assert.equal(f.counters().directSends, 0);
  }
});

test('missing external signature and client-supplied sponsor signature cannot bypass relayer signing', async () => {
  for (const localSponsor of [false, true]) {
    const f = flow();
    const prepared = await prepareIssuance(f.rpc, f.input);
    const sign = async (tx: VersionedTransaction) => { if (localSponsor) tx.sign([f.sponsorSigner, f.creationSigner]); };
    await assert.rejects(submitPreparedIssuance(f.rpc, f.input, prepared, sign, f.sponsorAdapter, f.journal), /signatures are missing|supplied by the relayer/);
    assert.deepEqual(f.counters(), { sends: 0, signs: 0, directSends: 0 });
  }
});

test('network, pause, sponsor policy and two-signature fee caps are required before spending', async () => {
  for (const override of [{ network: 'mainnet-beta' }, { network_type: 'evm' }, { paused: true }, { system_disabled: true }, { policies: { fee_payment_strategy: 'user' } }, { policies: { fee_payment_strategy: 'relayer', max_signatures: 1, max_allowed_fee_lamports: 1000000 } }]) {
    const f = flow();
    Object.assign(f.metadata, override);
    await assert.rejects(f.sponsorAdapter.address(), /Relayer must/);
    assert.deepEqual(f.counters(), { sends: 0, signs: 0, directSends: 0 });
  }
});

test('a pending receipt stays uncertain even with an active identity; a failed receipt never becomes finalized', async () => {
  for (const receipt of ['pending', 'failed'] as const) {
    const f = flow();
    f.receipt(receipt);
    const result = await submitPreparedIssuance(f.rpc, f.input, await prepareIssuance(f.rpc, f.input), f.sign, f.sponsorAdapter, f.journal);
    assert.equal(result.state, receipt === 'pending' ? 'UNCERTAIN' : 'FAILED');
    assert.equal(f.counters().sends, 1);
  }
});
