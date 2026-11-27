import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../app-context.ts';
import { DomainError } from '../../shared/errors.ts';
import { DEVNET_USDC, SOLANA_DEVNET, parseSolanaAddress } from '../../modules/accounts/solana/identity.ts';
import { prepareIssuance, type IssuanceInput } from '../../modules/accounts/solana/issuance.ts';
import { OpenZeppelinSolanaSponsor } from '../../modules/accounts/solana/relayer.ts';
import { reconcileIssuance, submitPreparedIssuance, type PreparedIssuance, type SubmissionEvidence } from '../../modules/accounts/solana/submission.ts';
import { RelayerClient } from '../../modules/relayer/client.ts';
import { consumeQuotaSql, utcDay } from '../../modules/tenants/quota.ts';
import type { TenantId } from '../../modules/tenants/ports.ts';

const prefix = '/v1/accounts/solana/issuances';
const reference = /^[A-Za-z0-9_.:@-]{1,128}$/;
const createBody = z.strictObject({
  externalRef: z.string().regex(reference),
  owner: z.string().max(44),
  createKey: z.string().max(44),
});
const submitBody = z.strictObject({
  transaction: z.base64().max(1644),
  ownerSignature: z.base64().length(88).refine(s => Buffer.from(s, 'base64').length === 64),
});
type Row = {
  id: string;
  external_ref: string;
  idempotency_key: string;
  input_json: string;
  prepared_json: string;
  evidence_json: string | null;
};

