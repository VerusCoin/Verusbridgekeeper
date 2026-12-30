# Verus Bridgekeeper

Verus Bridgekeeper is a node js application passing transactions between Verus and Ethereum blockchains.

To install Verus Bridgekeeper  complete the following steps:

## Installing NVM, node, yarn & pm2
```shell
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
# you may need to log out and log back in or source your shell profile at this step
nvm install 24   # Node 20 or newer is required, 24 LTS is recommended
npm install -g pm2 yarn
```
## Installing the Bridgekeeper
```shell
cd ~
git clone https://github.com/VerusCoin/Verusbridgekeeper.git
cd ~/Verusbridgekeeper
yarn install
```
Then after the installation run the following to create the initial configuration file
```shell
yarn start
```
It will exit with an error after creating a template configuration file for you to edit/populate.
#### In *.conf set:
delegatorcontractaddress= The bridge delegator contract address provided after the contracts have been launched

ethnode=wss:// to a websocket address for an Ethereum node

Only for witnesses:

privatekey= the private key (in hex, no leading 0x) of an ethereum account on the mainnet (goerli on testnet) chain with sufficient funds, to provide gas for calls to the contracts.
```
(mainnet)
Apple: /Library/Application Support/Verus/pbaas/52c7a71ed15802d33778235e7988d61339b84c45/52c7a71ed15802d33778235e7988d61339b84c45.conf
Linux: ~/.verus/pbaas/52c7a71ed15802d33778235e7988d61339b84c45/52c7a71ed15802d33778235e7988d61339b84c45.conf
Windows: %appdata%\Verus\pbaas\52c7a71ed15802d33778235e7988d61339b84c45\52c7a71ed15802d33778235e7988d61339b84c45.conf

(testnet)
Apple: /Library/Application Support/Verustest/pbaas/000b090bec6c9ff28586eb7ed24e77562f0c4667/000b090bec6c9ff28586eb7ed24e77562f0c4667.conf
Linux: ~/.verustest/pbaas/000b090bec6c9ff28586eb7ed24e77562f0c4667/000b090bec6c9ff28586eb7ed24e77562f0c4667.conf
Windows: %appdata%\Verustest\pbaas\000b090bec6c9ff28586eb7ed24e77562f0c4667\000b090bec6c9ff28586eb7ed24e77562f0c4667.conf
```
To set the wallet not to spend (but still enable revoke) please edit the above *.conf file and add:
```ini
nowitnesssubmissions=true
```
To change the gas limit for import submissions and import votes (default 16000000), add the line below. The limit used is
never above 16777216 (the per-transaction cap) or the latest block's gas limit less 1000000.
```ini
submitimportmaxgas=16000000
```
To read new blocks with a timed block fetch in place of the new block subscription, add the line below. Some providers
charge more for subscription messages than for requests.
```ini
pollhead=true
```


### Running the bridgekeeper on the console:

The following command will start the bridgekeeper from the command line 

```shell
yarn start -log [-debug] [-debugnotarization] [-testnet]
```

```
Optional flags:

-debug                Shows extra information
-debugnotarization    Shows debug information
-testnet              Runs the Bridgekeeper for the Verus testnet
```

### Running the bridgekeeper in PM2:
```shell
cd ~/Verusbridgekeeper;  pm2 start start.js --name bridgekeeper -- -consolelog
```
or create a shell script (in `~/bin`) for convenient starting and start that using `~/bin/startbridge.sh`:
```
cat << EOF > ~/bin/startbridge.sh
#!/bin/bash
cd ~/Verusbridgekeeper;  pm2 start start.js --name bridgekeeper -- -consolelog
EOF
chmod +x ~/bin/startbridge.sh
```
When using PM2, console logs are stored in `~/.pm2/logs/bridgekeeper-out.log` and the errors in `~/.pm2/logs/bridgekeeper-error.log`

