'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChainView, nextHeadPollDelay, HEAD_FRESH_MS, BLOCK_RECHECK_MS, MAX_TRACKED_BLOCKS, MAX_HEAD_GAP, STABLE_DEPTH } = require('../../chainView.js');

const hash = (byte) => '0x' + byte.repeat(32);
const block = (number, byte, parentByte = '00') =>
    ({ number, hash: hash(byte), parentHash: hash(parentByte), stateRoot: hash('5' + byte[1]), timestamp: 1000 + number * 12 });

function makeView(chain = {}) {
    const state = { time: 1000000, fetched: [], heads: [], breaks: 0, chain };
    state.view = createChainView({
        getBlock: async (height) => {
            state.fetched.push(height);
            if (state.chain[height] instanceof Error) throw state.chain[height];
            return state.chain[height] ?? null;
        },
        onHead: (head) => state.heads.push(head.number),
        onBreak: () => { state.breaks++; },
        now: () => state.time,
    });
    return state;
}

test('a tracked block stays current while each new head connects to the last one', async () => {
    const s = makeView();
    await s.view.observeHead(block(100, 'aa'));
    s.view.track(70, s.view.seen(), block(70, '70'), 'root');

    for (const [number, byte, parent] of [[101, 'ab', 'aa'], [102, 'ac', 'ab'], [103, 'ad', 'ac']]) {
        s.time += 12000;
        await s.view.observeHead(block(number, byte, parent));
        assert.equal(s.view.current(70)?.proofRoot, 'root');
    }
    assert.deepEqual(s.heads, [100, 101, 102, 103]);
    assert.equal(s.breaks, 0);
    assert.deepEqual(s.fetched, []);
});

test('a head that does not connect makes every tracked block need a new read', async () => {
    const replacements = {
        'same number, other hash': block(100, 'bb', '99'),
        'next number, other parent': block(101, 'bb', 'cc'),
        'lower number, not seen before': block(99, 'bb', '98'),
    };
    for (const [name, replacement] of Object.entries(replacements)) {
        const s = makeView();
        await s.view.observeHead(block(100, 'aa', '99'));
        s.view.track(70, s.view.seen(), block(70, '70'), 'root');
        await s.view.observeHead(replacement);
        assert.equal(s.breaks, 1, name);
        assert.equal(s.view.current(70), undefined, name);
        assert.equal(s.view.tracked(70).proofRoot, 'root', name);
        assert.equal(s.heads[1], replacement.number, name);
    }
});

test('a gap is accepted when the blocks in between connect, and is a break when they do not', async () => {
    let s = makeView({ 101: block(101, 'ab', 'aa'), 102: block(102, 'ac', 'ab') });
    await s.view.observeHead(block(100, 'aa'));
    s.view.track(70, s.view.seen(), block(70, '70'));
    await s.view.observeHead(block(103, 'ad', 'ac'));
    assert.deepEqual(s.fetched, [102, 101]);
    assert.equal(s.breaks, 0);
    assert.ok(s.view.current(70));

    s = makeView({ 101: block(101, 'ab', 'ff'), 102: block(102, 'ac', 'ab') });
    await s.view.observeHead(block(100, 'aa'));
    s.view.track(70, s.view.seen(), block(70, '70'));
    await s.view.observeHead(block(103, 'ad', 'ac'));
    assert.equal(s.breaks, 1);
    assert.equal(s.view.current(70), undefined);

    s = makeView();
    await s.view.observeHead(block(100, 'aa'));
    await s.view.observeHead(block(100 + MAX_HEAD_GAP + 1, 'ad', 'ac'));
    assert.deepEqual(s.fetched, []);
    assert.equal(s.breaks, 1);
});

test('an older head that was accepted before is ignored, and a block replaced after it is still found', async () => {
    const s = makeView();
    await s.view.observeHead(block(100, 'aa'));
    await s.view.observeHead(block(101, 'ab', 'aa'));
    s.view.track(70, s.view.seen(), block(70, '70'));

    await s.view.observeHead(block(100, 'aa'));
    assert.deepEqual(s.heads, [100, 101]);
    assert.equal(s.breaks, 0);
    assert.ok(s.view.current(70));

    await s.view.observeHead(block(101, 'bb', 'aa'));
    assert.equal(s.breaks, 1);
    assert.equal(s.view.current(70), undefined);
});

test('tracked blocks need a new read while the head is stale, and not after it is seen again', async () => {
    const s = makeView();
    const head = block(100, 'aa');
    await s.view.observeHead(head);
    s.view.track(70, s.view.seen(), block(70, '70'));

    s.time += HEAD_FRESH_MS - 1;
    assert.ok(s.view.current(70));
    s.time += 1;
    assert.equal(s.view.current(70), undefined);

    await s.view.observeHead(head);
    assert.ok(s.view.current(70));
    assert.deepEqual(s.heads, [100]);
});

test('a tracked block needs a new read after the recheck interval and when the clock goes back', async () => {
    const s = makeView();
    const head = block(100, 'aa');
    await s.view.observeHead(head);
    const start = s.time;
    s.view.track(70, s.view.seen(), block(70, '70'));

    s.time = start + BLOCK_RECHECK_MS - 1;
    await s.view.observeHead(head);
    assert.ok(s.view.current(70));
    s.time = start + BLOCK_RECHECK_MS;
    await s.view.observeHead(head);
    assert.equal(s.view.current(70), undefined);

    s.time = start - 1;
    await s.view.observeHead(head);
    assert.equal(s.view.current(70), undefined);
});

