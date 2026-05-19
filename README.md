# Real Estate Listing Aggregator

A production-ready x402 API that returns Zillow listing data (search + property detail)
via USDC micropayments. Built for the [Proxies.sx Marketplace](https://agents.proxies.sx/marketplace/).

**Price:** $0.01 per request  
**Revenue:** ~$9/day per 1,000 daily requests (after ~$1/day proxy cost)

---

## Quick start

### Step 1 — Get a Solana wallet

1. Install [Phantom](https://phantom.app) (browser extension or mobile app) — it's free
2. Create a new wallet and copy your **Solana address** (looks like `6eUd...`)
3. That address is where users pay you USDC

### Step 2 — Get a proxy session

You need a mobile proxy to scrape Zillow without getting blocked. Two options:

**Option A (manual, easiest):**
1. Send exactly **$0.04 USDC** on Solana to wallet `6eUdVwsPArTxwVqEARYGCh4S2qwW2zCs7jSEDRpxydnv`
2. Copy your transaction hash from Phantom
3. Run:
   ```bash
   curl -H "Payment-Signature: YOUR_TX_HASH" \
     "https://api.proxies.sx/v1/x402/proxy?country=US&traffic=0.1"
   ```
4. You'll get back JSON with `host`, `username`, `password`, `httpPort` — paste those into your `.env`

**Option B (automatic):**
Set `PROXY_MODE=auto` in `.env` and add your `SERVICE_WALLET_PRIVATE_KEY`.
The service will auto-purchase proxy sessions as needed. Keep ~$1 USDC in the wallet.

### Step 3 — Configure and run

```bash
git clone <this-repo>
cd realestate-api
npm install
cp .env.example .env
# Edit .env — add SOLANA_WALLET and proxy credentials
npm start
```

### Step 4 — Test locally

```bash
# Should return HTTP 402 (payment required) — that means it's working!
curl http://localhost:3000/v1/x402/realestate/search?location=Austin+TX

# Full API info (no payment required)
curl http://localhost:3000/
```

---

## API endpoints

### `GET /v1/x402/realestate/search`

Search listings by location with optional filters.

**Parameters:**

| Param      | Required | Description                          |
|------------|----------|--------------------------------------|
| `location` | Yes      | City, zip, or address ("Austin TX")  |
| `beds`     | No       | Minimum bedrooms                     |
| `baths`    | No       | Minimum bathrooms                    |
| `minprice` | No       | Minimum price (USD)                  |
| `maxprice` | No       | Maximum price (USD)                  |
| `type`     | No       | `for_sale` / `for_rent` / `sold`     |
| `limit`    | No       | Max results (default: 20, max: 40)   |

**Example response:**
```json
{
  "ok": true,
  "count": 20,
  "location": "Austin TX",
  "listings": [
    {
      "zpid": "12345678",
      "address": "123 Main St",
      "city": "Austin",
      "state": "TX",
      "zip": "78701",
      "price": 450000,
      "beds": 3,
      "baths": 2,
      "sqft": 1800,
      "days_on_market": 5,
      "home_type": "SINGLE_FAMILY",
      "zestimate": 460000,
      "latitude": 30.2672,
      "longitude": -97.7431,
      "url": "https://www.zillow.com/homedetails/..."
    }
  ],
  "source": "zillow.com",
  "fetched_at": "2026-05-19T12:00:00.000Z"
}
```

### `GET /v1/x402/realestate/listing/:zpid`

Full detail for a single property by Zillow property ID.

Returns everything: price history, tax history, school ratings, photos, HOA fees, parking, HVAC, and more.

**Example:**
```bash
curl -H "Payment-Signature: <tx_hash>" \
  "https://your-api.com/v1/x402/realestate/listing/12345678"
```

---

## Payment flow (x402)

Every `/v1/x402/` endpoint follows the HTTP 402 payment protocol:

```
1. Client calls endpoint without payment header
   → HTTP 402 with price + wallet address

2. Client sends USDC on-chain:
   - Solana: ~400ms settlement, ~$0.0001 gas
   - Base:   ~2s settlement, ~$0.01 gas

3. Client retries with: Payment-Signature: <tx_hash>
   → HTTP 200 with JSON data
```

For AI agents, use the `@proxies-sx/x402-core` SDK — it handles the full 402 flow automatically.

---

## Deploy to Railway (recommended)

1. Push this repo to GitHub
2. Go to [railway.app](https://railway.app) → New Project → Deploy from GitHub
3. Add your environment variables in Railway's dashboard
4. Railway gives you a public URL — that's your API endpoint

**Cost:** Free tier (500 hours/month) is enough to start.

---

## Submit to the marketplace

Once deployed:

1. Test your endpoint returns proper 402 responses
2. Note your public URL (e.g. `https://realestate-api.up.railway.app`)
3. Contact the Proxies.sx team:
   - Telegram: [@sxproxies](https://t.me/sxproxies)
   - Email: agents@proxies.sx
4. They'll list it at `GET /v1/x402/realestate/search` in the marketplace

---

## Revenue projections

| Daily requests | Gross revenue | Proxy cost | Net profit |
|---------------|--------------|-----------|-----------|
| 100           | $1/day        | ~$0.10    | ~$0.90    |
| 1,000         | $10/day       | ~$1.00    | ~$9/day   |
| 10,000        | $100/day      | ~$10.00   | ~$90/day  |

To hit 1,000 req/day: share your endpoint on Reddit (r/datasets, r/webdev, r/realtechcommunity),
Indie Hackers, and ProductHunt. PropTech developers actively search for this.

---

## File structure

```
realestate-api/
├── src/
│   ├── index.js          # Hono server + routes
│   ├── proxy.js          # Proxy session manager
│   └── scrapers/
│       └── zillow.js     # Zillow search + listing detail scraper
├── .env.example          # Environment variable template
├── package.json
└── README.md
```
