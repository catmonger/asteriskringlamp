/**
 * Connection Pool
 * 
 * Manages shared AMI connections keyed by (host, port, tls, username).
 * Multiple action instances targeting the same PBX share one connection.
 */

import AmiClient from './ami-client.js';

class ConnectionPool {
  constructor() {
    /** @type {Map<string, AmiClient>} */
    this._pool = new Map();
  }

  /**
   * Generate a pool key from connection config.
   * @param {Object} config
   * @returns {string}
   * @private
   */
  _key(config) {
    return `${config.tls ? 'tls:' : ''}${config.host}:${config.port}:${config.username}`;
  }

  /**
   * Get or create an AMI connection for the given config.
   * @param {Object} config
   * @param {string} config.host
   * @param {number} [config.port]
   * @param {boolean} [config.tls]
   * @param {string} config.username
   * @param {string} config.secret
   * @param {string} [config.eventMask]
   * @returns {AmiClient}
   */
  getOrCreate(config) {
    const key = this._key(config);

    if (this._pool.has(key)) {
      const client = this._pool.get(key);

      // If the existing client is no longer connected, reconnect it
      if (!client.isConnected) {
        // The client manages its own reconnection, so just return it
      }

      return client;
    }

    const client = new AmiClient(config);

    client.on('connected', () => {
      console.log(`[ConnectionPool] Connected to AMI: ${key}`);
    });

    client.on('disconnected', () => {
      console.log(`[ConnectionPool] Disconnected from AMI: ${key}`);
    });

    client.on('error', (err) => {
      console.error(`[ConnectionPool] AMI error (${key}):`, err.message);
    });

    client.on('ami-event', (frame) => {
      // Forward AMI events to all listeners
    });

    this._pool.set(key, client);

    // Start connecting (non-blocking)
    client.connect().catch((err) => {
      console.error(`[ConnectionPool] Failed to connect to AMI (${key}):`, err.message);
    });

    return client;
  }

  /**
   * Disconnect and remove a specific connection.
   * @param {Object} config
   * @returns {Promise<void>}
   */
  async release(config) {
    const key = this._key(config);
    const client = this._pool.get(key);

    if (client) {
      await client.disconnect();
      this._pool.delete(key);
    }
  }

  /**
   * Disconnect all connections.
   * @returns {Promise<void>}
   */
  async disconnectAll() {
    const promises = [];

    for (const [key, client] of this._pool) {
      promises.push(
        client.disconnect().catch(() => {
          console.warn(`[ConnectionPool] Failed to disconnect: ${key}`);
        })
      );
    }

    await Promise.all(promises);
    this._pool.clear();
  }

  /**
   * Get the number of active connections.
   * @returns {number}
   */
  get size() {
    return this._pool.size;
  }

  /**
   * Get all connections' status.
   * @returns {Array<{key: string, connected: boolean, loggedIn: boolean}>}
   */
  getStatus() {
    const status = [];

    for (const [key, client] of this._pool) {
      status.push({
        key,
        connected: client.isConnected,
        loggedIn: client.isLoggedIn,
      });
    }

    return status;
  }
}

export { ConnectionPool };