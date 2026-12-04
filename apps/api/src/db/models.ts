import mongoose, { Schema, type Model } from "mongoose";

const userSchema = new Schema(
  {
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String, required: true },
    role: { type: String, required: true, default: "user" },
    totpSecret: { type: String, default: null },
    totpEnabled: { type: Boolean, required: true, default: false },
    emailVerified: { type: Boolean, required: true, default: true },
    emailVerifyHash: { type: String, default: null },
    emailVerifyExpiresAt: { type: Date, default: null },
    oidcIssuer: { type: String, default: null },
    oidcSub: { type: String, default: null },
    avatarMime: { type: String, default: null },
    avatar: { type: Buffer, default: null, select: false },
  },
  { timestamps: true },
);

userSchema.index(
  { oidcIssuer: 1, oidcSub: 1 },
  {
    unique: true,
    name: "oidc_subject_unique",
    partialFilterExpression: { oidcSub: { $type: "string" } },
  },
);

/**
 * A self-registration waiting on its email code. Nothing here is a user yet:
 * it doesn't reserve the username or email, never appears in the admin user
 * list, and can't sign in. Confirming the code turns it into a real `User`
 * and deletes this row. One row per email; signing up again with the same
 * address replaces it. MongoDB's TTL monitor deletes abandoned rows once
 * `expiresAt` passes (the code also checks it, as the monitor runs ~60s late).
 */
const pendingRegistrationSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    username: { type: String, required: true, index: true },
    passwordHash: { type: String, required: true },
    /** sha256 of the current 6-digit code; null after too many wrong tries. */
    codeHash: { type: String, default: null },
    codeExpiresAt: { type: Date, default: null },
    /** Wrong codes entered against the current code. Reset when a new code is sent. */
    attempts: { type: Number, required: true, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

pendingRegistrationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true, index: true },
    userAgent: { type: String, default: null },
    ip: { type: String, default: null },
    clientHints: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

const locationSchema = new Schema({
  shortCode: { type: String, required: true, unique: true, lowercase: true, trim: true },
  description: { type: String, default: "" },
  createdAt: { type: Date, required: true, default: Date.now },
});

const nodeSchema = new Schema({
  locationId: { type: Schema.Types.ObjectId, ref: "Location", required: true, index: true },
  name: { type: String, required: true },
  description: { type: String, default: "" },
  fqdn: { type: String, required: true },
  public: { type: Boolean, default: true },
  scheme: { type: String, default: "https" },
  behindProxy: { type: Boolean, default: false },
  daemonBase: { type: String, default: "/var/lib/flutter/volumes" },
  memoryMb: { type: Number, required: true },
  diskMb: { type: Number, required: true },
  cpuCores: { type: Number, default: 0 },
  memoryOverallocate: { type: Number, default: 0 },
  diskOverallocate: { type: Number, default: 0 },
  daemonPort: { type: Number, default: 8080 },
  sftpPort: { type: Number, default: 2022 },
  tokenHash: { type: String, default: null },
  tokenPrefix: { type: String, default: null },
  daemonToken: { type: String, default: null },
  daemonListenUrl: { type: String, default: null },
  lastHeartbeatAt: { type: Date, default: null },
  daemonVersion: { type: String, default: null },
  systemHostname: { type: String, default: null },
  systemPlatform: { type: String, default: null },
  systemRelease: { type: String, default: null },
  systemArch: { type: String, default: null },
  systemCpuThreads: { type: Number, default: 0 },
  systemTotalMemoryMb: { type: Number, default: 0 },
  uploadLimitMb: { type: Number, default: 250 },
  maintenanceMode: { type: Boolean, default: false },
  createdAt: { type: Date, required: true, default: Date.now },
});

const allocationSchema = new Schema({
  nodeId: { type: Schema.Types.ObjectId, ref: "Node", required: true, index: true },
  ip: { type: String, required: true },
  alias: { type: String, default: "" },
  port: { type: Number, required: true },
  notes: { type: String, default: "" },
  serverId: { type: Schema.Types.ObjectId, ref: "Server", default: null, index: true },
  createdAt: { type: Date, required: true, default: Date.now },
});

allocationSchema.index({ ip: 1, port: 1 }, { unique: true });

const nestSchema = new Schema({
  name: { type: String, required: true },
  description: { type: String, default: "" },
  createdAt: { type: Date, required: true, default: Date.now },
});

