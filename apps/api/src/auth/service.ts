import { randomInt } from "node:crypto";
import {
  EMAIL_VERIFY_MAX_ATTEMPTS,
  EMAIL_VERIFY_TTL_MS,
  FlutterError,
  PENDING_REGISTRATION_TTL_MS,
  adminUserCreateSchema,
  adminUserUpdateSchema,
  changePasswordSchema,
  updateProfileSchema,
  updateAvatarSchema,
  loginSchema,
  registerSchema,
  resendVerifySchema,
  totpDisableSchema,
  totpEnableSchema,
  totpLoginSchema,
  totpSetupSchema,
  verifyEmailSchema,
} from "@flutter-software/shared";
import type { Context } from "hono";
import { ApiKey, PendingRegistration, Server, Session, SsoLoginToken, Subuser, User } from "../db/models";
import {
  dummyPasswordHash,
  hashPassword,
  publicUser,
  sha256,
  tokenEquals,
  validatePassword,
  verifyPassword,
} from "./crypto";
import {
  createSession,
  destroyOtherSessions,
  destroySession,
  getAuth,
  getSessionUser,
  listUserSessions,
  revokeUserSession,
} from "./session";
import { resolveSmtp, sendVerificationEmail } from "../mail";
import { attachPendingSubusers } from "../subusers";
import { revokeUserServerAccess } from "../panel-hub";
import { env } from "../env";
import { getRegistration, getSiteName, publicOidc } from "../settings";
import { recordActivity, requestIp } from "../activity";
import {
  generateTotpSecret,
  otpauthUrl,
  signTotpChallenge,
  totpQrDataUrl,
  verifyTotpChallenge,
  verifyTotpCode,
} from "./totp";

export type AuthPayload =
  | { user: ReturnType<typeof publicUser>; needsVerification: false; needsTotp?: false }
  | { user: null; needsVerification: true; email: string }
  | { user: null; needsVerification: false; needsTotp: true; totpToken: string };

function isVerified(user: { emailVerified?: boolean | null }) {
  return user.emailVerified !== false;
}

async function requireSmtp() {
  if (await resolveSmtp()) return;
  throw FlutterError.unavailable(
    "Email is not configured. Ask an administrator to set up SMTP before creating an account.",
  );
}

async function issueVerificationCode(
  user: {
    email: string;
    emailVerifyHash?: string | null;
    emailVerifyExpiresAt?: Date | null;
    save: () => Promise<unknown>;
  },
  c: Context,
  options?: { force?: boolean },
) {
  const remaining = (user.emailVerifyExpiresAt?.getTime() ?? 0) - Date.now();
  // Don't burn SMTP on refresh-spam. 45s is "they clicked resend immediately".
  const recentlyIssued = remaining > EMAIL_VERIFY_TTL_MS - 45_000;
  if (!options?.force && recentlyIssued && user.emailVerifyHash) {
    return;
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  user.emailVerifyHash = sha256(code);
  user.emailVerifyExpiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
  await user.save();

  const sent = await sendVerificationEmail({
    to: user.email,
    code,
    ip: requestIp(c) ?? undefined,
    userAgent: c.req.header("user-agent") ?? undefined,
  });
  if (!sent) {
    throw FlutterError.unavailable(
      "Could not send a verification email. Ask an administrator to configure SMTP.",
    );
  }
}

/* ---- Pending registrations ----------------------------------------------- *
 *
 * With email verification on, signing up does not create a user. It stores a
 * PendingRegistration (username, password hash, code) and emails the code.
 * Only a correct code turns it into a real User. Until then the username and
 * email stay free, nothing shows up in the admin list, and abandoned sign-ups
 * expire on their own after PENDING_REGISTRATION_TTL_MS.
 *
 * Users created as "unverified" by panels older than 0.2.75 still go through
 * the legacy emailVerified path in login / verifyEmail / resendVerification.
 */

/** Shape of a PendingRegistration document (models are typed as Model<any>). */
type PendingDoc = {
  _id: { toString(): string };
  email: string;
  username: string;
  passwordHash: string;
  codeHash: string | null;
  codeExpiresAt: Date | null;
  attempts: number;
  expiresAt: Date;
  save: () => Promise<unknown>;
};

function pendingExpired(row: { expiresAt: Date }) {
  return row.expiresAt.getTime() <= Date.now();
}

/** Emails a fresh code for a pending sign-up, unless one went out in the last 45s. */
async function sendPendingCode(row: PendingDoc, c: Context) {
  const remaining = (row.codeExpiresAt?.getTime() ?? 0) - Date.now();
  // Same refresh-spam guard as issueVerificationCode: the code they were just
  // sent still works, so don't send another.
  if (row.codeHash && remaining > EMAIL_VERIFY_TTL_MS - 45_000) return;

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  row.codeHash = sha256(code);
  row.codeExpiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS);
  row.attempts = 0;
  await row.save();

  const sent = await sendVerificationEmail({
    to: row.email,
    code,
    ip: requestIp(c) ?? undefined,
    userAgent: c.req.header("user-agent") ?? undefined,
  });
  if (!sent) {
    throw FlutterError.unavailable("Could not send a verification email. Ask an administrator to configure SMTP.");
  }
}

