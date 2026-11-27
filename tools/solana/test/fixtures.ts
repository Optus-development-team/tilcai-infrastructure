import { Keypair, PublicKey, type AccountInfo } from '@solana/web3.js';
import { AccountLayout, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import * as squads from '@sqds/multisig';
import { SOLANA_DEVNET } from 'tilcai-core/experimental/solana';
import { deriveIdentity, type IssuanceInput } from '../../../src/modules/accounts/solana/issuance.ts';

export const publicKey = () => Keypair.generate().publicKey;
const info = (data: Buffer, owner = squads.PROGRAM_ID, executable = false): AccountInfo<Buffer> => ({ data, owner, executable, lamports: 1, rentEpoch: 0 });
export function fixture() {
  const creationSigner = Keypair.generate(), sponsorSigner = Keypair.generate();
  const owner = publicKey(), createKey = creationSigner.publicKey, sponsor = sponsorSigner.publicKey, treasury = publicKey();
  const input: IssuanceInput = { network: SOLANA_DEVNET, owner: owner.toBase58(), createKey: createKey.toBase58(), sponsor: sponsor.toBase58(), maxCreationFeeLamports: '10000' };
  const identity = deriveIdentity(input);
  const [, bump] = squads.getMultisigPda({ createKey });
  const config = squads.accounts.ProgramConfig.fromArgs({ authority: publicKey(), treasury, multisigCreationFee: 5000, reserved: Array(64).fill(0) });
  const configAddress = squads.getProgramConfigPda({})[0].toBase58();
  const accounts = new Map<string, AccountInfo<Buffer>>([
    [squads.PROGRAM_ADDRESS, info(Buffer.alloc(0), PublicKey.default, true)],
    [configAddress, info(config.serialize()[0])],
  ]);
  const rpc = {
    getGenesisHash: async () => SOLANA_DEVNET.split(':')[1] + 'genesis-suffix',
    getAccountInfo: async (key: PublicKey) => accounts.get(key.toBase58()) ?? null,
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(key => accounts.get(key.toBase58()) ?? null),
    getLatestBlockhash: async () => ({ blockhash: publicKey().toBase58(), lastValidBlockHeight: 12345 }),
  };
  function settings(overrides: Partial<Parameters<typeof squads.accounts.Multisig.fromArgs>[0]> = {}) {
    return info(squads.accounts.Multisig.fromArgs({
      createKey, configAuthority: PublicKey.default, threshold: 1, timeLock: 0, transactionIndex: 0,
      staleTransactionIndex: 0, rentCollector: null, bump,
      members: [{ key: owner, permissions: squads.types.Permissions.all() }], ...overrides,
    }).serialize()[0]);
  }
  function token(overrides: Partial<Parameters<typeof AccountLayout.encode>[0]> = {}) {
    const data = Buffer.alloc(AccountLayout.span);
    AccountLayout.encode({ mint: new PublicKey(identity.mint), owner: new PublicKey(identity.vaultAddress), amount: 0n,
      delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: 0, isNative: 0n,
      delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default, ...overrides }, data);
    return info(data, TOKEN_PROGRAM_ID);
  }
  return { input, rpc, accounts, identity, owner, sponsor, createKey, treasury, configAddress, settings, token, creationSigner, sponsorSigner };
}
