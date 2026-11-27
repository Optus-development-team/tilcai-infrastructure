import { Connection } from '@solana/web3.js';
import { SOLANA_DEVNET } from 'tilcai-core/experimental/solana';
import { prepareIssuance } from '../../../src/modules/accounts/solana/issuance.ts';

const [owner, createKey, sponsor, maxCreationFeeLamports] = process.argv.slice(2);
if (!owner || !createKey || !sponsor || maxCreationFeeLamports === undefined || process.argv.length !== 6) {
  console.error('Usage: npm run prepare:account -- OWNER_PUBLIC_KEY CREATE_PUBLIC_KEY SPONSOR_PUBLIC_KEY MAX_CREATION_FEE_LAMPORTS');
  process.exitCode = 1;
} else {
  try {
    // Public devnet reads only. This command never loads dotenv, signs, sends, or asks for private keys.
    const rpc = new Connection('https://api.devnet.solana.com', 'finalized');
    const result = await prepareIssuance(rpc, { network: SOLANA_DEVNET, owner, createKey, sponsor, maxCreationFeeLamports });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not prepare issuance');
    process.exitCode = 1;
  }
}