/**
 * Turns a confirmed pending sign-up into a real, signed-in user.
 *
 * Settings and names are re-checked here because time has passed since the
 * sign-up: an admin may have closed registration, and since pending rows
 * reserve nothing, someone else may have claimed the username meanwhile.
 * Every refusal deletes the pending row so the person starts clean.
 */
async function completePending(c: Context, row: PendingDoc): Promise<AuthPayload> {
  const discard = () => PendingRegistration.deleteOne({ _id: row._id });

  if (!(await getRegistration()).enabled) {
    await discard();
    throw FlutterError.forbidden("Registration is disabled. Ask an administrator to create an account for you.");
  }

  const clash = await User.findOne({ $or: [{ username: row.username }, { email: row.email }] });
  if (clash) {
    await discard();
    throw FlutterError.conflict(
      clash.email === row.email
        ? "An account with this email already exists. Sign in instead."
        : "Someone took that username while you were confirming. Register again with a different one.",
    );
  }

  let created;
  try {
    created = await User.create({
      username: row.username,
      email: row.email,
      passwordHash: row.passwordHash,
      role: "user",
      emailVerified: true,
    });
  } catch (error) {
    // Lost a race with another sign-up for the same name (unique index).
    if ((error as { code?: number }).code === 11000) {
      await discard();
      throw FlutterError.conflict("Username or email is already taken. Register again.");
    }
    throw error;
  }
  await discard();

  await createSession(c, created._id.toString(), true);
  await attachPendingSubusers(created);
  return { user: publicUser(created), needsVerification: false };
}

/**
 * Checks a code against a pending sign-up. The attempt is counted atomically
 * *before* comparing, so even parallel guesses get at most
 * EMAIL_VERIFY_MAX_ATTEMPTS tries per emailed code.
 */
async function confirmPending(c: Context, row: PendingDoc, code: string): Promise<AuthPayload> {
  if (pendingExpired(row)) {
    await PendingRegistration.deleteOne({ _id: row._id });
    throw FlutterError.validation("This sign-up expired. Register again.");
  }
  if (!row.codeHash || !row.codeExpiresAt) {
    throw FlutterError.validation("Too many wrong codes. Request a new one.");
  }
  if (row.codeExpiresAt.getTime() < Date.now()) {
    throw FlutterError.validation("That code has expired. Request a new one.");
  }

  const counted = await PendingRegistration.findOneAndUpdate(
    { _id: row._id, codeHash: row.codeHash, attempts: { $lt: EMAIL_VERIFY_MAX_ATTEMPTS } },
    { $inc: { attempts: 1 } },
    { new: true },
  );
  if (!counted?.codeHash) {
    throw FlutterError.validation("Too many wrong codes. Request a new one.");
  }

  if (!tokenEquals(counted.codeHash, sha256(code))) {
    if (counted.attempts >= EMAIL_VERIFY_MAX_ATTEMPTS) {
      // Burn the code so further guesses are pointless until a resend.
      await PendingRegistration.updateOne({ _id: row._id }, { $set: { codeHash: null, codeExpiresAt: null } });
      throw FlutterError.validation("Too many wrong codes. Request a new one.");
    }
    throw FlutterError.validation("Invalid or expired code");
  }

  return completePending(c, counted);
}

