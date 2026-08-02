/**
 * Pure builder for the locked ACP `initialize` params.
 *
 * Extracted so identity + folder-trust placement can be unit-tested without
 * a WebSocket. Host parser: `parse_interactive_trust_capability` reads
 * `clientCapabilities.meta` (wire: `clientCapabilities._meta`).
 */

import { CLIENT_INFO, CLIENT_IDENTIFIER, PROTOCOL_VERSION } from "./identity";
import type { InitializeParams } from "./types";

/** Build initialize params with grok-build-web identity and interactive trust. */
export function buildInitializeParams(): InitializeParams {
  return {
    protocolVersion: PROTOCOL_VERSION,
    clientInfo: {
      name: CLIENT_INFO.name,
      version: CLIENT_INFO.version,
      title: CLIENT_INFO.title,
    },
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      // ACP wire: `_meta` (schema rename of Rust `meta`).
      // parse_interactive_trust_capability reads clientCapabilities.meta → wire `_meta`.
      _meta: {
        "x.ai/folderTrust": { interactive: true },
      },
    },
    _meta: {
      clientIdentifier: CLIENT_IDENTIFIER,
    },
  };
}
