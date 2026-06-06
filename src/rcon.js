'use strict';

const dgram = require('node:dgram');
const { EventEmitter } = require('node:events');
const { RconError } = require('./errors');

// ── Protocol constants ─────────────────────────────────────────────
// Q3 / id-tech3 connectionless ("out of band") wire format.
// Verified against id-Software/Quake-III-Arena code/server/sv_main.c:
//   Request:  0xFF×4 + "rcon <password> <command>\n"
//             Parsed server-side via MSG_ReadStringLine + Cmd_TokenizeString,
//             so the trailing '\n' terminates the line and the password is
//             argv(1), the command argv(2..).
//   Response: 0xFF×4 + "print\n" + <chunk>, emitted once per redirect flush by
//             SV_FlushRedirect (NET_OutOfBandPrint "print\n%s"). The redirect
//             buffer is SV_OUTPUTBUF_LENGTH (1024-16 = 1008) bytes, so a large
//             "status" reply arrives as several independent "print\n" packets —
//             each a complete UDP datagram with its own header.
const RESPONSE_TYPE = 'print\n';
const RESPONSE_HEADER_LEN = 4 + RESPONSE_TYPE.length; // 10 bytes

// Q3 strings are 8-bit clean (raw byte stream, effectively Latin-1). Player
// names and chat routinely carry bytes 0x80–0xFF. Decoding as 'ascii' masks the
// high bit (0xDC "Ü" → 0x5C "\"), silently corrupting names; 'latin1' is a
// loss-less superset of ASCII that round-trips every byte 1:1.
const WIRE_ENCODING = 'latin1';

// ── Defaults ────────────────────────────────────────────────────────
const DEFAULT_PORT             = 27960;
const DEFAULT_TIMEOUT          = 1500;  // ms — wait for first response packet
const DEFAULT_FRAGMENT_TIMEOUT = 250;   // ms — silence gap between fragments
const DEFAULT_MAX_RETRIES      = 2;     // automatic retry on timeout (like B3 Bot)
const RETRY_DELAY              = 50;    // ms — pause between retries (like B3 Bot)

