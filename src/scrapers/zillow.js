/**
 * Zillow scraper
 *
 * Uses Zillow's internal JSON API (the same endpoint their own frontend calls).
 * Routed through a real 4G/5G mobile proxy so it looks like a genuine iPhone request.
 *
 * Zillow embeds rich listing data in two ways:
 *   1. GetSearchPageState.htm  — JSON search results (used here for search)
 *   2. /homedetails/<address>/<zpid>_zpid/ — HTML page with __NEXT_DATA__ JSON (used for detail)
 */

import { HttpsProxyAgent } from 'https-proxy-agent'

// Realistic iPhone 15 Pro user-agent
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'

const BASE_HEADERS = {
  'User-Agent':      MOBILE_UA,
  'Accept':          'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Referer':         'https://www.zillow.com/',
  'Origin':          'https://www.zillow.com',
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function buildFetchOptions(proxy) {
  const opts = { headers: { ...BASE_HEADERS } }
  if (proxy?.host) {
    const proxyUrl = `http://${proxy.username}:${proxy.password}@${proxy.host}:${proxy.httpPort}`
    opts.agent = new HttpsProxyAgent(proxyUrl)
  }
  return opts
}

function safeJson(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status} from Zillow`)
  return res.json()
}

function formatPrice(raw) {
  if (!raw) return null
  // Zillow returns prices like "$450,000" or 450000
  if (typeof raw === 'number') return raw
  return parseInt(raw.replace(/[^0-9]/g, '')) || null
}

function normalizeListingType(type) {
  const map = {
    for_sale: 'fsbo',
    for_rent: 'for_rent',
    sold:     'recently_sold',
  }
  return map[type] || 'fsbo'
}

// ─── Search ───────────────────────────────────────────────────────────────────

export async function searchZillow({ location, beds, baths, minprice, maxprice, type = 'for_sale', limit = 20, proxy }) {
  // Build Zillow's filterState object
  const filterState = {
    sortSelection: { value: 'days' },  // newest first
    isAllHomes: { value: true },
  }

  if (beds)     filterState.beds     = { min: beds }
  if (baths)    filterState.baths    = { min: baths }
  if (minprice) filterState.price    = { ...(filterState.price || {}), min: minprice }
  if (maxprice) filterState.price    = { ...(filterState.price || {}), max: maxprice }

  if (type === 'for_rent') {
    filterState.isForRent  = { value: true }
    filterState.isForSale  = { value: false }
    filterState.isAuction  = { value: false }
    filterState.isMakeMeMove = { value: false }
    filterState.isNewConstruction = { value: false }
    filterState.isComingSoon = { value: false }
  } else if (type === 'sold') {
    filterState.isRecentlySold = { value: true }
    filterState.isForSale      = { value: false }
    filterState.isForRent      = { value: false }
    filterState.isAuction      = { value: false }
    filterState.isMakeMeMove   = { value: false }
  }

  const searchQueryState = {
    pagination:        { currentPage: 1 },
    usersSearchTerm:   location,
    filterState,
    isListVisible:     true,
    isMapVisible:      false,
  }

  const wants = JSON.stringify({
    cat1: ['listResults', 'mapResults'],
    cat2: ['total'],
  })

  const url =
    `https://www.zillow.com/search/GetSearchPageState.htm` +
    `?searchQueryState=${encodeURIComponent(JSON.stringify(searchQueryState))}` +
    `&wants=${encodeURIComponent(wants)}` +
    `&requestId=${Date.now()}`

  const opts = buildFetchOptions(proxy)
  const res  = await fetch(url, opts)
  const data = await safeJson(res)

  const raw = data?.cat1?.searchResults?.listResults || []

  return raw.slice(0, limit).map(r => ({
    zpid:          r.zpid?.toString()  || null,
    address:       r.address           || null,
    city:          r.addressCity       || null,
    state:         r.addressState      || null,
    zip:           r.addressZipcode    || null,
    price:         formatPrice(r.price) || r.unformattedPrice || null,
    price_display: r.price             || null,
    beds:          r.beds              ?? null,
    baths:         r.baths             ?? null,
    sqft:          r.area              ?? null,
    lot_sqft:      r.lotAreaValue      ?? null,
    days_on_market: r.daysOnMarket     ?? null,
    home_type:     r.homeType          || null,
    status:        r.statusType        || null,
    zestimate:     r.zestimate         ?? null,
    rent_zestimate: r.rentZestimate    ?? null,
    latitude:      r.latLong?.latitude  ?? null,
    longitude:     r.latLong?.longitude ?? null,
    thumbnail:     r.imgSrc            || null,
    url:           r.detailUrl
                     ? `https://www.zillow.com${r.detailUrl}`
                     : null,
    has_open_house: r.open_house_info?.open_house_count > 0,
  })).filter(r => r.zpid)
}