export async function setupStatus() {
  const userCount = await User.countDocuments();
  return { initialized: userCount > 0, userCount };
}

export async function register(c: Context, body: unknown): Promise<AuthPayload> {
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid registration", parsed.error.flatten());
  }
  const passwordError = validatePassword(parsed.data.password);
  if (passwordError) throw FlutterError.validation(passwordError);

  const setup = await setupStatus();
  // Empty panel → first account is the admin, no email required and no
  // registration settings apply (there's nobody to change them yet).
  const role = setup.initialized ? "user" : "admin";
  const registration = await getRegistration();
  const mustVerify = setup.initialized && registration.requireEmailVerification;
  const email = parsed.data.email.toLowerCase();

  if (setup.initialized) {
    // Gate before the duplicate lookup, so a closed panel doesn't reveal which
    // usernames and emails already exist, and before any row is written.
    if (!registration.enabled) {
      throw FlutterError.forbidden("Registration is disabled. Ask an administrator to create an account for you.");
    }
    const sso = await publicOidc();
    if (!sso.passwordLogin) {
      throw FlutterError.forbidden("Password registration is disabled. Use single sign-on.");
    }
    // With verification on we refuse to create users if SMTP isn't up, so we
    // don't leave rows behind that can never be confirmed.
    if (mustVerify) await requireSmtp();
  }

  const existing = await User.findOne({
    $or: [{ username: parsed.data.username }, { email }],
  });
  if (existing) {
    throw FlutterError.conflict("Username or email is already taken");
  }

  const passwordHash = await hashPassword(parsed.data.password);

  // No verification step: the account is complete, sign it in straight away.
  if (!mustVerify) {
    const created = await User.create({
      username: parsed.data.username,
      email,
      passwordHash,
      role,
      emailVerified: true,
    });
    await createSession(c, created._id.toString(), true);
    await attachPendingSubusers(created);
    return { user: publicUser(created), needsVerification: false };
  }

  // Verification on: park the sign-up until the code comes back. One pending
  // row per email, so signing up again replaces the details and restarts the
  // 24h clock. A code sent in the last 45s is kept rather than re-sent.
  const pending = await PendingRegistration.findOneAndUpdate(
    { email },
    {
      $set: {
        username: parsed.data.username,
        passwordHash,
        expiresAt: new Date(Date.now() + PENDING_REGISTRATION_TTL_MS),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  try {
    await sendPendingCode(pending, c);
  } catch (error) {
    // Nobody can confirm a code that never arrived; don't keep the row.
    await PendingRegistration.deleteOne({ _id: pending._id });
    throw error;
  }

  return { user: null, needsVerification: true, email };
}

export async function login(c: Context, body: unknown): Promise<AuthPayload> {
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid login", parsed.error.flatten());
  }

  const sso = await publicOidc();
  if (!sso.passwordLogin) {
    throw FlutterError.forbidden("Password sign-in is disabled. Use single sign-on.");
  }

  const identifier = parsed.data.login.trim();
  const user = await User.findOne({
    $or: [{ username: identifier }, { email: identifier.toLowerCase() }],
  });

  if (!user) {
    // Someone who signed up but never confirmed has no user yet. With the right
    // password, send them on to the code step (or straight in, if an admin
    // has since turned verification off).
    const pending = await PendingRegistration.findOne({
      $or: [{ email: identifier.toLowerCase() }, { username: identifier }],
    }).sort({ updatedAt: -1 });
    if (pending && !pendingExpired(pending)) {
      if (await verifyPassword(pending.passwordHash, parsed.data.password)) {
        const registration = await getRegistration();
        if (!registration.requireEmailVerification) return completePending(c, pending);
        if (!registration.enabled) {
          await PendingRegistration.deleteOne({ _id: pending._id });
          throw FlutterError.forbidden("Registration is disabled. Ask an administrator to create an account for you.");
        }
        await sendPendingCode(pending, c);
        return { user: null, needsVerification: true, email: pending.email };
      }
      throw FlutterError.unauthorized("Invalid login or password");
    }
    // Same argon2 work as a real password check so usernames aren't enumerable
    // from response timing.
    await verifyPassword(await dummyPasswordHash(), parsed.data.password);
    throw FlutterError.unauthorized("Invalid login or password");
  }

  const ok = await verifyPassword(user.passwordHash, parsed.data.password);
  if (!ok) {
    throw FlutterError.unauthorized("Invalid login or password");
  }

  if (!isVerified(user)) {
    const registration = await getRegistration();
    if (registration.requireEmailVerification) {
      await issueVerificationCode(user, c);
      return { user: null, needsVerification: true, email: user.email };
    }
    // Legacy unverified user (created before 0.2.75) and an admin has since
    // turned verification off. The password is already proven, so finish the
    // account instead of stranding it behind a code the panel no longer asks for.
    user.emailVerified = true;
    user.emailVerifyHash = null;
    user.emailVerifyExpiresAt = null;
    await user.save();
  }

  if (user.totpEnabled) {
    if (!user.totpSecret) {
      throw FlutterError.unauthorized("Two-factor authentication is misconfigured for this account");
    }
    // Don't create a session yet. The signed totpToken is a 5-minute ticket
    // that only proves they already passed the password step.
    return {
      user: null,
      needsVerification: false,
      needsTotp: true,
      totpToken: signTotpChallenge(env().SESSION_SECRET, {
        userId: user._id.toString(),
        remember: parsed.data.remember,
      }),
    };
  }

  await createSession(c, user._id.toString(), parsed.data.remember);
  await attachPendingSubusers(user);
  return { user: publicUser(user), needsVerification: false };
}

export async function verifyEmail(c: Context, body: unknown): Promise<AuthPayload> {
  const parsed = verifyEmailSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Enter the 6-digit code from your email", parsed.error.flatten());
  }

  const email = parsed.data.email.toLowerCase();
  const pending = await PendingRegistration.findOne({ email });
  if (pending) return confirmPending(c, pending, parsed.data.code);

  // Legacy path: an unverified user created before 0.2.75.
  const user = await User.findOne({ email });
  if (!user || isVerified(user) || !user.emailVerifyHash || !user.emailVerifyExpiresAt) {
    throw FlutterError.validation("Invalid or expired code");
  }
  if (user.emailVerifyExpiresAt.getTime() < Date.now()) {
    throw FlutterError.validation("That code has expired. Request a new one.");
  }
  if (!tokenEquals(user.emailVerifyHash, sha256(parsed.data.code))) {
    throw FlutterError.validation("Invalid or expired code");
  }

  user.emailVerified = true;
  user.emailVerifyHash = null;
  user.emailVerifyExpiresAt = null;
  await user.save();

  await createSession(c, user._id.toString(), true);
  await attachPendingSubusers(user);
  return { user: publicUser(user), needsVerification: false };
}

