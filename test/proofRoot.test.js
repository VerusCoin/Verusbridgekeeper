const { test } = require('node:test');
const assert = require('node:assert/strict');

const constants = require('../constants');
const proofRoot = require('../proofRoot.js');

// Real data captured from the live VRSCTEST bridge, Sepolia block 11502143. The block's
// representative transaction gas price is 1076050848 wei, so 107605084 Verus satoshis.
// The proof root the notary network actually notarised for this block carried a gas price
// of 5.0, and its stateroot and blockhash match what the bridgekeeper recomputes.
const LIVE = {
    height: 11502143,
    gasPriceInSats: BigInt(107605084),
    networkGasPrice: 5.0,       // pre fork rule, what every notary produces today
    forkGasPrice: 1.291261      // fork 2 / 3 rule, what an ungated node would demand
};

const H1 = constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT;
const H2 = constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT2;
const H3 = constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT3;

// Regression: with fork 2 / 3 inactive, which is how this ships, the bridgekeeper must
// accept the gas price the notary network actually produces, and must propose the same
// value itself. Before this fix checkProofRoot demanded 1.29126100 here and rejected every
// proof root on the network, so no notarisation could be confirmed.
test('accepts and reproduces the gas price the live network notarises', () => {
    assert.equal(
        proofRoot.gasPriceForHeight(LIVE.height, LIVE.gasPriceInSats, 'VRSCTEST'),
        "5.00000000");

    assert.equal(
        proofRoot.isAcceptableGasPrice(LIVE.height, LIVE.gasPriceInSats, LIVE.networkGasPrice, 'VRSCTEST'),
        true);
});

test('fork 2 and 3 stay inactive by default', () => {
    assert.equal(constants.ETH_GAS_REDUCTION_FORK23_ACTIVE, false);
    assert.equal(proofRoot.gasPriceRule(LIVE.height, 'VRSCTEST'), proofRoot.RULE.FORK1);
    assert.equal(proofRoot.gasPriceRule(H3 + 1000, 'VRSCTEST'), proofRoot.RULE.FORK1);
});

// Regression: the nested check1 / check2 / check3 cascade only evaluated check2 when
// check1 was true, and since H2 > H1 that made it unreachable. Everything from H1 to H3
// fell through to an unconditional pass, so any gas price at all was accepted there.
test('every fork band is reachable when the fork is active', () => {
    const bands = (height, ticker) => proofRoot.gasPriceRule(height, ticker, true);

    for (const [ticker, f1, f2, f3] of [
        ['VRSCTEST', H1, H2, H3],
        ['VRSC', constants.ETH_GAS_REDUCTION_HEIGHT, constants.ETH_GAS_REDUCTION_HEIGHT2, constants.ETH_GAS_REDUCTION_HEIGHT3]
    ]) {
        assert.equal(bands(f1 - 1, ticker), proofRoot.RULE.PRE_FORK1, `${ticker} below fork 1`);
        assert.equal(bands(f1, ticker), proofRoot.RULE.FORK1, `${ticker} at fork 1`);
        assert.equal(bands(f2 - 1, ticker), proofRoot.RULE.FORK1, `${ticker} below fork 2`);
        assert.equal(bands(f2, ticker), proofRoot.RULE.FORK2, `${ticker} at fork 2`);
        assert.equal(bands(f3 - 1, ticker), proofRoot.RULE.FORK2, `${ticker} below fork 3`);
        assert.equal(bands(f3, ticker), proofRoot.RULE.FORK3, `${ticker} at fork 3`);
    }
});

// When the fork does activate it has to tolerate a mixed network, otherwise whoever
// upgrades first is isolated exactly as happened here.
test('an active fork accepts both the new and the old gas price, but not junk', () => {
    const accepts = (value) =>
        proofRoot.isAcceptableGasPrice(LIVE.height, LIVE.gasPriceInSats, value, 'VRSCTEST', true);

    assert.equal(proofRoot.gasPriceForHeight(LIVE.height, LIVE.gasPriceInSats, 'VRSCTEST', true), "1.29126100");
    assert.equal(accepts(LIVE.forkGasPrice), true, 'upgraded notary');
    assert.equal(accepts(LIVE.networkGasPrice), true, 'not yet upgraded notary');
    assert.equal(accepts(2.5), false, 'unrelated value must still be rejected');
    assert.equal(accepts(undefined), false, 'missing gas price must not throw');
});