// ─── Listing detail ───────────────────────────────────────────────────────────

export async function getZillowListing(zpid, proxy) {
  // Zillow's property API endpoint (used by their own app)
  const url =
    `https://www.zillow.com/graphql/?zpid=${zpid}` +
    `&contactFormRenderParameter=&queryId=d9d9dac3ed4aa3b9abfd5ba75b5c1779&operationName=ForSaleShopperPlatformFullRenderQuery`

  // Fallback: scrape HTML page and extract __NEXT_DATA__
  const htmlUrl = `https://www.zillow.com/homedetails/x/${zpid}_zpid/`

  const opts = buildFetchOptions(proxy)

  // Try the GraphQL endpoint first (faster, structured)
  try {
    const gqlRes = await fetch(url, {
      ...opts,
      method: 'GET',
      headers: {
        ...opts.headers,
        'Content-Type': 'application/json',
      },
    })

    if (gqlRes.ok) {
      const gql = await gqlRes.json()
      const p   = gql?.data?.property
      if (p) return normalizeDetail(p)
    }
  } catch (_) {
    // Fall through to HTML scrape
  }

  // Fallback: scrape HTML and extract __NEXT_DATA__
  const htmlRes = await fetch(htmlUrl, opts)
  if (!htmlRes.ok) throw new Error(`Could not fetch listing ${zpid} — HTTP ${htmlRes.status}`)

  const html  = await htmlRes.text()
  const match = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!match) throw new Error(`Could not extract data from Zillow page for zpid ${zpid}`)

  const nextData = JSON.parse(match[1])
  const p = nextData?.props?.pageProps?.componentProps?.gdpClientCache
  if (!p) throw new Error(`Unexpected page structure for zpid ${zpid}`)

  // gdpClientCache is a stringified JSON object
  const cache  = typeof p === 'string' ? JSON.parse(p) : p
  const keys   = Object.keys(cache)
  const detail = cache[keys[0]]?.property || {}
  return normalizeDetail(detail)
}

function normalizeDetail(p) {
  return {
    zpid:            p.zpid?.toString()         || null,
    address:         p.streetAddress            || null,
    city:            p.city                     || null,
    state:           p.state                    || null,
    zip:             p.zipcode                  || null,
    price:           p.price                    ?? null,
    zestimate:       p.zestimate                ?? null,
    rent_zestimate:  p.rentZestimate            ?? null,
    beds:            p.bedrooms                 ?? null,
    baths:           p.bathrooms                ?? null,
    sqft:            p.livingArea               ?? null,
    lot_sqft:        p.lotSize                  ?? null,
    year_built:      p.yearBuilt                ?? null,
    home_type:       p.homeType                 || null,
    status:          p.homeStatus               || null,
    days_on_zillow:  p.daysOnZillow             ?? null,
    description:     p.description              || null,
    parking:         p.resoFacts?.parkingCapacity ?? null,
    heating:         p.resoFacts?.heating        ?? null,
    cooling:         p.resoFacts?.cooling        ?? null,
    hoa_fee:         p.monthlyHoaFee            ?? null,
    price_history: (p.priceHistory || []).map(h => ({
      date:   h.date,
      price:  h.price,
      event:  h.event,
      source: h.source,
    })),
    tax_history: (p.taxHistory || []).map(t => ({
      year:         t.time,
      tax_paid:     t.taxPaid,
      assessed_value: t.value,
    })),
    schools: (p.assignedSchools?.schools || []).map(s => ({
      name:   s.name,
      rating: s.rating,
      level:  s.level,
      type:   s.type,
    })),
    photos: (p.originalPhotos || p.photos || []).slice(0, 10).map(ph => ({
      url:     ph.mixedSources?.jpeg?.[0]?.url || ph.url || null,
      caption: ph.caption || null,
    })),
    url: p.hdpUrl
      ? `https://www.zillow.com${p.hdpUrl}`
      : null,
    latitude:  p.latitude  ?? null,
    longitude: p.longitude ?? null,
  }
}
