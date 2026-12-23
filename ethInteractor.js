const fs = require('fs');
const Web3 = require('web3');
const bitGoUTXO = require('bitgo-utxo-lib');
const confFile = require('./confFile.js')
const constants = require('./constants');
const ethersUtils = require('ethers').utils
const { addHexPrefix } = require('./utils');
const util = require('./utils.js');
const { applyPendingImportOverride, forceFor, voteSpendBlocked } = require('./forceInput.js');
const abi = new Web3().eth.abi
const deserializer = require('./deserializer.js');
const { 
    initApiCache, 
    initBlockCache,  
    setCachedApi, 
    getCachedApi, 
    clearCachedApis, 
    clearCachedBlocks,
    getCachedImport, 
    setCachedImport 
} = require('./cache/apicalls')
const notarization = require('./utilities/notarizationSerializer.js');
const { createChainView, nextHeadPollDelay } = require('./chainView.js');
let log = function() {};
let restoreConsoleLog;

const enableLog = function() {
    if (restoreConsoleLog) return;
    const old = console.log;
    console.log("> Log Date Format DD/MM/YY HH:MM:SS - UTCString");
    console.log = function() {
        var n = new Date();
        var d = ("0" + (n.getDate().toString())).slice(-2),
            m = ("0" + ((n.getMonth() + 1).toString())).slice(-2),
            y = ("0" + (n.getFullYear().toString())).slice(-2),
            t = n.toUTCString().slice(-13, -4);
        Array.prototype.unshift.call(arguments, "[" + d + "/" + m + "/" + y + t + "]");
        old.apply(this, arguments);
    }
    log = console.log;
    restoreConsoleLog = () => {
        if (console.log === log) console.log = old;
        log = function() {};
        restoreConsoleLog = undefined;
    };
};

// Dedicated GAS-cost log, kept separate from the regular witness log so it can
// be tailed in its own tmux pane: one line per submitAcceptedNotarization,
// submitImports or approveOrRejectAcceptedImport transaction that actually mines.
function logGasUsage(message) {
    const gasLogFile = process.env.GAS_LOG_FILE || (InteractorConfig.embedded ? undefined : "/logs/gas-usage.log");
    const line = "[" + new Date().toISOString() + "] " + message;
    console.log("[GAS] " + line);
    if (!gasLogFile) return;
    try {
        fs.appendFileSync(gasLogFile, line + "\n");
    } catch (error) {
        // never let a logging failure take down a spend; the console line above still has it
        console.log("logGasUsage: could not write " + gasLogFile + ": " + errorMessage(error));
    }
}

class EthInteractorConfig {
    constructor() {}

    init(ticker, debug, debugsubmit, debugnotarization, noimports, checkhash, userpass, rpchost, rpcallowip, nowitnesssubmissions, embedded = false) {
        this.embedded = embedded === true;
        const args = this.embedded ? [] : process.argv;
        const selectedTicker = ticker ?? (args.includes('-testnet') ? "VRSCTEST" : "VRSC");
        if (selectedTicker !== "VRSC" && selectedTicker !== "VRSCTEST") {
            throw new Error(`Unsupported ticker: ${selectedTicker}`);
        }
        this._ticker = selectedTicker;
        this._debug = debug ?? args.includes('-debug');
        this._debugsubmit = debugsubmit ?? args.includes('-debugsubmit');
        this._debugnotarization = debugnotarization ?? args.includes('-debugnotarization');
        this._noimports = noimports ?? args.includes('-noimports');
        this._checkhash = checkhash ?? args.includes('-checkhash');
        this._consolelog = args.includes('-consolelog');
        this._nowitnesssubmit = nowitnesssubmissions;
        this._userpass = userpass;
        this._rpchost = rpchost;
        this._rpcallowip = rpcallowip;

        if (this._consolelog) enableLog();
    }

    get ticker() { return this._ticker }
    get debug() { return this._debug }
    get debugsubmit() { return this._debugsubmit }
    get debugnotarization() { return this._debugnotarization }
    get noimports() { return this._noimports }
    get checkhash() { return this._checkhash }
    get ethSystemId() { return constants.VETHCURRENCYID[this.ticker] }
    get verusSystemId() { return constants.VERUSSYSTEMID[this.ticker] }
    get bridgeId() { return constants.BRIDGEID[this.ticker] }
    get spendDisabled()  { return this._nowitnesssubmit }
}

const InteractorConfig = new EthInteractorConfig();

exports.InteractorConfig = InteractorConfig;

//Main coin ID's
const IAddressBaseConst = constants.IAddressBaseConst;
const notarizationMaxGas = constants.notarizationMaxGas;
let submitImportMaxGasSetting = constants.submitImportMaxGas;

// The gas limit for import submissions and votes: the setting, bounded by the per-transaction cap (EIP-7825) and the block gas limit.
async function getImportGasLimit() {
    const latest = await web3.eth.getBlock('latest');
    return Math.min(parseInt(submitImportMaxGasSetting), constants.txGasCap, parseInt(latest.gasLimit) - constants.blockGasHeadroom);
}
const verusDelegatorAbi = require('./abi/VerusDelegator.json');
const abiCoder = ethersUtils.defaultAbiCoder;

const IMPORT_RELEASE_COOLDOWN_SECONDS = 60 * 60;

const PENDING_IMPORT_KEY_PREFIX = Web3.utils.keccak256("pending.import");
const PENDING_IMPORT_QUEUE_KEY = Web3.utils.keccak256("pending.import.queue");
const RELEASE_VOTE_BITMAP_PREFIX = Web3.utils.keccak256("pending.import.release.vote.bitmap");
const REJECT_VOTE_BITMAP_PREFIX = Web3.utils.keccak256("pending.import.reject.vote.bitmap");

const IMPORT_STATE_PENDING = 1;
const IMPORT_STATE_RELEASED = 2;
const IMPORT_STATE_REJECTED = 3;
const MAPPING_ERC1155_NFT_DEFINITION = 16;
const MAPPING_ERC721_NFT_DEFINITION = 128;
const NFT_MAPPING_FLAGS = MAPPING_ERC1155_NFT_DEFINITION | MAPPING_ERC721_NFT_DEFINITION;

const PACKED_SEND_TUPLE = "tuple(address currency,uint64 amount,address destination,uint176 refundAddress,uint32 launchTxIndexPlusOne)";
const PACKED_LAUNCH_TUPLE = "tuple(uint256 tokenID,address ERCContract,address iaddress,address parent,uint8 flags,string name)";
const PENDING_IMPORT_TUPLE = `tuple(bytes32 importTxid,uint32 nout,bytes32 confirmedNotarizationTxid,uint32 confirmedNotarizationN,${PACKED_SEND_TUPLE}[] transfers,${PACKED_LAUNCH_TUPLE}[] launchTxs,uint64 fees,uint128 cceHeightsAndIndex,uint176[3] exporters,uint64 nonce,uint64 submittedAt,uint8 state)`;

class PendingImportRecord {
    static IN_COOLDOWN = 1;
    static NEEDS_MY_VOTE = 2;
    static COMPLETE_CONFIRMED = 3;
    static COMPLETE_REJECTED = 4;

    constructor({ status, exportTxid, exportN, notarizationTxid, notarizationN, submittedat, outputs }) {
        this.status = status;
        this.export = {
            txid: exportTxid,
            voutnum: exportN
        };
        this.notarization = {
            txid: notarizationTxid,
            voutnum: notarizationN
        };
        this.submittedat = submittedat;
        this.outputs = outputs;
    }
}

// Global settings
let settings = undefined;
let noaccount = false;
let web3 = undefined;
let provider = undefined;
let d = new Date();
const inFlightImports = new Set();
const inFlightNotarizations = new Set();
const inFlightVotes = new Set();
let inFlightRevoke = false;
// Nonce bookkeeping: a node may not list a just-broadcast tx as pending yet, so never go below lastUsedNonce + 1.
let lastUsedNonce = null;
let nonceAllocation = Promise.resolve();
let globaltimedelta = constants.globaltimedelta; //60s for getnewblocks
let globaltimedeltaNota = 300000;
let globallastinfo = d.valueOf() - globaltimedelta;
let globalgetlastimport = d.valueOf() - globaltimedelta;
let account = undefined;
let delegatorContract = undefined;
let cachedNotaryIndex = null;
let cachedNotaryIAddress = null;
let lastblocknumber = null;
let lasttimestamp = null
const PROVIDER_ALIVE_MS = 15000;
const NOTARY_CONTEXT_MAX_AGE_MS = 600000;
const NOTARY_LIST_MAX_AGE_MS = 3600000;
const MAX_EXPORT_RESULTS = 8;
const BLOCK_READ_TIMEOUT_MS = 5000;
let providerAliveAt = 0;
let notaryIAddresses = null;
let notaryContextResolved = null;
let headPollTimer = null;
const exportResults = new Map();
const chainView = createChainView({
    getBlock: (height) => timeoutCheck(web3.eth.getBlock(height), BLOCK_READ_TIMEOUT_MS),
    onHead: (block) => {
        lastblocknumber = block.number;
        lasttimestamp = block.timestamp;
        log("New block received", block.number);
    },
    onBreak: () => Promise.all([clearApiResults(), clearCachedBlocks()])
});
let notarizationEvent = undefined;
let blockEvent = undefined;
let webSocketFault = false;

// Connection restoration state
let restorationPromise = null;
let lastRestorationAttempt = 0;
const RESTORATION_COOLDOWN_MS = 10000; // 10 second cooldown between restoration attempts

const reconnectOptions = {
  auto: false,
  delay: 5000, // ms
  maxAttempts: 0,
  onTimeout: false,
}

const web3Options = {
    clientConfig: {
        maxReceivedFrameSize: 100000000,
        maxReceivedMessageSize: 100000000,
        keepalive: true,
        keepaliveInterval: 60000 // ms
    },
    reconnect: reconnectOptions
};

function errorMessage(error, fallback = 'Unknown error') {
    return error && error.message ? error.message : (error == null ? fallback : String(error));
}

function isArrayBoundsError(error) {
    let data = '';
    try {
        data = typeof error?.data === 'string' ? error.data : JSON.stringify(error?.data || '');
    } catch (_error) {
        data = '';
    }

    const details = `${errorMessage(error, '')} ${error?.reason || ''} ${data}`.toLowerCase();
    // Panic(uint256) selector 0x4e487b71 followed by the uint256 code 0x32 (array out-of-bounds).
    return details.includes('panic code 0x32') ||
        details.includes('array accessed at an out-of-bounds') ||
        /4e487b710{62}32(?![0-9a-f])/.test(details);
}

// Some providers (e.g. Ganache) don't surface a panic code for out-of-bounds reads and just
// return a bare "execution reverted" (Ganache v7: "VM Exception while processing transaction: revert")
// with no reason/data.
function isBareRevertError(error) {
    const hasRevertReason = Boolean(error?.reason) || (typeof error?.data === 'string' && error.data !== '0x');
    if (hasRevertReason) {
        return false;
    }
    const message = errorMessage(error, '').toLowerCase().trim();
    return message.includes('execution reverted') ||
        message.endsWith('vm exception while processing transaction: revert');
}

function isBestForksEndError(error, forkIndex) {
    if (isArrayBoundsError(error)) {
        return true;
    }
    // Treat a bare revert as end-of-array too, but only when there's no revert reason, to avoid
    // masking real require() failures.
    return forkIndex >= 0 && isBareRevertError(error);
}

const PRIORITY_FEE_FLOOR_WEI = BigInt(1000000000); // 1 gwei tip so transactions are always includable
const BASE_FEE_HEADROOM_PERCENT = 200;
const MUTATOR_HASH_DEADLINE_MS = 40000;            // max wait for a broadcast tx hash before giving up
const MUTATOR_RECEIPT_TRACK_MS = 15 * 60 * 1000;   // max time an in-flight guard is held waiting on a receipt

// Get EIP-1559 fee fields based on latest block gas utilization
async function getGasFees() {
    const latestBlock = await web3.eth.getBlock('latest');

    if (!latestBlock || latestBlock.baseFeePerGas == null) {
        throw new Error('Could not get baseFeePerGas from latest block');
    }

    if (latestBlock.gasUsed == null || latestBlock.gasLimit == null) {
        throw new Error('Could not get gasUsed/gasLimit from latest block');
    }

    const latestBaseFee = BigInt(latestBlock.baseFeePerGas.toString());
    const gasUsed = BigInt(latestBlock.gasUsed.toString());
    const gasLimit = BigInt(latestBlock.gasLimit.toString());

    if (gasLimit === BigInt(0)) {
        throw new Error('Latest block gasLimit is zero');
    }

    const utilizationPercent = Number(gasUsed * BigInt(10000) / gasLimit) / 100;
    const isHighUtilization = utilizationPercent > 50;

    // Under high utilization pay a larger tip to compete for inclusion.
    const maxPriorityFeePerGas = isHighUtilization
        ? PRIORITY_FEE_FLOOR_WEI * BigInt(2)
        : PRIORITY_FEE_FLOOR_WEI;
    // 2x headroom on the base fee (survives ~6 full blocks of maximal rise); the sender pays base + tip, never the cap.
    const maxFeePerGas = (latestBaseFee * BigInt(BASE_FEE_HEADROOM_PERCENT)) / BigInt(100) + maxPriorityFeePerGas;

    console.log(
        `[GasPrice] Block: ${latestBlock.number}, GasUsed: ${gasUsed.toString()}, GasLimit: ${gasLimit.toString()}, Utilization: ${utilizationPercent}%, ` +
        `BaseFee: ${web3.utils.fromWei(latestBaseFee.toString(), 'gwei')} Gwei, ` +
        `MaxFee: ${web3.utils.fromWei(maxFeePerGas.toString(), 'gwei')} Gwei, ` +
        `PriorityFee: ${web3.utils.fromWei(maxPriorityFeePerGas.toString(), 'gwei')} Gwei`
    );

    return {
        maxFeePerGas: maxFeePerGas.toString(),
        maxPriorityFeePerGas: maxPriorityFeePerGas.toString()
    };
}

// Hands out strictly increasing nonces, serialized so concurrent senders can never share one.
function allocateNonce() {
    const allocation = nonceAllocation.then(async () => {
        const pending = await web3.eth.getTransactionCount(account.address, 'pending');
        const nonce = lastUsedNonce === null ? pending : Math.max(pending, lastUsedNonce + 1);
        lastUsedNonce = nonce;
        return nonce;
    });
    nonceAllocation = allocation.catch(() => {});
    return allocation;
}

/**
 * Signs and broadcasts a contract method call, resolving with the transaction hash as soon as it
 * is known rather than waiting for the receipt. The receipt is tracked in the background.
 * Uses EIP-1559 fees and an explicit nonce from the 'pending' tag so a stuck transaction is
 * never silently replaced by a different one.
 * @param {object} method web3 contract method object
 * @param {number} gas gas limit
 * @param {string} label log label
 * @param {{ onReceipt?: Function, onSettled?: Function }} hooks onSettled runs exactly once,
 *        when the receipt or error arrives, the hash deadline expires, or the tracking cap expires
 * @returns {Promise<string>} transaction hash
 */
