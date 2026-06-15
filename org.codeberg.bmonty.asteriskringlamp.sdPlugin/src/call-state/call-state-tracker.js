/**
 * Call State Tracker
 * 
 * Maintains per-extension call state derived from raw AMI events.
 * Correlates AMI events (DialBegin, Newstate, DialEnd, Hangup, etc.)
 * into a simple state machine: idle → ringing → talking → idle.
 */

import EventEmitter from 'events';
import {
  createCompositeMatcher,
  extractCallerId,
} from './extension-matcher.js';

/**
 * Call states.
 */
const CallState = {
  IDLE: 'idle',
  RINGING: 'ringing',
  TALKING: 'talking',
};

/**
 * Debounce grace period in ms before reverting to idle.
 * Prevents flickering when DialEnd/Hangup events race.
 */
const DEBOUNCE_GRACE_MS = 500;

/**
 * Per-extension call state entry.
 */
class CallStateEntry {
  /**
   * @param {string} watchKey
   * @param {string} state - One of CallState values
   * @param {string} linkedId - AMI UniqueID or Linkedid for correlation
   * @param {Object} callerInfo - { callerIdNum, callerIdName }
   */
  constructor(watchKey, state = CallState.IDLE, linkedId = '', callerInfo = null) {
    this.watchKey = watchKey;
    this.state = state;
    this.linkedId = linkedId;
    this.callerInfo = callerInfo || { callerIdNum: '', callerIdName: '' };
    this._debounceTimer = null;
  }

  /**
   * Clear any pending debounce timer.
   */
  clearDebounce() {
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
  }

  /**
   * Schedule a state transition with debounce.
   * @param {string} newState
   * @param {Object} [callerInfo]
   */
  scheduleTransition(newState, callerInfo) {
    this.clearDebounce();

    this._debounceTimer = setTimeout(() => {
      this.state = newState;
      if (callerInfo) {
        this.callerInfo = callerInfo;
      }
      this._debounceTimer = null;
    }, DEBOUNCE_GRACE_MS);

    this._debounceTimer.unref();
  }
}

