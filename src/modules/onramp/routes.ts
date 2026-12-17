import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DomainError } from "../../shared/errors.ts";
import type { TenantId } from "../tenants/ports.ts";
import type { OnrampService } from "./service.ts";

/**
 * POST /v1/onramp/quotes, POST /v1/onramp/orders, GET /v1/onramp/orders/:id. The tenant is the authenticated caller's,
 * never anything in the body; authentication and the `payments` scope belong to the mounting server.
 */
export function registerOnrampRoutes(app: FastifyInstance, ctx: { onramp: OnrampService | null }, h: {
  tenantOf(req: FastifyRequest): TenantId;
  idemKey(req: FastifyRequest): string;
  send(reply: FastifyReply, status: number, body: unknown): FastifyReply;
}): void {
  const svc = () => {
    if (!ctx.onramp) throw new DomainError("SERVICE_UNAVAILABLE", "onramp is not enabled");
    return ctx.onramp;
  };
  app.post("/v1/onramp/quotes", async (req, reply) => h.send(reply, 201, { quote: await svc().createQuote(h.tenantOf(req), req.body) }));
  app.post("/v1/onramp/orders", async (req, reply) => {
    const body = req.body;
    // The header and the body must name the same key, as in the vault.
    if (!body || typeof body !== "object" || (body as { idempotencyKey?: unknown }).idempotencyKey !== h.idemKey(req)) throw new DomainError("INVALID_INPUT", "idempotency header/body mismatch");
    const r = await svc().createOrder(h.tenantOf(req), body);
    return h.send(reply, r.httpStatus, { ...r.view, replayed: r.replayed });
  });
  app.get<{ Params: { id: string } }>("/v1/onramp/orders/:id", async (req, reply) => h.send(reply, 200, svc().get(h.tenantOf(req), req.params.id)));
}
