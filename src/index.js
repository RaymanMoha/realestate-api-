import 'dotenv/config'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { x402paywall } from './x402.js'
import { searchZillow, getZillowListing } from './scrapers/zillow.js'
import { getProxy } from './proxy.js'

const app = new Hono()

const PORT = process.env.PORT || 3000

// ─── Wallet config ────────────────────────────────────────────────────────────
// Set SOLANA_WALLET and/or BASE_WALLET in your .env file
const SOLANA_WALLET = (process.env.SOLANA_WALLET || '')
  .replace('YOUR_SOLANA_WALLET_ADDRESS_HERE', '').trim() || undefined
const BASE_WALLET = (process.env.BASE_WALLET || '')
  .replace('YOUR_BASE_WALLET_ADDRESS_HERE', '').trim() || undefined

if (!SOLANA_WALLET && !BASE_WALLET) {
  console.warn('[warn] No SOLANA_WALLET or BASE_WALLET set — payments will fail')
}

// ─── x402 middleware: $0.01 per request ──────────────────────────────────────
const paywall = x402paywall({
  amountUSDC:       0.01,
  solanaRecipient:  SOLANA_WALLET  || undefined,
  baseRecipient:    BASE_WALLET    || undefined,
  solanaRpc:        process.env.SOLANA_RPC,
  baseRpc:          process.env.BASE_RPC,
})

// ─── Public routes ────────────────────────────────────────────────────────────

app.get('/', (c) => c.json({
  service: 'Real Estate Listing Aggregator',
  version: '1.0.0',
  description: 'Zillow listings via x402 USDC micropayments',
  docs: 'https://agents.proxies.sx/marketplace/',
  endpoints: [
    {
      method: 'GET',
      path: '/v1/x402/realestate/search',
      price: '$0.01',
      params: {
        location: 'required — city, zip, or address (e.g. "Austin TX")',
        beds:     'optional — minimum bedrooms',
        baths:    'optional — minimum bathrooms',
        minprice: 'optional — minimum price in USD',
        maxprice: 'optional — maximum price in USD',
        type:     'optional — for_sale | for_rent | sold (default: for_sale)',
        limit:    'optional — max results (default: 20, max: 40)',
      },
    },
    {
      method: 'GET',
      path: '/v1/x402/realestate/listing/:zpid',
      price: '$0.01',
      params: {
        zpid: 'required — Zillow property ID from search results',
      },
    },
  ],
  payment: {
    networks: ['solana', 'base'],
    solana_wallet: SOLANA_WALLET || 'NOT_CONFIGURED',
    base_wallet:   BASE_WALLET   || 'NOT_CONFIGURED',
    flow: [
      '1. Call any /v1/x402/ endpoint without a Payment-Signature header',
      '2. Receive HTTP 402 with price + wallet address',
      '3. Send exact USDC amount on-chain',
      '4. Retry with Payment-Signature: <tx_hash> header',
      '5. Receive 200 OK with JSON data',
    ],
  },
}))

app.get('/health', (c) => c.json({ status: 'ok', ts: Date.now() }))

// ─── Paywalled routes ─────────────────────────────────────────────────────────

// Search listings
app.get('/v1/x402/realestate/search', paywall, async (c) => {
  const location = c.req.query('location')
  if (!location) {
    return c.json({ error: 'location parameter is required' }, 400)
  }

  const params = {
    location,
    beds:     c.req.query('beds')     ? parseInt(c.req.query('beds'))     : undefined,
    baths:    c.req.query('baths')    ? parseInt(c.req.query('baths'))    : undefined,
    minprice: c.req.query('minprice') ? parseInt(c.req.query('minprice')) : undefined,
    maxprice: c.req.query('maxprice') ? parseInt(c.req.query('maxprice')) : undefined,
    type:     c.req.query('type')     || 'for_sale',
    limit:    c.req.query('limit')    ? Math.min(parseInt(c.req.query('limit')), 40) : 20,
  }

  try {
    const proxy = await getProxy()
    const listings = await searchZillow({ ...params, proxy })
    return c.json({
      ok: true,
      count: listings.length,
      location,
      listings,
      source: 'zillow.com',
      fetched_at: new Date().toISOString(),
    })
  } catch (err) {
    console.error('[search error]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

// Single listing detail
app.get('/v1/x402/realestate/listing/:zpid', paywall, async (c) => {
  const zpid = c.req.param('zpid')
  if (!zpid || !/^\d+$/.test(zpid)) {
    return c.json({ error: 'zpid must be a numeric Zillow property ID' }, 400)
  }

  try {
    const proxy = await getProxy()
    const listing = await getZillowListing(zpid, proxy)
    return c.json({
      ok: true,
      listing,
      source: 'zillow.com',
      fetched_at: new Date().toISOString(),
    })
  } catch (err) {
    console.error('[listing error]', err.message)
    return c.json({ error: err.message }, 500)
  }
})

// ─── Start ────────────────────────────────────────────────────────────────────

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`\n🏠 Real Estate API running on http://localhost:${PORT}`)
  console.log(`   Solana wallet : ${SOLANA_WALLET || 'NOT SET'}`)
  console.log(`   Base wallet   : ${BASE_WALLET   || 'NOT SET'}`)
  console.log(`\n   Search  → GET /v1/x402/realestate/search?location=Austin+TX`)
  console.log(`   Listing → GET /v1/x402/realestate/listing/:zpid\n`)
})
