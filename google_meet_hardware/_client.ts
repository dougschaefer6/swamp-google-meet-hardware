import { z } from "npm:zod@4.3.6";

/**
 * Google Meet Hardware monitoring client.
 *
 * Uses a GCP service account with domain-wide delegation to access
 * the Google Workspace Admin Reports API (meet_hardware application).
 *
 * The service account must be authorized in the target Workspace domain's
 * Admin Console under Security > API Controls > Domain-wide Delegation
 * with scope: https://www.googleapis.com/auth/admin.reports.audit.readonly
 *
 * Credentials are passed via globalArguments, typically from vault:
 *   serviceAccountJson: ${{ vault.get(<vault>, google-sa-json) }}
 *   adminEmail:         admin user to impersonate (e.g., admin@example.com)
 *   customerId:         optional Workspace customer ID, sent as the Reports
 *                       API customerId query parameter when set
 */

export const GoogleMeetHardwareGlobalArgsSchema = z.object({
  serviceAccountJson: z.string().meta({ sensitive: true }).describe(
    "GCP service account JSON key (entire file contents). Use: ${{ vault.get(<vault>, google-sa-json) }}",
  ),
  adminEmail: z.string().meta({ sensitive: true }).describe(
    "Workspace admin email to impersonate via domain-wide delegation",
  ),
  customerId: z.string().meta({ sensitive: true }).optional().describe(
    "Optional Google Workspace customer ID (e.g., C0xxxxxxx). When set it is sent as the Reports API customerId query parameter; when omitted the API uses the impersonated admin's own customer.",
  ),
});

// --- JWT / OAuth helpers (zero external dependencies) ---

