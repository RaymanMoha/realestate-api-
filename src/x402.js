/**
 * x402 payment middleware — self-contained implementation
 *
 * The x402 protocol is simple:
 *   1. Request arrives without Payment-Signature header → return 402 + payment instructions
 *   2. Request arrives with Payment-Signature header → verify on-chain → proceed or reject
 *
 * This file implements the full protocol without relying on the @proxies-sx packages
 * (which ship as uncompiled TypeScript and need a build step).
 */

// USDC contract addresses
export const USDC = {
  solana: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  base:   '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
}

// Track used tx hashes to prevent replay attacks
const usedHashes = new Set()

// ─── 402 response builder ─────────────────────────────────────────────────────

function buildPaymentRequired({ amountUSDC, solanaRecipient, baseRecipient, resource }) {
  const networks = []

  if (solanaRecipient) {
    networks.push({
      network:      'solana',
      recipient:    solanaRecipient,
      asset:        'USDC',
      assetAddress: USDC.solana,
    })
  }

  if (baseRecipient) {
    networks.push({
      network:      'base',
      recipient:    baseRecipient,
      asset:        'USDC',
      assetAddress: USDC.base,
    })
  }

  return {
    status:   402,
    message:  'Payment required',
    resource,
    price:    { amount: amountUSDC.toString(), currency: 'USDC' },
    networks,
    headers:  { required: ['Payment-Signature'] },
    info:     'Send exact USDC amount to a network address, then retry with Payment-Signature: <tx_hash>',
  }
}

// ─── On-chain verification ────────────────────────────────────────────────────

async function verifySolana(txHash, { amountUSDC, recipient, rpcUrl = 'https://api.mainnet-beta.solana.com' }) {
  // 1. Fetch transaction
  const rpcRes = await fetch(rpcUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getTransaction',
      params: [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }],
    }),
  })

  const { result: tx } = await rpcRes.json()
  if (!tx) return { valid: false, error: 'Transaction not found' }
  if (tx.meta?.err) return { valid: false, error: 'Transaction failed on-chain' }

  // 2. Find the USDC token transfer to our recipient
  const instructions = tx.transaction?.message?.instructions || []
  const innerInstructions = (tx.meta?.innerInstructions || []).flatMap(i => i.instructions)
  const allInstructions = [...instructions, ...innerInstructions]

  const usdcTransfer = allInstructions.find(ix => {
    if (ix.program !== 'spl-token') return false
    const parsed = ix.parsed
    if (parsed?.type !== 'transfer' && parsed?.type !== 'transferChecked') return false

    const info = parsed?.info
    if (!info) return false

    // Check recipient matches (owner of destination account)
    const destOwner = info.destination?.owner || info.destination
    if (destOwner !== recipient && info.destination !== recipient) return false

    // Check token mint is USDC
    const mint = info.mint || info.tokenAmount?.mint
    if (mint && mint !== USDC.solana) return false

    // Check amount (with 2% tolerance as per Proxies.sx spec)
    const actualMicro = parseInt(info.amount || info.tokenAmount?.amount || '0')
    const expectedMicro = Math.round(amountUSDC * 1_000_000)
    const tolerance = expectedMicro * 0.02
    if (Math.abs(actualMicro - expectedMicro) > tolerance) return false

    return true
  })

  if (!usdcTransfer) {
    return { valid: false, error: `No USDC transfer of ${amountUSDC} found to ${recipient}` }
  }

  return { valid: true, txHash }
}

async function verifyBase(txHash, { amountUSDC, recipient, rpcUrl = 'https://mainnet.base.org' }) {
  // EVM: use eth_getTransactionReceipt
  const rpcRes = await fetch(rpcUrl, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getTransactionReceipt',
      params: [txHash],
    }),
  })

  const { result: receipt } = await rpcRes.json()
  if (!receipt) return { valid: false, error: 'Transaction not found' }
  if (receipt.status !== '0x1') return { valid: false, error: 'Transaction reverted' }

  // ERC-20 Transfer event: Transfer(address indexed from, address indexed to, uint256 value)
  // topic[0]: keccak256("Transfer(address,address,uint256)")
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const usdcAddress    = USDC.base.toLowerCase()
  const recipientPad   = '0x000000000000000000000000' + recipient.slice(2).toLowerCase()

  const log = (receipt.logs || []).find(l => {
    if (l.address?.toLowerCase() !== usdcAddress) return false
    if (l.topics?.[0] !== TRANSFER_TOPIC) return false
    if (l.topics?.[2] !== recipientPad) return false

    // Check amount (USDC has 6 decimals on Base)
    const actualMicro   = parseInt(l.data, 16)
    const expectedMicro = Math.round(amountUSDC * 1_000_000)
    const tolerance     = expectedMicro * 0.02
    return Math.abs(actualMicro - expectedMicro) <= tolerance
  })

  if (!log) return { valid: false, error: `No USDC transfer of ${amountUSDC} found to ${recipient}` }
  return { valid: true, txHash }
}

// ─── Middleware factory ───────────────────────────────────────────────────────

/**
 * Creates a Hono middleware that gates an endpoint behind x402 USDC payment.
 *
 * @param {object} opts
 * @param {number} opts.amountUSDC           - Price in USDC (e.g. 0.01)
 * @param {string} [opts.solanaRecipient]    - Your Solana wallet address
 * @param {string} [opts.baseRecipient]      - Your Base/EVM wallet address
 * @param {string} [opts.solanaRpc]          - Solana RPC URL (optional)
 * @param {string} [opts.baseRpc]            - Base RPC URL (optional)
 */
export function x402paywall({ amountUSDC, solanaRecipient, baseRecipient, solanaRpc, baseRpc }) {
  if (!solanaRecipient && !baseRecipient) {
    throw new Error('x402paywall: provide at least one of solanaRecipient or baseRecipient')
  }

  return async function x402middleware(c, next) {
    const sig = (
      c.req.header('payment-signature') ||
      c.req.header('x-payment-signature') ||
      c.req.header('payment')
    )?.trim()

    // No payment — return 402
    if (!sig) {
      return c.json(
        buildPaymentRequired({ amountUSDC, solanaRecipient, baseRecipient, resource: c.req.path }),
        402
      )
    }

    // Replay protection
    if (usedHashes.has(sig)) {
      return c.json({ error: 'Payment signature already used (replay attack prevention)' }, 402)
    }

    // Detect network from signature format and verify
    let result = { valid: false, error: 'Could not determine payment network from signature' }

    const isSolana = /^[1-9A-HJ-NP-Za-km-z]{87,88}$/.test(sig)
    const isEVM    = /^0x[a-fA-F0-9]{64}$/.test(sig)

    if (isSolana && solanaRecipient) {
      result = await verifySolana(sig, { amountUSDC, recipient: solanaRecipient, rpcUrl: solanaRpc })
    } else if (isEVM && baseRecipient) {
      result = await verifyBase(sig, { amountUSDC, recipient: baseRecipient, rpcUrl: baseRpc })
    }

    if (!result.valid) {
      return c.json({ error: result.error || 'Payment verification failed' }, 402)
    }

    // Mark as used and proceed
    usedHashes.add(sig)
    c.set('x402TxHash', sig)
    await next()
  }
}
