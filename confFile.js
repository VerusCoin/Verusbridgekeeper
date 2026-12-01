const settings = require('./setup');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
var ini = require('ini');
const CONSTANTS = require('./constants');

const CONFIG_DIRECTORY_MODE = 0o700;
const CONFIG_FILE_MODE = 0o600;

const restrictMode = (target, mode) => {
    if (os.platform() === 'win32') return;
    try {
        fs.chmodSync(target, mode);
    } catch (error) {
        if (!['ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(error.code)) throw error;
    }
};

const ensureConfigDirectory = (confPath) => {
    fs.mkdirSync(confPath, { recursive: true, mode: CONFIG_DIRECTORY_MODE });
    restrictMode(confPath, CONFIG_DIRECTORY_MODE);
};

const restrictConfigFile = (fullPath) => {
    if (fs.existsSync(fullPath)) {
        restrictMode(fullPath, CONFIG_FILE_MODE);
    }
};

const writeConfigFile = (fullPath, updates, existing = '') => {
    ensureConfigDirectory(path.dirname(fullPath));
    const remaining = new Set(Object.keys(updates));
    for (const [key, value] of Object.entries(updates)) {
        if (!key || /[=\r\n]/.test(key) || /[\r\n]/.test(value)) {
            throw new Error('Each veth.conf setting must fit on one line');
        }
    }
    // Keep unrelated settings verbatim, including secrets with INI comment characters.
    const separator = existing.includes('\r\n') ? '\r\n' : '\n';
    const lines = existing ? existing.replace(/\r?\n$/, '').split(/\r?\n/).map(line => {
        const equals = line.indexOf('=');
        const key = equals < 0 ? '' : line.slice(0, equals).trim();
        if (!Object.hasOwn(updates, key)) return line;
        remaining.delete(key);
        return `${key}=${updates[key]}`;
    }) : [];
    for (const key of remaining) lines.push(`${key}=${updates[key]}`);
    const content = lines.join(separator) + separator;
    const temporaryPath = `${fullPath}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporaryPath, content, { encoding: 'utf8', mode: CONFIG_FILE_MODE, flag: 'wx' });
        restrictMode(temporaryPath, CONFIG_FILE_MODE);
        fs.renameSync(temporaryPath, fullPath);
    } finally {
        if (fs.existsSync(temporaryPath)) {
            fs.unlinkSync(temporaryPath);
        }
    }
};

const rootPath = function (chainName, currency) {
    let chaintc = chainName.toUpperCase();
    const pbaasFolder = settings.pbaas[currency]; //TODO: Make modular
    const pbaasRoot = settings.pbaasRoot[chaintc];
    let confPath;

    let homeDir = os.homedir();

    switch (os.platform()) {
        case 'darwin':
            confPath = homeDir + "/Library/Application Support" + pbaasRoot.darwin + pbaasFolder.darwin; 
            break;
        case 'win32':
            confPath = global.HOME + pbaasRoot.win32 + pbaasFolder.win32; 
            confPath = path.normalize(confPath);
            break;
        case 'linux':
            confPath = homeDir + pbaasRoot.linux + pbaasFolder.linux; 
            break;
    }
    return confPath;
}

const getVerusConf = (chainName) => {
    let chaintc = chainName.toUpperCase();
    const vrscFolder = settings.coin[chaintc]; 
    const vrscFile = settings.verusConfFile[chaintc]; 

    let confPath;

    let homeDir = os.homedir();

    switch (os.platform()) {
        case 'darwin':
            confPath = homeDir + "/Library/Application Support" + vrscFolder.darwin + vrscFile;
            break;
        case 'win32':
            confPath = global.HOME + vrscFolder.win32 + vrscFile;
            confPath = path.normalize(confPath);
            break;
        case 'linux':
            confPath = homeDir + vrscFolder.linux + vrscFile;
            break;
    }

    let _data;
    try {
        _data = fs.readFileSync(confPath, 'utf8');
    } catch (error) {
        throw (error);

    }

    if (!_data.length) { 
        throw (new Error("No data in veth.conf file"));
    }

    var config = ini.parse(_data);

    return config;

}

const checkConfFileExists = function (chainName) {
    
    let chaintc = chainName.toUpperCase();
    const ID = CONSTANTS.VETHIDHEXREVERSED[chaintc]
    let confPath = rootPath(chainName, ID);

    return fs.existsSync(confPath);
}

const loadConfFile = (chainName) => {

    let chaintc = chainName.toUpperCase();
    const ID =  CONSTANTS.VETHIDHEXREVERSED[chaintc]
    let Config = { ...settings.INIKeys };
    let rpcconf = {};
    let confPath = rootPath(chainName, ID);
    const fullPath = path.join(confPath, `${ID}.conf`);

    ensureConfigDirectory(confPath);
    restrictConfigFile(fullPath);

    let _data = '';
    try {
        _data = fs.readFileSync(fullPath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }

    if (_data.length) {
        let _match;

        console.log("(veth.conf) file found at: ", confPath);
        for (const [key, value] of Object.entries(Config)) {

            if (_match = _data.match(new RegExp(`^${key}=(.*)`, 'm'))) {

                if (_match[1] == "empty") {
                    console.log("Empty veth.conf file value: ", `${key}:"empty" `);
                } else {
                    Config[key] = _match[1];
                }
            }
        }
        rpcconf = Config;
    } else {
        writeConfigFile(fullPath, settings.RPCDefault[chaintc]);

        console.log("Quitting....\n\nPlease check veth.conf file located at: ", path.normalize(fullPath));
    }
    return rpcconf;
}

const set_conf = (key, infuraLink, ethContract, chainName)=> {

    if (!infuraLink && !ethContract)
    {
        return new Error("No data set, please fill in a form");
    }

    if (!checkConfFileExists(chainName))
    {
        loadConfFile(chainName);
    }

    let chaintc = chainName.toUpperCase();
    const ID =  CONSTANTS.VETHIDHEXREVERSED[chaintc]
    const confPath = rootPath(chainName, ID);
    const fullPath = path.join(confPath, `${ID}.conf`);
    ensureConfigDirectory(confPath);
    restrictConfigFile(fullPath);

    const confKeys = {};
    let _data = '';

    if (key) {
        confKeys.privatekey = key;
    }

    if (infuraLink) {
        confKeys.ethnode = infuraLink;
    }

    if (ethContract) {
        confKeys.delegatorcontractaddress = ethContract;
    }

    try {
        _data = fs.readFileSync(fullPath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw (error);
        }
    }

    if (_data.length) {
        writeConfigFile(fullPath, confKeys, _data);
        return "Conf file updated";
    }
    else {
        if (!(infuraLink && ethContract)) {
            throw new Error("Please fill in all fields");
        } else if (infuraLink.slice(0,4) === "http") {
            throw new Error("Please use the wws:// protocol for the Eth node");
        }
        writeConfigFile(fullPath, { ...settings.RPCDefault[chaintc], ...confKeys });
        return "Conf file created";
    }
};

const set_conf_values = (chainName, updates) => {
    let chaintc = chainName.toUpperCase();
    const ID = CONSTANTS.VETHIDHEXREVERSED[chaintc];
    let confPath = rootPath(chainName, ID);
    let fullPath = confPath + '/' + ID + '.conf';

    let _data = "";
    try {
        _data = fs.readFileSync(fullPath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }

    // the file holds the private key: write it owner-only and atomically, as set_conf does
    writeConfigFile(fullPath, updates || {}, _data);
};

exports.set_conf = set_conf;
exports.loadConfFile = loadConfFile;
exports.getVerusConf = getVerusConf;
exports.set_conf_values = set_conf_values;
