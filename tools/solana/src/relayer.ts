import { VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { parseSolanaAddress, parseSolanaSignature } from 'tilcai-core/experimental/solana';
import type { RelayerClient } from '../../../src/modules/relayer/client.ts';

/** Source contract inspected at this SHA; the deployed binary still requires a separate integration check. */
export const RELAYER_FORK_CONTRACT_SHA = 'd8da9d247b05ec9586f296902821d1cceb390516';
export interface SolanaSponsor {
  readonly relayerId: string;
  address(): Promise<string>;
  sign(transaction: string): Promise<{ transaction: string; signature: string }>;
  submit(transaction: string): Promise<{ id: string; signature?: string }>;
}

/** Sponsorship/submission use the fork only. No direct RPC fallback exists. */
export class OpenZeppelinSolanaSponsor implements SolanaSponsor {
  constructor(private readonly client: RelayerClient, readonly relayerId: string) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(relayerId)) throw new TypeError('Invalid Solana relayer id');
  }
  async address(): Promise<string> {
    const relayer = await this.client.getRelayer(this.relayerId);
    const policies = relayer.policies as { fee_payment_strategy?: unknown; max_allowed_fee_lamports?: unknown; max_signatures?: unknown } | undefined;
    if (relayer.network_type !== 'solana' || relayer.network !== 'devnet' || relayer.paused !== false || relayer.system_disabled === true ||
        policies?.fee_payment_strategy !== 'relayer' || !Number.isSafeInteger(policies?.max_allowed_fee_lamports) ||
        Number(policies?.max_allowed_fee_lamports) < 0 || Number(policies?.max_allowed_fee_lamports) > 1000000 ||
        !Number.isSafeInteger(policies?.max_signatures) || Number(policies?.max_signatures) < 2 || Number(policies?.max_signatures) > 2) {
      throw new Error('Relayer must be active Solana Devnet, sponsor SOL, and declare bounded fees and two signatures');
    }
    return parseSolanaAddress(relayer.address);
  }
  async sign(encoded: string): Promise<{ transaction: string; signature: string }> {
    const address = await this.address();
    const before = VersionedTransaction.deserialize(Buffer.from(encoded, 'base64'));
    if (before.version !== 'legacy' || before.message.staticAccountKeys[0].toBase58() !== address) throw new Error('Expected legacy transaction with the relayer as fee payer');
    const signed = await this.client.signSolanaTransaction(this.relayerId, encoded);
    const after = VersionedTransaction.deserialize(Buffer.from(signed.transaction, 'base64'));
    if (!Buffer.from(before.message.serialize()).equals(Buffer.from(after.message.serialize())) ||
        before.signatures.slice(1).some((sig, i) => !Buffer.from(sig).equals(Buffer.from(after.signatures[i + 1]))) ||
        after.signatures.some(sig => sig.every(byte => byte === 0)) ||
        parseSolanaSignature(signed.signature) !== bs58.encode(after.signatures[0])) {
      throw new Error('Relayer changed the message/external signature or returned invalid sponsorship');
    }
    return signed;
  }
  async submit(transaction: string): Promise<{ id: string; signature?: string }> {
    const expected = await this.address();
    const tx = VersionedTransaction.deserialize(Buffer.from(transaction, 'base64'));
    if (tx.version !== 'legacy' || tx.message.staticAccountKeys[0].toBase58() !== expected) throw new Error('Relayer fee payer mismatch');
    const response = await this.client.sendSolanaTransaction(this.relayerId, { transaction });
    if (!response.id || typeof response.id !== 'string') throw new Error('Relayer submission id is absent');
    if (response.signature && parseSolanaSignature(response.signature) !== bs58.encode(tx.signatures[0])) throw new Error('Relayer changed the submitted signature');
    return { id: response.id, ...(response.signature ? { signature: response.signature } : {}) };
  }
  status(id: string) { return this.client.getSolanaTransaction(this.relayerId, id); }
}
