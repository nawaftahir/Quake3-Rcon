'use strict';

const readline = require('node:readline');
const { Rcon } = require('./rcon');

/**
 * Parse CLI arguments into a config object.
 * @param {string[]} argv - process.argv
 * @returns {Object|null} Config or null if invalid
 */
function parseArgs(argv) {
    const args = argv.slice(2);
    if (args.length < 2 || args.length > 3) {
        return null;
    }
    const config = {
        address: args[0],
        password: args[1],
    };
    if (args.length === 3) {
        config.port = parseInt(args[2], 10);
    }
    return config;
}

/**
 * Start the interactive RCON CLI.
 */
function start() {
    const config = parseArgs(process.argv);
    if (!config) {
        console.log('Usage: quake3-rcon <server-address> <rcon-password> [<server-port>]');
        process.exit(1);
    }

    let rcon;
    try {
        rcon = new Rcon(config);
    } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
    }

    // Surface socket-level errors to the console (§2.15)
    rcon.on('error', (err) => {
        console.error(`Error: ${err.message}`);
    });

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
        prompt: 'rcon> ',
    });

    console.log('Connected. Type RCON commands (press Ctrl+C to exit):');
    rl.prompt();

    rl.on('line', async (line) => {
        const command = line.trim();
        if (command.length === 0) {
            rl.prompt();
            return;
        }

        try {
            const response = await rcon.send(command);
            if (response) {
                console.log(response);
            }
        } catch (err) {
            console.error(`Error: ${err.message}`);
        }

        rl.prompt();
    });

    // ── Graceful shutdown (missing in original — §9.1 fix) ──────────
    let shuttingDown = false;
    const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log('\nClosing connection...');
        await rcon.close();
        rl.close();
        process.exit(0);
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

module.exports = { start };