async function sendTransaction(method, gas, label, { onReceipt, onSettled } = {}) {
    let settled = false;
    let trackTimer = null;
    let nonce;
    const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(trackTimer);
        // Once settled (never broadcast, mined or abandoned) the node's pending count is authoritative again,
        // so a dropped transaction cannot leave a nonce gap behind.
        if (nonce !== undefined && lastUsedNonce === nonce) lastUsedNonce = null;
        if (onSettled) {
            try { onSettled(); } catch (e) { log(label + ": settle hook failed: " + errorMessage(e)); }
        }
    };

    let fees;
    try {
        fees = await getGasFees();
        nonce = await allocateNonce();
    } catch (error) {
        settle();
        throw error;
    }

    return new Promise((resolve, reject) => {
        let hashSeen = false;
        const hashDeadline = setTimeout(() => {
            if (!hashSeen) {
                // The signed transaction may still reach the node and mine, so keep the nonce and the in-flight guard
                // until it mines, fails or the tracking window ends; a retry meanwhile is refused instead of signing a second one.
                trackTimer = setTimeout(() => {
                    log(label + ": no hash or receipt within tracking window, releasing nonce " + nonce);
                    settle();
                }, MUTATOR_RECEIPT_TRACK_MS);
                reject(new Error(label + ": transaction hash not received yet, broadcast still in progress (nonce " + nonce + ")"));
            }
        }, MUTATOR_HASH_DEADLINE_MS);

        let promiEvent;
        try {
            promiEvent = method.send({
                from: account.address,
                gas,
                nonce,
                maxFeePerGas: fees.maxFeePerGas,
                maxPriorityFeePerGas: fees.maxPriorityFeePerGas
            });
        } catch (error) {
            clearTimeout(hashDeadline);
            settle();
            reject(error);
            return;
        }

        promiEvent.once('transactionHash', (hash) => {
            hashSeen = true;
            clearTimeout(hashDeadline);
            if (settled) return;
            log(label + ": broadcast tx " + hash + " nonce " + nonce);
            // Do not hold the in-flight guard forever if the provider stops delivering headers.
            clearTimeout(trackTimer);
            trackTimer = setTimeout(() => {
                log(label + ": receipt not received for " + hash + " within tracking window");
                settle();
            }, MUTATOR_RECEIPT_TRACK_MS);
            resolve(hash);
        });

        promiEvent.then(async (receipt) => {
            log(label + ": mined tx " + receipt.transactionHash + " status " + receipt.status);
            if (onReceipt) {
                try { await onReceipt(receipt); } catch (e) { log(label + ": receipt hook failed: " + errorMessage(e)); }
            }
        }).catch((error) => {
            if (!hashSeen) {
                clearTimeout(hashDeadline);
                reject(error);
            } else {
                console.log(label + ": transaction failed after broadcast: " + (error?.reason || errorMessage(error)));
            }
        }).finally(settle);
    });
}

Object.assign(String.prototype, {
    reversebytes() {
        return this.match(/[a-fA-F0-9]{2}/g).reverse().join('');
    }
});

async function setupConf() {
    if (!settings) {
      settings = confFile.loadConfFile(InteractorConfig.ticker);
    }
    if(!settings.delegatorcontractaddress) {
        throw new Error("Delegator contract address not set in configuration");
    }

    if (typeof settings.rpcuser !== 'string' || !settings.rpcuser.trim() ||
        typeof settings.rpcpassword !== 'string' || !settings.rpcpassword.trim()) {
        throw new Error('BridgeKeeper requires a nonempty RPC username and password');
    }
    InteractorConfig._userpass = `${settings.rpcuser}:${settings.rpcpassword}`;

    InteractorConfig._rpchost = settings.rpchost || "127.0.0.1";
    // Default ip to 127.0.0.1 if not set
    InteractorConfig._rpcallowip = settings.rpcallowip || "127.0.0.1";
    InteractorConfig._nowitnesssubmit = settings.nowitnesssubmissions == "true";
    submitImportMaxGasSetting = parseInt(settings.submitimportmaxgas) > 0 ? parseInt(settings.submitimportmaxgas) : constants.submitImportMaxGas;

    if (web3) {
      await disconnectProviderSocket();
    }

    // create new provider connection    
    provider = new Web3.providers.WebsocketProvider(settings.ethnode, web3Options);
    providerAliveAt = 0;
    provider.on('error', () => { providerAliveAt = 0; log('web3 provider socket error'); });
    provider.on('end', () => { providerAliveAt = 0; log('web3 provider socket end'); });

        if (web3 === undefined) {
      web3 = new Web3(provider);
      web3.eth.handleRevert = false;
    } else {
            web3.eth.accounts.wallet.clear();
      web3.setProvider(provider);
    }

        account = undefined;
        noaccount = true;
        if (typeof settings.privatekey === 'string' && settings.privatekey.length == 64) {
            account = web3.eth.accounts.privateKeyToAccount(settings.privatekey);
            web3.eth.accounts.wallet.add(account);
            noaccount = false;
        }

        delegatorContract = new web3.eth.Contract(verusDelegatorAbi, settings.delegatorcontractaddress);

    try {
      // Add timeout to prevent hanging on isListening check
      let isListening = await timeoutCheck(web3.eth.net.isListening(), 5000);
      if (isListening === true) {
        webSocketFault = false;
        log('web3 provider is connected');
        return true;
      } else {
        webSocketFault = true;
      }
    } catch (e) {
      webSocketFault = true;
            log('web3 provider connection check failed: ' + errorMessage(e, 'timeout'));
    }
    if (webSocketFault === true) {
      log('web3 provider is offline');
    }
    return false;
}

function normalizeBytes32(value) {
    if (!value || typeof value !== 'string') {
        return null;
    }
    const withPrefix = addHexPrefix(value.toLowerCase());
    if (!/^0x[0-9a-f]{64}$/.test(withPrefix)) {
        return null;
    }
    return withPrefix;
}

function reverseBytesHex(hexNoPrefix) {
    return hexNoPrefix.match(/[a-fA-F0-9]{2}/g).reverse().join('');
}

function hasVoteInBitmap(encodedValue, notaryIndex) {
    if (notaryIndex == null || !encodedValue || encodedValue === '0x') {
        return false;
    }
    const bitmap = Number(abi.decodeParameter('uint32', encodedValue)) >>> 0;
    return ((bitmap >>> notaryIndex) & 1) === 1;
}

function computePendingImportKey(importTxid) {
    return web3.utils.soliditySha3(
        { t: 'bytes32', v: PENDING_IMPORT_KEY_PREFIX },
        { t: 'bytes32', v: importTxid }
    );
}

function computeReleaseVoteKey(importTxid) {
    return web3.utils.soliditySha3(
        { t: 'bytes32', v: RELEASE_VOTE_BITMAP_PREFIX },
        { t: 'bytes32', v: importTxid }
    );
}

function computeRejectVoteKey(importTxid) {
    return web3.utils.soliditySha3(
        { t: 'bytes32', v: REJECT_VOTE_BITMAP_PREFIX },
        { t: 'bytes32', v: importTxid }
    );
}

async function resolveAndCacheNotaryContext(maxAgeMs = 0) {
    if (!account || !account.address) {
        cachedNotaryIndex = null;
        cachedNotaryIAddress = null;
        return;
    }

    const myMain = account.address.toLowerCase();
    const resolved = notaryContextResolved;
    const sinceResolved = resolved ? Date.now() - resolved.at : -1;
    if (resolved && resolved.main === myMain && resolved.contract === delegatorContract &&
        sinceResolved >= 0 && sinceResolved < maxAgeMs) {
        return;
    }

    const discoveredNotaries = await getNotaryIAddresses();
    const scanOrder = discoveredNotaries.map((_iAddress, index) => index);
    if (cachedNotaryIndex != null && cachedNotaryIndex < scanOrder.length) {
        scanOrder.splice(cachedNotaryIndex, 1);
        scanOrder.unshift(cachedNotaryIndex);
    }

    let foundIndex = null;
    let foundIAddress = null;

    for (const i of scanOrder) {
        const iAddress = discoveredNotaries[i];
        const mapping = await delegatorContract.methods.notaryAddressMapping(iAddress).call();
        const main = (mapping.main || mapping[0] || '').toLowerCase();
        const state = Number(mapping.state || mapping[2] || 0);
        if (main === myMain && state === 1) {
            foundIndex = i;
            foundIAddress = iAddress;
            break;
        }
    }

    cachedNotaryIndex = foundIndex;
    cachedNotaryIAddress = foundIAddress;
    notaryContextResolved = { main: myMain, contract: delegatorContract, at: Date.now() };
}

// The record is abi.encode(PendingImport): an offset word, then the tuple head, where state is the 14th field (exporters
// takes three words). Reading the word directly works even when the record's strings don't decode.
const PENDING_IMPORT_STATE_WORD = 14;
function readPendingImportState(pendingBytes) {
    const hex = util.removeHexLeader(pendingBytes);
    const word = hex.slice(PENDING_IMPORT_STATE_WORD * 64, (PENDING_IMPORT_STATE_WORD + 1) * 64);
    return word.length === 64 ? Number(BigInt('0x' + word)) : null;
}

function buildPendingImportOutputs(pendingImport) {
    const outputs = [];

    for (let i = 0; i < pendingImport.transfers.length; i++) {
        const transfer = pendingImport.transfers[i];
        const launchIdxPlusOne = Number(transfer.launchTxIndexPlusOne.toString());
        const launchIdx = launchIdxPlusOne - 1;
        const currencyid = util.uint160ToVAddress(transfer.currency, constants.IADDRESS);
        const amount = util.uint64ToVerusFloat(transfer.amount.toString());

        const out = {
            currencyoutput: {
                [currencyid]: amount
            },
            type: "tokenspend"
        };

        const destination = typeof transfer.destination === "string" ? transfer.destination.trim() : "";
        if (destination && destination.toLowerCase() !== "0x0000000000000000000000000000000000000000") {
            out.address = transfer.destination;
        }

        if (launchIdxPlusOne > 0 && launchIdx >= 0 && launchIdx < pendingImport.launchTxs.length) {
            const launch = pendingImport.launchTxs[launchIdx];
            const tokenHex = ethersUtils.hexZeroPad(ethersUtils.hexlify(launch.tokenID), 32).slice(2);

            out.type = "currencydefinition";
            out.currencyid = util.uint160ToVAddress(launch.iaddress, constants.IADDRESS);
            out.parentid = util.uint160ToVAddress(launch.parent, constants.IADDRESS);
            out.name = launch.name;

            const launchFlags = Number(launch.flags.toString());
            if ((launchFlags & NFT_MAPPING_FLAGS) !== 0) {
                out.tokenid = reverseBytesHex(tokenHex);
            }
            
            if (launch.ERCContract && launch.ERCContract.toLowerCase() !== "0x0000000000000000000000000000000000000000") {
                out.ERCContract = launch.ERCContract;
            }
        }

        outputs.push(out);
    }

    return outputs;
}

async function getPendingImportsForDaemon() {
    const queueBytes = await delegatorContract.methods.storageGlobal(PENDING_IMPORT_QUEUE_KEY).call();
    if (!queueBytes || queueBytes === '0x') {
        return [];
    }

    const txids = abi.decodeParameter('bytes32[]', queueBytes);
    const latestBlock = await web3.eth.getBlock('latest');
    const nowTs = Number(latestBlock.timestamp);
    const pendingimports = [];

    for (const importTxid of txids) {
        const pendingKey = computePendingImportKey(importTxid);
        const pendingBytes = await delegatorContract.methods.storageGlobal(pendingKey).call();
        if (!pendingBytes || pendingBytes === '0x') {
            continue;
        }

        // Decode each import on its own, so one undecodable record (e.g. a name that isn't valid UTF-8)
        // doesn't stop every later import from being reported.
        let pendingImport;
        try {
            [pendingImport] = abiCoder.decode([PENDING_IMPORT_TUPLE], pendingBytes);
        } catch (error) {
            log("getPendingImportsForDaemon: skipping undecodable pending import " + importTxid + ": " + errorMessage(error));
            continue;
        }
        const submittedAt = Number(pendingImport.submittedAt.toString());
        const cooldownEndsAt = submittedAt + IMPORT_RELEASE_COOLDOWN_SECONDS;
        const importState = Number(pendingImport.state.toString());

        let status;

        // a released import can't be voted on any more; a vote would only revert
        if (importState === IMPORT_STATE_RELEASED) {
            continue;
        } else if (importState === IMPORT_STATE_REJECTED) {
            status = PendingImportRecord.COMPLETE_REJECTED;
        } else if (nowTs < cooldownEndsAt) {
            status = PendingImportRecord.IN_COOLDOWN;
        } else {
            const [approveBytes, rejectBytes] = await Promise.all([
                delegatorContract.methods.storageGlobal(computeReleaseVoteKey(importTxid)).call(),
                delegatorContract.methods.storageGlobal(computeRejectVoteKey(importTxid)).call()
            ]);

            // A vote from this notary is final for this bridgekeeper; the contract executes the
            // import itself as soon as the quorum vote lands, so nothing further is required here.
            const alreadyVoted = hasVoteInBitmap(approveBytes, cachedNotaryIndex) ||
                hasVoteInBitmap(rejectBytes, cachedNotaryIndex);

            status = alreadyVoted
                ? PendingImportRecord.COMPLETE_CONFIRMED
                : PendingImportRecord.NEEDS_MY_VOTE;
        }

        if (status !== PendingImportRecord.IN_COOLDOWN && status !== PendingImportRecord.NEEDS_MY_VOTE) {
            continue;
        }

        const recordFields = {
            status,
            exportTxid: util.removeHexLeader(pendingImport.importTxid).reversebytes(),
            exportN: Number(pendingImport.nout.toString()),
            notarizationTxid: util.removeHexLeader(pendingImport.confirmedNotarizationTxid).reversebytes(),
            notarizationN: Number(pendingImport.confirmedNotarizationN.toString()),
            submittedat: submittedAt,
            outputs: buildPendingImportOutputs(pendingImport)
        };

        const fields = InteractorConfig.embedded ? recordFields :
            applyPendingImportOverride(recordFields, forceFor(pendingimports.length));
        pendingimports.push(new PendingImportRecord(fields));
    }

    return pendingimports;
}

async function getNotaryList() {
    const notaries = [];
    const iAddresses = await getNotaryIAddresses();

    for (let i = 0; i < iAddresses.length; i++) {
        const iAddress = iAddresses[i];
        const mapping = await delegatorContract.methods.notaryAddressMapping(iAddress).call();

        notaries.push({
            index: i,
            iaddress: util.uint160ToVAddress(iAddress, constants.IADDRESS),
            ethaddress: mapping.main || mapping[0],
            state: Number(mapping.state || mapping[2] || 0)
        });
    }

    return notaries;
}

