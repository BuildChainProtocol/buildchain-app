/**
 * BuildChain's own ledger wallet, and the secret behind escrow conditions.
 *
 * Two ways to hold the wallet's key:
 *
 *  - As it has been: XRPL_WALLET_SEED is the wallet's own (master) seed. If
 *    the hosting settings leak, the wallet is lost for good.
 *
 *  - Safer, for real money: the master seed stays offline. On the ledger the
 *    wallet is given a "regular key", a second key that can sign for it and
 *    that the master key can replace at any time. XRPL_WALLET_SEED then holds
 *    the regular key's seed and XRPL_WALLET_ADDRESS the wallet's address. If
 *    the hosting settings leak, the owner replaces the regular key from the
 *    offline master key and the wallet, its address and every loan account
 *    that names it as a signer stay as they are.
 *
 * Escrow conditions are derived from a secret that must never change while an
 * escrow is open. It was the wallet seed, which made that seed impossible to
 * replace. ESCROW_CONDITION_SECRET, when set, is used instead, so the signing
 * key can be replaced without touching open escrows. Set it once, before the
 * first escrow on that network, and never change it. When it is not set the
 * seed is used, as before.
 */

import { Wallet } from 'xrpl'

export function platformWallet(): Wallet {
  const seed = process.env.XRPL_WALLET_SEED
  if (!seed) throw new Error('XRPL_WALLET_SEED is not set in environment variables')
  const address = (process.env.XRPL_WALLET_ADDRESS ?? '').trim()
  return address ? Wallet.fromSeed(seed, { masterAddress: address }) : Wallet.fromSeed(seed)
}

export function escrowConditionSecret(): string {
  const own = (process.env.ESCROW_CONDITION_SECRET ?? '').trim()
  if (own) return own
  const seed = process.env.XRPL_WALLET_SEED
  if (!seed) throw new Error('XRPL_WALLET_SEED is not set in environment variables')
  return seed
}
