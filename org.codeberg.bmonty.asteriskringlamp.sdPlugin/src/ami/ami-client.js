/**
 * AMI Client
 * 
 * Manages a persistent TCP (or TLS) connection to Asterisk AMI.
 * Emits normalized events for call state tracking.
 * Implements exponential backoff reconnection.
 */

import net from 'net';
import tls from 'tls';
import EventEmitter from 'events';
import AMIProtocolParser from './ami-protocol.js';

/**
 * AMI event types we care about for call state detection.
 */
const AMI_EVENTS = [
  'Newchannel',
  'Newstate',
  'DialBegin',
  'DialEnd',
  'BridgeEnter',
  'BridgeLeave',
  'Hangup',
  'HangupRequest',
  'PeerStatus',
  'DeviceState',
];

/**
 * AMI event types that indicate a call is being answered.
 */
const ANSWER_STATES = ['Ringing', 'Alert', 'CONSUMEMedia', 'Up'];

/**
 * AMI channel states that mean the extension is actively ringing.
 */
const RINGING_STATES = ['Ring', 'Ringing'];

class AmiClient extends EventEmitter {
  /**
   * @param {Object} config
   * @param {string} config.host - AMI host
   * @param {number} config.port - AMI port (default 5038)
   * @param {boolean} config.tls - Use TLS connection
   * @param {string} config.username - AMI username
   * @param {string} config.secret - AMI secret
   * @param {string} [config.eventMask] - AMI event mask (default "call,dialplan")
   */
  constructor({
    host = '127.0.0.1',
    port = 5038,
    tls = false,
    username = 'oadeck',
    secret = '',
    eventMask = 'call,dialplan',
  }) {
    super();
    this._host = host;
    this._port = port;
    this._tls = tls;
    this._username = username;
    this._secret = secret;
    this._eventMask = eventMask;

    this._socket = null;
    this._parser = new AMIProtocolParser();
    this._connected = false;
    this._loggedIn = false;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._loginActions = new Map(); // actionId -> resolve/reject for login

    this._parser.setOnFrame(this._onFrame.bind(this));

    // Listen for socket errors
    this._onSocketError = this._onError.bind(this);
    this._onSocketClose = this._onClose.bind(this);
    this._onSocketEnd = this._onEnd.bind(this);
    this._onSocketData = this._onData.bind(this);
  }

  /**
   * @returns {boolean} Whether we have a live connection
   */
  get isConnected() {
    return this._connected;
  }

  /**
   * @returns {boolean} Whether we're logged in to Asterisk
   */
  get isLoggedIn() {
    return this._loggedIn;
  }

  /**
   * @returns {string} The host we're connected to
   */
  get host() {
    return this._host;
  }

