/** Explicit opt-in disposable devnet fixture. No dotenv or persistent private keys. */
import { mkdir, readFile, rename, open } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Connection, Keypair } from '@solana/web3.js';
import { RelayerClient } from '../../../src/modules/relayer/client.ts';
import { OpenZeppelinSolanaSponsor } from '../../../src/modules/accounts/solana/relayer.ts';
import { SOLANA_DEVNET } from 'tilcai-core/experimental/solana';
import { prepareIssuance } from '../../../src/modules/accounts/solana/issuance.ts';
import { reconcileIssuance, submitPreparedIssuance, type SubmissionEvidence, type SubmissionJournal } from '../../../src/modules/accounts/solana/submission.ts';

const rpc = new Connection('https://api.devnet.solana.com', {
  commitment: 'finalized', disableRetryOnRateLimit: true,
  fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) }),
});

async function run() {
  const [mode, path] = process.argv.slice(2);
  if (!['--send-devnet', '--resume'].includes(mode) || (mode === '--resume' && !path) || process.argv.length > (mode === '--resume' ? 5 : 4)) {
    throw new Error('Usage: npm run e2e:devnet -- --send-devnet | --resume EVIDENCE_JSON (devnet only; send uses the configured OpenZeppelin relayer to deploy a disposable SCA)');
  }
  if ((await rpc.getGenesisHash()).slice(0, 32) !== SOLANA_DEVNET.split(':')[1]) throw new Error('RPC is not Devnet');
  const evidencePath = mode === '--resume' ? resolve(path) : resolve('evidence', `devnet-issuance-${Date.now()}.json`);
  let record: Record<string, unknown> = mode === '--resume' ? JSON.parse(await readFile(evidencePath, 'utf8')) : { checkedAt: new Date().toISOString(), network: SOLANA_DEVNET, rpc: 'https://api.devnet.solana.com' };
  const persist = async () => {
    await mkdir(dirname(evidencePath), { recursive: true, mode: 0o700 });
    const temp = evidencePath + '.' + randomUUID() + '.tmp';
    const file = await open(temp, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(record, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    await rename(temp, evidencePath);
    const directory = await open(dirname(evidencePath), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  };
  const journal: SubmissionJournal = { save: async evidence => { record = { ...record, submission: evidence }; await persist(); } };
  try {
    if (mode === '--resume') {
      const input = record.input as Parameters<typeof prepareIssuance>[1];
      const submission = record.submission as SubmissionEvidence;
      const result = await reconcileIssuance(rpc, input, submission, journal);
      console.log(JSON.stringify({ evidencePath, state: result.state, signature: result.signature }));
      if (result.state !== 'FINALIZED') process.exitCode = 1;
      return;
    }
    const apiKey = process.env.RELAYER_API_KEY;
    const relayerId = process.env.SOLANA_RELAYER_ID;
    if (!apiKey || !relayerId) throw new Error('RELAYER_API_KEY and SOLANA_RELAYER_ID must be configured; there is no direct RPC send fallback');
    const url = process.env.RELAYER_URL ?? 'http://127.0.0.1:8080';
    const parsed = new URL(url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)))) throw new Error('Use HTTPS or a loopback relayer URL without embedded credentials');
    const sponsor = new OpenZeppelinSolanaSponsor(new RelayerClient(url.replace(/\/$/, ''), apiKey), relayerId);
    const sponsorAddress = await sponsor.address();
    // Disposable test-client keys only. The sponsor's key stays inside the relayer signer.
    const owner = Keypair.generate(), creation = Keypair.generate();
    const input = { network: SOLANA_DEVNET, owner: owner.publicKey.toBase58(), createKey: creation.publicKey.toBase58(), sponsor: sponsorAddress, maxCreationFeeLamports: '1000000' };
    record = { ...record, input, relayerId, state: 'PREPARING' };
    await persist();
    console.log(`Preparing through OpenZeppelin relayer; public evidence: ${evidencePath}`);
    const prepared = await prepareIssuance(rpc, input);
    const result = await submitPreparedIssuance(rpc, input, prepared, async transaction => { transaction.sign([creation]); }, sponsor, journal);
    let current = result;
    for (let i = 0; i < 30 && current.state !== 'FINALIZED' && current.state !== 'FAILED'; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      current = await reconcileIssuance(rpc, input, current, journal);
    }
    record = { ...record, state: current.state, checkedAt: new Date().toISOString() };
    await persist();
    console.log(JSON.stringify({ evidencePath, state: current.state, signature: current.signature, identity: current.identity }));
    if (current.state !== 'FINALIZED') process.exitCode = 1;
  } catch (error) {
    record = { ...record, state: record.submission ? 'RECONCILIATION_REQUIRED' : 'NOT_SUBMITTED', failure: error instanceof Error ? error.message : 'Devnet check failed' };
    await persist();
    throw error;
  }
}
run().catch(error => { console.error(error instanceof Error ? error.message : 'Devnet check failed'); process.exitCode = 1; });
