# Solana SCA qualification (experimental)

This private tool is the first executable part of SOL-02. It is not registered as a production
`AccountDeployer` or an HTTP route. The backend continues issuing on its existing networks.
Squads v4 remains a candidate, not an approved production account implementation.

## Reproduce locally

Keep the `tilcai-core` and `tilcai-infrastructure` checkouts as siblings. Core must include the
experimental Solana export from this change. From `tilcai-core`:

```sh
npm ci --ignore-scripts
npm run build
```

From this directory:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Dependencies are pinned in this tool's lockfile. The SDK boundary deliberately uses
`@sqds/multisig@2.1.4`, `@solana/web3.js@1.98.4`, and `@solana/spl-token@0.4.15`.
It does not replace the main backend's runtime dependencies or migrate the application to web3.js.
Native optional bigint bindings are not needed; the pure JS implementation passes the tests.

## Prepare issuance with public material

```sh
npm run prepare:account -- OWNER_PUBLIC_KEY CREATE_PUBLIC_KEY SPONSOR_PUBLIC_KEY MAX_CREATION_FEE_LAMPORTS
```

This reads only the public Solana Devnet RPC. It checks the genesis prefix, executable Squads
program, program configuration owner/discriminator and creation fee ceiling. It emits unsigned
legacy transaction bytes, blockhash/lastValidBlockHeight and required public signers. It neither
loads dotenv nor signs, submits, creates a funded account, or moves USDC/SOL.

All three keys must be distinct external Ed25519 public keys. The caller controls the fresh
creation key and supplies its signature outside this tool; it is not a member of the resulting SCA.
The fee ceiling covers Squads' creation fee only. Transaction fees and rent are additional and
are not estimated or authorized by this prototype. An expired transaction must be prepared again
and reviewed/signed again; preparation alone is not authorization to submit.

The output separates settings PDA, vault PDA/deposit authority, and native USDC ATA. Creation
uses one owner with all three Squads permissions, threshold 1, no config authority, no rent
collector and time lock 0. Sponsor/creation key receive no membership or authority over funds.
ATA creation is idempotent and targets the vault PDA rather than the sponsor.

`inspectIssuance` uses finalized account reads, checks Squads ownership/discriminator,
create key/bump, owner/members/threshold/configuration and the SPL token program, USDC mint,
vault authority, initialization/freeze/delegate/close-authority state. Existing valid settings need
only an ATA instruction; a structurally active account prepares no transaction. `ACTIVE` here
means the structural identity check passed, not that all product capabilities are qualified.

## Evidence and remaining gates

Fifteen offline tests cover preparation, identity attacks, relayer policies, unchanged messages,
external signatures, simulation failure, durable journaling, uncertain acknowledgments and reconciliation.
[Devnet read-only evidence](evidence/devnet-preparation.json) records successful preparation on
2026-11-27. [Finalized issuance evidence](evidence/devnet-issuance-1795759708225.json)
records SCA + native USDC ATA creation through SaulChoque/openzeppelin-relayer at
`2226ebc221afb398ecbf899943596bb881284efa`, with a second read-only reconciliation.
The disposable owner fixture is not a user wallet; no USDC transfer or wallet approval was tested.

Still required before registering a service provider:

- Durable tenant/externalRef/idempotency binding, creation-key custody/owner approval and
  persistence of signed submission before any retry. This standalone tool has no tenant store.
- Real wallet owner approval and transfer on Devnet with onchain evidence; transaction fee/rent
  estimation and ceilings, program version/upgrade authority and audit review.
- x402 `exact` payment from the actual SCA and compatible facilitator verification/settlement.
- CCTP burn/CPI from the SCA, attestation, receive and restart reconciliation.
- Enforceable grants, TTL and revocation through direct RPC. Squads v4 SpendingLimit lacks
  absolute session expiry and does not authorize arbitrary CCTP CPI.
- Recovery, sponsor quotas and policies, rampa BOB→USDC order/evidence/liquidity/payout.

The implementation cannot report SOL-02, SOL-05, x402, rampa or crosschain as complete.
See [the integration plan](https://www.notion.so/4252dc79a4258163b1c7d34e3f71a5b6).

## Sources

- [Squads creation instruction](https://github.com/Squads-Protocol/v4/blob/main/sdk/multisig/src/instructions/multisigCreateV2.ts)
- [Squads PDAs](https://github.com/Squads-Protocol/v4/blob/main/sdk/multisig/src/pda.ts)
- [Circle USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses)
- [x402 exact/SVM specification](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_svm.md)

## Submit through the fork

Set `RELAYER_API_KEY`, `SOLANA_RELAYER_ID` and optionally `RELAYER_URL` in the environment.
Never put credentials in command arguments or tracked files. Use HTTPS or a loopback SSH tunnel.
`npm run e2e:devnet -- --send-devnet` explicitly creates a disposable Devnet fixture. It generates
owner/creation keys in memory only; the sponsor key remains in the relayer. Do not fund the fixture
with real assets. Losing the disposable owner key makes it unsuitable for subsequent wallet tests.

The creation signer signs externally, the fork adds the sponsor signature without changing the
message, and read-only RPC simulation verifies signatures. The public signature/identity/blockhash
journal is fsynced before the relayer submission POST. No direct RPC broadcast fallback exists.
After an uncertain acknowledgment, use `npm run e2e:devnet -- --resume EVIDENCE_JSON` for read-only
reconciliation; do not issue a new transaction. The journal is a local qualification fixture, not
multi-tenant service persistence. ATA-only sponsorship stays preparation-only until separately qualified.

The fork's encoded REST contract uses legacy transactions; v0 is not accepted by the inspected
request validator. Remote Node 24.22.3 typecheck and all 15 tests passed. The image fixes OpenSSL
runtime library copying; original services/signers were preserved. See the repository documentation
for deployment evidence and remaining product gates.