// NOTARY_COUNT must equal the contract's notaries.length: notaries(N-1) must exist and
// notaries(N) must revert out-of-bounds. Refuse to start otherwise.
async function validateNotaryCount() {
    const notaryCount = constants.NOTARY_COUNT[InteractorConfig.ticker];

    try {
        await delegatorContract.methods.notaries(notaryCount - 1).call();
    } catch (error) {
        throw new Error(`NOTARY_COUNT (${notaryCount}) exceeds on-chain notaries: notaries(${notaryCount - 1}) failed: ${errorMessage(error)}`);
    }

    let extra;
    try {
        extra = await delegatorContract.methods.notaries(notaryCount).call();
    } catch (error) {
        if (isArrayBoundsError(error) || isBareRevertError(error)) {
            return;
        }
        throw new Error(`NOTARY_COUNT check failed: notaries(${notaryCount}) unexpected error: ${errorMessage(error)}`);
    }
    throw new Error(`NOTARY_COUNT (${notaryCount}) is less than on-chain notaries: notaries(${notaryCount}) returned ${extra}`);
}

async function getNotaryIAddresses() {
    const contract = delegatorContract;
    const known = notaryIAddresses;
    const sinceRead = known ? Date.now() - known.at : -1;
    if (known && known.contract === contract && sinceRead >= 0 && sinceRead < NOTARY_LIST_MAX_AGE_MS) {
        return known.list;
    }

    const notaryCount = constants.NOTARY_COUNT[InteractorConfig.ticker];
    const iAddresses = [];

    for (let i = 0; i < notaryCount; i++) {
        iAddresses.push(await contract.methods.notaries(i).call());
    }

    notaryIAddresses = { contract, list: iAddresses, at: Date.now() };
    return iAddresses;
}

function decodeVoteBitmap(encodedValue, notaries) {
    const bitmap = (!encodedValue || encodedValue === '0x') ? 0 : Number(abi.decodeParameter('uint32', encodedValue)) >>> 0;
    const voters = notaries
        .filter(notary => ((bitmap >>> notary.index) & 1) === 1)
        .map(notary => ({ notaryindex: notary.index, iaddress: notary.iaddress }));

    return { count: voters.length, voters };
}

async function buildPendingImportState(importTxid, notaries, nowTs) {
    const pendingBytes = await delegatorContract.methods.storageGlobal(computePendingImportKey(importTxid)).call();

    if (!pendingBytes || pendingBytes === '0x') {
        return null;
    }

    let pendingImport;
    try {
        [pendingImport] = abiCoder.decode([PENDING_IMPORT_TUPLE], pendingBytes);
    } catch (error) {
        return {
            exporttxid: util.removeHexLeader(importTxid).reversebytes(),
            status: "undecodable",
            error: errorMessage(error)
        };
    }
    const state = Number(pendingImport.state.toString());
    const submittedAt = Number(pendingImport.submittedAt.toString());
    const cooldownEndsAt = submittedAt + IMPORT_RELEASE_COOLDOWN_SECONDS;

    const [approveBytes, rejectBytes] = await Promise.all([
        delegatorContract.methods.storageGlobal(computeReleaseVoteKey(importTxid)).call(),
        delegatorContract.methods.storageGlobal(computeRejectVoteKey(importTxid)).call()
    ]);

    const activeNotaries = notaries.filter(notary => notary.state === 1);
    const votesrequired = Math.floor(activeNotaries.length / 2) + 1;
    const acceptance = decodeVoteBitmap(approveBytes, notaries);
    const rejection = decodeVoteBitmap(rejectBytes, notaries);
    const incooldown = state !== IMPORT_STATE_REJECTED && nowTs < cooldownEndsAt;

    let status;
    if (state === IMPORT_STATE_REJECTED || rejection.count >= votesrequired) {
        status = "rejected";
    } else if (acceptance.count >= votesrequired) {
        status = "approved";
    } else if (incooldown) {
        status = "cooldown";
    } else {
        status = "awaitingvotes";
    }

    return {
        exporttxid: util.removeHexLeader(importTxid).reversebytes(),
        exporttxoutnum: Number(pendingImport.nout.toString()),
        notarizationtxid: util.removeHexLeader(pendingImport.confirmedNotarizationTxid).reversebytes(),
        notarizationtxoutnum: Number(pendingImport.confirmedNotarizationN.toString()),
        status,
        state,
        rejected: status === "rejected",
        submittedat: submittedAt,
        cooldownendsat: cooldownEndsAt,
        incooldown,
        cooldownremaining: incooldown ? cooldownEndsAt - nowTs : 0,
        fees: util.uint64ToVerusFloat(pendingImport.fees.toString()),
        votesrequired,
        votescast: acceptance.count + rejection.count,
        acceptancevotes: acceptance.count,
        rejectionvotes: rejection.count,
        acceptancevotesneeded: Math.max(votesrequired - acceptance.count, 0),
        rejectionvotesneeded: Math.max(votesrequired - rejection.count, 0),
        acceptedby: acceptance.voters,
        rejectedby: rejection.voters,
        ivoted: hasVoteInBitmap(approveBytes, cachedNotaryIndex) || hasVoteInBitmap(rejectBytes, cachedNotaryIndex),
        outputs: buildPendingImportOutputs(pendingImport)
    };
}

/**
 * Initializes the ETH interactor
 * @param {{ ticker: string, debug?: boolean, debugsubmit?: boolean, debugnotarization?: boolean, noimports?: boolean, checkhash?: boolean, runtimeSettings?: object, embedded?: boolean }} config
 */
exports.init = async (config = {}) => {
    settings = config.runtimeSettings ? { ...config.runtimeSettings } : undefined;
    cachedNotaryIndex = null;
    cachedNotaryIAddress = null;
    lastblocknumber = null;
    lasttimestamp = null;
    providerAliveAt = 0;
    notaryContextResolved = null;
    exportResults.clear();
    chainView.reset();
    inFlightImports.clear();
    inFlightNotarizations.clear();
    inFlightVotes.clear();
    inFlightRevoke = false;
    lastUsedNonce = null;

    try {
        InteractorConfig.init(
            config.ticker,
            config.debug,
            config.debugsubmit,
            config.debugnotarization,
            config.noimports,
            config.checkhash,
            config.userpass,
            config.rpchost,
            config.rpcallowip,
            config.nowitnesssubmissions,
            config.embedded,
        )

        const providerReady = await setupConf();
        if (!providerReady) {
            throw new Error('Ethereum provider is not ready');
        }
        await validateNotaryCount();
        await resolveAndCacheNotaryContext();

        await Promise.all([initApiCache(), initBlockCache()]);

        eventListener(settings.delegatorcontractaddress);

        return settings.rpcport;
    } catch (error) {
        try {
            await clearInitializationState();
        } catch (cleanupError) {
            console.error('BridgeKeeper provider cleanup failed:', errorMessage(cleanupError));
        }
        throw error;
    }
};

async function clearInitializationState() {
    restoreConsoleLog?.();
    // An in-flight connection check must not reopen a provider after shutdown.
    settings = undefined;
    if (restorationPromise) await restorationPromise;
    lastRestorationAttempt = 0;
    InteractorConfig._userpass = undefined;
    account = undefined;
    noaccount = true;
    delegatorContract = undefined;
    cachedNotaryIndex = null;
    cachedNotaryIAddress = null;
    notaryContextResolved = null;
    providerAliveAt = 0;
    inFlightImports.clear();
    inFlightNotarizations.clear();
    inFlightVotes.clear();
    inFlightRevoke = false;
    lastUsedNonce = null;

    try {
        await disconnectProviderSocket();
    } finally {
        const wallet = web3?.eth.accounts.wallet;
        provider = undefined;
        web3 = undefined;
        wallet?.clear();
    }
}

async function disconnectProviderSocket() {
    clearTimeout(headPollTimer);
    headPollTimer = null;
    try {
        notarizationEvent?.unsubscribe(function() {});
        blockEvent?.unsubscribe(function() {});
        web3?.eth.clearSubscriptions();
    } finally {
        notarizationEvent = undefined;
        blockEvent = undefined;
        await provider?.disconnect();
    }
}

exports.end = clearInitializationState;

// for unit tests
function setStateForTest(state) {
    ({ web3 = web3, provider = provider, settings = settings, delegatorContract = delegatorContract, account = account } = state);
    lastblocknumber = null;
    lasttimestamp = null;
    cachedNotaryIndex = null;
    cachedNotaryIAddress = null;
    notaryIAddresses = null;
    notaryContextResolved = null;
    providerAliveAt = 0;
    exportResults.clear();
    chainView.reset();
}
exports._internal = { guardSubscription, isValidBlockHeader, readPendingImportState, setStateForTest, chainView,
    resolveAndCacheNotaryContext, pollHead, NOTARY_CONTEXT_MAX_AGE_MS,
    getNotaryContext: () => ({ index: cachedNotaryIndex, iAddress: cachedNotaryIAddress }) };

exports.web3status = async () => {
    let websocketOk = false;
    try {
        if(web3) {
            websocketOk = await timeoutCheck(web3.eth.net.isListening(), 3000)
        }
    } catch (error) {
        websocketOk = false;
    }
    return websocketOk;
}

// web3 formats a notification before any callback runs, and a throw there (a null header, a decimal quantity, a short
// miner) is uncaught and exits the process. Wrap this subscription's formatter and handler so a bad one is dropped.
function guardSubscription(subscription, label) {
    const definition = subscription.options.subscription || {};
    const formatter = definition.outputFormatter;
    const handler = definition.subscriptionHandler;
    subscription.options.subscription = Object.assign({}, definition, {
        outputFormatter: formatter ? (result) => {
            try {
                return formatter(result);
            } catch (error) {
                log(label + ": dropped malformed notification: " + errorMessage(error));
                return null;
            }
        } : undefined,
        subscriptionHandler: handler ? function (output) {
            if (output == null) return;
            try {
                return handler.call(this, output);
            } catch (error) {
                log(label + ": notification handler failed: " + errorMessage(error));
            }
        } : undefined
    });
    return subscription;
}

function isValidBlockHeader(blockHeader) {
    return blockHeader != null && Number.isSafeInteger(blockHeader.number) && blockHeader.number >= 0 &&
        typeof blockHeader.hash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(blockHeader.hash) && blockHeader.timestamp != null;
}

function eventListener(notarizerAddress) {

    // Log filter only: eth_subscribe/eth_getLogs accept just fromBlock, toBlock, address,
    // topics, blockHash. Strict clients (anvil, reth) reject unknown keys, which would
    // silently kill the subscription. Reconnect behaviour lives on the provider (web3Options).
    let options = {
        address: notarizerAddress,
        topics: [
            '0x680ce19d19cb7479bae869cebd27efcca33f6f22a43fd4d52d6c62a64890b7fd'
        ]
    };

    if (notarizationEvent === undefined) {
      notarizationEvent = web3.eth.subscribe('logs', options, function(error, result) {
          if (!error) log('Notarization at ETH Height: ' +  result?.blockNumber);
          else console.log("notarizationEvent", error);
      }).on("data", function() {
          log('***** EVENT: New Notarization, Clearing the cache(data)*********');
          clearApiResults();
          setCachedApi(null, 'lastgetNotarizationDatatime');
          // await setCachedApi(log?.blockNumber, 'lastNotarizationHeight');
      }).on("changed", function() {
          log('***** EVENT: New Notarization, Clearing the cache(changed)**********');
          chainView.breakView();
      });
      guardSubscription(notarizationEvent, "notarizationEvent");
    }

    if (headPollingEnabled()) {
      if (headPollTimer === null) scheduleHeadPoll();
    } else if (blockEvent === undefined) {
      blockEvent = web3.eth.subscribe('newBlockHeaders', (error, blockHeader) => {
        if (error) {
          console.error("blockEvent error:", error);
        } else if (!isValidBlockHeader(blockHeader)) {
          log("blockEvent: ignored malformed block header");
        } else {
          providerAliveAt = Date.now();
          chainView.observeHead(blockHeader).catch((callbackError) => {
            log("blockEvent: header handling failed: " + errorMessage(callbackError));
          });
        }
      });
      guardSubscription(blockEvent, "blockEvent");
    }
}

function headPollingEnabled() {
    return settings?.pollhead == "true" || process.env.BRIDGEKEEPER_POLL_HEAD === '1';
}

function scheduleHeadPoll() {
    const delay = nextHeadPollDelay(Date.now(), lasttimestamp == null ? null : Number(lasttimestamp) * 1000);
    const timer = setTimeout(async () => {
        try {
            await pollHead();
        } catch (error) {
            log("head poll failed: " + errorMessage(error));
        }
        if (headPollTimer === timer) scheduleHeadPoll();
    }, delay);
    timer.unref();
    headPollTimer = timer;
}

async function pollHead() {
    const socket = provider;
    const block = await timeoutCheck(web3.eth.getBlock('latest'), BLOCK_READ_TIMEOUT_MS);
    if (socket !== provider) return;
    providerAliveAt = Date.now();
    if (isValidBlockHeader(block)) await chainView.observeHead(block);
}

function clearApiResults() {
    exportResults.clear();
    return clearCachedApis();
}

function amountFromValue(incoming) {
    return util.convertToInt64(incoming);
}

function serializeCCurrencyValueMap(ccvm) {

    let encodedOutput = Buffer.from(util.removeHexLeader(ccvm.currency), 'hex');
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(amountFromValue(ccvm.amount), 64)]);

    return encodedOutput
}

function serializeCCurrencyValueMapVarInt(ccvm) {

    let encodedOutput = Buffer.from(util.removeHexLeader(ccvm.currency), 'hex');
    encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(ccvm.amount)]);

    return encodedOutput
}



function serializeCrossChainExport(cce) {

    let encodedOutput = util.writeUInt(cce.version, 16);
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(cce.flags, 16)]);
    encodedOutput = Buffer.concat([encodedOutput, bitGoUTXO.address.fromBase58Check(cce.sourcesystemid, 160).hash]);
    //hashtransfers uint256
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(cce.hashtransfers), 'hex')]);
    encodedOutput = Buffer.concat([encodedOutput, bitGoUTXO.address.fromBase58Check(cce.destinationsystemid, 160).hash]);
    encodedOutput = Buffer.concat([encodedOutput, bitGoUTXO.address.fromBase58Check(cce.destinationcurrencyid, 160).hash]);
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from('0000', 'hex')]); //exporter set to type 00 and address length 00
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(cce.firstinput, 32)]);
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(cce.numinputs, 32)]);
    encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(cce.sourceheightstart)]);
    encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(cce.sourceheightend)]);
    //totalfees CCurrencyValueMap
    encodedOutput = Buffer.concat([encodedOutput, util.serializeCCurrencyValueMapArray(cce.totalfees)]);
    //totalamounts CCurrencyValueMap
    encodedOutput = Buffer.concat([encodedOutput, util.serializeCCurrencyValueMapArray(cce.totalamounts)]);
    //totalburned CCurrencyValueMap
    encodedOutput = Buffer.concat([encodedOutput, util.writeCompactSize(1), serializeCCurrencyValueMap(cce.totalburned[0])]); //fees always blank value map 0
    //CTransfer DEstionation for Reward Address

    let reserveTransfers = Buffer.alloc(1);
    reserveTransfers.writeUInt8(0); //empty reserve transfers

    encodedOutput = Buffer.concat([encodedOutput, reserveTransfers]);

    return encodedOutput;
}

