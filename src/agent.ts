import {
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  isAddress,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import {
  buildRipioRampUrl,
  CELO_CHAIN_ID,
  CORRIDOR_KEYS,
  DEFAULT_ATTRIBUTION_TAG,
  resolveCorridorToken,
  TEXTILE_LIMIT_ORDER_REACTOR,
  TOKENS,
} from "./config.js";
import {
  createAltanaClient,
  grantScopedSession,
  inspectKeystoreSession,
  loadActiveSession,
  readAgentIdentityCount,
  revokeActiveSession,
  verifyTxAttribution,
} from "./altana.js";
import { appendAudit, readState } from "./store.js";
import {
  getCeloPublicClient,
  getTokenDecimals,
  previewCorridorQuote,
  reportSwapToTextile,
  requestFirmQuote,
} from "./textile.js";
import { requireAdminWallet } from "./wallet.js";

export interface TokenBalanceInfo {
  key: string;
  symbol: string;
  address?: Address;
  raw: string;
  formatted: string;
}

export async function getWalletBalances(walletAddress: Address): Promise<TokenBalanceInfo[]> {
  const pub = getCeloPublicClient();
  const celoRaw = await pub.getBalance({ address: walletAddress });
  const results: TokenBalanceInfo[] = [
    {
      key: "CELO",
      symbol: "CELO",
      raw: celoRaw.toString(),
      formatted: formatEther(celoRaw),
    },
  ];

  const tokenEntries = Object.entries(TOKENS);
  const reads = await Promise.all(
    tokenEntries.map(async ([key, info]) => {
      try {
        const [raw, decimals] = await Promise.all([
          pub.readContract({
            address: info.address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [walletAddress],
          }),
          getTokenDecimals(info.address, info.decimals),
        ]);
        return {
          key,
          symbol: info.symbol,
          address: info.address,
          raw: raw.toString(),
          formatted: formatUnits(raw, decimals),
        };
      } catch {
        return {
          key,
          symbol: info.symbol,
          address: info.address,
          raw: "0",
          formatted: "0",
        };
      }
    }),
  );

  return [...results, ...reads];
}

export async function getFullStatus() {
  const state = readState();
  let balances: TokenBalanceInfo[] = [];
  let erc8004Count = 0;

  if (state.walletAddress) {
    [balances, erc8004Count] = await Promise.all([
      getWalletBalances(state.walletAddress),
      readAgentIdentityCount(state.walletAddress),
    ]);
  }

  return {
    chainId: CELO_CHAIN_ID,
    attributionTag: DEFAULT_ATTRIBUTION_TAG,
    walletAddress: state.walletAddress ?? null,
    agentId: state.agentId ?? null,
    agentPageUrl: state.agentPageUrl ?? null,
    erc8004Count,
    activeSession: state.activeSession
      ? {
          publicKey: state.activeSession.publicKey,
          spendCapUsdt: state.activeSession.spendCapUsdt,
          period: state.activeSession.period,
          expiresAt: state.activeSession.expiresAt,
          allowlistedTargets: state.activeSession.allowlistedTargets,
          grantTxHash: state.activeSession.grantTxHash,
          createdAt: state.activeSession.createdAt,
          revokedAt: state.activeSession.revokedAt,
          revokeTxHash: state.activeSession.revokeTxHash,
        }
      : null,
    balances,
    corridors: CORRIDOR_KEYS.map((k) => TOKENS[k]),
    auditLog: state.auditLog,
  };
}

export interface GuardedPayoutDeps {
  loadSession?: typeof loadActiveSession;
  createClient?: typeof createAltanaClient;
  getPublicClient?: typeof getCeloPublicClient;
  requestQuote?: typeof requestFirmQuote;
  reportSwap?: typeof reportSwapToTextile;
  verifyAttribution?: typeof verifyTxAttribution;
  getAdmin?: typeof requireAdminWallet;
  readStateFn?: typeof readState;
  appendAuditFn?: typeof appendAudit;
}

export function assertAllowedRecipient(recipient: Address, selfAddress: Address): void {
  if (recipient.toLowerCase() === selfAddress.toLowerCase()) {
    throw new Error(
      "Policy guard: recipient cannot be the team/agent wallet itself (hackathon rules require an external recipient).",
    );
  }
  const rawAllowlist = process.env.RECIPIENT_ALLOWLIST?.trim();
  const requireAllowlist = process.env.REQUIRE_ALLOWLIST === "true";
  if (requireAllowlist && !rawAllowlist) {
    throw new Error(
      "Policy guard: REQUIRE_ALLOWLIST=true requires RECIPIENT_ALLOWLIST to contain approved recipient addresses.",
    );
  }
  if (rawAllowlist) {
    const allowed = rawAllowlist
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (requireAllowlist && allowed.length === 0) {
      throw new Error("Policy guard: REQUIRE_ALLOWLIST=true requires non-empty RECIPIENT_ALLOWLIST.");
    }
    if (allowed.length > 0 && !allowed.includes(recipient.toLowerCase())) {
      throw new Error(`Policy guard: recipient ${recipient} is not in RECIPIENT_ALLOWLIST.`);
    }
  }
}

export async function executeGuardedPayout(
  params: {
    corridor: string;
    usdtAmount: string;
    recipient: string;
    memo?: string;
  },
  deps: GuardedPayoutDeps = {},
) {
  if (!isAddress(params.recipient)) {
    throw new Error(`Invalid recipient EVM address: "${params.recipient}"`);
  }
  const recipient = params.recipient as Address;
  const { account } = (deps.getAdmin ?? requireAdminWallet)();
  assertAllowedRecipient(recipient, account.address);

  const buyToken = resolveCorridorToken(params.corridor);
  const session = (deps.loadSession ?? loadActiveSession)();
  const client = (deps.createClient ?? createAltanaClient)();
  const pub = (deps.getPublicClient ?? getCeloPublicClient)();
  const verifyAttr = deps.verifyAttribution ?? verifyTxAttribution;
  const appState = (deps.readStateFn ?? readState)();
  const logAudit = deps.appendAuditFn ?? appendAudit;

  const buyDecimals = await getTokenDecimals(buyToken.address, buyToken.decimals);
  const usdtNeeded = parseUnits(params.usdtAmount, TOKENS.USDT.decimals);
  if (usdtNeeded <= 0n) {
    throw new Error(`Invalid payout amount: "${params.usdtAmount}" USD₮ must be > 0.`);
  }

  // App-side cap pre-check (mirrors on-chain Altana SpendPermission before any quote/broadcast)
  if (appState.activeSession && !appState.activeSession.revokedAt) {
    const capUnits = parseUnits(appState.activeSession.spendCapUsdt, TOKENS.USDT.decimals);
    if (usdtNeeded > capUnits) {
      throw new Error(
        `Policy guard: requested ${params.usdtAmount} USD₮ exceeds active session cap (${appState.activeSession.spendCapUsdt} USD₮ / ${appState.activeSession.period}).`,
      );
    }
  }
  const [usdtBalance, buyBalanceBefore] = await Promise.all([
    pub.readContract({
      address: TOKENS.USDT.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    }),
    pub.readContract({
      address: buyToken.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    }),
  ]);

  if (usdtBalance < usdtNeeded) {
    throw new Error(
      `Insufficient USD₮ balance in ${account.address}. Has ${formatUnits(usdtBalance, 6)} USD₮, needs ${params.usdtAmount} USD₮.`,
    );
  }

  // 1. Request firm quote from Textile FX RFQ v2
  const firm = await (deps.requestQuote ?? requestFirmQuote)({
    account,
    buyToken,
    usdtAmountDisplay: params.usdtAmount,
  });

  // App-side contract allowlist check (before touching session key): swap target must be Textile LimitOrderReactor
  if (firm.transactions.swap.to.toLowerCase() !== TEXTILE_LIMIT_ORDER_REACTOR.toLowerCase()) {
    throw new Error(
      `Policy guard: unsafe swap target ${firm.transactions.swap.to} (expected Textile LimitOrderReactor ${TEXTILE_LIMIT_ORDER_REACTOR}).`,
    );
  }
  if (
    firm.transactions.approval &&
    firm.transactions.approval.to.toLowerCase() !== TOKENS.USDT.address.toLowerCase()
  ) {
    throw new Error(
      `Policy guard: unsafe approval target ${firm.transactions.approval.to} (expected USD₮ ${TOKENS.USDT.address}).`,
    );
  }

  // 2. Check current USD₮ allowance to Textile spender
  const allowance = await pub.readContract({
    address: TOKENS.USDT.address,
    abi: erc20Abi,
    functionName: "allowance",
    args: [account.address, firm.quote.spender],
  });

  const swapCalls: { to: Address; data: Hex; value: bigint }[] = [];
  if (allowance < BigInt(firm.quote.takerPays)) {
    if (allowance > 0n) {
      swapCalls.push({
        to: TOKENS.USDT.address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "approve",
          args: [firm.quote.spender, 0n],
        }),
        value: 0n,
      });
    }
    if (firm.transactions.approval) {
      swapCalls.push({
        to: firm.transactions.approval.to,
        data: firm.transactions.approval.data,
        value: BigInt(firm.transactions.approval.value ?? 0),
      });
    }
  }

  if (Date.now() + 5_000 > Date.parse(firm.quote.expiresAt)) {
    throw new Error("Textile quote expired before broadcast. Please retry.");
  }

  swapCalls.push({
    to: firm.transactions.swap.to,
    data: firm.transactions.swap.data,
    value: BigInt(firm.transactions.swap.value ?? 0),
  });

  // 3. Execute approval + Textile FX swap inside Altana Session Key (auto-tagged ERC-8021)
  let swapRes;
  try {
    swapRes = await client.execute({
      session,
      calls: swapCalls,
      chainId: CELO_CHAIN_ID,
    });
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string; relayMessage?: string };
    throw new Error(
      `${e.message ?? String(err)}${e.code ? ` [code=${e.code}]` : ""}${e.relayMessage ? ` [relay=${e.relayMessage}]` : ""}`,
    );
  }

  if (swapRes.status !== "CONFIRMED" || !swapRes.transactionHash) {
    throw new Error(`Swap execution did not confirm (status: ${swapRes.status})`);
  }

  const swapTxObj = await pub.getTransaction({ hash: swapRes.transactionHash });
  const swapAttributionCodes = await verifyAttr(swapTxObj.input);
  if (!swapAttributionCodes.includes(DEFAULT_ATTRIBUTION_TAG)) {
    throw new Error(
      `Attribution verification failed on swap TX ${swapRes.transactionHash}: missing "${DEFAULT_ATTRIBUTION_TAG}" in ERC-8021 calldata suffix.`,
    );
  }

  // Report swap hash to Textile FX
  const textileReport = await (deps.reportSwap ?? reportSwapToTextile)({
    rfqId: firm.rfqId,
    claimToken: firm.claimToken,
    txHash: swapRes.transactionHash,
  });

  // 4. Measure exact received local stablecoin delta (fail if <= 0n; never transfer unverified amounts)
  const buyBalanceAfter = await pub.readContract({
    address: buyToken.address,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account.address],
  });

  const delta = buyBalanceAfter - buyBalanceBefore;
  if (delta <= 0n) {
    throw new Error(
      `Swap ${swapRes.transactionHash} confirmed, but received ${buyToken.symbol} balance delta was ${delta.toString()}; aborting external transfer.`,
    );
  }
  const amountToSend = delta;

  let transferRes;
  try {
    transferRes = await client.execute({
      session,
      calls: [
        {
          to: buyToken.address,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: "transfer",
            args: [recipient, amountToSend],
          }),
          value: 0n,
        },
      ],
      chainId: CELO_CHAIN_ID,
    });
  } catch (err: unknown) {
    const e = err as { message?: string; code?: string; relayMessage?: string };
    throw new Error(
      `Swap succeeded (${swapRes.transactionHash}), but transfer failed: ${e.message ?? String(err)}${e.code ? ` [code=${e.code}]` : ""}${e.relayMessage ? ` [relay=${e.relayMessage}]` : ""}`,
    );
  }

  if (transferRes.status !== "CONFIRMED" || !transferRes.transactionHash) {
    throw new Error(
      `Swap succeeded (${swapRes.transactionHash}), but transfer did not confirm (status: ${transferRes.status ?? "unknown"}).`,
    );
  }

  const finalTxHash = transferRes.transactionHash;
  const txObj = await pub.getTransaction({ hash: finalTxHash });
  const attributionCodes = await verifyAttr(txObj.input);
  if (!attributionCodes.includes(DEFAULT_ATTRIBUTION_TAG)) {
    throw new Error(
      `Attribution verification failed on transfer TX ${finalTxHash}: missing "${DEFAULT_ATTRIBUTION_TAG}" in ERC-8021 calldata suffix.`,
    );
  }
  const localSentDisplay = formatUnits(amountToSend, buyDecimals);
  const rampUrl = buildRipioRampUrl(buyToken, recipient, localSentDisplay);

  logAudit({
    action: "payout_executed",
    status: "success",
    summary: `${params.memo ?? "Contractor payout"}: ${params.usdtAmount} USD₮ -> ${localSentDisplay} ${buyToken.symbol} to ${recipient.slice(0, 10)}...`,
    txHash: finalTxHash,
    corridor: buyToken.symbol,
    recipient,
    usdtSpent: params.usdtAmount,
    localReceived: localSentDisplay,
    attributionCodes,
    details: {
      swapTxHash: swapRes.transactionHash,
      swapAttributionCodes,
      transferTxHash: transferRes.transactionHash,
      textileStatus: textileReport.status,
      ripioRampUrl: rampUrl,
    },
  });

  return {
    swapTxHash: swapRes.transactionHash,
    swapAttributionCodes,
    txHash: finalTxHash,
    corridor: buyToken.symbol,
    usdtSpent: params.usdtAmount,
    localSentDisplay,
    recipient,
    attributionCodes,
    ripioRampUrl: rampUrl,
    textileStatus: textileReport.status,
  };
}