const eggSchema = new Schema({
  nestId: { type: Schema.Types.ObjectId, ref: "Nest", required: true, index: true },
  name: { type: String, required: true },
  description: { type: String, default: "" },
  dockerImage: { type: String, required: true },
  startup: { type: String, default: "" },
  stopCommand: {
    type: String,
    required: true,
    default: "stop",
    set: (value: string) => (typeof value === "string" && value.trim() ? value : "stop"),
  },
  installScript: { type: String, default: "" },
  installImage: { type: String, default: "alpine:3.20" },
  variables: { type: Schema.Types.Mixed, default: [] },
  requiresAllocation: { type: Boolean, required: true, default: true },
  createdAt: { type: Date, required: true, default: Date.now },
});

const serverSchema = new Schema(
  {
    uuid: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    description: { type: String, default: "" },
    ownerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    nodeId: { type: Schema.Types.ObjectId, ref: "Node", required: true, index: true },
    eggId: { type: Schema.Types.ObjectId, ref: "Egg", required: true, index: true },
    allocationId: { type: Schema.Types.ObjectId, ref: "Allocation" },
    memoryMb: { type: Number, required: true },
    diskMb: { type: Number, required: true },
    cpuPercent: { type: Number, required: true, default: 100 },
    cpuPinning: { type: Number, required: true, default: 0 },
    databaseLimit: { type: Number, required: true, default: 0 },
    backupsEnabled: { type: Boolean, required: true, default: true },
    dockerImage: { type: String, default: "" },
    startup: { type: String, default: "" },
    stopCommand: { type: String, default: "" },
    status: { type: String, required: true, default: "offline" },
    lastExit: { type: Schema.Types.Mixed, default: null },
    environment: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

serverSchema.index(
  { allocationId: 1 },
  {
    unique: true,
    name: "allocationId_unique_assigned",
    partialFilterExpression: { allocationId: { $type: "objectId" } },
  },
);

const subuserSchema = new Schema(
  {
    serverId: { type: Schema.Types.ObjectId, ref: "Server", required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    permissions: { type: [String], default: [] },
    invitedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    inviteTokenHash: { type: String, default: null, index: true },
    inviteExpiresAt: { type: Date, default: null },
  },
  { timestamps: true },
);

subuserSchema.index({ serverId: 1, email: 1 }, { unique: true });

const scheduleTaskSchema = new Schema(
  {
    action: { type: String, required: true, enum: ["power", "command", "backup"] },
    payload: { type: String, default: "" },
    timeOffset: { type: Number, required: true, default: 0 },
    continueOnFailure: { type: Boolean, required: true, default: false },
  },
  { _id: true },
);

const scheduleSchema = new Schema(
  {
    serverId: { type: Schema.Types.ObjectId, ref: "Server", required: true, index: true },
    name: { type: String, required: true },
    enabled: { type: Boolean, required: true, default: true },
    onlyWhenOnline: { type: Boolean, required: true, default: false },
    cron: {
      minute: { type: String, required: true, default: "*" },
      hour: { type: String, required: true, default: "*" },
      dayOfMonth: { type: String, required: true, default: "*" },
      month: { type: String, required: true, default: "*" },
      dayOfWeek: { type: String, required: true, default: "*" },
    },
    tasks: { type: [scheduleTaskSchema], default: [] },
    lastRunAt: { type: Date, default: null },
    lastStatus: { type: String, default: null },
    lastError: { type: String, default: null },
    nextRunAt: { type: Date, default: null, index: true },
    runningAt: { type: Date, default: null },
  },
  { timestamps: true },
);

const panelSettingsSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, default: "panel" },
    smtp: {
      enabled: { type: Boolean, default: false },
      host: { type: String, default: "" },
      port: { type: Number, default: 587 },
      username: { type: String, default: "" },
      password: { type: String, default: "" },
      encryption: { type: String, default: "starttls" },
      fromEmail: { type: String, default: "" },
      fromName: { type: String, default: "Flutter" },
    },
    oidc: {
      enabled: { type: Boolean, default: false },
      issuer: { type: String, default: "" },
      clientId: { type: String, default: "" },
      clientSecret: { type: String, default: "" },
      buttonLabel: { type: String, default: "Sign in with SSO" },
      scopes: { type: String, default: "openid email profile" },
      allowedDomains: { type: String, default: "" },
      passwordLogin: { type: Boolean, default: true },
    },
    // Public sign-up controls. Defaults keep the pre-0.2.75 behaviour: open
    // registration, and every self-registered account confirms its email.
    registration: {
      enabled: { type: Boolean, default: true },
      requireEmailVerification: { type: Boolean, default: true },
    },
    siteName: { type: String, default: "Flutter" },
    consoleTag: { type: String, default: "Flutter" },
    logoMime: { type: String, default: null },
    logo: { type: Buffer, default: null },
    telemetryEnabled: { type: Boolean, default: true },
    telemetryInstallId: { type: String, default: null },
    telemetryLastHeartbeatAt: { type: Date, default: null },
  },
  { timestamps: true },
);

