# BorderlessPay Guard

**One-sentence value proposition:** A policy-enforced cross-border payout agent for remote teams and small importers that converts `USD₮` into local stablecoins (`wBRL`, `wARS`, `wMXN`, `wCOP`, `cNGN`, `IDRX`) via **Textile FX** on **Celo Mainnet**, operating strictly inside an **Altana Smart Agentic Wallet** session key with on-chain spend caps, contract allowlists, one-click revocation, **ERC-8004** identity, and **ERC-8021** attribution tags.

## Named User & Real Job Done

- **Named User:** *Atlas Studio* — a small digital product agency paying international contractors in Brazil (`wBRL`), Argentina (`wARS`), Mexico (`wMXN`), Colombia (`wCOP`), Nigeria (`cNGN`), and Indonesia (`IDRX`).
- **Problem Solved:** Treasury owners want autonomous payouts without exposing their main wallet keys or risking unlimited drains. Traditional multisigs are slow; raw hot wallets have zero on-chain spend caps.
- **How BorderlessPay Guard Solves It:**
  1. **Track 4 (Altana Smart Agentic Wallets):** The owner grants a time-bounded **Session Key** with a weekly/daily `USD₮` spend cap and a strict contract allowlist (`USD₮.approve`, Textile `LimitOrderReactor`, and approved local stablecoin `transfer` calls). Any out-of-policy call reverts on-chain, and one `revokeSession` transaction stops the agent immediately.
  2. **Track 1 (Textile FX Stablecoin Corridors):** The agent fetches live RFQ v2 quotes on Celo mainnet, executes the `USD₮` → local stablecoin swap inside the session key, and transfers the local stablecoin directly to external contractor wallets (plus generates a Ripio off-ramp link where supported).
  3. **Zero Runtime AI Credit Burn:** Deterministic policy & FX execution engine — requires no paid LLM API keys to run.

## Celo Mainnet Contracts & Standards

- **Network:** Celo Mainnet (`42220`)
- **Attribution Tag (ERC-8021):** `celo_6c45c5df7df6` (attached automatically via `@altananetwork/sdk` `appCode`)
- **Agent Identity (ERC-8004):** Registered automatically on first Altana admin action (`8004scan.io`)
- **Altana KeyStore:** `0x83b30935f36d6ccf9B1ec3b5E47F2866b97cd27c`
- **Textile LimitOrderReactor:** `0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3`
- **Supported Tokens:** `USD₮`, `wBRL`, `wARS`, `wMXN`, `wCOP`, `cNGN`, `IDRX`

## Quickstart & Reproducibility

```bash
# 1. Install dependencies
npm install

# 2. Initialize local EIP-7702 Altana/EOA wallet (.env is gitignored)
npm run wallet:init

# 3. Fund the printed wallet address on Celo mainnet with CELO (gas/KeyStore) + USD₮
# 4. Preview a live Textile FX quote (no wallet funds needed)
npm run quote -- wBRL 2

# 5. Grant an Altana Session Key (5 USD₮ weekly cap, 48h expiry)
npm run session:grant -- --cap 5 --period week --hours 48

# 6. Execute a guarded cross-border payout to an external recipient
npm run payout -- --corridor wBRL --amount 1.5 --to 0xRecipientAddress --memo "Contractor Sprint #14"

# 7. Prove on-chain policy guard blocks unauthorized calls
npm run demo:guard

# 8. One-click emergency revoke
npm run session:revoke

# Or launch the interactive dashboard at http://localhost:3420
npm run dev
```

## Live Celo Mainnet Proof (Hackathon Run)

- **Agent Wallet (Altana Smart Wallet & EOA):** `0xc633A4acD4581B6d619f991d29Fb25f1e6d621Da` ([CeloScan](https://celoscan.io/address/0xc633A4acD4581B6d619f991d29Fb25f1e6d621Da) · [Altana Explorer](https://explorer.altana.network/))
- **ERC-8004 Agent Identity:** Agent `#10257` ([8004scan](https://8004scan.io/agents/celo/10257) · Mint TX: `0x09742ed4919b041733a15a49c954d009d59f6a6b8b6703b186496ead785ab59d`)
- **Attribution Tag (ERC-8021):** `celo_6c45c5df7df6` (decoded on-chain as `["altana", "borderless_pay_guard", "celo_6c45c5df7df6"]`)
- **Altana KeyStore-Registered Session Grant (`3.5 USD₮/week` cap, allowlist, 48h expiry):** `0xa2a4da30b57a190f4ec7accbd64f8b392163d00414904728aa532722a15d4c7f`
- **Corridor Payout #1 (`USD₮ -> wBRL`, Brazil):** `13.860413725028815032 wBRL` delivered to external recipient `0xcef6fb52a38dad35f4b6ba4f9062a62cc16c1ebc` (`0xa16fa5d6c54e6314e45a5aad6e6813bdb67740191cd3765ac6a4bd1534d3e7f7`)
- **Corridor Payout #2 (`1.2 USD₮ -> wARS`, Argentina):**
  - Textile FX Swap TX: `0xf0b338763ebdacace7ee7af20fbc0c03e1b4fa9812f4280ad58f61d1b653ac55`
  - External Recipient Transfer (`2096.095419293859488206 wARS` -> `0xcef6fb52a38dad35f4b6ba4f9062a62cc16c1ebc`): `0x3b6199cf5c8b6811e9b79da57eaec9dbbb252e40217d7258f91e5b8eaa18e45c`
- **Policy Breach Guard Demo:** Session key attempted an unauthorized call to `0x000000000000000000000000000000000000dEaD` and was blocked on-chain (`"This session key is not allowed to make this call"`).
- **One-Click Session Revoke TX:** `0x2cd234a4865cb36d45a719c5c906e59b3f15923f729c3a9ce09affdf817a85c7`
- **Altana SDK Product Review Issue:** [#188 on `altananetwork/altana-sdk`](https://github.com/altananetwork/altana-sdk/issues/188)

## Verification

```bash
npm run build
npm test
```