test('a block nearer to the head than the stable depth is not current, also after it gets deeper', async () => {
    const s = makeView({ 71: block(71, '71') });
    await s.view.observeHead(block(100, 'aa'));
    const shallow = 100 - STABLE_DEPTH + 1;
    s.view.track(shallow, s.view.seen(), block(shallow, '71'), 'root');
    s.view.track(shallow - 1, s.view.seen(), block(shallow - 1, '70'), 'root');
    assert.equal(s.view.current(shallow), undefined);
    assert.ok(s.view.current(shallow - 1));

    await s.view.observeHead(block(101, 'ab', 'aa'));
    assert.equal(s.view.current(shallow), undefined);
    assert.equal(await s.view.blockHash(shallow), hash('71'));
    assert.equal(s.view.current(shallow).proofRoot, 'root');
    assert.deepEqual(s.fetched, [shallow]);

    const unknownHead = makeView();
    unknownHead.view.track(70, unknownHead.view.seen(), block(70, '70'));
    await unknownHead.view.observeHead(block(100, 'aa'));
    assert.equal(unknownHead.view.current(70), undefined);
});

test('a block that was read before a break is not current after it', async () => {
    const s = makeView();
    await s.view.observeHead(block(100, 'aa'));
    const observed = s.view.seen();
    await s.view.observeHead(block(100, 'bb'));
    s.view.track(70, observed, block(70, '70'));
    assert.equal(s.view.current(70), undefined);

    s.view.track(70, s.view.seen(), block(70, '70'));
    assert.ok(s.view.current(70));
});

test('blockHash reads a block once for each chain view and keeps its proof root while the block is the same', async () => {
    const s = makeView({ 70: block(70, '70') });
    await s.view.observeHead(block(100, 'aa'));

    assert.equal(await s.view.blockHash(70), hash('70'));
    assert.equal(await s.view.blockHash(70), hash('70'));
    assert.deepEqual(s.fetched, [70]);

    s.view.track(70, s.view.seen(), block(70, '70'), 'root');
    await s.view.observeHead(block(100, 'bb'));
    assert.equal(await s.view.blockHash(70), hash('70'));
    assert.deepEqual(s.fetched, [70, 70]);
    assert.equal(s.view.current(70).proofRoot, 'root');

    await s.view.observeHead(block(100, 'cc'));
    s.chain[70] = block(70, '71');
    assert.equal(await s.view.blockHash(70), hash('71'));
    assert.equal(s.view.current(70).proofRoot, null);

    await assert.rejects(s.view.blockHash(71), /Block 71 not found/);
});

test('the oldest tracked block is dropped at capacity, and a tag is never tracked', async () => {
    const s = makeView();
    await s.view.observeHead(block(100, 'aa'));
    for (let height = 0; height <= MAX_TRACKED_BLOCKS; height++) {
        s.view.track(height, s.view.seen(), block(height, '70'));
    }
    assert.equal(s.view.tracked(0), undefined);
    assert.ok(s.view.tracked(1));
    assert.ok(s.view.tracked(MAX_TRACKED_BLOCKS));

    s.view.track('latest', s.view.seen(), block(100, 'aa'));
    assert.equal(s.view.tracked('latest'), undefined);
});

test('a failed read between heads rejects that head only, and the next head is still handled', async () => {
    const s = makeView({ 101: new Error('provider down') });
    await s.view.observeHead(block(100, 'aa'));
    await assert.rejects(s.view.observeHead(block(102, 'ac', 'ab')), /provider down/);
    assert.deepEqual(s.heads, [100]);

    s.chain[101] = block(101, 'ab', 'aa');
    await s.view.observeHead(block(102, 'ac', 'ab'));
    assert.deepEqual(s.heads, [100, 102]);
    assert.equal(s.breaks, 0);
});

test('reset forgets the head and the tracked blocks, and does not wait for a head that was still being checked', async () => {
    let release;
    const s = makeView();
    s.chain[101] = block(101, 'ab', 'aa');
    await s.view.observeHead(block(100, 'aa'));
    s.view.track(70, s.view.seen(), block(70, '70'));

    const gate = new Promise(resolve => { release = resolve; });
    const slow = createChainView({ getBlock: async (height) => { await gate; return s.chain[height]; }, onHead: (head) => s.heads.push(head.number) });
    await slow.observeHead(block(100, 'aa'));
    const late = slow.observeHead(block(102, 'ac', 'ab'));
    slow.reset();
    await slow.observeHead(block(200, 'c8'));
    assert.deepEqual(s.heads, [100, 100, 200]);
    release();
    await late;
    assert.deepEqual(s.heads, [100, 100, 200]);

    s.view.reset();
    assert.equal(s.view.tracked(70), undefined);
    await s.view.observeHead(block(500, 'ee'));
    assert.equal(s.breaks, 0);
});

test('nextHeadPollDelay polls 2 s into a slot, again at 4 s, then waits for the next slot', () => {
    const headTime = 1700000000000;
    assert.equal(nextHeadPollDelay(headTime + 12000, headTime), 2000);
    assert.equal(nextHeadPollDelay(headTime + 14000, headTime), 2000);
    assert.equal(nextHeadPollDelay(headTime + 16000, headTime), 10000);
    assert.equal(nextHeadPollDelay(headTime + 3000, headTime), 11000);
    assert.equal(nextHeadPollDelay(headTime + 36500, headTime), 1500);
    assert.equal(nextHeadPollDelay(headTime - 5000, headTime), 7000);
    assert.equal(nextHeadPollDelay(headTime, null), 2000);
    assert.equal(nextHeadPollDelay(headTime, NaN), 2000);
});