This will result in the service running on port 8002 it can be queried using the following examples:
```shell
curl -u userXXX:passXXX --data-binary '{"jsonrpc":"1.0","id":"curltext","method":"getinfo","params":[]}' -H 'content-type:text/plain;' http://127.0.0.1:8002

curl -u userXXX:passXXX --data-binary '{"jsonrpc":"1.0","id":"curltext","method":"getcurrency","params":["iCtawpxUiCc2sEupt7Z4u8SDAncGZpgSKm"]}' -H 'content-type:text/plain;' http://127.0.0.1:8002
```

## Using BridgeKeeper in a desktop application

Pass `embedded: true` to select the network and settings from the application. In this mode the RPC listener accepts local IPv4 connections on `127.0.0.1`, and the keeper ignores command-line flags belonging to the host process. The RPC username and password must both be set.

```js
const keeper = require('verus_bridgekeeper');

async function startBridge() {
    await keeper.start({ embedded: true, ticker: 'VRSC' });
}
```

By default the keeper reads the selected network's vETH configuration file. Supply `runtimeSettings` to use an in-memory configuration instead. An authenticated `stop` RPC shuts down the keeper within the host application. Call `await keeper.stop()` to wait for listener and provider cleanup before restarting. The standalone launchers exit after an RPC stop.

## Optional: logrotate with PM2
As root user, create a file called /etc/logrotate.d/verusd-rpc with these contents:
```shell
/home/verus/.komodo/VRSC/debug.log
/home/verusd-rpc/.pm2/logs/verusbridge-out.log
/home/verusd-rpc/.pm2/logs/verusbridge-error.log
{
  rotate 14
  daily
  compress
  delaycompress
  copytruncate
  missingok
  notifempty
}
```
=======
#Updgrading contracts utility

Run `yarn run getcontracthash`  from the main directory.

## Using the Verus Utilities to revoke and recover addresses.

In the /utiliites folder there is a file called upgrade.js .  It handles contract upgrades and also revoking
and recovering identities.  For it to be able to revoke it needs to be able to interact with the contract
and send a transaction using the notaries main key.


### To revoke

Your private key in you veth pbaas conf file should be your main spend address.

```shell
node upgrade.js -revoke
```

### To recover to a new main address / recover address

Setup a connection between the utility and the verus daemon.  The daemon needs to have the R address in its wallet for the current
recovery address in the notary setup on Ethereum. (The utility will look in the verus.conf file for the RPC connection details).
e.g. in `/.komodo/VRSC/VRSC.conf`

```shell
node upgrade.js -recover 'notaries i-address' 'ETH address of main signer' 'ETH address of recover' 'R-address of current ETH recovery' [-testnet]
```
e.g.
`node upgrade.js -recover iKjrTCwoPFRk44fAi2nYNbPG16ZUQjv1NB 0xD3258AD271066B7a780C68e527A6ee69ecA15b7F 0x68f56bA248E23b7d5DE4Def67592a1366431d345 RH7h8p9LN2Yb48SkxzNQ29c1Ltfju8Cd5i`


## Multisig revoke and recover

For the notaries, a quorum is required to revoke or recover another notary. The notaries first have to agree on the new notaries signing and recover ETH addresses.

Once they are decided each notary can make a packet of information that when put together it makes a upgrade script that the contract can accept and upgrade.

(see recovermutisig.json and revokemultisig.json for examples)

## To make the revoke data

```shell
node upgrade.js -createmultisigrevoke 'your notaries i-address' 'notary to be revoked' 'R-address of your notaries primary key' [-testnet]
```
e.g.
```shell
node upgrade.js -createmultisigrevoke iKjrTCwoPFRk44fAi2nYNbPG16ZUQjv1NB iChhvvuUPn7xh41tW91Aq29ah9FNPRufnJ RLXCv2dQPB4NPqKUweFx4Ua5ZRPFfN2F6D
```

## To make the recover data

