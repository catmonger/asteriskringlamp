/**
 * Asterisk Call Indicator - OpenAction Plugin Entry Point
 * 
 * This is the main entry point for the OpenAction plugin.
 * It initializes the connection pool, call state tracker, and registers
 * the incoming call action handler.
 * 
 * OpenDeck launches this process with command-line arguments:
 *   -port <port> -pluginUUID <uuid> -registerEvent <event> -info <info>
 */

import { ConnectionPool } from './ami/connection-pool.js';
import { CallStateTracker } from './call-state/call-state-tracker.js';
import { IncomingCallAction } from './actions/incoming-call-action.js';
import AmiClient from './ami/ami-client.js';
import { OpenActionClient } from './openaction-client.js';

// Plugin constants
const PLUGIN_UUID = 'org.codeberg.bmonty.asteriskringlamp';
const ACTION_UUID = 'org.codeberg.bmonty.asteriskringlamp.incomingcall';

// Global shared state
const connectionPool = new ConnectionPool();
const callStateTracker = new CallStateTracker();
const incomingCallAction = new IncomingCallAction();

/**
 * Main entry point.
 */
async function main() {
  console.log('[AsteriskIndicator] Starting plugin...');
  console.log('[AsteriskIndicator] Plugin UUID:', PLUGIN_UUID);

  // Create the OpenAction client
  const client = new OpenActionClient(process.argv);

  // Register the incoming call action
  client.registerAction(
    ACTION_UUID,
    incomingCallAction,
    {
      pool: connectionPool,
      tracker: callStateTracker,
      client,
      testConnection: async (credentials) => {
        return AmiClient.testConnection(credentials);
      },
    }
  );

  // Start the OpenAction event loop
  try {
    await client.run();
    console.log('[AsteriskIndicator] Plugin running...');
  } catch (err) {
    console.error('[AsteriskIndicator] Failed to start:', err);
    process.exit(1);
  }

  // Handle graceful shutdown
  process.on('SIGINT', () => {
    console.log('[AsteriskIndicator] Shutting down (SIGINT)...');
    cleanup();
    process.exit(0);
  });

  process.on('SIGTERM', () => {
    console.log('[AsteriskIndicator] Shutting down (SIGTERM)...');
    cleanup();
    process.exit(0);
  });

  process.on('uncaughtException', (err) => {
    console.error('[AsteriskIndicator] Uncaught exception:', err);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[AsteriskIndicator] Unhandled rejection:', reason);
  });
}

/**
 * Clean up resources on shutdown.
 */
function cleanup() {
  console.log('[AsteriskIndicator] Cleaning up...');
  
  // Clear all tracker subscriptions
  callStateTracker.destroy();
  
  // Disconnect all AMI connections
  connectionPool.disconnectAll().catch(() => {
    // Ignore errors during cleanup
  });
}

// Run the plugin
main().catch((err) => {
  console.error('[AsteriskIndicator] Fatal error:', err);
  process.exit(1);
});