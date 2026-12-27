'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const keeper = require('../../index');
const interactor = require('../../ethInteractor');
const confFile = require('../../confFile');
const { post } = require('../helpers/rpc');

const userpass = 'test-user:test-password';

function stubProvider(t, port, host = '0.0.0.0') {
    t.mock.method(interactor, 'init', async () => {
        Object.assign(interactor.InteractorConfig, {
            _userpass: userpass, _rpchost: host, _rpcallowip: '127.0.0.1',
        });
        return port;
    });
    const end = t.mock.method(interactor, 'end', async () => {});
    t.after(() => keeper.stop());
    return end;
}

test('embedded startup binds to IPv4 loopback and RPC stop permits a restart in the host process', async (t) => {
    const end = stubProvider(t, 0);
    const standaloneStop = t.mock.method(interactor, 'stop', async () => {
        throw new Error('Standalone shutdown called');
    });
    const originalListen = net.Server.prototype.listen;
    let listener;
    t.mock.method(net.Server.prototype, 'listen', function (port, host, ...args) {
        assert.equal(host, '127.0.0.1');
        listener = this;
        return originalListen.call(this, port, host, ...args);
    });

    const options = { embedded: true, ticker: 'VRSC' };
    assert.deepEqual(await Promise.all([keeper.start(options), keeper.start(options)]), [true, true]);
    assert.equal(interactor.init.mock.callCount(), 1);
    const { address, port } = listener.address();
    assert.equal(address, '127.0.0.1');
    const reply = await post(port, userpass, { method: 'stop', params: [] });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { result: 'Bridgekeeper server stopping' });

    // The RPC has acknowledged the stop. Wait for its cleanup before restarting.
    await keeper.stop();
    assert.equal(listener.listening, false);
    assert.equal(end.mock.callCount(), 1);
    assert.equal(standaloneStop.mock.callCount(), 0);
    assert.equal(await keeper.start(options), true);
    assert.equal(listener.listening, true);
});

test('standalone startup listens on its configured host', async (t) => {
    stubProvider(t, 0, 'localhost');
    const originalListen = net.Server.prototype.listen;
    t.mock.method(net.Server.prototype, 'listen', function (port, host, ...args) {
        assert.equal(host, 'localhost');
        return originalListen.call(this, port, host, ...args);
    });
    assert.equal(await keeper.start(), true);
    await assert.rejects(keeper.start({ embedded: true }), /listener mode/);
});

test('a failed bind releases the initialized provider and the port can be retried', async (t) => {
    const occupied = net.createServer();
    const listening = once(occupied, 'listening');
    occupied.listen(0, '127.0.0.1');
    await listening;
    t.after(() => { if (occupied.listening) occupied.close(); });
    const end = stubProvider(t, occupied.address().port);
    const options = { embedded: true, ticker: 'VRSC' };

    await assert.rejects(keeper.start(options), { code: 'EADDRINUSE' });
    assert.equal(end.mock.callCount(), 1);
    const closed = once(occupied, 'close');
    occupied.close();
    await closed;
    assert.equal(await keeper.start(options), true);
});

test('embedded configuration ignores host command-line flags and standalone configuration retains them', async (t) => {
    const originalArgv = process.argv;
    const originalLog = console.log;
    t.after(() => {
        process.argv = originalArgv;
        console.log = originalLog;
    });
    process.argv = [...originalArgv, '-testnet', '-debug', '-noimports', '-checkhash', '-consolelog'];

    const settings = [];
    const halt = new Error('Configuration inspected before provider setup');
    t.mock.method(confFile, 'loadConfFile', ticker => {
        const { debug, noimports, checkhash } = interactor.InteractorConfig;
        settings.push({ ticker, debug, noimports, checkhash });
        throw halt;
    });

    await assert.rejects(keeper.start({ embedded: true, debug: true }), error => error === halt);
    assert.equal(console.log, originalLog);
    assert.deepEqual(settings.shift(), { ticker: 'VRSC', debug: true, noimports: false, checkhash: false });

    process.argv = process.argv.filter(argument => argument !== '-consolelog');
    await assert.rejects(keeper.start(), error => error === halt);
    assert.deepEqual(settings.shift(), { ticker: 'VRSCTEST', debug: true, noimports: true, checkhash: true });
});

test('missing RPC credentials are rejected before creating a provider', async () => {
    for (const [rpcuser, rpcpassword] of [['', 'password'], ['user', ' ']]) {
        const runtimeSettings = { delegatorcontractaddress: '0x' + '11'.repeat(20), rpcuser, rpcpassword };
        await assert.rejects(keeper.start({ embedded: true, ticker: 'VRSC', runtimeSettings }), /credential|username|rpcuser/i);
    }
});
