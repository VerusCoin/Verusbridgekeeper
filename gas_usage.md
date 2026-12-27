# Bridge 2 relaunch: gas usage and gas-price factor

This report works out the multiplication factor the bridgekeeper should apply to the Ethereum gas price it reports in proof roots (fork 4, `BRIDGE2_RELAUNCH_*` in `constants.js`). The goal is for vETH exports under the new contracts to keep the same fee-to-cost margin they had under the old contracts.

## 1. How the daemon charges a user for an export to vETH

Traced in `VerusCoin`, for a plain `sendcurrency ... "exportto":"veth"` with no conversion:

1. **Gas price.** The daemon takes `gasprice` from the proof root of the last confirmed notarization, `proofRoots[veth].gasPrice` (`src/rpc/pbaasrpc.cpp:12520-12527`). The bridgekeeper puts that value there: wei / 10, in satoshis. So `"10.00000000"` means 10 gwei. At notarization time the daemon also copies it into `currencyState.conversionPrice[0]` (`src/pbaas/notarization.cpp:7229-7233`), which is what consensus checks use.
2. **Gas units.** The daemon uses `transactionimportfee` from the vETH definition, which is 1,400,000:
   ```cpp
   // src/rpc/pbaasrpc.cpp:12556 (and 12367 on the convert path)
   NativeGasToReserveRaw(offChainDef.GetTransactionImportFee()
                         << (offChainDef.proofProtocol == PROOF_ETHNOTARIZATION ? 0 : 1), feeConversionRate);
   ```
   **The fee is not doubled for ETH.** The shift is `0` for `PROOF_ETHNOTARIZATION`; only non-ETH PBaaS chains get `<< 1` (×2).
3. **Conversion.** `NativeGasToReserveRaw` (`src/core_write.cpp:648`) computes
   `importfee_sats × (gasprice_sats / 10^6) / (10^8 × 1000)`, which works out to
   **vETH fee = 1,400,000 gas × gasprice (gwei) × 10⁻⁹ ETH**.
   Example: at 10 gwei, 1,400,000 × 10 gwei = 0.014 vETH.
4. **CLI buffer.** On the direct-send path `sendcurrency` adds **+10%** (`pbaasrpc.cpp:12559-12562`). On the convert-then-send path it adds **+50%** (`pbaasrpc.cpp:12379-12384`).
5. **Fee currency.** The vETH amount is converted into the fee currency (for example VRSC) at the Bridge.vETH price (`ReserveToNativeRaw(..., reversePriceInFeeCur)`). The Verus-side transfer fee (`CalculateTransferFee`) is charged separately and does not pay for Ethereum gas.
6. **Consensus minimum.** Validation (`pbaas.cpp:6044`, `reserves.cpp:3856`) requires only **1×** `1,400,000 × gasprice`. The +10% is a wallet default, not a rule, so another wallet can pay just 1×.

So the vETH paid per transfer, in "real" Ethereum gas, is:

```
gas units funded = 1,400,000 × F × (1.0 consensus minimum | 1.1 CLI)
```

where `F` is the factor the bridgekeeper applies to the block's gas price before reporting it. Fork 3 uses **F = 1.2**: `gasPriceInSATS * 12 / 10`, with a floor of 1 gwei.

The assumed `1,400,000 × 2 = 2,800,000` does **not** happen for vETH. Under the old contracts the effective funding was 1,400,000 × 1.2 × 1.1 = **1,848,000 gas** per transfer, or 1,680,000 at the consensus minimum.

## 2. Gas costs: old contracts (mainnet)

| Step | Gas |
|---|---|
| Notarization (8 signatures) | 376,751 |
| Notarization (8 signatures) | 376,751 |
| submitImports, 1 transfer | 1,148,352 |
| **Total, 1 transfer** | **1,901,854** |

## 3. Gas costs: new contracts (measured on testnet)

### Notarizations
Typical cost is 363,870 to 367,177 with 2 signatures; the median is about 364,100. The outliers (422,688 cold first call, 770,461) are excluded. For mainnet with 8 signatures, **376,751** is used, matching the old contracts.

