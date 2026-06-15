/**
 * OpenAction Client (WebSocket)
 * 
 * Thin WebSocket wrapper for OpenAction/OpenDeck plugin communication.
 * Handles registration, event dispatch, and serverbound message sending.
 * 
 * This replaces the Rust `openaction` crate for Node.js plugins.
 * Requires Node.js ≥ 20.
 */

import { WebSocket } from 'ws';
import EventEmitter from 'events';

/**
 * OpenAction WebSocket client.
 */
class OpenActionClient extends EventEmitter {
  /**
   * @param {string[]} args - process.argv
   */
  constructor(args) {
    super();

    // Parse command-line arguments from OpenDeck
    this._port = this._parseArg(args, '-port');
    this._pluginUUID = this._parseArg(args, '-pluginUUID');
    this._registerEvent = this._parseArg(args, '-registerEvent') || 'register';
    this._info = args.includes('-info')
      ? JSON.parse(args[args.indexOf('-info') + 1])
      : {};

    this._ws = null;
    this._connected = false;
    this._actionHandlers = new Map();
    this._instanceContexts = new Map(); // context → settings
  }

  /**
   * Parse a named argument from argv.
   * @param {string[]} args
   * @param {string} name
   * @returns {string|null}
   * @private
   */
  _parseArg(args, name) {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] || '' : null;
  }

  /**
   * Register an action handler.
   * @param {string} uuid - Action UUID (must match manifest)
   * @param {Function} handler - Action class with keyDown, keyUp, willAppear, etc. methods
   * @param {Object} [deps] - Dependency injection (e.g., { pool, tracker })
   */
  registerAction(uuid, handler, deps) {
    this._actionHandlers.set(uuid, { handler, deps });
  }

  /**
   * Start the OpenAction client - connect to OpenDeck and run event loop.
   * @returns {Promise<void>}
   */
  async run() {
    if (!this._port || !this._pluginUUID) {
      throw new Error(
        'Missing required arguments: -port and -pluginUUID are required'
      );
    }

    console.log(`[OpenAction] Connecting to OpenDeck on port ${this._port}`);
    console.log(`[OpenAction] Plugin UUID: ${this._pluginUUID}`);

    const url = `ws://localhost:${this._port}`;

    return new Promise((resolve, reject) => {
      this._ws = new WebSocket(url);

      this._ws.on('open', () => {
        console.log('[OpenAction] Connected to OpenDeck');
        this._connected = true;

        // Send registration message
        const registerMsg = {
          event: this._registerEvent,
          uuid: this._pluginUUID,
        };

        this._ws.send(JSON.stringify(registerMsg));
        console.log(`[OpenAction] Registered with event: ${this._registerEvent}`);

        resolve();
      });

      this._ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          this._handleMessage(msg);
        } catch (err) {
          console.error('[OpenAction] Failed to parse message:', err);
        }
      });

      this._ws.on('error', (err) => {
        console.error('[OpenAction] WebSocket error:', err);
        if (!this._connected) {
          reject(err);
        } else {
          this.emit('error', err);
        }
      });

      this._ws.on('close', () => {
        console.log('[OpenAction] Disconnected from OpenDeck');
        this._connected = false;
        this.emit('disconnected');
      });
    });
  }

  /**
   * Handle an incoming message from OpenDeck.
   * @param {Object} msg
   * @private
   */
  _handleMessage(msg) {
    const event = msg.event;
    if (!event) return;

    // Dispatch to action handlers
    const action = msg.action;
    if (action && this._actionHandlers.has(action)) {
      const { handler, deps } = this._actionHandlers.get(action);

      // Map OpenAction events to handler methods
      const methodMap = {
        willAppear: 'willAppear',
        willDisappear: 'willDisappear',
        keyDown: 'keyDown',
        keyUp: 'keyUp',
        dialRotate: 'dialRotate',
        dialDown: 'dialDown',
        dialUp: 'dialUp',
        sendToPlugin: 'sendToPlugin',
        sendToPropertyInspector: 'sendToPropertyInspector',
        didReceiveSettings: 'didReceiveSettings',
        didReceiveGlobalSettings: 'didReceiveGlobalSettings',
        getSettings: 'getSettings',
        getGlobalSettings: 'getGlobalSettings',
        propertyInspectorDidAppear: 'propertyInspectorDidAppear',
        propertyInspectorDidDisappear: 'propertyInspectorDidDisappear',
        titleParametersDidChange: 'titleParametersDidChange',
        applicationDidLaunch: 'applicationDidLaunch',
        applicationDidTerminate: 'applicationDidTerminate',
        deviceDidConnect: 'deviceDidConnect',
        deviceDidDisconnect: 'deviceDidDisconnect',
        didReceiveDeepLink: 'didReceiveDeepLink',
      };

      const methodName = methodMap[event];
      if (methodName && typeof handler[methodName] === 'function') {
        try {
          handler[methodName].call(handler, {
            context: msg.context,
            device: msg.device,
            payload: msg.payload,
            action,
          }, deps);
        } catch (err) {
          console.error(`[OpenAction] Error in handler.${methodName}:`, err);
        }
      }
    }

    // Also dispatch known non-action events
    const nonActionEvents = [
      'applicationDidLaunch',
      'applicationDidTerminate',
      'deviceDidConnect',
      'deviceDidDisconnect',
      'didReceiveDeepLink',
    ];

    if (nonActionEvents.includes(event)) {
      this.emit(event, msg);
    }
  }

  /**
   * Send a serverbound message to OpenDeck.
   * @param {Object} message
   * @returns {boolean} Whether the message was sent successfully
   * @private
   */
  _send(message) {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
      console.warn('[OpenAction] Cannot send message - not connected');
      return false;
    }

    try {
      this._ws.send(JSON.stringify(message));
      return true;
    } catch (err) {
      console.error('[OpenAction] Failed to send message:', err);
      return false;
    }
  }

  /**
   * Set the title for an action instance.
   * @param {string} context
   * @param {string} title
   * @param {Object} [options]
   * @param {number} [options.target] - 0=both, 1=hardware, 2=software
   * @param {number} [options.state] - State index, or null for all states
   */
  setTitle(context, title, options = {}) {
    return this._send({
      event: 'setTitle',
      context,
      payload: {
        title,
        target: options.target ?? 0,
        state: options.state ?? null,
      },
    });
  }

  /**
   * Set the image for an action instance.
   * @param {string} context
   * @param {string} image - Base64 data URL or plain data URL
   * @param {Object} [options]
   * @param {number} [options.target]
   * @param {number} [options.state]
   */
  setImage(context, image, options = {}) {
    return this._send({
      event: 'setImage',
      context,
      payload: {
        image,
        target: options.target ?? 0,
        state: options.state ?? null,
      },
    });
  }

  /**
   * Set the state for an action instance.
   * @param {string} context
   * @param {number} stateIndex - 0-based state index
   */
  setState(context, stateIndex) {
    return this._send({
      event: 'setState',
      context,
      payload: { state: stateIndex },
    });
  }

  /**
   * Set settings for an instance.
   * @param {string} context
   * @param {any} settings
   */
  setSettings(context, settings) {
    return this._send({
      event: 'setSettings',
      context,
      payload: settings,
    });
  }

  /**
   * Get settings for an instance.
   * @param {string} context
   */
  getSettings(context) {
    return this._send({
      event: 'getSettings',
      context,
    });
  }

  /**
   * Set global settings for the plugin.
   * @param {string} context - Should be the plugin UUID
   * @param {any} settings
   */
  setGlobalSettings(context, settings) {
    return this._send({
      event: 'setGlobalSettings',
      context,
      payload: settings,
    });
  }

  /**
   * Get global settings for the plugin.
   * @param {string} context - Should be the plugin UUID
   */
  getGlobalSettings(context) {
    return this._send({
      event: 'getGlobalSettings',
      context,
    });
  }

  /**
   * Show an alert indicator on an instance.
   * @param {string} context
   */
  showAlert(context) {
    return this._send({
      event: 'showAlert',
      context,
    });
  }

  /**
   * Show an OK indicator on an instance.
   * @param {string} context
   */
  showOk(context) {
    return this._send({
      event: 'showOk',
      context,
    });
  }

  /**
   * Open a URL in the browser.
   * @param {string} url
   */
  openUrl(url) {
    return this._send({
      event: 'openUrl',
      payload: { url },
    });
  }

  /**
   * Log a message (writes to plugin log).
   * @param {string} message
   */
  logMessage(message) {
    return this._send({
      event: 'logMessage',
      payload: { message },
    });
  }

  /**
   * Send a message to the property inspector.
   * @param {string} action
   * @param {string} context
   * @param {any} payload
   */
  sendToPropertyInspector(action, context, payload) {
    return this._send({
      event: 'sendToPropertyInspector',
      action,
      context,
      payload,
    });
  }

  /**
   * Send a message from the property inspector to the plugin.
   * @param {string} action
   * @param {string} context
   * @param {any} payload
   */
  sendFromPropertyInspector(action, context, payload) {
    return this._send({
      event: 'sendToPlugin',
      action,
      context,
      payload,
    });
  }

  /**
   * Check if connected to OpenDeck.
   * @returns {boolean}
   */
  get isConnected() {
    return this._connected && this._ws?.readyState === WebSocket.OPEN;
  }

  /**
   * Get the plugin UUID.
   * @returns {string}
   */
  get pluginUUID() {
    return this._pluginUUID;
  }

  /**
   * Get the info object from registration.
   * @returns {Object}
   */
  getInfo() {
    return this._info;
  }

  /**
   * Disconnect from OpenDeck.
   */
  disconnect() {
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
  }
}

export { OpenActionClient };
export default OpenActionClient;