  /**
   * Connect to Asterisk AMI.
   * @returns {Promise<void>}
   */
  async connect() {
    if (this._connected) {
      return;
    }

    return new Promise((resolve, reject) => {
      try {
        if (this._tls) {
          this._socket = tls.connect(this._port, this._host, {
            rejectUnauthorized: false, // TODO: make configurable
          });
        } else {
          this._socket = net.connect(this._port, this._host);
        }

        this._socket.on('error', this._onSocketError);
        this._socket.on('close', this._onSocketClose);
        this._socket.on('end', this._onSocketEnd);
        this._socket.on('data', this._onSocketData);
        this._socket.on('connect', () => {
          this._connected = true;
          this._reconnectAttempts = 0;
          this.emit('connected');

          // Login after brief delay
          setTimeout(() => {
            this._attemptLogin()
              .then(resolve)
              .catch(reject);
          }, 100);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Disconnect from Asterisk AMI.
   */
  async disconnect() {
    return new Promise((resolve) => {
      clearTimeout(this._reconnectTimer);

      if (this._socket) {
        this._socket.removeAllListeners('connect');
        this._socket.removeAllListeners('error');
        this._socket.removeAllListeners('close');
        this._socket.removeAllListeners('end');
        this._socket.removeAllListeners('data');

        // Send logoff
        if (this._connected && this._loggedIn) {
          this._socket.write(AMIProtocolParser.createLogoffAction());
        }

        this._socket.end(() => {
          this._cleanup();
          this.emit('disconnected');
          resolve();
        });

        // Force destroy after timeout
        setTimeout(() => {
          this._cleanup();
          this.emit('disconnected');
          resolve();
        }, 2000).unref();
      } else {
        this._cleanup();
        resolve();
      }
    });
  }

  /**
   * One-shot login test for property inspector "Test connection" button.
   * @param {{ host: string, port: number, tls: boolean, username: string, secret: string }} credentials
   * @returns {{ success: boolean, error?: string }}
   */
  static async testConnection(credentials) {
    const { host, port, tls: useTls, username, secret } = credentials;
    let socket;

    try {
      if (useTls) {
        socket = tls.connect(port, host, { rejectUnauthorized: false });
      } else {
        socket = net.connect(port, host);
      }

      const result = await new Promise((resolve) => {
        let data = '';
        let timedOut = false;

        const timeout = setTimeout(() => {
          timedOut = true;
          socket.end();
          resolve({ success: false, error: 'Connection timed out' });
        }, 5000);

        const onError = () => {
          clearTimeout(timeout);
          resolve({ success: false, error: 'Connection failed' });
        };

        socket.on('error', onError);
        socket.on('data', (chunk) => {
          if (timedOut) return;
          data += chunk.toString('utf-8');

          // Check for login response
          if (data.includes('Response: Error')) {
            clearTimeout(timeout);
            const resp = data.match(/Response: (.*?)\r\n/);
            const msg = data.match(/Message: (.*?)\r\n/);
            resolve({
              success: false,
              error: msg ? msg[1].trim() : 'Login rejected',
            });
          }

          if (data.includes('Response: Success')) {
            clearTimeout(timeout);
            socket.end();
            resolve({ success: true });
          }
        });

        socket.on('connect', () => {
          socket.write(`Action: Login\r\nUsername: ${username}\r\nSecret: ${secret}\r\n\r\n`);
        });

        socket.on('end', () => {
          clearTimeout(timeout);
          if (!timedOut) {
            resolve({ success: false, error: 'Connection closed unexpectedly' });
          }
        });
      });

      return result;
    } catch (err) {
      return { success: false, error: err.message || 'Connection failed' };
    } finally {
      if (socket) {
        try { socket.end(); } catch (_) {}
      }
    }
  }

  /**
   * Send an arbitrary AMI action.
   * @param {string} actionStr - Raw AMI action string
   * @returns {Promise<{success: boolean, response?: string, message?: string}>}
   */
  sendAction(actionStr) {
    return new Promise((resolve) => {
      if (!this._socket || !this._connected) {
        resolve({ success: false, message: 'Not connected' });
        return;
      }

      // Extract action ID if present
      const actionMatch = actionStr.match(/Action:\s*(\S+)/);
      if (actionMatch) {
        // Wait for response
        const respHandler = (frame) => {
          if (frame.Action && frame.Action === actionMatch[1]) {
            // This isn't how AMI responses work - responses have Action IDs
            // We'll handle responses differently
          }
        };

        this._socket.write(actionStr);
        resolve({ success: true });
      } else {
        this._socket.write(actionStr);
        resolve({ success: true });
      }
    });
  }

  /**
   * Attempt AMI login.
   * @returns {Promise<void>}
   * @private
   */
  async _attemptLogin() {
    if (!this._socket || !this._connected) {
      throw new Error('Not connected');
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this._loggedIn = false;
        reject(new Error('Login timed out'));
      }, 5000);

      // Intercept the next Response frame as the login reply, then restore the handler.
      const originalOnFrame = this._parser._onFrame;
      this._parser._onFrame = (frame) => {
        if (frame.Response !== undefined) {
          this._parser._onFrame = originalOnFrame;
          clearTimeout(timeout);

          if (frame.Response === 'Success') {
            this._loggedIn = true;
            this.emit('login');
            resolve();
          } else {
            this._loggedIn = false;
            reject(new Error(`AMI login error: ${frame.Message || 'Authentication failed'}`));
          }
        } else if (originalOnFrame) {
          originalOnFrame(frame);
        }
      };

      this._socket.write(AMIProtocolParser.createLoginAction(
        this._username,
        this._secret,
        this._eventMask
      ));
    });
  }

  /**
   * Handle incoming AMI frame.
   * @param {Record<string, string>} frame
   * @private
   */
  _onFrame(frame) {
    const event = frame.Event;

    // Handle AMI responses (non-event frames with Response field)
    if (frame.Response !== undefined && event === undefined) {
      // Login response, etc. - handled in _attemptLogin
      return;
    }

    if (!event) return;

    // Only emit events we care about
    if (AMI_EVENTS.includes(event)) {
      this.emit('ami-event', frame);
    }

    // Also emit all events for debugging
    this.emit('event', frame);
  }

  /**
   * Handle TCP socket error.
   * @private
   */
  _onError(err) {
    this._connected = false;
    this.emit('error', err);
  }

  /**
   * Handle TCP socket close.
   * @private
   */
  _onClose() {
    this._connected = false;
    this._loggedIn = false;
    this.emit('disconnected');

    // Reconnect with exponential backoff
    this._scheduleReconnect();
  }

  /**
   * Handle TCP socket end.
   * @private
   */
  _onEnd() {
    this._onClose();
  }

  /**
   * Handle incoming TCP data.
   * @param {Buffer} data
   * @private
   */
  _onData(data) {
    this._parser.write(data);
  }

  /**
   * Clean up resources.
   * @private
   */
  _cleanup() {
    this._connected = false;
    this._loggedIn = false;
    this._socket = null;
    clearTimeout(this._reconnectTimer);
  }

  /**
   * Schedule a reconnection with exponential backoff.
   * @private
   */
  _scheduleReconnect() {
    if (this._reconnectTimer) return; // Already scheduled

    const maxDelay = 30000;
    const minDelay = 1000;
    const delay = Math.min(
      minDelay * Math.pow(2, this._reconnectAttempts),
      maxDelay
    );

    this._reconnectAttempts = Math.min(this._reconnectAttempts + 1, 10);

    console.log(
      `[AMI Client] Reconnecting to ${this._host}:${this._port} in ${delay}ms (attempt ${this._reconnectAttempts})`
    );

    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      try {
        await this.connect();
      } catch (err) {
        // connect will call _onClose again, which will schedule another reconnect
      }
    }, delay);

    this._reconnectTimer.unref();
  }

  /**
   * Get the credentials (without the secret being too visible).
   * @returns {Object}
   */
  getCredentials() {
    return {
      host: this._host,
      port: this._port,
      tls: this._tls,
      username: this._username,
    };
  }
}

export default AmiClient;