import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { createNodeWebSocket } from "@hono/node-ws";
import type { WSContext } from "hono/ws";
import { FlutterError } from "@flutter-software/shared";
import { signDaemonRequest } from "@flutter-software/shared/ticket";
import { env, requestOrigin } from "./env";
import { panelHealth } from "./health";
import { ensureCsrfCookie, assertCsrf, requireAdmin, requireUser, requireSession, getAuth, withAuthLimits } from "./auth/session";
import * as apiKeys from "./auth/api-keys";
import { bearerApiKey } from "./auth/api-keys";
import * as auth from "./auth/service";
import * as oidc from "./auth/oidc";
import * as ssoLogin from "./auth/sso-login";
import * as admin from "./auth/admin";
import * as daemon from "./daemon";
import * as eggs from "./eggs";
import * as servers from "./servers";
import * as subusers from "./subusers";
import * as schedules from "./schedules";
import * as databases from "./databases";
import * as activity from "./activity";
import * as settings from "./settings";
import * as updater from "./update";
import { Node } from "./db/models";
import { mongoConnected } from "./db/mongoose";
import { isNodeOnline } from "./nodes";
import { verifyConsoleTicket } from "./console-ticket";
import { verifyPanelTicket } from "./panel-ticket";
import { attachPanelSession, detachPanelSession, mintPanelSocket } from "./panel-hub";
import { startPanelLive } from "./panel-live";
import { log } from "./log";
import * as telemetry from "./telemetry";
import * as extensions from "./extensions";
import { idempotency } from "./idempotency";

type Variables = {
  requestId: string;
};