export async function resendVerification(c: Context, body: unknown) {
  const parsed = resendVerifySchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Enter a valid email", parsed.error.flatten());
  }

  const email = parsed.data.email.toLowerCase();
  // Always { ok: true }, so this can't be used to probe which emails signed up.
  const pending = await PendingRegistration.findOne({ email });
  if (pending) {
    if (pendingExpired(pending)) {
      await PendingRegistration.deleteOne({ _id: pending._id });
      return { ok: true };
    }
    await sendPendingCode(pending, c);
    return { ok: true };
  }

  const user = await User.findOne({ email });
  if (!user || isVerified(user)) {
    return { ok: true };
  }

  await issueVerificationCode(user, c);
  return { ok: true };
}

export async function logout(c: Context) {
  await destroySession(c);
}

export async function me(c: Context) {
  const auth = await getAuth(c);
  if (!auth) return null;
  const row = await User.findById(auth.user.id);
  if (row) await attachPendingSubusers(row);
  return auth.user;
}

export async function changePassword(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = changePasswordSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid password", parsed.error.flatten());
  }
  const passwordError = validatePassword(parsed.data.password);
  if (passwordError) throw FlutterError.validation(passwordError);
  if (parsed.data.password === parsed.data.currentPassword) {
    throw FlutterError.validation("Choose a different password than the current one");
  }

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();
  const ok = await verifyPassword(row.passwordHash, parsed.data.currentPassword);
  if (!ok) throw FlutterError.unauthorized("Current password is incorrect");

  row.passwordHash = await hashPassword(parsed.data.password);
  await row.save();
  // Keep this browser's cookie; everything else is dead after a password change.
  await destroyOtherSessions(row._id.toString(), session.sessionId);
  return { ok: true };
}

