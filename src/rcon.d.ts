/// <reference types="node" />

import { EventEmitter } from 'node:events';
import { RconError, RconErrorCode } from './errors';

export = Rcon;

/**
 * Quake 3 / Call of Duty RCON client.
 *
 * Promise- and callback-based, with a sequential command queue, multi-fragment
 * response accumulation, automatic retries, and 8-bit (Latin-1) clean parsing.
 */
declare class Rcon extends EventEmitter {
    constructor(options: Rcon.RconOptions);

    /** Send a command and await the server's response (Promise mode). */
    send(command: string): Promise<string>;
    send(command: string, options: Rcon.SendOptions): Promise<string>;
    /** Send a command using the error-first callback convention. */
    send(command: string, callback: Rcon.SendCallback, timeout?: number): void;

    /** Alias for {@link Rcon.send} (Promise mode). */
    execute(command: string, options?: Rcon.SendOptions): Promise<string>;

    /**
     * Fire-and-forget: send a command on a disposable socket without waiting for
     * a response. Resolves with `''` once the datagram has been sent.
     */
    notify(command: string): Promise<string>;

    /** Close the socket; rejects all pending and in-flight commands with ECLOSED. */
    close(): Promise<void>;

    addListener<E extends keyof Rcon.RconEvents>(event: E, listener: (...args: Rcon.RconEvents[E]) => void): this;
    on<E extends keyof Rcon.RconEvents>(event: E, listener: (...args: Rcon.RconEvents[E]) => void): this;
    once<E extends keyof Rcon.RconEvents>(event: E, listener: (...args: Rcon.RconEvents[E]) => void): this;
    off<E extends keyof Rcon.RconEvents>(event: E, listener: (...args: Rcon.RconEvents[E]) => void): this;
    removeListener<E extends keyof Rcon.RconEvents>(event: E, listener: (...args: Rcon.RconEvents[E]) => void): this;
    emit<E extends keyof Rcon.RconEvents>(event: E, ...args: Rcon.RconEvents[E]): boolean;
}

declare namespace Rcon {
    /** Connection configuration passed to the {@link Rcon} constructor. */
    export interface RconOptions {
        /** Server IP or hostname. */
        address: string;
        /** RCON password. */
        password: string;
        /** Server port. @default 27960 */
        port?: number;
        /** Max ms to wait for the first response packet. @default 1500 */
        timeout?: number;
        /** Max ms of silence between fragments before the reply is considered complete. @default 250 */
        fragmentTimeout?: number;
        /** Automatic retries on timeout. @default 2 */
        maxRetries?: number;
        /** Enable debug logging (never logs the password). @default false */
        debug?: boolean;
        /** Use UDP6 instead of UDP4. @default false */
        ipv6?: boolean;
    }

    /** Per-command overrides for {@link Rcon.send} / {@link Rcon.execute}. */
    export interface SendOptions {
        /** Override the instance timeout for this command. */
        timeout?: number;
        /** Override the instance fragment timeout for this command. */
        fragmentTimeout?: number;
        /** Override the instance retry count for this command. */
        maxRetries?: number;
        /** When `false`, send without waiting for a response (routes through {@link Rcon.notify}). */
        awaitResponse?: boolean;
        /** Abort the command; rejects with an `ECANCELED` {@link RconError}. */
        signal?: AbortSignal;
    }

    /** Error-first callback used by the callback form of {@link Rcon.send}. */
    export type SendCallback = (err: RconError | null, response: string | null) => void;

    /** Events emitted by an {@link Rcon} instance. */
    export interface RconEvents {
        /** A command completed; payload is the response body and the originating command. */
        response: [response: string, command: string];
        /** A socket-level error occurred (only emitted when a listener is attached). */
        error: [error: RconError];
        /** The connection has been closed. */
        close: [];
    }

    // RconError / RconErrorCode are owned by ./errors (the runtime module that
    // defines the class) and re-exported here so both the main entry and the
    // './errors' subpath expose one identical type.
    export { Rcon, RconError, RconErrorCode };
}
