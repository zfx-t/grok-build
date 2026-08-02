/**
 * Client identity for Grok Build Web.
 *
 * MUST stay "grok-build-web". Never use "grok-web" — that maps to
 * ClientType::GrokWeb (cloud product) on the host agent.
 *
 * Locked against agent-client-protocol 0.10.x wire + design KD for
 * clientIdentifier / folderTrust capability placement.
 */

export const CLIENT_IDENTIFIER = "grok-build-web" as const;

export const CLIENT_INFO = {
  name: CLIENT_IDENTIFIER,
  version: "0.1.0",
  title: "Grok Build Web",
} as const;

/** ACP protocol version (numeric V1). Strings deserialize as V0 and are rejected. */
export const PROTOCOL_VERSION = 1 as const;