function serializeCReserveTransfers(crts) {

    let encodedOutput = Buffer.from('');
    for (let i = 0; i < crts.length; i++) {
        encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(crts[i].version)]); // should be 1 for single transfer
        if (crts[i].currencyvalue)
            encodedOutput = Buffer.concat([encodedOutput, serializeCCurrencyValueMapVarInt(crts[i].currencyvalue)]); // TODO: [EB-2] Varint instead of uint64
        else
            encodedOutput = Buffer.concat([encodedOutput, serializeCCurrencyValueMapVarInt(crts[i].currencyvalues)]);

        encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(crts[i].flags)]);
        encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].feecurrencyid), 'hex')]);
        encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(crts[i].fees)]);
        encodedOutput = Buffer.concat([encodedOutput, util.serializeCTransferDestination(crts[i].destination)]);
        if (crts[i].destcurrencyid)
            encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].destcurrencyid), 'hex')]);
        else
            encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].destinationcurrencyid), 'hex')]);
        if ((crts[i].flags & constants.RESERVE_TO_RESERVE) == constants.RESERVE_TO_RESERVE)
            encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].secondreserveid), 'hex')]);

        if ((crts[i].flags & constants.CROSS_SYSTEM) == constants.CROSS_SYSTEM && crts[i].destsystemid)
            encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].destsystemid), 'hex')]);
        else if ((crts[i].flags & constants.CROSS_SYSTEM) == constants.CROSS_SYSTEM && crts[i].exportto)
            encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(crts[i].exportto), 'hex')]);

    }

    return encodedOutput;
}

//takes in an array of proof strings and serializes
function serializeEthProof(proofArray) {
    if (proofArray === undefined) return null;
    let encodedOutput = util.writeVarInt(proofArray.length);
    //loop through the array and add each string length and the string
    //serialize account proof
    for (let i = 0; i < proofArray.length; i++) {
        //remove the 0x at the start of the string
        let proofElement = util.removeHexLeader(proofArray[i]);
        encodedOutput = Buffer.concat([encodedOutput, util.writeCompactSize(proofElement.length / 2)]);
        encodedOutput = Buffer.concat([encodedOutput, Buffer.from(proofElement, 'hex')]);
    }
    return encodedOutput;
}

function serializeEthFullProof(ethProof) {
    let encodedOutput = Buffer.alloc(1);
    let version = 1;
    encodedOutput.writeUInt8(version);

    let type = constants.TRANSFER_TYPE_ETH;
    let typeBuffer = Buffer.alloc(1);
    typeBuffer.writeUInt8(type);
    encodedOutput = Buffer.concat([encodedOutput, typeBuffer]);

    //write accountProof length
    let sizeBuffer = Buffer.alloc(4);
    sizeBuffer.writeUInt32LE(1);
    encodedOutput = Buffer.concat([encodedOutput, sizeBuffer]);

    let branchTypeBuffer = Buffer.alloc(1);
    branchTypeBuffer.writeUInt8(4); //eth branch type
    encodedOutput = Buffer.concat([encodedOutput, branchTypeBuffer]);
    //merkle branch base
    encodedOutput = Buffer.concat([encodedOutput, branchTypeBuffer]);

    //serialize account proof
    encodedOutput = Buffer.concat([encodedOutput, serializeEthProof(ethProof.accountProof)]);
    //serialize address bytes 20
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(ethProof.address), 'hex')]);
    let balancehex = util.removeHexLeader(web3.utils.numberToHex(ethProof.balance));
    let temphexreversed = web3.utils.padLeft(balancehex, 64).reversebytes();
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(temphexreversed, 'hex')]);

    //serialize codehash bytes 32
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(ethProof.codeHash), 'hex')]);
    //serialize nonce as uint32

    encodedOutput = Buffer.concat([encodedOutput, util.writeVarInt(ethProof.nonce)]);
    //serialize storageHash bytes 32
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(util.removeHexLeader(ethProof.storageHash), 'hex')]);

    //loop through storage proofs
    let key = util.removeHexLeader(ethProof.storageProof[0].key);
    key = web3.utils.padLeft(key, 64);
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from(key, 'hex')]);
    encodedOutput = Buffer.concat([encodedOutput, serializeEthProof(ethProof.storageProof[0].proof)]);
    return encodedOutput;
}

async function getProof(eIndex, blockHeight) {
    let index = "0000000000000000000000000000000000000000000000000000000000000000";

    let position = Buffer.alloc(4);
    position.writeUInt32BE(eIndex);
    let posString = position.toString('hex');
    posString = web3.utils.padLeft(posString, 64);

    let key = web3.utils.sha3("0x" + posString + index, { "encoding": "hex" });

    // If error thrown, it is caught in the calling function
    let proof = await web3.eth.getProof(settings.delegatorcontractaddress, [key], blockHeight);
    return proof;
}

// create the component parts for the proof

function createComponents(transfers, startHeight, endHeight, previousExportHash, bridgeConverterActive) {

    let cce = createCrossChainExport(transfers, startHeight, endHeight, false, bridgeConverterActive);
    //Var Int Components size as this can only
    let encodedOutput = util.writeCompactSize(1);
    //eltype
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(7, 16)]);
    //elIdx
    encodedOutput = Buffer.concat([encodedOutput, util.writeUInt(0, 16)]);
    //elVchObj
    let exportKey = constants.VDXFDATAKEY[InteractorConfig.ticker];
    let serializedVDXF = Buffer.from(exportKey, 'hex');
    let version = 1;
    serializedVDXF = Buffer.concat([serializedVDXF, util.writeUInt(version, 1)]);

    let serialized = Buffer.from(serializeCrossChainExport(cce));

    let prevhash = Buffer.from(util.removeHexLeader(previousExportHash), 'hex');

    serialized = Buffer.concat([serialized, prevhash]);

    if (InteractorConfig.checkhash) {
        let hashofcce_reserves = ethersUtils.keccak256(serialized);
        let serialization = Buffer.concat([serializeCrossChainExport(cce), prevhash]);
        console.log("Hash of cce + prevhash: ", hashofcce_reserves.toString('hex'));
        console.log("serialization of ccx + previous txid hash: ", serialization.toString('hex'));
    }

    serialized = Buffer.concat([util.writeCompactSize(serialized.length), serialized]);

    serialized = Buffer.concat([serializedVDXF, serialized]);

    serialized = Buffer.concat([util.writeCompactSize(serialized.length), serialized]);

    encodedOutput = Buffer.concat([encodedOutput, serialized]);
    encodedOutput = Buffer.concat([encodedOutput, Buffer.from('00000000', 'hex')]); //no elproof
    return encodedOutput.toString('Hex');

}
//create an outbound trans
function createOutboundTransfers(transfers) {
    let outTransfers = [];
    for (let i = 0; i < transfers.length; i++) {
        let transfer = transfers[i];
        let outTransfer = {};
        outTransfer.version = 1;
        outTransfer.currencyvalues = {
            [util.ethAddressToVAddress(transfer.currencyvalue.currency, IAddressBaseConst)]: util.uint64ToVerusFloat(transfer.currencyvalue.amount)
        };
        outTransfer.flags = transfer.flags;
        if ((parseInt(outTransfer.flags) & constants.CROSS_SYSTEM) == constants.CROSS_SYSTEM) {
            outTransfer.exportto = util.ethAddressToVAddress(transfer.destsystemid, IAddressBaseConst);
        }
        outTransfer.feecurrencyid = util.ethAddressToVAddress(transfer.feecurrencyid, IAddressBaseConst);
        outTransfer.fees = util.uint64ToVerusFloat(transfer.fees);

        if ((parseInt(transfer.flags) & constants.RESERVETORESERVE) == constants.RESERVETORESERVE) {
            outTransfer.destinationcurrencyid = util.ethAddressToVAddress(transfer.secondreserveid, IAddressBaseConst);
            outTransfer.via = util.ethAddressToVAddress(transfer.destcurrencyid, IAddressBaseConst);
        } else {
            outTransfer.destinationcurrencyid = util.ethAddressToVAddress(transfer.destcurrencyid, IAddressBaseConst);
        }

        // The destination field is directly assigned from the transfer object as it is already converted
        outTransfer.destination = transfer.destination;

        outTransfers.push(outTransfer);
    }
    return outTransfers;
}

function createCrossChainExport(transfers, startHeight, endHeight, jsonready = false, bridgeConverterActive) {
    let cce = {};
    let hash = ethersUtils.keccak256(serializeCReserveTransfers(transfers));
    if (InteractorConfig.checkhash) {
        console.log("hash of transfers: ",hash.toString('Hex'));
    }
    cce.version = 1;
    cce.flags = 2;
    cce.sourcesystemid = InteractorConfig.ethSystemId;
    cce.hashtransfers = hash;
    cce.destinationsystemid = InteractorConfig.verusSystemId;

    if (bridgeConverterActive) {
        cce.destinationcurrencyid = InteractorConfig.bridgeId;
    } else {
        cce.destinationcurrencyid = InteractorConfig.verusSystemId;
    }

    cce.sourceheightstart = startHeight;
    cce.sourceheightend = endHeight;
    cce.numinputs = transfers.length;
    cce.totalamounts = [];
    let totalamounts = {};
    cce.totalfees = [];
    let totalfees = {};
    for (let i = 0; i < transfers.length; i++) {
        //sum up all the currencies
        if (util.uint160ToVAddress(transfers[i].currencyvalue.currency, IAddressBaseConst) in totalamounts)
            totalamounts[util.uint160ToVAddress(transfers[i].currencyvalue.currency, IAddressBaseConst)] += BigInt(transfers[i].currencyvalue.amount);
        else
            totalamounts[util.uint160ToVAddress(transfers[i].currencyvalue.currency, IAddressBaseConst)] = BigInt(transfers[i].currencyvalue.amount);
        //add fees to the total amounts
        if (util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst) in totalamounts)
            totalamounts[util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst)] += BigInt(transfers[i].fees);
        else
            totalamounts[util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst)] = BigInt(transfers[i].fees);


        if (util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst) in totalfees)
            totalfees[util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst)] += BigInt(transfers[i].fees);
        else
            totalfees[util.uint160ToVAddress(transfers[i].feecurrencyid, IAddressBaseConst)] = BigInt(transfers[i].fees);
    }
    for (let key in totalamounts) {
        cce.totalamounts.push({ "currency": key, "amount": (jsonready ? util.uint64ToVerusFloat(totalamounts[key]) : totalamounts[key]) });
    }
    for (let key in totalfees) {
        cce.totalfees.push({ "currency": key, "amount": (jsonready ? util.uint64ToVerusFloat(totalfees[key]) : totalfees[key]) });
    }

    cce.totalburned = [{ "currency": '0x0000000000000000000000000000000000000000', "amount": 0 }]; // serialiser doesnt like empty strings or non BIgints
    cce.rewardaddress = ""; //  blank
    cce.firstinput = 1;
    // if (InteractorConfig.debugsubmit) {
    //     console.log("cce", JSON.stringify(cce),null,2);
    // }
    return cce;
}

// function createCrossChainExportToETH(transfers, blockHeight, jsonready = false) {
//     let cce = {};
//     let hash = ethersUtils.keccak256(serializeCReserveTransfers(transfers));
//     if (InteractorConfig.checkhash) {
//         console.log("hash of transfers: ",hash.toString('Hex'));
//         console.log("Serialize: ",serializeCReserveTransfers(transfers).slice(1).toString('Hex'));
//     }
//     cce.version = 1;
//     cce.flags = 2;
//     cce.sourcesystemid = util.convertVerusAddressToEthAddress(ETHSystemID);
//     cce.hashtransfers = addHexPrefix(hash);
//     cce.destinationsystemid = util.convertVerusAddressToEthAddress(InteractorConfig.verusSystemId);

//     if (transfers[0].destcurrencyid.slice(0, 2) == "0x" && transfers[0].destcurrencyid.length == 42) {
//         cce.destinationcurrencyid = transfers[0].destcurrencyid;
//     } else {
//         cce.destinationcurrencyid = util.convertVerusAddressToEthAddress(transfers[0].destcurrencyid);
//     }

//     cce.sourceheightstart = 1;
//     cce.sourceheightend = 2;

//     cce.numinputs = transfers.length;
//     cce.totalamounts = [];
//     let totalamounts = [];
//     cce.totalfees = [];
//     let totalfees = [];

//     for (let i = 0; i < transfers.length; i++) {
//         //sum up all the currencies
//         if (transfers[i].currencyvalue.currency in totalamounts)
//             totalamounts[transfers[i].currencyvalue.currency] += transfers[i].currencyvalue.amount;
//         else
//             totalamounts[transfers[i].currencyvalue.currency] = transfers[i].currencyvalue.amount;
//         //add fees to the total amounts
//         if (transfers[i].feecurrencyid in totalamounts)
//             totalamounts[transfers[i].feecurrencyid] += transfers[i].fees;
//         else
//             totalamounts[transfers[i].feecurrencyid] = transfers[i].fees;

//         if (transfers[i].feecurrencyid in totalfees)
//             totalfees[transfers[i].feecurrencyid] += transfers[i].fees;
//         else
//             totalfees[transfers[i].feecurrencyid] = transfers[i].fees;
//     }
//     for (let key in totalamounts) {
//         cce.totalamounts.push({ "currency": key, "amount": (jsonready ? util.uint64ToVerusFloat(totalamounts[key]) : totalamounts[key]) });
//     }
//     for (let key in totalfees) {
//         cce.totalfees.push({ "currency": key, "amount": (jsonready ? util.uint64ToVerusFloat(totalfees[key]) : totalfees[key]) });
//     }

//     cce.totalburned = [{ "currency": '0x0000000000000000000000000000000000000000', "amount": 0 }];
//     cce.rewardaddress = {};
//     cce.firstinput = 1;
//     return cce;
// }

async function restoreProviderSocket() {
  const now = Date.now();
  
  // If there's an ongoing restoration, wait for it instead of returning false
  if (restorationPromise !== null) {
    log("web3 provider is already being restored, waiting...");
    try {
      return await restorationPromise;
    } catch (e) {
      return false;
    }
  }
  
  // Check cooldown to prevent rapid-fire restoration attempts
  if (now - lastRestorationAttempt < RESTORATION_COOLDOWN_MS) {
    const remainingCooldown = Math.ceil((RESTORATION_COOLDOWN_MS - (now - lastRestorationAttempt)) / 1000);
    log(`web3 restoration on cooldown, ${remainingCooldown}s remaining`);
    return false;
  }
  
  lastRestorationAttempt = now;
  
  // Create a promise that concurrent callers can await
  restorationPromise = (async () => {
    try {
      log("Attempting to restore web3 provider...");
      let online = await setupConf();
      if (online) {
        await chainView.breakView();
        eventListener(settings.delegatorcontractaddress);
        log("web3 provider restored successfully");
      } else {
        log("web3 provider restoration failed");
      }
      return online;
    } catch (e) {
            log("web3 provider restoration error: " + errorMessage(e));
      return false;
    } finally {
      restorationPromise = null;
    }
  })();
  
  return restorationPromise;
}

/** core functions */
const timeoutCheck = (prom, time) => Promise.race([
    prom,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error(`Operation timed out after ${time}ms`)), time))
]);