export async function updateProfile(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = updateProfileSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid profile", parsed.error.flatten());
  }

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();

  const email = parsed.data.email.toLowerCase();
  const clash = await User.findOne({
    _id: { $ne: row._id },
    $or: [{ username: parsed.data.username }, { email }],
  });
  if (clash) {
    throw FlutterError.conflict("Username or email is already taken");
  }

  row.username = parsed.data.username;
  row.email = email;
  await row.save();
  return { user: publicUser(row) };
}

const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

function decodeImageData(raw: string) {
  const comma = raw.indexOf(",");
  const payload = comma >= 0 ? raw.slice(comma + 1) : raw;
  const buffer = Buffer.from(payload, "base64");
  if (!buffer.length) throw FlutterError.validation("Image file is empty");
  if (buffer.length > AVATAR_MAX_BYTES) throw FlutterError.validation("Image must be 2 MB or smaller");
  return buffer;
}

function sniffImageMime(buffer: Buffer) {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "image/png" as const;
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg" as const;
  }
  if (buffer.length >= 6 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return "image/gif" as const;
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp" as const;
  }
  return null;
}

export async function updateAvatar(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = updateAvatarSchema.safeParse(body);
  if (!parsed.success) throw FlutterError.validation("Could not use that image", parsed.error.flatten());

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();

  if (parsed.data.avatar === null) {
    row.avatar = null;
    row.avatarMime = null;
  } else {
    const buffer = decodeImageData(parsed.data.avatar.data);
    const mime = sniffImageMime(buffer);
    if (!mime) throw FlutterError.validation("Could not use that image");
    row.avatar = buffer;
    row.avatarMime = mime;
  }
  await row.save();
  return { user: publicUser(row) };
}

export async function getAvatar(id: string) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) return null;
  const row = await User.findById(id).select("+avatar avatarMime");
  const data = row?.avatar;
  const buffer = Buffer.isBuffer(data) ? data : data instanceof Uint8Array ? Buffer.from(data) : null;
  if (!row?.avatarMime || !buffer?.byteLength) return null;
  return { mime: String(row.avatarMime), data: buffer };
}

export async function listSessions(c: Context) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  return { sessions: await listUserSessions(c, session.user.id, session.sessionId) };
}

export async function revokeSession(c: Context, sessionId: string) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  await revokeUserSession(session.user.id, sessionId, session.sessionId);
  return { ok: true };
}

