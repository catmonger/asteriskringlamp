/**
 * Incoming Call Action Handler
 * 
 * Implements the OpenAction event handlers for the Asterisk Call Indicator.
 * Manages per-instance flashing animation, caller ID display, and state transitions.
 */

import { parsePattern, extractCallerId } from '../call-state/extension-matcher.js';

/**
 * State indices matching the manifest definition:
 * 0 = Idle
 * 1 = RingA (first flashing frame)
 * 2 = RingB (second flashing frame)
 * 3 = Talking
 */
const STATE_IDLE = 0;
const STATE_RING_A = 1;
const STATE_RING_B = 2;
const STATE_TALKING = 3;

/**
 * Incoming Call Action handler.
 * Each instance gets its own set of these handlers via registerAction.
 */
class IncomingCallAction {
  constructor() {
    /** @type {Map<string, { intervalId: Timer, settings: Object, watchPattern: string }>} - context → flash state */
    this._flashStates = new Map();
  }

  /**
   * Called when the action appears on a button.
   * @param {Object} ctx - Event context
   * @param {string} ctx.context - Unique instance context
   * @param {Object} ctx.payload - Contains settings, coordinates, state
   * @param {Object} deps - Dependencies
   * @param {Object} deps.pool - ConnectionPool instance
   * @param {Object} deps.tracker - CallStateTracker instance
   * @param {Object} deps.client - OpenActionClient instance
   */
  willAppear(ctx, deps) {
    const { context, payload } = ctx;
    const { pool, tracker, client } = deps;

    const settings = payload.settings || {};
    const {
      amiHost = '',
      amiPort = 5038,
      amiUseTls = false,
      amiUsername = '',
      amiSecret = '',
      watchPattern = '',
      flashIntervalMs = 500,
    } = settings;

    if (!watchPattern || !amiHost) {
      // Not configured yet - show idle state
      console.log(`[IncomingCall] ${context}: Not configured (no watch pattern or AMI host)`);
      client.setState(context, STATE_IDLE);
      return;
    }

    // Get or create AMI client from pool
    const amiClient = pool.getOrCreate({
      host: amiHost,
      port: Number(amiPort),
      tls: !!amiUseTls,
      username: amiUsername,
      secret: amiSecret,
    });

    // Subscribe to call state tracker (registers the pattern matcher)
    const unsubscribe = tracker.subscribe(watchPattern, null);

    // Wire the AMI client to the tracker (reference-counted — safe to call multiple times)
    const unregisterAmi = tracker.registerAmiClient(amiClient);

    // Store flash state
    this._flashStates.set(context, {
      intervalId: null,
      settings,
      watchPattern,
      unsubscribe,
      unregisterAmi,
    });

    // Check current state immediately (in case we're already ringing)
    const currentState = tracker.getState(watchPattern);
    const callerInfo = tracker.getCallerInfo(watchPattern);

    console.log(
      `[IncomingCall] ${context}: willAppear - current state: ${currentState}, caller: ${callerInfo?.callerIdNum || 'none'}`
    );

    this._handleStateChange(context, currentState, { callerInfo }, flashIntervalMs, client);

    // Also listen for future state changes from the tracker
    const stateChangedHandler = (changeEvent) => {
      if (changeEvent.watchKey === watchPattern) {
        this._handleStateChange(
          context,
          changeEvent.state,
          { callerInfo: changeEvent.callerId },
          flashIntervalMs,
          client
        );
      }
    };

    tracker.on('stateChanged', stateChangedHandler);

    // Store the listener for cleanup
    this._flashStates.get(context).stateChangedListener = stateChangedHandler;
  }

  /**
   * Called when the action disappears from view.
   * @param {Object} ctx - Event context
   * @param {string} ctx.context - Unique instance context
   * @param {Object} ctx.payload - Contains settings, coordinates
   * @param {Object} deps - Dependencies
   */
  willDisappear(ctx, deps) {
    const { context } = ctx;

    // Stop flash timer
    const flashState = this._flashStates.get(context);
    if (flashState) {
      if (flashState.intervalId) {
        clearInterval(flashState.intervalId);
        flashState.intervalId = null;
      }

      // Unsubscribe from tracker
      if (flashState.unsubscribe) {
        flashState.unsubscribe();
      }

      // Release AMI client reference
      if (flashState.unregisterAmi) {
        flashState.unregisterAmi();
      }

      // Remove state changed listener
      if (flashState.stateChangedListener && deps.tracker) {
        deps.tracker.off('stateChanged', flashState.stateChangedListener);
      }

      this._flashStates.delete(context);
    }
  }

  /**
   * Called when settings are updated from the property inspector.
   * @param {Object} ctx - Event context
   * @param {string} ctx.context - Unique instance context
   * @param {Object} ctx.payload - Contains new settings
   * @param {Object} deps - Dependencies
   */
  didReceiveSettings(ctx, deps) {
    const { context, payload } = ctx;
    const { tracker, client } = deps;

    const settings = payload.settings || {};
    const { watchPattern, flashIntervalMs = 500 } = settings;

    // If the watch pattern changed, update the subscription
    const flashState = this._flashStates.get(context);
    if (flashState && flashState.watchPattern !== watchPattern) {
      // Unsubscribe from old pattern
      if (flashState.unsubscribe) {
        flashState.unsubscribe();
      }
      if (flashState.stateChangedListener && tracker) {
        tracker.off('stateChanged', flashState.stateChangedListener);
      }

      // Subscribe to new pattern
      const unsubscribe = tracker.subscribe(watchPattern, null);

      const stateChangedHandler = (changeEvent) => {
        if (changeEvent.watchKey === watchPattern) {
          this._handleStateChange(context, changeEvent.state, { callerInfo: changeEvent.callerId }, flashIntervalMs, client);
        }
      };
      tracker.on('stateChanged', stateChangedHandler);

      flashState.watchPattern = watchPattern;
      flashState.settings = settings;
      flashState.unsubscribe = unsubscribe;
      flashState.stateChangedListener = stateChangedHandler;

      // Check current state with new pattern
      const currentState = tracker.getState(watchPattern);
      this._handleStateChange(context, currentState, {}, flashIntervalMs, client);
    } else if (flashState) {
      flashState.settings = settings;
    }
  }

