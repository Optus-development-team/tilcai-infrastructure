/** External signatures + durable public journal. No private key or automatic re-submission. */
import { VersionedTransaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { parseSolanaSignature } from 'tilcai-core/experimental/solana';
import { inspectIssuance, type IssuanceInput, type prepareIssuance } from './issuance.ts';
import type { SolanaSponsor } from './relayer.ts';

export type PreparedIssuance = Awaited<ReturnType<typeof prepareIssuance>>;
type Rpc = Pick<Connection, 'getGenesisHash' | 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getLatestBlockhash' | 'simulateTransaction' | 'getSignatureStatuses'>;
export interface SubmissionEvidence {
  state: 'SUBMITTING' | 'SUBMITTED' | 'FINALIZED' | 'FAILED' | 'UNCERTAIN';
  signature: string;
  identity: PreparedIssuance['identity'];
  blockhash: string;
  lastValidBlockHeight: number;
  transport: 'openzeppelin-relayer';
  relayerId: string;
  submissionId?: string;
  reason?: string;
}
export interface SubmissionJournal { save(evidence: SubmissionEvidence): Promise<void> }

/** Read-only reconciliation. Null/pending/failed RPC reads never authorize another deployment. */
export async function reconcileIssuance(rpc: Rpc, input: IssuanceInput, previous: SubmissionEvidence, journal: SubmissionJournal): Promise<SubmissionEvidence> {
  parseSolanaSignature(previous.signature);
  const snapshot = await inspectIssuance(rpc, input);
  if (JSON.stringify(snapshot.identity) !== JSON.stringify(previous.identity)) throw new Error('Submission identity differs from issuance');
  const status = (await rpc.getSignatureStatuses([previous.signature], { searchTransactionHistory: true })).value[0];
  let next: SubmissionEvidence;
  if (status?.err) next = { ...previous, state: 'FAILED', reason: 'ONCHAIN_TRANSACTION_FAILED' };
  else if (status?.confirmationStatus === 'finalized' && snapshot.state === 'ACTIVE') next = { ...previous, state: 'FINALIZED', reason: undefined };
  else next = { ...previous, state: 'UNCERTAIN', reason: 'FINALIZED_RECEIPT_AND_IDENTITY_REQUIRED' };
  await journal.save(next);
  return next;
}

export async function submitPreparedIssuance(
  rpc: Rpc, input: IssuanceInput, prepared: PreparedIssuance,
  sign: (transaction: VersionedTransaction) => Promise<void>, sponsor: SolanaSponsor, journal: SubmissionJournal,
): Promise<SubmissionEvidence> {
  if (!prepared.transaction || !('blockhash' in prepared)) throw new Error('No transaction to submit');
  const snapshot = await inspectIssuance(rpc, input);
  if (JSON.stringify(snapshot.identity) !== JSON.stringify(prepared.identity)) throw new Error('Prepared identity differs from issuance');
  if (snapshot.state === 'ACTIVE') throw new Error('Account is already active; reconcile the previous submission instead');
  if (await sponsor.address() !== input.sponsor) throw new Error('Configured relayer is not the prepared sponsor');
  const transaction = VersionedTransaction.deserialize(Buffer.from(prepared.transaction, 'base64'));
  if (transaction.message.header.numRequiredSignatures !== 2) throw new Error('Only co-signed creation is qualified for submission; ATA-only preparation remains read-only');
  const message = Buffer.from(transaction.message.serialize());
  await sign(transaction);
  if (!Buffer.from(transaction.message.serialize()).equals(message)) throw new Error('External signer changed the prepared transaction');
  if (transaction.signatures.slice(1).some(sig => sig.every(byte => byte === 0))) throw new Error('Required external signatures are missing');
  if (!transaction.signatures[0].every(byte => byte === 0)) throw new Error('Sponsor signature must be supplied by the relayer');
  const signed = await sponsor.sign(Buffer.from(transaction.serialize()).toString('base64'));
  const sponsored = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64'));
  if (!Buffer.from(sponsored.message.serialize()).equals(message) ||
      transaction.signatures.slice(1).some((sig, i) => !Buffer.from(sig).equals(Buffer.from(sponsored.signatures[i + 1]))) ||
      sponsored.signatures.some(sig => sig.every(byte => byte === 0)) || signed.signature !== bs58.encode(sponsored.signatures[0])) {
    throw new Error('Relayer returned a changed transaction or invalid signatures');
  }
  // Verify cryptographic signatures and execution before accepting a broadcast attempt.
  const simulation = await rpc.simulateTransaction(sponsored, { sigVerify: true, commitment: 'confirmed' });
  if (simulation.value.err) throw new Error('Issuance simulation failed; nothing submitted');
  const evidence: SubmissionEvidence = {
    state: 'SUBMITTING', signature: parseSolanaSignature(signed.signature), identity: prepared.identity,
    blockhash: prepared.blockhash, lastValidBlockHeight: prepared.lastValidBlockHeight,
    transport: 'openzeppelin-relayer', relayerId: sponsor.relayerId,
  };
  // A journal failure prevents submission. The signature survives an ACK loss without needing private keys.
  await journal.save(evidence);
  try {
    const result = await sponsor.submit(signed.transaction);
    evidence.submissionId = result.id;
  } catch {
    const uncertain = { ...evidence, state: 'UNCERTAIN' as const, reason: 'RELAYER_ACK_UNCERTAIN' };
    await journal.save(uncertain);
    return uncertain;
  }
  const submitted = { ...evidence, state: 'SUBMITTED' as const };
  await journal.save(submitted);
  return reconcileIssuance(rpc, input, submitted, journal);
}
