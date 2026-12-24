'use strict';

const SLOT_MS = 12000;
const HEAD_POLL_OFFSETS_MS = [2000, 4000];
const HEAD_FRESH_MS = 30000;
const BLOCK_RECHECK_MS = 600000;
const MAX_TRACKED_BLOCKS = 1000;
const MAX_HEAD_GAP = 32;
const STABLE_DEPTH = 30;
const MAX_RECENT_HEADS = 64;

function sameHash(a, b) {
    return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function within(elapsed, limit) {
    return elapsed >= 0 && elapsed < limit;
}

function nextHeadPollDelay(now, headTimestampMs) {
    if (headTimestampMs == null || !Number.isFinite(headTimestampMs)) return HEAD_POLL_OFFSETS_MS[0];
    const sinceHead = now - headTimestampMs;
    const intoSlot = ((sinceHead % SLOT_MS) + SLOT_MS) % SLOT_MS;
    if (sinceHead >= SLOT_MS) {
        for (const offset of HEAD_POLL_OFFSETS_MS) {
            if (intoSlot < offset) return offset - intoSlot;
        }
    }
    return SLOT_MS - intoSlot + HEAD_POLL_OFFSETS_MS[0];
}

function createChainView({ getBlock, onHead = () => {}, onBreak = () => {}, now = () => Date.now() }) {
    let epoch = 0;
    let generation = 0;
    let head = null;
    let headSeenAt = 0;
    let pending = Promise.resolve();
    const recentHeads = new Map();
    const blocks = new Map();

    function breakView() {
        epoch++;
        recentHeads.clear();
        return onBreak();
    }

    function reset() {
        generation++;
        epoch++;
        head = null;
        headSeenAt = 0;
        pending = Promise.resolve();
        recentHeads.clear();
        blocks.clear();
    }

    async function connects(block, last) {
        if (block.number <= last.number || block.number - last.number > MAX_HEAD_GAP) return false;
        let parentHash = block.parentHash;
        for (let number = block.number - 1; number > last.number; number--) {
            const parent = await getBlock(number);
            if (!sameHash(parent?.hash, parentHash)) return false;
            parentHash = parent.parentHash;
        }
        return sameHash(parentHash, last.hash);
    }

    async function observe(block, session) {
        if (session !== generation) return;
        const hash = block.hash.toLowerCase();
        if (head && hash === head.hash) {
            headSeenAt = now();
            return;
        }
        if (head && block.number < head.number && recentHeads.get(block.number) === hash) return;
        const connected = !head || await connects(block, head);
        if (session !== generation) return;
        if (!connected) await breakView();
        if (session !== generation) return;
        recentHeads.set(block.number, hash);
        if (recentHeads.size > MAX_RECENT_HEADS) recentHeads.delete(recentHeads.keys().next().value);
        head = { number: block.number, hash };
        headSeenAt = now();
        onHead(block);
    }

    function observeHead(block) {
        const session = generation;
        const result = pending.then(() => observe(block, session));
        pending = result.catch(() => {});
        return result;
    }

    function seen() {
        return { epoch, at: now(), headNumber: head ? head.number : null };
    }

    function tracked(height) {
        return blocks.get(`${height}`);
    }

    function current(height) {
        const entry = tracked(height);
        if (!entry) return undefined;
        const time = now();
        return entry.stable && entry.epoch === epoch && within(time - headSeenAt, HEAD_FRESH_MS) &&
            within(time - entry.checkedAt, BLOCK_RECHECK_MS) ? entry : undefined;
    }

    function track(height, observed, block, proofRoot = null) {
        if (!Number.isSafeInteger(Number(height))) return;
        const key = `${height}`;
        blocks.delete(key);
        blocks.set(key, {
            epoch: observed.epoch,
            checkedAt: observed.at,
            stable: observed.headNumber != null && observed.headNumber - Number(height) >= STABLE_DEPTH,
            hash: block.hash.toLowerCase(),
            stateRoot: typeof block.stateRoot === 'string' ? block.stateRoot.toLowerCase() : null,
            proofRoot
        });
        if (blocks.size > MAX_TRACKED_BLOCKS) blocks.delete(blocks.keys().next().value);
    }

    function forget(height) {
        blocks.delete(`${height}`);
    }

    async function blockHash(height) {
        const entry = current(height);
        if (entry) return entry.hash;
        const observed = seen();
        const block = await getBlock(height);
        if (typeof block?.hash !== 'string') throw new Error(`Block ${height} not found`);
        const known = tracked(height);
        const unchanged = known && sameHash(known.hash, block.hash) && sameHash(known.stateRoot, block.stateRoot);
        track(height, observed, block, unchanged ? known.proofRoot : null);
        return block.hash.toLowerCase();
    }

    return { observeHead, breakView, reset, seen, tracked, current, track, forget, blockHash };
}

module.exports = { createChainView, nextHeadPollDelay, HEAD_FRESH_MS, BLOCK_RECHECK_MS, MAX_TRACKED_BLOCKS, MAX_HEAD_GAP, STABLE_DEPTH };
