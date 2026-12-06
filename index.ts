/**
 * index.ts (MAINNET) — HertzFlow BTC нээх/хаах циклийн бот
 *
 * ⚠️ БОДИТ МӨНГӨТЭЙ АЖИЛЛАНА. Бүх тохиргоо .env-ээс уншигдана (.env.example-ыг харна уу).
 * SIZE_MODE=balance үед цикл бүрт USD1 balance-ийн ×LEVERAGE хэмжээтэй position нээнэ (balance БҮТНЭЭР нь collateral болно).
 * Эхлээд  `CYCLES=1 npx tsx index.ts`  гэж нэг циклээр туршаад, дараа нь олон цикл руу шилжинэ.
 *
 * Ажиллуулах: npx tsx index.ts      Зогсоох: Ctrl+C (одоогийн циклийг дуусгаж, position хааж гарна)
 */
import { HertzFlowSDK } from "@hertzflow/sdk-v2";
import { OrderPositionType, OrderType, DecreasePositionSwapType } from "@hertzflow/sdk-v2/types/orders";
import { getInternalUsdParamsForMarketTokens } from "@hertzflow/sdk-v2/configs/internalUsd";
import { getContract } from "@hertzflow/sdk-v2/configs/contracts";
import { createPublicClient, createWalletClient, http, erc20Abi, parseUnits, formatUnits } from "viem";
import { bsc } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import "dotenv/config";
import { logger } from "./logger";

// ==================== ТОХИРГОО (.env) ====================
function envNum(name: string, def: number, o: { min?: number; max?: number; int?: boolean } = {}): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`.env: ${name} буруу тоо байна: "${raw}"`);
  if (o.int && !Number.isInteger(n)) throw new Error(`.env: ${name} бүхэл тоо байх ёстой (одоо: ${raw})`);
  if (o.min !== undefined && n < o.min) throw new Error(`.env: ${name} ≥ ${o.min} байх ёстой (одоо: ${raw})`);
  if (o.max !== undefined && n > o.max) throw new Error(`.env: ${name} ≤ ${o.max} байх ёстой (одоо: ${raw})`);
  return n;
}

const MIN_HYPER_LEVERAGE = 84; // Hyper Lev (ZFP)-ийн зөвшөөрөгдөх хязгаар: 84–200
const MAX_HYPER_LEVERAGE = 200;
const MIN_COLLATERAL_USD = 10;

const CFG = {
  chainId: 56 as const,
  rpc: process.env.RPC_URL || "https://bsc-rpc.publicnode.com",
  oracleUrl: process.env.ORACLE_URL || "https://oracle-aggregator.mainnet.htzfl.link/api",
  indexSymbol: process.env.INDEX_SYMBOL || "BTC",
  // SIZE_MODE=fixed   → position = NOTIONAL_USD (тогтмол)
  // SIZE_MODE=balance → цикл бүрт USD1 balance-аа уншиж, collateral = balance × BALANCE_USE_PCT%, position = collateral × LEVERAGE
  sizeMode: (process.env.SIZE_MODE || "fixed").toLowerCase(),
  notionalUsd: envNum("NOTIONAL_USD", 1000, { min: 1 }),
  balanceUsePct: envNum("BALANCE_USE_PCT", 100, { min: 1, max: 100, int: true }),
  maxNotionalUsd: envNum("MAX_NOTIONAL_USD", 0, { min: 0 }), // 0 = хязгааргүй (balance горимд дээд хязгаар)
  leverage: envNum("LEVERAGE", 95, { min: MIN_HYPER_LEVERAGE, max: MAX_HYPER_LEVERAGE, int: true }),
  holdMs: envNum("HOLD_MS", 0, { min: 0 }), // 0 = нээгдсэн даруйд хаана
  cycles: envNum("CYCLES", 0, { min: 0, int: true }), // 0 = хязгааргүй
  cycleDelayMs: envNum("CYCLE_DELAY_MS", 3000, { min: 0 }),
  slippageBps: envNum("SLIPPAGE_BPS", 50, { min: 1, max: 500, int: true }),
  minBnb: envNum("MIN_BNB", 0.0015, { min: 0 }),
  openTimeoutMs: envNum("OPEN_TIMEOUT_MS", 15_000, { min: 3000 }),
  closeTimeoutMs: envNum("CLOSE_TIMEOUT_MS", 30_000, { min: 3000 }),
  closeRetries: envNum("CLOSE_RETRIES", 3, { min: 1, max: 10, int: true }),
  closeRetryDelayMs: envNum("CLOSE_RETRY_DELAY_MS", 1500, { min: 0 }),
  maxConsecutiveFailures: envNum("MAX_CONSECUTIVE_FAILURES", 3, { min: 1, int: true }),
};

