'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const interactor = require('../../ethInteractor.js');
const cache = require('../../cache/apicalls.js');
const constants = require('../../constants.js');
const { _internal } = interactor;

const HEAD = 30000100;
const hash = (byte) => '0x' + byte.repeat(32);
const block = (number, byte, parentByte = '00') => ({
    number, hash: hash(byte), parentHash: hash(parentByte), stateRoot: hash('5' + byte[1]), timestamp: 1000 + number * 12,
    transactions: [], baseFeePerGas: '20000000000',
});

function useProvider(t, { blocks = {}, contract = null, account = null } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = { getBlock: [], isListening: 0, blocks };
    const web3 = { eth: {
        net: { isListening: async () => { calls.isListening++; return true; } },
        getBlock: async (tag) => {
            calls.getBlock.push(tag);
            return calls.blocks[tag] ?? null;
        },
    } };
    _internal.setStateForTest({ web3, provider: {}, settings: {}, delegatorContract: contract, account });
    return calls;
}

async function head(calls, headBlock) {
    calls.blocks.latest = headBlock;
    await _internal.pollHead();
    calls.getBlock.length = 0;
}

function notaryContract(mainOf) {
    const reads = { notaries: 0, mappings: [] };
    const contract = { methods: {
        notaries: (index) => ({ call: async () => { reads.notaries++; return 'i' + index; } }),
        notaryAddressMapping: (iAddress) => ({ call: async () => {
            const index = Number(iAddress.slice(1));
            reads.mappings.push(index);
            return mainOf(index);
        } }),
    } };
    return { contract, reads };
}

test.before(async () => {
    interactor.InteractorConfig.init('VRSC', false, false, false, false, false);
    await Promise.all([cache.initApiCache(), cache.initBlockCache()]);
});
test.beforeEach(() => cache.clearCachedApis());

test('getBestProofRoot reads each block once while the heads connect, and again after a head is replaced', async (t) => {
    const calls = useProvider(t, { blocks: { [HEAD - 30]: block(HEAD - 30, '70'), [HEAD - 29]: block(HEAD - 29, '71') } });
    await head(calls, block(HEAD, 'aa'));

    const first = (await interactor.getBestProofRoot([{ proofroots: [] }])).result;
    assert.deepEqual(calls.getBlock, [HEAD - 30]);
    assert.equal(first.laststableproofroot.height, HEAD - 30);
    assert.deepEqual(first.latestproofroot, first.laststableproofroot);

    const roots = [first.laststableproofroot];
    for (let i = 0; i < 3; i++) {
        const again = (await interactor.getBestProofRoot([{ proofroots: roots }])).result;
        assert.deepEqual(again.validindexes, [0]);
        assert.equal(again.bestindex, 0);
        assert.deepEqual(again.laststableproofroot, first.laststableproofroot);
    }
    assert.deepEqual(calls.getBlock, [HEAD - 30]);

    await head(calls, block(HEAD + 1, 'ab', 'aa'));
    const next = (await interactor.getBestProofRoot([{ proofroots: roots }])).result;
    assert.deepEqual(next.validindexes, [0]);
    assert.equal(next.laststableproofroot.height, HEAD - 29);
    assert.deepEqual(calls.getBlock, [HEAD - 29]);

    await head(calls, block(HEAD + 1, 'bb', 'aa'));
    const afterReplace = (await interactor.getBestProofRoot([{ proofroots: roots }])).result;
    assert.deepEqual(afterReplace.validindexes, [0]);
    assert.deepEqual(calls.getBlock.slice().sort(), [HEAD - 30, HEAD - 29]);

    calls.getBlock.length = 0;
    await interactor.getBestProofRoot([{ proofroots: roots }]);
    assert.deepEqual(calls.getBlock, []);
});

test('getBestProofRoot refuses a proof root whose block was replaced', async (t) => {
    const calls = useProvider(t, { blocks: { [HEAD - 30]: block(HEAD - 30, '70') } });
    await head(calls, block(HEAD, 'aa'));
    const roots = [(await interactor.getBestProofRoot([{ proofroots: [] }])).result.laststableproofroot];

    calls.blocks[HEAD - 30] = block(HEAD - 30, '7f');
    await head(calls, block(HEAD, 'bb'));
    const result = (await interactor.getBestProofRoot([{ proofroots: roots }])).result;
    assert.deepEqual(result.validindexes, []);
    assert.equal(result.bestindex, -1);
    assert.notDeepEqual(result.laststableproofroot, roots[0]);
    assert.deepEqual(calls.getBlock, [HEAD - 30]);
});

