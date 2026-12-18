/**
 * Dual-rail x402 v2 paywall — pay in USDC on **Base (EVM)** or **Solana**.
 * The client picks the rail; the 402 challenge advertises both.
 *
 * Flow:
 *   1. No `PAYMENT-SIGNATURE` header → 402 with the x402 v2 `PaymentRequired`
 *      object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body.
 *      Its `accepts` array holds one `exact` USDC requirement per enabled rail
 *      (CAIP-2 networks), and the route's schema rides along as the Bazaar
 *      discovery extension.
 *   2. `PAYMENT-SIGNATURE` present → decode it, match the accepted requirement,
 *      verify it with the x402 facilitator, then run the route handler.
 *   3. The payment is settled only if the handler answered below 400, so a bad
 *      query (400), an unknown offer (404) or an Amadeus outage (502) costs the
 *      buyer nothing. The receipt goes back in `PAYMENT-RESPONSE`.
 *   4. Anything else → 402 again with the reason. A rail whose address is
 *      missing or malformed, or that the facilitator cannot settle, is dropped
 *      from `accepts`, never a crash.
 *
 * The protocol details (headers, CAIP-2, asset addresses, the Solana fee payer,
 * the Bazaar extension) live in `./x402.ts`, built on the official `@x402/*`
 * packages, so any x402 v2 client (`@x402/fetch`, or a hand-rolled curl) works
 * against it.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";

/** Suite default receive addresses. Public receive addresses — safe to ship. */
export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO } from "./x402.js";

export const X402_VERSION = x402.X402_VERSION;

/** One paid route. Keys look like `"GET /search"` or `"GET /buy/:sku"`. */
export interface RouteSpec {
  /** Human price, e.g. `"$0.005"`. Converted to USDC atomic units (6 decimals). */
  price: string;
  /** Shown in the 402 challenge and in discovery listings. */
  description: string;
  mimeType?: string;
  /**
   * Route schema `{ input, output }`, published as the x402 v2 Bazaar discovery
   * extension (`extensions.bazaar`) in the 402.
   */
  outputSchema?: Record<string, unknown>;
  maxTimeoutSeconds?: number;
}

export type RoutePrices = Record<string, RouteSpec>;

export interface RailConfig {
  id: "evm" | "solana";
  /** CAIP-2 network id, e.g. `eip155:84532` or `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. */
  network: string;
  payTo: string;
  /** The facilitator that verifies and settles this rail (one for both rails). */
  facilitatorUrl: string;
}

const env = (key: string, fallback = ""): string => (process.env[key] ?? fallback).trim();

/**
 * The enabled rails from the environment. A rail with a missing or malformed
 * address is dropped with a warning — the service keeps selling over whatever
 * rail remains rather than failing to boot. Networks and the facilitator come
 * from `./x402.ts`: both rails default to testnets (Solana follows `NETWORK`),
 * and one facilitator settles both.
 */
export function buildRails(): RailConfig[] {
  const out: RailConfig[] = x402.configuredRailList().map((r) => ({
    id: r.rail,
    network: r.network,
    payTo: r.payTo,
    facilitatorUrl: x402.facilitatorUrl(),
  }));
  if (out.length === 0) {
    console.warn("[x402] No payment rails enabled — every paid route will answer 402 forever.");
  }
  if (x402.usingDefaultPayTo()) {
    console.log(
      "[x402] Using suite default payTo — set PAY_TO_ADDRESS / SOLANA_PAY_TO_ADDRESS to receive funds yourself.",
    );
  }
  return out;
}

/** `"GET /buy/:sku"` → a method + path matcher. */
function compile(key: string): { method: string; test: (path: string) => boolean } {
  const [rawMethod, rawPath = "/"] = key.trim().split(/\s+/);
  const source =
    "^" +
    rawPath
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/:[A-Za-z0-9_]+/g, "[^/]+")
      .replace(/\*/g, ".*") +
    "/?$";
  const re = new RegExp(source);
  return { method: rawMethod.toUpperCase(), test: (p) => re.test(p) };
}

/** Absolute URL of the resource being purchased — goes into the challenge. */
function resourceUrl(req: Request): string {
  const base = env("PUBLIC_BASE_URL") || `${req.protocol}://${req.get("host") ?? "localhost"}`;
  return `${base.replace(/\/$/, "")}${req.originalUrl.split("?")[0]}`;
}

/**
 * The paywall. Mount once with the whole route map; routes absent from the map
 * are free.
 *
 * ```ts
 * app.use(paywall({ "GET /search": { price: "$0.005", description: "Flight offers" } }));
 * ```
 *
 * `rails` limits the challenge to those rails and their `payTo` addresses
 * (default: every rail configured in the environment).
 */
export function paywall(
  routePrices: RoutePrices,
  rails: RailConfig[] = buildRails(),
): RequestHandler {
  const compiled = Object.entries(routePrices).map(([key, route]) => ({
    route,
    ...compile(key),
  }));
  const payTo: Partial<Record<RailConfig["id"], string>> = {};
  for (const r of rails) payTo[r.id] = r.payTo;

  return async function x402Paywall(req: Request, res: Response, next: NextFunction) {
    const match = compiled.find((c) => c.method === req.method.toUpperCase() && c.test(req.path));
    if (!match) return next(); // free route
    const { route } = match;
    // Let browser clients read the challenge and the receipt.
    res.setHeader("Access-Control-Expose-Headers", x402.X402_CORS.exposeHeaders.join(", "));

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = (
        await x402.buildAccepts({ price: route.price, payTo, maxTimeoutSeconds: route.maxTimeoutSeconds ?? 60 })
      ).filter((a) => rails.some((r) => r.network === a.network));
    } catch (err) {
      res.status(503).json({ error: "facilitator_unavailable", message: (err as Error).message });
      return;
    }
    if (accepts.length === 0) {
      res.status(503).json({ error: "no_payment_rail_configured" });
      return;
    }

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req),
      description: route.description,
      mimeType: route.mimeType ?? "application/json",
    };
    const extensions = x402.bazaarExtension(route.outputSchema);
    const challenge = async (error: string): Promise<void> =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    const payment = x402.readPayment(req);
    if (payment.status === "none") {
      return challenge("PAYMENT-SIGNATURE header required — pay in USDC on Base or Solana, your pick.");
    }
    if (payment.status === "invalid") return challenge(payment.error);

    const selected = x402.matchRequirement(accepts, payment.payload);
    if (!selected) {
      return challenge(
        `No accepted requirements match network "${payment.payload.accepted.network}" / scheme "${payment.payload.accepted.scheme}".`,
      );
    }

    try {
      const verification = await x402.verifyPayment(payment.payload, selected);
      if (!verification.isValid) {
        return challenge(`Payment invalid: ${verification.invalidReason ?? "unknown reason"}`);
      }
    } catch (err) {
      return challenge(`Facilitator error: ${(err as Error).message}`);
    }

    // Verified: run the route, settle only if it answered below 400.
    x402.settleOnSuccess(res, payment.payload, selected);
    return next();
  };
}

/** One line per rail, for the startup banner. */
export function describeRails(rails: RailConfig[]): string[] {
  return rails.map(
    (r) => `${r.id.padEnd(7)}${r.network.padEnd(40)}USDC → ${r.payTo}  via ${r.facilitatorUrl}`,
  );
}