export async function loginWithTotp(c: Context, body: unknown): Promise<AuthPayload> {
  const parsed = totpLoginSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Enter the 6-digit authenticator code", parsed.error.flatten());
  }
  const challenge = verifyTotpChallenge(env().SESSION_SECRET, parsed.data.token);
  if (!challenge) {
    throw FlutterError.unauthorized("That sign-in code expired. Sign in again.");
  }
  const user = await User.findById(challenge.userId);
  if (!user?.totpEnabled || !user.totpSecret) {
    throw FlutterError.unauthorized("Two-factor authentication is not enabled");
  }
  if (!verifyTotpCode(user.totpSecret, parsed.data.code)) {
    throw FlutterError.unauthorized("Invalid authenticator code");
  }
  await createSession(c, user._id.toString(), challenge.remember);
  await attachPendingSubusers(user);
  return { user: publicUser(user), needsVerification: false };
}

async function requirePassword(user: { passwordHash: string }, password: string, message: string) {
  const ok = await verifyPassword(user.passwordHash, password);
  if (!ok) throw FlutterError.unauthorized(message);
}

export async function setupTotp(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = totpSetupSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Enter your current password", parsed.error.flatten());
  }

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();
  await requirePassword(row, parsed.data.password, "Current password is incorrect");
  if (row.totpEnabled) {
    throw FlutterError.conflict("Two-factor authentication is already enabled");
  }

  const secret = generateTotpSecret();
  // Persist before we show the QR so a refresh doesn't mint a second secret
  // the authenticator never saw. totpEnabled stays false until /enable.
  row.totpSecret = secret;
  row.totpEnabled = false;
  await row.save();

  const issuer = await getSiteName();
  const otpauth = otpauthUrl({ issuer, account: row.email, secret });
  return {
    secret,
    otpauth,
    qrDataUrl: await totpQrDataUrl(otpauth),
  };
}

export async function enableTotp(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = totpEnableSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Enter the 6-digit authenticator code", parsed.error.flatten());
  }

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();
  if (row.totpEnabled) {
    throw FlutterError.conflict("Two-factor authentication is already enabled");
  }
  if (!row.totpSecret || !verifyTotpCode(row.totpSecret, parsed.data.code)) {
    throw FlutterError.validation("Invalid authenticator code");
  }

  row.totpEnabled = true;
  await row.save();
  return { user: publicUser(row) };
}

export async function disableTotp(c: Context, body: unknown) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const parsed = totpDisableSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Password and authenticator code are required", parsed.error.flatten());
  }

  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();
  await requirePassword(row, parsed.data.password, "Current password is incorrect");
  if (!row.totpEnabled || !row.totpSecret) {
    throw FlutterError.conflict("Two-factor authentication is not enabled");
  }
  if (!verifyTotpCode(row.totpSecret, parsed.data.code)) {
    throw FlutterError.validation("Invalid authenticator code");
  }

  row.totpEnabled = false;
  row.totpSecret = null;
  await row.save();
  return { user: publicUser(row) };
}

export async function cancelTotpSetup(c: Context) {
  const session = await getSessionUser(c);
  if (!session) throw FlutterError.unauthorized();
  const row = await User.findById(session.user.id);
  if (!row) throw FlutterError.unauthorized();
  if (row.totpEnabled) {
    throw FlutterError.conflict("Two-factor authentication is already enabled");
  }
  row.totpSecret = null;
  await row.save();
  return { ok: true };
}

export async function listUsers() {
  const rows = await User.find().sort({ createdAt: -1 });
  return rows.map(publicUser);
}

export async function createUser(body: unknown) {
  const parsed = adminUserCreateSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid user", parsed.error.flatten());
  }
  const passwordError = validatePassword(parsed.data.password);
  if (passwordError) throw FlutterError.validation(passwordError);

  const email = parsed.data.email.toLowerCase();
  const existing = await User.findOne({
    $or: [{ username: parsed.data.username }, { email }],
  });
  if (existing) {
    throw FlutterError.conflict("Username or email is already taken");
  }

  const created = await User.create({
    username: parsed.data.username,
    email,
    passwordHash: await hashPassword(parsed.data.password),
    role: parsed.data.role,
    emailVerified: true,
  });
  return publicUser(created);
}

