/**
 * Extension Matcher
 * 
 * Compiles user-supplied watch patterns into matcher functions.
 * Tests AMI frame fields against compiled patterns to determine
 * if an event is relevant to a watched extension/queue.
 */

/**
 * Parse a watch pattern string into an array of trimmed pattern tokens.
 * @param {string} patternString - Comma-separated pattern string (e.g. "1001, 1002, support-queue")
 * @returns {string[]}
 */
export function parsePattern(patternString) {
  if (!patternString || typeof patternString !== 'string') {
    return [];
  }

  return patternString
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * Create a matcher function from a single pattern token.
 * The matcher checks if a pattern matches any relevant AMI field.
 * 
 * Pattern matching strategy:
 * - If pattern contains a technology prefix (SIP/, PJSIP/, IAX2/), match exactly
 * - Otherwise, match against the extension/endpoint portion (case-insensitive)
 * 
 * @param {string} pattern - Single pattern token (e.g. "1001", "PJSIP/1001", "support-queue")
 * @returns {(frame: Record<string, string>) => boolean}
 */
export function createMatcher(pattern) {
  const lowerPattern = pattern.toLowerCase();
  
  // Check if pattern includes a technology prefix
  const hasTechPrefix = /(pjsip|sip|iax2)\//i.test(pattern);

  /**
   * Check if a single AMI field matches the pattern.
   * @param {string | undefined} fieldValue
   * @returns {boolean}
   */
  function matchField(fieldValue) {
    if (!fieldValue || !fieldValue.length) return false;

    const fieldLower = fieldValue.toLowerCase();

    if (hasTechPrefix) {
      // Exact match for patterns with tech prefix (e.g., "PJSIP/1001")
      return fieldLower === lowerPattern;
    }

    // For extension-only patterns (e.g., "1001"), check if the field
    // ends with the pattern (handles PJSIP/1001-00000a2b, SIP/1001, etc.)
    // Also check for direct match
    if (fieldLower === lowerPattern) return true;
    if (fieldLower.endsWith('/' + lowerPattern)) return true;
    if (fieldLower.endsWith('-' + lowerPattern)) return true;
    if (fieldLower.includes('/' + lowerPattern + '-')) return true;
    
    // For queue patterns without tech prefix, check for context/exact match
    // e.g., "support-queue" matching in DialBegin DestChannel
    if (fieldLower.includes(lowerPattern)) return true;

    return false;
  }

  /**
   * Test an AMI frame against this pattern.
   * @param {Record<string, string>} frame
   * @returns {boolean}
   */
  return function testFrame(frame) {
    // Check Dialstring (from DialBegin)
    const dialstring = frame.Dialstring || frame.DialString || '';
    if (matchField(dialstring)) return true;

    // Check Channel
    if (matchField(frame.Channel)) return true;

    // Check DestChannel (from DialBegin)
    if (matchField(frame.DestChannel)) return true;

    // Check Exten
    if (matchField(frame.Exten)) return true;

    // Check variable part of channel (after tech-prefix)
    const channel = frame.Channel || '';
    const slashIndex = channel.indexOf('/');
    if (slashIndex !== -1) {
      const afterSlash = channel.substring(slashIndex + 1);
      if (matchField(afterSlash)) return true;
    }

    return false;
  };
}

/**
 * Create a composite matcher from a watch pattern string.
 * Multiple patterns are OR'd together (any match = success).
 * 
 * @param {string} watchPattern - Comma-separated pattern string
 * @returns {(frame: Record<string, string>) => boolean}
 */
export function createCompositeMatcher(watchPattern) {
  const tokens = parsePattern(watchPattern);

  if (tokens.length === 0) {
    // Match nothing
    return () => false;
  }

  const matchers = tokens.map(createMatcher);

  return function compositeMatcher(frame) {
    return matchers.some((matcher) => matcher(frame));
  };
}

/**
 * Extract caller ID information from an AMI frame.
 * @param {Record<string, string>} frame
 * @returns {{ callerIdNum: string, callerIdName: string } | null}
 */
export function extractCallerId(frame) {
  const num = frame.CallerIDNum || frame.DestCallerIDNum || '';
  const name = frame.CallerIDName || frame.DestCallerIDName || '';

  if (!num && !name) return null;

  return { callerIdNum: num, callerIdName: name };
}

/**
 * Determine the call direction/type from an AMI frame.
 * @param {Record<string, string>} frame
 * @returns {string} One of "incoming", "outgoing", "internal"
 */
export function determineCallDirection(frame) {
  const context = (frame.Context || frame.Destination || '').toLowerCase();
  const exten = (frame.Exten || '').toLowerCase();

  if (context.includes('from-internal') || exten.includes('internal')) {
    return 'internal';
  }

  if (frame.Event === 'DialBegin' && frame.Direction === 'outgoing') {
    return 'outgoing';
  }

  // Default: treat as incoming if we can't determine
  return 'incoming';
}