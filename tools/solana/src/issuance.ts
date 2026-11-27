/** Devnet-only qualification adapter. No signer, broadcast or production registration. */
import { PublicKey, TransactionMessage, VersionedTransaction, type Connection, type AccountInfo } from '@solana/web3.js';
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, unpackAccount } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import { SOLANA_DEVNET, SOLANA_NETWORKS, parseSolanaAddress, type SolanaSmartAccountIdentity } from 'tilcai-core/experimental/solana';

type Reader = Pick<Connection, 'getGenesisHash' | 'getAccountInfo' | 'getMultipleAccountsInfo' | 'getLatestBlockhash'>;
export interface IssuanceInput {
  network: string;
  owner: string;
  /** Fresh external creation key: the caller retains it and signs; this module only receives public material. */
  createKey: string;
  sponsor: string;
  /** Explicit ceiling for the program's creation fee, not the transaction fee or rent. */
  maxCreationFeeLamports: string;
}

const key = (s: string) => new PublicKey(parseSolanaAddress(s));
function inputs(input: IssuanceInput) {
  if (input.network !== SOLANA_DEVNET) throw new TypeError('Qualification is restricted to Solana Devnet');
  const owner = key(input.owner), createKey = key(input.createKey), sponsor = key(input.sponsor);
  for (const k of [owner, createKey, sponsor]) if (!PublicKey.isOnCurve(k.toBytes())) throw new TypeError('Owner, creation key and sponsor must be external Ed25519 public keys');
  if (createKey.equals(owner) || createKey.equals(sponsor) || owner.equals(sponsor)) throw new TypeError('Owner, creation key and sponsor must be distinct');
  if (!/^(0|[1-9][0-9]{0,19})$/.test(input.maxCreationFeeLamports)) throw new TypeError('Invalid creation fee ceiling');
  return { owner, createKey, sponsor };
}

export function deriveIdentity(input: IssuanceInput): SolanaSmartAccountIdentity {
  const { owner, createKey } = inputs(input);
  const [settings] = squads.getMultisigPda({ createKey });
  const [vault] = squads.getVaultPda({ multisigPda: settings, index: 0 });
  const mint = key(SOLANA_NETWORKS[SOLANA_DEVNET].usdcMint);
  const ata = getAssociatedTokenAddressSync(mint, vault, true);
  return Object.freeze({
    network: SOLANA_DEVNET, provider: 'squads-v4', programId: parseSolanaAddress(squads.PROGRAM_ADDRESS),
    createKey: parseSolanaAddress(createKey.toBase58()), owner: parseSolanaAddress(owner.toBase58()),
    settingsAddress: parseSolanaAddress(settings.toBase58()), vaultAddress: parseSolanaAddress(vault.toBase58()),
    usdcTokenAccount: parseSolanaAddress(ata.toBase58()), mint: parseSolanaAddress(mint.toBase58()),
  });
}

function accountData(info: AccountInfo<Buffer>, discriminator: number[]) {
  if (info.executable || !info.owner.equals(squads.PROGRAM_ID) || !info.data.subarray(0, 8).equals(Buffer.from(discriminator))) {
    throw new Error('Invalid Squads account owner or discriminator');
  }
  return info.data;
}

async function assertCluster(rpc: Reader) {
  const genesis = await rpc.getGenesisHash();
  if (genesis.slice(0, 32) !== SOLANA_DEVNET.split(':')[1]) throw new Error('RPC cluster does not match Solana Devnet');
  const program = await rpc.getAccountInfo(squads.PROGRAM_ID, 'finalized');
  if (!program?.executable) throw new Error('Squads program is not executable on this RPC');
}