if (CFG.sizeMode !== "fixed" && CFG.sizeMode !== "balance") {
  throw new Error(`.env: SIZE_MODE нь "fixed" эсвэл "balance" байх ёстой (одоо: ${CFG.sizeMode})`);
}
if (CFG.sizeMode === "fixed" && CFG.notionalUsd / CFG.leverage < MIN_COLLATERAL_USD) {
  throw new Error(
    `.env: collateral = NOTIONAL_USD / LEVERAGE = $${(CFG.notionalUsd / CFG.leverage).toFixed(2)} нь $${MIN_COLLATERAL_USD}-аас бага. ` +
      `NOTIONAL_USD-г дор хаяж ${MIN_COLLATERAL_USD * CFG.leverage} болгоно уу.`
  );
}

// ==================== ТУСЛАХУУД ====================
type Outcome = { kind: "executed" | "cancelled" | "timeout"; data?: any };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ser = (v: any) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

let stopRequested = false;
function installSignalHandlers() {
  const handler = () => {
    if (stopRequested) {
      logger.error("Албадан гарлаа — НЭЭЛТТЭЙ position үлдсэн байж магадгүй! HertzFlow дээр гараар шалгана уу.");
      process.exit(1);
    }
    stopRequested = true;
    logger.warn("Зогсоох хүсэлт хүлээн авлаа. Одоогийн циклийг дуусгаад (position хаагаад) гарна. Дахин Ctrl+C = албадан.");
  };
  process.on("SIGINT", handler);
  process.on("SIGTERM", handler);
}

