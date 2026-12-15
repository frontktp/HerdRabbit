import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  InputValidationError,
  ALLOWED_KEYS,
  validation,
} from "./herdr-client.mjs";
import { PasswordAttemptsByKey, PasswordAuth, cookieValue } from "./password-auth.mjs";
import { browserLabel, passkeyLabel } from "./passkey-auth.mjs";
import { OutputRevisions } from "./output-revisions.mjs";
import { attachTerminalWebSocket } from "./terminal-websocket.mjs";
import {
  HttpError, acceptUpload, aiAccountRoute, decodePaneId, readJsonBody, sendEmpty, sendJson,
} from "./http-basics.mjs";
import { createPaneRoutes, outputReadLines, outputWindow } from "./pane-routes.mjs";
import {
  PEER_ADDRESS_HEADER, PEER_LOGIN_HEADER,
  isLoopbackSocket, nearestForwardedAddress, normalizeLogin, socketAddress,
} from "./peer-identity.mjs";
import { terminalOutputWatcher } from "./terminal-output-watch.mjs";
import { validateTransferName } from "./file-store.mjs";
import { fileAccessError, listDirectory, openFile, validateBrowsePath, directoryFingerprint, refuseProtected } from "./file-browser.mjs";
import { defaultProtectedPaths } from "./protected-paths.mjs";
import { MAX_TEXT_PREVIEW_BYTES, inlineTypeFor, isMarkdown } from "../public/file-preview.js";
import { renderMarkdown } from "./markdown.mjs";
import { assertInsideRoot, opensAsSite, siteBase, siteContentSecurityPolicy, siteContentType, siteOf, siteRelativePath } from "./site-preview.mjs";
import { secretPrompt } from "./secret-prompt.mjs";
import { agentCommand } from "./agent-launch.mjs";
import { canResume, resumeCommand } from "./agent-sessions.mjs";
import { existingFolder, invalidFolder, isFolderRequest, projectFolder } from "./project-folder.mjs";
import { validateServerProfile } from "./server-profiles.mjs";
import { ConversationMonitor } from "./conversation/monitor.mjs";
import { ConversationService } from "./conversation/service.mjs";
import { errorResponse } from "./error-response.mjs";
import { PromptService } from "./prompt/service.mjs";
import { SlashCommandCatalog } from "./slash-commands.mjs";
import { WbsService } from "./wbs.mjs";
import { runLimiter } from "./app-update.mjs";
import {
  HERDRABBIT_ID, cleanPluginState, validateLogLimit, validatePluginActionId, validatePluginId, validatePluginPaneId,
  validatePluginRef, validatePluginSource,
} from "./herdr-plugins.mjs";
import { marketplaceQuery } from "./plugin-marketplace.mjs";
import { CONFIG_BODY_BYTES, herdrSettingsRoute } from "./herdr-settings.mjs";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const SIMPLEWEBAUTHN_BROWSER_BUNDLE = fileURLToPath(new URL(
  "../node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js",
  import.meta.url,
));
const STATIC_FILES = new Map([
  ["/ui/index.html", { path: `${PUBLIC_DIR}/ui/index.html`, type: "text/html; charset=utf-8" }],
  ["/ui/ui.css", { path: `${PUBLIC_DIR}/ui/ui.css`, type: "text/css; charset=utf-8" }],
  ["/ui/tokens.css", { path: `${PUBLIC_DIR}/ui/tokens.css`, type: "text/css; charset=utf-8" }],
  ["/ui/base.css", { path: `${PUBLIC_DIR}/ui/base.css`, type: "text/css; charset=utf-8" }],
  ["/ui/components.css", { path: `${PUBLIC_DIR}/ui/components.css`, type: "text/css; charset=utf-8" }],
  ["/ui/examples.css", { path: `${PUBLIC_DIR}/ui/examples.css`, type: "text/css; charset=utf-8" }],
  ["/ui/examples.js", { path: `${PUBLIC_DIR}/ui/examples.js`, type: "text/javascript; charset=utf-8" }],
  ["/", { path: `${PUBLIC_DIR}/index.html`, type: "text/html; charset=utf-8" }],
  ["/app.js", { path: `${PUBLIC_DIR}/app.js`, type: "text/javascript; charset=utf-8" }],
  ["/path-links.js", { path: `${PUBLIC_DIR}/path-links.js`, type: "text/javascript; charset=utf-8" }],
  ["/app-update.js", { path: `${PUBLIC_DIR}/app-update.js`, type: "text/javascript; charset=utf-8" }],
  ["/api-client.js", { path: `${PUBLIC_DIR}/api-client.js`, type: "text/javascript; charset=utf-8" }],
  ["/agents.js", { path: `${PUBLIC_DIR}/agents.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-links.js", { path: `${PUBLIC_DIR}/terminal-links.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-connection.js", { path: `${PUBLIC_DIR}/terminal-connection.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-status.js", { path: `${PUBLIC_DIR}/terminal-status.js`, type: "text/javascript; charset=utf-8" }],
  ["/xterm-terminal.js", { path: `${PUBLIC_DIR}/xterm-terminal.js`, type: "text/javascript; charset=utf-8" }],
  ["/mirror-input.js", { path: `${PUBLIC_DIR}/mirror-input.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-widths.js", { path: `${PUBLIC_DIR}/terminal-widths.js`, type: "text/javascript; charset=utf-8" }],
  ["/touch-scroll.js", { path: `${PUBLIC_DIR}/touch-scroll.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-selection.js", { path: `${PUBLIC_DIR}/terminal-selection.js`, type: "text/javascript; charset=utf-8" }],
  ["/pane-grid.js", { path: `${PUBLIC_DIR}/pane-grid.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-find.js", { path: `${PUBLIC_DIR}/terminal-find.js`, type: "text/javascript; charset=utf-8" }],
  ["/vendor/xterm.mjs", { path: `${PUBLIC_DIR}/vendor/xterm.mjs`, type: "text/javascript; charset=utf-8" }],
  ["/vendor/xterm.css", { path: `${PUBLIC_DIR}/vendor/xterm.css`, type: "text/css; charset=utf-8" }],
  ["/key-combinations.js", { path: `${PUBLIC_DIR}/key-combinations.js`, type: "text/javascript; charset=utf-8" }],
  ["/file-preview.js", { path: `${PUBLIC_DIR}/file-preview.js`, type: "text/javascript; charset=utf-8" }],
  ["/composer-at-files.js", { path: `${PUBLIC_DIR}/composer-at-files.js`, type: "text/javascript; charset=utf-8" }],
  ["/composer-popup.js", { path: `${PUBLIC_DIR}/composer-popup.js`, type: "text/javascript; charset=utf-8" }],
  ["/composer-slash.js", { path: `${PUBLIC_DIR}/composer-slash.js`, type: "text/javascript; charset=utf-8" }],
  ["/ui-model.js", { path: `${PUBLIC_DIR}/ui-model.js`, type: "text/javascript; charset=utf-8" }],
  ["/pane-preference.js", { path: `${PUBLIC_DIR}/pane-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/browse-preference.js", { path: `${PUBLIC_DIR}/browse-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/workspace-preference.js", { path: `${PUBLIC_DIR}/workspace-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/terminal-preference.js", { path: `${PUBLIC_DIR}/terminal-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/completion-preference.js", { path: `${PUBLIC_DIR}/completion-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/enter-key-preference.js", { path: `${PUBLIC_DIR}/enter-key-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/swipe-dismiss.js", { path: `${PUBLIC_DIR}/swipe-dismiss.js`, type: "text/javascript; charset=utf-8" }],
  ["/pane-rename.js", { path: `${PUBLIC_DIR}/pane-rename.js`, type: "text/javascript; charset=utf-8" }],
  ["/sidebar-drag.js", { path: `${PUBLIC_DIR}/sidebar-drag.js`, type: "text/javascript; charset=utf-8" }],
  ["/view-split.js", { path: `${PUBLIC_DIR}/view-split.js`, type: "text/javascript; charset=utf-8" }],
  ["/input-history-preference.js", { path: `${PUBLIC_DIR}/input-history-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/composer-draft-preference.js", { path: `${PUBLIC_DIR}/composer-draft-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/secret-prompt.js", { path: `${PUBLIC_DIR}/secret-prompt.js`, type: "text/javascript; charset=utf-8" }],
  ["/key-bar-preference.js", { path: `${PUBLIC_DIR}/key-bar-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/key-bar.css", { path: `${PUBLIC_DIR}/key-bar.css`, type: "text/css; charset=utf-8" }],
  ["/launch-session.js", { path: `${PUBLIC_DIR}/launch-session.js`, type: "text/javascript; charset=utf-8" }],
  ["/push-notifications.js", { path: `${PUBLIC_DIR}/push-notifications.js`, type: "text/javascript; charset=utf-8" }],
  ["/lens-preference.js", { path: `${PUBLIC_DIR}/lens-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat-width-preference.js", { path: `${PUBLIC_DIR}/chat-width-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/settings-pages.js", { path: `${PUBLIC_DIR}/settings-pages.js`, type: "text/javascript; charset=utf-8" }],
  ["/files-preference.js", { path: `${PUBLIC_DIR}/files-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/markdown.js", { path: `${PUBLIC_DIR}/chat/markdown.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/code-highlight.js", { path: `${PUBLIC_DIR}/chat/code-highlight.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/diff.js", { path: `${PUBLIC_DIR}/chat/diff.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/work-blocks.js", { path: `${PUBLIC_DIR}/chat/work-blocks.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/conversation-refresh.js", { path: `${PUBLIC_DIR}/chat/conversation-refresh.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/chat-view.js", { path: `${PUBLIC_DIR}/chat/chat-view.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/chat-find.js", { path: `${PUBLIC_DIR}/chat/chat-find.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/copy-menu.js", { path: `${PUBLIC_DIR}/chat/copy-menu.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/chat-view.css", { path: `${PUBLIC_DIR}/chat/chat-view.css`, type: "text/css; charset=utf-8" }],
  ["/chat/chat-activity.js", { path: `${PUBLIC_DIR}/chat/chat-activity.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/prompt-card.js", { path: `${PUBLIC_DIR}/chat/prompt-card.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/prompt-card.css", { path: `${PUBLIC_DIR}/chat/prompt-card.css`, type: "text/css; charset=utf-8" }],
  ["/chat/chat-images.js", { path: `${PUBLIC_DIR}/chat/chat-images.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/image-viewer.js", { path: `${PUBLIC_DIR}/chat/image-viewer.js`, type: "text/javascript; charset=utf-8" }],
  ["/chat/chat-images.css", { path: `${PUBLIC_DIR}/chat/chat-images.css`, type: "text/css; charset=utf-8" }],
  ["/chat-font-preference.js", { path: `${PUBLIC_DIR}/chat-font-preference.js`, type: "text/javascript; charset=utf-8" }],
  ["/wbs/wbs-model.js", { path: `${PUBLIC_DIR}/wbs/wbs-model.js`, type: "text/javascript; charset=utf-8" }],
  ["/wbs/wbs-view.js", { path: `${PUBLIC_DIR}/wbs/wbs-view.js`, type: "text/javascript; charset=utf-8" }],
  ["/wbs/wbs-view.css", { path: `${PUBLIC_DIR}/wbs/wbs-view.css`, type: "text/css; charset=utf-8" }],
  ["/htop/htop-model.js", { path: `${PUBLIC_DIR}/htop/htop-model.js`, type: "text/javascript; charset=utf-8" }],
  ["/htop/htop-view.js", { path: `${PUBLIC_DIR}/htop/htop-view.js`, type: "text/javascript; charset=utf-8" }],
  ["/htop/htop-view.css", { path: `${PUBLIC_DIR}/htop/htop-view.css`, type: "text/css; charset=utf-8" }],
  ["/vendor/simplewebauthn-browser.js", { path: SIMPLEWEBAUTHN_BROWSER_BUNDLE, type: "text/javascript; charset=utf-8" }],
  ["/theme.js", { path: `${PUBLIC_DIR}/theme.js`, type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { path: `${PUBLIC_DIR}/styles.css`, type: "text/css; charset=utf-8" }],
  ["/speech-recognition.js", { path: `${PUBLIC_DIR}/speech-recognition.js`, type: "text/javascript; charset=utf-8" }],
  ["/manifest.webmanifest", { path: `${PUBLIC_DIR}/manifest.webmanifest`, type: "application/manifest+json; charset=utf-8" }],
  ["/sw.js", { path: `${PUBLIC_DIR}/sw.js`, type: "text/javascript; charset=utf-8" }],
  ["/favicon.ico", { path: `${PUBLIC_DIR}/favicon.ico`, type: "image/x-icon" }],
  ["/icons/favicon.svg", { path: `${PUBLIC_DIR}/icons/favicon.svg`, type: "image/svg+xml" }],
  ["/icons/app-icon.svg", { path: `${PUBLIC_DIR}/icons/app-icon.svg`, type: "image/svg+xml" }],
  ["/icons/favicon-32.png", { path: `${PUBLIC_DIR}/icons/favicon-32.png`, type: "image/png" }],
  ["/icons/rabbit-outline-v33.svg", { path: `${PUBLIC_DIR}/icons/favicon.svg`, type: "image/svg+xml" }],
  ["/icons/rabbit-outline-32-v33.png", { path: `${PUBLIC_DIR}/icons/favicon-32.png`, type: "image/png" }],
  ["/icons/rabbit-outline-180-v33.png", { path: `${PUBLIC_DIR}/icons/herdr-180.png`, type: "image/png" }],
  ["/icons/rabbit-outline-192-v33.png", { path: `${PUBLIC_DIR}/icons/herdr-192.png`, type: "image/png" }],
  ["/icons/rabbit-outline-512-v33.png", { path: `${PUBLIC_DIR}/icons/herdr-512.png`, type: "image/png" }],
  ["/icons/rabbit-outline-app-180-v35.png", { path: `${PUBLIC_DIR}/icons/herdr-180.png`, type: "image/png" }],
  ["/icons/rabbit-outline-app-192-v35.png", { path: `${PUBLIC_DIR}/icons/herdr-192.png`, type: "image/png" }],
  ["/icons/rabbit-outline-app-512-v35.png", { path: `${PUBLIC_DIR}/icons/herdr-512.png`, type: "image/png" }],
  ["/icons/herdr-180.png", { path: `${PUBLIC_DIR}/icons/herdr-180.png`, type: "image/png" }],
  ["/icons/herdr-192.png", { path: `${PUBLIC_DIR}/icons/herdr-192.png`, type: "image/png" }],
  ["/icons/herdr-512.png", { path: `${PUBLIC_DIR}/icons/herdr-512.png`, type: "image/png" }],
  ["/icons/notification-icon-192.png", { path: `${PUBLIC_DIR}/icons/notification-icon-192.png`, type: "image/png" }],
  ["/icons/notification-badge-96.png", { path: `${PUBLIC_DIR}/icons/notification-badge-96.png`, type: "image/png" }],
]);
// The modules public/app.js is split into, found rather than listed: every
// script there is part of the page, and one left out of this map would 404.
// Regular files only, so a link placed there cannot serve a file from elsewhere.
for (const entry of readdirSync(`${PUBLIC_DIR}/app`, { withFileTypes: true })) {
  if (!entry.isFile() || !/^[a-z0-9-]+\.js$/u.test(entry.name)) continue;
  STATIC_FILES.set(`/app/${entry.name}`, { path: `${PUBLIC_DIR}/app/${entry.name}`, type: "text/javascript; charset=utf-8" });
}
// Which run of this process answered: a page that started an update reloads
// once a different one answers after the restart.
const BOOT_ID = randomBytes(9).toString("base64url");
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
// Framed rather than drawn by an element, so it answers for itself rather than
// borrowing the app's headers -- the app's answer to being framed is "never".
function setFramedHeaders(response, type) {
  if (!FRAMED_TYPES.has(type)) return;
  response.setHeader("X-Frame-Options", "SAMEORIGIN");
  response.setHeader("Content-Security-Policy", FRAMED_TYPES.get(type));
}

const FRAMED_TYPES = new Map([
  ["text/html", [
    "default-src 'none'", "img-src data:", "style-src 'unsafe-inline'", "font-src data:",
    "frame-ancestors 'self'", "base-uri 'none'", "form-action 'none'", "sandbox",
  ].join("; ")],
]);


const CONTENT_SECURITY_POLICY = "default-src 'self'; base-uri 'none'; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'";
// The app page alone may add inline styles: xterm's renderer creates <style>
// elements of its own, with no way to give them a nonce. Scripts, fonts,
// images and connections stay with this origin there too.
const APP_PAGE_CONTENT_SECURITY_POLICY = CONTENT_SECURITY_POLICY.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");

function applySecurityHeaders(response) {
  response.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Cache-Control", "no-store");
}


function requestHostname(request) {
  const host = request.headers.host;
  if (typeof host !== "string" || host.length > 255) {
    return null;
  }

  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

function hasValidHost(request, allowedHosts) {
  const hostname = requestHostname(request)?.toLowerCase();
  return hostname !== undefined && hostname !== null && allowedHosts.has(hostname);
}

function safeTokenEquals(expected, candidate) {
  if (typeof candidate !== "string") {
    return false;
  }

  const expectedBuffer = Buffer.from(expected);
  const candidateBuffer = Buffer.from(candidate);
  return (
    expectedBuffer.length === candidateBuffer.length &&
    timingSafeEqual(expectedBuffer, candidateBuffer)
  );
}

function requireWriteAuthorization(request, csrfToken) {
  if (!safeTokenEquals(csrfToken, request.headers["x-herdr-csrf"])) {
    throw new HttpError(403, "csrf_rejected", "Write token rejected");
  }

  requireSameOrigin(request);
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  const allowedOrigins = new Set([
    `http://${request.headers.host}`,
    `https://${request.headers.host}`,
  ]);
  if (origin !== undefined && !allowedOrigins.has(origin)) {
    throw new HttpError(403, "origin_rejected", "Request origin rejected");
  }

  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new HttpError(403, "site_rejected", "Cross-site writes are not allowed");
  }
}

function forwardedProtocol(request) {
  return String(request.headers["x-forwarded-proto"] || "")
    .split(",", 1)[0]
    .trim()
    .toLowerCase();
}

function requestOrigin(request) {
  if (typeof request.headers.origin === "string") {
    return request.headers.origin;
  }
  const protocol = request.socket.encrypted === true || forwardedProtocol(request) === "https"
    ? "https"
    : "http";
  return `${protocol}://${request.headers.host}`;
}

// Who is guessing, in terms the guesser cannot pick. Behind Tailscale Serve
// (a loopback socket) that is the login or the nearest forwarded address Serve
// stamps on; on any other socket it is the socket's own address.
export function attemptKey(request) {
  if (!isLoopbackSocket(request)) return `address:${socketAddress(request) ?? "unknown"}`;
  const login = normalizeLogin(request.headers[PEER_LOGIN_HEADER]);
  if (login) return `login:${login}`;
  const forwarded = nearestForwardedAddress(request.headers[PEER_ADDRESS_HEADER]);
  return forwarded ? `address:${forwarded}` : "loopback";
}

function isSecureRequest(request) {
  return request.socket.encrypted === true || forwardedProtocol(request) === "https";
}

function sendAuthenticatedSession(response, request, auth, extra = {}) {
  const secure = isSecureRequest(request);
  const device = auth.browserDevice(request.headers.cookie);
  const cookieSession = auth.createSession({
    agent: browserLabel(request.headers["user-agent"]), device, cookieHeader: request.headers.cookie,
  });
  const launchToken = auth.createLaunchToken();
  response.setHeader("Set-Cookie", [auth.sessionCookie(cookieSession, { secure }), auth.deviceCookie(device, { secure })]);
  sendJson(response, 200, {
    ok: true,
    required: true,
    launchToken,
    ...extra,
  });
  return launchToken;
}


// Unlike readJsonBody, an oversized upload cannot be drained: the point of the
// limit is to not read it. Content-Length settles the question before a byte
// arrives, and a request that will not declare its size is refused outright.

// Node rejects header values above U+00FF, so a file copied in from a terminal
// under a Korean or emoji name has to travel as RFC 5987 percent-encoding. The
// attachment disposition and octet-stream type are what keep a stored HTML or
// SVG file from ever rendering in the browser, so neither is conditional.
// A size of null means the length is unknown -- procfs reports zero while still
// holding content -- so the body goes out chunked rather than with a header that
// would cut it short.
async function sendDownload(response, { file, stream }) {
  response.statusCode = 200;
  response.setHeader("Content-Type", "application/octet-stream");
  if (file.size !== null && file.size !== undefined) {
    response.setHeader("Content-Length", file.size);
  }
  response.setHeader(
    "Content-Disposition",
    `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  );
  response.on("close", () => stream.destroy());
  await pipeline(stream, response);
}

// The viewer's door. Everything that makes it safe is decided before a byte
// moves: the type comes from an allow-list keyed on the name, never from the
// bytes, and `nosniff` is already on every response, so the browser cannot go
// looking for a second opinion. Nothing that can execute is on that list.
// Markdown is the one thing here that is not the file: it is what the file
// becomes. So it is read whole rather than streamed, and the length that goes
// out is the rendered length, not the source's.
async function readWholeFile(file) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of file.stream) {
    bytes += chunk.length;
    if (bytes > MAX_TEXT_PREVIEW_BYTES) {
      file.stream.destroy();
      throw new HttpError(413, "file_too_large", "That file is too long to show here.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function sendInline(response, { file, type, markdown = false }) {
  if (markdown) {
    setFramedHeaders(response, type);
    await sendRenderedMarkdown(response, file);
    return;
  }
  response.setHeader("Content-Type", type);
  // Images and media are drawn by an element on the page. HTML is drawn by the
  // browser itself, which it will only do inside a frame -- and this app
  // refuses to be framed at all, by two headers, on every response. So that
  // body answers for itself instead of borrowing the app's answer. `sandbox`
  // is the whole of it: the document loads into an opaque origin with no
  // script, no forms and no way to navigate what contains it, and that holds
  // for anyone who opens the URL, not just for our frame. On that footing
  // `style-src 'unsafe-inline'` costs nothing and is what lets a saved report
  // look like the report it is. Framing is reopened only to this origin, which
  // is the page doing the drawing; what those two headers guard against is
  // another site framing the app to trick a click, and file bytes are not that.
  //
  // A PDF is not framed at all -- it opens in a tab -- so it needs none of
  // this and gets none of it. See the viewer.
  setFramedHeaders(response, type);
  response.setHeader(
    "Content-Disposition",
    `inline; filename="preview"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
  );
  await streamOpenedFile(response, file);
}

// An opened file's bytes, whole or the slice a player asked for. Whether it is
// a slice was settled when the file was opened -- reading it back off the file
// is what keeps the header and the bytes from disagreeing. A HEAD gets the
// headers alone.
async function streamOpenedFile(response, file, { head = false } = {}) {
  response.setHeader("Accept-Ranges", "bytes");
  if (file.range) {
    response.statusCode = 206;
    response.setHeader("Content-Range", `bytes ${file.range.start}-${file.range.end}/${file.size}`);
  } else {
    response.statusCode = 200;
  }
  if (file.length !== null && file.length !== undefined) {
    response.setHeader("Content-Length", file.length);
  }
  response.on("close", () => file.stream.destroy());
  if (head) {
    file.stream.destroy();
    response.end();
    return;
  }
  await pipeline(file.stream, response);
}

// A rendered Markdown document; `site` lets its relative pictures and links
// point at the files beside it (src/markdown.mjs).
async function sendRenderedMarkdown(response, file, { site = false, head = false } = {}) {
  const html = Buffer.from(renderMarkdown(await readWholeFile(file), file.name, { site }), "utf8");
  response.statusCode = 200;
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.setHeader("Content-Length", html.length);
  response.end(head ? undefined : html);
}

// Browsing reads whatever the service account can read, and a stuck NFS mount or
// a slow directory ties up a libuv thread that logins and static files share. A
// small ceiling keeps one wedged path from taking the whole app down.
function directoryReadLimiter(maxConcurrent) {
  let active = 0;
  return async function withSlot(work) {
    if (active >= maxConcurrent) {
      throw new HttpError(429, "browse_busy", "Too many folders are being read. Try again.");
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
    }
  };
}

// A download is a plain navigation, so it cannot carry the launch token header
// the /api/ gate wants. A ticket stands in for that header: minted on an
// authorised request, short lived, and for a download spent once, which also
// keeps the file path out of every URL and so out of any proxy log. A view
// ticket (a player seeking) and a page's ticket (src/site-preview.mjs, whose
// URLs name the page's files) are read many times until they expire or, for
// a page, are given back.
const LOCAL_SERVER = "local";
const AI_ACCOUNT_ROUTE = aiAccountRoute("/api/ai-accounts");
// /api/plugins, /api/plugins/marketplace, /api/plugins/install, /api/plugins/link,
// /api/plugins/<id>, /api/plugins/<id>/<action>.
const PLUGIN_ROUTE = /^\/api\/plugins(?:\/([^/]{1,200})(?:\/(enable|disable|update|unlink|run|open|logs))?)?$/u;
// What a plugin route does beyond a change: run an action, open a pane, read logs.
const PLUGIN_USES = new Set(["run", "open", "logs"]);
// The browser recognises sign-in projects by this prefix and keeps what is
// typed into them out of its prompt history.
const AI_LOGIN_LABEL_PREFIX = "AI login: ";

function downloadTickets({ ttlMs = 30_000, viewTtlMs = 10 * 60_000, max = 32 } = {}) {
  const tickets = new Map();
  const sweep = () => {
    const now = Date.now();
    for (const [key, value] of tickets) if (value.expiresAt <= now) tickets.delete(key);
  };
  return {
    // Whether this is a download or a view is settled here, on a request that
    // carried the CSRF token, and the type is settled with it. The link that
    // comes back cannot be turned into the other thing by editing the URL.
    issue(filePath, serverId = LOCAL_SERVER, inlineType = null, markdown = false) {
      sweep();
      if ([...tickets.values()].filter((value) => !value.site).length >= max) {
        throw new HttpError(429, "too_many_downloads", "Too many downloads are pending.");
      }
      const ticket = randomBytes(32).toString("base64url");
      // A download is one request; a video is a hundred, as the player seeks.
      // So a view ticket outlives its first use and expires on the clock
      // instead, while a download ticket is still spent the moment it is used.
      tickets.set(ticket, {
        path: filePath,
        serverId,
        inlineType,
        markdown,
        expiresAt: Date.now() + (inlineType ? viewTtlMs : ttlMs),
      });
      return ticket;
    },
    // A page and its folder (src/site-preview.mjs): read many times, as the
    // page asks for its styles and pictures, until the clock runs out.
    // Counted apart from downloads, so pages opened one after another cannot
    // crowd a download out; the viewer gives each back when it closes.
    issueSite({ root, entry, serverId = LOCAL_SERVER, internet = false, scripts = false }) {
      sweep();
      if ([...tickets.values()].filter((value) => value.site).length >= max) {
        throw new HttpError(429, "too_many_previews", "Too many pages are open. Close one and try again.");
      }
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, { site: true, root, entry, serverId, internet, scripts, expiresAt: Date.now() + viewTtlMs });
      return ticket;
    },
    revokeSite(ticket) {
      if (tickets.get(ticket)?.site) tickets.delete(ticket);
    },
    redeem(ticket) {
      sweep();
      const found = tickets.get(ticket);
      if (!found || found.site) throw new HttpError(404, "ticket_expired", "This download link has expired.");
      if (!found.inlineType) tickets.delete(ticket);
      return found;
    },
    redeemSite(ticket) {
      sweep();
      const found = tickets.get(ticket);
      if (!found || !found.site) throw new HttpError(404, "ticket_expired", "This preview has expired. Open the file again.");
      return found;
    },
  };
}

// The browser module throws raw filesystem errors; without this an EACCES would
// surface as a 500 and be written to the error log.
function browseFailure(error) {
  const mapped = fileAccessError(error);
  if (!mapped) throw error;
  throw new HttpError(mapped.status, mapped.code, mapped.message);
}

function browsePath(value) {
  try {
    return validateBrowsePath(value);
  } catch (error) {
    return browseFailure(error);
  }
}

async function browseDirectory(value, options, source, guard = defaultProtectedPaths()) {
  try {
    if (source) return await source.listDirectory(value, options);
    return await listDirectory(browsePath(value), { ...options, guard });
  } catch (error) {
    return browseFailure(error);
  }
}

async function openBrowsedFile(value, source, rangeHeader = null, maxBytes = Infinity, guard = defaultProtectedPaths(), root = null) {
  try {
    const file = source
      ? await source.openFile(value, { rangeHeader, maxBytes, ...(root ? { root } : {}) })
      : await openFile(value, { rangeHeader, maxBytes, guard });
    return { file, stream: file.stream };
  } catch (error) {
    return browseFailure(error);
  }
}

async function serveStatic(response, pathname, method) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) {
    return false;
  }

  const body = await readFile(entry.path);
  response.statusCode = 200;
  if (pathname === "/") response.setHeader("Content-Security-Policy", APP_PAGE_CONTENT_SECURITY_POLICY);
  response.setHeader("Content-Type", entry.type);
  response.setHeader("Cache-Control", pathname === "/sw.js" ? "no-cache" : "no-cache, private");
  response.setHeader("Content-Length", body.length);
  response.end(method === "HEAD" ? undefined : body);
  return true;
}

export { outputReadLines, outputWindow };

export function createHerdrHttpServer({
  herdr,
  files = null,
  auth = new PasswordAuth(),
  passkeys = null,
  push = null,
  notificationMonitor = null,
  allowedHosts = LOOPBACK_HOSTS,
  aiAccounts = null,
  // Herdr's plugins on this PC (src/herdr-plugins.mjs), or null. A connected
  // PC's go over its link.
  plugins = null,
  // Herdr's plugin marketplace (src/plugin-marketplace.mjs), or null: the
  // same public list for every machine, so read here, on the hub.
  marketplace = null,
  // Herdr's own settings on this PC (src/herdr-settings.mjs), or null. A
  // connected PC's go over its link.
  herdrSettings = null,
  // This PC's Connect PC port as Settings → PCs opens and closes it
  // (src/connect-pc-access.mjs), or null.
  connectPcAccess = null,
  attachments = null,
  // How many Herdr SSH machines `herdr machine list` still names; those are
  // not shown any more, and the page says once how to bring those PCs back.
  legacyMachines = () => 0,
  // A pane's Claude or Codex conversation (src/conversation/): this machine's
  // transcripts; a connected PC reads its own.
  conversations = null,
  // Prompt cards (src/prompt/): a blocked pane's approval or question.
  prompts = null,
  // The `/` commands a pane's agent takes (src/slash-commands.mjs): names
  // and descriptions only, read from this machine's skill and command files.
  slashCommands = null,
  // A pane running `wbs` (src/wbs.mjs): its plans, from plan-status's own list.
  wbs = null,
  // PCs connected with Connect PC (src/server-profiles.mjs), the tailnet look
  // that finds them (`discover`), and what PCs announced about themselves.
  profiles = null,
  discover = null,
  announcements = null,
  // This PC's own Connect PC port, { address, allowed }, or null when closed.
  connectPc = null,
  // In-app update (src/app-update.mjs): this PC's AppUpdater, or null when it
  // cannot update itself from the page. A connected PC's goes over its link.
  updater = null,
  // Herdr's own update on this PC (src/herdr-update.mjs), or null.
  herdrUpdater = null,
  // Which agents this PC can start in a new session (src/agent-launch.mjs),
  // or null when it cannot tell. A connected PC answers over its link.
  installedAgents = null,
  // This PC's earlier agent sessions by folder (src/agent-sessions.mjs).
  agentSessions = null,
  // This PC's home folder: what `~` means in a folder asked for here.
  homeDirectory = homedir(),
  csrfToken = randomBytes(32).toString("base64url"),
  maxBodyBytes = 16 * 1024,
  maxTransferBytes = Infinity,
  // Sign-in keys and HerdRabbit's own settings, which the file browser here
  // never opens (src/protected-paths.mjs).
  protectedPaths = defaultProtectedPaths(),
  // A request that is not an upload has this long to arrive in full; an
  // upload may take as long as it keeps sending, going quiet for uploadIdleMs at most.
  requestTimeoutMs = 120_000,
  uploadIdleMs = 120_000,
  logger = console,
  passwordAttempts = new PasswordAttemptsByKey(),
  recheckAttempts = new PasswordAttemptsByKey(),
  now = () => Date.now(),
} = {}) {
  if (!herdr) {
    throw new TypeError("herdr client is required");
  }
  const conversationService = conversations ?? new ConversationService({ herdr });
  const conversationMonitor = new ConversationMonitor({ resolve: (paneId) => conversationService.resolve(paneId) });
  const slashCommandCatalog = slashCommands ?? new SlashCommandCatalog({ guard: protectedPaths });
  const wbsService = wbs ?? new WbsService({ herdr });
  const promptService = prompts ?? new PromptService({
    herdr,
    details: (paneId, snapshot) => conversationService.pendingAsk(paneId, snapshot),
    agentVersion: (paneId, snapshot) => conversationService.agentVersion(paneId, snapshot),
  });

  // A message sent while the pane asks for a password is that password: the
  // page keeps it out of its input history, and no request is recorded. A
  // screen that cannot be read might be asking, so it is treated as asking.
  async function asksForSecret(paneId) {
    try {
      return secretPrompt(await herdr.readPane(paneId, { lines: 4, format: "text" })) !== null;
    } catch {
      return true;
    }
  }

  // One password check at a time: a burst sent while unlocked would otherwise
  // all pass the lock before any of them failed. Nobody types two at once.
  // Sign-in and the recheck count apart, so wrong guesses at the sign-in screen
  // cannot keep a signed-in owner from removing a lost device's passkey.
  let checkingPassword = false;
  async function checkPassword(request, response, password, attempts = passwordAttempts) {
    const key = attemptKey(request);
    if (checkingPassword) {
      response.setHeader("Retry-After", "1");
      throw new HttpError(429, "too_many_attempts", "Another password is being checked. Try again in a moment.");
    }
    const waitMs = attempts.retryAfterMs(key);
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1_000);
      response.setHeader("Retry-After", String(seconds));
      throw new HttpError(429, "too_many_attempts", `Too many wrong passwords. Try again in ${seconds} s.`);
    }
    checkingPassword = true;
    try {
      if (!(await auth.verifyPassword(password))) {
        attempts.failed(key);
        throw new HttpError(401, "invalid_password", "The password is incorrect.");
      }
      attempts.succeeded(key);
    } finally {
      checkingPassword = false;
    }
  }

  // A window that has just signed in with the password may add one passkey in
  // the next few minutes without typing it again, so the passkey offered right
  // after sign-in does not need it twice. Removing always asks. Keyed by that
  // window's launch token, and used up by the first registration it starts.
  const FRESH_LOGIN_MS = 5 * 60_000;
  const freshLogins = new Map();
  function rememberFreshLogin(launchToken) {
    for (const [token, expiresAt] of freshLogins) {
      if (expiresAt <= now()) freshLogins.delete(token);
    }
    // Oldest first, as a Map keeps them.
    while (freshLogins.size >= 64) freshLogins.delete(freshLogins.keys().next().value);
    freshLogins.set(launchToken, now() + FRESH_LOGIN_MS);
  }

  async function requirePasswordAgain(request, response, password, { freshLoginCounts = false } = {}) {
    if (!auth.required) {
      throw new HttpError(409, "password_auth_required", "Enable password authentication first.");
    }
    const launchToken = request.headers["x-herdr-launch-token"];
    if (freshLoginCounts && (password === undefined || password === "") && freshLogins.get(launchToken) > now()) {
      freshLogins.delete(launchToken);
      return;
    }
    await checkPassword(request, response, password, recheckAttempts);
  }

  const normalizedAllowedHosts = new Set(
    [...allowedHosts].map((host) => String(host).toLowerCase()),
  );
  const outputRevisions = new OutputRevisions();
  const UPLOAD_ROUTE = /^\/api\/files\/[^/?]+(?:\?|$)/;
  function guardRequestTime(request, response) {
    let timer;
    if (request.method === "POST" && UPLOAD_ROUTE.test(request.url || "")) {
      // Quiet for too long, not slow overall: a multi-GB file over a slow link
      // finishes. Bytes are counted on the socket because a data listener on
      // the request would start it flowing before the route reads the body.
      // Looked at four times per idle period, so a stall ends close to
      // uploadIdleMs after the last byte, not up to twice that.
      let seen = request.socket.bytesRead;
      let lastProgress = Date.now();
      timer = setInterval(() => {
        const read = request.socket.bytesRead;
        if (read !== seen) { seen = read; lastProgress = Date.now(); return; }
        if (Date.now() - lastProgress >= uploadIdleMs) request.destroy();
      }, Math.max(1, Math.floor(uploadIdleMs / 4)));
      timer.unref?.();
      // The body is in; what follows (a remote rename) has its own limit.
      request.once("end", () => clearInterval(timer));
    } else {
      // Anything else has requestTimeoutMs to arrive in full. Downloads send
      // nothing in the request, so they are complete the moment they start.
      timer = setTimeout(() => { if (!request.complete) request.destroy(); }, requestTimeoutMs);
      timer.unref?.();
    }
    response.once("close", () => { clearTimeout(timer); clearInterval(timer); });
    // A route may answer before it reads the body (401, 403, 404, 411, 413...).
    // Node would then keep the socket open to drain what is left, bounded only
    // by a keep-alive timer every byte resets, so a trickle would hold it
    // forever. Ask the client to close, and close it once the answer is out.
    // Decided when the headers go out (implicit headers go through writeHead
    // too), so a request whose body was read in full keeps its connection.
    const writeHead = response.writeHead;
    response.writeHead = function (...args) {
      if (!request.complete && !response.headersSent) response.setHeader("Connection", "close");
      return writeHead.apply(this, args);
    };
    response.once("finish", () => {
      if (!request.complete) request.socket.destroy();
    });
  }

  const server = createServer(async (request, response) => {
    applySecurityHeaders(response);
    guardRequestTime(request, response);

    try {
      if (!hasValidHost(request, normalizedAllowedHosts)) {
        throw new HttpError(421, "host_rejected", "Request host rejected");
      }

      const url = new URL(request.url || "/", `http://${request.headers.host}`);
      const method = request.method || "GET";

      if ((method === "GET" || method === "HEAD") && (await serveStatic(response, url.pathname, method))) {
        return;
      }

      // Another PC saying where its Connect PC port is. It has no session here,
      // so this sits ahead of the gate like the download ticket does. What it
      // can do is bounded on purpose: it adds a row to a list a person still
      // has to choose from, and choosing probes the address itself.
      if (method === "POST" && url.pathname === "/api/announce") {
        if (!announcements) throw new HttpError(404, "not_found", "Not found");
        const from = nearestForwardedAddress(request.headers[PEER_ADDRESS_HEADER]);
        const login = normalizeLogin(request.headers[PEER_LOGIN_HEADER]);
        // Both come from Tailscale Serve, which is the only thing that can
        // reach this socket from the tailnet; without them the caller is not
        // on it. Only this PC's own tailnet account may announce.
        if (!isLoopbackSocket(request) || from === null || login === null ||
            login !== announcements.ownerLogin()) {
          throw new HttpError(403, "announce_rejected", "Announcements are only accepted from your tailnet.");
        }
        const body = await readJsonBody(request, maxBodyBytes);
        const recorded = announcements.record({
          from,
          name: body.name,
          address: body.address,
          version: body.version,
          protocol: body.link_protocol,
        });
        if (!recorded.ok) throw new HttpError(400, "invalid_input", "That announcement was not usable.");
        sendJson(response, 202, { ok: true });
        return;
      }

      if (method === "GET" && url.pathname === "/api/auth/status") {
        sendJson(response, 200, {
          required: auth.required,
          authenticated: auth.hasValidSession(request.headers.cookie) &&
            auth.hasValidLaunchToken(request.headers["x-herdr-launch-token"]),
          passkeyAvailable: auth.required && passkeys?.hasCredentials === true,
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/login") {
        requireSameOrigin(request);
        const body = await readJsonBody(request, maxBodyBytes);
        if (!auth.required) {
          sendJson(response, 200, { ok: true, required: false });
          return;
        }
        await checkPassword(request, response, body.password);
        rememberFreshLogin(sendAuthenticatedSession(response, request, auth, {
          passkeyAvailable: passkeys?.hasCredentials === true,
        }));
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/passkeys/login/options") {
        requireSameOrigin(request);
        await readJsonBody(request, maxBodyBytes);
        if (!auth.required || !passkeys || passkeys.hasCredentials !== true) {
          throw new HttpError(404, "passkey_unavailable", "No passkey is registered.");
        }
        sendJson(response, 200, await passkeys.beginAuthentication(requestOrigin(request)));
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/passkeys/login/verify") {
        requireSameOrigin(request);
        const body = await readJsonBody(request, maxBodyBytes);
        if (!auth.required || !passkeys || passkeys.hasCredentials !== true) {
          throw new HttpError(404, "passkey_unavailable", "No passkey is registered.");
        }
        if (
          typeof body.attemptId !== "string" ||
          !body.credential ||
          typeof body.credential !== "object" ||
          Array.isArray(body.credential)
        ) {
          throw new HttpError(400, "invalid_passkey_response", "The passkey response is invalid.");
        }
        if (!(await passkeys.finishAuthentication(
          requestOrigin(request),
          body.attemptId,
          body.credential,
        ))) {
          throw new HttpError(401, "invalid_passkey", "Could not verify the passkey.");
        }
        sendAuthenticatedSession(response, request, auth, { passkeyAvailable: true });
        return;
      }

      // Ahead of the /api/ gate on purpose: a navigation cannot send the launch
      // token header, and the ticket already proves the request was authorised.
      const ticketMatch = url.pathname.match(/^\/api\/browse\/download\/([A-Za-z0-9_-]{16,86})$/u);
      if (method === "GET" && ticketMatch) {
        const claim = tickets.redeem(ticketMatch[1]);
        const from = claim.serverId === LOCAL_SERVER ? null : herdr.fileClient?.(claim.serverId);
        // A server removed since the ticket was issued must not fall back to
        // opening the same path on this machine.
        if (claim.serverId !== LOCAL_SERVER && !from) {
          throw new HttpError(404, "unknown_server", "That server is no longer configured.");
        }
        if (!claim.inlineType) {
          await sendDownload(response, await openBrowsedFile(claim.path, from, null, maxTransferBytes, protectedPaths));
          return;
        }
        // A rendered file is not sliced: what a range would name does not exist
        // until it has been rendered, so the whole of it is read either way.
        const range = claim.markdown ? null : request.headers.range ?? null;
        const opened = await openBrowsedFile(claim.path, from, range, maxTransferBytes, protectedPaths);
        await sendInline(response, {
          file: opened.file, type: claim.inlineType, markdown: claim.markdown,
        });
        return;
      }

      // A page shown with its own folder (src/site-preview.mjs). Ahead of the
      // gate like a download: the frame's requests come from an opaque origin
      // and carry no cookie, and the ticket stands for exactly one folder.
      const siteMatch = url.pathname.match(/^\/api\/browse\/site\/([A-Za-z0-9_-]{16,86})\/(.*)$/u);
      if ((method === "GET" || method === "HEAD") && siteMatch) {
        const claim = tickets.redeemSite(siteMatch[1]);
        const relative = siteRelativePath(siteMatch[2]);
        const outside = () => new HttpError(404, "not_found", "That file is not in this page's folder.");
        if (relative === null) throw outside();
        const base = siteBase(request.headers.host, isSecureRequest(request), siteMatch[1]);
        if (!base) throw new HttpError(400, "invalid_host", "Invalid Host header.");
        const from = claim.serverId === LOCAL_SERVER ? null : herdr.fileClient?.(claim.serverId);
        if (claim.serverId !== LOCAL_SERVER && !from) {
          throw new HttpError(404, "unknown_server", "That server is no longer configured.");
        }
        const filePath = `${claim.root === "/" ? "" : claim.root}/${relative || claim.entry}`;
        // A link inside the folder that leads out of it is refused: here for
        // this PC's files, by the PC that has them for a connected PC's.
        if (!from) await assertInsideRoot(filePath, claim.root, { realpath, fail: outside });
        response.setHeader("Content-Security-Policy", siteContentSecurityPolicy(base, claim));
        // Asked for by a page in an opaque origin: same-origin would refuse
        // every picture it has, and a module or font needs CORS.
        response.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        response.setHeader("Access-Control-Allow-Origin", "*");
        response.setHeader("X-Frame-Options", "SAMEORIGIN");
        const markdown = isMarkdown(filePath);
        const opened = await openBrowsedFile(filePath, from, markdown ? null : request.headers.range ?? null,
          maxTransferBytes, protectedPaths, from ? claim.root : null);
        const head = method === "HEAD";
        if (markdown) {
          await sendRenderedMarkdown(response, opened.file, { site: true, head });
          return;
        }
        response.setHeader("Content-Type", siteContentType(filePath));
        await streamOpenedFile(response, opened.file, { head });
        return;
      }

      if (
        url.pathname.startsWith("/api/") &&
        auth.required &&
        (
          !auth.hasValidSession(request.headers.cookie) ||
          !auth.hasValidLaunchToken(request.headers["x-herdr-launch-token"])
        )
      ) {
        throw new HttpError(401, "authentication_required", "Enter your password.");
      }

      // Connect PC: other PCs running HerdRabbit, reached on their Connect PC port.
      if (profiles && url.pathname.startsWith("/api/servers")) {
        const match = url.pathname.match(/^\/api\/servers(?:\/(link_[a-f0-9-]{36}|test|discover))?$/u);
        if (!match) throw new HttpError(404, "not_found", "Server route not found");
        const id = match[1];
        if (method === "GET" && !id) {
          sendJson(response, 200, { profiles: profiles.list() });
          return;
        }
        requireWriteAuthorization(request, csrfToken);
        if (method === "POST" && id === "discover") {
          if (!discover) {
            throw new HttpError(501, "discovery_unavailable", "This PC cannot list its tailnet.");
          }
          sendJson(response, 200, await discover(profiles.list().map((item) => item.address)));
          return;
        }
        if (method === "POST" && id === "test") {
          const profile = validateServerProfile(await readJsonBody(request, maxBodyBytes));
          sendJson(response, 200, await herdr.testProfile(profile));
          return;
        }
        if ((method === "POST" && !id) || (method === "PUT" && id && id !== "test" && id !== "discover")) {
          sendJson(response, 200, { profiles: await profiles.save(await readJsonBody(request, maxBodyBytes), id) });
          return;
        }
        if (method === "DELETE" && id && id !== "test" && id !== "discover") {
          sendJson(response, 200, { profiles: await profiles.remove(id) });
          return;
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      // In-app update, of this PC or of a connected PC. The request names a
      // PC and nothing else: what is fetched, run and restarted is fixed on
      // the PC that runs it.
      if (url.pathname === "/api/update" || url.pathname === "/api/update/run") {
        const run = url.pathname === "/api/update/run";
        if (method === "GET") {
          requireSameOrigin(request);
          const { serverId, remote } = updateSource(url.searchParams.get("server"));
          const fresh = url.searchParams.get("fresh") === "1";
          const answer = remote
            ? (await (run ? remote.updateStatus?.() : remote.updateCheck?.({ fresh }))) ?? null
            : updater ? await (run ? updater.runStatus() : updater.check({ fresh })) : null;
          sendJson(response, 200, answer === null
            ? { server: serverId, supported: false }
            : { ...answer, server: serverId, supported: true, ...(remote || !run ? {} : { boot: BOOT_ID }) });
          return;
        }
        if (method === "POST" && run) {
          requireWriteAuthorization(request, csrfToken);
          const body = await readJsonBody(request, maxBodyBytes);
          sendJson(response, 202, await startAppUpdate(body.server));
          return;
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      // Herdr's own update, of this PC or of a connected PC. Its check comes
      // with HerdRabbit's above; this is the run. Again only a PC is named.
      if (url.pathname === "/api/update/herdr/run") {
        if (method === "GET") {
          requireSameOrigin(request);
          const { serverId, remote } = updateSource(url.searchParams.get("server"));
          const answer = remote
            ? (await remote.herdrUpdateStatus?.()) ?? null
            : herdrUpdater ? await herdrUpdater.runStatus() : null;
          sendJson(response, 200, answer === null
            ? { server: serverId, supported: false }
            : { ...answer, server: serverId, supported: true });
          return;
        }
        if (method === "POST") {
          requireWriteAuthorization(request, csrfToken);
          const body = await readJsonBody(request, maxBodyBytes);
          const { serverId, remote } = updateSource(body.server);
          if (!remote && !herdrUpdater) throw new HttpError(404, "update_unavailable", "This PC cannot update Herdr from here.");
          if (remote && typeof remote.herdrUpdateRun !== "function") {
            throw new HttpError(501, "link_unsupported", "That PC is too old to update Herdr from here; update it there.");
          }
          herdrRuns(serverId);
          let status;
          try {
            status = remote ? await remote.herdrUpdateRun() : await herdrUpdater.start();
          } catch (error) {
            herdrRuns.release(serverId);
            throw error;
          }
          sendJson(response, 202, { ...status, server: serverId, supported: true });
          return;
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      if (files && url.pathname.startsWith("/api/files")) {
        const match = url.pathname.match(/^\/api\/files(?:\/([^/]+))?$/u);
        if (!match) throw new HttpError(404, "not_found", "File route not found");
        const name = match[1] === undefined ? null : validateTransferName(match[1]);
        // Writing to a connected PC goes to that PC's own uploads folder,
        // never to a path the request chooses.
        const { serverId: filesServer, source: remote } = fileSource(url.searchParams.get("server"));
        if (method === "GET" && !name) {
          // The directory is sent so the UI can tell when it is showing the
          // uploads folder and offer uploads there. It is a display hint only -- what
          // actually confines writes is that these routes cannot address a path
          // outside the uploads folder at all.
          const listing = remote
            ? { directory: await remote.uploadsDirectory(), files: await remote.listUploads() }
            : { directory: files.directory, files: await files.list() };
          sendJson(response, 200, { ...listing, server: filesServer });
          return;
        }
        if (method === "GET" && name) {
          if (remote) {
            const file = await remote.openUpload(name);
            await sendDownload(response, { file, stream: file.stream });
          } else {
            await sendDownload(response, await files.open(name));
          }
          return;
        }
        requireWriteAuthorization(request, csrfToken);
        if (method === "POST" && name) {
          const body = acceptUpload(request, maxTransferBytes);
          const saved = remote
            ? await remote.saveUpload(name, body, { bytes: Number(request.headers["content-length"]) })
            : await files.save(name, body);
          sendJson(response, 201, { file: saved, server: filesServer });
          return;
        }
        if (method === "DELETE" && name) {
          if (remote) await remote.removeUpload(name);
          else await files.remove(name);
          sendEmpty(response, 204);
          return;
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      // AI CLI accounts. Every route returns who an account belongs to and
      // nothing that signs in as it; the credentials stay on their machine.
      if (url.pathname.startsWith("/api/ai-accounts")) {
        const match = url.pathname.match(AI_ACCOUNT_ROUTE);
        if (!aiAccounts || !match) throw new HttpError(404, "not_found", "Not found");
        const [, action, loginId, step] = match;
        if (method === "GET" && !action && !loginId) {
          // Same-origin like browsing: a listing may wait on a connected PC.
          requireSameOrigin(request);
          const { serverId, source } = accountsSource(url.searchParams.get("server"));
          sendJson(response, 200, { ...(await source.list()), server: serverId });
          return;
        }
        if (method === "GET" && action === "usage") {
          requireSameOrigin(request);
          const { serverId, source } = accountsSource(url.searchParams.get("server"));
          if (typeof source.readUsage !== "function") throw new HttpError(501, "usage_unsupported", "This machine cannot read usage");
          const usage = await source.readUsage(url.searchParams.get("cli"), { refresh: url.searchParams.get("refresh") === "1" });
          sendJson(response, 200, { ...usage, server: serverId });
          return;
        }
        if (method !== "POST" || (!action && !loginId)) throw new HttpError(405, "method_not_allowed", "Method not allowed");
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        const { serverId, source } = accountsSource(body.server);
        if (action === "current") {
          sendJson(response, 200, { ...(await source.saveCurrent(body.cli)), server: serverId });
        } else if (action === "switch") {
          const result = await source.switch(body.cli, body.account, { confirmRunning: body.confirmRunning === true });
          sendJson(response, 200, { ...result, server: serverId });
        } else if (action === "remove") {
          sendJson(response, 200, { ...(await source.remove(body.cli, body.account)), server: serverId });
        } else if (action === "logins") {
          const login = await source.startLogin(body.cli);
          let opened;
          try {
            opened = await openLoginPane(serverId, body.herdrSessionId, login);
          } catch (error) {
            await source.cancelLogin(login.cli, login.loginId).catch(() => {});
            throw error;
          }
          sendJson(response, 201, { cli: login.cli, loginId: login.loginId, server: serverId, ...opened });
        } else {
          const result = step === "finish"
            ? await source.finishLogin(body.cli, loginId)
            : await source.cancelLogin(body.cli, loginId);
          await closeLoginWorkspace(serverId, body.workspaceId);
          sendJson(response, 200, { ...result, server: serverId, snapshot: await herdr.snapshot() });
        }
        return;
      }

      // Herdr's plugins, on this PC or a connected PC. A plugin runs code on
      // its machine, so these answer only with sign-in on; what is installed
      // is checked here and again on the machine that runs it.
      if (url.pathname === "/api/plugins" || url.pathname.startsWith("/api/plugins/")) {
        const match = url.pathname.match(PLUGIN_ROUTE);
        if (!match) throw new HttpError(404, "not_found", "Not found");
        if (!auth.required) {
          throw new HttpError(409, "password_auth_required", "Plugins can be managed only with sign-in on. Set a password for this HerdRabbit first.");
        }
        const [, segment, action] = match;
        if (method === "GET" && segment === "marketplace" && action === undefined) {
          requireSameOrigin(request);
          if (!marketplace) throw new HttpError(404, "marketplace_unavailable", "Herdr's plugin marketplace cannot be read from here.");
          sendJson(response, 200, await marketplace.page(marketplaceQuery(url.searchParams)));
          return;
        }
        if (method === "GET" && segment === undefined) {
          requireSameOrigin(request);
          const { serverId, source } = pluginsSource(url.searchParams.get("server"));
          sendJson(response, 200, { ...(await withUpdates(cleanPluginState(await source.list()))), server: serverId });
          return;
        }
        // A plugin's command logs, HerdRabbit's included: reading changes nothing.
        if (method === "GET" && action === "logs") {
          requireSameOrigin(request);
          const plugin = validatePluginId(decodePaneId(segment));
          const limit = validateLogLimit(url.searchParams.get("limit") ?? undefined);
          const { serverId, source } = pluginsSource(url.searchParams.get("server"));
          if (typeof source.logs !== "function") throw new HttpError(404, "plugins_unavailable", "That PC cannot read plugin logs from here.");
          sendJson(response, 200, { ...(await source.logs(plugin, { limit })), plugin, server: serverId });
          return;
        }
        requireWriteAuthorization(request, csrfToken);
        // Run one of a plugin's actions, or open one of its panes, for the
        // pane chosen on the page (on the plugin's machine). Not a change:
        // Herdr starts it and answers at once.
        if (method === "POST" && (action === "run" || action === "open")) {
          const plugin = validatePluginId(decodePaneId(segment));
          if (plugin === HERDRABBIT_ID) {
            throw new HttpError(403, "plugin_protected", "HerdRabbit's own actions and panes are not run from here.");
          }
          const body = await readJsonBody(request, maxBodyBytes);
          const { serverId, source } = pluginsSource(body.server);
          const paneId = paneOnServer(serverId, body.pane);
          if (action === "run") {
            const actionId = validatePluginActionId(body.action);
            if (typeof source.invoke !== "function") throw new HttpError(404, "plugins_unavailable", "That PC cannot run plugin actions from here.");
            sendJson(response, 200, { ...(await source.invoke(plugin, actionId, { paneId })), plugin, server: serverId });
          } else {
            const entrypoint = validatePluginPaneId(body.entrypoint);
            if (typeof source.openPane !== "function") throw new HttpError(404, "plugins_unavailable", "That PC cannot open plugin panes from here.");
            const opened = await source.openPane(plugin, entrypoint, { paneId });
            // The page's id for it: a connected PC's panes carry its server id.
            const shown = opened.paneId && serverId !== LOCAL_SERVER ? `${serverId}!${opened.paneId}` : opened.paneId;
            sendJson(response, 200, { ...opened, paneId: shown, plugin, server: serverId });
          }
          return;
        }
        if (PLUGIN_USES.has(action)) throw new HttpError(405, "method_not_allowed", "Method not allowed");
        let started;
        if (method === "POST" && segment === "link" && action === undefined) {
          // A folder on the plugin's machine; that machine checks it is one
          // it would open, and what plugin it holds.
          const body = await readJsonBody(request, maxBodyBytes);
          if (!isFolderRequest(body.path)) throw invalidFolder();
          if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
            throw new HttpError(400, "invalid_request", "Say whether the plugin starts on or off.");
          }
          const { serverId, source } = pluginsSource(body.server);
          started = { serverId, answer: await source.start("link", { path: body.path, enabled: body.enabled !== false }) };
        } else if (method === "POST" && segment === "install" && action === undefined) {
          const body = await readJsonBody(request, maxBodyBytes);
          const pluginSource = validatePluginSource(body.source);
          const ref = validatePluginRef(body.ref);
          const { serverId, source } = pluginsSource(body.server);
          started = { serverId, answer: await source.start("install", { source: pluginSource.spec, ref }) };
        } else if ((method === "POST" && action !== undefined) || (method === "DELETE" && segment !== undefined && action === undefined)) {
          const plugin = validatePluginId(decodePaneId(segment));
          // HerdRabbit's row in Plugins has Update, and only that: it is
          // HerdRabbit's own update (update.sh, or Herdr's plugin update as
          // src/app-update.mjs runs it), the same run /api/update/run starts,
          // never this route's `herdr plugin update`. Its answer is that run.
          if (plugin === HERDRABBIT_ID && method === "POST" && action === "update") {
            sendJson(response, 202, await startAppUpdate((await readJsonBody(request, maxBodyBytes)).server));
            return;
          }
          if (plugin === HERDRABBIT_ID) {
            throw new HttpError(403, "plugin_protected", "HerdRabbit's own plugin is only updated here; it cannot be turned off, unlinked or uninstalled.");
          }
          const server = method === "DELETE" ? url.searchParams.get("server") : (await readJsonBody(request, maxBodyBytes)).server;
          const { serverId, source } = pluginsSource(server);
          started = { serverId, answer: await source.start(action ?? "uninstall", { plugin }) };
        } else {
          throw new HttpError(405, "method_not_allowed", "Method not allowed");
        }
        sendJson(response, 202, { ...(await withUpdates(cleanPluginState(started.answer))), server: started.serverId });
        return;
      }

      // Herdr's own settings, on this PC or a connected PC: its update channel,
      // its agent integrations and its config.toml. Each changes what Herdr
      // runs on its machine, so these answer only with sign-in on, like Plugins.
      const settingsRoute = herdrSettingsRoute(url.pathname, "/api/herdr");
      if (settingsRoute) {
        if (settingsRoute.kind === "unknown") throw new HttpError(404, "not_found", "Not found");
        if (!auth.required) {
          throw new HttpError(409, "password_auth_required", "Herdr's settings can be changed only with sign-in on. Set a password for this HerdRabbit first.");
        }
        const { kind } = settingsRoute;
        if (method === "GET" && ["settings", "config", "default"].includes(kind)) {
          requireSameOrigin(request);
          const { serverId, source } = herdrSettingsSource(url.searchParams.get("server"));
          const answer = kind === "settings" ? await source.state()
            : kind === "config" ? await source.readConfig() : await source.defaultConfig();
          sendJson(response, 200, { ...answer, server: serverId });
          return;
        }
        const allowed = (method === "POST" && ["channel", "integration", "check"].includes(kind)) || (method === "PUT" && kind === "config");
        if (!allowed) throw new HttpError(405, "method_not_allowed", "Method not allowed");
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, kind === "check" || kind === "config" ? CONFIG_BODY_BYTES : maxBodyBytes);
        const { serverId, source } = herdrSettingsSource(body.server);
        const answer = kind === "channel" ? await source.setChannel(body.channel)
          : kind === "integration" ? await source.integration(settingsRoute.action, settingsRoute.name)
            : kind === "check" ? await source.checkConfig(body.text)
              : await source.saveConfig(body.text, body.version);
        sendJson(response, 200, { ...answer, server: serverId });
        return;
      }

      // Settings → PCs → "Let other PCs connect": which tailnet devices may use
      // this PC's Connect PC port. That port reaches this PC's sessions without
      // a password, so this answers only with sign-in on, and a change asks
      // for the password again, as adding a passkey does.
      if (url.pathname === "/api/connect-pc/access") {
        if (!connectPcAccess) throw new HttpError(404, "connect_pc_access_unavailable", "This PC cannot open its Connect PC port from here.");
        if (!auth.required) {
          throw new HttpError(409, "password_auth_required", "Other PCs can be let in only with sign-in on. Set a password for this HerdRabbit first.");
        }
        if (method === "GET") {
          requireSameOrigin(request);
          sendJson(response, 200, await connectPcAccess.state());
          return;
        }
        if (method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed");
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        await requirePasswordAgain(request, response, body.password);
        sendJson(response, 200, await connectPcAccess.save({ open: body.open, addresses: body.addresses, mine: body.mine }));
        return;
      }

      if (url.pathname.startsWith("/api/browse")) {
        if (method === "GET" && url.pathname === "/api/browse") {
          // Same-origin only. Another site cannot read the reply, but it could
          // still trigger the request, and a wedged path costs a shared thread.
          requireSameOrigin(request);
          const prefix = url.searchParams.get("prefix") || "";
          if (prefix.length > 255) {
            throw new HttpError(400, "invalid_input", "That name is too long.");
          }
          const { serverId, source } = fileSource(url.searchParams.get("server"));
          const target = await browseTarget(url.searchParams.get("path"), source);
          // A connected PC does its own reading, so it needs none of the local
          // thread budget -- and one that stops answering cannot exhaust it.
          const listing = source
            ? await browseDirectory(target, { prefix }, source)
            : await withDirectorySlot(() => browseDirectory(target, { prefix }, null, protectedPaths));
          sendJson(response, 200, { ...listing, server: serverId });
          return;
        }
        if (method === "GET" && url.pathname === "/api/browse/check") {
          requireSameOrigin(request);
          const { serverId, source } = fileSource(url.searchParams.get("server"));
          const rawTargets = url.searchParams.get("targets");
          let targets = {};
          if (rawTargets) {
            try {
              targets = JSON.parse(rawTargets);
            } catch {
              throw new HttpError(400, "invalid_input", "Malformed targets.");
            }
          }
          if (typeof targets !== "object" || targets === null || Array.isArray(targets)) {
            throw new HttpError(400, "invalid_input", "Malformed targets.");
          }
          const targetPaths = Object.keys(targets);
          if (targetPaths.length > 64) {
            throw new HttpError(400, "invalid_input", "Too many targets.");
          }
          const changed = [];
          for (const path of targetPaths) {
            const knownEtag = targets[path];
            try {
              const current = source
                ? await (typeof source.directoryFingerprint === "function"
                  ? source.directoryFingerprint(path)
                  : null)
                : await directoryFingerprint(browsePath(path), { guard: protectedPaths });
              if (current === null || current !== knownEtag) {
                changed.push(path);
              }
            } catch {
              changed.push(path);
            }
          }
          sendJson(response, 200, { changed, server: serverId });
          return;
        }
        // The viewer gives a page's ticket back when it closes or redraws it.
        if (method === "POST" && url.pathname === "/api/browse/tickets/revoke") {
          requireWriteAuthorization(request, csrfToken);
          const body = await readJsonBody(request, maxBodyBytes);
          if (typeof body.ticket === "string") tickets.revokeSite(body.ticket);
          sendJson(response, 200, { ok: true });
          return;
        }
        if (method === "POST" && url.pathname === "/api/browse/tickets") {
          requireWriteAuthorization(request, csrfToken);
          const body = await readJsonBody(request, maxBodyBytes);
          const { serverId, source } = fileSource(body.server);
          const filePath = source ? String(body.path) : browsePath(body.path);
          // Refused here rather than when the link is followed: a download
          // link that fails opens as a broken download, not as a reason.
          if (!source) await refuseProtected(filePath, protectedPaths).catch(browseFailure);
          // Which door this link opens is decided here, on a request that
          // carried the CSRF token, from the name alone. A file with no viewable
          // type gets no view link at all rather than a downgraded one.
          if (body.view === true && body.site === true) {
            // A page with its folder: the ticket stands for the folder, and
            // carries what this browser's Settings > Files allows it.
            if (!opensAsSite(filePath)) throw new HttpError(415, "not_viewable", "That kind of file cannot be shown here.");
            const { root, entry } = siteOf(filePath);
            const ticket = tickets.issueSite({ root, entry, serverId, internet: body.internet === true, scripts: body.scripts === true });
            sendJson(response, 201, { ticket, url: `/api/browse/site/${ticket}/${encodeURIComponent(entry)}` });
            return;
          }
          const inlineType = body.view === true ? inlineTypeFor(filePath) : null;
          if (body.view === true && !inlineType) {
            throw new HttpError(415, "not_viewable", "That kind of file cannot be shown here.");
          }
          sendJson(response, 201, {
            ticket: tickets.issue(filePath, serverId, inlineType, inlineType ? isMarkdown(filePath) : false),
          });
          return;
        }
        // A download link that did not match the ticket pattern above is a
        // stale or mistyped one, which reads as expired rather than as a bad
        // method.
        if (method === "GET" && url.pathname.startsWith("/api/browse/download/")) {
          throw new HttpError(404, "ticket_expired", "This download link has expired.");
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      // Sign-ins, listed by browser and date. Ending one needs no password:
      // it only ever takes access away.
      if (method === "GET" && url.pathname === "/api/auth/sessions") {
        const current = auth.currentSessionId(request.headers.cookie);
        sendJson(response, 200, {
          sessions: auth.sessionSummaries().map((session) => ({ ...session, current: session.id === current })),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/sessions/end") {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (!(await auth.endSession(body.id))) {
          throw new HttpError(404, "session_not_found", "This sign-in has already ended.");
        }
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/sessions/end-all") {
        requireWriteAuthorization(request, csrfToken);
        await readJsonBody(request, maxBodyBytes);
        await auth.endAllSessions();
        response.setHeader("Set-Cookie", auth.clearSessionCookie({ secure: isSecureRequest(request) }));
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/logout") {
        requireWriteAuthorization(request, csrfToken);
        await readJsonBody(request, maxBodyBytes);
        await auth.endCurrentSession(request.headers.cookie);
        response.setHeader("Set-Cookie", auth.clearSessionCookie({ secure: isSecureRequest(request) }));
        sendJson(response, 200, { ok: true });
        return;
      }

      if (method === "GET" && url.pathname === "/api/auth/passkeys") {
        sendJson(response, 200, { passkeys: auth.passkeySummaries() });
        return;
      }

      // Adding or removing a passkey asks for the password again: a stolen
      // session alone must not be able to plant a sign-in that outlives it.
      if (method === "POST" && url.pathname === "/api/auth/passkeys/register/options") {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (!passkeys) {
          throw new HttpError(503, "passkey_unavailable", "Passkeys are unavailable.");
        }
        await requirePasswordAgain(request, response, body.password, { freshLoginCounts: true });
        sendJson(response, 200, await passkeys.beginRegistration(requestOrigin(request)));
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/passkeys/remove") {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        await requirePasswordAgain(request, response, body.password);
        if (!(await auth.removePasskey(body.handle))) {
          throw new HttpError(404, "passkey_not_registered", "This passkey is not registered.");
        }
        // Every other session ended with the removal; this browser keeps going.
        sendAuthenticatedSession(response, request, auth, { passkeyAvailable: auth.hasPasskeys });
        return;
      }

      if (method === "POST" && url.pathname === "/api/auth/passkeys/register/verify") {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (!passkeys) {
          throw new HttpError(503, "passkey_unavailable", "Passkeys are unavailable.");
        }
        if (
          typeof body.attemptId !== "string" ||
          !body.credential ||
          typeof body.credential !== "object" ||
          Array.isArray(body.credential)
        ) {
          throw new HttpError(400, "invalid_passkey_response", "The passkey response is invalid.");
        }
        if (!(await passkeys.finishRegistration(
          requestOrigin(request),
          body.attemptId,
          body.credential,
          { label: passkeyLabel(request.headers["user-agent"]) },
        ))) {
          throw new HttpError(400, "passkey_verification_failed", "Could not verify the passkey.");
        }
        sendJson(response, 200, { ok: true, passkeyAvailable: true });
        return;
      }

      if (method === "GET" && url.pathname === "/api/bootstrap") {
        sendJson(response, 200, {
          authRequired: auth.required,
          csrfToken,
          allowedKeys: ALLOWED_KEYS,
          pollIntervalMs: 1_000,
          pushPublicKey: push?.publicKey || null,
          // Herdr SSH machines still registered with Herdr, which are not shown.
          legacyMachines: legacyMachines(),
          // Whether other PCs can be connected here (Connect PC), and this
          // PC's own Connect PC port for Details.
          servers: Boolean(profiles),
          connectPc,
          // Whether Settings → Plugins can manage Herdr's plugins here (only
          // with sign-in on, which authRequired says).
          plugins: Boolean(plugins),
          // Whether Settings → Herdr can change Herdr's settings here (also
          // only with sign-in on).
          herdrSettings: Boolean(herdrSettings),
          connectPcAccess: Boolean(connectPcAccess),
          // Bytes, or null when files may be any size.
          maxTransferBytes: Number.isFinite(maxTransferBytes) ? maxTransferBytes : null,
        });
        return;
      }

      if (url.pathname === "/api/push/subscriptions") {
        if (!push) {
          throw new HttpError(503, "push_unavailable", "Push notifications are unavailable");
        }
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (method === "POST") {
          await push.subscribe(body.subscription);
          await notificationMonitor?.poll?.();
          sendJson(response, 201, { ok: true });
          return;
        }
        if (method === "DELETE") {
          await push.unsubscribe(body.endpoint);
          sendEmpty(response, 204);
          return;
        }
      }

      if (method === "GET" && url.pathname === "/api/snapshot") {
        sendJson(response, 200, { snapshot: await herdr.snapshot() });
        return;
      }

      if (method === "POST" && url.pathname === "/api/workspaces") {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        sendJson(response, 201, await createProject(body));
        return;
      }

      const workspaceRenameMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/rename$/,
      );
      if (method === "POST" && workspaceRenameMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        await herdr.renameWorkspace(
          decodePaneId(workspaceRenameMatch[1]),
          body.label,
        );
        sendJson(response, 200, { ok: true });
        return;
      }

      const workspaceTabsMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/tabs$/,
      );
      if (method === "POST" && workspaceTabsMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        sendJson(response, 201, await createSession(decodePaneId(workspaceTabsMatch[1]), body));
        return;
      }

      // The agents a machine has installed, for the New session dialog.
      if (method === "GET" && url.pathname === "/api/agents") {
        requireSameOrigin(request);
        const { serverId, agents } = await agentsOn(url.searchParams.get("server"));
        sendJson(response, 200, { server: serverId, supported: agents !== null, agents: agents ?? [] });
        return;
      }

      // A project's earlier sessions of one agent, for the New session dialog.
      const workspaceSessionsMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/agent-sessions$/u);
      if (method === "GET" && workspaceSessionsMatch) {
        requireSameOrigin(request);
        sendJson(response, 200, await projectSessions(decodePaneId(workspaceSessionsMatch[1]), url.searchParams.get("agent"), url.searchParams.get("folder")));
        return;
      }

      const workspaceCloseMatch = url.pathname.match(
        /^\/api\/workspaces\/([^/]+)\/close$/,
      );
      if (method === "POST" && workspaceCloseMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (body.confirmed !== true) {
          throw new HttpError(400, "confirmation_required", "Close confirmation is required");
        }
        await herdr.closeWorkspace(decodePaneId(workspaceCloseMatch[1]));
        sendJson(response, 200, { snapshot: await herdr.snapshot() });
        return;
      }

      // A workspace's Git worktrees (src/herdr-worktrees.mjs): the checkouts
      // of its repository, a new one on a branch, an existing one opened, and
      // a worktree workspace's checkout removed. The made or opened
      // workspace's first pane comes back for the page to select.
      const worktreeMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/(worktrees|worktrees\/open|worktree\/remove)$/u);
      if (worktreeMatch && (method === "POST" || (method === "GET" && worktreeMatch[2] === "worktrees"))) {
        const workspaceId = decodePaneId(worktreeMatch[1]);
        if (typeof herdr.listWorktrees !== "function") {
          throw new HttpError(501, "worktrees_unsupported", "This server cannot manage Git worktrees.");
        }
        if (method === "GET") {
          requireSameOrigin(request);
          sendJson(response, 200, await herdr.listWorktrees(workspaceId));
          return;
        }
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (worktreeMatch[2] === "worktree/remove") {
          if (body.confirmed !== true) throw new HttpError(400, "confirmation_required", "Remove confirmation is required");
          const removed = await herdr.removeWorktree(workspaceId, { force: body.force });
          sendJson(response, 200, { removed, snapshot: await herdr.snapshot().catch(() => null) });
          return;
        }
        const made = worktreeMatch[2] === "worktrees"
          ? await createWorktree(workspaceId, body)
          : await herdr.openWorktree(workspaceId, { path: body.path, label: body.label });
        // Made either way: an unreadable snapshot is reloaded by the page.
        sendJson(response, worktreeMatch[2] === "worktrees" ? 201 : 200, {
          worktree: made, paneId: made?.pane_id ?? null, snapshot: await herdr.snapshot().catch(() => null),
        });
        return;
      }

      const tabRenameMatch = url.pathname.match(/^\/api\/tabs\/([^/]+)\/rename$/);
      if (method === "POST" && tabRenameMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        await herdr.renameTab(decodePaneId(tabRenameMatch[1]), body.label);
        sendJson(response, 200, { ok: true });
        return;
      }

      // Dragging in the sidebar. A session moves within its project, or to
      // another project of the same machine and Herdr session (one pane only);
      // the pane it carries comes back with their new ids so the page can keep its place.
      const tabMoveMatch = url.pathname.match(/^\/api\/tabs\/([^/]+)\/move$/);
      if (method === "POST" && tabMoveMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        const tabId = decodePaneId(tabMoveMatch[1]);
        let moved = { tab_id: tabId, panes: [], reordered: true };
        if (body.workspaceId === undefined) await herdr.moveTab(tabId, body.insertIndex);
        else {
          if (typeof body.workspaceId !== "string") throw new InputValidationError("Invalid workspace id");
          moved = await herdr.moveTabToWorkspace(tabId, body.workspaceId, body.insertIndex);
        }
        // The move has happened; a snapshot that cannot be read now must not
        // lose the new pane ids the page needs to follow it. It reloads.
        const snapshot = await herdr.snapshot().catch(() => null);
        sendJson(response, 200, { moved, snapshot });
        return;
      }

      const workspaceMoveMatch = url.pathname.match(/^\/api\/workspaces\/([^/]+)\/move$/);
      if (method === "POST" && workspaceMoveMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        await herdr.moveWorkspace(decodePaneId(workspaceMoveMatch[1]), body.insertIndex);
        // Moved either way: an unreadable snapshot is reloaded by the page.
        sendJson(response, 200, { snapshot: await herdr.snapshot().catch(() => null) });
        return;
      }

      const tabCloseMatch = url.pathname.match(/^\/api\/tabs\/([^/]+)\/close$/);
      if (method === "POST" && tabCloseMatch) {
        requireWriteAuthorization(request, csrfToken);
        const body = await readJsonBody(request, maxBodyBytes);
        if (body.confirmed !== true) {
          throw new HttpError(400, "confirmation_required", "Close confirmation is required");
        }
        await herdr.closeTab(decodePaneId(tabCloseMatch[1]));
        sendJson(response, 200, { snapshot: await herdr.snapshot() });
        return;
      }

      // Everything under /api/panes/:id (src/pane-routes.mjs). Here, after the
      // sign-in gate above, so each of those routes is behind it.
      if (await paneRoutes(request, response, url, method)) return;

      if (
        method !== "GET" &&
        method !== "HEAD" &&
        method !== "POST" &&
        method !== "DELETE"
      ) {
        response.setHeader("Allow", "GET, HEAD, POST, DELETE");
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }

      throw new HttpError(404, "not_found", "Not found");
    } catch (error) {
      const publicError = errorResponse(error);
      if (publicError.status >= 500) {
        logger.error?.("request failed", {
          method: request.method,
          path: request.url?.split("?", 1)[0],
          code: publicError.code,
        });
      }
      if (!response.headersSent) {
        sendJson(response, publicError.status, {
          error: {
            code: publicError.code,
            message: publicError.message,
            ...(publicError.details === undefined ? {} : { details: publicError.details }),
          },
        });
      } else {
        response.destroy();
      }
    }
  });

  // Node's requestTimeout covers a request's whole body and cannot be set per
  // route, so it is off and guardRequestTime applies the same limit to every
  // request except an upload, which may run as long as it keeps sending.
  // headersTimeout keeps the slowloris defence on the header phase.
  server.requestTimeout = 0;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;

  // A connected PC answers for its own files, so the id resolves to that
  // PC's client; local keeps the filesystem path.
  function fileSource(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      return { serverId: LOCAL_SERVER, source: null };
    }
    const source = herdr.fileClient?.(value);
    if (!source) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, source };
  }

  // Starts HerdRabbit's own update on this PC or a connected PC, for
  // /api/update/run and HerdRabbit's Update in Plugins alike: the request
  // names a PC and nothing else. One start a minute per PC, the slot given
  // back when nothing started. Answers the run as it began.
  async function startAppUpdate(value) {
    const { serverId, remote } = updateSource(value);
    if (!remote && !updater) throw new HttpError(404, "update_unavailable", "This PC cannot update itself from here.");
    if (remote && typeof remote.updateRun !== "function") {
      throw new HttpError(501, "link_unsupported", "That PC is too old to be updated from here; update it there.");
    }
    updateRuns(serverId);
    let status;
    try {
      status = remote ? await remote.updateRun() : await updater.start();
    } catch (error) {
      updateRuns.release(serverId);
      throw error;
    }
    return { ...status, server: serverId, supported: true };
  }

  function updateSource(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      return { serverId: LOCAL_SERVER, remote: null };
    }
    const remote = typeof value === "string" ? herdr.updateClient?.(value) : null;
    if (!remote) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, remote };
  }

  // The agents a machine can start: this PC's own finder, or a connected
  // PC's answer over its link. Null when that machine cannot tell (no finder,
  // or a PC from before this).
  async function agentsOn(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      return { serverId: LOCAL_SERVER, agents: installedAgents ? await installedAgents.list() : null };
    }
    const remote = typeof value === "string" ? herdr.agentsClient?.(value) : null;
    if (!remote) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, agents: (await remote.installedAgents?.()) ?? null };
  }

  // The sessions of `agent` the project's machine lists in `folder`: this
  // PC's own lister, or a connected PC's answer over its link. Null when that
  // machine cannot tell (no lister, or a PC from before this).
  async function sessionsOn(serverId, agent, folder) {
    let sessions;
    try {
      if (serverId === LOCAL_SERVER) sessions = agentSessions ? await agentSessions.list(agent, folder) : null;
      else {
        const remote = herdr.agentsClient?.(serverId);
        if (!remote) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
        sessions = typeof remote.agentSessions === "function" ? await remote.agentSessions(agent, folder) : null;
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "sessions_unavailable", "Earlier conversations could not be read just now. Try again in a moment.");
    }
    return Array.isArray(sessions) ? sessions : null;
  }

  // A Files path, with `~` and `~/…` for the home folder of the machine read
  // (a connected PC lists its home when asked for no path).
  async function browseTarget(value, source) {
    if (typeof value !== "string" || !(value === "~" || value.startsWith("~/"))) return value;
    const rest = value.slice(2);
    if (!source) return resolve(homeDirectory, rest);
    if (rest === "") return null;
    if (typeof source.home !== "function") return value;
    const home = await source.home();
    // A connected Windows PC's home (C:\Users\me) joins by Windows' rules.
    return /^[A-Za-z]:[\\/]/u.test(home) ? win32.resolve(home, rest) : resolve(home, rest);
  }

  const noFolder = (value) => value === undefined || value === null || value === "";

  // A folder asked for a new workspace or tab on `serverId`'s machine. This
  // PC checks its own (`~` is homeDirectory). `asOpened` is the dialog's own
  // folder, left as it opened: a connected PC too old to open folders makes
  // the workspace or tab as before rather than being refused. One that opens folders
  // checks one there, `~` being its home, and one that does not is refused.
  async function requestedFolder(value, serverId, { asOpened = false } = {}) {
    if (serverId === LOCAL_SERVER) return existingFolder(value, { home: homeDirectory, guard: protectedPaths });
    if (!isFolderRequest(value)) throw invalidFolder();
    if (!(await herdr.agentsClient?.(serverId)?.opensFolders?.())) {
      if (asOpened) return null;
      throw new HttpError(501, "link_unsupported", "That PC is too old to open a chosen folder from here; update it there.");
    }
    return value;
  }

  // A folder asked for, as an absolute path on `serverId`'s machine, to list
  // its earlier sessions or to resume one in it. This PC checks its own
  // folder like a new tab's; a connected PC's `~` is expanded with the home
  // that PC reports. Null when that PC cannot say its home (a PC from before
  // that): the caller then answers that the machine cannot list.
  async function folderOnMachine(value, serverId) {
    if (serverId === LOCAL_SERVER) return existingFolder(value, { home: homeDirectory, guard: protectedPaths });
    if (!isFolderRequest(value)) throw invalidFolder();
    if (!(value === "~" || value.startsWith("~/"))) return resolve(value);
    const remote = herdr.agentsClient?.(serverId);
    if (typeof remote?.home !== "function") return null;
    return resolve(await remote.home(), value.slice(2));
  }

  function projectOf(snapshot, workspaceId) {
    const workspace = (snapshot.workspaces ?? []).find((item) => item.workspace_id === workspaceId);
    if (!workspace) throw new HttpError(404, "unknown_workspace", "That workspace is no longer there.");
    return workspace;
  }

  // { agent, folder, supported, reason, sessions }: `reason` says why a list
  // cannot be had, "agent" (no resume flag known for it) or "machine".
  // `asked` is the Folder the dialog now shows (optional): sessions are listed
  // for it, on the project's machine, instead of for the project's own folder.
  async function projectSessions(workspaceId, agent, asked = null) {
    if (agentCommand(agent) === null) throw new InputValidationError("Unknown agent");
    const snapshot = await herdr.snapshot();
    const workspace = projectOf(snapshot, workspaceId);
    const serverId = workspace.server_id ?? LOCAL_SERVER;
    let folder;
    if (noFolder(asked)) folder = projectFolder(snapshot, workspaceId);
    else {
      folder = await folderOnMachine(asked, serverId);
      // a PC that cannot tell its home cannot be asked about a `~` folder
      if (folder === null) return { agent, folder: null, supported: false, reason: "machine", sessions: [] };
    }
    const answer = (sessions, reason = null) => ({ agent, folder, supported: reason === null, reason, sessions });
    if (!canResume(agent)) return answer([], "agent");
    if (folder === null) return answer([]);
    const sessions = await sessionsOn(serverId, agent, folder);
    return sessions === null ? answer([], "machine") : answer(sessions);
  }

  // Refused unless `serverId`'s machine says it has `agent` installed.
  async function requireAgentOn(serverId, agent) {
    const { agents } = await agentsOn(serverId);
    if (agents === null) {
      throw new HttpError(501, "link_unsupported", "That PC is too old to start agents from here; update it there.");
    }
    if (!agents.includes(agent)) {
      throw new HttpError(409, "agent_not_installed", "That agent is not installed on that machine. Choose another, or install it there first.");
    }
  }

  // A new project in a Herdr session, with a shell or with an agent started in
  // its first pane, in a folder asked for (`folder`) or Herdr's own choice. As for a new session, everything that can be refused is
  // refused before Herdr is asked to make anything, and the command typed is
  // the agent table's. It is typed only into the pane the create call itself
  // named, once the snapshot shows that pane in that call's new project on
  // the machine asked: a PC that does not name it is not asked to start one.
  async function createProject(body) {
    const agent = body.agent === undefined || body.agent === null || body.agent === "" ? null : body.agent;
    if (agent !== null && agentCommand(agent) === null) throw new InputValidationError("Unknown agent");
    const sessionId = body.herdrSessionId;
    const wantsFolder = !noFolder(body.folder);
    const plain = () => sessionId === undefined ? herdr.createWorkspace(body.label) : herdr.createWorkspace(body.label, sessionId);
    if (agent === null && !wantsFolder) return plainProject(await plain());
    const before = await herdr.snapshot();
    let serverId = LOCAL_SERVER;
    if (sessionId !== undefined) {
      const session = typeof sessionId === "string"
        ? (before.herdr_sessions ?? []).find((item) => item.session_id === sessionId) : null;
      if (!session) throw new InputValidationError("Choose a running session");
      serverId = session.server_id ?? LOCAL_SERVER;
    }
    if (agent !== null) {
      await requireAgentOn(serverId, agent);
      if (serverId !== LOCAL_SERVER && !(await herdr.agentsClient?.(serverId)?.namesNewProjects?.())) {
        throw new HttpError(501, "link_unsupported", "That PC is too old to start an agent in a new workspace from here; update it there.");
      }
    }
    const cwd = wantsFolder ? await requestedFolder(body.folder, serverId, { asOpened: body.folderAsOpened === true }) : null;
    const create = () => cwd === null ? plain() : herdr.createWorkspace(body.label, sessionId, { cwd });
    if (agent === null) return plainProject(await create());
    const knownProjects = new Set((before.workspaces ?? []).map((item) => item.workspace_id));
    const made = await create();
    const after = await herdr.snapshot();
    const { paneId } = madeProjectPane(made, after, serverId, knownProjects);
    await herdr.sendText(paneId, agentCommand(agent), { submit: true });
    return { snapshot: after, paneId };
  }

  // A shell project's answer: the snapshot, and its first pane when the
  // create call named one the snapshot shows.
  async function plainProject(made) {
    const snapshot = await herdr.snapshot();
    const paneId = typeof made?.pane_id === "string" && (snapshot.panes ?? []).some((pane) => pane.pane_id === made.pane_id)
      ? made.pane_id : null;
    return paneId === null ? { snapshot } : { snapshot, paneId };
  }

  // The first pane of the project a create call named: a project new since
  // `knownProjects`, on `serverId`'s machine, with that tab and pane in it.
  function madeProjectPane(made, after, serverId, knownProjects) {
    const projectPaneMissing = () => new HttpError(502, "project_pane_missing", "The workspace was made, but its first pane could not be found, so no agent was started. Start one from the workspace's ⋯ menu.");
    const workspaceId = made?.workspace_id;
    const workspace = typeof workspaceId === "string" && !knownProjects.has(workspaceId)
      ? (after.workspaces ?? []).find((item) => item.workspace_id === workspaceId) : null;
    if (!workspace || (workspace.server_id ?? LOCAL_SERVER) !== serverId || !made.tab_id || !made.pane_id) {
      throw projectPaneMissing();
    }
    try {
      return madeTab(made, after, workspaceId, new Set());
    } catch {
      throw projectPaneMissing();
    }
  }

  // A new worktree of a workspace's repository, optionally with an agent
  // started in its first pane. As for a new workspace, the agent is checked
  // on the workspace's machine before Herdr is asked to make anything, the
  // command typed is the agent table's, and it is typed only into the pane
  // the create call named, once the snapshot shows it in that call's new
  // workspace on that machine.
  async function createWorktree(workspaceId, body) {
    const agent = body.agent === undefined || body.agent === null || body.agent === "" ? null : body.agent;
    const options = { branch: body.branch, base: body.base, label: body.label };
    if (agent === null) return herdr.createWorktree(workspaceId, options);
    if (agentCommand(agent) === null) throw new InputValidationError("Unknown agent");
    const before = await herdr.snapshot();
    const serverId = projectOf(before, workspaceId).server_id ?? LOCAL_SERVER;
    await requireAgentOn(serverId, agent);
    const knownProjects = new Set((before.workspaces ?? []).map((item) => item.workspace_id));
    const made = await herdr.createWorktree(workspaceId, options);
    let paneId;
    try {
      ({ paneId } = madeProjectPane(made, await herdr.snapshot(), serverId, knownProjects));
    } catch {
      throw new HttpError(502, "worktree_pane_missing", "The worktree was made, but its first pane could not be found, so no agent was started. Start one from the workspace's ⋯ menu.");
    }
    await herdr.sendText(paneId, agentCommand(agent), { submit: true });
    return made;
  }

  // A new session in a project: a shell, optionally named, optionally in a
  // folder asked for, optionally with an agent started in it, or an earlier
  // session of that agent resumed in the folder asked for, or else the project's. Everything that can be refused is refused before Herdr
  // is asked to make anything; the command typed is the agent table's, plus
  // for a resume an id of that agent's shape that the project's machine has
  // just listed for the folder. Nothing of the request is typed as it came.
  async function createSession(workspaceId, body) {
    const agent = body.agent === undefined || body.agent === null || body.agent === "" ? null : body.agent;
    const resume = body.resume === undefined || body.resume === null || body.resume === "" ? null : body.resume;
    if (agent !== null && agentCommand(agent) === null) throw new InputValidationError("Unknown agent");
    if (resume !== null && agent === null) throw new InputValidationError("Choose the agent of the conversation to resume");
    const command = agent === null ? null : resume === null ? agentCommand(agent) : resumeCommand(agent, resume);
    if (command === null && agent !== null) throw new InputValidationError("Invalid conversation id");
    const label = body.label === undefined || body.label === null || (typeof body.label === "string" && body.label.trim() === "")
      ? null : validation.validateTabLabel(body.label);
    const wantsFolder = !noFolder(body.folder);
    if (agent === null && label === null && !wantsFolder) {
      await herdr.createTab(workspaceId);
      return { snapshot: await herdr.snapshot() };
    }
    const before = await herdr.snapshot();
    const workspace = projectOf(before, workspaceId);
    const serverId = workspace.server_id ?? LOCAL_SERVER;
    if (agent !== null) await requireAgentOn(serverId, agent);
    let folder = wantsFolder ? await requestedFolder(body.folder, serverId, { asOpened: body.folderAsOpened === true }) : null;
    if (resume !== null) {
      // a chosen folder is where it opens, and where the id must be listed;
      // otherwise the project's own folder
      if (wantsFolder) {
        const chosen = await folderOnMachine(body.folder, serverId);
        if (chosen === null) throw new HttpError(501, "link_unsupported", "That PC is too old to resume conversations in a chosen folder from here; update it there.");
        folder = chosen;
      } else folder = projectFolder(before, workspaceId);
      const listed = folder === null ? [] : await sessionsOn(serverId, agent, folder);
      if (listed === null) {
        throw new HttpError(501, "link_unsupported", "That PC is too old to resume conversations from here; update it there.");
      }
      if (!listed.some((session) => session?.id === resume)) {
        throw new HttpError(409, "session_not_found", "That conversation is no longer in that folder. Choose another, or start a new one.");
      }
    }
    const knownTabs = new Set((before.tabs ?? []).map((tab) => tab.tab_id));
    // a resumed session opens where the agent kept it: some agents find a session only from its own folder
    const made = await herdr.createTab(workspaceId, { cwd: folder ?? undefined });
    const after = await herdr.snapshot();
    const { tabId, paneId } = madeTab(made, after, workspaceId, knownTabs);
    if (label !== null) await herdr.renameTab(tabId, label);
    if (command !== null) await herdr.sendText(paneId, command, { submit: true });
    return { snapshot: label === null ? after : await herdr.snapshot(), paneId };
  }

  // The tab a create call made: the ids its answer names, or, from a Herdr or
  // PC that names none, the one tab new in that project since. Two new tabs
  // there (someone else made one meanwhile), or none, cannot be told apart,
  // so nothing is typed into either.
  function madeTab(made, after, workspaceId, knownTabs) {
    // The ids the create call named, if the snapshot shows that pane in that
    // tab of this project: a connected PC's answer is not taken on trust.
    if (made?.tab_id && made?.pane_id) {
      const tab = (after.tabs ?? []).find((item) => item.tab_id === made.tab_id);
      const pane = (after.panes ?? []).find((item) => item.pane_id === made.pane_id);
      if (tab?.workspace_id === workspaceId && pane?.tab_id === made.tab_id) return { tabId: made.tab_id, paneId: made.pane_id };
      throw new HttpError(502, "session_missing", "The new tab was made but could not be found. Refresh and try again.");
    }
    const fresh = (after.tabs ?? []).filter((item) => item.workspace_id === workspaceId && !knownTabs.has(item.tab_id));
    const panes = fresh.length === 1 ? (after.panes ?? []).filter((item) => item.tab_id === fresh[0].tab_id) : [];
    if (panes.length !== 1) {
      throw new HttpError(502, "session_missing", "The new tab was made but could not be found. Refresh and try again.");
    }
    return { tabId: fresh[0].tab_id, paneId: panes[0].pane_id };
  }

  function accountsSource(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      return { serverId: LOCAL_SERVER, source: aiAccounts };
    }
    const source = typeof value === "string" ? herdr.aiAccountsClient?.(value) : null;
    if (!source) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, source };
  }

  // A plugin list with each plugin's `updateAvailable`, against the hub's own
  // copy of Herdr's marketplace (the same for every machine): true, false, or
  // null when it cannot be told. The marketplace never fails the list.
  async function withUpdates(state) {
    const plugins = typeof marketplace?.updatesFor === "function"
      ? await marketplace.updatesFor(state.plugins).catch(() => null) : null;
    return { ...state, plugins: plugins ?? state.plugins.map((plugin) => ({ ...plugin, updateAvailable: null })) };
  }

  // The pane a plugin action runs for, or a plugin pane opens beside, by its
  // id on the plugin's machine: a connected PC's pane is `<server>!<id>` on
  // this page. None is null (an action then runs where Herdr's focus is).
  function paneOnServer(serverId, value) {
    if (value === undefined || value === null || value === "") return null;
    const wrong = () => new HttpError(400, "invalid_pane", "That pane is not on the plugin's machine.");
    if (typeof value !== "string" || value.length > 512) throw wrong();
    if (serverId === LOCAL_SERVER) {
      if (value.includes("!")) throw wrong();
      return value;
    }
    if (!value.startsWith(`${serverId}!`) || value.length === serverId.length + 1) throw wrong();
    return value.slice(serverId.length + 1);
  }

  // Plugin routes address a machine like account routes: a connected PC runs
  // Herdr's plugin commands itself, over its link.
  function pluginsSource(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      if (!plugins) throw new HttpError(404, "plugins_unavailable", "This PC cannot manage Herdr's plugins from here.");
      return { serverId: LOCAL_SERVER, source: plugins };
    }
    const source = typeof value === "string" ? herdr.pluginsClient?.(value) : null;
    if (!source) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, source };
  }

  // Herdr's settings routes address a machine like plugin routes: a connected
  // PC runs Herdr's commands and writes its own config.toml, over its link.
  function herdrSettingsSource(value) {
    if (value === undefined || value === null || value === "" || value === LOCAL_SERVER) {
      if (!herdrSettings) throw new HttpError(404, "herdr_settings_unavailable", "This PC cannot change Herdr's settings from here.");
      return { serverId: LOCAL_SERVER, source: herdrSettings };
    }
    const source = typeof value === "string" ? herdr.herdrSettingsClient?.(value) : null;
    if (!source) throw new HttpError(404, "unknown_server", "That server is no longer configured.");
    return { serverId: value, source };
  }

  // A sign-in runs in a project of its own on the machine being signed in to.
  // The command typed there names only the empty directory to sign in to.
  async function openLoginPane(serverId, herdrSessionId, login) {
    if (herdrSessionId !== undefined && typeof herdrSessionId !== "string") {
      throw new InputValidationError("Invalid session id");
    }
    const remote = serverId !== LOCAL_SERVER;
    if (remote && !herdrSessionId?.startsWith(`${serverId}!`)) {
      throw new InputValidationError("Choose a running session on that server");
    }
    if (!remote && herdrSessionId?.includes("!")) throw new InputValidationError("Invalid session id");
    const label = `${AI_LOGIN_LABEL_PREFIX}${login.label} (${login.loginId.slice(6, 14)})`;
    await (herdrSessionId === undefined ? herdr.createWorkspace(label) : herdr.createWorkspace(label, herdrSessionId));
    const snapshot = await herdr.snapshot();
    const workspace = (snapshot.workspaces ?? []).find((item) =>
      item.label === label && (item.server_id ?? LOCAL_SERVER) === serverId);
    const pane = workspace && (snapshot.panes ?? []).find((item) => item.workspace_id === workspace.workspace_id);
    if (!pane) throw new HttpError(502, "login_pane_missing", "The sign-in terminal could not be opened.");
    await herdr.sendText(pane.pane_id, login.command, { submit: true });
    return { workspaceId: workspace.workspace_id, paneId: pane.pane_id, snapshot };
  }

  // Only a sign-in project on the same server is closed, whatever id arrives.
  async function closeLoginWorkspace(serverId, workspaceId) {
    if (typeof workspaceId !== "string") return;
    const snapshot = await herdr.snapshot();
    const workspace = (snapshot.workspaces ?? []).find((item) => item.workspace_id === workspaceId &&
      (item.server_id ?? LOCAL_SERVER) === serverId && String(item.label).startsWith(AI_LOGIN_LABEL_PREFIX));
    if (workspace) await herdr.closeWorkspace(workspaceId).catch(() => {});
  }

  const tickets = downloadTickets();
  // One run started per PC a minute, from this page, on top of each PC's own limit.
  const updateRuns = runLimiter(60_000, now);
  const herdrRuns = runLimiter(60_000, now);
  const withDirectorySlot = directoryReadLimiter(4);
  const outputWatcher = terminalOutputWatcher({ herdr, outputWindow, outputReadLines });
  const paneRoutes = createPaneRoutes({
    herdr,
    conversationService,
    promptService,
    slashCommandCatalog,
    wbsService,
    notificationMonitor,
    outputRevisions,
    outputWatcher,
    asksForSecret,
    requireWrite: (request) => requireWriteAuthorization(request, csrfToken),
    requireSameOrigin,
    maxBodyBytes,
  });
  attachTerminalWebSocket({
    server,
    onSessionsEnded: (listener) => auth.onSessionsEnded?.(listener) ?? (() => {}),
    // The sign-in a socket speaks for: a message sent again counts as one only under it.
    sessionOf: (request) => cookieValue(request.headers.cookie, "herdr_session") ?? "",
    authorizeUpgrade(request) {
      if (!hasValidHost(request, normalizedAllowedHosts) || !request.headers.origin) throw new Error("Origin required");
      requireSameOrigin(request);
      if (auth.required && !auth.hasValidSession(request.headers.cookie)) throw new Error("Authentication required");
    },
    authorizeMessage(request, credentials) {
      if (!credentials || !safeTokenEquals(csrfToken, credentials.csrf)) throw new Error("Write token rejected");
      if (auth.required && (!auth.hasValidSession(request.headers.cookie) ||
          !auth.hasValidLaunchToken(credentials.launchToken))) throw new Error("Authentication required");
    },
    async sendInput(message) {
      let secret = false;
      if (message.keys) await herdr.sendKeys(message.paneId, validation.validateKeys(message.keys), { stop: validation.validateStop(message.stop) });
      else {
        const text = validation.validateText(message.text);
        if (message.submit === true) secret = await asksForSecret(message.paneId);
        await herdr.sendText(message.paneId, text, { submit: message.submit === true });
      }
      outputWatcher.input(message.paneId);
      promptService.nudge(message.paneId);
      return { secret };
    },
    watchOutput: (...args) => outputWatcher.watch(...args),
    watchStatuses: typeof herdr.watchStatuses === "function"
      ? (paneIds, onStatus, onError) => herdr.watchStatuses(paneIds, onStatus, onError)
      : undefined,
    attachments,
    onRequest: (paneId, text) => notificationMonitor?.recordRequest(paneId, text),
    watchConversation: (paneId, listener) => conversationMonitor.watch(paneId, listener),
    watchPrompt: (paneId, listener) => promptService.watch(paneId, listener),
  });
  server.once("close", () => { conversationMonitor.stop(); promptService.stop(); });

  return Object.freeze({ server, csrfToken, conversationMonitor });
}