async function isProviderSocketOnline() {
  let online = false;
  
  const activeSettings = settings;
  if (!activeSettings || !web3) {
    log('web3 is not initialized');
    return false;
  }

  const sinceAlive = Date.now() - providerAliveAt;
  if (sinceAlive >= 0 && sinceAlive < PROVIDER_ALIVE_MS) return true;
  
  try {
    online = await timeoutCheck(web3.eth.net.isListening(), 5000);
  } catch (e) {
    online = false;
        log('web3 isListening check failed: ' + errorMessage(e, 'timeout'));
  }
  
  if (activeSettings !== settings) return false;
  if (!online) {
    // attempt to restore/re-connect
    online = await restoreProviderSocket();
  }
  if (online === true) providerAliveAt = Date.now();
  
  return online === true;
}

exports.checkProvider = isProviderSocketOnline;

exports.getInfo = async() => {
    //the daemon checks version and chainid and reads blocks for its notary record
    //if the provider is offline an error result is returned, if there is no tip timestamp yet the result is null
    try {
        var d = new Date();
        var timenow = d.valueOf();
        let cacheGetInfo = await getCachedApi('getInfo');
        let getInfo = cacheGetInfo ? JSON.parse(cacheGetInfo) : null;
        
        if (globaltimedelta + globallastinfo < timenow || !getInfo) {
            let isOnline = await isProviderSocketOnline();
            if (isOnline !== true) {
              return { "result": { error: true, message: "web3 provider is not connected" } };
            }

            globallastinfo = timenow;
            const blknum = lastblocknumber;
            const timestamp  = lasttimestamp;
            if(!timestamp) {
                return { "result": null };
            }
            getInfo = {
                "version": 2000753,
                "name": "vETH",
                "VRSCversion": constants.VERSION,
                "blocks": blknum,
                "tiptime": timestamp,
                "chainid": constants.VETHCURRENCYID[InteractorConfig.ticker]
            }
            log("Command: getinfo");
            await setCachedApi(getInfo, 'getInfo');
        }

        return { "result": getInfo };
        
        
    } catch (error) {
        console.log( "Error getInfo:" + error);
        return { "result": { "error": true, "message": error } };
    }
}

exports.getCurrency = async(input) => {
    try {
        const currency = input && input[0];
        if (currency !== InteractorConfig.ethSystemId) {
            return { "result": { "error": true, "message": "Unsupported currency ID" } };
        }

        const cacheKey = `getCurrency:${InteractorConfig.ticker}:${currency}`;
        const cacheTimeKey = `${cacheKey}:time`;
        const timenow = Date.now();
        const [cachedCurrency, cachedTime] = await Promise.all([
            getCachedApi(cacheKey),
            getCachedApi(cacheTimeKey)
        ]);
        let getCurrency = cachedCurrency ? JSON.parse(cachedCurrency) : null;

        if (!cachedTime || JSON.parse(cachedTime) + globaltimedelta < timenow || !getCurrency) {
            const notaries = (await getNotaryList()).filter(notary => notary.state === 1);

            getCurrency = {
                "version": 2000753,
                "name": "VETH",
                "options": 172,
                "currencyid": InteractorConfig.ethSystemId,
                "parent": InteractorConfig.verusSystemId,
                "systemid": InteractorConfig.verusSystemId,
                "notarizationprotocol": 1,
                "proofprotocol": 3,
                "nativecurrencyid": {
                    "address": util.convertVerusAddressToEthAddress(currency),
                    "type": constants.ETH_ADDRESS_TYPE
                },
                "launchsystemid": InteractorConfig.verusSystemId,
                "startblock": 0,
                "endblock": 0,
                "initialsupply": 0,
                "prelaunchcarveout": 0,
                "gatewayid": InteractorConfig.ethSystemId,
                "notaries": notaries.map(notary => notary.iaddress),
                "minnotariesconfirm": Math.floor(notaries.length / 2) + 1,
                "gatewayconvertername": "Bridge"
            };
            log("Command: getcurrency");
            await Promise.all([
                setCachedApi(getCurrency, cacheKey),
                setCachedApi(timenow, cacheTimeKey)
            ]);
        }

        return { "result": getCurrency };
    } catch (error) {
        console.log( "getCurrency:" + error);
        return { "result": { "error": true, "message": error } };
    }
}

const fixEthTransferDestinations = (transfers) => {

    // ETH transfers concatenate the gateway and auxdest on to the end of the destinationaddress as serialized data
    // This utility converts it back into a normal ReserveTransferDestination format

    const fixedTransfers = [];

    for (const transfer of transfers) {

        const destinationType = transfer.destination.destinationtype;
        const serializedData = Buffer.from(util.removeHexLeader(transfer.destination.destinationaddress), 'hex');

        const stream = Buffer.concat([
            Buffer.from([destinationType]),
            // NOTE: this is always 20 bytes from the smart contract transfers as the length of the serializedData is not just the address vector 
            // it has additional data concatenated on the end . (address_vec + gatewaydata + auxdests )
            util.writeCompactSize(constants.UINT160_LENGTH), 
            serializedData
        ]);
        const destination = deserializer.readTranferdestination({ stream, output: {} }).retVal;

        fixedTransfers.push({
            ...transfer,
            destination
        });

    }
    return fixedTransfers;
};

exports.fixEthTransferDestinations = fixEthTransferDestinations;

const EXPORT_SETS_PER_CALL = 20;
const EXPORT_RANGE_WINDOW_BLOCKS = 100;

// Returns the first ready export sets from startHeight, at most EXPORT_SETS_PER_CALL of them. The contract view walks
// and copies every set in its range, so a large backlog in one call can pass the node's eth_call gas cap and fail on
// every retry. verusd imports the sets in order, so a prefix always makes progress. startHeight is the start of the set
// verusd has already imported (ending at importedEndHeight), which is always in the window and gets dropped by verusd,
// so the window grows until it finds a set ending after importedEndHeight or covers the whole range, in which case the
// last call is the same as one call over the whole range.
async function getReadyExportsPrefix(startHeight, endHeight, importedEndHeight) {
    const start = Number(startHeight);
    const end = Number(endHeight);
    const importedEnd = Number(importedEndHeight);
    let window = EXPORT_RANGE_WINDOW_BLOCKS;

    while (true) {
        const rangeEnd = Math.min(end, start + window);
        const sets = await delegatorContract.methods.getReadyExportsByRange(startHeight, rangeEnd).call();
        if (sets.some(set => Number(set.endHeight) > importedEnd) || rangeEnd >= end) {
            return sets.slice(0, EXPORT_SETS_PER_CALL);
        }
        window *= 2;
    }
}

exports.getExports = async(input) => {
    let output = [];
    let chainname = input[0];
    let heightstart = input[1];
    let heightend = input[2];

    let srtInput = JSON.stringify(input);

    // web3 connection management
    let isOnline = await isProviderSocketOnline();
    if (isOnline !== true) {
      return { "result": { error: true, message: "web3 provider is not connected" } };
    }

    heightstart = heightstart == 1 ? 0 : heightstart;

    try {
        const canonicalHash = await chainView.blockHash(heightend);
        const storedExports = exportResults.get(srtInput);

        if (storedExports && storedExports.blockHash === canonicalHash) {
            return { "result": JSON.parse(storedExports.output) };
        }

        //input chainname should always be VETH
        let bridgeConverterActive;

        if (chainname != constants.VERUSSYSTEMID[InteractorConfig.ticker]) throw `i-Address not ${InteractorConfig.ticker}`;

        const previousStartHeight = await delegatorContract.methods.exportHeights(heightstart).call();
        const exportSets = await getReadyExportsPrefix(previousStartHeight, heightend, heightstart);

        log("Height end: ", heightend, "heightStart:", heightstart, {previousStartHeight});

        for (const exportSet of exportSets) {
            //loop through and add in the proofs for each export set and the additional fields

            let outputSet = {};

            const importCurrency = (parseInt(exportSet.transfers[0].flags) & constants.FLAG_IMPORT_TO_SOURCE) > 0 ? 
                                        exportSet.transfers[0].currencyvalue.currency : 
                                          exportSet.transfers[0].destcurrencyid ;
            bridgeConverterActive = (importCurrency.toLowerCase() === constants.BRIDGECURRENCYHEX[InteractorConfig.ticker].toLowerCase())
                                   
            outputSet.height = exportSet.endHeight;
            outputSet.txid = util.removeHexLeader(exportSet.exportHash).reversebytes(); //export hash used for txid
            outputSet.txoutnum = 0;

            // Fix the returned TransferDestinations from ETH as all data is packed into the destinationaddress bytes array instead of into other objects
            const fixedExportSet = fixEthTransferDestinations(exportSet.transfers);

            outputSet.exportinfo = createCrossChainExport(fixedExportSet, exportSet.startHeight, exportSet.endHeight, true, bridgeConverterActive);
            outputSet.partialtransactionproof = await getProof(exportSet.startHeight, heightend);

            let components = createComponents(fixedExportSet, exportSet.startHeight, exportSet.endHeight, exportSet.prevExportHash, bridgeConverterActive);
            outputSet.partialtransactionproof = serializeEthFullProof(outputSet.partialtransactionproof).toString('hex') + components;

            //build transfer list
            outputSet.transfers = createOutboundTransfers(fixedExportSet);
            if (InteractorConfig.debugnotarization)
                console.log("First Ethereum Send to Verus: ", outputSet.transfers[0].currencyvalues, " to ", outputSet.transfers[0].destination);
            //loop through the
            output.push(outputSet);

        }

        // if (InteractorConfig.debugsubmit) {
        //     console.log(JSON.stringify(output, null, 2));
        // }

        exportResults.delete(srtInput);
        exportResults.set(srtInput, { blockHash: canonicalHash, output: JSON.stringify(output) });
        if (exportResults.size > MAX_EXPORT_RESULTS) exportResults.delete(exportResults.keys().next().value);
        return { "result": output };

    } catch (error) {
        let message = "unknown";
        if (error && error.message == "Returned error: execution reverted" && heightstart == 0)
            message = "First get Export call, no exports found.";
        else if (error && error.message)
            message = error.message;
        else if (error)
          message = JSON.stringify(error);
        
        console.log("getExports error:", message);
        return { "result": { "error": true, "message": message } };
    }
}

exports.getBestProofRoot = async(input) => {
    //loop through the proofroots and check each one

    let proofroots = input[0].proofroots;
    let bestindex = -1;
    let validindexes = [];
    let latestproofroot = {};
    let latestBlock = null;
    const cachedValue = await getCachedApi('lastGetBestProofRoot');

    if (lastblocknumber != null) {
        latestBlock = lastblocknumber;
        if (!cachedValue || Number(cachedValue) !== Number(latestBlock)) {
            await setCachedApi(latestBlock, 'lastGetBestProofRoot');
        }
    } else if (cachedValue) {
        latestBlock = JSON.parse(cachedValue);
    } else {
        // Wait for the first block header before producing a stable proof root.
        return { "result": { "error": true } };
    }

    try {
        if (input.length && proofroots) {
            for (let i = 0; i < proofroots.length; i++) {

                if (parseInt(proofroots[i].height) < (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_CONTRACT_START_HEIGHT : constants.ETH_CONTRACT_START_HEIGHT)){
                    log("height: " + proofroots[i].height + ", is greater than contract start height");
                    continue;
                }  
                let isValid = false;
                try {
                    isValid = await checkProofRoot(proofroots[i]);
                } catch (error) {
                    // e.g. a height beyond our node's head: omit this index rather than fail the call
                    log("getBestProofRoot: skipping proofroot index " + i + " (height " + proofroots[i].height + "): " + errorMessage(error));
                    continue;
                }
                if (isValid) {
                    validindexes.push(i);
                    if (bestindex == -1)
                        bestindex = i;
                    if (proofroots[bestindex].height < proofroots[i].height) {
                        bestindex = i;
                    }
                }
                else if (InteractorConfig.debugnotarization) {
                    log("invalid proofroot at index: ", i);
                }
            }
        }

        let latestProofHeight = 0;

        if (bestindex != -1 && !validindexes.includes(bestindex)) {
            throw new Error("Selected proof root did not pass validation");
        }

        if(bestindex != -1)
            latestProofHeight = proofroots[bestindex].height;

        if (parseInt(latestProofHeight) >= (parseInt(latestBlock) - 30)) {
            latestproofroot = proofroots[bestindex];
        } else {
            // Potential save calls to getProofRoot by caching last proof root at latestBlock - 30;
            latestproofroot = await getProofRoot(parseInt(latestBlock) - 30);
        }

        let laststableproofroot = null;

        laststableproofroot = await getProofRoot(parseInt(latestBlock) - 30);

        if (InteractorConfig.debugnotarization) {
            console.log("getbestproofroot result:", { bestindex, validindexes, latestproofroot, laststableproofroot });
        }

        let retval = { "result": { bestindex, validindexes, latestproofroot, laststableproofroot} };

        return retval;

    } catch (error) {
        let message = "unknown";
        if (error && error.message)
            message = error.message;
        else if (error)
          message = JSON.stringify(error);
        
        console.log("getBestProofRoot error:", message);
        return { "result": { "error": true, "message": message } };
    }
}

function getProofRootTransactionIndex(transactionCount) {
    return transactionCount === 1 ? 0 : Math.ceil(transactionCount / 2);
}

async function getProofRootGasPriceInSats(block) {
    if (block.transactions.length === 0) {
        return block.baseFeePerGas == null ? BigInt(0) : BigInt(block.baseFeePerGas) / BigInt(10);
    }

    const transactionIndex = getProofRootTransactionIndex(block.transactions.length);
    const transaction = await web3.eth.getTransaction(block.transactions[transactionIndex]);
    if (!transaction || transaction.gasPrice == null) {
        throw new Error(`Gas price transaction not found for block ${block.number}`);
    }

    if (InteractorConfig.debugnotarization) {
        console.log(
            `[ProofRootGas] Block: ${block.number}, TxIndex: ${transactionIndex}, TxHash: ${transaction.hash}, ` +
            `GasPrice: ${transaction.gasPrice}, MaxFeePerGas: ${transaction.maxFeePerGas || 'n/a'}, ` +
            `MaxPriorityFeePerGas: ${transaction.maxPriorityFeePerGas || 'n/a'}, BaseFee: ${block.baseFeePerGas || 'n/a'}`
        );
    }

    return BigInt(transaction.gasPrice) / BigInt(10);
}

function getBridge2RelaunchHeight() {
    return InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_BRIDGE2_RELAUNCH_HEIGHT : constants.ETH_BRIDGE2_RELAUNCH_HEIGHT;
}

// Bridge 2 relaunch fork: scale the gas read from the block by the multiplication factor, floored at the minimum.
function applyBridge2RelaunchGasFactor(gasPriceInSATS) {
    const adjustedGas = gasPriceInSATS * BigInt(constants.BRIDGE2_RELAUNCH_GAS_MULTIPLIER_NUMERATOR) /
        BigInt(constants.BRIDGE2_RELAUNCH_GAS_MULTIPLIER_DENOMINATOR);
    const minGas = BigInt(constants.BRIDGE2_RELAUNCH_MIN_GAS_SATS);
    return adjustedGas < minGas ? minGas : adjustedGas;
}