### submitImports, cost per extra transfer

| Measurement | Calculation | Gas per extra transfer |
|---|---|---|
| 6 transfers vs 1 | (2,671,370 − 1,619,828) / 5 | **210,308** |
| 14 transfers vs 1 | (4,134,786 − 1,619,828) / 13 | **193,458** |
| 14 vs 6 (marginal) | (4,134,786 − 2,671,370) / 8 | 182,927 |
| Least-squares fit of all 3 | — | 192,479 (intercept 1,461,311) |

The two estimates differ by **8.7%**, not "a few percent". The cost per extra transfer falls as the batch grows, because the first transfers pay cold-storage and setup costs. The 1-transfer base also varies: 1,619,828 cold versus 1,474,829 warm. To stay conservative, the estimates below use the 1→6 figure of 210,308.

| submitImports, 40 transfers | Calculation | Gas |
|---|---|---|
| Conservative | 1,619,828 + 39 × 210,308 | **9,821,856** |
| Using the 1→14 slope | 1,619,828 + 39 × 193,458 | 9,164,702 |

Both fit under `submitImportMaxGas` (16,000,000) and the EIP-7825 per-transaction cap (16,777,216).

### approveOrRejectAcceptedImport: how many votes are needed

From `PendingImports.sol:452`: `quorum = (notaryCount >> 1) + 1`. The vETH definition lists **15 notaries**, so quorum = (15 >> 1) + 1 = 7 + 1 = **8**. The 8th approval executes the import and deletes the pending record. Any later voters hit `require(storageGlobal[pendingKey].length != 0)`, and the bridgekeeper skips imports that are no longer pending (`ethInteractor.js:2496`). Mainnet therefore has **1 first vote, 6 middle votes and 1 final vote that also executes**. (On testnet, 2 or 3 notaries gives quorum 2, which matches the 2 votes observed.)

Measured with 1 transfer: first vote 185,900 (and 183,028), final vote plus release 412,032 (and 372,314). The cost of a middle vote was not observed. It is taken as **185,900**, the first-vote cost. That is an upper bound: a middle vote updates an existing bitmap slot instead of creating it, which saves about 17k.

| Approvals, 1 transfer (mainnet) | Gas |
|---|---|
| 7 × 185,900 (first + 6 middle) | 1,301,300 |
| 1 × 412,032 (final + release) | 412,032 |
| **Total** | **1,713,332** |

**Approvals for 40 transfers: estimated from the code, not measured.** Every vote decodes the whole pending record (`_loadPendingImport`). Each `PackedSend` is 5 ABI words, which is 5 cold storage slots (5 × 2,100 gas) plus decoding, so about **11.5k gas per transfer, per vote**. The final vote also decodes the execution copy (another ~11.5k per transfer) and pays the transfer out (about 35k per ERC-20 mint or transfer, or per ETH send to a new account). Storage-deletion refunds are ignored, which is conservative.

| Approvals, 40 transfers (estimated) | Calculation | Gas |
|---|---|---|
| Middle or first vote | 185,900 + 39 × 11,500 | 634,400 |
| Final vote + release | 412,032 + 39 × (2 × 11,500 + 35,000) | 2,674,032 |
| **Total (7 + 1 votes)** | 7 × 634,400 + 2,674,032 | **7,114,832** |

To replace these estimates with real data, record the approval gas for the 14-transfer import (txid `0x5f42b8…3fa55`).

### Totals per export (mainnet, new contracts)

| | 1 transfer | 40 transfers (max: 2 × `MAX_ETH_TRANSFER_EXPORTS_PER_BLOCK_POST_BRIDGE_CLEANUP` = 20) |
|---|---|---|
| 2 notarizations | 753,502 | 753,502 |
| submitImports | 1,619,828 | 9,821,856 |
| Approvals (quorum 8) | 1,713,332 | 7,114,832 |
| **Total** | **4,086,662** | **17,690,190** |
| **Gas per transfer** | **4,086,662** | **442,255** |

