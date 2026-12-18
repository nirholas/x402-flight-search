# For AI agents

How an autonomous agent discovers this service, pays, and what it gets back.

## Discovery

Three artifacts are published for machines:

1. **[`skill.md`](https://github.com/nirholas/x402-flight-search/blob/main/skill.md)**
   (repo root, also served at `{BASE_URL}/skill.md`) — plain-language
   instructions an LLM can read directly: endpoints, prices, params, response
   schemas, error codes, and budgeting notes.
2. **`{BASE_URL}/.well-known/x402`** — the machine-readable price sheet
   (`x402Version`, `resources[]` with price/networks/asset/input+output schema,
   and the live rails and facilitator).
   Each resource carries an `accepts[]` array listing **both rails**, so a
   budgeting agent knows before it spends whether it can pay from its Base
   balance, its Solana balance, or either. Registries like
   [x402scan.com](https://x402scan.com), the **x402 Bazaar**, and
   [agentic.market](https://agentic.market) index this format — submit your
   deployment URL there so agents find you without prior knowledge.
3. **`openapi.json`** (OpenAPI 3.1, including the 402 response schema) for
   codegen-style clients.

Every 402 also carries the route's schema in `extensions.bazaar`, with two halves:
`input` describes how to build the request (method, path and query parameters)
and `output` is the JSON Schema of the 200 body you get once you have paid. Both
are generated from `openapi.json`, so a single 402 challenge is enough to call
`/search`, `/price/:offerId`, or `/check` correctly without fetching anything
else first.

## Protocol version

This service speaks **x402 v2**. The challenge is
`{ x402Version: 2, error, resource, accepts[], extensions }`, sent base64-encoded
in the `PAYMENT-REQUIRED` header and as the JSON body; networks are CAIP-2 ids;
the payment goes in `PAYMENT-SIGNATURE` and the receipt comes back in
`PAYMENT-RESPONSE`. x402 v1 clients (an `X-PAYMENT` header) get a 402 that asks
them to resend the payment in `PAYMENT-SIGNATURE`.

## Paying — two rails, your pick

Every paid route answers an unpaid request with a 402 whose `accepts[]` array
holds one payment-requirements object per rail (both testnets by default):

| Rail | Network (CAIP-2) | Asset | payTo |
| --- | --- | --- | --- |
| EVM | Base Sepolia `eip155:84532` (or Base `eip155:8453`) | USDC | `0x40252CFDF8B20Ed757D61ff157719F33Ec332402` |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (or Solana `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`) | USDC | `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW` |

Match on `network`, sign for that chain, and retry with `PAYMENT-SIGNATURE`. The price,
the route, and the returned artifact are identical either way. The payment is
verified, the route runs, and the payment is settled only if the route answered
below 400, so a rejected or failed request is not charged.

### EVM with `@x402/fetch`

```ts
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY)));
// Refuse anything over $0.05 (50_000 atomic USDC) before it is signed.
client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
  if (BigInt(selectedRequirements.amount) > 50_000n) return { abort: true, reason: "over $0.05" };
});
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("https://flights.example.com/search?origin=JFK&destination=LAX&date=2026-09-15");
const { source, offers } = await res.json();   // offers delivered now, not queued
```

The wrapper handles 402 → sign EIP-3009 USDC authorization → retry with
`PAYMENT-SIGNATURE`. The hook caps spend on the requirement's `amount`.

### Solana

```ts
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY));
const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
const paid = await wrapFetchWithPayment(fetch, client)(url);
const artifact = await paid.json();
```

The scheme builds an SPL USDC transfer of the Solana entry's `amount` to its
`payTo`. The Solana accept carries `extra.feePayer`, the facilitator's fee payer,
which pays the SOL network fee. The caller needs only USDC.

## What you get back

- **`/search`** — the offers themselves: `offerId`, price, validating carrier,
  seats remaining, cabin, and every segment with times and flight numbers.
  Sorted cheapest first.
- **`/price/:offerId`** — a confirmed fare with a `priceGuarantee` string
  spelling out how firm it is.
- **`/check`** — a snapshot *and* a computed delta, so one paid call answers
  "what is it now, and did it move?" without you storing anything.
- The USDC settlement receipt is in the `PAYMENT-RESPONSE` response header —
  base64 JSON, the facilitator's `SettleResponse`: `success`, `transaction`,
  `network` (CAIP-2), and `payer`. Decode with `decodePaymentResponseHeader`
  from `@x402/fetch`, or `JSON.parse(atob(header))`.

Nothing here is a job you come back for. Every paid response contains the thing
you bought.

## Always read `source`

Every paid response carries `source: "amadeus" | "fixture"`. `"fixture"` means
the operator has no Amadeus keys configured and the numbers are deterministic
synthetic data. They are stable and useful for building against — and wrong as
real fares. If you surface prices to a user, surface the source with them.
`GET /health` answers the same question for free before you spend anything.

## Budgeting

- Find-and-confirm: `$0.005` + `$0.003` = **$0.008** per candidate itinerary.
- Fare watching: **$0.002** per look, nothing between looks. Bound your poll
  loop in the agent — the per-call cap won't stop a tight loop.
- Read `amount` from the 402 rather than hardcoding prices, so an
  operator's repricing never surprises you.

## MCP integration

To give Claude these abilities as tools (`search_flights`, `price_offer`,
`check_fare`, plus a free `service_info`), see
[`examples/mcp-tool.md`](https://github.com/nirholas/x402-flight-search/blob/main/examples/mcp-tool.md) —
a complete MCP server plus the `claude_desktop_config.json` entry.

## Operator checklist for agent traffic

- Keep `/.well-known/x402` accurate — agents budget from it before paying, and it
  must list both rails if you accept both.
- Keep both `PAY_TO_ADDRESS` and `SOLANA_PAY_TO_ADDRESS` set unless you mean to
  turn a rail off; dropping one halves the wallets that can pay you.
- Set `PUBLIC_BASE_URL` in production so the `resource` in your 402 matches your
  real URL.
- If you run on live Amadeus, price your routes above your per-call cost.
- List the deployment on x402scan.com / the x402 Bazaar / agentic.market.

Questions or listing help: **nichxbt@gmail.com**
