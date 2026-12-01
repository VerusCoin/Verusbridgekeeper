const server = require('./index');

server.start({ onRpcStop: () => process.exit(0) }).catch(error => {
    console.error('Bridgekeeper failed to start:', error.message || error);
    process.exit(1);
});