## 4. Margins and the factor

Fees grow with the number of transfers, but most of the cost is fixed per export. **The worst case is a 1-transfer export**, so the factor is set from that case. Old-contract data exists only for 1 transfer anyway.

Margin = gas funded per transfer ÷ gas spent per transfer:

| | Gas funded per transfer | 1-transfer cost | Margin (consensus 1×) | Margin (CLI 1.1×) |
|---|---|---|---|---|
| Old contracts, F = 1.2 | 1,680,000 / 1,848,000 | 1,901,854 | 0.883 | 0.972 |
| New contracts, F = 1.2 (no change) | 1,680,000 / 1,848,000 | 4,086,662 | 0.411 | 0.452 |
| **New contracts, F = 2.6** | 3,640,000 / 4,004,000 | 4,086,662 | **0.891** | **0.980** |
| New contracts, F = 2.6, 40 transfers | 3,640,000 / 4,004,000 | 442,255 | 8.23 | 9.05 |

A margin below 1.0 is only possible because the reported gas price is the price paid by a mid-block transaction, which is usually above what the bridgekeeper actually pays (base fee plus a small tip). The relative margin is what matters here, and the reference is the old one.

**To keep the same margin as before:**

```
F_new = F_old × (new 1-transfer cost / old 1-transfer cost)
      = 1.2 × 4,086,662 / 1,901,854
      = 1.2 × 2.1488
      = 2.579   →  rounded up to 2.6 (NUMERATOR 260, DENOMINATOR 100)
```

With the warm submitImports base (1,474,829), the ratio is 2.073 and F is 2.487, so 2.6 covers both cases.

**Superseded by section 5:** this factor matched the old margin on the *total* fee, but the notaries only get part of it.

**If you want the 1.47× margin you thought the old ×2 gave** (2,800,000 / 1,901,854 = 1.472):
`F = 1.472 × 4,086,662 / 1,400,000 = 4.30` at the consensus minimum, or `3.91` with the CLI's +10%.

## 5. Why 2.6 is not enough: the notaries get only part of the fee

The 2.6 above keeps the margin of the *total* fee. The notaries, who pay for every call (notarizations, `submitImports`, approvals), only get the notary pool's share. `calulateGasFees` / `setClaimableFees` (`Imports.sol`) split the fee `T` as:

```
N = 1.4 × (G_release + GAS_BASE_COST_FOR_NOTARYS + refunds × 20,000) × (basefee + MAX_TIP)

if T ≤ 1.0625·N :  notary pool = T
else            :  notary pool = N + (T − N)/3      proposer 1/3, exporter 1/6, VERUS_USAGE_CONTRACT 1/6 of (T − N)
```

`G_release` is the gas used inside `executePendingImport`, about 226,000 for 1 transfer (final vote + release 412,032 minus a plain vote 185,900).

With the old `GAS_BASE_COST_FOR_NOTARYS = 1,100,000` (sized for the old contracts), `N ≈ 1,856,400 × (b + 1 gwei)`. At high gas the pool tends to `T/3 + 2N/3`. Covering the 1-transfer cost plus 20% (4,086,662 × 1.2 = 4,903,994 gas) would then need:

```
F × 1,400,000 / 3 + (2/3) × 1,856,400 ≥ 4,903,994   →   F ≥ 7.86
```

That is more than three times what users pay at 2.6.

### Fix: size N to the real notary cost, and set F so the fee covers it

`GAS_BASE_COST_FOR_NOTARYS` should cover the notaries' gas outside the release (`G_release` is already measured):

| Notary gas outside `executePendingImport`, 1 transfer | Gas |
|---|---|
| 2 notarizations | 753,502 |
| submitImports (cold) | 1,619,828 |
| 8 approval votes (vote part only) | 8 × 185,900 = 1,487,200 |
| **Total** | **3,860,530 → 3,900,000** |

Then `N = 1.4 × (226,000 + 3,900,000) × (b + 1 gwei) ≈ 5,776,400 × (b + 1 gwei)`, which is more than the cost plus 20% at any gas price. The pool now gets at least `min(T, N)`:

