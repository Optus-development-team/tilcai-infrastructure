import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { FxService } from "./service.ts";

const request = z.strictObject({ amount: z.string().max(24), from: z.enum(["BOB", "USDC"]), to: z.enum(["BOB", "USDC"]) });
export function registerFxRoutes(app: FastifyInstance, fx: FxService, environment: string): void {
  app.get("/v1/fx/rates", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    return { schema: "tilcai-fx-v1", environment, base: "USDC", quote: "BOB", rates: await fx.rates() };
  });
  app.post("/v1/fx/quotes", async (req, reply) => {
    const body = request.parse(req.body);
    reply.header("cache-control", "no-store");
    return { schema: "tilcai-fx-v1", environment, quote: await fx.quote(body.amount, body.from, body.to) };
  });
}
