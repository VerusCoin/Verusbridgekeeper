module.exports = Object.freeze({
    
    VDXFDATAKEY:        {
                            VRSCTEST: "bb29b6fbac51550f7bda924d73c8e0bc971fb1dc",
                            VRSC:     "bb29b6fbac51550f7bda924d73c8e0bc971fb1dc",
                        },
    VETHCURRENCYID:     {
                            VRSCTEST: "iCtawpxUiCc2sEupt7Z4u8SDAncGZpgSKm",
                            VRSC:    "i9nwxtKuVYX4MSbeULLiK2ttVi6rUEhh4X",
                        },
    HEXCURRENCIES:      {
                            VRSCTEST: "0xA6ef9ea235635E328124Ff3429dB9F9E91b64e2d",
                            VRSC: "0x1Af5b8015C64d39Ab44C60EAd8317f9F5a9B6C4C",
                        },
    BRIDGECURRENCYHEX:  {
                            VRSCTEST: "0xffEce948b8A38bBcC813411D2597f7f8485a0689",
                            VRSC: "0x0200ebbd26467b866120d84a0d37c82cde0acaeb"
                        },
    VERUSSYSTEMID:      {
                            VRSCTEST: "iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq",
                            VRSC:    "i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV",
                        },
    BRIDGEID:           {
                            VRSCTEST: "iSojYsotVzXz4wh2eJriASGo6UidJDDhL2", 
                            VRSC: "i3f7tSctFkiPpiedY8QR5Tep9p4qDVebDx"
                        },
    VETHIDHEX:          {
                            VRSCTEST:"0x67460C2f56774eD27EeB8685f29f6CEC0B090B00",
                            VRSC: "0x454cb83913d688795e237837d30258d11ea7c752"
                        },
    VETHIDHEXREVERSED:  {
                            VRSCTEST:"000b090bec6c9ff28586eb7ed24e77562f0c4667",
                            VRSC: "52c7a71ed15802d33778235e7988d61339b84c45"
                        },
    VERSION: "1.3.0",
    NOTARY_COUNT: {
        VRSCTEST: 3,
        VRSC: 15
    },
    EMPTY_ADDRESS: "0x0000000000000000000000000000000000000000",
    CROSS_SYSTEM: 64,
    VERSION_NOTARIZATIONDATA_CURRENT : 1,
    FLAG_DEFINITION_NOTARIZATION : 1,   // initial notarization on definition of currency/system/chain
    FLAG_PRE_LAUNCH : 2,                // pre-launch notarization
    FLAG_START_NOTARIZATION : 4,        // first notarization after pre-launch
    FLAG_LAUNCH_CONFIRMED : 8,
    FLAG_REFUNDING : 0x10,
    FLAG_ACCEPTED_MIRROR : 0x20,        // if this is set, this notarization is a mirror of an earned notarization on another chain
    FLAG_BLOCKONE_NOTARIZATION : 0x40,  // block 1 notarizations are auto-finalized, the blockchain itself will be worthless if it is wrong
    FLAG_SAME_CHAIN : 0x80,             // set if all currency information is verifiable on this chain
    FLAG_LAUNCH_COMPLETE : 0x100,        // set if all currency information is verifiable on this chain
    FLAG_CONTRACT_UPGRADE: 512,
    FLAG_FRACTIONAL : 1,
    FLAG_IMPORT_TO_SOURCE: 512,
    DEST_INVALID: 0,
    DEST_PK: 1,
    DEST_PKH: 2,
    DEST_SH: 3,
    DEST_ID: 4,
    DEST_FULLID: 5,
    DEST_REGISTERCURRENCY: 6,
    DEST_QUANTUM: 7,
    DEST_NESTEDTRANSFER: 8,
    DEST_ETH: 9,
    DEST_ETHNFT: 10,
    DEST_RAW: 11,
    LAST_VALID_TYPE_NO_FLAGS: 11,
    FLAG_RESERVED1: 16,
    FLAG_RESERVED2: 32,
    FLAG_DEST_AUX: 64,
    FLAG_DEST_GATEWAY: 128,
    UINT160_LENGTH: 20,
    CONTRACT_TYPE: {
        TokenManager: 0,
        VerusSerializer: 1,
        VerusProof: 2,
        VerusCrossChainExport: 3,
        VerusNotarizer: 4,
        CreateExport: 5,
        VerusNotaryTools: 6,
        ExportManager: 7,
        SubmitImports: 8,
        NotarizationSerializer: 9,
        UpgradeManager: 10,
        PendingImports: 11,
        Imports: 12
    },
    IADDRESS: 102,
    RADDRESS: 60,
    ADDRESS_TYPE_MASK: 127,
    R_ADDRESS_TYPE: 2,
    I_ADDRESS_TYPE: 4,
    ETH_ADDRESS_TYPE: 9,
    IAddressBaseConst: 102,
    RAddressBaseConst: 60,
    notarizationMaxGas: 1500000,
    submitImportMaxGas: 16000000,
    txGasCap: 16777216,          // EIP-7825 per-transaction gas cap
    blockGasHeadroom: 1000000,
    globaltimedelta: 60000,
    TRANSFER_TYPE_ETH: 3,
    RESERVETORESERVE: 1024,
    LIF: {
        HASHPOS: 0,
        TXIDPOS: 64,
        NPOS: 136,
        BYTES32SIZE: 64,
        HEX: 16,
        FLAGS: 68,
        VERSION: 1,
        FORKLEN: 192
    },
    RESERVE_TO_RESERVE: 0x400,
    TESTNET_ETH_GAS_REDUCTION_HEIGHT: 7264000,
    ETH_GAS_REDUCTION_HEIGHT: 20798885,
    // fork 2 heights
    TESTNET_ETH_GAS_REDUCTION_HEIGHT2: 10000052,
    ETH_GAS_REDUCTION_HEIGHT2: 24189426,
    // fork 3 heights
    TESTNET_ETH_GAS_REDUCTION_HEIGHT3: 10180885,
    ETH_GAS_REDUCTION_HEIGHT3: 24371856,
    // fork 4: Bridge 2 relaunch. From this height the proof root gas price reported to the daemon is
    // the gas read from the block * (NUMERATOR / DENOMINATOR), floored at BRIDGE2_RELAUNCH_MIN_GAS_SATS.
    // Only affects the gasprice in proof roots (getProofRoot / checkProofRoot), not transaction fees.
    // TODO: set real future heights and factor before release. Every notary must use the same values.
    TESTNET_ETH_BRIDGE2_RELAUNCH_HEIGHT: 999999999,
    ETH_BRIDGE2_RELAUNCH_HEIGHT: 26415096,
    // x3.6: the fee alone covers a 1-transfer export's notary gas (4,086,662) + 20%, paired with the contracts'
    // GAS_BASE_COST_FOR_NOTARYS = 3,900,000 so the notary pool keeps that fee; see gas_usage.md section 5
    BRIDGE2_RELAUNCH_GAS_MULTIPLIER_NUMERATOR: 360,
    BRIDGE2_RELAUNCH_GAS_MULTIPLIER_DENOMINATOR: 100,
    BRIDGE2_RELAUNCH_MIN_GAS_SATS: 100000000, // 1.00000000 gwei floor, same as fork 3 (see gas_usage.md)

    // Two proof roots in notarizations waiting on VRSC carry a gas price from an earlier relaunch factor. Each is accepted
    // with exactly that gas price, in satoshis. No other height and no other gas price at these heights is affected.
    ACCEPTED_PROOF_ROOT_GAS_SATS: { "26550115": "746773051", "26689435": "1115905338" },

    ETH_NOTARIZATION_DEFAULT_VERSION: 1,
    ETH_NOTARIZATION_DEFAULT_TYPE: 2,
    TESTNET_ETH_CONTRACT_START_HEIGHT: 0,
    ETH_CONTRACT_START_HEIGHT: 18272986

});

/*
Ethereum Future Block Height Calculation (20 Days Ahead)

Step 1: Calculate Total Time in Seconds
  T_total = 20 days × 24 hours/day × 60 minutes/hour × 60 seconds/minute
          = 1,728,000 seconds

Step 2: Determine Number of New Blocks
  Average block time (T_block) = 12.4 seconds
  N_blocks = floor(T_total / T_block)
           = floor(1,728,000 / 12.4)
           = floor(139,354.8387...)
           = 139,354

Step 3: Calculate Future Block Height
  Current height (H_current) = 24,232,502
  H_future = H_current + N_blocks
           = 24,232,502 + 139,354
           = 24,371,856

In 20 days, the Ethereum blockchain is expected to reach approximately block 24,371,856.
*/