/** Structural identity evidence only. Does not qualify session TTL, x402, CCTP or program audit status. */
export async function inspectIssuance(rpc: Reader, input: IssuanceInput) {
  const identity = deriveIdentity(input);
  await assertCluster(rpc);
  const [settings, ata] = await rpc.getMultipleAccountsInfo([key(identity.settingsAddress), key(identity.usdcTokenAccount)], 'finalized');
  if (settings) {
    const [account] = squads.accounts.Multisig.deserialize(accountData(settings, squads.generated.multisigDiscriminator));
    const [_, bump] = squads.getMultisigPda({ createKey: key(identity.createKey) });
    if (!account.createKey.equals(key(identity.createKey)) || account.bump !== bump ||
        !account.configAuthority.equals(PublicKey.default) || account.threshold !== 1 || account.timeLock !== 0 ||
        account.rentCollector !== null || account.members.length !== 1 ||
        !account.members[0].key.equals(key(identity.owner)) || account.members[0].permissions.mask !== squads.types.Permissions.all().mask) {
      throw new Error('Squads account does not match the expected owner-controlled configuration');
    }
  }
  if (ata) {
    if (ata.executable || !ata.owner.equals(TOKEN_PROGRAM_ID)) throw new Error('Invalid USDC token program');
    const token = unpackAccount(key(identity.usdcTokenAccount), ata, TOKEN_PROGRAM_ID);
    if (!token.isInitialized || token.isFrozen || !token.mint.equals(key(identity.mint)) ||
        !token.owner.equals(key(identity.vaultAddress)) || token.delegate !== null || token.closeAuthority !== null) {
      throw new Error('USDC token account does not match the SCA vault and mint');
    }
  }
  return { identity, state: settings && ata ? 'ACTIVE' as const : settings ? 'AWAITING_ATA' as const : 'ABSENT' as const, settingsExists: !!settings, ataExists: !!ata };
}

export async function prepareIssuance(rpc: Reader, input: IssuanceInput) {
  const { owner, createKey, sponsor } = inputs(input);
  const inspection = await inspectIssuance(rpc, input);
  const { identity } = inspection;
  if (inspection.state === 'ACTIVE') return { ...inspection, transaction: null, requiredSigners: [], creationFeeLamports: '0' };
  const instructions = [];
  let creationFeeLamports = '0';
  if (!inspection.settingsExists) {
    const [configAddress] = squads.getProgramConfigPda({});
    const info = await rpc.getAccountInfo(configAddress, 'finalized');
    if (!info) throw new Error('Squads program configuration is absent');
    const [config] = squads.accounts.ProgramConfig.deserialize(accountData(info, squads.generated.programConfigDiscriminator));
    creationFeeLamports = config.multisigCreationFee.toString();
    if (BigInt(creationFeeLamports) > BigInt(input.maxCreationFeeLamports)) throw new Error('Squads creation fee exceeds the explicit ceiling');
    instructions.push(squads.instructions.multisigCreateV2({
      treasury: config.treasury, creator: sponsor, createKey, multisigPda: key(identity.settingsAddress),
      configAuthority: null, threshold: 1, members: [{ key: owner, permissions: squads.types.Permissions.all() }],
      timeLock: 0, rentCollector: null,
    }));
  }
  if (!inspection.ataExists) instructions.push(createAssociatedTokenAccountIdempotentInstruction(sponsor, key(identity.usdcTokenAccount), key(identity.vaultAddress), key(identity.mint)));
  const lifetime = await rpc.getLatestBlockhash('finalized');
  key(lifetime.blockhash);
  if (!Number.isSafeInteger(lifetime.lastValidBlockHeight) || lifetime.lastValidBlockHeight < 0) throw new Error('Invalid transaction lifetime');
  // The inspected fork REST request validates solana_sdk::Transaction (legacy), not versioned v0.
  const message = new TransactionMessage({ payerKey: sponsor, recentBlockhash: lifetime.blockhash, instructions }).compileToLegacyMessage();
  const transaction = new VersionedTransaction(message);
  return {
    ...inspection,
    transaction: Buffer.from(transaction.serialize()).toString('base64'),
    requiredSigners: message.staticAccountKeys.slice(0, message.header.numRequiredSignatures).map(k => k.toBase58()),
    ...lifetime, creationFeeLamports,
    limitations: ['Owner-approved account only', 'Session TTL/revocation not qualified', 'x402/CCTP from SCA not qualified', 'No issuance persistence or HTTP registration'],
  };
}
