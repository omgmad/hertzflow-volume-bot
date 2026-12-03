# HertzFlow Volume Bot

A TypeScript bot that repeatedly opens and closes a leveraged long position on [HertzFlow](https://hertzflow.gitbook.io/hertzflow-docs) (BNB Smart Chain) to generate trading volume at the lowest possible cost.

> ⚠️ **This bot trades with REAL MONEY on mainnet.** It uses very high leverage (84x-200x). Read the [Risks](#risks) section and test with a single cycle before running it for real.

---

## How it works

Each cycle the bot:

1. Checks safety conditions (enough BNB for gas, no leftover open position, acceptable oracle spread).
2. Reads your USD1 balance and calculates the collateral and position size.
3. Opens a **long** position (Hyper Lev / ZFP order type) on the selected market (default: BTC).
4. Waits `HOLD_MS` (default `0`, i.e. closes right away).
5. Closes the full position, retrying if the close order fails or is cancelled.
6. Logs the net balance change, waits `CYCLE_DELAY_MS`, and starts the next cycle.

Safety behaviour:

- If a position cannot be closed after `CLOSE_RETRIES` attempts, the bot **stops** and asks you to close it manually on HertzFlow.
- If BNB drops below `MIN_BNB`, the bot stops (it needs gas to close positions).
- After `MAX_CONSECUTIVE_FAILURES` failed cycles in a row, the bot stops.
- `Ctrl+C` finishes the current cycle, closes the position, prints a report and exits. Press `Ctrl+C` a second time to force quit (an open position may be left behind!).

---

## Requirements

- **Node.js 18+** (20 or newer recommended) and npm
- A BSC wallet (use a dedicated one) holding:
  - **USD1** (the market's underlying/collateral token) - at least about **$10.10** of collateral per cycle (HertzFlow minimum collateral is $10)
  - **BNB** for gas (a small amount, e.g. 0.01 BNB is plenty for many cycles; see `MIN_BNB`)

---

## Installation

```bash
# 1. Clone the repository
git clone https://github.com/omgmad/hertzflow-volume-bot.git
cd hertzflow-volume-bot

# 2. Install dependencies
npm install

# 3. Create your configuration file
cp .env.example .env        # Windows (PowerShell): copy .env.example .env

# 4. Open .env and set BSC_PRIVATE_KEY (and adjust other settings if you like)
```

---

## Usage

**Always test with one cycle first.** Keep `CYCLES=1` in your `.env` (this is the default in `.env.example`), then run:

```bash
npm start
```

(equivalent to `npx tsx index.ts`)

Check the log output and the transactions on [BscScan](https://bscscan.com). When the single cycle looks correct (position opened, closed, small net cost), increase `CYCLES` (or set `CYCLES=0` to run until you press `Ctrl+C`) and start again.

To stop the bot at any time press `Ctrl+C` once and wait for it to close the position and exit.

On first start the bot sends a one-time token approval transaction (USD1 → HertzFlow Synthetics Router), which costs a little BNB gas.

---

## Configuration

All settings are read from the `.env` file. Every setting except `BSC_PRIVATE_KEY` is optional; defaults are used when a value is missing. See [`.env.example`](.env.example) for a ready-to-use template.

### Required

| Variable | Description |
| --- | --- |
| `BSC_PRIVATE_KEY` | Private key of the trading wallet (with or without `0x`). |

### Position size and cycles

| Variable | Default | Description |
| --- | --- | --- |
| `LEVERAGE` | `95` | Leverage, integer between **84 and 200** (Hyper Lev range). |
| `SIZE_MODE` | `fixed` | `fixed` = every position is `NOTIONAL_USD`. `balance` = each cycle the bot reads your USD1 balance, uses `BALANCE_USE_PCT`% of it as collateral and opens `collateral × LEVERAGE`. |
| `NOTIONAL_USD` | `1000` | *(fixed mode)* Position size in USD. `NOTIONAL_USD / LEVERAGE` must be at least $10. |
| `BALANCE_USE_PCT` | `100` | *(balance mode)* Percentage of the USD1 balance used as collateral (1-100). |
| `MAX_NOTIONAL_USD` | `0` | *(balance mode)* Maximum position size in USD. `0` = no cap. Start low and raise it later. |
| `HOLD_MS` | `0` | How long to keep the position open after it is filled. `0` = close immediately. |
| `CYCLES` | `0` | Number of cycles to run. `0` = run until `Ctrl+C`. |
| `CYCLE_DELAY_MS` | `3000` | Pause between cycles in milliseconds. |

### Risk and safety

| Variable | Default | Description |
| --- | --- | --- |
| `SLIPPAGE_BPS` | `50` | Fallback slippage in basis points, used when the open/close values below are not set. |
| `SLIPPAGE_BPS_OPEN` | `SLIPPAGE_BPS` | Slippage limit for opening. Smaller = better protection against bad fills, but more cancelled orders. |
| `SLIPPAGE_BPS_CLOSE` | `SLIPPAGE_BPS` | Slippage limit for closing. Keep it looser than the open value: a cancelled close leaves a leveraged position open. |
| `MAX_SPREAD_BPS` | `0` | Do not open while the oracle bid/ask spread is wider than this value (the bot re-checks up to 10 times, then skips the cycle). `0` = disabled. The current spread is printed in the log, so check it before choosing a value. |
| `MIN_BNB` | `0.0015` | Stop the bot if the BNB balance falls below this value (gas reserve needed to close positions). |
| `MAX_CONSECUTIVE_FAILURES` | `3` | Stop after this many failed cycles in a row. |
| `CLOSE_RETRIES` | `3` | Close attempts (1-10) before the bot gives up and stops. |
| `CLOSE_RETRY_DELAY_MS` | `1500` | Delay between close attempts. |
| `OPEN_TIMEOUT_MS` | `15000` | How long to wait for the open order to be executed or cancelled (min 3000). |
| `CLOSE_TIMEOUT_MS` | `30000` | How long to wait for the close order to be executed or cancelled (min 3000). |

### Technical

| Variable | Default | Description |
| --- | --- | --- |
| `INDEX_SYMBOL` | `BTC` | Market to trade (matched against the index token symbol). |
| `RPC_URL` | `https://bsc-rpc.publicnode.com` | BSC RPC endpoint. A private RPC (Ankr, QuickNode, NodeReal, ...) is more reliable than the public one. |
| `ORACLE_URL` | HertzFlow mainnet oracle | Oracle endpoint override. You normally do not need to change this. |

> Note: `.env.example` ships with more conservative-for-testing values than the code defaults (for example `CYCLES=1`, `SIZE_MODE=balance`, `MAX_CONSECUTIVE_FAILURES=15`). The table above lists the **code defaults** that apply when a variable is missing.

### Example: balance mode (recommended)

```env
BSC_PRIVATE_KEY=your_private_key_here
LEVERAGE=95
SIZE_MODE=balance
BALANCE_USE_PCT=100
MAX_NOTIONAL_USD=4000
HOLD_MS=0
CYCLES=1
```

With these settings and, for example, a $42 USD1 balance, the bot uses the full balance as collateral and opens a position of 42 × 95 ≈ $3,990 (capped at `MAX_NOTIONAL_USD`).

### Example: fixed mode

```env
SIZE_MODE=fixed
NOTIONAL_USD=1000
LEVERAGE=95
```

Collateral will be 1000 / 95 ≈ $10.53 per cycle.

---

## Costs

Every cycle costs money, and this is the price of generated volume:

- trading fees on open and close,
- price impact and spread,
- BNB gas for the transactions.

The log prints the net balance change after every cycle and a summary report when the bot exits. Run a few cycles and calculate your real cost per $1,000 of volume before scaling up.

---

## Risks

- **Real funds.** There is no testnet mode in this bot. Bugs, network problems or market moves can cost you money.
- **High leverage.** At 84x-200x a very small adverse price move can liquidate the position. The bot keeps positions open only for seconds, but a failed close order, an RPC outage or a stalled chain can leave a position exposed.
- **Stuck positions.** If the bot stops with a message that the position could not be closed, close it manually on the HertzFlow app immediately.
- **Private key.** Use a dedicated wallet with only the funds you need. Anyone with your `.env` can drain the wallet.
- **Protocol rules.** Check HertzFlow's terms and campaign rules; volume generated by automated trading may be treated differently by the protocol.
- **No warranty.** This software is provided as is. You are responsible for how you use it.

---

## Troubleshooting

| Problem | What to check |
| --- | --- |
| `BSC_PRIVATE_KEY` error on start | The key is missing in `.env`. Make sure the file is named exactly `.env` and is in the project root. |
| `.env: LEVERAGE ... must be ≥ 84` (or similar) | A value is outside the allowed range. Fix it in `.env`. |
| Market not found / not enough underlying token | The wallet has no (or too little) USD1. Check the balances printed at startup and fund the wallet. |
| `collateral ... < minimum $10` | Your balance is too small for one cycle. Add funds, or in fixed mode increase `NOTIONAL_USD`. |
| Orders keep getting cancelled | Slippage limits are too tight. Increase `SLIPPAGE_BPS_OPEN` / `SLIPPAGE_BPS_CLOSE` slightly, or lower `MAX_SPREAD_BPS` strictness. |
| "Spread is greater than MAX_SPREAD_BPS" | The market is wide right now. Wait, or raise `MAX_SPREAD_BPS` (or set it to `0`). |
| Timeouts / RPC errors / rate limits | Set a private `RPC_URL`. |
| Bot stopped: "position could not be closed" | Open HertzFlow, close the position manually, then restart the bot. |
| Bot stopped: BNB too low | Send more BNB to the wallet or lower `MIN_BNB` (not recommended). |

Logs are printed to the console and also appended to `bot.log` (ignored by git).

---

## Project structure

```
.
├── index.ts          # the bot
├── logger.ts         # tiny console + file logger
├── .env.example      # configuration template (copy to .env)
├── package.json
├── tsconfig.json
└── .gitignore        # keeps .env and logs out of git
```

---

## Security checklist before pushing to GitHub

- `.env` is listed in `.gitignore` - verify with `git check-ignore -v .env`.
- Run `git status` and confirm `.env` does **not** appear in the list.
- If you ever commit a private key by accident, treat it as compromised: move the funds to a new wallet right away. Deleting the file in a later commit does **not** remove it from git history.

---

## Disclaimer

This project is for educational purposes. It is not financial advice. Trading leveraged derivatives is risky and you can lose all of the funds you use with this bot.