export function createApp() {
  const app = new Hono<{ Variables: Variables }>().basePath("/api/v1");
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

  app.use("*", requestId());
  app.use(
    "*",
    cors({
      origin: env().APP_URL,
      credentials: true,
    }),
  );
  app.use("*", async (c, next) => {
    ensureCsrfCookie(c);
    c.header(
      "Accept-CH",
      "Sec-CH-UA, Sec-CH-UA-Mobile, Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version",
    );
    const method = c.req.method.toUpperCase();
    const path = c.req.path;
    // Cookie is set on this response, so a first-hit POST would fail the
    // header check. Daemon + WS use HMAC tickets instead of the browser cookie.
    const skipCsrf =
      method === "GET" ||
      method === "HEAD" ||
      method === "OPTIONS" ||
      Boolean(bearerApiKey(c)) ||
      path.includes("/daemon/") ||
      path.includes("/ws/") ||
      path.endsWith("/auth/login") ||
      path.endsWith("/auth/register") ||
      path.endsWith("/auth/verify") ||
      path.endsWith("/auth/verify/resend") ||
      path.endsWith("/auth/totp/login") ||
      path.includes("/auth/invite") ||
      path.endsWith("/client/telemetry/error");
    if (!skipCsrf) {
      assertCsrf(c);
    }
    await next();
  });
  app.use("*", async (c, next) => {
    // /health still answers so operators can see mongo: not ok.
    if (!c.req.path.endsWith("/health") && !mongoConnected()) {
      throw FlutterError.internal();
    }
    await next();
  });
  app.use("*", async (c, next) => {
    const auth = await getAuth(c);
    if (!auth) return next();
    return withAuthLimits(auth, () =>
      activity.runActivityContext(
        {
          id: auth.user.id,
          username: auth.user.username,
          kind: "user",
          ip: activity.requestIp(c),
        },
        () => next(),
      ),
    );
  });
  // After CSRF + auth, so a replayed response is only ever served to a request
  // that would have been allowed to run the handler itself.
  app.use("*", idempotency);

  app.onError((error, c) => {
    const requestIdValue = c.get("requestId") ?? "unknown";
    const route = c.req.routePath || c.req.path;
    telemetry.trackApiError(error, route, {
      method: c.req.method,
      requestId: requestIdValue,
    });
    if (error instanceof FlutterError) {
      return c.json(
        {
          error: { code: error.code, message: error.message, details: error.details },
          requestId: requestIdValue,
        },
        error.status as 400 | 401 | 403 | 404 | 409 | 500 | 503,
      );
    }
    log(
      "error",
      error instanceof Error ? error.message : "unknown error",
      {
        requestId: requestIdValue,
        name: error instanceof Error ? error.name : "Error",
        stack: error instanceof Error ? error.stack : undefined,
      },
      { telemetry: false },
    );
    return c.json(
      {
        error: { code: "INTERNAL", message: "Internal server error" },
        requestId: requestIdValue,
      },
      500,
    );
  });

  app.notFound((c) =>
    c.json(
      {
        error: { code: "NOT_FOUND", message: "Not found" },
        requestId: c.get("requestId") ?? "unknown",
      },
      404,
    ),
  );

  app.get("/health", async (c) => {
    const health = await panelHealth(c.get("requestId"));
    // Redis is optional (schedules + sessions live in Mongo). Prisma talks to
    // the same Mongo as Mongoose — if generate is stale, this goes 503.
    return c.json(health, health.ok ? 200 : 503);
  });

  app.get("/auth/setup", async (c) => {
    const setup = await auth.setupStatus();
    return c.json({
      data: {
        ...setup,
        sso: await settings.publicOidc(),
        // Lets /login and /register hide sign-up when an admin turned it off.
        registration: await settings.getRegistration(),
        telemetry: { anonymous: await telemetry.anonymousTelemetryActive() },
      },
    });
  });
  app.get("/auth/me", async (c) => c.json({ data: { user: await auth.me(c) } }));
  app.post("/client/telemetry/error", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    telemetry.trackClientError(body, { userAgent: c.req.header("user-agent") });
    return c.json({ ok: true });
  });
  app.post("/auth/register", async (c) => {
    const result = await auth.register(c, await c.req.json());
    return c.json({ data: result }, 201);
  });
  app.post("/auth/login", async (c) => {
    const result = await auth.login(c, await c.req.json());
    return c.json({ data: result });
  });
  app.get("/auth/oidc/start", (c) => oidc.startOidc(c));
  app.get("/auth/oidc/callback", (c) => oidc.finishOidc(c));
  app.get("/auth/sso", (c) => ssoLogin.consumeSsoLogin(c));
  app.post("/auth/verify", async (c) => {
    const result = await auth.verifyEmail(c, await c.req.json());
    return c.json({ data: result });
  });
  app.post("/auth/verify/resend", async (c) => {
    return c.json({ data: await auth.resendVerification(c, await c.req.json()) });
  });
  app.post("/auth/logout", async (c) => {
    await auth.logout(c);
    return c.json({ data: { ok: true } });
  });
  app.post("/auth/password", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.changePassword(c, await c.req.json()) });
  });
  app.patch("/auth/profile", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.updateProfile(c, await c.req.json()) });
  });
  app.patch("/auth/profile/avatar", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.updateAvatar(c, await c.req.json()) });
  });
  app.get("/users/:id/avatar", async (c) => {
    await requireUser(c);
    const file = await auth.getAvatar(c.req.param("id"));
    if (!file) return c.body("", 404);
    c.header("Content-Type", file.mime);
    c.header("Cache-Control", "private, max-age=31536000, immutable");
    return c.body(new Uint8Array(file.data));
  });
  app.get("/auth/sessions", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.listSessions(c) });
  });
  app.delete("/auth/sessions/:id", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.revokeSession(c, c.req.param("id")) });
  });
  app.post("/auth/totp/setup", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.setupTotp(c, await c.req.json()) });
  });
  app.post("/auth/totp/enable", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.enableTotp(c, await c.req.json()) });
  });
  app.post("/auth/totp/disable", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.disableTotp(c, await c.req.json()) });
  });
  app.post("/auth/totp/cancel", async (c) => {
    await requireUser(c);
    return c.json({ data: await auth.cancelTotpSetup(c) });
  });
  app.get("/account/api-keys", async (c) => {
    const session = await requireSession(c);
    return c.json({ data: await apiKeys.listApiKeys(session.user.id, session.user.role === "admin") });
  });
  app.post("/account/api-keys", async (c) => {
    const session = await requireSession(c);
    return c.json({ data: await apiKeys.createApiKey(session.user, await c.req.json(), activity.requestIp(c)) }, 201);
  });
  app.delete("/account/api-keys/:id", async (c) => {
    const session = await requireSession(c);
    return c.json({ data: await apiKeys.destroyApiKey(session.user.id, c.req.param("id")) });
  });
  app.post("/auth/totp/login", async (c) => {
    const result = await auth.loginWithTotp(c, await c.req.json());
    return c.json({ data: result });
  });
  app.get("/auth/invite/:token", async (c) => c.json({ data: await subusers.peekInvite(c.req.param("token")) }));
  app.post("/auth/invite/complete", async (c) => {
    const result = await subusers.completeInvite(c, await c.req.json());
    return c.json({ data: result }, 201);
  });

  app.get("/daemon/configuration", async (c) => c.json({ data: await daemon.configuration(c) }));
  app.post("/daemon/heartbeat", async (c) => c.json({ data: await daemon.heartbeat(c) }));
  app.post("/daemon/sftp/auth", async (c) => c.json({ data: await daemon.authenticateSftp(c) }));
  app.post("/daemon/errors", async (c) => c.json({ data: await daemon.reportErrors(c) }));
  app.post("/daemon/servers/:uuid/state", async (c) =>
    c.json({ data: await daemon.applyServerState(c, c.req.param("uuid")) }),
  );

  app.get("/client/panel/socket", async (c) => {
    const session = await requireSession(c);
    const origin = requestOrigin({
      host: c.req.header("x-forwarded-host") || c.req.header("host"),
      proto: c.req.header("x-forwarded-proto"),
    });
    return c.json({ data: mintPanelSocket(session.user.id, origin) });
  });
  app.get("/client/servers", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        servers: await servers.listClientServers(session.user.id, session.user.role === "admin"),
      },
    });
  });
  app.get("/client/servers/:id", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        server: await servers.getClientServer(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
        ),
      },
    });
  });
  app.post("/client/servers/:id/power", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        server: await servers.powerServer(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
          await c.req.json(),
        ),
      },
    });
  });
  app.patch("/client/servers/:id", async (c) => {
    const session = await requireUser(c);
    const access = await servers.requireAccess(
      c.req.param("id"),
      session.user.id,
      session.user.role === "admin",
    );
    const body = (await c.req.json()) as Record<string, unknown>;
    if (body.name !== undefined || body.description !== undefined) {
      servers.assertPerm(access, "settings.rename");
    }
    if (body.environment !== undefined) {
      servers.assertPerm(access, "startup.update");
    }
    const allowed =
      session.user.role === "admin"
        ? body
        : {
            name: body.name,
            description: body.description,
            environment: body.environment,
          };
    return c.json({
      data: { server: await servers.updateServer(c.req.param("id"), allowed, session.user.id) },
    });
  });
  app.post("/client/servers/:id/install", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        server: await servers.reinstallServer(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
        ),
      },
    });
  });
  app.get("/client/servers/:id/console/socket", async (c) => {
    const session = await requireUser(c);
    const origin = requestOrigin({
      host: c.req.header("x-forwarded-host") || c.req.header("host"),
      proto: c.req.header("x-forwarded-proto"),
    });
    return c.json({
      data: await servers.consoleSocket(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        origin,
      ),
    });
  });
  app.get("/client/servers/:id/console", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await servers.serverLogs(c.req.param("id"), session.user.id, session.user.role === "admin"),
    });
  });
  app.post("/client/servers/:id/command", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await servers.serverCommand(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        await c.req.json(),
      ),
    });
  });
  app.post("/client/servers/:id/files", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await servers.serverFiles(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        await c.req.json(),
      ),
    });
  });
  app.get("/client/servers/:id/files/download", async (c) => {
    const session = await requireUser(c);
    const names = (c.req.queries("names") ?? []).map((value) => value.trim()).filter(Boolean);
    const started = Date.now();
    const itemCount = names.length || 1;
    try {
      const file = await servers.downloadServerFiles(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        c.req.query("path") || "/",
        names,
      );
      telemetry.trackDownload({
        outcome: "success",
        kind: file.mime.includes("zip") ? "zip" : "file",
        bytes: file.body.length,
        itemCount,
        durationMs: Date.now() - started,
      });
      const ascii = file.filename.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "");
      c.header("Content-Type", file.mime);
      c.header("Content-Length", String(file.body.length));
      c.header(
        "Content-Disposition",
        `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
      );
      return c.body(new Uint8Array(file.body));
    } catch (error) {
      telemetry.trackDownload({
        outcome: "fail",
        kind: itemCount > 1 ? "zip" : "file",
        itemCount,
        durationMs: Date.now() - started,
        error,
      });
      throw error;
    }
  });
  app.post("/client/servers/:id/backups", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await servers.serverBackups(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        await c.req.json(),
      ),
    });
  });
  app.get("/client/servers/:id/databases", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await databases.listServerDatabases(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.post("/client/servers/:id/databases", async (c) => {
    const session = await requireUser(c);
    return c.json(
      {
        data: {
          database: await databases.createServerDatabase(
            c.req.param("id"),
            session.user.id,
            session.user.role === "admin",
            await c.req.json(),
          ),
        },
      },
      201,
    );
  });
  app.post("/client/servers/:id/databases/:databaseId/rotate", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        database: await databases.rotateServerDatabase(
          c.req.param("id"),
          c.req.param("databaseId"),
          session.user.id,
          session.user.role === "admin",
        ),
      },
    });
  });
  app.delete("/client/servers/:id/databases/:databaseId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await databases.deleteServerDatabase(
        c.req.param("id"),
        c.req.param("databaseId"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.get("/client/servers/:id/network", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        allocations: await servers.serverNetwork(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
        ),
      },
    });
  });
  app.patch("/client/servers/:id/network/:allocationId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: {
        allocations: await servers.updateServerAllocation(
          c.req.param("id"),
          c.req.param("allocationId"),
          session.user.id,
          session.user.role === "admin",
          await c.req.json(),
        ),
      },
    });
  });
  app.get("/client/servers/:id/users", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await subusers.listSubusers(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.get("/client/servers/:id/users/search", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await subusers.searchUsers(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
        c.req.query("q") ?? "",
      ),
    });
  });
  app.post("/client/servers/:id/users", async (c) => {
    const session = await requireUser(c);
    return c.json(
      {
        data: await subusers.createSubuser(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
          await c.req.json(),
          session.user.username,
        ),
      },
      201,
    );
  });
  app.patch("/client/servers/:id/users/:subId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await subusers.updateSubuser(
        c.req.param("id"),
        c.req.param("subId"),
        session.user.id,
        session.user.role === "admin",
        await c.req.json(),
      ),
    });
  });
  app.post("/client/servers/:id/users/:subId/invite", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await subusers.resendSubuserInvite(
        c.req.param("id"),
        c.req.param("subId"),
        session.user.id,
        session.user.role === "admin",
        session.user.username,
      ),
    });
  });
  app.delete("/client/servers/:id/users/:subId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await subusers.deleteSubuser(
        c.req.param("id"),
        c.req.param("subId"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.get("/client/servers/:id/schedules", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await schedules.listSchedules(
        c.req.param("id"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.post("/client/servers/:id/schedules", async (c) => {
    const session = await requireUser(c);
    return c.json(
      {
        data: await schedules.createSchedule(
          c.req.param("id"),
          session.user.id,
          session.user.role === "admin",
          await c.req.json(),
        ),
      },
      201,
    );
  });
  app.patch("/client/servers/:id/schedules/:scheduleId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await schedules.updateSchedule(
        c.req.param("id"),
        c.req.param("scheduleId"),
        session.user.id,
        session.user.role === "admin",
        await c.req.json(),
      ),
    });
  });
  app.post("/client/servers/:id/schedules/:scheduleId/run", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await schedules.runScheduleNow(
        c.req.param("id"),
        c.req.param("scheduleId"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.delete("/client/servers/:id/schedules/:scheduleId", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await schedules.deleteSchedule(
        c.req.param("id"),
        c.req.param("scheduleId"),
        session.user.id,
        session.user.role === "admin",
      ),
    });
  });
  app.get("/client/servers/:id/activity", async (c) => {
    const session = await requireUser(c);
    await servers.requireAccess(c.req.param("id"), session.user.id, session.user.role === "admin", "activity.read");
    return c.json({
      data: await activity.listActivity(c.req.param("id"), {
        category: c.req.query("category") ?? undefined,
        actor: c.req.query("actor") ?? undefined,
        q: c.req.query("q") ?? undefined,
        cursor: c.req.query("cursor") ?? undefined,
      }),
    });
  });

  app.get("/branding", async (c) => c.json({ data: await settings.getPublicBranding() }));
  app.get("/branding/logo", async (c) => {
    const file = await settings.getLogo();
    if (!file) return c.body("", 404);
    c.header("Content-Type", file.mime);
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(new Uint8Array(file.data));
  });
  app.get("/admin/settings", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.getSettings() });
  });
  app.patch("/admin/settings", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.updateSettings(await c.req.json()) });
  });
  app.patch("/admin/settings/branding", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.updateBranding(await c.req.json()) });
  });
  app.get("/admin/settings/update", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await updater.getUpdateStatus() });
  });
  app.post("/admin/settings/update", async (c) => {
    await requireAdmin(c);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({
      data: await updater.startUpdate({
        applySchema: body.applySchema !== false,
        restartDaemon: body.restartDaemon !== false,
      }),
    });
  });
  app.post("/admin/settings/smtp/test", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.testSmtp(await c.req.json()) });
  });
  app.patch("/admin/settings/oidc", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.updateOidc(await c.req.json()) });
  });
  app.patch("/admin/settings/registration", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.updateRegistration(await c.req.json()) });
  });
  app.patch("/admin/settings/telemetry", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await settings.updateTelemetry(await c.req.json()) });
  });
  app.post("/admin/settings/oidc/test", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await oidc.testOidcDiscovery(await c.req.json()) });
  });
  // Application (admin) API keys. These deliberately require a signed-in
  // browser session rather than requireAdmin(): an application key must never
  // be able to mint or revoke other keys, and "/admin/api-keys" is not covered
  // by any application scope, so requireAdmin() would let any key through.
  const requireAdminSession = async (c: Context) => {
    const session = await requireSession(c);
    if (session.user.role !== "admin") throw FlutterError.forbidden();
    return session;
  };
  app.get("/admin/api-keys", async (c) => {
    await requireAdminSession(c);
    return c.json({ data: await apiKeys.listApplicationKeys() });
  });
  app.post("/admin/api-keys", async (c) => {
    const session = await requireAdminSession(c);
    return c.json(
      { data: await apiKeys.createApplicationKey(session.user, await c.req.json(), activity.requestIp(c)) },
      201,
    );
  });
  app.delete("/admin/api-keys/:id", async (c) => {
    await requireAdminSession(c);
    return c.json({ data: await apiKeys.revokeApplicationKey(c.req.param("id")) });
  });

  // Extensions. Enabling one grants its code access to users' servers through
  // the bridge, so like API keys these need a signed-in admin session.
  app.get("/admin/extensions", async (c) => {
    await requireAdminSession(c);
    return c.json({ data: await extensions.listAdminExtensions() });
  });
  app.post("/admin/extensions/rescan", async (c) => {
    await requireAdminSession(c);
    return c.json({ data: await extensions.listAdminExtensions({ fresh: true }) });
  });
  app.post("/admin/extensions/:id/enable", async (c) => {
    const session = await requireAdminSession(c);
    return c.json({ data: await extensions.enableExtension(c.req.param("id"), session.user.id) });
  });
  app.post("/admin/extensions/:id/disable", async (c) => {
    const session = await requireAdminSession(c);
    return c.json({ data: await extensions.disableExtension(c.req.param("id"), session.user.id) });
  });
  app.post("/admin/extensions/upload", async (c) => {
    const session = await requireAdminSession(c);
    // Body is the raw .zip (streamed, never buffered); `?replace=1` confirms an update.
    const replace = c.req.query("replace") === "1";
    return c.json({ data: await extensions.installExtensionFromUpload(c.req.raw, replace, session.user.id) }, 201);
  });
  app.delete("/admin/extensions/:id", async (c) => {
    const session = await requireAdminSession(c);
    return c.json({ data: await extensions.uninstallExtension(c.req.param("id"), session.user.id) });
  });
  app.get("/admin/extensions/:id/download", async (c) => {
    await requireAdminSession(c);
    const zip = await extensions.exportExtension(c.req.param("id"));
    return c.body(new Uint8Array(zip.body), 200, {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${zip.fileName}"`,
    });
  });
  app.get("/client/servers/:id/extensions", async (c) => {
    const session = await requireUser(c);
    return c.json({
      data: await extensions.extensionsForServer(c.req.param("id"), session.user.id, session.user.role === "admin"),
    });
  });
  // Public on purpose: sandboxed frames can't send cookies. Only enabled
  // extensions are served, always with a CSP sandbox (see extensions.ts).
  app.get("/extensions/sdk.js", (c) => {
    return c.body(extensions.extensionSdk(), 200, {
      ...extensions.EXTENSION_ASSET_HEADERS,
      "Content-Type": "text/javascript; charset=utf-8",
    });
  });
  app.get("/extensions/:id/pages/:pageId", async (c) => {
    // ?theme= lets the page paint with the panel's color-scheme from the first frame (no white flash).
    const html = await extensions.renderExtensionPage(c.req.param("id"), c.req.param("pageId"), c.req.query("theme"));
    return c.body(html, 200, { ...extensions.EXTENSION_ASSET_HEADERS, "Content-Type": "text/html; charset=utf-8" });
  });
  app.get("/extensions/:id/assets/*", async (c) => {
    const prefix = `/api/v1/extensions/${c.req.param("id")}/assets/`;
    const rel = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    const asset = await extensions.readExtensionAsset(c.req.param("id"), rel, { build: c.req.query("build") === "1" });
    // Assets are revalidated on every load (Cache-Control: no-cache); an ETag
    // turns repeat loads of big bundles into a 304.
    const etag = `"${createHash("sha1").update(asset.body).digest("base64url")}"`;
    const headers = { ...extensions.EXTENSION_ASSET_HEADERS, ETag: etag };
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
    return c.body(new Uint8Array(asset.body), 200, { ...headers, "Content-Type": asset.contentType });
  });
  app.get("/admin/users", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { users: await auth.listUsers() } });
  });
  app.post("/admin/users", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { user: await auth.createUser(await c.req.json()) } }, 201);
  });
  app.post("/admin/users/sso", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await ssoLogin.mintSsoLoginFromRequest(c) }, 201);
  });
  app.post("/admin/users/:id/sso", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await ssoLogin.mintSsoLoginFromRequest(c, c.req.param("id")) }, 201);
  });
  app.get("/admin/users/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { user: await auth.getUser(c.req.param("id")) } });
  });
  app.patch("/admin/users/:id", async (c) => {
    const session = await requireAdmin(c);
    return c.json({
      data: { user: await auth.updateUser(c.req.param("id"), await c.req.json(), session.user.id) },
    });
  });
  app.delete("/admin/users/:id", async (c) => {
    const session = await requireAdmin(c);
    return c.json({ data: await auth.deleteUser(c.req.param("id"), session.user.id) });
  });
  app.get("/admin/locations", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { locations: await admin.listLocations() } });
  });
  app.post("/admin/locations", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { location: await admin.createLocation(await c.req.json()) } }, 201);
  });
  app.get("/admin/locations/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { location: await admin.getLocation(c.req.param("id")) } });
  });
  app.patch("/admin/locations/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { location: await admin.updateLocation(c.req.param("id"), await c.req.json()) } });
  });
  app.delete("/admin/locations/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await admin.deleteLocation(c.req.param("id")) });
  });
  app.get("/admin/database-hosts", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { hosts: await databases.listHosts() } });
  });
  app.post("/admin/database-hosts", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { host: await databases.createHost(await c.req.json()) } }, 201);
  });
  app.post("/admin/database-hosts/test", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await databases.testConnection(await c.req.json()) });
  });
  app.get("/admin/database-hosts/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { host: await databases.getHost(c.req.param("id")) } });
  });
  app.patch("/admin/database-hosts/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { host: await databases.updateHost(c.req.param("id"), await c.req.json()) } });
  });
  app.post("/admin/database-hosts/:id/test", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await databases.testHost(c.req.param("id")) });
  });
  app.delete("/admin/database-hosts/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await databases.deleteHost(c.req.param("id")) });
  });
  app.get("/admin/nodes", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { nodes: await admin.listNodes() } });
  });
  app.post("/admin/nodes", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await admin.createNode(await c.req.json()) }, 201);
  });
  app.get("/admin/nodes/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { node: await admin.getNode(c.req.param("id")) } });
  });
  app.patch("/admin/nodes/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { node: await admin.updateNode(c.req.param("id"), await c.req.json()) } });
  });
  app.get("/admin/nodes/:id/config", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await daemon.getNodeDaemonConfig(c.req.param("id")) });
  });
  app.get("/admin/nodes/:id/health", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await daemon.probeNodeHealth(c.req.param("id")) });
  });
  app.put("/admin/nodes/:id/config", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await daemon.saveNodeDaemonConfig(c.req.param("id"), await c.req.json()) });
  });
  app.get("/admin/nodes/:id/allocations", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { allocations: await admin.listAllocations(c.req.param("id")) } });
  });
  app.post("/admin/nodes/:id/allocations", async (c) => {
    await requireAdmin(c);
    return c.json(
      { data: { allocations: await admin.createAllocations(c.req.param("id"), await c.req.json()) } },
      201,
    );
  });
  app.delete("/admin/nodes/:id/allocations/:allocationId", async (c) => {
    await requireAdmin(c);
    return c.json({
      data: await admin.deleteAllocation(c.req.param("id"), c.req.param("allocationId")),
    });
  });
  app.delete("/admin/nodes/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await admin.deleteNode(c.req.param("id")) });
  });
  app.post("/admin/nodes/:id/token", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await admin.revealDaemonToken(c.req.param("id")) });
  });
  app.get("/admin/nests", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { nests: await eggs.listNests() } });
  });
  app.post("/admin/nests", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { nest: await eggs.createNest(await c.req.json()) } }, 201);
  });
  app.get("/admin/nests/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { nest: await eggs.getNest(c.req.param("id")) } });
  });
  app.patch("/admin/nests/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { nest: await eggs.updateNest(c.req.param("id"), await c.req.json()) } });
  });
  app.delete("/admin/nests/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await eggs.deleteNest(c.req.param("id")) });
  });
  app.post("/admin/eggs/import", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { egg: await eggs.importEgg(await c.req.json()) } }, 201);
  });
  app.post("/admin/eggs", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { egg: await eggs.createEgg(await c.req.json()) } }, 201);
  });
  app.get("/admin/eggs/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { egg: await eggs.getEgg(c.req.param("id")) } });
  });
  // Download an egg as PTDL_v2 JSON (re-importable here, or into Pterodactyl / Pelican).
  app.get("/admin/eggs/:id/export", async (c) => {
    await requireAdmin(c);
    const file = await eggs.exportEgg(c.req.param("id"));
    return c.body(file.body, 200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file.fileName}"`,
      "Cache-Control": "no-store",
    });
  });
  app.patch("/admin/eggs/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: { egg: await eggs.updateEgg(c.req.param("id"), await c.req.json()) } });
  });
  app.delete("/admin/eggs/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await eggs.deleteEgg(c.req.param("id")) });
  });
  app.get("/admin/servers", async (c) => {
    const session = await requireAdmin(c);
    return c.json({
      data: { servers: await servers.listClientServers(session.user.id, true) },
    });
  });
  app.post("/admin/servers", async (c) => {
    const session = await requireAdmin(c);
    return c.json({ data: { server: await servers.createServer(await c.req.json(), session.user.id) } }, 201);
  });
  app.get("/admin/servers/:id", async (c) => {
    const session = await requireAdmin(c);
    return c.json({
      data: { server: await servers.getClientServer(c.req.param("id"), session.user.id, true) },
    });
  });
  app.patch("/admin/servers/:id", async (c) => {
    const session = await requireAdmin(c);
    return c.json({
      data: { server: await servers.updateServer(c.req.param("id"), await c.req.json(), session.user.id) },
    });
  });
  app.post("/admin/servers/:id/install", async (c) => {
    const session = await requireAdmin(c);
    return c.json({
      data: { server: await servers.reinstallServer(c.req.param("id"), session.user.id, true) },
    });
  });
  app.delete("/admin/servers/:id", async (c) => {
    await requireAdmin(c);
    return c.json({ data: await servers.deleteServer(c.req.param("id")) });
  });

  app.get(
    "/ws/panel",
    upgradeWebSocket((c) => {
      const claims = verifyPanelTicket(env().SESSION_SECRET, c.req.query("token"));
      return {
        onOpen(_event, ws) {
          if (!claims) {
            sendClient(ws, { event: "error", data: "Invalid or expired panel ticket" });
            ws.close();
            return;
          }
          void attachPanelSession(ws, claims.userId).then((session) => {
            if (!session && Number(ws.readyState) === 1) ws.close();
          });
        },
        onClose(_event, ws) {
          detachPanelSession(ws);
        },
        onError(_event, ws) {
          detachPanelSession(ws);
        },
      };
    }),
  );

  app.get(
    "/ws/console",
    upgradeWebSocket((c) => {
      const claims = verifyConsoleTicket(env().SESSION_SECRET, c.req.query("token"));
      let daemonWs: WebSocket | null = null;
      const queued: string[] = [];
      return {
        onOpen(_event, ws) {
          if (!claims) {
            sendClient(ws, { event: "error", data: "Invalid or expired console ticket" });
            ws.close();
            return;
          }
          // Browser talks to the panel; we open a second socket to the node.
          // Queue outbound frames until that handshake finishes so typed
          // commands aren't dropped on a slow daemon.
          void connectDaemonConsole(claims, ws, (socket) => {
            daemonWs = socket;
            const flush = () => {
              for (const message of queued) socket.send(message);
              queued.length = 0;
            };
            socket.addEventListener("open", flush);
            if (socket.readyState === WebSocket.OPEN) flush();
          });
        },
        onMessage(event) {
          const payload = String(event.data);
          if (daemonWs && daemonWs.readyState === WebSocket.OPEN) {
            daemonWs.send(payload);
            return;
          }
          queued.push(payload);
        },
        onClose() {
          daemonWs?.close();
        },
        onError() {
          daemonWs?.close();
        },
      };
    }),
  );

  startPanelLive();
  return { app, injectWebSocket };
}

