/**
 * Agent client example: search flights, confirm a price, and run a fare-watch
 * poll — paying per query with x402.
 *
 * This service is dual-rail: every 402 quotes USDC on **Base** and on **Solana**,
 * and the client picks. `@x402/fetch` (x402 v2) pays the EVM rail here, because
 * only the EVM scheme is registered; the commented section at the bottom shows
 * the Solana form, and examples/curl.md has the raw wire format for both.
 *
 * Usage:
 *   export PRIVATE_KEY=0x…                  # testnet wallet with Base Sepolia USDC
 *   export BASE_URL=http://localhost:4022   # optional
 *   npm run client
 *
 * Free testnet USDC on Base Sepolia: https://faucet.circle.com
 */
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4022";
const pk = process.env.PRIVATE_KEY;
if (!pk) {
  console.error(
    "Set PRIVATE_KEY to a funded Base Sepolia wallet key (free USDC: https://faucet.circle.com)",
  );
  process.exit(1);
}

const account = privateKeyToAccount(pk as `0x${string}`);
const client = new x402Client().register("eip155:*", new ExactEvmScheme(account));
// Cap spend at 100000 atomic USDC units = $0.10 per call: the hook runs before
// every payment is signed, and returning abort stops the payment.
const MAX_ATOMIC_PER_CALL = 100_000n;
client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
  if (BigInt(selectedRequirements.amount) > MAX_ATOMIC_PER_CALL) {
    return { abort: true, reason: `price ${selectedRequirements.amount} exceeds the $0.10 per-call cap` };
  }
});
const payFetch = wrapFetchWithPayment(fetch, client);

// 1. Free: which data source is this deployment on?
const health = await (await fetch(`${BASE_URL}/health`)).json();
console.log(`Service: ${health.service}  data source: ${health.source}  rails: ${health.rails}`);
if (health.source === "fixture") {
  console.log("(fixtures — set AMADEUS_CLIENT_ID/SECRET on the server for live fares)");
}

// 2. Free: inspect the unpaid 402 to see both rails and the exact price.
const route = "origin=JFK&destination=LAX&date=2026-09-15&max=3";
const unpaid = await fetch(`${BASE_URL}/search?${route}`);
const challenge = unpaid.headers.get("PAYMENT-REQUIRED");
console.log("\n402 quote — accepted rails:");
for (const a of challenge ? decodePaymentRequiredHeader(challenge).accepts : []) {
  console.log(`  ${a.network.padEnd(40)} ${a.amount.padStart(8)} atomic USDC → ${a.payTo}`);
}

// 3. Paid ($0.005): search.
console.log("\nSearching JFK → LAX …");
const searchRes = await payFetch(`${BASE_URL}/search?${route}`);
if (!searchRes.ok) {
  console.error(`Search failed: ${searchRes.status}`, await searchRes.text());
  process.exit(1);
}
const search = await searchRes.json();
console.log(`Source: ${search.source}  offers: ${search.offers.length}`);
for (const o of search.offers) {
  const seg = o.segments[0];
  console.log(
    `  ${o.offerId.padEnd(30)} ${(o.price.total + " " + o.price.currency).padStart(11)}  ` +
      `${o.validatingCarrier} ${seg.flightNumber}  ${o.segments.length} segment(s)`,
  );
}

const receipt = searchRes.headers.get("PAYMENT-RESPONSE");
if (receipt) {
  console.log("\nPAYMENT-RESPONSE (settlement receipt):");
  console.log(JSON.stringify(decodePaymentResponseHeader(receipt), null, 2));
}

// 4. Paid ($0.003): confirm the price of the cheapest offer.
const cheapest = search.offers[0];
console.log(`\nConfirming price for ${cheapest.offerId} …`);
const priced = await (await payFetch(`${BASE_URL}/price/${cheapest.offerId}`)).json();
console.log(`Confirmed ${priced.offer.price.total} ${priced.offer.price.currency}`);
console.log(`  ${priced.priceGuarantee}`);

// 5. Paid ($0.002): one fare-watch poll, using the price we just saw as the cursor.
//    Repeat this call on your own schedule — each poll is a fresh snapshot plus
//    the delta. Nothing accrues on the server between calls.
console.log("\nFare check against our last observed price …");
const check = await (
  await payFetch(`${BASE_URL}/check?${route}&previousPrice=${cheapest.price.total}`)
).json();
console.log(
  `  now ${check.snapshot.lowestTotal} ${check.snapshot.currency} on ${check.snapshot.carrier} — ` +
    `${check.delta.verdict}` +
    (check.delta.change === null ? "" : ` (${check.delta.change >= 0 ? "+" : ""}${check.delta.change}, ${check.delta.changePct}%)`),
);

console.log("\nTotal spent this run: $0.010 (search $0.005 + price $0.003 + check $0.002)");

// ————— Paying on the Solana rail instead —————
//
// Same routes, same prices, same artifacts — only the signer differs. The 402
// also carries a Solana entry, for example on devnet:
//
//   { "scheme": "exact", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
//     "amount": "5000", "asset": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
//     "payTo": "<operator's Solana address>", "extra": { "feePayer": "<the facilitator's fee payer>" } }
//
// Register the official SVM scheme next to (or instead of) the EVM one; the
// client picks whichever rail it has a signer for. The facilitator's fee payer
// covers the SOL network fee, so the wallet needs USDC only.
//
//   import { ExactSvmScheme } from "@x402/svm/exact/client";
//   import { createKeyPairSignerFromBytes } from "@solana/kit";
//   import { base58 } from "@scure/base";
//
//   const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY!));
//   const solClient = new x402Client().register("solana:*", new ExactSvmScheme(signer));
//   const res = await wrapFetchWithPayment(fetch, solClient)(`${BASE_URL}/search?${route}`);
//   const offers = await res.json();   // identical shape to the EVM path
