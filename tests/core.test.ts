import test from "node:test";
import assert from "node:assert/strict";
import { attributionCodes, attributionTag, parseAttribution } from "@altananetwork/sdk";
import { encodeFunctionData, erc20Abi, type Hex } from "viem";
import {
  APP_CODE,
  buildRipioRampUrl,
  DEFAULT_ATTRIBUTION_TAG,
  resolveCorridorToken,
  TOKENS,
} from "../src/config.js";
import { buildDefaultPermissions } from "../src/altana.js";

test("ERC-8021 attribution tag roundtrip includes celo_6c45c5df7df6", () => {
  const codes = attributionCodes([APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
  assert.deepEqual(codes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);

  const suffix = attributionTag(codes);
  const baseCalldata = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: ["0x000000000000000000000000000000000000dEaD", 1000n],
  });
  const tagged = `${baseCalldata}${suffix.slice(2)}` as Hex;
  const parsed = parseAttribution(tagged);
  assert.ok(parsed);
  assert.deepEqual(parsed.codes, ["altana", APP_CODE, DEFAULT_ATTRIBUTION_TAG]);
});

test("Corridor resolution and Ripio ramp URL builder", () => {
  const brl = resolveCorridorToken("wBRL");
  assert.equal(brl.address, TOKENS.wBRL.address);

  const ramp = buildRipioRampUrl(brl, "0x000000000000000000000000000000000000dEaD", "10");
  assert.ok(ramp?.includes("chain=42220"));
  assert.ok(ramp?.includes("token=WBRL"));
});

test("Altana default session permissions scope contracts and USD₮ cap", () => {
  const perms = buildDefaultPermissions("5", "week");
  assert.ok(perms.calls.length >= 8);
  assert.equal(perms.spend[0].limit, 5_000_000n);
  assert.equal(perms.spend[0].period, "week");
});
