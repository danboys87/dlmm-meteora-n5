'use strict';
// Eksekutor LIVE. Hanya dimuat/dipakai bila LIVE_TRADING=true dan WALLET_PRIVATE_KEY
// terisi sebagai sealed variable oleh pemilik wallet. Wallet khusus bot, isi SOL saja
// (posisi + cadangan gas/rent). BELUM teruji transaksi nyata: uji dulu modal kecil
// satu siklus penuh sebelum menaikkan modal.

function loadKeypair(secret) {
  const { Keypair } = require('@solana/web3.js');
  const bs58 = require('bs58').default || require('bs58');
  const s = String(secret).trim();
  if (s.startsWith('[')) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(s)));
  return Keypair.fromSecretKey(bs58.decode(s));
}

class LiveExecutor {
  constructor(cfg, log) {
    if (!cfg.liveTrading) throw new Error('LiveExecutor hanya untuk LIVE_TRADING=true');
    const { Connection } = require('@solana/web3.js');
    this.cfg = cfg;
    this.log = log;
    this.conn = new Connection(cfg.solanaRpcUrl, 'confirmed');
    this.wallet = loadKeypair(cfg.walletPrivateKey);
    this.log(`live wallet: ${this.wallet.publicKey.toBase58()}`);
  }

  async solBalance() {
    const { LAMPORTS_PER_SOL } = require('@solana/web3.js');
    return (await this.conn.getBalance(this.wallet.publicKey)) / LAMPORTS_PER_SOL;
  }

  async send(tx, signers, label) {
    const sig = await this.conn.sendTransaction(tx, signers);
    const bh = await this.conn.getLatestBlockhash('confirmed');
    await this.conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    this.log(`tx ${label} confirmed ${sig}`);
    return sig;
  }

  // Buka posisi: 50% Spot + 50% Bid-Ask, satu sisi ke bawah dari active bin.
  async open(poolAddress, solAmount, binsBelow, upperBufferBins) {
    const DLMM = require('@meteora-ag/dlmm').default;
    const { StrategyType } = require('@meteora-ag/dlmm');
    const { Keypair, PublicKey, LAMPORTS_PER_SOL } = require('@solana/web3.js');
    const BN = require('bn.js');
    const balance = await this.solBalance();
    if (balance < solAmount + this.cfg.reserveSol) {
      throw new Error(`saldo SOL ${balance.toFixed(4)} < kebutuhan ${(solAmount + this.cfg.reserveSol).toFixed(4)} (posisi + reserve)`);
    }
    const dlmm = await DLMM.create(this.conn, new PublicKey(poolAddress));
    const active = await dlmm.getActiveBin();
    const minBinId = active.binId - binsBelow + 1;
    const maxBinId = active.binId + upperBufferBins;
    const half = new BN(Math.floor((solAmount / 2) * LAMPORTS_PER_SOL));
    const posKp = Keypair.generate();
    const tx1 = await dlmm.initializePositionAndAddLiquidityByStrategy({
      positionPubKey: posKp.publicKey,
      user: this.wallet.publicKey,
      totalXAmount: new BN(0),
      totalYAmount: half,
      strategy: { minBinId, maxBinId, strategyType: StrategyType.Spot },
      slippage: this.cfg.slippageBps / 100,
    });
    await this.send(tx1, [this.wallet, posKp], 'open-spot');
    const tx2 = await dlmm.addLiquidityByStrategy({
      positionPubKey: posKp.publicKey,
      totalXAmount: new BN(0),
      totalYAmount: half,
      strategy: { minBinId, maxBinId, strategyType: StrategyType.BidAsk },
      user: this.wallet.publicKey,
      slippage: this.cfg.slippageBps / 100,
    });
    await this.send(tx2, [this.wallet], 'open-bidask');
    return { positionPubKey: posKp.publicKey.toBase58(), activeBinId: active.binId, minBinId, maxBinId };
  }

  // Tutup posisi: remove semua likuiditas + claim fee, lalu swap sisa token ke SOL via Jupiter.
  async close(poolAddress, positionPubKey, tokenMint) {
    const DLMM = require('@meteora-ag/dlmm').default;
    const { PublicKey } = require('@solana/web3.js');
    const BN = require('bn.js');
    const dlmm = await DLMM.create(this.conn, new PublicKey(poolAddress));
    const { userPositions } = await dlmm.getPositionsByUserAndLbPair(this.wallet.publicKey);
    const pos = userPositions.find((p) => p.publicKey.toBase58() === positionPubKey);
    if (!pos) throw new Error('posisi on-chain tidak ditemukan (sudah tertutup?)');
    const txs = await dlmm.removeLiquidity({
      user: this.wallet.publicKey,
      position: pos.publicKey,
      fromBinId: pos.positionData.lowerBinId,
      toBinId: pos.positionData.upperBinId,
      bps: new BN(10000),
      shouldClaimAndClose: true,
    });
    for (const [i, tx] of txs.entries()) await this.send(tx, [this.wallet], `close ${i + 1}/${txs.length}`);
    await this.swapTokenToSol(tokenMint);
  }

  async swapTokenToSol(tokenMint) {
    const { VersionedTransaction, PublicKey } = require('@solana/web3.js');
    const SOL = 'So11111111111111111111111111111111111111112';
    const accs = await this.conn.getParsedTokenAccountsByOwner(this.wallet.publicKey, { mint: new PublicKey(tokenMint) });
    const raw = accs.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
    if (raw === 0n) return;
    const qRes = await fetch(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${tokenMint}&outputMint=${SOL}&amount=${raw}&slippageBps=${this.cfg.slippageBps}`);
    if (!qRes.ok) throw new Error(`jupiter quote HTTP ${qRes.status}`);
    const quote = await qRes.json();
    const impact = Math.abs(Number(quote.priceImpactPct || 0)) * 100;
    if (impact > this.cfg.maxPriceImpactPct) {
      throw new Error(`price impact ${impact.toFixed(2)}% > batas ${this.cfg.maxPriceImpactPct}%, swap dibatalkan (token tetap di wallet)`);
    }
    const sRes = await fetch('https://lite-api.jup.ag/swap/v1/swap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quoteResponse: quote, userPublicKey: this.wallet.publicKey.toBase58(), wrapAndUnwrapSol: true }),
    });
    if (!sRes.ok) throw new Error(`jupiter swap HTTP ${sRes.status}`);
    const { swapTransaction } = await sRes.json();
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
    tx.sign([this.wallet]);
    const sig = await this.conn.sendTransaction(tx);
    const bh = await this.conn.getLatestBlockhash('confirmed');
    await this.conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    this.log(`tx jupiter-swap confirmed ${sig}`);
  }

  // Posisi on-chain milik wallet di pool tertentu (untuk rekonsiliasi setelah restart).
  async findOnChainPositions(poolAddress) {
    const DLMM = require('@meteora-ag/dlmm').default;
    const { PublicKey } = require('@solana/web3.js');
    const dlmm = await DLMM.create(this.conn, new PublicKey(poolAddress));
    const { userPositions } = await dlmm.getPositionsByUserAndLbPair(this.wallet.publicKey);
    return userPositions.map((p) => p.publicKey.toBase58());
  }
}

module.exports = { LiveExecutor, loadKeypair };