const databaseHostSchema = new Schema(
  {
    name: { type: String, required: true },
    host: { type: String, required: true },
    port: { type: Number, required: true, default: 3306 },
    username: { type: String, required: true },
    password: { type: String, required: true },
    publicHost: { type: String, default: "" },
    publicPort: { type: Number, default: 0 },
    nodeIds: { type: [{ type: Schema.Types.ObjectId, ref: "Node" }], default: [] },
    maxDatabases: { type: Number, required: true, default: 0 },
  },
  { timestamps: true },
);

const serverDatabaseSchema = new Schema(
  {
    serverId: { type: Schema.Types.ObjectId, ref: "Server", required: true, index: true },
    hostId: { type: Schema.Types.ObjectId, ref: "DatabaseHost", required: true, index: true },
    name: { type: String, required: true },
    database: { type: String, required: true, unique: true },
    username: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    remote: { type: String, required: true, default: "%" },
  },
  { timestamps: true },
);

serverDatabaseSchema.index({ serverId: 1, name: 1 }, { unique: true });

const activitySchema = new Schema(
  {
    serverId: { type: Schema.Types.ObjectId, ref: "Server", required: true, index: true },
    actorId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    actorKind: { type: String, required: true, default: "user", enum: ["user", "system", "schedule"] },
    actorName: { type: String, required: true, default: "System" },
    event: { type: String, required: true },
    category: { type: String, required: true, index: true },
    properties: { type: Schema.Types.Mixed, default: {} },
    ip: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

activitySchema.index({ serverId: 1, createdAt: -1, _id: -1 });
activitySchema.index({ serverId: 1, category: 1, createdAt: -1 });
activitySchema.index({ serverId: 1, actorName: 1, createdAt: -1 });

const apiKeySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    kind: { type: String, required: true, enum: ["client", "application"] },
    name: { type: String, required: true, trim: true },
    tokenHash: { type: String, required: true, unique: true },
    tokenPrefix: { type: String, required: true },
    serverIds: { type: [{ type: Schema.Types.ObjectId, ref: "Server" }], default: [] },
    scopes: { type: [String], default: [] },
    lastUsedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    ip: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

apiKeySchema.index({ userId: 1, kind: 1, createdAt: -1 });

const ssoLoginTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    next: { type: String, default: "/" },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

ssoLoginTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Admin decisions about an extension. The extension's code and manifest live
 * on disk (`extensions/<id>/`); this row only records whether it's switched on
 * and which permissions the admin approved, so a later manifest update that
 * asks for more can be held back until re-approved.
 */
const extensionSchema = new Schema(
  {
    extensionId: { type: String, required: true, unique: true },
    enabled: { type: Boolean, default: false },
    grantedPermissions: { type: [String], default: [] },
    /** Manifest version at the time of approval, for the audit trail. */
    approvedVersion: { type: String, default: null },
    enabledAt: { type: Date, default: null },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

function modelOf(name: string, schema: Schema): Model<any> {
  // tsx/node --watch re-imports this file. mongoose throws on a second
  // model(name) for the same connection, so drop the cached one first.
  if (mongoose.models[name]) mongoose.deleteModel(name);
  return mongoose.model(name, schema);
}

export const User = modelOf("User", userSchema);
export const Session = modelOf("Session", sessionSchema);
export const PendingRegistration = modelOf("PendingRegistration", pendingRegistrationSchema);
export const Location = modelOf("Location", locationSchema);
export const Node = modelOf("Node", nodeSchema);
export const Allocation = modelOf("Allocation", allocationSchema);
export const Nest = modelOf("Nest", nestSchema);
export const Egg = modelOf("Egg", eggSchema);
export const Server = modelOf("Server", serverSchema);
export const Subuser = modelOf("Subuser", subuserSchema);
export const Schedule = modelOf("Schedule", scheduleSchema);
export const PanelSettings = modelOf("PanelSettings", panelSettingsSchema);
export const DatabaseHost = modelOf("DatabaseHost", databaseHostSchema);
export const ServerDatabase = modelOf("ServerDatabase", serverDatabaseSchema);
export const Activity = modelOf("Activity", activitySchema);
export const ApiKey = modelOf("ApiKey", apiKeySchema);
export const SsoLoginToken = modelOf("SsoLoginToken", ssoLoginTokenSchema);
export const ExtensionState = modelOf("ExtensionState", extensionSchema);
