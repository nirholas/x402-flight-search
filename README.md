# x402-flight-search

x402-flight-search is a self-hosted Express service that sells flight offers, re-priced fares and fare-drop checks over HTTP, charging AI agents a fraction of a cent in USDC per call on Solana or Base through the x402 protocol, with live Amadeus data when you add keys and labelled fixtures when you do not.

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

```bash
git clone https://github.com/nirholas/x402-flight-search
cd x402-flight-search && npm install
cp .env.example .env
npm run dev                     # http://localhost:4022
```

Requires Node `^22.20.0 || >=24.5.0`. No API key is needed to run it. Without Amadeus credentials every response is generated fixture data labelled `"source": "fixture"`; see [Live data or fixtures](#live-data-or-fixtures).

See the payment quote (no wallet needed):

```bash
curl -s "http://localhost:4022/search?origin=JFK&destination=LAX&date=2026-09-15" \
  | jq '.accepts[] | {network, payTo, amount}'
```

```json
{ "network": "eip155:84532", "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402", "amount": "5000" }
{ "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW", "amount": "5000" }
```

The same quote is in the base64 `PAYMENT-REQUIRED` header (x402 v2). Networks are CAIP-2 ids: Base Sepolia and Solana Devnet.

Pay for real (a Base Sepolia wallet with test USDC from [faucet.circle.com](https://faucet.circle.com)):

```bash
export PRIVATE_KEY=0x...
npm run client      # search, then price the first offer, then a fare check
```

## Which network is live

Every 402 lists both rails and the client picks one. Both default to testnets:

| Rail | Default network | Switch with |
| --- | --- | --- |
| Base | Base Sepolia `eip155:84532` (test USDC) | `NETWORK=base` for Base mainnet `eip155:8453`; `PAY_TO_ADDRESS` |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (follows `NETWORK`) | `NETWORK=base` or `SOLANA_NETWORK=mainnet-beta` for Solana mainnet; `SOLANA_PAY_TO_ADDRESS` |

One facilitator settles both rails (`FACILITATOR_URL`): unset, `https://x402.org/facilitator` on testnets (Base Sepolia and Solana Devnet only) and `https://facilitator.payai.network` on mainnet. At startup the server reads the facilitator's `/supported` list and leaves out any rail it cannot settle.

`.env.example` pre-fills the x402 Suite's public receive addresses so the demo boots with zero setup. Set both `*_PAY_TO_ADDRESS` variables to receive funds yourself before moving to mainnet.

On Solana the facilitator's fee payer pays the SOL network fee, advertised as `extra.feePayer` in the 402 and read from the facilitator's `/supported` list. Payers need only USDC.

## API

| Route | Price | What you get back |
| --- | --- | --- |
| `GET /search?origin=&destination=&date=` | $0.005 | Offers for one route and date: carriers, segments, cabin, seats left, total fare. Optional `adults` (1-9), `max` (1-20). |
| `GET /price/:offerId` | $0.003 | The offer re-priced against the carrier, with `confirmed` and a `priceGuarantee` note. |
| `GET /check?origin=&destination=&date=&previousPrice=` | $0.002 | The cheapest current fare and the delta against the `previousPrice` you pass (`dropped`, `rose`, `unchanged`, or `no-cursor`). |
| `GET /health` | free | Service status, the data `source`, and the active networks. |
| `GET /airports` | free | A few IATA codes the fixtures cover well. |
| `GET /.well-known/x402` | free | Machine-readable price sheet. |
| `GET /skill.md` | free | Agent-facing instructions. |

A search followed by a confirmation is $0.008. Fare watching has no server-side state: you call `/check` on your own schedule and pay $0.002 per look. Details: [docs/api.md](docs/api.md).

**A failed request is not charged.** The paywall verifies the payment, runs the route handler, and settles the USDC only if the handler answered below 400. A bad IATA code or malformed date (400), an unknown offer id (404) or an Amadeus failure (502) comes back without a `PAYMENT-RESPONSE` and the signed payment is never submitted.

## How a paid call flows

1. `GET /search` with no payment returns **402** with the x402 v2 `PaymentRequired` object in the `PAYMENT-REQUIRED` header (base64) and as the body: an `accepts[]` array with one entry per rail (scheme `exact`, CAIP-2 `network`, USDC `asset`, `amount` in atomic units, `payTo`, `maxTimeoutSeconds: 60`), a `resource` object, and the route's input/output schema in `extensions.bazaar`.
2. The client signs for one rail: an EIP-3009 USDC authorization on Base, or an SPL USDC transfer on Solana.
3. It retries with `PAYMENT-SIGNATURE: <base64 payload>`. A v1 `X-PAYMENT` header gets a 402 asking for the upgrade.
4. The server verifies the payment with the facilitator, runs the route, and settles only if the route answered below 400; then it answers **200** with the result. The receipt (the facilitator's `SettleResponse`: `success`, `transaction`, `network`, `payer`) is in the `PAYMENT-RESPONSE` header.

A rail whose pay-to address is missing or malformed is dropped from `accepts` with a warning, and the other keeps working.

## Live data or fixtures

| Env | Effect |
| --- | --- |
| `AMADEUS_CLIENT_ID` and `AMADEUS_CLIENT_SECRET` | Live Amadeus Self-Service API. Responses carry `"source": "amadeus"`. |
| (unset, the default) | Deterministic generated fixtures. Responses carry `"source": "fixture"`. They are not real fares. |
| `AMADEUS_HOST` | `https://test.api.amadeus.com` (free sandbox, default) or `https://api.amadeus.com`. |

Free sandbox keys are at [developers.amadeus.com](https://developers.amadeus.com). The default host is the Amadeus test environment; switch `AMADEUS_HOST` once you have production credentials.

Live `/price` has one constraint: Amadeus needs the original offer object to re-price, so live `am-...` offer ids are kept in a 500-entry in-memory cache and only work against the process that produced them (and not after a restart). Fixture `fx-...` ids encode their own query and never expire. `/check` runs a search for up to 5 offers and reports the cheapest, so one `/check` is one upstream search.

## FAQ

### What is x402-flight-search?
A TypeScript Express service (Apache-2.0) with three paid routes, `/search`, `/price/:offerId` and `/check`, that wrap the Amadeus Self-Service flight offers and pricing APIs and charge per call over x402. It is a template you run yourself, not a hosted API.

### Can an AI agent pay for a flight search without an account or API key?
Yes. The caller needs a wallet with USDC on Solana or Base and an x402 v2 client such as `@x402/fetch`. It sends the request, receives the 402 quote, signs a payment and retries. No account, subscription or key is issued by this service.

### Does it return real flight prices?
Only if you configure `AMADEUS_CLIENT_ID` and `AMADEUS_CLIENT_SECRET`. Without them it serves deterministic fixtures labelled `"source": "fixture"`, which are not real fares. Every response and `/health` carry `source`, so a caller can tell.

### Can I book a flight with it?
No. It searches, re-prices and compares fares. There is no booking, ticketing or payment-to-airline route.

### How much does it cost per call?
$0.005 for `/search`, $0.003 for `/price/:offerId`, $0.002 for `/check`, in USDC. These are constants in `src/server.ts`.

### Which chains does it use, and is it testnet by default?
USDC on Solana and on Base. Both default to testnets (Base Sepolia and Solana Devnet), so an unmodified demo takes test USDC only. `NETWORK=base` moves both rails to mainnet. See [Which network is live](#which-network-is-live).

### Am I charged if the request is invalid or the search fails?
No. The payment is verified first and settled only after the route answers below 400, so a 400, 404 or 502 costs nothing.

### How does fare watching work?
There are no server-side watches. Call `/check` with the same route and date and the last price you saw in `previousPrice`; it returns the current cheapest fare, the absolute and percentage change, and a verdict. You run the loop and pay per look.

### Are there tests?
No test suite ships in this repository. `npm run build` runs `tsc`, `npm run schemas` regenerates `src/schemas.ts` from `public/openapi.json`, and `npm run client` exercises the paid flow against a running server.

## For AI agents

- **[skill.md](skill.md)**: agent-readable instructions for every endpoint, plus budgeting notes.
- **[/.well-known/x402](public/.well-known/x402)**: machine-readable price sheet with both rails and input/output schemas, also served by the running app.
- **[openapi.json](openapi.json)**: OpenAPI description of the routes.
- **[examples/mcp-tool.md](examples/mcp-tool.md)**: expose the service as MCP tools for Claude.
- **[examples/agent-client.ts](examples/agent-client.ts)**: search, price and fare-check flow with `@x402/fetch`.
- **[docs/agents.md](docs/agents.md)**: discovery, both payment rails, and what each artifact contains.

## Docs

Site: **https://nirholas.github.io/x402-flight-search/**, with a [tutorial](docs/tutorial.md), an [API reference](docs/api.md) and a page [for agents](docs/agents.md).

Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

## Support

Questions, bugs, or listing requests: **nichxbt@gmail.com**

## License

[Apache-2.0](LICENSE)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-flight-search&type=Date)](https://www.star-history.com/#nirholas/x402-flight-search&Date)

<!-- three.ws:growth -->
## Support the project

If x402-flight-search saves you time, **[star it on GitHub](https://github.com/nirholas/x402-flight-search)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-flight-search%3A%20Pay-per-query%20flight%20search%20over%20the%20Amadeus%20API%3A%20offers%2C%20live%20pricing%2C%20and%20fare-drop%20checks%20for&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-flight-search) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-flight-search%3A%20Pay-per-query%20flight%20search%20over%20the%20Amadeus%20API%3A%20offers%2C%20live%20pricing%2C%20and%20fare-drop%20checks%20for%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-flight-search) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-flight-search) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-flight-search&t=x402-flight-search%3A%20Pay-per-query%20flight%20search%20over%20the%20Amadeus%20API%3A%20offers%2C%20live%20pricing%2C%20and%20fare-drop%20checks%20for) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-flight-search&title=x402-flight-search%3A%20Pay-per-query%20flight%20search%20over%20the%20Amadeus%20API%3A%20offers%2C%20live%20pricing%2C%20and%20fare-drop%20checks%20for)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-flight-search` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-flight-search/issues) or [start a discussion](https://github.com/nirholas/x402-flight-search/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-flight-search)](https://github.com/nirholas/x402-flight-search/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