const ZERO_PROOF_ROOT_POWER = '0'.repeat(64);
const POST_MERGE_PROOF_ROOT_POWER = {
    VRSCTEST: '000000000000000000000000000000000000000000000000003c656d23029ab0',
    VRSC: '000000000000000000000000000000000000000000000c70d815d562d3cfa955'
};

function normalizeProofRootPower(power) {
    if (typeof power !== 'string' && typeof power !== 'number' && typeof power !== 'bigint') {
        return undefined;
    }

    const value = String(power).replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{1,64}$/.test(value)) {
        return undefined;
    }

    return value.padStart(64, '0');
}

// Newer clients (e.g. geth) omit totalDifficulty from block responses. Post-merge the total
// difficulty is frozen, so emit the known final value so every notary proposes the same power
// regardless of client.
function getBlockProofRootPower(block) {
    if (block?.totalDifficulty != null && String(block.totalDifficulty) !== '') {
        return BigInt(block.totalDifficulty).toString(16);
    }
    return BigInt('0x' + POST_MERGE_PROOF_ROOT_POWER[InteractorConfig.ticker]).toString(16);
}

function isValidProofRootPower(power, localPower) {
    const normalizedPower = normalizeProofRootPower(power);
    if (!normalizedPower) {
        return false;
    }

    const postMergePower = POST_MERGE_PROOF_ROOT_POWER[InteractorConfig.ticker];
    const normalizedLocalPower = normalizeProofRootPower(localPower);
    if (normalizedLocalPower && normalizedLocalPower !== ZERO_PROOF_ROOT_POWER &&
        normalizedLocalPower !== postMergePower) {
        return normalizedPower === normalizedLocalPower;
    }

    // Post-merge (or TD unavailable): accept the final TD, and zero from older bridgekeepers
    // that emitted 0 when their client omitted totalDifficulty.
    return normalizedPower === ZERO_PROOF_ROOT_POWER ||
        normalizedPower === postMergePower;
}

function cachedProofRootMatchesBlock(cachedProofRoot, block) {
    if (!cachedProofRoot || !block?.hash || !block?.stateRoot) {
        return false;
    }

    return cachedProofRoot.blockhash?.toLowerCase() === util.removeHexLeader(block.hash).reversebytes().toLowerCase() &&
        cachedProofRoot.stateroot?.toLowerCase() === util.removeHexLeader(block.stateRoot).reversebytes().toLowerCase() &&
        normalizeProofRootPower(cachedProofRoot.power) !== undefined;
}

async function trackedProofRoot(height, label) {
    const observed = chainView.seen();
    const current = chainView.current(height);
    if (current?.proofRoot) {
        return { observed, cachedBlock: current.proofRoot };
    }
    const known = chainView.tracked(height);
    if (!known?.proofRoot) {
        return { observed, cachedBlock: null };
    }
    const isOnline = await isProviderSocketOnline();
    if (isOnline !== true) {
        throw new Error(`[${label}] web3 provider is not connected`);
    }
    const block = await web3.eth.getBlock(height);
    if (!cachedProofRootMatchesBlock(JSON.parse(known.proofRoot), block)) {
        chainView.forget(height);
        return { observed, cachedBlock: null, block };
    }
    chainView.track(height, observed, block, known.proofRoot);
    return { observed, cachedBlock: known.proofRoot, block };
}

async function getProofRoot(height = "latest") {
    let latestproofroot = {};
    let { observed, cachedBlock, block } = await trackedProofRoot(height, "getProofRoot");
    if (!cachedBlock)
    {
        let isOnline = await isProviderSocketOnline();
        if (isOnline !== true) {
          throw new Error("[getProofRoot] web3 provider is not connected");
        }
      
        try {
            block = block || await web3.eth.getBlock(height);
            if (!block) {
                throw new Error(`Block ${height} not found`);
            }
        } catch (error) {
            throw new Error("[getProofRoot] " + (error.message ? error.message : error));
        }

        let gasPriceInSATS;
        try {
            gasPriceInSATS = await getProofRootGasPriceInSats(block);
        } catch (error) {
            throw new Error("[getProofRoot] " + (error.message ? error.message : error));
        }

        latestproofroot.height = block.number;

        if (latestproofroot.height < (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT : constants.ETH_GAS_REDUCTION_HEIGHT))
        {
            latestproofroot.gasprice = gasPriceInSATS < BigInt(1000000000) ? "10.00000000" : util.uint64ToVerusFloat(gasPriceInSATS);
        }
        else if (latestproofroot.height >= getBridge2RelaunchHeight())
        {
            latestproofroot.gasprice = util.uint64ToVerusFloat(applyBridge2RelaunchGasFactor(gasPriceInSATS));
        }
        else if (latestproofroot.height >= (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT3 : constants.ETH_GAS_REDUCTION_HEIGHT3))
        {
            const adjustedGas = gasPriceInSATS * BigInt(12) / BigInt(10);
            latestproofroot.gasprice = adjustedGas < BigInt(100000000) ? "1.00000000" : util.uint64ToVerusFloat(adjustedGas);
        }
        else if (latestproofroot.height >= (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT2 : constants.ETH_GAS_REDUCTION_HEIGHT2))
        {
            const adjustedGas = gasPriceInSATS * BigInt(12) / BigInt(10);
            latestproofroot.gasprice = adjustedGas < BigInt(100000000) ? "1.00000000" : util.uint64ToVerusFloat(adjustedGas);
        }
        else
        {
            latestproofroot.gasprice = gasPriceInSATS < BigInt(500000000) ? "5.00000000" : util.uint64ToVerusFloat(gasPriceInSATS);
        }

        latestproofroot.version = 1;
        latestproofroot.type = 2;
        latestproofroot.systemid = InteractorConfig.ethSystemId;
        latestproofroot.stateroot = util.removeHexLeader(block.stateRoot).reversebytes();
        latestproofroot.blockhash = util.removeHexLeader(block.hash).reversebytes();
        latestproofroot.power = getBlockProofRootPower(block);

        chainView.track(height, observed, block, JSON.stringify(latestproofroot));

    }
    else
    {
        latestproofroot = JSON.parse(cachedBlock);
    }

    if (InteractorConfig.debugnotarization)
        console.log("getProofRoot GASPRICE: " + latestproofroot.gasprice + ", height: " + height)

    return latestproofroot;
    
}

// check code is a mess because it compensates for multiple past errors in checking to ensure all block ranges are
// checked or not checked appropriately
// at a future date, after the check3 condition is passed, it could be reasonable to not check anything besides check3,
// which would enable significant cleanup
async function checkProofRoot({height, stateroot, blockhash, power, gasprice, version, type, systemid}) {
    let latestproofroot = {};
    let gasToCheckInSats = BigInt(util.convertToInt64(gasprice || "0"));
    
    let { observed, cachedBlock, block } = await trackedProofRoot(height, "checkProofRoot");
    let gasPriceInSATS = BigInt(0);
    let checkPassed = false;
    
    if (version != constants.ETH_NOTARIZATION_DEFAULT_VERSION || type != constants.ETH_NOTARIZATION_DEFAULT_TYPE ||
        systemid != InteractorConfig.ethSystemId)
    {
        return false;
    }

    let check4 = false;
    let check3 = false;
    let check2 = false;
    let check1 = height < (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT : constants.ETH_GAS_REDUCTION_HEIGHT);
    if (!check1)
    {
        // Bridge 2 relaunch fork takes precedence over fork 3 once reached
        check4 = height >= getBridge2RelaunchHeight();
        check3 = !check4 && height >= (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT3 : constants.ETH_GAS_REDUCTION_HEIGHT3);
    }
    else if (!check3)
    {
        check2 = height >= (InteractorConfig.ticker === "VRSCTEST" ? constants.TESTNET_ETH_GAS_REDUCTION_HEIGHT2 : constants.ETH_GAS_REDUCTION_HEIGHT2);
    }

    if (!cachedBlock)
    {
        let isOnline = await isProviderSocketOnline();
        if (isOnline !== true) 
        {
          throw new Error("[checkProofRoot] web3 provider is not connected");
        }
      
        try {
            block = block || await web3.eth.getBlock(height);
            if (!block) {
                throw new Error(`Block ${height} not found`);
            }
        } catch (error) {
            throw new Error("checkProofRoot error: " + errorMessage(error) + ", height: " + height);
        }

        try {
            gasPriceInSATS = await getProofRootGasPriceInSats(block);
        } catch (error) {
            throw new Error("checkProofRoot error: " + (error.message ? error.message : error));
        }
        latestproofroot.height = block.number;
        latestproofroot.version = constants.ETH_NOTARIZATION_DEFAULT_VERSION;
        latestproofroot.type = constants.ETH_NOTARIZATION_DEFAULT_TYPE;
        latestproofroot.systemid = InteractorConfig.ethSystemId;
        latestproofroot.stateroot = util.removeHexLeader(block.stateRoot).reversebytes();
        latestproofroot.blockhash = util.removeHexLeader(block.hash).reversebytes();
        latestproofroot.power = getBlockProofRootPower(block);

        if (check1)
        {
            latestproofroot.gasprice = gasPriceInSATS < BigInt(1000000000) ? "10.00000000" : util.uint64ToVerusFloat(gasPriceInSATS);
        }
        else if (check4)
        {
            gasPriceInSATS = applyBridge2RelaunchGasFactor(gasPriceInSATS);
            latestproofroot.gasprice = util.uint64ToVerusFloat(gasPriceInSATS);
        }
        else if (check3)
        {
            gasPriceInSATS = gasPriceInSATS * BigInt(12) / BigInt(10);
            latestproofroot.gasprice = gasPriceInSATS < BigInt(100000000) ? "1.00000000" : util.uint64ToVerusFloat(gasPriceInSATS);
        }
        else if (check2)
        {
            gasPriceInSATS = (gasPriceInSATS * BigInt(12) / BigInt(10)) < BigInt(100000000) ? BigInt(100000000) : (gasPriceInSATS * BigInt(12) / BigInt(10));
            latestproofroot.gasprice = util.uint64ToVerusFloat(gasPriceInSATS);
        }
        else
        {
            latestproofroot.gasprice = gasPriceInSATS < BigInt(500000000) ? "5.00000000" : util.uint64ToVerusFloat(gasPriceInSATS);
        }
    }
    else
    {
        latestproofroot = JSON.parse(cachedBlock);
        gasPriceInSATS = BigInt(util.convertToInt64(latestproofroot.gasprice));
    }

    if (check1)
    {
        checkPassed = true;
    }
    else if (check4 || check3)
    {
        const acceptedGas = constants.ACCEPTED_PROOF_ROOT_GAS_SATS;
        const heightKey = `${height}`;
        checkPassed = (util.uint64ToVerusFloat(gasToCheckInSats) == latestproofroot.gasprice) ||
                      (InteractorConfig.ticker === "VRSC" && Object.prototype.hasOwnProperty.call(acceptedGas, heightKey) &&
                       BigInt(acceptedGas[heightKey]) === gasToCheckInSats);
    }
    else if (check2)
    {
        checkPassed = (gasToCheckInSats < BigInt(500000000) && gasToCheckInSats >= BigInt(100000000) && gasPriceInSATS == gasToCheckInSats) || 
                        (gasToCheckInSats) >= BigInt(500000000);            
    }
    else
    {
        checkPassed = true;
    }
    
    if (!cachedBlock)
    {
        chainView.track(height, observed, block, JSON.stringify(latestproofroot));
    }

    if (InteractorConfig.debugnotarization) 
    {
        console.log("checkProofRoot GASPRICE FROM ETH: " + latestproofroot.gasprice + ",  VRSC_GAS_PRICE: " + util.uint64ToVerusFloat(gasToCheckInSats) + ", height: " + height);
    }

    if (!checkPassed)
    {
        return false;
    }
        

    if (latestproofroot.stateroot != stateroot || latestproofroot.blockhash != blockhash ||
        !isValidProofRootPower(power, latestproofroot.power))
    {
        return false;
    }

    return true;
}

// Each bestForks entry is a whole number of FORKLEN-sized (hash, txid, n) records.
function assertForkLayout(forkHex, forkIndex) {
    if (forkHex.length % constants.LIF.FORKLEN !== 0) {
        throw new Error(`bestForks(${forkIndex}) has unexpected length ${forkHex.length}`);
    }
}

//return the data required for a notarisation to be made
exports.getNotarizationData = async() => {

    let Notarization = {};
    Notarization.version = constants.VERSION_NOTARIZATIONDATA_CURRENT;

    var d = new Date();
    var timenow = d.valueOf();
    
    const lastTime = await getCachedApi('lastgetNotarizationDatatime');
    
    if (lastTime && (JSON.parse(lastTime) + globaltimedeltaNota) > timenow) {
        let tempNotData = await getCachedApi('lastgetNotarizationData');
        if (tempNotData) {
            return JSON.parse(tempNotData);
        }
    }
    try {
        let forksData = [];
        let forks = [];
        let j = 0
        let notarizations = {};

        let calcIndex = 0;
        let skipCache = false;
        const MAX_FORKS_ITERATIONS = 100; // Safety limit to prevent infinite loop

        while (j < MAX_FORKS_ITERATIONS) {
            
            let notarization;
            
            try {
                notarization = await delegatorContract.methods.bestForks(j).call();
            } catch (error) {
                if (isBestForksEndError(error, j)) {
                    // A bare revert at index 0 is ambiguous; don't cache "no notarizations" on it.
                    if (j == 0 && !isArrayBoundsError(error)) {
                        skipCache = true;
                        // The bestForks getter can only revert out of bounds, so if another view on the same contract
                        // answers, the array is empty. If that fails too, report the error instead of an empty state.
                        try {
                            await delegatorContract.methods.notaries(0).call();
                        } catch (_contractError) {
                            throw error;
                        }
                    }
                    break;
                }
                throw error;
            }

            notarization = util.removeHexLeader(notarization);
            assertForkLayout(notarization, j);
            const voutPosition = constants.LIF.NPOS;
            const forkLength = constants.LIF.FORKLEN;
                
            if (notarization && notarization.length >= forkLength) {
                let length = notarization.length / forkLength;

                    for (let i = 0; length > i; i++) {

                        let hashPos = constants.LIF.HASHPOS + (i * forkLength);
                        let txidPos = constants.LIF.TXIDPOS + (i * forkLength);
                        let nPos = voutPosition + (i * forkLength);
                        if ((j == 0  && i == 0) || i > 0)
                        {
                            notarizations[calcIndex] = {
                                txid: "0x" + notarization.substring(txidPos, txidPos + constants.LIF.BYTES32SIZE).reversebytes(),
                                n: parseInt(notarization.slice(nPos, nPos + 8), constants.LIF.HEX),
                                hash: "0x" + notarization.substring(hashPos, hashPos + constants.LIF.BYTES32SIZE).reversebytes()
                            };
                            forksData.push(calcIndex);
                            calcIndex++;
                        }
                        else{
                            forksData.push(0);
                        }

                    }
                forks.push(forksData);
                forksData = [];
                j++;
            } else {
                break;
            }
        }

        if (forks.length == 0) {
            Notarization.forks = [];
            Notarization.lastconfirmed = -1;
            Notarization.bestchain = -1;
        } else {
            Notarization.forks = forks;
            // best chain is the longest fork (earliest wins a tie)
            Notarization.bestchain = forks.reduce((best, fork, index) =>
                fork.length > forks[best].length ? index : best, 0);
            Notarization.lastconfirmed = forks.length == 1 && forks[0].length == 1 ? -1 : 0;
            Notarization.notarizations = [];

            for (const index in notarizations) {
                Notarization.notarizations.push({
                    index: parseInt(index),
                    txid: util.removeHexLeader(notarizations[index].txid),
                    vout: notarizations[index].n,
                });
            }
        }

        if (InteractorConfig.debugnotarization) {
            console.log("NOTARIZATION CONTRACT INFO \n" + JSON.stringify(Notarization, null, 2))
        }

        if (!skipCache) {
            await Promise.all([
                setCachedApi({ "result": Notarization }, 'lastgetNotarizationData'),
                setCachedApi(timenow, 'lastgetNotarizationDatatime')
            ]);
        }

        return { "result": Notarization };

    } catch (error) {
        const message = errorMessage(error);
        console.log( "getNotarizationData: (No spend tx) S" + message);
        log("API_ERROR_GETNOTARIZATIONDATA");
        return { "result": { "error": true, "message": message } };
    }
}

