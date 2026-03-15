'use strict';

const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { RconError } = require('./errors');

// ── Protocol constants ─────────────────────────────────────────────
// Q3 OOB wire format (ref: Valve Developer Wiki, B3 Bot rcon.py)
//   Request:  0xFF×4 + "rcon <password> <command>\n"
//   Response: 0xFF×4 + "print\n" + <body>   (per-fragment)
const RESPONSE_TYPE = 'print\n';
const RESPONSE_HEADER_LEN = 4 + RESPONSE_TYPE.length; // 10 bytes

// ── Defaults ────────────────────────────────────────────────────────
const DEFAULT_PORT             = 27960;
const DEFAULT_TIMEOUT          = 1500;  // ms — wait for first response packet
const DEFAULT_FRAGMENT_TIMEOUT = 250;   // ms — silence gap between fragments
const DEFAULT_MAX_RETRIES      = 2;     // automatic retry on timeout (like B3 Bot)
const RETRY_DELAY              = 50;    // ms — pause between retries (like B3 Bot)

/**
 * Quake 3 / CoD RCON client.
 *
 * Addresses every defect documented in ANALYSIS.md §2.1–§2.21:
 *   • No throw inside async callbacks — all errors surface as rejections or 'error' events
 *   • Persistent socket — one UDP socket for the lifetime of the instance
 *   • Sequential command queue — prevents interleaved responses (Q3 has no packet IDs)
 *   • Fragment accumulation — dual-timeout design (connect + fragment)
 *   • Full 10-byte header stripping — removes 0xFF×4 + "print\n"
 *   • Proper Error objects with .code for programmatic handling
 *   • Config is copied and frozen — caller's object is never mutated
 *   • Password is never logged, even in debug mode
 *   • Configurable IPv4/IPv6 socket type
 *   • Retry logic with configurable maxRetries
 *
 * @example
 *   const { Rcon } = require('quake3-rcon-js');
 *   const rcon = new Rcon({ address: '127.0.0.1', password: 'secret' });
 *
 *   // Promise API
 *   const status = await rcon.send('status');
 *
 *   // Callback API (Node error-first convention)
 *   rcon.send('status', (err, response) => { ... });
 *
 *   await rcon.close();
 */
class Rcon extends EventEmitter {

    /** @type {Readonly<Object>} Frozen configuration */
    #config;

    /** @type {import('node:dgram').Socket|null} Persistent UDP socket */
    #socket;

    /** @type {Array<{command:string, options:Object, resolve:Function, reject:Function}>} */
    #queue;

    /** @type {boolean} Whether the queue processor is active */
    #processing;

    /** @type {boolean} Whether close() has been called */
    #closed;

    /**
     * @param {Object}  options
     * @param {string}  options.address          — Server IP or hostname
     * @param {string}  options.password         — RCON password
     * @param {number}  [options.port=27960]     — Server port
     * @param {number}  [options.timeout=1500]   — Max ms to wait for first response
     * @param {number}  [options.fragmentTimeout=250] — Max ms of silence between fragments
     * @param {number}  [options.maxRetries=2]   — Automatic retries on timeout
     * @param {boolean} [options.debug=false]    — Enable debug logging (never logs password)
     * @param {boolean} [options.ipv6=false]     — Use UDP6 instead of UDP4
     */
    constructor(options) {
        super();

        // ── Input validation (§2.7 — validate BEFORE creating any socket) ──
        if (!options || typeof options !== 'object') {
            throw new RconError('Options must be a non-null object', 'EINVAL');
        }
        if (typeof options.address !== 'string' || options.address.length === 0) {
            throw new RconError('Address is required and must be a non-empty string', 'EINVAL');
        }
        if (typeof options.password !== 'string' || options.password.length === 0) {
            throw new RconError('Password is required and must be a non-empty string', 'EINVAL');
        }
        if (options.port !== undefined) {
            const port = Number(options.port);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new RconError('Port must be an integer between 1 and 65535', 'EINVAL');
            }
        }
        if (options.timeout !== undefined) {
            const t = Number(options.timeout);
            if (!Number.isFinite(t) || t < 100) {
                throw new RconError('Timeout must be a number >= 100ms', 'EINVAL');
            }
        }
        if (options.fragmentTimeout !== undefined) {
            const ft = Number(options.fragmentTimeout);
            if (!Number.isFinite(ft) || ft < 10) {
                throw new RconError('Fragment timeout must be a number >= 10ms', 'EINVAL');
            }
        }
        if (options.maxRetries !== undefined) {
            const mr = Number(options.maxRetries);
            if (!Number.isInteger(mr) || mr < 0) {
                throw new RconError('Max retries must be a non-negative integer', 'EINVAL');
            }
        }

