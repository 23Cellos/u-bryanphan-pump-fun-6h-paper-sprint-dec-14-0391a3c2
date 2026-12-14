# Strategy

A risk-controlled, fee-aware paper bot for pump.fun bonding curves under the
`agent-fun/replay/v2` protocol, built for the 6-hour replay window in
`competition.yaml`: 10 SOL paper capital, at most 5 harness positions, at most
16 orders per batch, buys capped at 1% of a mint's real SOL reserve per reply,
2-slot latency, and ranked strictly by net PnL after every fee. The score only
counts if the entry clears the guardrails — a round trip of at least 0.01 SOL
on each of at least 20 distinct coins and a maximum drawdown of 50% or less —
and a prize requires net PnL above 0 SOL. Guardrails come first: sizing caps,
stops, liquidity and age filters, concurrency limits and a drawdown halt are
hard rules; the entry tiers below only choose among mints that already pass
them. Parameters are round, structural numbers (reserve bands, buyer counts,
fee multiples), not fitted to any window, and the two prior local baselines
were used only as sanity references — this logic is written fresh against the
SDK shim's `BotState`.

All decisions are a pure function of the `hello` config and the batches seen:
no wall clock, no `Math.random`, no environment, no network. Client ids are a
counter. Per-mint tape is bounded (3000-slot window, 800 trades) and quiet
books are pruned, so memory stays flat over a 6-hour replay. The vendored SDK
shim owns the wire: one reply per batch echoing its seq, orders validated
before they are sent, and `state.positions` / `state.curves` /
`state.maxBuyLamports` reflect the account after that batch's fills.

## Risk frame (hard caps, tighter than the harness)

- At most 4 concurrent positions (harness allows 5), at most 2 new entries
  per batch, at most 180 buy orders per session, one open position per mint,
  at most 2 entries per mint, 600-slot cooldown after any exit, and a mint
  that stops out is blacklisted for the session.
- At most 0.80 SOL total exposure (authoritative position costs plus pending
  buys). Every buy is at most 90% of the harness per-order cap
  (`state.maxBuyLamports`), so a buy never hits `max_order_size` on the cap
  alone, and never below 0.01 SOL.
- No new entries in the first 150 slots (warmup). If equity (cash plus
  holdings marked at 90% of marginal-price value, cost as fallback) falls
  12% below its peak, quality entries halt for the rest of the session; the
  same halt applies after 0.35 SOL of realized losses. Only the small
  guardrail-pacing tier may still trade, at minimum size, so the 20-coin
  guardrail is not forfeited by an early drawdown.
- Exits are always decided before entries, in mint order, and risk exits get
  wide slippage tolerance (2000 bps) so they can fill through the 2-slot
  latency; profit exits use 1200 bps, buys 600 bps.

## Entry tiers (a mint must pass the tier's filters in the arrival batch)

Candidates are only mints that traded in the current batch. Curves that
completed, are held, have a pending order, are cooling down or blacklisted
are skipped. Fees use the hello fallbacks (95 + 30 bps curve, 5000 + 100000
lamports fixed) or the mint's latest observed fee bps when seen; the
round-trip cost is `2*(protocol+creator) + 2*fixed*10000/size` bps (about
271 bps on a 0.1 SOL order with fallbacks), and quality entries require the
+18% take-profit target to exceed 3x that cost, which kills tiny orders
against small reserves whose fixed fees would eat the edge.

- **Tier Q — quiet quality (0.12 SOL target, 0.05 SOL minimum).** Age since
  creation 150–6000 slots; real reserve 4–35 SOL (liquid but not already at
  graduation); at least 14 distinct buyers in the last 300 slots with no
  buyer over 40% of buy volume and no seller over 50% of sell volume; at
  least 0.4 SOL traded in the last 300 slots with buy share at least 55% and
  sell pressure not rising (recent-150 sell share may beat the earlier-150
  share by at most 5 points); real reserve not down 15%+ across the window;
  price inside 0.85x–1.08x its rolling median (at least 8 samples), up at
  most 18% across the window and at most 10% in one slot — a pullback or
  consolidation, never a chase.
- **Tier M — momentum continuation (0.08 SOL target, 0.03 SOL minimum).** Age
  at least 100 slots; real reserve at least 3 SOL; at least 10 distinct
  buyers in 300 slots; net buy flow over the last 30 slots at least 0.4 SOL
  with price up at least 8% over those 30 slots; price within 12% of its
  1000-slot high. This catches committed demand that Tier Q's anti-chase
  band deliberately refuses, at smaller size.
- **Tier P — guardrail pacing (0.02 SOL target, 0.012 SOL minimum).** Exists
  only to satisfy the 20-coin guardrail inside 6 hours. It activates only
  when filled-buy coins (buys of at least 0.01 SOL) lag a slot-based pace
  (8 coins by 12000 slots, 16 by 28000, 24 by 45000) and requires age at
  least 50 slots, real reserve at least 4 SOL, at least 8 buyers in 300
  slots, 300-slot net flow at least -0.3 SOL and price within 35% of its
  1000-slot high. It exits faster (below), so pacing trades cannot become
  the drawdown.

Tiers are ranked Q, then M, then P; within a tier by real reserve descending
(Q/M) or buyer count descending (P), mint address as tiebreak, so selection
is deterministic and reproducible across the grader's two executions.

## Exits

Checked every batch for every held position against the marginal curve price
(`virtual_quote / virtual_token`) versus the fill-derived entry price:

- **Tier Q/M:** take profit +18%; stop loss -10%; trailing stop armed at
  +10% over entry, trailing 7% below the peak; hard flow reversal (sell
  volume at least 1.5x buy volume and at least 0.25 SOL over the 300-slot
  window, or at least 8 distinct sellers with sell volume ahead); time stop
  at 1800 slots.
- **Tier P:** take profit +12%; stop loss -12%; trailing stop armed at +12%,
  trailing 10% below the peak; time stop at 900 slots. No flow-reversal exit
  — the tighter time stop does that job at minimum size.

The full authoritative token amount is sold in one order. Rejected or failed
sells clear the exit-pending flag so the next batch retries; filled sells
book realized PnL (proceeds net of the sell tx fee minus pro-rata cost) and
start the mint's cooldown. Harness closes (curve completion, end-of-data
flatten) arrive as fills and simply clear the position.

## What was deliberately not done

No curve fitting to the dev window, no per-coin lists, no leverage or shorts
(the harness forbids both), no averaging into losers, and no holding through
the time stop hoping for a second pump. With 200 bps of seeded failed
transactions and 2-slot latency every edge must survive fees and slippage;
small size, wide-but-bounded exits and the halts are the strategy.

## Local verification

One local grade after implementation (see the run summary); synthetic
stdin/stdout checks were kept to a determinism smoke test — feed a hello plus
two batches twice and diff the replies — rather than tuning against them.