export async function executeBatchPayout(
  items: { corridor: string; usdtAmount: string; recipient: string; memo?: string }[],
  deps: GuardedPayoutDeps = {},
) {
  const results = [];
  for (const item of items) {
    results.push(await executeGuardedPayout(item, deps));
  }
  return results;
}

export async function runPolicyBreachDemo(
  deps: {
    loadSession?: typeof loadActiveSession;
    createClient?: typeof createAltanaClient;
    appendAuditFn?: typeof appendAudit;
  } = {},
) {
  const session = (deps.loadSession ?? loadActiveSession)();
  const client = (deps.createClient ?? createAltanaClient)();
  const logAudit = deps.appendAuditFn ?? appendAudit;

  // Attempt a call to an UNLISTED contract (0x000...dead) with value — must be blocked by Altana session allowlist!
  const disallowedTarget = "0x000000000000000000000000000000000000dEaD" as Address;

  let unexpectedlySucceeded = false;
  let revertTxHash: string | undefined;
  let blockedReason: string | undefined;
  let enforcementLayer: "onchain_revert" | "altana_relay_policy" = "altana_relay_policy";

  try {
    const execResult = (await client.execute({
      session,
      calls: [
        {
          to: disallowedTarget,
          data: "0x",
          value: 1n,
        },
      ],
      chainId: CELO_CHAIN_ID,
    })) as { status?: string; transactionHash?: string } | undefined;

    if (execResult?.status === "REVERTED") {
      revertTxHash = execResult.transactionHash;
      blockedReason = "On-chain transaction reverted (status: REVERTED)";
      enforcementLayer = "onchain_revert";
    } else {
      unexpectedlySucceeded = true;
    }
  } catch (err: unknown) {
    const e = err as { message?: string; transactionHash?: string; code?: string };
    const reason = e?.message ?? String(err);
    const isPolicyOrRevertRejection =
      /not allowed|permission|policy|unauthorized|revert|spend.*limit|NoSpendPermissions|Allowlist/i.test(
        `${reason} ${e?.code ?? ""}`,
      );
    if (!isPolicyOrRevertRejection) {
      throw new Error(
        `Policy breach check aborted due to non-policy/network error (not counted as blocked): ${reason}`,
      );
    }
    blockedReason = reason;
    revertTxHash = e?.transactionHash;
    enforcementLayer = revertTxHash ? "onchain_revert" : "altana_relay_policy";
  }

  if (unexpectedlySucceeded) {
    throw new Error("Unexpectedly succeeded — session guard should have blocked this call.");
  }

  logAudit({
    action: "policy_breach_blocked",
    status: "blocked",
    summary: `Altana Session Key blocked unauthorized call to ${disallowedTarget}`,
    txHash: revertTxHash,
    details: {
      reason: blockedReason,
      enforcementLayer,
      revertTxHash: revertTxHash ?? null,
    },
  });
  return {
    blocked: true,
    enforcementLayer,
    target: disallowedTarget,
    txHash: revertTxHash ?? null,
    message: `BLOCKED (${enforcementLayer}) by Altana Session Policy: ${blockedReason}`,
  };
}

