import {createHash} from "node:crypto";
import {bridgeDiscoveryIdentity} from "@cobblr/platform-contract/bridge-discovery";
import { platform } from "@cobblr/platform-contract";
export function publicBridgeConfig(value: Record<string, unknown>) {
  return { driver: typeof value.driver === "string" ? value.driver : null, bridge: typeof value.bridge === "string" ? value.bridge : null };
}
export async function readBridgeConfig(orgId: string, connectionId: string) {
  const row = await platform().devices.connections().getInternal(orgId, connectionId);
  const credentials = row?.credentials_enc ? await platform().integrations.decryptCredentials(orgId, row.credentials_enc) : {};
  const config=(credentials.edge || {}) as Record<string,unknown>;
  const identity=bridgeDiscoveryIdentity(config);
  return {...publicBridgeConfig(config),...(identity?{discovery_key:createHash("sha256").update(identity).digest("hex")}: {})};
}

/** Whether a connection is only a bridge machine's address: nothing stored on it
 *  but the driver, bridge, host, port and profile. What digifab:add-connection
 *  makes, and the only kind its Undo removes. */
export async function isPlainBridgeConnection(orgId: string, row: { type: string; credentials_enc?: string | null }): Promise<boolean> {
  if (row.type !== "edge_adapter") return false;
  const credentials = row.credentials_enc ? await platform().integrations.decryptCredentials(orgId, row.credentials_enc) : {};
  const edge = (credentials.edge ?? {}) as Record<string, unknown>;
  return Object.keys(credentials).every((k) => k === "edge") && Object.keys(edge).every((k) => ["driver", "bridge", "host", "port", "profile"].includes(k));
}
