/**
 * Types for communication protocol between Studio and Daemon
 */

export type InstanceClassName =
  | "Script"
  | "LocalScript"
  | "ModuleScript"
  | "Folder"
  | "Model"
  | "Part"
  | "MeshPart"
  | "Tool"
  | "Configuration"
  | string; // Allow any Roblox class

/**
 * Represents a single instance in the DataModel
 */
export interface InstanceData {
  guid: string;
  className: InstanceClassName;
  name: string;
  path: string[]; // ["ReplicatedStorage", "Modules", "Foo"]
  parentGuid?: string | null; // parent instance GUID
  source?: string; // Only present for Script/LocalScript/ModuleScript
  runContext?: string; // Only present for Scripts with RunContext "Plugin"
  filePath?: string; // Absolute path of the script file this instance was built from
  properties?: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  tags?: string[];
}

export interface SnapshotRequestOptions {
  includeProperties?: boolean;
  scriptsAndDescendantsOnly?: boolean;
}

/**
 * Messages from Studio → Daemon
 */
export type StudioPayloadMessage =
  | FullSnapshotMessage
  | InstanceUpdatedMessage
  | ScriptChangedMessage
  | DeletedMessage
  | StudioOutputMessage
  | PingMessage
  | ClientDisconnect
  | PushConfigMessage
  | HandshakeMessageStudio;

export interface BatchMessage {
  type: "batch";
  messages: StudioPayloadMessage[];
}

export type StudioMessage = StudioPayloadMessage | BatchMessage;

export interface FullSnapshotMessage {
  type: "fullSnapshot";
  data: InstanceData[];
  placeId?: number;
}

export interface InstanceUpdatedMessage {
  type: "instanceUpdated";
  data: InstanceData;
}

export interface ScriptChangedMessage {
  type: "scriptChanged";
  data: {
    guid: string;
    path: string[];
    className: InstanceClassName;
    source: string;
  };
}

export interface DeletedMessage {
  type: "deleted";
  data: {
    guid: string;
  };
}

/** Playtest output relayed from a Solo server or client DataModel */
export interface StudioOutputMessage {
  type: "studioOutput";
  message: string;
  messageType: string;
  source: "server" | "client";
  /** Unix time in milliseconds when the message was logged */
  timestamp: number;
}

export interface PingMessage {
  type: "ping";
}

export interface ClientDisconnect {
  type: "clientDisconnect";
}

export interface PushConfigMessage {
  type: "pushConfig";
  config: PushConfig;
}

export interface HandshakeAckMessage {
  type: "handshakeAck";
  version: string;
}

export interface HandshakeMessageStudio {
  type: "handshakeStudio";
  version?: string; // absent on plugins older than 2.0.0
}

/**
 * Messages from Daemon → Studio
 */
export type DaemonMessage =
  | PatchScriptMessage
  | RequestSnapshotMessage
  | PongMessage
  | DaemonDisconnectMessage
  | DaemonBusyMessage
  | ErrorMessage
  | ConnectionRejectedMessage
  | BuildSnapshotMessage
  | RequestPushConfigMessage
  | PushSnapshotMessage
  | HandshakeAckMessage
  | CreateInstanceMessage
  | DeleteInstanceMessage
  | MoveInstanceMessage;

export interface PatchScriptMessage {
  type: "patchScript";
  guid: string;
  source: string;
}

export interface RequestSnapshotMessage {
  type: "requestSnapshot";
  options?: SnapshotRequestOptions;
}

export interface PongMessage {
  type: "pong";
}

export interface CreateInstanceMessage {
  type: "createInstance";
  className: InstanceClassName;
  name: string;
  parentPath: string[];
  source?: string;
  properties?: Record<string, unknown>;
}

export interface DeleteInstanceMessage {
  type: "deleteInstance";
  guid?: string;
  path?: string[];
}

/**
 * Move/rename an existing instance (by GUID) to a new parent path and name.
 * className/source are only set when a filesystem rename implies a class
 * change (e.g. Foo.luau -> Foo.server.luau); Roblox can't change ClassName in
 * place, so the plugin recreates the instance as the new class instead of a
 * plain reparent. properties carries changes the new file name implies (e.g.
 * RunContext when the rename adds or drops the `.plugin` suffix).
 */
export interface MoveInstanceMessage {
  type: "moveInstance";
  guid: string;
  parentPath: string[];
  name: string;
  className?: InstanceClassName;
  source?: string;
  properties?: Record<string, unknown>;
}

export interface DaemonDisconnectMessage {
  type: "daemonDisconnect";
}

/** Sent to a Studio client rejected because another session already uses the daemon. */
export interface DaemonBusyMessage {
  type: "daemonBusy";
}

/** Sent to a Studio client whose place can't sync with this project. The connection closes right after. */
export interface ConnectionRejectedMessage {
  type: "connectionRejected";
  message: string;
}

export interface ErrorMessage {
  type: "error";
  message: string;
}

export interface BuildSnapshotMessage {
  type: "buildSnapshot";
  data: InstanceData[];
  destructive?: boolean;
}

export interface RequestPushConfigMessage {
  type: "requestPushConfig";
}

export interface PushSnapshotMessage {
  type: "pushSnapshot";
  mappings: PushSnapshotMapping[];
}

export interface PushSnapshotMapping {
  destination: string[];
  destructive?: boolean;
  instances: InstanceData[];
}

export interface PushConfig {
  mappings: PushConfigMapping[];
  port?: number;
  scriptExtension?: string;
  suffixModuleScripts?: boolean;
  rewriteSelfRequires?: boolean;
  debugMode?: boolean;
  deleteOrphansOnConnect?: boolean;
  packOnExit?: PackOnExitConfig;
}

/** Packs the place into `outputPath` when the live daemon is stopped while Studio is connected. */
export interface PackOnExitConfig {
  enabled: boolean;
  outputPath?: string;
}

export interface PushConfigMapping {
  source: string;
  destination: string[];
  destructive?: boolean;
  rojoMode?: boolean;
  fromSourcemap?: string;
}