// Regression: getProofRoot and checkProofRoot each carried their own copy of these
// formulas and had already drifted apart in the fork 2 band, so a node could reject the
// very value it would have proposed itself.
test('what we propose is always what we accept', () => {
    const heights = [H1 - 1, H1, H1 + 1, H2 - 1, H2, H2 + 1, H3 - 1, H3, H3 + 1, LIVE.height];
    const sampleSats = [BigInt(0), BigInt(1), BigInt(83333333), BigInt(107605084), BigInt(499999999), BigInt(500000000), BigInt(1000000000)];

    for (const active of [false, true]) {
        for (const height of heights) {
            for (const sats of sampleSats) {
                const proposed = proofRoot.gasPriceForHeight(height, sats, 'VRSCTEST', active);
                assert.equal(
                    proofRoot.isAcceptableGasPrice(height, sats, proposed, 'VRSCTEST', active),
                    true,
                    `height ${height}, sats ${sats}, fork active ${active} proposed ${proposed}`);
            }
        }
    }
});

test('each rule applies its own floor', () => {
    const R = proofRoot.RULE;

    assert.equal(proofRoot.gasPriceForRule(R.PRE_FORK1, BigInt(999999999)), "10.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.PRE_FORK1, BigInt(1000000000)), "10.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.PRE_FORK1, BigInt(2500000000)), "25.00000000");

    assert.equal(proofRoot.gasPriceForRule(R.FORK1, BigInt(499999999)), "5.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.FORK1, BigInt(500000000)), "5.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.FORK1, BigInt(700000000)), "7.00000000");

    // 83333333 * 12 / 10 is 99999999, just under the floor
    assert.equal(proofRoot.gasPriceForRule(R.FORK3, BigInt(83333333)), "1.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.FORK3, BigInt(83333334)), "1.00000000");
    assert.equal(proofRoot.gasPriceForRule(R.FORK3, BigInt(100000000)), "1.20000000");

    // fork 2 and fork 3 are the same number, they only ever differed in how they were checked
    for (const sats of [BigInt(0), BigInt(83333333), BigInt(107605084), BigInt(1000000000)]) {
        assert.equal(proofRoot.gasPriceForRule(R.FORK2, sats), proofRoot.gasPriceForRule(R.FORK3, sats));
    }
});

// Regression: both callers indexed block.transactions[Math.ceil(length / 2)], which is off
// the end of the array for a one transaction block and for an empty one, so getbestproofroot
// errored out for that height instead of returning a proof root.
test('representative transaction index handles degenerate blocks', () => {
    assert.equal(proofRoot.representativeTransactionIndex(1), 0);
    assert.throws(() => proofRoot.representativeTransactionIndex(0), /no transactions/);

    // unchanged for every real block, so this is not a consensus change
    for (let txCount = 2; txCount < 500; txCount++) {
        const index = proofRoot.representativeTransactionIndex(txCount);
        assert.equal(index, Math.ceil(txCount / 2), `txCount ${txCount}`);
        assert.ok(index < txCount, `txCount ${txCount} index in range`);
    }
});

// Regression: checkProofRoot built a proof root without power and wrote it into the block
// cache shared with getProofRoot, so a proof root handed back to the daemon could silently
// lose its power field entirely.
test('proof roots always carry power and have one shape', () => {
    // the real Sepolia 11502143 block hashes, as web3 returns them
    const block = {
        number: LIVE.height,
        stateRoot: '0xb3e7df608ab29b11d05fcbfda5576be64a642a481f89f78917f0f8c077a31dc2',
        hash: '0x23aff88dfd85946677fe6b3c0c273470c32145f548b39f5196023279278a7fe0',
        totalDifficulty: '0'
    };

    const produced = proofRoot.buildProofRoot(block, "5.00000000", 'iCtawpxUiCc2sEupt7Z4u8SDAncGZpgSKm');
    const validated = proofRoot.buildProofRoot(block, "5.00000000", 'iCtawpxUiCc2sEupt7Z4u8SDAncGZpgSKm');

    assert.deepEqual(produced, validated);
    assert.ok(Object.prototype.hasOwnProperty.call(produced, 'power'), 'power must be present');
    assert.equal(produced.power, '0');
    assert.equal(produced.height, LIVE.height);
    assert.equal(produced.version, constants.ETH_NOTARIZATION_DEFAULT_VERSION);
    assert.equal(produced.type, constants.ETH_NOTARIZATION_DEFAULT_TYPE);

    // stored byte reversed and without the hex leader, matching the proof root the
    // network notarised for this block
    assert.equal(produced.stateroot, 'c21da377c0f8f01789f7891f482a644ae66b57a5fdcb5fd0119bb28a60dfe7b3');
    assert.equal(produced.blockhash, 'e07f8a2779320296519fb348f54521c37034270c3c6bfe77669485fd8df8af23');
});
