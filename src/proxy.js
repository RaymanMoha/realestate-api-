/**
 * Proxy manager
 *
 * Two modes (set PROXY_MODE in .env):
 *
 * 1. "static"  — use fixed credentials from .env (PROXY_HOST, PROXY_USER, PROXY_PASS, PROXY_PORT)
 *                Easiest to start. Buy a proxy session manually from Proxies.sx, paste creds in .env.
 *
 * 2. "auto"    — automatically purchase a proxy session from Proxies.sx via x402 each time
 *                the cached session expires. Requires SERVICE_WALLET_PRIVATE_KEY in .env.
 *                Keeps you rotating fresh IPs without any manual work.
 *
 * Default: "static" (safest for first deploy)
 */

const PROXY_MODE = process.env.PROXY_MODE || 'static'

// ─── Cache ────────────────────────────────────────────────────────────────────
// Proxies.sx sessions are traffic-limited, not time-limited.
// We cache the current session and refresh only when it fails or traffic is exhausted.

let _cached = null

// ─── Static mode ─────────────────────────────────────────────────────────────

function getStaticProxy() {
  const host     = process.env.PROXY_HOST
  const username = process.env.PROXY_USER
  const password = process.env.PROXY_PASS
  const httpPort = parseInt(process.env.PROXY_PORT || '8080')

  if (!host || !username || !password) {
    console.warn(
      '[proxy] Static proxy not configured. ' +
      'Set PROXY_HOST, PROXY_USER, PROXY_PASS in .env, ' +
      'or set PROXY_MODE=auto to auto-purchase from Proxies.sx.'
    )
    // Return null — scraper will run without proxy (not recommended for production)
    return null
  }

  return { host, username, password, httpPort }
}

// ─── Auto mode ───────────────────────────────────────────────────────────────

async function purchaseProxySession() {
  /**
   * Purchases a 0.1 GB shared mobile proxy session from Proxies.sx via x402.
   *
   * Flow:
   *   1. GET /v1/x402/proxy?country=US&traffic=0.1  →  HTTP 402 with price + wallet
   *   2. Send USDC on-chain from SERVICE_WALLET to Proxies.sx wallet
   *   3. Retry with Payment-Signature header  →  proxy credentials
   *
   * Cost: $0.04 per 0.1 GB shared session (enough for ~200 Zillow pages).
   * Margin: your service earns $0.01/request, proxy costs ~$0.0002/request at that volume.
   */

  const { Connection, PublicKey, Transaction } = await import('@solana/web3.js')
  const { getOrCreateAssociatedTokenAccount, createTransferInstruction, TOKEN_PROGRAM_ID } = await import('@solana/spl-token')
  const { Keypair } = await import('@solana/web3.js')
  const bs58 = await import('bs58')

  const privateKeyB58 = process.env.SERVICE_WALLET_PRIVATE_KEY
  if (!privateKeyB58) throw new Error('SERVICE_WALLET_PRIVATE_KEY not set in .env')

  const connection  = new Connection(process.env.SOLANA_RPC || 'https://api.mainnet-beta.solana.com')
  const payer       = Keypair.fromSecretKey(bs58.decode(privateKeyB58))

  // Step 1: Probe for 402 to get payment instructions
  const probeRes = await fetch('https://api.proxies.sx/v1/x402/proxy?country=US&traffic=0.1')
  if (probeRes.status !== 402) throw new Error(`Expected 402, got ${probeRes.status}`)

  const { price, networks } = await probeRes.json()
  const solanaNetwork = networks.find(n => n.network === 'solana')
  if (!solanaNetwork) throw new Error('No Solana payment option returned')

  // Step 2: Send USDC on Solana
  // USDC on Solana mainnet: EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
  const USDC_MINT      = new PublicKey(solanaNetwork.assetAddress)
  const recipient      = new PublicKey(solanaNetwork.recipient)
  const amountMicro    = Math.round(parseFloat(price.amount) * 1_000_000) // USDC has 6 decimals

  const payerATA       = await getOrCreateAssociatedTokenAccount(connection, payer, USDC_MINT, payer.publicKey)
  const recipientATA   = await getOrCreateAssociatedTokenAccount(connection, payer, USDC_MINT, recipient)

  const tx = new Transaction().add(
    createTransferInstruction(
      payerATA.address,
      recipientATA.address,
      payer.publicKey,
      amountMicro,
      [],
      TOKEN_PROGRAM_ID,
    )
  )

  const sig = await connection.sendTransaction(tx, [payer])
  await connection.confirmTransaction(sig, 'confirmed')

  // Step 3: Retry with tx signature
  const dataRes = await fetch('https://api.proxies.sx/v1/x402/proxy?country=US&traffic=0.1', {
    headers: { 'Payment-Signature': sig },
  })

  if (!dataRes.ok) throw new Error(`Proxy purchase failed: HTTP ${dataRes.status}`)
  const proxy = await dataRes.json()
  console.log(`[proxy] Purchased new session — host: ${proxy.host}`)
  return proxy
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function getProxy() {
  if (PROXY_MODE === 'auto') {
    // Re-use cached session until it fails, then buy a new one
    if (!_cached) {
      _cached = await purchaseProxySession()
    }
    return _cached
  }

  return getStaticProxy()
}

/**
 * Call this if a request fails due to proxy error (blocked, out of traffic).
 * Forces a fresh session on the next getProxy() call.
 */
export function invalidateProxy() {
  console.log('[proxy] Invalidating cached proxy session — will refresh on next request')
  _cached = null
}