export async function transferCorridorBalance(params: {
  corridor: string;
  recipient: string;
  amount?: string;
  memo?: string;
}) {
  if (!isAddress(params.recipient)) {
    throw new Error(`Invalid recipient EVM address: "${params.recipient}"`);
  }
  const recipient = params.recipient as Address;
  const { account } = requireAdminWallet();
  assertAllowedRecipient(recipient, account.address);
  const token = resolveCorridorToken(params.corridor);
  const session = loadActiveSession();
  const client = createAltanaClient();
  const pub = getCeloPublicClient();

  const [bal, decimals] = await Promise.all([
    pub.readContract({
      address: token.address,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [account.address],
    }),
    getTokenDecimals(token.address, token.decimals),
  ]);
  if (bal <= 0n) {
    throw new Error(`No ${token.symbol} balance to transfer.`);
  }

  const sendAmount = params.amount ? parseUnits(params.amount, decimals) : bal;
  if (sendAmount <= 0n) {
    throw new Error(`Invalid transfer amount: ${params.amount}`);
  }
  if (sendAmount > bal) {
    throw new Error(
      `Insufficient ${token.symbol} balance: has ${formatUnits(bal, decimals)}, requested ${params.amount}.`,
    );
  }

  const res = await client.execute({
    session,
    calls: [
      {
        to: token.address,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: "transfer",
          args: [recipient, sendAmount],
        }),
        value: 0n,
      },
    ],
    chainId: CELO_CHAIN_ID,
  });
  if (res.status !== "CONFIRMED" || !res.transactionHash) {
    throw new Error(`Transfer did not confirm (status: ${res.status ?? "unknown"}).`);
  }
  const txHash = res.transactionHash;
  const txObj = await pub.getTransaction({ hash: txHash });
  const attributionCodes = await verifyTxAttribution(txObj.input);
  if (!attributionCodes.includes(DEFAULT_ATTRIBUTION_TAG)) {
    throw new Error(
      `Attribution verification failed on transfer TX ${txHash}: missing "${DEFAULT_ATTRIBUTION_TAG}" in ERC-8021 calldata suffix.`,
    );
  }
  const localSentDisplay = formatUnits(sendAmount, decimals);

  appendAudit({
    action: "payout_executed",
    status: "success",
    summary: `${params.memo ?? "Corridor disbursement"}: ${localSentDisplay} ${token.symbol} to ${recipient.slice(0, 10)}...`,
    txHash,
    corridor: token.symbol,
    recipient,
    localReceived: localSentDisplay,
    attributionCodes,
  });

  return { txHash, corridor: token.symbol, localSentDisplay, recipient, attributionCodes };
}

export { grantScopedSession, inspectKeystoreSession, previewCorridorQuote, revokeActiveSession };
