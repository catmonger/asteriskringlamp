/**
 * AMI Protocol Parser
 * 
 * Parses Asterisk Manager Interface frames from TCP streams.
 * AMI frames are blocks of "Key: Value\r\n" lines terminated by an empty line.
 */

/**
 * Minimal AMI frame parser.
 * Buffers incoming TCP data, splits on "\r\n\r\n", and turns each block
 * into a plain object { Event, ...key-value pairs }.
 */
class AMIProtocolParser {
  constructor() {
    this._buffer = '';
    this._onFrame = null;
  }

  /**
   * Set the callback for parsed frames.
   * @param {(frame: Record<string, string>) => void} callback
   */
  setOnFrame(callback) {
    this._onFrame = callback;
  }

  /**
   * Feed raw TCP data into the parser.
   * @param {string|Buffer} data
   */
  write(data) {
    if (typeof data === 'string') {
      this._buffer += data;
    } else {
      this._buffer += data.toString('utf-8');
    }

    // Process complete frames
    let splitIndex;
    while ((splitIndex = this._buffer.indexOf('\r\n\r\n')) !== -1) {
      const frameText = this._buffer.substring(0, splitIndex);
      this._buffer = this._buffer.substring(splitIndex + 4); // skip \r\n\r\n
      const frame = this._parseFrame(frameText);
      if (frame && this._onFrame) {
        try {
          this._onFrame(frame);
        } catch (err) {
          console.error('[AMI Protocol] Error in frame callback:', err);
        }
      }
    }
  }

  /**
   * Parse a single AMI frame text block into an object.
   * @param {string} frameText
   * @returns {Record<string, string> | null}
   */
  _parseFrame(frameText) {
    const lines = frameText.split('\r\n');
    const frame = {};

    for (const line of lines) {
      if (line.trim() === '') continue;

      const colonIndex = line.indexOf(':');
      if (colonIndex === -1) continue;

      const key = line.substring(0, colonIndex).trim();
      const value = line.substring(colonIndex + 1).trim();

      // Some AMI fields can span multiple lines (value starts with space)
      if (frame[key] !== undefined) {
        frame[key] += ' ' + value;
      } else {
        frame[key] = value;
      }
    }

    return (frame.Event || frame.Response) ? frame : null;
  }

  /**
   * Create an AMI action string for logging in.
   * @param {string} username
   * @param {string} secret
   * @param {string} [eventMask] e.g. "call,dialplan"
   * @returns {string}
   */
  static createLoginAction(username, secret, eventMask) {
    return `Action: Login\r\nUsername: ${username}\r\nSecret: ${secret}\r\n${eventMask ? `Events: ${eventMask}\r\n` : ''}\r\n`;
  }

  /**
   * Create an AMI action string for logging off.
   * @returns {string}
   */
  static createLogoffAction() {
    return 'Action: Logoff\r\n\r\n';
  }
}

export default AMIProtocolParser;