function conditionSubmitImports(CTransferArray) {

    for (let i = 0; i < CTransferArray.length; i++) {

        CTransferArray[i].notarizationtxid = addHexPrefix(CTransferArray[i].notarizationtxid);
        CTransferArray[i].sourcesystemid = util.convertVerusAddressToEthAddress(CTransferArray[i].sourcesystemid);
        for (let j = 0; j < CTransferArray[i].exports.length; j++) {
            CTransferArray[i].exports[j].partialtransactionproof = addHexPrefix(CTransferArray[i].exports[j].partialtransactionproof);
            CTransferArray[i].exports[j].txid = addHexPrefix(CTransferArray[i].exports[j].txid.reversebytes());
            for (let k = 0; k < CTransferArray[i].exports[j].transfers.length; k++) {

                let keys = Object.keys(CTransferArray[i].exports[j].transfers[k].currencyvalues);

                for (const vals of keys) {
                    CTransferArray[i].exports[j].transfers[k].currencyvalues[util.convertVerusAddressToEthAddress(vals)] =
                        util.convertToInt64(CTransferArray[i].exports[j].transfers[k].currencyvalues[vals]);
                    delete CTransferArray[i].exports[j].transfers[k].currencyvalues[vals];
                }
                CTransferArray[i].exports[j].transfers[k].destinationcurrencyid =
                    util.convertVerusAddressToEthAddress(CTransferArray[i].exports[j].transfers[k].destinationcurrencyid);
                CTransferArray[i].exports[j].transfers[k].exportto =
                    util.convertVerusAddressToEthAddress(CTransferArray[i].exports[j].transfers[k].exportto);
                CTransferArray[i].exports[j].transfers[k].feecurrencyid =
                    util.convertVerusAddressToEthAddress(CTransferArray[i].exports[j].transfers[k].feecurrencyid);
                CTransferArray[i].exports[j].transfers[k].fees =
                    util.convertToInt64(CTransferArray[i].exports[j].transfers[k].fees);
                CTransferArray[i].exports[j].transfers[k].secondreserveid = CTransferArray[i].exports[j].transfers[k].secondreserveid ?
                    util.convertVerusAddressToEthAddress(CTransferArray[i].exports[j].transfers[k].secondreserveid) :
                    "0x0000000000000000000000000000000000000000"; //dummy value never read if not set as flags will not read.
                if (CTransferArray[i].exports[j].transfers[k].via) {
                    CTransferArray[i].exports[j].transfers[k].via =
                        util.convertVerusAddressToEthAddress(CTransferArray[i].exports[j].transfers[k].via);
                }
            }
        }
    }
    return CTransferArray;
}

function fixETHObjects(inputArray) {

    for (let i = 0; i < inputArray.length; i++) {

        let keys = Object.keys(inputArray[i].currencyvalues);

        for (var key of keys) {
            inputArray[i].currencyvalue = { "currency": key, "amount": inputArray[i].currencyvalues[key] };
        }
        delete inputArray[i].currencyvalues;

        if ((parseInt(inputArray[i].flags) & 1024) == 1024) { // RESERVETORESERVE FLAG
            inputArray[i].destcurrencyid = inputArray[i].via;
            inputArray[i].secondreserveid = inputArray[i].destinationcurrencyid;
        } else {
            inputArray[i].destcurrencyid = inputArray[i].destinationcurrencyid;
        }
        delete inputArray[i].destinationcurrencyid;

        inputArray[i].destsystemid = inputArray[i].exportto;
        delete inputArray[i].exportto;


    }

    return inputArray;
}

function reshapeTransfers(CTransferArray) {
    let CTempArray = [];

    for (let i = 0; i < CTransferArray.length; i++) {
        for (let j = 0; j < CTransferArray[i].exports.length; j++) {

            const transfers = fixETHObjects(CTransferArray[i].exports[j].transfers);
            const serializedTransfers = serializeCReserveTransfers(transfers);
            if (i == -1)
                console.log("Serialized transfers: 0x", serializedTransfers.toString('hex'));
           // let exportinfo = createCrossChainExportToETH(transfers);

            let subarray = {
                height: 1,
                txid: CTransferArray[i].exports[j].txid,
                txoutnum: CTransferArray[i].exports[j].txoutnum,
              //  exportinfo,
                partialtransactionproof: [CTransferArray[i].exports[j].partialtransactionproof],
                transfers: CTransferArray[i].exports[j].transfers,
                serializedTransfers: addHexPrefix(serializedTransfers.toString('hex'))
            };

            CTempArray.push(subarray);

            if (InteractorConfig.debug) {
                //let hashtest = ethersUtils.keccak2566(serializedTransfers);
                //console.log("Transfers hash: ", hashtest.toString('hex'));
            }
        }
    }

    return CTempArray;
}

function getImportIdentity(importTxid) {
    return importTxid.toLowerCase();
}

function isMatchingPendingImport(transaction, expectedInput) {
    return transaction && typeof transaction.input === 'string' &&
        transaction.to?.toLowerCase() === settings.delegatorcontractaddress.toLowerCase() &&
        transaction.from?.toLowerCase() === account.address.toLowerCase() &&
        transaction.input.toLowerCase() === expectedInput.toLowerCase();
}

exports.submitImports = async(CTransferArray) => {

    if (noaccount || InteractorConfig.noimports || InteractorConfig.spendDisabled) {
        log("************** Submitimports: Wallet will not spend ********************");
        return { result: { error: true } };
    }

    CTransferArray = conditionSubmitImports(CTransferArray);

    let CTempArray = reshapeTransfers(CTransferArray);

    CTempArray = deserializer.deSerializeMMR(CTempArray);

    CTempArray = deserializer.insertHeights(CTempArray);

    let submitArray = [];
    if (InteractorConfig.debugsubmit)
        console.log(JSON.stringify(CTempArray, null, 2))

    try {

        if (CTempArray.length > 0) {
            let processed = await delegatorContract.methods.checkImport(CTempArray[0].txid).call();
            if (!processed) {
                submitArray.push(CTempArray[0])
            } else {
                log("SubmitImports: Import already processed, skipping...");
                // not the hash of the last import this process sent, which belongs to a different import
                return { result: "import already processed" };
            }
        } else {
            log("SubmitImports: No imports to submit.");
            return { result: "no imports to submit" };
        }
        const importIdentity = getImportIdentity(submitArray[0].txid);
        if (inFlightImports.has(importIdentity)) {
            return { result: { error: true, retryable: true, message: "Import submission already in progress" } };
        }

        inFlightImports.add(importIdentity);
        // The guard is released by sendTransaction once the receipt arrives; otherwise here.
        let releaseGuardHere = true;
        try {
            const submission = delegatorContract.methods.submitImports(submitArray[0]);
            const expectedInput = submission.encodeABI();
            // catch any errors and return
            await submission.call(); //test call
            // prevent revert if gas limit is exceeded
            const submitImportMaxGas = await getImportGasLimit();
            const gascalc = await submission.estimateGas({ from: account.address, gas: submitImportMaxGas });

            log("Submitting transfers to ETH, total: " + CTempArray[0].transfers.length);

            const pendingTransactions = await web3.eth.getBlock('pending', true);
            const pendingTransaction = pendingTransactions?.transactions?.find(transaction =>
                isMatchingPendingImport(transaction, expectedInput));

            if(pendingTransaction) {
                log("Submitimports: Matching pending transaction found, skipping...");
                return {
                    result: {
                        error: true,
                        retryable: true,
                        message: "Import transaction is already pending",
                        transactionHash: pendingTransaction.hash
                    }
                };
            } else if (submitArray.length > 0 && (parseInt(gascalc) < parseInt(submitImportMaxGas))) {
                // Get median gas price from the last block's transactions
                releaseGuardHere = false;
                const transactionHash = await sendTransaction(submission, submitImportMaxGas, "submitImports", {
                    onReceipt: async (receipt) => {
                        logGasUsage("submitimports txid " + submitArray[0].txid + ", " + CTempArray[0].transfers.length +
                            " reservetransfers, GAS cost: " + receipt.gasUsed + ", tx " + receipt.transactionHash +
                            ", status " + (receipt.status ? "success" : "failed"));
                        if (receipt.status) {
                            // if the submit import spend succeeds then we can cache the last submit import.
                            await setCachedApi(CTransferArray, 'lastsubmitImports');
                        }
                    },
                    onSettled: () => inFlightImports.delete(importIdentity)
                });
                log("submitImports: broadcast");
                return { result: transactionHash };
            } else {
                log("GAS LIMIT EXCEEDED: submitImports export " + submitArray[0]?.txid + " with " + CTempArray[0].transfers.length +
                    " transfers needs " + gascalc + ", limit " + submitImportMaxGas + " (submitimportmaxgas, capped at " + constants.txGasCap + " per tx)");
                return { result: {error: true} };
            }
        } finally {
            if (releaseGuardHere) {
                inFlightImports.delete(importIdentity);
            }
        }
    } catch (error) {

        if (error.reason)
            console.log( "submitImports:" + error.reason);
        else {
            if (error.receipt)
                console.log( "submitImports:" + error.receipt);

            console.log( "submitImports:" + (error?.message ? error.message : error));
        }
        return { result: { result: error.message, error: true } };
    }
}

function parseImportApprovalDecision(value) {
    if (value === true || value === 1 || value === "true") {
        return true;
    }
    if (value === false || value === 0 || value === "false") {
        return false;
    }

    return undefined;
}

exports.approveOrRejectAcceptedImport = async(params) => {

    if (noaccount || InteractorConfig.spendDisabled) {
        log("************** approveOrRejectAcceptedImport: Wallet will not spend ********************");
        return { result: { error: true } };
    }

    if (!InteractorConfig.embedded && voteSpendBlocked()) {
        log("************** approveOrRejectAcceptedImport: -forcependingimport set without -forceapproveorreject, not spending ********************");
        return { result: { error: true, message: "Vote blocked: -forcependingimport without -forceapproveorreject" } };
    }

    try {
        const normalized = normalizeBytes32(params && params[0]);
        if (!normalized) {
            return { result: { error: true, message: "Invalid import txid" } };
        }
        const importTxid = addHexPrefix(util.removeHexLeader(normalized).reversebytes());
        if (!importTxid) {
            return { result: { error: true, message: "Invalid import txid" } };
        }

        const approve = parseImportApprovalDecision(params[1]);
        if (approve === undefined) {
            return { result: { error: true, message: "Invalid approval decision" } };
        }
        const voteIdentity = importTxid.toLowerCase();
        if (inFlightVotes.has(voteIdentity)) {
            return { result: { error: true, retryable: true, message: "Import vote already in progress" } };
        }

        // Once an import is released or rejected the contract refuses every vote, so don't send one.
        const pendingBytes = await delegatorContract.methods.storageGlobal(computePendingImportKey(importTxid)).call();
        if (!pendingBytes || pendingBytes === '0x') {
            return { result: { error: true, message: "No pending import found for txid" } };
        }
        const importState = readPendingImportState(pendingBytes);
        if (importState !== IMPORT_STATE_PENDING) {
            log("approveOrRejectAcceptedImport: import " + importTxid + " is no longer pending (state " + importState + "), not voting");
            return { result: { error: true, message: "Import is no longer pending (state " + importState + ")" } };
        }

        const votePayload = abi.encodeParameters(['bytes32', 'bool'], [importTxid, approve]);
        const vote = delegatorContract.methods.setVerusData(votePayload, 'approveOrRejectAcceptedImport');

        inFlightVotes.add(voteIdentity);
        // The guard is released by sendTransaction once the receipt arrives; otherwise here.
        let releaseGuardHere = true;
        try {
            await vote.call({ from: account.address });

            const submitImportMaxGas = await getImportGasLimit();
            const gascalc = await vote.estimateGas({ from: account.address, gas: submitImportMaxGas });
            if (parseInt(gascalc) >= parseInt(submitImportMaxGas)) {
                log("GAS LIMIT EXCEEDED: approveOrRejectAcceptedImport " + importTxid + " needs " + gascalc + ", limit " + submitImportMaxGas +
                    " (submitimportmaxgas, capped at " + constants.txGasCap + " per tx)");
                return { result: { error: true } };
            }

            releaseGuardHere = false;
            const transactionHash = await sendTransaction(vote, submitImportMaxGas, "approveOrRejectAcceptedImport", {
                onReceipt: (receipt) => {
                    logGasUsage("approveorrejectacceptedimport txid " + importTxid + ", decision " +
                        (approve ? "approve" : "reject") + ", GAS cost: " + receipt.gasUsed + ", tx " + receipt.transactionHash +
                        ", status " + (receipt.status ? "success" : "failed"));
                },
                onSettled: () => inFlightVotes.delete(voteIdentity)
            });

            return { result: transactionHash };
        } finally {
            if (releaseGuardHere) {
                inFlightVotes.delete(voteIdentity);
            }
        }
    } catch (error) {
        if (error.reason)
            console.log("approveOrRejectAcceptedImport:" + error.reason);
        else {
            if (error.receipt)
                console.log("approveOrRejectAcceptedImport:" + error.receipt);

            console.log("approveOrRejectAcceptedImport:" + error.message);
        }

        return { result: { result: error.message, error: true } };
    }
}

exports.getPendingQueueState = async(params) => {

    try {
        const normalized = normalizeBytes32(params && params[0]);
        if (!normalized) {
            return { result: { error: true, message: "Invalid import txid" } };
        }

        const importTxid = addHexPrefix(util.removeHexLeader(normalized).reversebytes());

        const [latestBlock, notaries] = await Promise.all([
            web3.eth.getBlock('latest'),
            getNotaryList()
        ]);

        await resolveAndCacheNotaryContext();

        const pendingState = await buildPendingImportState(importTxid, notaries, Number(latestBlock.timestamp));

        if (!pendingState) {
            return { result: { error: true, message: "No pending import found for txid: " + util.removeHexLeader(normalized) } };
        }

        const activeNotaries = notaries.filter(notary => notary.state === 1);

        return {
            result: Object.assign({
                totalnotaries: notaries.length,
                activenotaries: activeNotaries.length,
                mynotaryindex: cachedNotaryIndex
            }, pendingState)
        };

    } catch (error) {
        console.log("getPendingQueueState:" + error.message);
        return { result: { error: true, message: error.message } };
    }
}