/**
 * Quake 3 / Call of Duty RCON client.
 *
 * Design notes:
 *   • No throw inside async callbacks — all errors surface as rejections or
 *     'error' events.
 *   • Persistent socket — one UDP socket for the lifetime of the instance,
 *     unref'd so it never keeps the event loop alive on its own.
 *   • Sequential command queue — Q3 RCON has no packet IDs, so serialization is
 *     the only reliable way to associate a response with its command.
 *   • Fragment accumulation — dual-timeout design (connect + fragment) collects
 *     the multiple "print\n" packets that make up a large reply.
 *   • Full 10-byte header stripping — removes 0xFF×4 + "print\n".
 *   • 8-bit clean — wire data is decoded as Latin-1, preserving extended
 *     characters in player names.
 *   • Config is copied and frozen — the caller's object is never mutated, and
 *     the password is never logged, even in debug mode.
 *
 * @example
 *   const { Rcon } = require('quake3-rcon-js');
 *   const rcon = new Rcon({ address: '127.0.0.1', password: 'secret', port: 28960 });
 *
 *   const status = await rcon.send('status');          // Promise API
 *   rcon.send('status', (err, response) => { ... });    // callback API
 *   await rcon.send('say hi', { awaitResponse: false }); // fire-and-forget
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

    /** @type {((err: Error|null, result?: string) => void)|null} Settler for the in-flight command */
    #activeSettle;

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

        // ── Input validation (validate BEFORE creating any socket) ─────────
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

        // ── Freeze config — never mutate the caller's object ───────────────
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

        this.#socket       = null;
        this.#queue        = [];
        this.#processing   = false;
        this.#closed       = false;
        this.#activeSettle = null;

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
     *   const response = await rcon.send('status', { timeout: 3000, signal });
     *
     * **Callback mode** (error-first, Node convention):
     *   rcon.send('status', (err, response) => { ... });
     *   rcon.send('status', (err, response) => { ... }, 3000);
     *
     * **Fire-and-forget** (skip response waiting):
     *   await rcon.send('say hello', { awaitResponse: false });
     *
     * @param   {string}          command             — RCON command to execute
     * @param   {Function|Object} [callbackOrOptions] — Callback or per-command options
     * @param   {number}          [timeout]           — Override timeout (callback mode only)
     * @returns {Promise<string>|void}
     */
    send(command, callbackOrOptions, timeout) {
        // ── Validate early — surface errors synchronously where possible ─
        try {
            this.#validateCommand(command);
            this.#assertOpen();
        } catch (err) {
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
            this.#dispatch(command, opts)
                .then(response => callback(null, response))
                .catch(err => callback(err, null));
            return;
        }

        // ── Promise mode ───────────────────────────────────────────────
        return this.#dispatch(command, callbackOrOptions || {});
    }

    /**
     * Alias for send() — matches the API naming used by gorcon and similar clients.
     * @param   {string} command
     * @param   {Object} [options]
     * @returns {Promise<string>}
     */
    execute(command, options) {
        return this.send(command, options);
    }

    /**
     * Send an RCON command without waiting for a response.
     *
     * Uses a disposable one-shot UDP socket (not the persistent one) so it
     * doesn't interfere with the command queue or fragment accumulation.
     * Resolves with '' on successful send, rejects on socket/send error.
     *
     * Useful for fire-and-forget commands like `say`, `tell`, or `fast_restart`
     * where the server response is irrelevant.
     *
     * @param   {string} command — RCON command to fire
     * @returns {Promise<string>} Resolves with '' on success
     */
    async notify(command) {
        this.#validateCommand(command);
        this.#assertOpen();

        const packet = this.#buildPacket(command);
        const socket = dgram.createSocket(this.#config.socketType);

        return new Promise((resolve, reject) => {
            let settled = false;

            const settle = (err) => {
                if (settled) return;
                settled = true;
                try { socket.close(); } catch { /* ignore close errors on one-shot socket */ }
                if (err) reject(err);
                else resolve('');
            };

            socket.on('error', (err) => {
                settle(new RconError(`Socket error: ${err.message}`, 'ESOCKET'));
            });

            socket.send(packet, 0, packet.length, this.#config.port, this.#config.address, (err) => {
                if (err) {
                    settle(new RconError(`Send failed: ${err.message}`, 'ESEND'));
                    return;
                }
                settle(null);
            });
        });
    }

    /**
     * Close the connection and release all resources.
     * Pending queued commands and any in-flight command are rejected with ECLOSED.
     * Idempotent — safe to call multiple times.
     * @returns {Promise<void>}
     */
    async close() {
        if (this.#closed) return;
        this.#closed = true;

        // Reject all queued (not yet in-flight) commands.
        while (this.#queue.length > 0) {
            const entry = this.#queue.shift();
            this.#detachQueueAbort(entry);
            entry.reject(new RconError('Connection closed', 'ECLOSED'));
        }

        // Abort the in-flight command immediately instead of letting it wait out
        // its full timeout and surface a misleading ETIMEOUT.
        if (this.#activeSettle) {
            this.#activeSettle(new RconError('Connection closed', 'ECLOSED'));
        }

        const socket = this.#socket;
        this.#socket = null;

        if (socket) {
            socket.removeAllListeners('message');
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
     * Validate per-command options, then route to notify() (fire-and-forget)
     * or the sequential queue.
     */
    #dispatch(command, options) {
        const signal = options && options.signal;
        if (signal != null &&
            (typeof signal.addEventListener !== 'function' ||
             typeof signal.removeEventListener !== 'function')) {
            return Promise.reject(new RconError('signal must be an AbortSignal', 'EINVAL'));
        }
        if (signal && signal.aborted) {
            return Promise.reject(new RconError('Operation aborted', 'ECANCELED'));
        }
        if (options && options.awaitResponse === false) {
            return this.notify(command);
        }
        return this.#enqueue(command, options);
    }

    /**
     * Add a command to the sequential queue.
     * Returns a Promise that resolves when this specific command completes.
     */
    #enqueue(command, options) {
        return new Promise((resolve, reject) => {
            const entry = { command, options, resolve, reject, onQueueAbort: null };

            // Honor an abort that fires while the command is still waiting in the
            // queue behind a slower one — without this, the signal would only be
            // observed once the command reaches the front and goes in-flight.
            const signal = options && options.signal;
            if (signal) {
                const onAbort = () => {
                    const i = this.#queue.indexOf(entry);
                    if (i !== -1) {
                        this.#queue.splice(i, 1);
                        reject(new RconError('Operation aborted', 'ECANCELED'));
                    }
                };
                entry.onQueueAbort = onAbort;
                signal.addEventListener('abort', onAbort, { once: true });
            }

            this.#queue.push(entry);
            if (!this.#processing) {
                this.#processQueue();
            }
        });
    }

    /**
     * Detach the enqueue-time abort listener once a command leaves the queue
     * (either to go in-flight, where #sendOnce takes over the signal, or because
     * the connection closed). Prevents a leaked listener and double-handling.
     */
    #detachQueueAbort(entry) {
        if (entry.onQueueAbort && entry.options && entry.options.signal) {
            entry.options.signal.removeEventListener('abort', entry.onQueueAbort);
            entry.onQueueAbort = null;
        }
    }

    /**
     * Process enqueued commands one at a time.
     * Q3 RCON has no packet IDs — serialization is the only way to reliably
     * associate responses with commands.
     */
    async #processQueue() {
        if (this.#processing) return;
        this.#processing = true;

        while (this.#queue.length > 0) {
            const entry = this.#queue.shift();
            const { command, options, resolve, reject } = entry;

            // From here on #sendOnce owns the signal, so drop the queue-time listener.
            this.#detachQueueAbort(entry);

            // Conditions may have changed while this command sat in the queue.
            if (this.#closed) {
                reject(new RconError('Connection closed', 'ECLOSED'));
                continue;
            }
            if (options && options.signal && options.signal.aborted) {
                reject(new RconError('Operation aborted', 'ECANCELED'));
                continue;
            }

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
     * Send a command with automatic retry on timeout.
     * Mirrors B3 Bot's maxRetries + inter-retry delay pattern. Terminal errors
     * (closed connection, aborted request) are never retried.
     */
    async #sendWithRetry(command, options = {}) {
        const maxRetries = options.maxRetries ?? this.#config.maxRetries;
        let lastError;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                return await this.#sendOnce(command, options);
            } catch (err) {
                lastError = err;
                if (err.code === 'ECLOSED' || err.code === 'ECANCELED') {
                    break; // can't succeed — stop immediately
                }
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
     * Dual-timeout design:
     *   timeout         — max time waiting for the FIRST response packet
     *   fragmentTimeout — max silence between consecutive fragments
     *                     (reset on every incoming packet)
     *
     * This mirrors B3 Bot's select.select() loop in Node's event model.
     */
    #sendOnce(command, options = {}) {
        return new Promise((resolve, reject) => {
            if (this.#closed) {
                return reject(new RconError('Connection is closed', 'ECLOSED'));
            }

            const signal = options.signal;
            if (signal && signal.aborted) {
                return reject(new RconError('Operation aborted', 'ECANCELED'));
            }

            const timeout         = options.timeout         ?? this.#config.timeout;
            const fragmentTimeout = options.fragmentTimeout ?? this.#config.fragmentTimeout;
            const socket          = this.#ensureSocket();
            const packet          = this.#buildPacket(command);

            let responseBuffer = '';
            let connectTimer   = null;
            let fragmentTimer  = null;
            let settled        = false;

            const onAbort = () => settle(new RconError('Operation aborted', 'ECANCELED'));

            // ── Cleanup helper — remove listeners & timers ──────────────
            const cleanup = () => {
                clearTimeout(connectTimer);
                clearTimeout(fragmentTimer);
                socket.removeListener('message', onMessage);
                if (signal) signal.removeEventListener('abort', onAbort);
                this.#activeSettle = null;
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

            // Let close() abort this command promptly with ECLOSED.
            this.#activeSettle = settle;

            // ── Fragment handler ────────────────────────────────────────
            const onMessage = (message) => {
                clearTimeout(connectTimer);
                clearTimeout(fragmentTimer);

                responseBuffer += this.#parseFragment(message);

                // Wait for additional fragments (reset on every packet).
                fragmentTimer = setTimeout(() => {
                    settle(null, responseBuffer);
                }, fragmentTimeout);
            };

            socket.on('message', onMessage);

            if (signal) signal.addEventListener('abort', onAbort, { once: true });

            // ── Connect timeout — no response at all ────────────────────
            connectTimer = setTimeout(() => {
                settle(new RconError(`No response within ${timeout}ms`, 'ETIMEOUT'));
            }, timeout);

            // ── Send the UDP packet (no throw in callback) ──────────────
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
     * Lazily create or return the persistent UDP socket, registering the
     * socket-level error handler on first creation.
     */
    #ensureSocket() {
        if (this.#socket) return this.#socket;

        this.#socket = dgram.createSocket(this.#config.socketType);

        this.#socket.on('error', (err) => {
            this.#debug(`Socket error: ${err.message}`);
            // Only emit 'error' if a listener is attached. An unhandled 'error'
            // event on an EventEmitter throws and would crash the host process —
            // unacceptable for a long-running server that forgot to subscribe.
            if (this.listenerCount('error') > 0) {
                this.emit('error', new RconError(`Socket error: ${err.message}`, 'ESOCKET'));
            }
        });

        // Don't let an idle socket keep the process alive if close() is forgotten.
        this.#socket.unref();

        return this.#socket;
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Packet Building & Parsing
    // ════════════════════════════════════════════════════════════════════

    /**
     * Validate command argument.
     */
    #validateCommand(command) {
        if (typeof command !== 'string' || command.length === 0) {
            throw new RconError('Command must be a non-empty string', 'EINVAL');
        }
    }

    /**
     * Assert the connection has not been closed.
     */
    #assertOpen() {
        if (this.#closed) {
            throw new RconError('Connection is closed', 'ECLOSED');
        }
    }

    /**
     * Build a Q3 OOB RCON packet.
     * Format:  0xFF×4 + "rcon <password> <command>\n"
     *
     * Buffer.from() with Latin-1 gives a correct byte length even for extended
     * characters; Buffer.alloc() (not allocUnsafe) zero-fills so no stale heap
     * memory can leak into the packet alongside the password.
     */
    #buildPacket(command) {
        const content = `rcon ${this.#config.password} ${command}\n`;
        const payload = Buffer.from(content, WIRE_ENCODING);
        const packet  = Buffer.alloc(4 + payload.length);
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
     * Each fragment is a complete UDP datagram, so the header is always intact.
     */
    #parseFragment(message) {
        if (message.length < 4) return '';

        // Verify OOB magic header.
        if (message[0] !== 0xFF || message[1] !== 0xFF ||
            message[2] !== 0xFF || message[3] !== 0xFF) {
            this.#debug('Received packet without valid OOB magic header');
            return '';
        }

        // Strip the "print\n" response type when present (standard RCON reply).
        if (message.length >= RESPONSE_HEADER_LEN) {
            const typeStr = message.toString(WIRE_ENCODING, 4, RESPONSE_HEADER_LEN);
            if (typeStr === RESPONSE_TYPE) {
                return message.toString(WIRE_ENCODING, RESPONSE_HEADER_LEN);
            }
        }

        // Fallback: strip only the magic bytes (non-standard response types,
        // e.g. getstatus → "statusResponse\n").
        return message.toString(WIRE_ENCODING, 4);
    }

    // ════════════════════════════════════════════════════════════════════
    //  Internal — Debug Logging
    // ════════════════════════════════════════════════════════════════════

    /**
     * Conditional debug logger — NEVER logs the password.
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