test('getBestProofRoot reads the blocks in every command while no head is known to be recent', async (t) => {
    const calls = useProvider(t, { blocks: { [HEAD - 30]: block(HEAD - 30, '70') } });
    await head(calls, block(HEAD, 'aa'));
    const roots = [(await interactor.getBestProofRoot([{ proofroots: [] }])).result.laststableproofroot];
    calls.getBlock.length = 0;

    const realNow = Date.now;
    Date.now = () => realNow() + 60000;
    try {
        await interactor.getBestProofRoot([{ proofroots: roots }]);
        await interactor.getBestProofRoot([{ proofroots: roots }]);
    } finally {
        Date.now = realNow;
    }
    assert.ok(calls.getBlock.length >= 2);
    assert.ok(calls.getBlock.every(height => height === HEAD - 30));
});

test('getExports uses its stored result for the same input and end block, for more than one input', async (t) => {
    const reads = [];
    const contract = { methods: {
        exportHeights: () => ({ call: async () => { reads.push('exportHeights'); return '0'; } }),
        getReadyExportsByRange: () => ({ call: async () => { reads.push('getReadyExportsByRange'); return []; } }),
    } };
    const calls = useProvider(t, { blocks: { 200: block(200, 'c8'), 300: block(300, 'c9') }, contract });
    await head(calls, block(HEAD, 'aa'));
    const first = [constants.VERUSSYSTEMID.VRSC, 100, 200];
    const second = [constants.VERUSSYSTEMID.VRSC, 100, 300];

    assert.deepEqual(await interactor.getExports(first), { result: [] });
    const readsForOne = reads.length;
    assert.ok(readsForOne > 0);
    assert.deepEqual(await interactor.getExports(second), { result: [] });
    const readsForTwo = reads.length;
    assert.ok(readsForTwo > readsForOne);

    for (const input of [first, second, first, second]) {
        assert.deepEqual(await interactor.getExports(input), { result: [] });
    }
    assert.equal(reads.length, readsForTwo);
    assert.deepEqual(calls.getBlock, [200, 300]);
});

test('getExports reads the contract again when the end block changed or a head was replaced', async (t) => {
    const reads = [];
    const contract = { methods: {
        exportHeights: () => ({ call: async () => { reads.push('exportHeights'); return '0'; } }),
        getReadyExportsByRange: () => ({ call: async () => { reads.push('getReadyExportsByRange'); return []; } }),
    } };
    const calls = useProvider(t, { blocks: { 200: block(200, 'c8') }, contract });
    const input = [constants.VERUSSYSTEMID.VRSC, 100, 200];

    await interactor.getExports(input);
    const readsForOne = reads.length;
    await interactor.getExports(input);
    assert.equal(reads.length, readsForOne);
    assert.deepEqual(calls.getBlock, [200, 200]);

    calls.blocks[200] = block(200, 'c7');
    await interactor.getExports(input);
    assert.equal(reads.length, readsForOne * 2);

    await head(calls, block(HEAD, 'aa'));
    await interactor.getExports(input);
    assert.equal(reads.length, readsForOne * 2);
    await head(calls, block(HEAD, 'bb'));
    await interactor.getExports(input);
    assert.equal(reads.length, readsForOne * 3);

    const missing = await interactor.getExports([constants.VERUSSYSTEMID.VRSC, 100, 400]);
    assert.equal(missing.result.error, true);
    assert.equal(reads.length, readsForOne * 3);
});