export async function getUser(id: string) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) throw FlutterError.notFound("User not found");
  const row = await User.findById(id);
  if (!row) throw FlutterError.notFound("User not found");
  return publicUser(row);
}

export async function updateUser(id: string, body: unknown, actorId: string) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) throw FlutterError.notFound("User not found");
  const parsed = adminUserUpdateSchema.safeParse(body);
  if (!parsed.success) {
    throw FlutterError.validation("Invalid user", parsed.error.flatten());
  }

  const row = await User.findById(id);
  if (!row) throw FlutterError.notFound("User not found");

  const nextRole = parsed.data.role;
  if (row.role === "admin" && nextRole === "user") {
    if (id === actorId) {
      throw FlutterError.conflict("You cannot remove your own admin role");
    }
    const admins = await User.countDocuments({ role: "admin" });
    if (admins <= 1) {
      throw FlutterError.conflict("Cannot remove the last administrator");
    }
  }

  const email = parsed.data.email.toLowerCase();
  const clash = await User.findOne({
    _id: { $ne: row._id },
    $or: [{ username: parsed.data.username }, { email }],
  });
  if (clash) {
    throw FlutterError.conflict("Username or email is already taken");
  }

  const password = parsed.data.password?.trim() ?? "";
  if (password) {
    const passwordError = validatePassword(password);
    if (passwordError) throw FlutterError.validation(passwordError);
    row.passwordHash = await hashPassword(password);
  }

  row.username = parsed.data.username;
  row.email = email;
  row.role = nextRole;
  await row.save();
  return publicUser(row);
}

/**
 * Admin → Users → Edit → Delete user.
 *
 * Refuses rather than cascades when deleting would destroy something:
 * - your own account (you'd lock yourself out mid-request),
 * - the last administrator (nobody could manage the panel afterwards),
 * - anyone who still owns servers. Servers hold game data on a node and need
 *   a real teardown, so they must be deleted or moved to another owner first.
 *
 * Everything that only exists for this account goes with it: sessions (so any
 * open browser is signed out on its next request), API keys, one-time SSO
 * links and subuser memberships. Pending invites sent *by* this user stay
 * valid, since the server owner still wants those people. Server activity
 * logs keep their entries for audit.
 */
export async function deleteUser(id: string, actorId: string) {
  if (!/^[a-fA-F0-9]{24}$/.test(id)) throw FlutterError.notFound("User not found");
  const row = await User.findById(id);
  if (!row) throw FlutterError.notFound("User not found");

  if (id === actorId) {
    throw FlutterError.conflict("You cannot delete your own account");
  }
  if (row.role === "admin") {
    const admins = await User.countDocuments({ role: "admin" });
    if (admins <= 1) throw FlutterError.conflict("Cannot delete the last administrator");
  }

  const owned = await Server.countDocuments({ ownerId: row._id });
  if (owned > 0) {
    throw FlutterError.conflict(
      `${row.username} still owns ${owned} server${owned === 1 ? "" : "s"}. Delete them or change their owner first.`,
    );
  }

  // Collect memberships first so each server's activity log can say who left.
  const memberships = await Subuser.find({ userId: row._id }).select("serverId email");

  // Delete the user first: if it fails, nothing else has changed. If a cleanup
  // below fails, the leftovers point at a user that no longer exists, so they
  // can't be used to authenticate.
  await User.deleteOne({ _id: row._id });
  await Promise.all([
    Session.deleteMany({ userId: row._id }),
    ApiKey.deleteMany({ userId: row._id }),
    SsoLoginToken.deleteMany({ userId: row._id }),
    Subuser.deleteMany({ userId: row._id }),
  ]);

  for (const membership of memberships) {
    // Stop live status events for servers they were a subuser on.
    revokeUserServerAccess(row._id.toString(), membership.serverId.toString());
    recordActivity({
      serverId: membership.serverId.toString(),
      event: "user.delete",
      category: "users",
      properties: { email: membership.email },
    });
  }

  return { ok: true, id };
}