```shell
node upgrade.js -createmultisigrecover 'your notaries i-address' 'notary to be revoked' 'R-address of your notaries recovery' 'notaries new main ETH address' 'notaries new recovery ETH address' [-testnet]
```
e.g.
```shell
node upgrade.js -createmultisigrecover iKjrTCwoPFRk44fAi2nYNbPG16ZUQjv1NB iChhvvuUPn7xh41tW91Aq29ah9FNPRufnJ REXBEDfAz9eJMCxdexa5GnWQBAax8hwuiu 0x68f56bA248E23b7d5DE4Def67592a1366431d345 0xD010dEBcBf4183188B00cafd8902e34a2C1E9f41
```
## To revoke an address with multisig

As above there needs to be a connection from the utility to a verus daemon running with the R address that can sign
for the notaries recover key.

```shell
node upgrade.js -revokemultisig [-testnet]
```


## To recover an address with multisig

As above there needs to be a connection from the utility to a verus daemon running with the R address that can sign
for the notaries recover key.

```shell
node upgrade.js -recovermultisig [-testnet]
```

## To Create a contract upgrade hash

```shell
node upgrade.js -getcontracthash -contracttype 0 -contractaddress 0xe20Aa3a102e4326B1D86683d493E854A792baB41 [-testnet] [-salt 0xaae83c4ccbadca1ce6478b031bb4444ac0d375a56886a9d4a8dfe2116763dcbf]
```
The command generates a fresh salt when `-salt` is omitted. Keep the printed salt with the proposal and use the same salt when executing the approved upgrade.

NOTE: the upgraded contract MUST have a `initialize()` function in it as below to be able to upgrade.

```js
function initialize() external { }
```

## To execute a contract upgrade once there is more than 51 votes

```shell
 node upgrade.js -upgradecontracts -contracttype 0 -contractaddress 0xf2bF96D603b54f96a0BF6F72305A84813C90b345 [-testnet] -salt 0xaae83c4ccbadca1ce6478b031bb4444ac0d375a56886a9d4a8dfe2116763dcbf
```

## To check the balance of the DAI DSR Interest and burn it back

Only put the `-burn` flag on to actually execute the transaction.

```shell
node burndai.js [-burn]

```

## To send Eth from your wallet in the .conf file or from a pk

This uses your infura or Alchamy node to connect to, to make ETH sends from your ETH address derived from your private key in the .conf file or a Private key used as a flag.

```shell
node sendeth.js -address 0x345.... -amount 0.4 [-exe] [-pk a74c4..2ba] [-testnet]
```
flags:
```
-address            : Ethereum send to address
-amount             : amount in Ether
-exe (optional)     : execute the command, otherwise just dry run/
-pk  (optional)     : 234...ab8ad8e99f   must be 64 characters and no 0x prefix
-testnet (optional) : set this to use Sepolia testnet sends
```

## Tests

```shell
npm test            # unit tests (node:test, no network): RPC routing, HTTP server, utils, deserializer
npm run test:e2e    # every RPC endpoint against a fresh Ganache with the real contracts deployed
```

The e2e run needs the sibling `Verus-Ethereum-contracts` checkout (override with `E2E_CONTRACTS_DIR`) with `npm install` done and
`truffle` on the PATH. It starts `ganache-cli -d` on port 8545 and deploys the contracts. It drives the keeper over HTTP
as the Verus daemon does, sends ETH, DAI and MKR to the Delegator and checks `getexports`, and runs the pending-import
voting, reject/halt and `revokeidentity` flows. To run against your own deployment set `E2E_DELEGATOR`, `E2E_ETHNODE` and
`E2E_CONTRACTS_DIR` and run `node --test test/e2e/*.e2e.test.js` (the chain must be a fresh `ganache-cli -d`).
`submitimports` and `submitacceptednotarization` need daemon-produced proofs and signatures, so only their refusal paths are covered.
