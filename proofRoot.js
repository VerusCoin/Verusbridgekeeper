const constants = require('./constants');
const util = require('./utils.js');

// Single source of truth for how a vETH proof root is built and how its gas price is
// derived and validated. getProofRoot() and checkProofRoot() in ethInteractor.js both use
// this, so the value we propose can never drift from the value we accept. This module is
// pure: no web3, no I/O, no shared state, so the rules can be unit tested directly.

// Gas price rules, oldest first. Each one applied from its fork height until the next.
const RULE = Object.freeze({
    PRE_FORK1: 'PRE_FORK1',
    FORK1: 'FORK1',
    FORK2: 'FORK2',
    FORK3: 'FORK3'
});

const FORK_HEIGHT = Object.freeze({
    1: { VRSCTEST: constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT,  VRSC: constants.ETH_GAS_REDUCTION_HEIGHT  },
    2: { VRSCTEST: constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT2, VRSC: constants.ETH_GAS_REDUCTION_HEIGHT2 },
    3: { VRSCTEST: constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT3, VRSC: constants.ETH_GAS_REDUCTION_HEIGHT3 }
});

const forkHeight = (fork, ticker) => FORK_HEIGHT[fork][ticker === "VRSCTEST" ? "VRSCTEST" : "VRSC"];

// The fork23Active flag is a parameter rather than a direct constant read because
// constants.js is frozen and the tests need to exercise both the active and inactive
// paths. Production callers omit it and get the constant.

// Which gas price rule applies at a given ETH block height. Note the fork 2 and 3 bands
// are unreachable while the fork is inactive, which is deliberate: see the comment on
// ETH_GAS_REDUCTION_FORK23_ACTIVE in constants.js.
const gasPriceRule = (height, ticker, fork23Active = constants.ETH_GAS_REDUCTION_FORK23_ACTIVE) => {
    const blockHeight = parseInt(height);

    if (blockHeight < forkHeight(1, ticker)) return RULE.PRE_FORK1;
    if (!fork23Active) return RULE.FORK1;
    if (blockHeight >= forkHeight(3, ticker)) return RULE.FORK3;
    if (blockHeight >= forkHeight(2, ticker)) return RULE.FORK2;

    return RULE.FORK1;
}

// gasPriceInSats is the block's representative transaction gas price in Verus satoshis,
// i.e. wei / 10. Returns the Verus float string that goes into the proof root.
const gasPriceForRule = (rule, gasPriceInSats) => {
    const sats = BigInt(gasPriceInSats);

    switch (rule) {
        case RULE.PRE_FORK1:
            return sats < BigInt(1000000000) ? "10.00000000" : util.uint64ToVerusFloat(sats);
        case RULE.FORK1:
            return sats < BigInt(500000000) ? "5.00000000" : util.uint64ToVerusFloat(sats);
        // fork 2 and fork 3 produce the same number. They only ever differed in how the
        // old code checked it, so both are kept to keep the bands legible.
        case RULE.FORK2:
        case RULE.FORK3: {
            const adjustedGas = sats * BigInt(12) / BigInt(10);
            return adjustedGas < BigInt(100000000) ? "1.00000000" : util.uint64ToVerusFloat(adjustedGas);
        }
        default:
            throw new Error("[proofRoot] unknown gas price rule: " + rule);
    }
}

// The gas price we put on the proof roots we propose.
const gasPriceForHeight = (height, gasPriceInSats, ticker, fork23Active = constants.ETH_GAS_REDUCTION_FORK23_ACTIVE) => {
    return gasPriceForRule(gasPriceRule(height, ticker, fork23Active), gasPriceInSats);
}

// The gas price we accept on proof roots proposed by other notaries.
//
// Below the fork 2 and 3 bands anything is accepted, which is what this code has always
// done. Inside those bands the rule's own value is accepted and so is the pre fork value,
// so that an activation can roll out across a mixed network instead of isolating whoever
// upgrades first.
const isAcceptableGasPrice = (height, gasPriceInSats, gasPriceToCheck, ticker, fork23Active = constants.ETH_GAS_REDUCTION_FORK23_ACTIVE) => {
    const rule = gasPriceRule(height, ticker, fork23Active);

    if (rule === RULE.PRE_FORK1 || rule === RULE.FORK1) return true;

    // A proof root that reaches a checked band without a usable gas price is not valid.
    // Guarded because convertToInt64(undefined) yields "NaN", which BigInt() throws on.
    let normalised;
    try {
        normalised = util.uint64ToVerusFloat(BigInt(util.convertToInt64(gasPriceToCheck)));
    } catch (e) {
        return false;
    }

    return normalised === gasPriceForRule(rule, gasPriceInSats) ||
           normalised === gasPriceForRule(RULE.FORK1, gasPriceInSats);
}

// Index of the transaction whose gas price represents the block. For blocks of two or
// more transactions this is unchanged from the original Math.ceil(length / 2), so it is
// not a consensus change. It only fixes the degenerate cases, which used to index past
// the end of the array and throw.
const representativeTransactionIndex = (txCount) => {
    if (txCount < 1) {
        throw new Error("[proofRoot] block has no transactions to take a gas price from");
    }
    if (txCount === 1) return 0;

    return Math.ceil(txCount / 2);
}

const reverseHexBytes = (hexString) => {
    return util.removeHexLeader(hexString).match(/[a-fA-F0-9]{2}/g).reverse().join('');
}

// One proof root shape for both the producing and the validating path. Previously each
// built its own object and checkProofRoot's was missing power, which then leaked into the
// shared block cache and out to the daemon.
const buildProofRoot = (block, gasprice, systemId) => {
    return {
        height: block.number,
        version: constants.ETH_NOTARIZATION_DEFAULT_VERSION,
        type: constants.ETH_NOTARIZATION_DEFAULT_TYPE,
        systemid: systemId,
        stateroot: reverseHexBytes(block.stateRoot),
        blockhash: reverseHexBytes(block.hash),
        power: BigInt(block?.totalDifficulty || '0').toString(16),
        gasprice
    };
}

exports.RULE = RULE;
exports.gasPriceRule = gasPriceRule;
exports.gasPriceForRule = gasPriceForRule;
exports.gasPriceForHeight = gasPriceForHeight;
exports.isAcceptableGasPrice = isAcceptableGasPrice;
exports.representativeTransactionIndex = representativeTransactionIndex;
exports.buildProofRoot = buildProofRoot;