class CallStateTracker extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, CallStateEntry>} - watchKey → entry */
    this._entries = new Map();
    /** @type {Map<string, Function>} - watchKey → matcher function */
    this._matchers = new Map();
    /** @type {Map<string, Function>} - watchKey → unsubscribe function */
    this._amiListeners = new Map();
    /** @type {Map<AmiClient, {listener: Function, refCount: number}>} */
    this._registeredClients = new Map();
  }

  /**
   * Subscribe to AMI events for a given watch pattern.
   * When a matching event occurs, the callback is invoked with the new state.
   * 
   * @param {string} watchPattern - Comma-separated extension/queue patterns
   * @param {(state: string, entry: CallStateEntry) => void} callback
   * @returns {Function} Unsubscribe function
   */
  subscribe(watchPattern, callback) {
    const matcher = createCompositeMatcher(watchPattern);
    this._matchers.set(watchPattern, matcher);

    const listener = (amiEvent) => {
      this._processAmiEvent(amiEvent, watchPattern, callback);
    };

    // Store the listener reference for cleanup
    this._amiListeners.set(watchPattern, listener);

    return () => {
      this.unsubscribe(watchPattern, callback);
    };
  }

  /**
   * Unsubscribe from a watch pattern.
   * @param {string} watchPattern
   * @param {Function} [callback] - If provided, only remove that specific listener
   */
  unsubscribe(watchPattern, callback) {
    if (callback) {
      const listener = this._amiListeners.get(watchPattern);
      // We can't remove specific listeners from AmiClient, so we remove all
      // For a more sophisticated implementation, we'd use a listener registry
    }
    
    this._matchers.delete(watchPattern);
    this._amiListeners.delete(watchPattern);
  }

  /**
   * Register an AMI client to receive events.
   * Reference-counted so multiple action instances sharing the same client
   * don't add duplicate listeners.
   * @param {import('../ami/ami-client.js').default} amiClient
   * @returns {Function} Cleanup function — call once per registerAmiClient call.
   */
  registerAmiClient(amiClient) {
    if (this._registeredClients.has(amiClient)) {
      const entry = this._registeredClients.get(amiClient);
      entry.refCount++;
      return () => this._releaseAmiClient(amiClient);
    }

    const listener = (frame) => {
      this._processAmiEvent(frame, null, null);
    };

    amiClient.on('ami-event', listener);
    this._registeredClients.set(amiClient, { listener, refCount: 1 });

    return () => this._releaseAmiClient(amiClient);
  }

  /**
   * @param {import('../ami/ami-client.js').default} amiClient
   * @private
   */
  _releaseAmiClient(amiClient) {
    const entry = this._registeredClients.get(amiClient);
    if (!entry) return;

    entry.refCount--;
    if (entry.refCount <= 0) {
      amiClient.off('ami-event', entry.listener);
      this._registeredClients.delete(amiClient);
    }
  }

  /**
   * Process a raw AMI event and update relevant call state entries.
   * @param {Record<string, string>} frame
   * @param {string | null} forceWatchPattern - If set, only process this pattern
   * @param {Function | null} forceCallback
   * @private
   */
  _processAmiEvent(frame, forceWatchPattern, forceCallback) {
    const event = frame.Event;
    if (!event) return;

    // Only process events that affect call state
    if (!['DialBegin', 'DialEnd', 'Newstate', 'Newchannel', 'BridgeEnter', 'Hangup'].includes(event)) {
      return;
    }

    // Debug: log all events we receive
    // console.log('[CallStateTracker] AMI event:', event, frame);

    // If a specific watch pattern is forced, just process it
    if (forceWatchPattern && forceCallback) {
      this._processEventForPattern(frame, forceWatchPattern, forceCallback);
      return;
    }

    // Otherwise, check all registered patterns
    for (const [watchPattern, matcher] of this._matchers) {
      try {
        if (matcher(frame)) {
          this._processEventForPattern(frame, watchPattern, null);
        }
      } catch (err) {
        console.error(`[CallStateTracker] Error matching pattern "${watchPattern}":`, err);
      }
    }
  }

  /**
   * Process an AMI event for a specific watch pattern.
   * @param {Record<string, string>} frame
   * @param {string} watchPattern
   * @param {Function | null} callback
   * @private
   */
  _processEventForPattern(frame, watchPattern, callback) {
    const entry = this._getOrCreateEntry(watchPattern);
    const event = frame.Event;

    switch (event) {
      case 'DialBegin':
        this._handleDialBegin(frame, entry, callback);
        break;

      case 'DialEnd':
        this._handleDialEnd(frame, entry, callback);
        break;

      case 'Newstate':
        this._handleNewstate(frame, entry, callback);
        break;

      case 'Newchannel':
        this._handleNewchannel(frame, entry, callback);
        break;

      case 'BridgeEnter':
        this._handleBridgeEnter(frame, entry, callback);
        break;

      case 'Hangup':
        this._handleHangup(frame, entry, callback);
        break;

      default:
        break;
    }
  }

  /**
   * Handle DialBegin event - primary indicator of incoming call.
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleDialBegin(frame, entry, callback) {
    // Only process if we're idle (first DialBegin starts ringing)
    if (entry.state !== CallState.IDLE) return;

    // Check if this DialBegin is for our watched extension
    // DialBegin has DestChannel which is the target
    const destChannel = frame.Dialstring || frame.DestChannel || '';
    if (!destChannel) return;

    entry.state = CallState.RINGING;
    entry.linkedId = frame.Linkedid || frame.Uniqueid || '';

    const callerInfo = extractCallerId(frame);
    if (callerInfo) {
      entry.callerInfo = callerInfo;
    }

    console.log(
      `[CallStateTracker] ${entry.watchKey} → RINGING (caller: ${callerInfo?.callerIdNum || 'unknown'})`
    );

    this._emitStateChange(entry, callback);
  }

  /**
   * Handle DialEnd event - dial attempt finished.
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleDialEnd(frame, entry, callback) {
    if (entry.state === CallState.IDLE) return;

    const dialStatus = (frame.DialStatus || '').toUpperCase();

    if (dialStatus === 'ANSWER') {
      entry.state = CallState.TALKING;
      console.log(`[CallStateTracker] ${entry.watchKey} → TALKING`);
    } else {
      entry.state = CallState.IDLE;
      entry.linkedId = '';
      console.log(`[CallStateTracker] ${entry.watchKey} → IDLE (DialEnd: ${dialStatus})`);
    }

    this._emitStateChange(entry, callback);
  }

  /**
   * Handle Newstate event - channel state changed.
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleNewstate(frame, entry, callback) {
    const stateDesc = (frame.ChannelStateDesc || '').trim();

    // Transition to talking when call goes Up
    if (stateDesc === 'Up' && entry.state === CallState.RINGING) {
      entry.state = CallState.TALKING;
      console.log(`[CallStateTracker] ${entry.watchKey} → TALKING (channel up)`);
      this._emitStateChange(entry, callback);
    }
  }

  /**
   * Handle Newchannel event - new channel created.
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleNewchannel(frame, entry, callback) {
    // Store caller ID from the initial channel creation
    if (entry.state === CallState.IDLE) {
      const callerInfo = extractCallerId(frame);
      if (callerInfo && entry.callerInfo.callerIdNum === '') {
        entry.callerInfo = callerInfo;
      }
    }
  }

  /**
   * Handle BridgeEnter event - channel entered a bridge (talking state).
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleBridgeEnter(frame, entry, callback) {
    if (entry.state === CallState.RINGING) {
      entry.state = CallState.TALKING;
      console.log(`[CallStateTracker] ${entry.watchKey} → TALKING (bridge enter)`);
      this._emitStateChange(entry, callback);
    }
  }

  /**
   * Handle Hangup event - channel torn down.
   * @param {Record<string, string>} frame
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @private
   */
  _handleHangup(frame, entry, callback) {
    if (entry.state === CallState.IDLE) return;

    entry.clearDebounce();
    const prev = entry.state;
    entry.state = CallState.IDLE;
    entry.linkedId = '';

    console.log(`[CallStateTracker] ${entry.watchKey} → IDLE (hangup, was: ${prev})`);
    this._emitStateChange(entry, callback);
  }

  /**
   * Get or create a call state entry for a watch pattern.
   * @param {string} watchKey
   * @returns {CallStateEntry}
   * @private
   */
  _getOrCreateEntry(watchKey) {
    if (!this._entries.has(watchKey)) {
      this._entries.set(
        watchKey,
        new CallStateEntry(watchKey, CallState.IDLE, '', {
          callerIdNum: '',
          callerIdName: '',
        })
      );
    }
    return this._entries.get(watchKey);
  }

  /**
   * Emit a state change event.
   * @param {CallStateEntry} entry
   * @param {Function | null} callback
   * @param {boolean} [suppressCallbackOnNoChange]
   * @private
   */
  _emitStateChange(entry, callback, suppressCallbackOnNoChange = false) {
    const changeEvent = {
      watchKey: entry.watchKey,
      state: entry.state,
      callerId: entry.callerInfo,
      linkedId: entry.linkedId,
    };

    // Emit global event for any subscriber
    this.emit('stateChanged', changeEvent);

    // Call the specific callback if provided
    if (callback && !(suppressCallbackOnNoChange && entry.state === CallState.IDLE)) {
      try {
        callback(entry.state, entry);
      } catch (err) {
        console.error('[CallStateTracker] Error in callback:', err);
      }
    }
  }

  /**
   * Get the current state for a watch pattern.
   * @param {string} watchKey
   * @returns {string} One of CallState values
   */
  getState(watchKey) {
    const entry = this._entries.get(watchKey);
    return entry ? entry.state : CallState.IDLE;
  }

  /**
   * Get caller info for a watch pattern.
   * @param {string} watchKey
   * @returns {{ callerIdNum: string, callerIdName: string } | null}
   */
  getCallerInfo(watchKey) {
    const entry = this._entries.get(watchKey);
    if (!entry || entry.callerInfo.callerIdNum === '') return null;
    return entry.callerInfo;
  }

  /**
   * Get all tracked entries.
   * @returns {CallStateEntry[]}
   */
  getAllEntries() {
    return Array.from(this._entries.values());
  }

  /**
   * Clear all state (for testing/reconnection).
   */
  clearAll() {
    for (const entry of this._entries.values()) {
      entry.clearDebounce();
    }
    this._entries.clear();
    this._matchers.clear();
    this._amiListeners.clear();
    this._registeredClients.clear();
  }

  /**
   * Clean up resources.
   */
  destroy() {
    this.clearAll();
    this.removeAllListeners();
  }
}

export { CallStateTracker, CallState, CallStateEntry };
export default CallStateTracker;