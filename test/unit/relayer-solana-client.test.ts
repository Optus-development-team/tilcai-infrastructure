import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayerClient, RelayerHttpError } from '../../src/modules/relayer/client.ts';

test('fork Solana REST methods use dedicated signature/transaction fields and authenticated encoded routes', async () => {
  const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const client = new RelayerClient('http://relayer.test', 'test-fixture', async (url, init) => {
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-fixture');
    calls.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return Response.json({ success: true, data: String(url).endsWith('sign-transaction') ? { transaction: 'signed', signature: 'signature' } : { id: 'submission', signature: 'signature', transaction: 'signed', status: 'pending', created_at: '2026-11-27T00:00:00Z' } });
  });
  assert.deepEqual(await client.signSolanaTransaction('solana/devnet', 'partial'), { transaction: 'signed', signature: 'signature' });
  assert.equal((await client.sendSolanaTransaction('solana/devnet', { transaction: 'signed' })).signature, 'signature');
  assert.equal((await client.getSolanaTransaction('solana/devnet', 'submission/id')).id, 'submission');
  assert.deepEqual(calls.map(c => [c.url, c.method, c.body]), [
    ['http://relayer.test/api/v1/relayers/solana%2Fdevnet/sign-transaction', 'POST', { transaction: 'partial' }],
    ['http://relayer.test/api/v1/relayers/solana%2Fdevnet/transactions', 'POST', { transaction: 'signed' }],
    ['http://relayer.test/api/v1/relayers/solana%2Fdevnet/transactions/submission%2Fid', 'GET', undefined],
  ]);
});

test('Solana signing does not swallow auth/transport failures', async () => {
  const client = new RelayerClient('http://relayer.test', 'test-fixture', async () => new Response('unauthorized', { status: 401 }));
  await assert.rejects(client.signSolanaTransaction('solana', 'partial'), (error: unknown) => error instanceof RelayerHttpError && error.status === 401);
});