- When `T > 1.0625·N`, the pool gets `T/3 + 2N/3 ≥ N`, so the cost is covered.
- When `T ≤ 1.0625·N`, the pool gets all of `T`. So `T` itself must cover the cost plus 20%:

```
F × 1,400,000 ≥ 4,086,662 × 1.2 = 4,903,994   →   F ≥ 3.503   →   F = 3.6 (NUMERATOR 360, DENOMINATOR 100)
```

This uses the consensus minimum (1×). The CLI's +10% adds to the margin.

For a 1-transfer export at F = 3.6, `T = 5,040,000·b < 1.0625·N`, so the notary pool receives the whole fee. The proposer, exporter and `VERUS_USAGE_CONTRACT` are only paid when an export's fees exceed `1.0625·N`. That happens in multi-transfer exports, because the fee grows by 1,400,000 × F per transfer and `N` grows only by the release gas. Example, 2 transfers: `T ≈ 10.08M·b`, `N ≈ 5.9M·(b+1)`, split applies, pool ≈ 7.3M·b against a cost × 1.2 of about 5.2M·b.

**Minimum gas price: kept at 1 gwei** (`BRIDGE2_RELAUNCH_MIN_GAS_SATS: 100000000`). The floor is applied after the multiplier, so the reported price is `max(gas read × 3.6, 1 gwei)`. Choosing the floor is a policy decision about how much extra users pay when gas is cheap.

At today's mainnet price of about 0.1 gwei, the reported gas is 0.1 × 3.6 = 0.36 gwei. That is below the floor, so the floor sets the fee. Because `MAX_TIP` adds a fixed 1 gwei to `N`, the notary pool gets the whole fee at these prices.

| Floor | User pays per transfer (ETH ≈ $2,420) | Margin over a 1-transfer export at 0.1 gwei | Floor applies when gas is below |
|---|---|---|---|
| 0.5 gwei | 0.0007 ETH (~$1.69) | 1.7× | 0.14 gwei |
| **1 gwei (chosen, same as fork 3)** | **0.0014 ETH (~$3.39)** | **3.4×** | **0.28 gwei** |
| 3 gwei (old floor × 3.6 / 1.2) | 0.0042 ETH (~$10.16) | 10.3× | 0.83 gwei |

At 0.1 gwei the real cost is about $0.99 for a 1-transfer export. From 0.28 gwei up, the ×3.6 factor sets the price.

## 6. Values set

`Verusbridgekeeper/constants.js`:

```js
BRIDGE2_RELAUNCH_GAS_MULTIPLIER_NUMERATOR: 360,
BRIDGE2_RELAUNCH_GAS_MULTIPLIER_DENOMINATOR: 100,   // ×3.6 = 1-transfer notary cost + 20%
BRIDGE2_RELAUNCH_MIN_GAS_SATS: 100000000,           // 1.00000000 gwei floor (same as fork 3)
```

`Verus-Ethereum-contracts/contracts/Libraries/VerusConstants.sol`:

```solidity
uint256 constant GAS_BASE_COST_FOR_NOTARYS = 3900000;   // was 1,100,000 (old contracts)
```

The two values go together. With the old 1,100,000 in the contract, ×3.6 leaves the notary pool short at high gas (it would need ×7.86).

`ETH_BRIDGE2_RELAUNCH_HEIGHT` and `TESTNET_ETH_BRIDGE2_RELAUNCH_HEIGHT` are still placeholders. Every notary must run identical values, because `checkProofRoot` requires an exact gas-price match from this height on.

## 7. Open items

- The cost of a middle approval vote, and all approval costs for more than 1 transfer, are estimates. Measuring the approvals for the 6- and 14-transfer imports would confirm the 40-transfer figures.
- The submitImports cost per extra transfer varies by 8.7% between samples (210k vs 193k). The conservative figure was used.
- Mainnet notarization cost under the new contracts is taken to equal the old 376,751. The new contract with 2 signatures (~364k) is slightly cheaper than that.
