import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createPrivateKey, sign } from 'node:crypto';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { createAppContext } from '../../../src/app-context.ts';
import { buildServer } from '../../../src/apps/api/server.ts';
import { loadEnv } from '../../../src/config/env.ts';
if (process.argv.length !== 3 || process.argv[2] !== '--send-devnet') {
  throw new Error('Pass --send-devnet to create a disposable SCA via the HTTP API and configured fork');
}
if (!process.env.SOLANA_DEVNET_RELAYER_URL || !process.env.SOLANA_DEVNET_RELAYER_API_KEY) {
  throw new Error('Configure the Devnet fork URL and API key in the environment');
}
const apiKey = randomBytes(32).toString('hex');
process.env.TILCAI_API_KEYS = apiKey;
process.env.TILCAI_ENV = 'testnet';
process.env.DATABASE_PATH = ':memory:';
process.env.LOG_LEVEL = 'fatal';
process.env.SOLANA_DEVNET_RPC_URL ??= 'https://api.devnet.solana.com';
process.env.SOLANA_DEVNET_RELAYER_ID ??= 'solana-devnet-relayer';
process.env.SOLANA_DEVNET_X402_PLUGIN_ID ??= 'x402';
const ctx = createAppContext('api', loadEnv());
const pilot = await ctx.tenants.createTenant({ name:'Willfolks smoke' });
ctx.env.SOLANA_DEVNET_PILOT_TENANT = pilot.id;
const pilotKey = await ctx.tenants.issueKey(pilot.id,{ label:'smoke', scopes:['payments','accounts:read','accounts:write'] });
const app = buildServer(ctx);
const headers = { authorization: 'Bearer ' + pilotKey.key, 'idempotency-key': randomUUID() };
const prefix = '/v1/accounts/solana/issuances';
try {
  assert.equal((await app.inject({ method:'GET',url:'/v1/solana/capabilities' })).statusCode,401);
  const capability = await app.inject({ method:'GET',url:'/v1/solana/capabilities',headers });
  assert.equal(capability.statusCode,200);
  assert.equal(capability.json().issuance.configured, true);
  assert.equal(capability.json().x402.available, false);
  const other = await ctx.tenants.createTenant({ name: 'Other smoke tenant' });
  const otherKey = await ctx.tenants.issueKey(other.id, { label: 'smoke', scopes: ['accounts:read'] });
  const owner = Keypair.generate(), creator = Keypair.generate();
  const payload = { externalRef: 'willfolks-smoke-' + randomUUID(), owner: owner.publicKey.toBase58(), createKey: creator.publicKey.toBase58() };
  const initial = await app.inject({ method:'POST',url:prefix,headers,payload });
  assert.equal(initial.statusCode,201,initial.body);
  const prepared = initial.json();
  assert.equal(prepared.state,'AWAITING_SIGNATURES');
  const hidden = await app.inject({ method: 'GET', url: prefix + '/' + prepared.id, headers: { authorization: 'Bearer ' + otherKey.key } });
  assert.equal(hidden.statusCode, 404);
  const replay = await app.inject({ method:'POST',url:prefix,headers,payload });
  assert.equal(replay.statusCode,200,replay.body);
  assert.equal(replay.json().id,prepared.id);
  const tx = VersionedTransaction.deserialize(Buffer.from(prepared.transaction,'base64'));
  tx.sign([creator]);
  const pk = createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(owner.secretKey.slice(0,32))]),format:'der',type:'pkcs8'});
  const approval = sign(null,Buffer.from(prepared.ownerMessage,'base64'),pk).toString('base64');
  const submitUrl = prefix + '/' + prepared.id + '/submit';
  const body = {transaction:Buffer.from(tx.serialize()).toString('base64'),ownerSignature:approval};
  const rejected = await app.inject({ method:'POST',url:submitUrl,headers,payload:{...body,ownerSignature:Buffer.alloc(64).toString('base64')} });
  assert.equal(rejected.statusCode,400,rejected.body);
  const submitted = await app.inject({ method:'POST',url:submitUrl,headers,payload:body });
  assert.equal(submitted.statusCode,202,submitted.body);
  let result = submitted.json();
  console.log(JSON.stringify({ phase:'submitted',state:result.state,signature:result.signature }));
  for (let i=0;i<35 && !['FINALIZED','FAILED'].includes(result.state);i++) {
    await new Promise(r=>setTimeout(r,1000));
    const response=await app.inject({method:'POST',url:prefix+'/'+prepared.id+'/reconcile',headers});
    assert.equal(response.statusCode,200,response.body);
    result=response.json();
  }
  assert.equal(result.state,'FINALIZED',JSON.stringify(result));
  const duplicate = await app.inject({ method:'POST',url:submitUrl,headers,payload:body });
  assert.equal(duplicate.statusCode,200);
  assert.equal(duplicate.json().signature,result.signature);
  console.log(JSON.stringify({ phase:'finalized',signature:result.signature,identity:result.identity }));
} finally { await app.close(); ctx.db.close(); }