function sendClient(ws: WSContext, payload: { event: string; data: string }) {
  if (Number(ws.readyState) !== 1) return;
  ws.send(JSON.stringify(payload));
}

function wsText(data: unknown) {
  if (typeof data === "string") return data;
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data);
}

async function connectDaemonConsole(
  claims: { uuid: string; nodeId: string },
  ws: WSContext,
  setDaemon: (socket: WebSocket) => void,
) {
  const node = await Node.findById(claims.nodeId);
  if (!node || !isNodeOnline(node.lastHeartbeatAt) || !node.daemonListenUrl) {
    sendClient(ws, { event: "error", data: "Node daemon is offline" });
    return;
  }
  const ticket = signDaemonRequest(env().DAEMON_REQUEST_SECRET, {
    nodeId: claims.nodeId,
    serverUuid: claims.uuid,
    op: "console",
    ttlMs: 10 * 60_000,
  });
  // ^http → ws also turns https into wss. Don't replace inside the hostname.
  const base = node.daemonListenUrl.replace(/\/+$/, "").replace(/^http/, "ws");
  const daemonWs = new WebSocket(
    `${base}/v1/servers/${claims.uuid}/console?ticket=${encodeURIComponent(ticket)}`,
  );
  setDaemon(daemonWs);
  daemonWs.addEventListener("message", (event) => {
    if (Number(ws.readyState) === 1) ws.send(wsText(event.data));
  });
  daemonWs.addEventListener("close", () => {
    sendClient(ws, { event: "error", data: "Lost connection to the daemon console" });
  });
  daemonWs.addEventListener("error", () => {
    sendClient(ws, { event: "error", data: "Lost connection to the daemon console" });
  });
}