// ==================== MAIN ====================
async function main() {
  const rawKey = process.env.BSC_PRIVATE_KEY;
  if (!rawKey) throw new Error("BSC_PRIVATE_KEY-г .env файлд заавал бөглөнө үү");
  const privateKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`;

  const account = privateKeyToAccount(privateKey);
  const publicClient = createPublicClient({ chain: bsc, transport: http(CFG.rpc) });
  const rawWalletClient = createWalletClient({ chain: bsc, transport: http(CFG.rpc), account });

  // SDK-ийн sendTransaction() нь `account`-ыг string-ээр өгдөг тул viem локал key-ээр
  // гарын үсэг зурахгүй. Proxy-оор бодит Account object-ыг албадан дамжуулна.
  const walletClient = new Proxy(rawWalletClient, {
    get(target, prop, receiver) {
      const original = Reflect.get(target, prop, receiver);
      if (prop === "sendTransaction" && typeof original === "function") {
        return (args: any) => (original as Function).call(target, { ...args, account });
      }
      return original;
    },
  });

  const sdk = new HertzFlowSDK({
    chainId: CFG.chainId,
    account: account.address,
    rpcUrl: CFG.rpc,
    oracleUrl: CFG.oracleUrl,
    publicClient,
    walletClient,
  });

  logger.info(`Wallet: ${account.address}`);
  logger.info(
    `Тохиргоо: size=${CFG.sizeMode === "balance" ? `balance×${CFG.leverage} (ашиглах ${CFG.balanceUsePct}%${CFG.maxNotionalUsd ? `, дээд $${CFG.maxNotionalUsd}` : ""})` : `$${CFG.notionalUsd} тогтмол`}, ` +
      `leverage=${CFG.leverage}x, hold=${CFG.holdMs}ms, cycles=${CFG.cycles || "∞"}, ` +
      `delay=${CFG.cycleDelayMs}ms, slippage=${CFG.slippageBps}bps, minBnb=${CFG.minBnb}`
  );

  // ---------- Market + collateral сонгох ----------
  const markets = (await sdk.markets.getMarkets()) as any[];
  const { tokensData } = await sdk.tokens.getTokensData();
  const td = tokensData as any;

  const erc20Balance = async (token: string): Promise<bigint> =>
    (await publicClient.readContract({
      address: token as `0x${string}`,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    })) as bigint;

  const indexMarkets = markets.filter((m) => td[m.indexTokenAddress]?.symbol?.includes(CFG.indexSymbol));
  if (indexMarkets.length === 0) throw new Error(`${CFG.indexSymbol} market олдсонгүй`);

  let market: any = null;
  let internalUsd: any = null;
  let payDecimals = 18;

  for (const m of indexMarkets) {
    const cfg = getInternalUsdParamsForMarketTokens({
      chainId: CFG.chainId,
      longTokenAddress: m.longTokenAddress,
      shortTokenAddress: m.shortTokenAddress,
    });
    if (!cfg) continue;
    const underlying = cfg.underlyingTokenAddress as `0x${string}`;
    const dec = Number(await publicClient.readContract({ address: underlying, abi: erc20Abi, functionName: "decimals" }));
    const bal = await erc20Balance(underlying);
    // Market сонгоход хамгийн багадаа шаардлагатай collateral (fixed: NOTIONAL/LEVERAGE, balance: $10 + 1% буфер)
    const minNeeded =
      CFG.sizeMode === "fixed"
        ? ceilDiv(parseUnits(String(CFG.notionalUsd), dec), BigInt(CFG.leverage))
        : parseUnits(String(MIN_COLLATERAL_USD * 1.01), dec);
    logger.info(
      `Market ${m.marketTokenAddress}: collateral=${td[m.longTokenAddress]?.symbol}, underlying=${underlying}, ` +
        `balance=${formatUnits(bal, dec)}`
    );
    if (!market && bal >= minNeeded) {
      market = m;
      internalUsd = cfg;
      payDecimals = dec;
    }
  }
  if (!market) {
    throw new Error(
      `${CFG.indexSymbol} market-ийн underlying token (USD1/U) wallet-д хангалттай алга. Дээрх balance-уудыг шалгана уу.`
    );
  }

  const indexToken = td[market.indexTokenAddress];
  const collateralToken = td[market.longTokenAddress];
  const payToken = internalUsd.underlyingTokenAddress as `0x${string}`;
  logger.info(
    `Сонгосон market: ${market.marketTokenAddress} | collateral ${collateralToken.symbol} | төлөх token ${payToken}`
  );

  /**
   * Цикл бүрийн collateral + position size-ийг тооцоолно.
   * balance горим: collateral = balance × BALANCE_USE_PCT%, size = collateral × LEVERAGE
   * (USD1-ийг ≈$1 гэж үзнэ; stablecoin тул бодит leverage ≈ LEVERAGE ± 0.05%)
   */
  function computeSizing(balance: bigint): { collateral: bigint; size: bigint } | { error: string } {
    const scale = 10n ** BigInt(30 - payDecimals); // token amount → 1e30 USD
    const lev = BigInt(CFG.leverage);
    let collateral: bigint;
    let size: bigint;

    if (CFG.sizeMode === "balance") {
      collateral = (balance * BigInt(CFG.balanceUsePct)) / 100n;
      size = collateral * scale * lev;
      if (CFG.maxNotionalUsd > 0) {
        const cap = parseUnits(String(CFG.maxNotionalUsd), 30);
        if (size > cap) {
          size = cap;
          collateral = ceilDiv(cap, scale * lev); // дээш бөөрөнхийлж, leverage LEVERAGE-ээс хэтрэхгүй
        }
      }
    } else {
      size = parseUnits(String(CFG.notionalUsd), 30);
      collateral = ceilDiv(parseUnits(String(CFG.notionalUsd), payDecimals), lev);
    }

    const minCollat = parseUnits(String(MIN_COLLATERAL_USD * 1.01), payDecimals);
    if (collateral < minCollat) {
      return { error: `collateral ${formatUnits(collateral, payDecimals)} < доод хязгаар $${MIN_COLLATERAL_USD} (balance хэт бага)` };
    }
    if (collateral > balance) {
      return { error: `collateral ${formatUnits(collateral, payDecimals)} > balance ${formatUnits(balance, payDecimals)}` };
    }
    return { collateral, size };
  }

  await sdk.allowance.approveTokenForSyntheticsRouter(payToken);

  // ---------- on-chain туслахууд ----------
  async function readPosition(): Promise<any | null> {
    const res = await (sdk as any).executeMulticall({
      reader: {
        contractAddress: getContract(CFG.chainId, "SyntheticsReader"),
        abiId: "SyntheticsReader",
        calls: {
          positions: {
            methodName: "getAccountPositions",
            params: [getContract(CFG.chainId, "DataStore"), account.address, 0, 1000],
          },
        },
      },
    });
    const list: any[] = res.data.reader.positions.returnValues ?? [];
    return (
      list.find(
        (p) =>
          p.addresses.market.toLowerCase() === market.marketTokenAddress.toLowerCase() &&
          p.flags.isLong === true &&
          p.numbers.sizeInUsd > 0n
      ) ?? null
    );
  }

  async function waitForPosition(tries: number, delayMs: number): Promise<any | null> {
    for (let i = 0; i < tries; i++) {
      const p = await readPosition();
      if (p) return p;
      await sleep(delayMs);
    }
    return null;
  }

  const bnbBalance = async () => Number(formatUnits(await publicClient.getBalance({ address: account.address }), 18));

  /** Order-ийн OrderExecuted/OrderCancelled event-ийг (зөвхөн манай account-ынх) хүлээнэ. tx илгээхээс ӨМНӨ дуудна. */
  function watchOrder(timeoutMs: number): { promise: Promise<Outcome>; cancel: () => void } {
    let cancel = () => {};
    const promise = new Promise<Outcome>((resolve) => {
      let done = false;
      const me = account.address.slice(2).toLowerCase();
      const mine = (logs: any[]) =>
        logs.filter((l) => {
          const t2 = String(l?.parsedData?.args?.topic2 ?? "").toLowerCase();
          return !t2 || t2.includes(me);
        });
      const finish = (o: Outcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubExecuted();
        unsubCancelled();
        resolve(o);
      };
      const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
      const unsubExecuted = sdk.events.subscribeOrderExecuted((logs: any[]) => {
        const m = mine(logs);
        if (m.length) finish({ kind: "executed", data: m });
      });
      const unsubCancelled = sdk.events.subscribeOrderCancelled((logs: any[]) => {
        const m = mine(logs);
        if (m.length) finish({ kind: "cancelled", data: m });
      });
      cancel = () => finish({ kind: "timeout" });
    });
    return { promise, cancel };
  }

  // ---------- НЭЭХ ----------
  async function openPosition(collateralAmount: bigint, sizeDeltaUsd: bigint): Promise<boolean> {
    const { pricesData } = await sdk.tokens.getTokenRecentPrices();
    const px = BigInt((pricesData as any)[indexToken.address]?.maxPrice ?? 0);
    if (px === 0n) throw new Error("Index token-ий үнэ олдсонгүй");
    const acceptablePrice = (px * BigInt(10_000 + CFG.slippageBps)) / 10_000n;

    const watcher = watchOrder(CFG.openTimeoutMs);
    let txHash: string;
    try {
      txHash = await sdk.orders.createIncreaseOrder({
        isLimit: false,
        marketAddress: market.marketTokenAddress,
        prices: pricesData as any,
        allowedSlippage: CFG.slippageBps,
        collateralTokenAddress: collateralToken.address,
        receiveTokenAddress: collateralToken.address,
        fromTokenAddress: payToken,
        internalUsd,
        triggerPrice: undefined,
        isLong: true,
        indexToken,
        tokensData,
        orderPositionType: OrderPositionType.ZFP,
        increaseAmounts: { initialCollateralAmount: collateralAmount, sizeDeltaUsd, acceptablePrice },
        skipSimulation: true,
      } as any);
    } catch (e: any) {
      watcher.cancel();
      logger.error(`НЭЭХ tx илгээж чадсангүй: ${e?.message || e}`);
      return false;
    }
    logger.info(`НЭЭХ tx: https://bscscan.com/tx/${txHash}`);

    const out = await watcher.promise;
    if (out.kind === "executed") return true;
    if (out.kind === "cancelled") {
      logger.error(`НЭЭХ order ЦУЦЛАГДСАН: ${ser(out.data?.map((l: any) => l.parsedData))}`);
    } else {
      logger.warn("НЭЭХ order-ийн event хугацаандаа ирсэнгүй (дараагийн шатанд on-chain position шалгана).");
    }
    return false;
  }

  // ---------- ХААХ (амжилттай болтол дахин оролдоно) ----------
  async function closePosition(hint?: { size: bigint; collateral: bigint }): Promise<boolean> {
    for (let attempt = 1; attempt <= CFG.closeRetries; attempt++) {
      let size: bigint;
      let collateral: bigint;

      const cur = await readPosition();
      if (cur) {
        size = cur.numbers.sizeInUsd;
        collateral = cur.numbers.collateralAmount;
      } else if (hint && attempt === 1) {
        // Дөнгөж нээсэн — RPC node 1–2 блок хоцорч position-ийг харуулахгүй байж болно.
        const lagged = await waitForPosition(5, 400);
        if (lagged) {
          size = lagged.numbers.sizeInUsd;
          collateral = lagged.numbers.collateralAmount;
        } else {
          logger.warn("RPC position-ийг харуулахгүй байна — нээсэн хэмжээгээр хаана.");
          size = hint.size;
          collateral = hint.collateral;
        }
      } else {
        return true; // position байхгүй = хаагдсан
      }

      const watcher = watchOrder(CFG.closeTimeoutMs);
      try {
        const { pricesData } = await sdk.tokens.getTokenRecentPrices();
        const px = BigInt((pricesData as any)[indexToken.address]?.maxPrice ?? 0);
        if (px === 0n) throw new Error("Index token-ий үнэ олдсонгүй");
        const acceptablePrice = (px * BigInt(10_000 - CFG.slippageBps)) / 10_000n;

        const txHash = await sdk.orders.createDecreaseOrder([
          {
            marketAddress: market.marketTokenAddress,
            prices: pricesData as any,
            tokensData,
            isLong: true,
            allowedSlippage: CFG.slippageBps,
            decreaseAmounts: {
              decreaseSwapType: DecreasePositionSwapType.NoSwap,
              triggerPrice: 0n,
              collateralDeltaAmount: collateral, // бүтэн хаах → бүх collateral (ZFP: size-тайгаа пропорциональ)
              acceptablePrice,
              sizeDeltaUsd: size,
            },
            indexToken,
            collateralToken,
            orderType: OrderType.MarketDecrease,
            orderPositionType: OrderPositionType.ZFP,
            internalUsd,
          } as any,
        ]);
        logger.info(`ХААХ tx (оролдлого ${attempt}/${CFG.closeRetries}): https://bscscan.com/tx/${txHash}`);
      } catch (e: any) {
        watcher.cancel();
        logger.error(`ХААХ tx илгээж чадсангүй (оролдлого ${attempt}): ${e?.message || e}`);
        await sleep(CFG.closeRetryDelayMs);
        continue;
      }

      const out = await watcher.promise;
      if (out.kind === "cancelled") {
        logger.error(`ХААХ order ЦУЦЛАГДСАН: ${ser(out.data?.map((l: any) => l.parsedData))}`);
        await sleep(CFG.closeRetryDelayMs);
        continue;
      }

      // executed эсвэл timeout: on-chain-аар баталгаажуулна (RPC хоцролтод зориулж хэд хэдэн удаа)
      for (let i = 0; i < 6; i++) {
        if (!(await readPosition())) return true;
        await sleep(1500);
      }
      logger.warn(`Order "${out.kind}" боловч position одоо ч нээлттэй харагдаж байна. Дахин оролдоно.`);
    }
    return false;
  }

  // ---------- НЭГ ЦИКЛ ----------
  // "ok" | "failed" (нээгдээгүй — аюулгүй) | "stuck" (хаагдахгүй — бот ЗОГСОНО)
  async function runCycle(n: number, collateralAmount: bigint, sizeDeltaUsd: bigint): Promise<"ok" | "failed" | "stuck"> {
    const opened = await openPosition(collateralAmount, sizeDeltaUsd);
    if (!opened) return "failed";

    const openedAt = Date.now();
    if (CFG.holdMs > 0) await sleep(CFG.holdMs);

    const closed = await closePosition({ size: sizeDeltaUsd, collateral: collateralAmount });
    if (!closed) return "stuck";

    logger.info(`Цикл #${n}: position нээлттэй байсан хугацаа ≈ ${((Date.now() - openedAt) / 1000).toFixed(1)}s`);
    return "ok";
  }

  // ==================== ҮНДСЭН ГАРЫН ТОВЧ ====================
  installSignalHandlers();

  const startPay = await erc20Balance(payToken);
  const startBnb = await bnbBalance();
  let okCycles = 0;
  let attempted = 0;
  let consecutiveFailures = 0;
  let exitCode = 0;

  while (!stopRequested && (CFG.cycles === 0 || attempted < CFG.cycles)) {
    // --- Cycle эхлэхээс өмнөх аюулгүй байдлын шалгалтууд ---
    const bnb = await bnbBalance();
    if (bnb < CFG.minBnb) {
      logger.error(`BNB дууслаа (${bnb} < MIN_BNB ${CFG.minBnb}). Нээсний дараа хаах BNB үлдэхгүй байх эрсдэлтэй тул зогслоо.`);
      break;
    }
    // Өмнөх циклээс нээлттэй position үлдсэн бол ЭХЭЛЖ хаана (balance-аа зөв унших шаардлагатай).
    if (!(await closePosition())) {
      logger.error("Нээлттэй position хаагдахгүй байна — бот зогслоо. HertzFlow дээр гараар хаана уу!");
      exitCode = 1;
      break;
    }

    // Цикл бүрт balance-аа дахин уншиж, position size-аа тооцоолно.
    const pay = await erc20Balance(payToken);
    const sizing = computeSizing(pay);
    if ("error" in sizing) {
      logger.error(`Position тооцоолох боломжгүй: ${sizing.error}. Зогслоо.`);
      break;
    }
    const { collateral, size } = sizing;

    attempted++;
    const before = pay;
    logger.info(
      `Цикл #${attempted} эхэллээ | balance=${formatUnits(pay, payDecimals)} → collateral=${formatUnits(collateral, payDecimals)}, ` +
        `position ≈ $${Number(formatUnits(size, 30)).toFixed(2)} (${CFG.leverage}x)`
    );
    const result = await runCycle(attempted, collateral, size);
    const after = await erc20Balance(payToken);
    const delta = Number(formatUnits(after - before, payDecimals));

    if (result === "ok") {
      okCycles++;
      consecutiveFailures = 0;
      logger.info(`✅ Цикл #${attempted} дууслаа | цэвэр өөрчлөлт: ${delta >= 0 ? "+" : ""}${delta.toFixed(4)} | амжилттай: ${okCycles}/${attempted}`);
    } else if (result === "stuck") {
      logger.error(`🛑 Цикл #${attempted}: position ХААГДСАНГҮЙ. Бот зогслоо — HertzFlow дээр гараар хаана уу!`);
      exitCode = 1;
      break;
    } else {
      consecutiveFailures++;
      logger.warn(`⚠️ Цикл #${attempted} бүтэлгүйтлээ (${consecutiveFailures}/${CFG.maxConsecutiveFailures} дараалсан)`);
      if (consecutiveFailures >= CFG.maxConsecutiveFailures) {
        logger.error("Дараалсан алдаа хэт олон боллоо. Зогслоо.");
        exitCode = 1;
        break;
      }
    }

    if (!stopRequested && CFG.cycleDelayMs > 0) await sleep(CFG.cycleDelayMs);
  }

  // ---------- Төгсгөл: position үлдээгүйг баталгаажуулах + тайлан ----------
  if (!(await closePosition())) {
    logger.error("Гарахын өмнө position хаагдсангүй! HertzFlow дээр гараар шалгана уу.");
    exitCode = 1;
  }
  const endPay = await erc20Balance(payToken);
  const endBnb = await bnbBalance();
  logger.info(
    `ТАЙЛАН: ${okCycles}/${attempted} цикл амжилттай | төлбөрийн token: ${(
      Number(formatUnits(endPay - startPay, payDecimals))
    ).toFixed(4)} | BNB зарцуулсан: ${(startBnb - endBnb).toFixed(6)} | BNB үлдэгдэл: ${endBnb.toFixed(6)}`
  );
  process.exitCode = exitCode;
}

main()
  .catch((e) => {
    logger.error(`АЛДАА: ${e?.message || e}`);
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    // event subscription-ууд process-ийг амьд байлгахаас сэргийлнэ
    setTimeout(() => process.exit(process.exitCode ?? 0), 500);
  });