        // ── Freeze config — never mutate caller's object (§2.5 fix) ────────
        this.#config = Object.freeze({
            address:         options.address,
            password:        options.password,
            port:            Number(options.port) || DEFAULT_PORT,
            timeout:         Number(options.timeout) || DEFAULT_TIMEOUT,
            fragmentTimeout: Number(options.fragmentTimeout) || DEFAULT_FRAGMENT_TIMEOUT,
            maxRetries:      options.maxRetries != null ? Number(options.maxRetries) : DEFAULT_MAX_RETRIES,
            debug:           Boolean(options.debug),
            socketType:      options.ipv6 ? 'udp6' : 'udp4',
        });

        this.#socket     = null;
        this.#queue      = [];
        this.#processing = false;
        this.#closed     = false;

        this.#debug(`Initialized for ${this.#config.address}:${this.#config.port} [${this.#config.socketType}]`);
    }

    // ════════════════════════════════════════════════════════════════════
    //  Public API
    // ════════════════════════════════════════════════════════════════════

    /**
     * Send an RCON command to the server.
     *
     * **Promise mode** (recommended):
     *   const response = await rcon.send('status');
     *
     * **Callback mode** (error-first, Node convention):
     *   rcon.send('status', (err, response) => { ... });
     *   rcon.send('status', (err, response) => { ... }, 3000);
     *
     * @param   {string}          command             — RCON command to execute
     * @param   {Function|Object} [callbackOrOptions] — Callback or per-command options
     * @param   {number}          [timeout]           — Override timeout (callback mode only)
     * @returns {Promise<string>|void}
     */
    send(command, callbackOrOptions, timeout) {
        // ── Validate command ────────────────────────────────────────────
        if (typeof command !== 'string' || command.length === 0) {
            const err = new RconError('Command must be a non-empty string', 'EINVAL');
            if (typeof callbackOrOptions === 'function') {
                callbackOrOptions(err, null);
                return;
            }
            return Promise.reject(err);
        }

        if (this.#closed) {
            const err = new RconError('Connection is closed', 'ECLOSED');
            if (typeof callbackOrOptions === 'function') {
                callbackOrOptions(err, null);
                return;
            }
            return Promise.reject(err);
        }

        // ── Callback mode (backward-compatible) ────────────────────────
        if (typeof callbackOrOptions === 'function') {
            const callback = callbackOrOptions;
            const opts = typeof timeout === 'number' ? { timeout } : {};
            this.#enqueue(command, opts)
                .then(response => callback(null, response))
                .catch(err => callback(err, null));
            return;
        }

        // ── Promise mode ───────────────────────────────────────────────
        const options = callbackOrOptions || {};
        return this.#enqueue(command, options);
    }

    /**
     * Alias for send() — matches gorcon's API naming.
     * @param   {string} command
     * @param   {Object} [options]
     * @returns {Promise<string>}
     */
    execute(command, options) {
        return this.send(command, options);
    }

    /**
     * Close the connection and release all resources.
     * Pending queued commands are rejected with ECLOSED.
     * @returns {Promise<void>}
     */
    async close() {
        if (this.#closed) return;
        this.#closed = true;

        // Reject all queued (not yet in-flight) commands
        while (this.#queue.length > 0) {
            const { reject } = this.#queue.shift();
            reject(new RconError('Connection closed', 'ECLOSED'));
        }

        const socket = this.#socket;
        this.#socket = null;

        if (socket) {
            return new Promise(resolve => {
                socket.close(() => {
                    this.emit('close');
                    resolve();
                });
            });
        }

        this.emit('close');
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Queue & Dispatch
    // ════════════════════════════════════════════════════════════════════

    /**
     * Add a command to the sequential queue.
     * Returns a Promise that resolves when this specific command completes.
     */
    #enqueue(command, options) {
        return new Promise((resolve, reject) => {
            this.#queue.push({ command, options, resolve, reject });
            if (!this.#processing) {
                this.#processQueue();
            }
        });
    }

    /**
     * Process enqueued commands one at a time.
     * Q3 RCON has no packet IDs — serialization is the only way to
     * reliably associate responses with commands (§2.11, §5).
     */
    async #processQueue() {
        if (this.#processing) return;
        this.#processing = true;

        while (this.#queue.length > 0) {
            const { command, options, resolve, reject } = this.#queue.shift();
            try {
                const response = await this.#sendWithRetry(command, options);
                resolve(response);
            } catch (err) {
                reject(err);
            }
        }

        this.#processing = false;
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Send with Retry
    // ════════════════════════════════════════════════════════════════════

    /**
     * Send a command with automatic retry on timeout (§2.12 fix).
     * Mirrors B3 Bot's maxRetries + inter-retry delay pattern.
     */
    async #sendWithRetry(command, options = {}) {
        const maxRetries = options.maxRetries ?? this.#config.maxRetries;
        let lastError;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this.#sendOnce(command, options);
            } catch (err) {
                lastError = err;
                if (attempt < maxRetries) {
                    this.#debug(`Attempt ${attempt + 1}/${maxRetries + 1} failed: ${err.message}`);
                    await new Promise(r => setTimeout(r, RETRY_DELAY));
                }
            }
        }

        throw lastError;
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Single Send (core I/O)
    // ════════════════════════════════════════════════════════════════════

    /**
     * Send one RCON command and collect all response fragments.
     *
     * Dual-timeout design (§2.9 fix):
     *   connectTimeout  — max time waiting for the FIRST response packet
     *   fragmentTimeout — max silence between consecutive fragments
     *                     (reset on every incoming packet)
     *
     * This mirrors B3 Bot's select.select() loop but in Node's event model.
     */
    #sendOnce(command, options = {}) {
        return new Promise((resolve, reject) => {
            if (this.#closed) {
                return reject(new RconError('Connection is closed', 'ECLOSED'));
            }

            const timeout         = options.timeout         || this.#config.timeout;
            const fragmentTimeout = options.fragmentTimeout || this.#config.fragmentTimeout;
            const socket          = this.#ensureSocket();
            const packet          = this.#buildPacket(command);

            let responseBuffer = '';
            let connectTimer   = null;
            let fragmentTimer  = null;
            let settled        = false;

            // ── Cleanup helper — remove listeners & timers ──────────────
            const cleanup = () => {
                clearTimeout(connectTimer);
                clearTimeout(fragmentTimer);
                socket.removeListener('message', onMessage);
            };

            // ── Settle helper — resolve or reject exactly once ──────────
            const settle = (err, result) => {
                if (settled) return;
                settled = true;
                cleanup();
                if (err) {
                    reject(err);
                } else {
                    this.emit('response', result, command);
                    resolve(result);
                }
            };

            // ── Fragment handler ────────────────────────────────────────
            const onMessage = (message) => {
                clearTimeout(connectTimer);
                clearTimeout(fragmentTimer);

                responseBuffer += this.#parseFragment(message);

                // Wait for additional fragments (reset on every packet)
                fragmentTimer = setTimeout(() => {
                    settle(null, responseBuffer);
                }, fragmentTimeout);
            };

            socket.on('message', onMessage);

            // ── Connect timeout — no response at all ────────────────────
            connectTimer = setTimeout(() => {
                settle(new RconError(`No response within ${timeout}ms`, 'ETIMEOUT'));
            }, timeout);

            // ── Send the UDP packet (§2.3 fix — no throw in callback) ──
            this.#debug(`Sending: ${command}`);
            socket.send(packet, 0, packet.length, this.#config.port, this.#config.address, (err) => {
                if (err) {
                    settle(new RconError(`Send failed: ${err.message}`, 'ESEND'));
                }
            });
        });
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Socket Management
    // ════════════════════════════════════════════════════════════════════

    /**
     * Lazily create or return the persistent UDP socket (§2.14 fix).
     * Also registers the socket error handler (§2.15 fix).
     */
    #ensureSocket() {
        if (this.#socket) return this.#socket;

        this.#socket = dgram.createSocket(this.#config.socketType);

        this.#socket.on('error', (err) => {
            this.#debug(`Socket error: ${err.message}`);
            this.emit('error', new RconError(`Socket error: ${err.message}`, 'ESOCKET'));
        });

        return this.#socket;
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Packet Building & Parsing
    // ════════════════════════════════════════════════════════════════════

    /**
     * Build a Q3 OOB RCON packet.
     * Format:  0xFF×4 + "rcon <password> <command>\n"
     *
     * Uses Buffer.from() for correct byte-length calculation (§2.6 fix).
     * The original used String.length for allocation which breaks on
     * multi-byte characters.
     */
    #buildPacket(command) {
        const content = `rcon ${this.#config.password} ${command}\n`;
        const payload = Buffer.from(content, 'ascii');
        const packet  = Buffer.allocUnsafe(4 + payload.length);
        packet[0] = 0xFF;
        packet[1] = 0xFF;
        packet[2] = 0xFF;
        packet[3] = 0xFF;
        payload.copy(packet, 4);
        return packet;
    }

    /**
     * Parse a single response fragment.
     * Strips the full 10-byte header: 0xFF×4 (4 bytes) + "print\n" (6 bytes).
     *
     * The original only stripped 4 bytes (.slice(4).trim()), leaking
     * "print\n" into every response — confirmed by Issue #4 (§2.8 fix).
     */
    #parseFragment(message) {
        if (message.length < 4) return '';

        // Verify OOB magic header
        if (message[0] !== 0xFF || message[1] !== 0xFF ||
            message[2] !== 0xFF || message[3] !== 0xFF) {
            this.#debug('Received packet without valid OOB magic header');
            return '';
        }

        // Strip "print\n" response type when present (standard RCON response)
        if (message.length >= RESPONSE_HEADER_LEN) {
            const typeStr = message.toString('ascii', 4, RESPONSE_HEADER_LEN);
            if (typeStr === RESPONSE_TYPE) {
                return message.toString('ascii', RESPONSE_HEADER_LEN);
            }
        }

        // Fallback: strip only magic bytes (non-standard response types)
        return message.toString('ascii', 4);
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Debug Logging
    // ════════════════════════════════════════════════════════════════════

    /**
     * Conditional debug logger (§2.17 fix — NEVER logs the password).
     */
    #debug(message) {
        if (this.#config.debug) {
            console.log(`[quake3-rcon] ${message}`);
        }
    }
}

// ── Module exports ──────────────────────────────────────────────────
// Default export = Rcon class (backward-compatible with `const Rcon = require(...)`)
// Named exports for destructured import: `const { Rcon, RconError } = require(...)`
module.exports = Rcon;
module.exports.Rcon = Rcon;
module.exports.RconError = RconError;