exports.getBridgeStatus = async() => {

    try {
        const queueBytes = await delegatorContract.methods.storageGlobal(PENDING_IMPORT_QUEUE_KEY).call();
        const txids = (!queueBytes || queueBytes === '0x') ? [] : abi.decodeParameter('bytes32[]', queueBytes);

        const [latestBlock, notaries, bridgeconverteractive] = await Promise.all([
            web3.eth.getBlock('latest'),
            getNotaryList(),
            delegatorContract.methods.bridgeConverterActive().call()
        ]);

        await resolveAndCacheNotaryContext();

        const nowTs = Number(latestBlock.timestamp);
        const queue = [];

        for (const importTxid of txids) {
            const pendingState = await buildPendingImportState(importTxid, notaries, nowTs);
            if (pendingState) {
                queue.push(pendingState);
            }
        }

        const activeNotaries = notaries.filter(notary => notary.state === 1);
        const countByStatus = status => queue.filter(item => item.status === status).length;
        const unresolved = queue.filter(item => item.status === "cooldown" || item.status === "awaitingvotes");

        return {
            result: {
                chain: InteractorConfig.ticker,
                delegatorcontract: settings.delegatorcontractaddress,
                blockheight: Number(latestBlock.number),
                blocktime: nowTs,
                bridgeconverteractive,
                // imports are held on-chain while any queue entry is still unresolved
                cooldownseconds: IMPORT_RELEASE_COOLDOWN_SECONDS,
                totalnotaries: notaries.length,
                activenotaries: activeNotaries.length,
                votesrequired: Math.floor(activeNotaries.length / 2) + 1,
                notaries,
                mynotaryindex: cachedNotaryIndex,
                mynotaryiaddress: cachedNotaryIAddress ? util.uint160ToVAddress(cachedNotaryIAddress, constants.IADDRESS) : null,
                spenddisabled: InteractorConfig.spendDisabled === true,
                importsdisabled: InteractorConfig.noimports === true,
                queuelength: queue.length,
                incooldown: countByStatus("cooldown"),
                awaitingvotes: countByStatus("awaitingvotes"),
                approved: countByStatus("approved"),
                rejected: countByStatus("rejected"),
                needsmyvote: unresolved.filter(item => item.status === "awaitingvotes" && !item.ivoted).length,
                queue
            }
        };

    } catch (error) {
        console.log("getBridgeStatus:" + error.message);
        return { result: { error: true, message: error.message } };
    }
}

function getNotarizationIdentity(txid, voutnum) {
    return `${txid.toLowerCase()}:${voutnum}`;
}

function isMatchingPendingNotarization(transaction, txid, voutnum) {
    if (!transaction || typeof transaction.input !== 'string' ||
        transaction.to?.toLowerCase() !== settings.delegatorcontractaddress.toLowerCase() ||
        transaction.from?.toLowerCase() !== account.address.toLowerCase()) {
        return false;
    }

    const signature = abi.encodeFunctionSignature('setLatestData(bytes,bytes32,uint32,bytes)');
    if (!transaction.input.toLowerCase().startsWith(signature.toLowerCase())) {
        return false;
    }

    try {
        const decoded = abi.decodeParameters(
            ['bytes', 'bytes32', 'uint32', 'bytes'],
            addHexPrefix(transaction.input.slice(signature.length))
        );
        return decoded[1].toLowerCase() === txid.toLowerCase() &&
            BigInt(decoded[2]) === BigInt(voutnum);
    } catch (error) {
        return false;
    }
}

const DEST_TYPE_MASK = 0x0f; // low nibble is the type, the upper bits are flags
const ALLOWED_PROPOSER_DEST_TYPES = new Set([constants.DEST_PK, constants.DEST_PKH, constants.DEST_ID, constants.DEST_ETH, constants.DEST_SH]);
const ALLOWED_AUX_DEST_TYPES = new Set([constants.DEST_ETH, constants.DEST_ID, constants.DEST_PKH]);

// Soft block: returns a reason string if the proposer or its aux destinations use a disallowed type.
function getNotarizationDestinationError(proposer) {
    // An empty proposer (missing, or type 0) serializes as 00 00 and is valid.
    if (!proposer || Number(proposer.type) === constants.DEST_INVALID) {
        return null;
    }
    if (!ALLOWED_PROPOSER_DEST_TYPES.has(Number(proposer.type) & DEST_TYPE_MASK)) {
        return "proposer destination type " + proposer.type + " not allowed";
    }
    const auxDests = Array.isArray(proposer.auxdests) ? proposer.auxdests : [];
    for (const aux of auxDests) {
        if (!aux || !ALLOWED_AUX_DEST_TYPES.has(Number(aux.type) & DEST_TYPE_MASK)) {
            return "aux destination type " + (aux && aux.type) + " not allowed";
        }
    }
    return null;
}

exports.submitAcceptedNotarization = async(params) => {

    if (noaccount || InteractorConfig.spendDisabled) {
        log("************** submitAcceptedNotarization: Wallet will not spend ********************");
        return { result: { error: true } };
    }

    if (InteractorConfig.debugnotarization) {
        console.log(JSON.stringify(params[0], null, 2));
        console.log(JSON.stringify(params[1], null, 2));
    }

    const destinationError = getNotarizationDestinationError(params[0]?.proposer);
    if (destinationError) {
        log("submitAcceptedNotarization: skipping notarization, " + destinationError);
        return { "result": { "txid": null, "error": true } };
    }

    const serializednotarization = notarization.serializeNotarization(params[0]);

    let signatures = {};

    for (const sigObj of params[1].evidence.chainobjects) {
        if(sigObj.vdxftype == "iP1QT5ee7EP63WSrfjiMFc1dVJVSAy85cT") //vrsc::system.notarization.signature vdxfid
        {
            let sigKeys = Object.keys(sigObj.value.signatures);
            for (let i = 0; i < sigKeys.length; i++) {
                signatures[sigKeys[i]] = sigObj.value.signatures[sigKeys[i]];
            }
        }
    }

    // The contract reverts the whole setLatestData if any signer is not NOTARY_VALID on Ethereum, so one
    // Ethereum-side revoke would block every notarization that signer signs. Drop those signers, and only submit
    // if what remains still meets the contract quorum (half of all notaries + 1).
    try {
        const notaries = await getNotaryList();
        const validNotaries = new Set(notaries.filter(notary => notary.state === 1).map(notary => notary.iaddress));
        for (const sigKey of Object.keys(signatures)) {
            if (!validNotaries.has(sigKey)) {
                log("submitAcceptedNotarization: dropping signature from notary not valid on Ethereum: " + sigKey);
                delete signatures[sigKey];
            }
        }
        const quorum = Math.floor(notaries.length / 2) + 1;
        if (Object.keys(signatures).length < quorum) {
            log("submitAcceptedNotarization: Not enough Ethereum-valid signatures (" + Object.keys(signatures).length + " of " + quorum + " required).");
            return { "result": { "txid": null, "error": true } };
        }
    } catch (error) {
        log("submitAcceptedNotarization: could not read the notary set: " + errorMessage(error));
        return { "result": { "txid": null, "error": true } };
    }

    const txidObj = params[1].output;
    const abiencodedSigData = util.encodeSignatures(signatures);
    const txid = addHexPrefix(txidObj.txid.reversebytes());
    const notarizationIdentity = getNotarizationIdentity(txid, txidObj.voutnum);

    if (inFlightNotarizations.has(notarizationIdentity)) {
        return { result: { error: true, retryable: true, message: "Notarization submission already in progress" } };
    }

    inFlightNotarizations.add(notarizationIdentity);
    // The guard is released by sendTransaction once the receipt arrives; otherwise here.
    let releaseGuardHere = true;
    try {
        if (InteractorConfig.debugnotarization) {
            console.log(JSON.stringify({serializednotarization, txid, voutnum: txidObj.voutnum, abiencodedSigData}, null, 2));

        }
        const submission = delegatorContract.methods.setLatestData(serializednotarization, txid, txidObj.voutnum, abiencodedSigData);

        const pendingBlock = await web3.eth.getBlock('pending', true);
        const pendingTransaction = pendingBlock?.transactions?.find(transaction =>
            isMatchingPendingNotarization(transaction, txid, txidObj.voutnum));
        if (pendingTransaction) {
            log("Submitacceptednotarization: Matching pending transaction found, skipping...");
            return {
                result: {
                    error: true,
                    retryable: true,
                    message: "Notarization transaction is already pending",
                    transactionHash: pendingTransaction.hash
                }
            };
        }

        // Call contract to test for reversion.
        await submission.call();

        releaseGuardHere = false;
        const transactionHash = await sendTransaction(submission, notarizationMaxGas, "submitAcceptedNotarization", {
            onReceipt: async (receipt) => {
                logGasUsage("submitacceptednotarization block " + params[0].notarizationheight + ", " +
                    Object.keys(signatures).length + " notary signatures, GAS cost: " + receipt.gasUsed +
                    ", tx " + receipt.transactionHash + ", status " + (receipt.status ? "success" : "failed"));
                if (receipt.status) {
                    await setCachedApi(txidObj.txid, 'lastNotarizationTxid');
                }
            },
            onSettled: () => inFlightNotarizations.delete(notarizationIdentity)
        });
        log("notarization tx: broadcast");

        return { "result": util.removeHexLeader(transactionHash) };

    } catch (error) {

        if (error.message == "Returned error: submitAcceptedNotarization execution reverted") {
            console.log("Returned error: execution reverted");
        }
        else if (error.message == "Returned error: execution reverted") {
            console.log(`Notarization reverted... ${params[0].isdefinition ? "Chain definition skipping.." : ""}`);
        }
        else if (error.reason) {
            console.log( "submitAcceptedNotarization:" + error.reason);
        }
        else if (error.message && error.message == "Returned error: already known") {
            console.log("Notarization already Submitted, transaction cancelled");
        }
        else {
            console.log(error.message);
        }
        return { "result": { "error" : true } };
    } finally {
        if (releaseGuardHere) {
            inFlightNotarizations.delete(notarizationIdentity);
        }
    }
}

//return the data required for a notarisation to be made
exports.getLastImportFrom = async() => {

    //create a CProofRoot from the block data
    let cachelastImportFrom = await getCachedImport('lastImportFrom');
    let lastImportFrom = cachelastImportFrom ? JSON.parse(cachelastImportFrom) : null;

    try {
        var d = new Date();
        var timenow = d.getTime();
        if (globaltimedelta + globalgetlastimport < timenow || !lastImportFrom || !lastImportFrom.result || !Array.isArray(lastImportFrom.result.pendingimports)) {
            //todo: move to constants
            const SUBMIT_IMPORTS_LAST_TXID = "0x00000000000000000000000037256eef64a0bf17344bcb0cbfcde4bea6746347";
            let lastimporttxid = SUBMIT_IMPORTS_LAST_TXID;
            let lastImportInfo;

            // if Main testnet use call to get last import txid
            if (delegatorContract._address === "0x85a7dE2278E52327471e174AeeB280cdFdC6A68a") {
                lastimporttxid = await delegatorContract.methods.lastTxIdImport().call();
            }

            lastImportInfo = await delegatorContract.methods.lastImportInfo(lastimporttxid).call();
            await setCachedImport(lastImportInfo, 'lastImportInfo');

            let lastimport = {};

            lastimport.version = constants.LIF.VERSION;
            lastimport.flags = constants.LIF.FLAGS;
            lastimport.sourcesystemid = InteractorConfig.ethSystemId;
            lastimport.sourceheight = parseInt(lastImportInfo.height);
            lastimport.importcurrencyid = InteractorConfig.ethSystemId;
            lastimport.valuein = {};
            lastimport.tokensout = {};
            lastimport.numoutputs = {};

            lastimport.hashtransfers  = util.removeHexLeader(lastImportInfo.hashOfTransfers).reversebytes();
            lastimport.exporttxid = util.removeHexLeader(lastImportInfo.exporttxid).reversebytes();
            lastimport.exporttxout = lastImportInfo.exporttxoutnum;

            let forksData = {};
            let lastconfirmednotarization = {};
            let lastconfirmedutxo = {};
            let pendingimports = [];

            forksData = await delegatorContract.methods.bestForks(0).call();
            forksData = util.removeHexLeader(forksData);

            assertForkLayout(forksData, 0);

            let txidPos = constants.LIF.TXIDPOS;
            let nPos = constants.LIF.NPOS;
            let txid = "0x" + forksData.substring(txidPos, txidPos + constants.LIF.BYTES32SIZE).reversebytes();
            let n = parseInt(forksData.substring(nPos, nPos + 8), constants.LIF.HEX);

            lastconfirmedutxo = { txid: util.removeHexLeader(txid), voutnum: n }

            await resolveAndCacheNotaryContext(NOTARY_CONTEXT_MAX_AGE_MS);
            pendingimports = await getPendingImportsForDaemon();

            lastImportFrom = { "result": { lastimport, lastconfirmednotarization, lastconfirmedutxo, pendingimports } }
            await setCachedImport(lastImportFrom, 'lastImportFrom');
            globalgetlastimport = timenow;
        }

        return lastImportFrom;
    } catch (error) {
        console.log( "getLastImportFrom:" + error.message);
        return { "result": { "error": true, "message": error.message } };
    }

}

exports.getclaimablefees = async(params) => {

    const address = params[0];

    if (!address || address.slice(0,2) != "0x" || address.length != 42 ) {

        return { "result": { "error": true, "message": "Not a valid ETH address provided" } };
    }

    const formattedAddress = `0x${web3.utils.padLeft(`0c14${address.slice(2)}`, 64)}`
    const feesSats = await delegatorContract.methods.claimableFees(formattedAddress).call();
    const fees = util.uint64ToVerusFloat(feesSats);

    return { "result": { ETH: {[address]: fees }},  };

}

exports.revokeidentity = async() => {

    const TYPE_AUTO_REVOKE = "0x04";
    if (inFlightRevoke) {
        return { "result": { "error": true, "retryable": true, "message": "Revoke already in progress" } };
    }
    inFlightRevoke = true;
    // The guard is released by sendTransaction once the receipt arrives; otherwise here.
    let releaseGuardHere = true;
    try {
        const revoke = delegatorContract.methods.revokeWithMainAddress(TYPE_AUTO_REVOKE);
        await revoke.call({ from: account.address });

        releaseGuardHere = false;
        const transactionHash = await sendTransaction(revoke, notarizationMaxGas, "revokeWithMainAddress", {
            onSettled: () => { inFlightRevoke = false; }
        });

        return { "result": transactionHash };

    } catch (error) {
        log("revokeidentity: " + (error?.reason || errorMessage(error)));
        return { "result": { "error": true } };
    } finally {
        if (releaseGuardHere) {
            inFlightRevoke = false;
        }
    }
}

exports.stop = async() => {
    console.log("Stopping bridgekeeper via RPC...");
    await exports.end();
    return { "result": `Bridgekeeper server stopping` };
}

exports.invalid = async() => {
    console.log( "Invalid API call");
    return { "result": { "error": true, "message": "Unrecognized API call" } }

}