export function registerSolanaRoutes(
  app: FastifyInstance, ctx: AppContext,
  h: { tenantOf(req: FastifyRequest): TenantId; idemKey(req: FastifyRequest): string; send(reply: FastifyReply, status: number, body: unknown): FastifyReply },
): void {
  const { db, env } = ctx;
  const relayer = env.SOLANA_DEVNET_RELAYER_URL && env.SOLANA_DEVNET_RELAYER_API_KEY
    ? new RelayerClient(env.SOLANA_DEVNET_RELAYER_URL.replace(/\/$/, ''), env.SOLANA_DEVNET_RELAYER_API_KEY) : undefined;
  const sponsor = relayer && env.SOLANA_DEVNET_RELAYER_ID ? new OpenZeppelinSolanaSponsor(relayer, env.SOLANA_DEVNET_RELAYER_ID) : undefined;
  const rpc = env.SOLANA_DEVNET_RPC_URL ? new Connection(env.SOLANA_DEVNET_RPC_URL, {
    commitment: 'finalized',
    disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(12_000) }),
  }) : undefined;

  function pilot(req: FastifyRequest) {
    const tenant = h.tenantOf(req);
    if (env.TILCAI_ENV !== 'testnet' || tenant !== env.SOLANA_DEVNET_PILOT_TENANT) throw new DomainError('NOT_FOUND');
    return tenant;
  }

  function transports() {
    if (!rpc || !sponsor || !ctx.runtime.transactionsEnabled) throw new DomainError('SERVICE_UNAVAILABLE', 'Solana issuance unavailable');
    return { rpc, sponsor };
  }

  function get(tenant: TenantId, id: string): Row {
    const row = db.prepare('SELECT * FROM solana_issuances WHERE tenant_id = ? AND id = ?').get(tenant, id) as Row | undefined;
    if (!row) throw new DomainError('NOT_FOUND');
    return row;
  }

  function view(row: Row) {
    const prepared = JSON.parse(row.prepared_json) as PreparedIssuance;
    const evidence = row.evidence_json ? JSON.parse(row.evidence_json) as SubmissionEvidence : null;
    const expires = 'lastValidBlockHeight' in prepared ? prepared.lastValidBlockHeight : undefined;
    const approval = prepared.transaction && !evidence ? approvalMessage(row.id, prepared.transaction) : null;
    return {
      id: row.id, externalRef: row.external_ref, network: SOLANA_DEVNET,
      state: evidence?.state ?? 'AWAITING_SIGNATURES',
      identity: prepared.identity,
      transaction: evidence ? null : prepared.transaction,
      ownerMessage: approval?.toString('base64') ?? null,
      lastValidBlockHeight: expires,
      signature: evidence?.signature ?? null,
      reason: evidence?.reason ?? null,
    };
  }

  app.post(prefix, async (req, reply) => {
    const tenant = pilot(req);
    const { externalRef, owner, createKey } = createBody.parse(req.body);
    const idem = h.idemKey(req);
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(idem)) throw new DomainError('INVALID_INPUT', 'Invalid idempotency key');
    for (const key of [owner, createKey]) {
      try {
        if (!PublicKey.isOnCurve(new PublicKey(parseSolanaAddress(key)).toBytes())) throw new Error();
      } catch { throw new DomainError('INVALID_INPUT', 'Expected an on-curve Ed25519 public key'); }
    }
    if (owner === createKey) throw new DomainError('INVALID_INPUT', 'Owner and creation keys must differ');
    function existing(): Row | undefined {
      const byKey = db.prepare('SELECT * FROM solana_issuances WHERE tenant_id = ? AND idempotency_key = ?').get(tenant, idem) as Row | undefined;
      const row = byKey ?? db.prepare('SELECT * FROM solana_issuances WHERE tenant_id = ? AND external_ref = ?').get(tenant, externalRef) as Row | undefined;
      if (row) {
        const input = JSON.parse(row.input_json) as IssuanceInput;
        if (row.external_ref !== externalRef || input.owner !== owner || input.createKey !== createKey) throw new DomainError('IDEMPOTENCY_CONFLICT');
      }
      return row;
    }
    const old = existing();
    if (old?.evidence_json) return h.send(reply, 200, view(old));
    const active = transports();
    const previous = old && JSON.parse(old.prepared_json) as PreparedIssuance;
    if (old && previous && 'lastValidBlockHeight' in previous && await active.rpc.getBlockHeight('finalized') <= previous.lastValidBlockHeight!) {
      return h.send(reply, 200, view(old));
    }
    const input = { network: SOLANA_DEVNET, owner, createKey, sponsor: await active.sponsor.address(), maxCreationFeeLamports: '1000000' };
    if (owner === input.sponsor || createKey === input.sponsor) throw new DomainError('INVALID_INPUT', 'Wallet and creation keys must differ from sponsor');
    const prepared = await prepareIssuance(active.rpc, input);
    if (prepared.state !== 'ABSENT' || prepared.requiredSigners.length !== 2) throw new DomainError('DUPLICATE', 'Creation key already has an account or token account');
    if (old) {
      db.prepare('UPDATE solana_issuances SET input_json = ?, prepared_json = ? WHERE id = ? AND tenant_id = ? AND prepared_json = ? AND evidence_json IS NULL')
        .run(JSON.stringify(input), JSON.stringify(prepared), old.id, tenant, old.prepared_json);
      return h.send(reply, 200, view(get(tenant, old.id)));
    }
    const id = randomUUID();
    const inserted = db.prepare('INSERT INTO solana_issuances (id, tenant_id, external_ref, idempotency_key, create_key, input_json, prepared_json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(id, tenant, externalRef, idem, createKey, JSON.stringify(input), JSON.stringify(prepared));
    if (!inserted.changes) {
      const winner = existing();
      if (!winner) throw new DomainError('DUPLICATE', 'Creation key already reserved');
      return h.send(reply, 200, view(winner));
    }
    return h.send(reply, 201, view(get(tenant, id)));
  });

  app.get<{ Params: { id: string } }>(prefix + '/:id', async (req, reply) => h.send(reply, 200, view(get(pilot(req), req.params.id))));

  app.post<{ Params: { id: string } }>(prefix + '/:id/submit', async (req, reply) => {
    const tenant = pilot(req);
    const row = get(tenant, req.params.id);
    if (row.evidence_json) return h.send(reply, 200, view(row));
    const { transaction, ownerSignature } = submitBody.parse(req.body);
    const active = transports();
    const prepared = JSON.parse(row.prepared_json) as PreparedIssuance;
    const input = JSON.parse(row.input_json) as IssuanceInput;
    if (!prepared.transaction || !('lastValidBlockHeight' in prepared) || await active.rpc.getBlockHeight('confirmed') > prepared.lastValidBlockHeight!) {
      throw new DomainError('INVALID_INPUT', 'Preparation expired. Repeat the issuance request to refresh it');
    }
    if (!verify(null, approvalMessage(row.id, prepared.transaction), ed25519Key(input.owner), Buffer.from(ownerSignature, 'base64'))) {
      throw new DomainError('INVALID_INPUT', 'Invalid wallet approval signature');
    }
    let signed: VersionedTransaction;
    try { signed = VersionedTransaction.deserialize(Buffer.from(transaction, 'base64')); }
    catch { throw new DomainError('INVALID_INPUT', 'Invalid creation transaction'); }
    const expected = VersionedTransaction.deserialize(Buffer.from(prepared.transaction, 'base64'));
    if (!Buffer.from(signed.message.serialize()).equals(Buffer.from(expected.message.serialize())) ||
        !signed.signatures[0]?.every(byte => byte === 0) || !signed.signatures[1]?.some(byte => byte !== 0)) {
      throw new DomainError('INVALID_INPUT', 'Expected the prepared message signed only by the creation key');
    }
    if (!verify(null, expected.message.serialize(), ed25519Key(input.createKey), signed.signatures[1])) throw new DomainError('INVALID_INPUT', 'Invalid creation signature');
    await submitPreparedIssuance(active.rpc, input, prepared, async tx => { tx.signatures = signed.signatures; }, active.sponsor, {
      async save(evidence) {
        if (evidence.state !== 'SUBMITTING') {
          db.prepare(`UPDATE solana_issuances SET evidence_json = ? WHERE id = ? AND tenant_id = ?
            AND json_extract(evidence_json, '$.state') NOT IN ('FINALIZED', 'FAILED')`).run(JSON.stringify(evidence), row.id, tenant);
          return;
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          const claim = db.prepare('UPDATE solana_issuances SET evidence_json = ? WHERE id = ? AND tenant_id = ? AND prepared_json = ? AND evidence_json IS NULL')
            .run(JSON.stringify(evidence), row.id, tenant, row.prepared_json);
          if (!claim.changes) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Issuance already claimed or preparation refreshed');
          if (!consumeQuotaSql(db, tenant, utcDay(new Date()), 'account')) throw new DomainError('BUDGET', 'Account quota exhausted', 429);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    });
    return h.send(reply, 202, view(get(tenant, row.id)));
  });

  app.post<{ Params: { id: string } }>(prefix + '/:id/reconcile', async (req, reply) => {
    const tenant = pilot(req);
    const row = get(tenant, req.params.id);
    const evidence = row.evidence_json ? JSON.parse(row.evidence_json) as SubmissionEvidence : null;
    if (evidence && rpc && evidence.state !== 'FINALIZED' && evidence.state !== 'FAILED') {
      await reconcileIssuance(rpc, JSON.parse(row.input_json) as IssuanceInput, evidence, {
        async save(next) {
          db.prepare('UPDATE solana_issuances SET evidence_json = ? WHERE id = ? AND tenant_id = ? AND evidence_json = ?')
            .run(JSON.stringify(next), row.id, tenant, row.evidence_json);
        },
      });
    }
    return h.send(reply, 200, view(get(tenant, row.id)));
  });

  app.post('/v1/solana/ramp/preview', async (req, reply) => {
    const tenant = pilot(req);
    const { issuanceId, amountBob } = z.strictObject({
      issuanceId: z.uuid(),
      amountBob: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/),
    }).parse(req.body);
    const issuance = view(get(tenant, issuanceId));
    if (issuance.state !== 'FINALIZED') throw new DomainError('INVALID_INPUT', 'The destination account must be finalized');
    const quote = await ctx.fx.quote(amountBob, 'BOB', 'USDC');
    return h.send(reply, 200, {
      quote, network: SOLANA_DEVNET, mint: DEVNET_USDC, destination: issuance.identity.usdcTokenAccount,
      collectionAvailable: false,
    });
  });

  const facilitator = () => {
    const plugin = env.SOLANA_DEVNET_X402_PLUGIN_ID;
    if (!relayer || !plugin) throw new DomainError('SERVICE_UNAVAILABLE', 'Solana x402 facilitator unavailable');
    return { relayer, plugin };
  };

  app.get('/v1/solana/x402/supported', async (req, reply) => {
    pilot(req);
    const service = facilitator();
    const result = await service.relayer.x402(service.plugin, '/supported');
    return h.send(reply, result.status, result.body);
  });

  for (const operation of ['verify', 'settle'] as const) {
    app.post('/v1/solana/x402/' + operation, async (req, reply) => {
      pilot(req);
      const body = z.strictObject({
        x402Version: z.literal(2),
        paymentPayload: z.record(z.string(), z.unknown()),
        paymentRequirements: z.record(z.string(), z.unknown()),
      }).parse(req.body);
      const service = facilitator();
      const result = await service.relayer.x402(service.plugin, operation === 'verify' ? '/verify' : '/settle', body);
      return h.send(reply, result.status, result.body);
    });
  }

  app.get('/v1/solana/capabilities', async (req, reply) => {
    pilot(req);
    const plugin = env.SOLANA_DEVNET_X402_PLUGIN_ID;
    const advertised = relayer && plugin ? await relayer.x402(plugin, '/supported').catch(() => undefined) : undefined;
    const kinds = advertised?.status === 200 ? advertised.body?.kinds : undefined;
    const exact = Array.isArray(kinds) && kinds.some(k => k?.x402Version === 2 && k?.network === SOLANA_DEVNET && k?.scheme === 'exact');
    return h.send(reply, 200, {
      network: SOLANA_DEVNET, usdcMint: DEVNET_USDC,
      issuance: { configured: Boolean(rpc && sponsor && ctx.runtime.transactionsEnabled), href: prefix },
      ramp: { available: false, previewHref: '/v1/solana/ramp/preview' },
      x402: { available: exact, facilitatorAdvertisesExactV2: exact, supportedHref: '/v1/solana/x402/supported' },
    });
  });
}

function approvalMessage(id: string, transaction: string): Buffer {
  return Buffer.from(JSON.stringify(['tilcai.solana.devnet.issue.v1', id, transaction]), 'utf8');
}

function ed25519Key(address: string) {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([prefix, new PublicKey(address).toBuffer()]), format: 'der', type: 'spki' });
}