  /**
   * Called when the button is pressed.
   * Stretch goal: answer the call or send to voicemail.
   * @param {Object} ctx - Event context
   * @param {string} ctx.context - Unique instance context
   * @param {Object} ctx.payload - Contains settings, state
   * @param {Object} deps - Dependencies
   */
  keyDown(ctx, deps) {
    const { context, payload } = ctx;
    const { client, tracker } = deps;

    const settings = payload.settings || {};
    const { watchPattern } = settings;

    if (!watchPattern) return;

    const currentState = tracker.getState(watchPattern);

    if (currentState === 'ringing') {
      // Stretch goal: Show "answer" or "reject" options
      // For now, just show a visual hint
      client.showOk(context);
      console.log(`[IncomingCall] ${context}: Button pressed while ringing (answer not yet implemented)`);
    } else if (currentState === 'talking') {
      client.showOk(context);
      console.log(`[IncomingCall] ${context}: Button pressed while talking`);
    } else {
      // Idle - show info
      console.log(`[IncomingCall] ${context}: Button pressed while idle`);
    }
  }

  /**
   * Handle a message from the property inspector.
   * Used for "Test connection" functionality.
   * @param {Object} ctx - Event context
   * @param {string} ctx.context - Unique instance context
   * @param {any} ctx.payload - Contains test request data
   * @param {Object} deps - Dependencies
   */
  sendToPlugin(ctx, deps) {
    const { context, payload } = ctx;

    if (payload?.action === 'testConnection') {
      const { testConnection } = deps;
      if (testConnection) {
        testConnection(payload.credentials)
          .then((result) => {
            // Send result back to property inspector
            const { client } = deps;
            // We need the action UUID - use the registered one
            client.sendToPropertyInspector(
              'org.codeberg.bmonty.asteriskringlamp.incomingcall',
              context,
              { result: 'connectionTestResult', ...result }
            );
          })
          .catch((err) => {
            const { client } = deps;
            client.sendToPropertyInspector(
              'org.codeberg.bmonty.asteriskringlamp.incomingcall',
              context,
              { result: 'connectionTestResult', success: false, error: err.message }
            );
          });
      }
    }
  }

  /**
   * Handle state change from the call state tracker.
   * Starts/stops the flashing animation based on call state.
   * @param {string} context - Instance context
   * @param {string} state - One of 'idle', 'ringing', 'talking'
   * @param {Object} entry - CallStateEntry with caller info
   * @param {number} flashIntervalMs - Flash interval in milliseconds
   * @param {Object} client - OpenActionClient instance
   * @private
   */
  _handleStateChange(context, state, entry, flashIntervalMs, client) {
    const flashState = this._flashStates.get(context);
    let callerInfo = entry?.callerInfo || {};

    switch (state) {
      case 'ringing':
        // Set title with caller ID (applies to all states)
        const callerIdText = this._formatCallerId(
          callerInfo.callerIdName,
          callerInfo.callerIdNum
        );
        if (callerIdText) {
          client.setTitle(context, callerIdText, { state: null });
        }

        // Start flashing between RingA and RingB
        if (flashState) {
          let currentState = STATE_RING_A;
          flashState.intervalId = setInterval(() => {
            currentState = currentState === STATE_RING_A ? STATE_RING_B : STATE_RING_A;
            client.setState(context, currentState);
          }, flashIntervalMs);
        }

        console.log(`[IncomingCall] ${context}: → RINGING (flashing at ${flashIntervalMs}ms)`);
        break;

      case 'talking':
        // Stop flashing, show talking state
        if (flashState?.intervalId) {
          clearInterval(flashState.intervalId);
          flashState.intervalId = null;
        }
        client.setTitle(context, '', { state: null });
        client.setState(context, STATE_TALKING);
        console.log(`[IncomingCall] ${context}: → TALKING`);
        break;

      case 'idle':
      default:
        // Stop flashing, show idle state
        if (flashState?.intervalId) {
          clearInterval(flashState.intervalId);
          flashState.intervalId = null;
        }
        client.setTitle(context, '', { state: null });
        client.setState(context, STATE_IDLE);
        console.log(`[IncomingCall] ${context}: → IDLE`);
        break;
    }
  }

  /**
   * Format caller ID for display.
   * @param {string} name
   * @param {string} number
   * @returns {string}
   * @private
   */
  _formatCallerId(name, number) {
    if (name && name.trim()) {
      return name.trim();
    }
    if (number && number.trim()) {
      return number.trim();
    }
    return 'Incoming Call';
  }
}

export { IncomingCallAction, STATE_IDLE, STATE_RING_A, STATE_RING_B, STATE_TALKING };