test('the notary list is read once, and the entry of this notary is read again only when asked', async (t) => {
    const account = { address: '0x' + 'AB'.repeat(20) };
    const mine = { main: account.address.toLowerCase(), state: '1' };
    const other = { main: '0x' + '11'.repeat(20), state: '1' };
    let owner = 3;
    const { contract, reads } = notaryContract(index => (index === owner ? mine : other));
    useProvider(t, { contract, account });
    const count = constants.NOTARY_COUNT.VRSC;

    await _internal.resolveAndCacheNotaryContext();
    assert.deepEqual(_internal.getNotaryContext(), { index: 3, iAddress: 'i3' });
    assert.equal(reads.notaries, count);
    assert.deepEqual(reads.mappings, [0, 1, 2, 3]);

    reads.mappings.length = 0;
    await _internal.resolveAndCacheNotaryContext(_internal.NOTARY_CONTEXT_MAX_AGE_MS);
    assert.deepEqual(reads.mappings, []);

    await _internal.resolveAndCacheNotaryContext();
    assert.deepEqual(reads.mappings, [3]);
    assert.equal(reads.notaries, count);

    reads.mappings.length = 0;
    owner = 7;
    await _internal.resolveAndCacheNotaryContext();
    assert.deepEqual(_internal.getNotaryContext(), { index: 7, iAddress: 'i7' });
    assert.deepEqual(reads.mappings, [3, 0, 1, 2, 4, 5, 6, 7]);

    reads.mappings.length = 0;
    owner = -1;
    await _internal.resolveAndCacheNotaryContext();
    assert.deepEqual(_internal.getNotaryContext(), { index: null, iAddress: null });
    assert.equal(reads.mappings.length, count);

    reads.mappings.length = 0;
    await _internal.resolveAndCacheNotaryContext(_internal.NOTARY_CONTEXT_MAX_AGE_MS);
    assert.deepEqual(reads.mappings, []);
    assert.equal(reads.notaries, count);
});

test('a keeper with no account reads nothing for its notary entry', async (t) => {
    const { contract, reads } = notaryContract(() => ({ main: '0x' + '11'.repeat(20), state: '1' }));
    useProvider(t, { contract });
    await _internal.resolveAndCacheNotaryContext();
    assert.deepEqual(_internal.getNotaryContext(), { index: null, iAddress: null });
    assert.equal(reads.notaries, 0);
    assert.deepEqual(reads.mappings, []);
});

test('the provider check is sent once while the provider is known to answer', async (t) => {
    const calls = useProvider(t);

    assert.equal(await interactor.checkProvider(), true);
    assert.equal(await interactor.checkProvider(), true);
    assert.equal(calls.isListening, 1);

    const realNow = Date.now;
    Date.now = () => realNow() + 60000;
    try {
        assert.equal(await interactor.checkProvider(), true);
    } finally {
        Date.now = realNow;
    }
    assert.equal(calls.isListening, 2);
});

test('a head poll counts as a provider answer and gives the head to the commands', async (t) => {
    const calls = useProvider(t, { blocks: { [HEAD - 30]: block(HEAD - 30, '70') } });
    assert.equal((await interactor.getBestProofRoot([{ proofroots: [] }])).result.error, true);

    await head(calls, block(HEAD, 'aa'));
    assert.equal(await interactor.checkProvider(), true);
    assert.equal(calls.isListening, 0);
    assert.equal((await interactor.getBestProofRoot([{ proofroots: [] }])).result.laststableproofroot.height, HEAD - 30);

    calls.blocks.latest = { number: HEAD + 1 };
    await _internal.pollHead();
    assert.equal((await interactor.getInfo()).result.blocks, HEAD);
});

test('a head read that never returns is given up, and the next head is still handled', async (t) => {
    const calls = useProvider(t);
    const never = new Promise(() => {});
    const turn = () => new Promise(resolve => setImmediate(resolve));

    calls.blocks.latest = never;
    const first = _internal.pollHead();
    t.mock.timers.tick(5000);
    await assert.rejects(first, /timed out/);

    await head(calls, block(HEAD, 'aa'));
    calls.blocks.latest = block(HEAD + 3, 'ad', 'ac');
    calls.blocks[HEAD + 2] = never;
    const gap = _internal.pollHead();
    await turn();
    t.mock.timers.tick(5000);
    await assert.rejects(gap, /timed out/);
    assert.equal((await interactor.getInfo()).result.blocks, HEAD);

    await head(calls, block(HEAD + 1, 'ab', 'aa'));
    await cache.clearCachedApis();
    assert.equal((await interactor.getInfo()).result.blocks, HEAD + 1);
});