function base64url(data: Uint8Array): string {
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

function base64urlEncode(str: string): string {
  return base64url(new TextEncoder().encode(str));
}

function pemToDer(pem: string): Uint8Array {
  // Strip PEM header/footer lines and decode base64 body to DER bytes.
  const b64 = pem
    .split("\n")
    .filter((l) => !l.startsWith("-----"))
    .join("")
    .trim();
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function signRS256(
  message: string,
  privateKeyPem: string,
): Promise<string> {
  const der = pemToDer(privateKeyPem);
  // importKey requires an ArrayBuffer, not Uint8Array<ArrayBufferLike>.
  const derBuf: ArrayBuffer = der.buffer.slice(
    der.byteOffset,
    der.byteOffset + der.byteLength,
  ) as ArrayBuffer;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    derBuf,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const msgBuf: ArrayBuffer = new TextEncoder().encode(message).buffer
    .slice(0) as ArrayBuffer;
  const sigBuf = await crypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    msgBuf,
  );
  return base64url(new Uint8Array(sigBuf));
}

/** Default per-request timeout for the token and Reports API calls. */
export const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Upper bound on Reports API pages fetched in one call. At 500 events a page
 * this is 100,000 events, far beyond a normal 30-day window; it exists so a
 * misbehaving cursor cannot loop forever or exhaust memory.
 */
export const MAX_PAGES = 200;

/**
 * Fetch with an AbortController deadline, so a hung connection fails the
 * method instead of blocking until swamp's own limit.
 */
async function fetchWithTimeout(
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (ctrl.signal.aborted) {
      throw new Error(
        `Request to ${new URL(input).host} timed out after ${timeoutMs} ms`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Status codes retried with backoff: throttling and transient server errors. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Retry policy for the token exchange and Reports API GETs. `sleep` is
 * replaceable so tests can run the retry path without real delays.
 */
export const retryPolicy = {
  /** Total attempts, including the first. */
  maxAttempts: 4,
  /** First backoff delay; doubles per attempt when no Retry-After is sent. */
  baseDelayMs: 1_000,
  /** Ceiling on any single wait, including a server-sent Retry-After. */
  maxDelayMs: 30_000,
  sleep: (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Called before each retry wait, so the method can log it. */
export type RetryNotice = (info: {
  host: string;
  status: number;
  attempt: number;
  delayMs: number;
}) => void;

/**
 * Parse a Retry-After header (delta-seconds or an HTTP date) into
 * milliseconds; undefined when absent or unparseable.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}

/**
 * Google APIs sometimes signal throttling as HTTP 403 with reason
 * `rateLimitExceeded` or `userRateLimitExceeded` rather than 429. Peek at a
 * clone of the body so the caller can still read the original.
 */
async function isRateLimit403(resp: Response): Promise<boolean> {
  if (resp.status !== 403) return false;
  try {
    const text = await resp.clone().text();
    return /"reason"\s*:\s*"(rateLimitExceeded|userRateLimitExceeded)"/.test(
      text,
    );
  } catch {
    return false;
  }
}

/**
 * {@link fetchWithTimeout} with bounded retry on 429, 5xx, and a 403 whose
 * reason is rateLimitExceeded or userRateLimitExceeded. It honours
 * Retry-After when present (capped at `maxDelayMs`) and otherwise backs off
 * exponentially. Used only for the Reports API GET and the OAuth token
 * exchange: the exchange is a POST, but it mints a fresh token from a signed
 * assertion and changes no server state, so repeating it is safe.
 */
async function fetchWithRetry(
  input: string,
  init: RequestInit,
  timeoutMs: number,
  onRetry?: RetryNotice,
): Promise<Response> {
  for (let attempt = 1;; attempt++) {
    const resp = await fetchWithTimeout(input, init, timeoutMs);
    if (
      !(RETRYABLE_STATUS.has(resp.status) ||
        await isRateLimit403(resp)) ||
      attempt >= retryPolicy.maxAttempts
    ) {
      return resp;
    }
    // Drain the body so the connection is released before waiting.
    await resp.body?.cancel();
    const delayMs = Math.min(
      retryPolicy.maxDelayMs,
      parseRetryAfter(resp.headers.get("retry-after")) ??
        retryPolicy.baseDelayMs * 2 ** (attempt - 1),
    );
    onRetry?.({
      host: new URL(input).host,
      status: resp.status,
      attempt,
      delayMs,
    });
    await retryPolicy.sleep(delayMs);
  }
}

/**
 * Parse the service-account key without letting a malformed value leak into
 * the error text (V8's JSON.parse message quotes the offending input).
 */
function parseServiceAccount(json: string): {
  client_email: string;
  private_key: string;
  token_uri: string;
} {
  let sa: Record<string, unknown>;
  try {
    sa = JSON.parse(json);
  } catch {
    throw new Error(
      "serviceAccountJson is not valid JSON; supply the full service-account key file",
    );
  }
  for (const k of ["client_email", "private_key", "token_uri"]) {
    if (typeof sa?.[k] !== "string" || !sa[k]) {
      throw new Error(`serviceAccountJson is missing the ${k} field`);
    }
  }
  return sa as { client_email: string; private_key: string; token_uri: string };
}

interface TokenCache {
  token: string;
  expiresAt: number;
}

/**
 * Access tokens cached per service account and impersonated admin, so two
 * model instances in one process never share a token minted for the other.
 */
const tokenCache = new Map<string, TokenCache>();

async function getAccessToken(
  serviceAccountJson: string,
  adminEmail: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  onRetry?: RetryNotice,
): Promise<string> {
  const sa = parseServiceAccount(serviceAccountJson);
  const cacheKey = `${sa.client_email}|${adminEmail}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }

  const now = Math.floor(Date.now() / 1000);

  const header = base64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64urlEncode(JSON.stringify({
    iss: sa.client_email,
    sub: adminEmail,
    scope: "https://www.googleapis.com/auth/admin.reports.audit.readonly",
    aud: sa.token_uri,
    iat: now,
    exp: now + 3600,
  }));

  const signature = await signRS256(`${header}.${payload}`, sa.private_key);
  const jwt = `${header}.${payload}.${signature}`;

  const resp = await fetchWithRetry(
    sa.token_uri,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    },
    timeoutMs,
    onRetry,
  );

  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Token exchange failed (${resp.status}): ${body}`);
  }

  const tokenData = await resp.json();
  if (!tokenData.access_token) {
    throw new Error("Token exchange returned no access_token");
  }
  tokenCache.set(cacheKey, {
    token: tokenData.access_token,
    expiresAt: Date.now() + 50 * 60 * 1000, // refresh 10 min before expiry
  });
  return tokenData.access_token;
}

// --- Reports API client ---

export interface MeetHardwareEvent {
  time: string;
  eventType: string;
  eventName: string;
  deviceId: string;
  serialNumber: string;
  displayName: string;
  uniqueQualifier: string;
  parameters: Record<string, unknown>;
  peripheralData?: {
    name: string;
    type: string;
    supportedState: string;
    active: boolean;
    isDefault: boolean;
  };
  eventData?: Record<string, unknown>;
}

/**
 * Flatten one Reports API activity item into one event per entry in its
 * `events` array, lifting DEVICE_ID, SERIAL_NUMBER and DEVICE_DISPLAY_NAME
 * out of the parameters and decoding the AFFECTED_PERIPHERAL and EVENT_DATA
 * message values.
 */
export function parseEvent(
  item: Record<string, unknown>,
): MeetHardwareEvent[] {
  const results: MeetHardwareEvent[] = [];
  const id = (item.id ?? {}) as Record<string, unknown>;
  const events = (item.events ?? []) as Array<Record<string, unknown>>;

  for (const evt of events) {
    const params: Record<string, unknown> = {};
    let peripheralData: MeetHardwareEvent["peripheralData"] = undefined;
    let eventData: Record<string, unknown> | undefined = undefined;

    for (const p of (evt.parameters as Array<Record<string, unknown>>) || []) {
      const name = p.name as string;
      if (name === "AFFECTED_PERIPHERAL" && p.messageValue) {
        const msgParams = (p.messageValue as Record<string, unknown>)
          .parameter as Array<Record<string, unknown>>;
        const pData: Record<string, unknown> = {};
        for (const mp of msgParams || []) {
          pData[mp.name as string] = mp.value ?? mp.boolValue ?? mp.intValue ??
            "";
        }
        peripheralData = {
          name: (pData.NAME || pData.PERIPHERAL_NAME || "") as string,
          type: (pData.PERIPHERAL_TYPE || "") as string,
          supportedState: (pData.SUPPORTED_STATE || "") as string,
          active: Boolean(pData.ACTIVE),
          isDefault: Boolean(pData.IS_DEFAULT),
        };
      } else if (name === "EVENT_DATA" && p.messageValue) {
        const msgParams = (p.messageValue as Record<string, unknown>)
          .parameter as Array<Record<string, unknown>>;
        eventData = {};
        for (const mp of msgParams || []) {
          eventData[mp.name as string] = mp.value ?? mp.boolValue ??
            mp.intValue ?? "";
        }
      } else {
        params[name] = p.value ?? p.boolValue ?? p.intValue ?? "";
      }
    }

    results.push({
      time: id.time as string,
      eventType: evt.type as string,
      eventName: evt.name as string,
      deviceId: (params.DEVICE_ID || "") as string,
      serialNumber: (params.SERIAL_NUMBER || "") as string,
      displayName: (params.DEVICE_DISPLAY_NAME || "") as string,
      uniqueQualifier: id.uniqueQualifier as string,
      parameters: params,
      peripheralData,
      eventData,
    });
  }
  return results;
}

/** Events returned by {@link fetchMeetHardwareEvents}, with a cap flag. */
export interface MeetHardwareEventPage {
  events: MeetHardwareEvent[];
  /** true when `limit` or {@link MAX_PAGES} stopped paging early. */
  truncated: boolean;
}

/**
 * Page through the Reports API meet_hardware activity feed. Stops at `limit`
 * events (when given) or {@link MAX_PAGES} pages, whichever comes first, and
 * reports whether more remained. Every request carries a `timeoutMs` deadline.
 */
export async function fetchMeetHardwareEvents(
  globalArgs: z.infer<typeof GoogleMeetHardwareGlobalArgsSchema>,
  options?: {
    startTime?: string;
    eventName?: string;
    /** Total events to return; omit for no cap other than MAX_PAGES. */
    limit?: number;
    timeoutMs?: number;
    /** Notified before each 429/5xx retry wait. */
    onRetry?: RetryNotice;
  },
): Promise<MeetHardwareEventPage> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = await getAccessToken(
    globalArgs.serviceAccountJson,
    globalArgs.adminEmail,
    timeoutMs,
    options?.onRetry,
  );
  const allEvents: MeetHardwareEvent[] = [];
  const limit = options?.limit;
  const pageSize = Math.min(500, Math.max(1, limit ?? 500));
  let pageToken: string | undefined;
  let pages = 0;

  do {
    const url = new URL(
      "https://admin.googleapis.com/admin/reports/v1/activity/users/all/applications/meet_hardware",
    );
    url.searchParams.set("maxResults", String(pageSize));
    if (globalArgs.customerId) {
      url.searchParams.set("customerId", globalArgs.customerId);
    }
    if (options?.startTime) {
      url.searchParams.set("startTime", options.startTime);
    }
    if (options?.eventName) {
      url.searchParams.set("eventName", options.eventName);
    }
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const resp = await fetchWithRetry(
      url.toString(),
      {
        headers: { Authorization: `Bearer ${token}` },
      },
      timeoutMs,
      options?.onRetry,
    );

    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Reports API ${resp.status}: ${body.slice(0, 2000)}`);
    }

    const data = await resp.json();
    for (const item of data.items || []) {
      allEvents.push(...parseEvent(item));
    }
    pageToken = data.nextPageToken;
    pages++;
    if (limit !== undefined && allEvents.length >= limit) {
      const truncated = allEvents.length > limit || Boolean(pageToken);
      return { events: allEvents.slice(0, limit), truncated };
    }
  } while (pageToken && pages < MAX_PAGES);

  return { events: allEvents, truncated: Boolean(pageToken) };
}

// --- State table computation ---

export interface DeviceState {
  deviceId: string;
  serialNumber: string;
  displayName: string;
  status: "online" | "offline" | "unknown";
  statusSince: string;
  callState: "idle" | "in_call";
  callPlatform?: string;
  callSince?: string;
  powerState: "awake" | "sleeping" | "unknown";
  powerSince?: string;
  peripherals: Record<string, {
    name: string;
    type: string;
    connected: boolean;
    since: string;
  }>;
  lastFirmwareUpdate?: { type: string; time: string };
  lastRestart?: { type: string; time: string };
  /** Bring-your-own-device (USB/HDMI laptop) session state. */
  byod?: { active: boolean; since: string };
  /** Local (out-of-call) presentation state; source is local or boardcam. */
  localPresenting?: {
    active: boolean;
    source: "local" | "boardcam";
    since: string;
  };
  /**
   * Counts of events this state table does not model, by event name —
   * documented ones such as EVENT_DEFAULT_CAMERA_SET or the
   * EVENT_FRONTEND_LOAD_* family, and any name Google adds later. Nothing is
   * dropped silently.
   */
  unmappedEvents: Record<string, number>;
  lastEventAt: string;
  eventCount: number;
}

/**
 * Fold a list of meet_hardware events (any order) into one state row per
 * device: connectivity, call state and platform, BYOD, local presentation,
 * power, peripherals, last firmware update and restart. Event names follow
 * the Reports API meet_hardware appendix; names the table does not model are
 * counted in `unmappedEvents` rather than dropped.
 */
export function buildStateTable(
  events: MeetHardwareEvent[],
  prior: Record<string, DeviceState> = {},
): Record<string, DeviceState> {
  const devices: Record<string, DeviceState> = {};

  // Sort chronologically (oldest first) so we process in order
  const sorted = [...events].sort((a, b) => a.time.localeCompare(b.time));

  for (const evt of sorted) {
    if (!evt.deviceId) continue;

    if (!devices[evt.deviceId]) {
      devices[evt.deviceId] = seedDevice(evt, prior[evt.deviceId]);
    }

    const dev = devices[evt.deviceId];
    dev.lastEventAt = evt.time;
    dev.eventCount++;
    // Update display name / serial if we get a newer one
    if (evt.displayName) dev.displayName = evt.displayName;
    if (evt.serialNumber) dev.serialNumber = evt.serialNumber;

    switch (evt.eventName) {
      // Connectivity
      case "EVENT_DEVICE_FOUND":
        dev.status = "online";
        dev.statusSince = evt.time;
        break;
      case "EVENT_DEVICE_MISSING":
        dev.status = "offline";
        dev.statusSince = evt.time;
        break;

      // Call state
      // callPlatform is the event name's middle segment, lowercased:
      // meet, teams, teams_via_pexip, webex, zoom, or sip.
      case "EVENT_MEET_CALL_JOINED":
      case "EVENT_TEAMS_CALL_JOINED":
      case "EVENT_TEAMS_VIA_PEXIP_CALL_JOINED":
      case "EVENT_WEBEX_CALL_JOINED":
      case "EVENT_ZOOM_CALL_JOINED":
      case "EVENT_SIP_CALL_JOINED":
        dev.callState = "in_call";
        dev.callPlatform = evt.eventName.replace("EVENT_", "").replace(
          "_CALL_JOINED",
          "",
        ).toLowerCase();
        dev.callSince = evt.time;
        break;
      case "EVENT_MEET_CALL_DISCONNECTED":
      case "EVENT_TEAMS_CALL_DISCONNECTED":
      case "EVENT_TEAMS_VIA_PEXIP_CALL_DISCONNECTED":
      case "EVENT_WEBEX_CALL_DISCONNECTED":
      case "EVENT_ZOOM_CALL_DISCONNECTED":
      case "EVENT_SIP_CALL_DISCONNECTED":
        dev.callState = "idle";
        dev.callPlatform = undefined;
        dev.callSince = undefined;
        break;

      // BYOD (laptop over USB/HDMI driving the room kit)
      case "EVENT_BYOD_ENTERED":
        dev.byod = { active: true, since: evt.time };
        break;
      case "EVENT_BYOD_EXITED":
        dev.byod = { active: false, since: evt.time };
        break;

      // Local presentation, outside a call
      case "EVENT_LOCAL_PRESENT_STARTED":
      case "EVENT_BOARDCAM_PRESENT_STARTED":
        dev.localPresenting = {
          active: true,
          source: evt.eventName.includes("BOARDCAM") ? "boardcam" : "local",
          since: evt.time,
        };
        break;
      case "EVENT_LOCAL_PRESENT_ENDED":
      case "EVENT_BOARDCAM_PRESENT_ENDED":
        dev.localPresenting = {
          active: false,
          source: evt.eventName.includes("BOARDCAM") ? "boardcam" : "local",
          since: evt.time,
        };
        break;

      // Power state
      case "EVENT_SLEEP_SCREEN_ENTERED":
        dev.powerState = "sleeping";
        dev.powerSince = evt.time;
        break;
      case "EVENT_SLEEP_SCREEN_EXITED":
        dev.powerState = "awake";
        dev.powerSince = evt.time;
        break;

      // Peripherals
      case "EVENT_CAMERA_ATTACHED":
      case "EVENT_ADD_ON_CAMERA_ATTACHED":
      case "EVENT_MIC_ATTACHED":
      case "EVENT_SPEAKER_ATTACHED":
      case "EVENT_DISPLAY_ATTACHED":
      case "EVENT_TOUCH_CONTROLLER_ATTACHED":
      case "EVENT_HANDHELD_CONTROLLER_ATTACHED":
      case "EVENT_VIDEO_CAPTURE_CONTENT_CAMERA_ATTACHED":
        if (evt.peripheralData) {
          const key = evt.peripheralData.type || evt.eventName;
          dev.peripherals[key] = {
            name: evt.peripheralData.name,
            type: evt.peripheralData.type,
            connected: true,
            since: evt.time,
          };
        }
        break;
      case "EVENT_CAMERA_DETACHED":
      case "EVENT_ADD_ON_CAMERA_DETACHED":
      case "EVENT_MIC_DETACHED":
      case "EVENT_SPEAKER_DETACHED":
      case "EVENT_DISPLAY_DETACHED":
      case "EVENT_TOUCH_CONTROLLER_DETACHED":
      case "EVENT_HANDHELD_CONTROLLER_DETACHED":
      case "EVENT_VIDEO_CAPTURE_CONTENT_CAMERA_DETACHED":
        if (evt.peripheralData) {
          const key = evt.peripheralData.type || evt.eventName;
          dev.peripherals[key] = {
            name: evt.peripheralData.name,
            type: evt.peripheralData.type,
            connected: false,
            since: evt.time,
          };
        }
        break;

      // Firmware
      case "EVENT_OS_UPDATE":
      case "EVENT_BROWSER_UPDATE":
      case "EVENT_CLIENT_APP_UPDATE":
        dev.lastFirmwareUpdate = { type: evt.eventName, time: evt.time };
        break;

      // Restarts
      case "EVENT_RESTART_MACHINE":
      case "EVENT_RESTART_APP":
      case "EVENT_RESTART_UNKNOWN":
        dev.lastRestart = { type: evt.eventName, time: evt.time };
        break;

      default:
        dev.unmappedEvents[evt.eventName] =
          (dev.unmappedEvents[evt.eventName] ?? 0) + 1;
    }
  }

  return devices;
}

/**
 * Starting state for a device's first event in this window. With a prior
 * record, the state that only changes on a transition (status, call, power,
 * peripherals, BYOD, local presentation, last firmware update and restart)
 * carries forward, so a stable device that logged no transition in the window
 * keeps its last known state. Without one, status and power start as
 * "unknown" rather than a guess. Event counters always restart per window.
 */
function seedDevice(
  evt: MeetHardwareEvent,
  prev: DeviceState | undefined,
): DeviceState {
  const fresh: DeviceState = {
    deviceId: evt.deviceId,
    serialNumber: evt.serialNumber,
    displayName: evt.displayName,
    status: "unknown",
    statusSince: evt.time,
    callState: "idle",
    powerState: "unknown",
    peripherals: {},
    unmappedEvents: {},
    lastEventAt: evt.time,
    eventCount: 0,
  };
  if (!prev) return fresh;
  return {
    ...fresh,
    serialNumber: evt.serialNumber || prev.serialNumber,
    displayName: evt.displayName || prev.displayName,
    status: prev.status,
    statusSince: prev.statusSince,
    callState: prev.callState,
    callPlatform: prev.callPlatform,
    callSince: prev.callSince,
    powerState: prev.powerState,
    powerSince: prev.powerSince,
    peripherals: structuredClone(prev.peripherals ?? {}),
    byod: prev.byod ? { ...prev.byod } : undefined,
    localPresenting: prev.localPresenting
      ? { ...prev.localPresenting }
      : undefined,
    lastFirmwareUpdate: prev.lastFirmwareUpdate,
    lastRestart: prev.lastRestart,
  };
}

export function sanitizeId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/**
 * The one instance name for a device record, used by every method that
 * writes the `device` spec. Keyed on the stable Google device ID only, so a
 * display-name change never orphans the old record and two devices that
 * share a display name never overwrite each other.
 */
export function deviceInstanceName(deviceId: string): string {
  return `device-${sanitizeId(deviceId)}`;
}
