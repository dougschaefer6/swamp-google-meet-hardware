import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  buildStateTable,
  type DeviceState,
  fetchMeetHardwareEvents,
  MAX_PAGES,
  type MeetHardwareEvent,
  parseEvent,
  parseRetryAfter,
  retryPolicy,
} from "./_client.ts";
import { model } from "./device.ts";

/** Build a minimal meet_hardware event as parseEvent would emit it. */
function evt(time: string, eventName: string): MeetHardwareEvent {
  return {
    time,
    eventType: "meet_hardware",
    eventName,
    deviceId: "dev-1",
    serialNumber: "SN-TEST-0001",
    displayName: "Acme Room A",
    uniqueQualifier: time,
    parameters: {},
  };
}

Deno.test("Teams-via-Pexip and SIP calls set callPlatform", () => {
  let t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_TEAMS_VIA_PEXIP_CALL_JOINED"),
  ]);
  assertEquals(t["dev-1"].callState, "in_call");
  assertEquals(t["dev-1"].callPlatform, "teams_via_pexip");
  t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_SIP_CALL_JOINED"),
  ]);
  assertEquals(t["dev-1"].callPlatform, "sip");
});

Deno.test("joined/disconnected pairs resolve in time order, not input order", () => {
  const t = buildStateTable([
    evt("2026-12-14T10:30:00Z", "EVENT_TEAMS_VIA_PEXIP_CALL_DISCONNECTED"),
    evt("2026-12-14T10:00:00Z", "EVENT_TEAMS_VIA_PEXIP_CALL_JOINED"),
  ]);
  assertEquals(t["dev-1"].callState, "idle");
  assertEquals(t["dev-1"].callPlatform, undefined);
});

Deno.test("BYOD entered and exited", () => {
  const t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_BYOD_ENTERED"),
  ]);
  assertEquals(t["dev-1"].byod, {
    active: true,
    since: "2026-12-14T10:00:00Z",
  });
  const t2 = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_BYOD_ENTERED"),
    evt("2026-12-14T10:05:00Z", "EVENT_BYOD_EXITED"),
  ]);
  assertEquals(t2["dev-1"].byod?.active, false);
});

Deno.test("local and boardcam presentation", () => {
  const t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_LOCAL_PRESENT_STARTED"),
  ]);
  assertEquals(t["dev-1"].localPresenting?.active, true);
  assertEquals(t["dev-1"].localPresenting?.source, "local");
  const t2 = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_BOARDCAM_PRESENT_STARTED"),
    evt("2026-12-14T10:01:00Z", "EVENT_BOARDCAM_PRESENT_ENDED"),
  ]);
  assertEquals(t2["dev-1"].localPresenting?.active, false);
  assertEquals(t2["dev-1"].localPresenting?.source, "boardcam");
});

Deno.test("unmodelled events are counted, not dropped", () => {
  const t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_DEFAULT_CAMERA_SET"),
    evt("2026-12-14T10:01:00Z", "EVENT_FRONTEND_LOAD_SUCCESS"),
    evt("2026-12-14T10:02:00Z", "EVENT_FRONTEND_LOAD_SUCCESS"),
    evt("2026-12-14T10:03:00Z", "EVENT_DEVICE_FOUND"),
  ]);
  assertEquals(t["dev-1"].unmappedEvents, {
    EVENT_DEFAULT_CAMERA_SET: 1,
    EVENT_FRONTEND_LOAD_SUCCESS: 2,
  });
  assertEquals(t["dev-1"].status, "online");
  assertEquals(t["dev-1"].eventCount, 4);
});

Deno.test("events without a device id are skipped", () => {
  const e = evt("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND");
  e.deviceId = "";
  assertEquals(buildStateTable([e]), {});
});

// ---------------------------------------------------------------------------
// Client and method tests against a stubbed fetch. No network is touched.
// ---------------------------------------------------------------------------

const TOKEN_URI = "https://oauth2.example.com/token";
const REPORTS_PATH =
  "/admin/reports/v1/activity/users/all/applications/meet_hardware";

/** Build a throwaway service-account JSON with a freshly generated RSA key. */
async function fakeServiceAccount(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", pair.privateKey),
  );
  let bin = "";
  for (const b of der) bin += String.fromCharCode(b);
  const body = btoa(bin).match(/.{1,64}/g)!.join("\n");
  return JSON.stringify({
    client_email: "monitor@example-project.iam.gserviceaccount.com",
    token_uri: TOKEN_URI,
    // pemToDer drops every "-----" line, so the armour label is irrelevant.
    private_key: `-----BEGIN TEST KEY-----\n${body}\n-----END TEST KEY-----\n`,
  });
}

const SA_JSON = await fakeServiceAccount();

/** Every backoff wait requested by the retry path; tests never really sleep. */
const sleeps: number[] = [];
retryPolicy.sleep = (ms: number) => {
  sleeps.push(ms);
  return Promise.resolve();
};

let adminCounter = 0;
/** Fresh admin identity per test, so the per-identity token cache is cold. */
function globals() {
  adminCounter++;
  return {
    serviceAccountJson: SA_JSON,
    adminEmail: `alice${adminCounter}@example.com`,
    customerId: "C00000000",
  };
}

/** One Reports API activity item for a device. */
function item(
  time: string,
  name: string,
  deviceId = "dev-1",
  extra: Record<string, unknown>[] = [],
) {
  return {
    id: { time, uniqueQualifier: `q-${time}` },
    events: [{
      type: "meet_hardware",
      name,
      parameters: [
        { name: "DEVICE_ID", value: deviceId },
        { name: "SERIAL_NUMBER", value: "SN-TEST-0001" },
        { name: "DEVICE_DISPLAY_NAME", value: "Acme Boardroom" },
        ...extra,
      ],
    }],
  };
}

type Recorded = { url: URL; init?: RequestInit };

/**
 * Stub fetch: the token endpoint answers with an access token (or `tokenStatus`),
 * and the Reports API serves `pages` in order, chaining nextPageToken.
 */
type Scripted = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
};

function stubGoogle(
  pages: unknown[][],
  opts: {
    tokenStatus?: number;
    reportStatus?: number;
    /** Responses served, in order, before the token endpoint succeeds. */
    tokenScript?: Scripted[];
    /** Responses served, in order, before the Reports API serves pages. */
    reportScript?: Scripted[];
  } = {},
): { calls: Recorded[]; restore: () => void } {
  const calls: Recorded[] = [];
  const orig = globalThis.fetch;
  const tokenScript = [...(opts.tokenScript ?? [])];
  const reportScript = [...(opts.reportScript ?? [])];
  sleeps.length = 0;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    const scripted = url.href === TOKEN_URI
      ? tokenScript.shift()
      : reportScript.shift();
    if (scripted) {
      return Promise.resolve(
        new Response(scripted.body ?? "scripted", {
          status: scripted.status,
          headers: scripted.headers,
        }),
      );
    }
    if (url.href === TOKEN_URI) {
      const status = opts.tokenStatus ?? 200;
      return Promise.resolve(
        new Response(
          status === 200
            ? JSON.stringify({ access_token: "at-0001" })
            : "denied",
          { status },
        ),
      );
    }
    if (opts.reportStatus) {
      return Promise.resolve(
        new Response("quota", { status: opts.reportStatus }),
      );
    }
    const t = url.searchParams.get("pageToken");
    const idx = t ? Number(t) : 0;
    const body: Record<string, unknown> = { items: pages[idx] ?? [] };
    if (idx + 1 < pages.length) body.nextPageToken = String(idx + 1);
    return Promise.resolve(new Response(JSON.stringify(body)));
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

function fakeContext(
  g: ReturnType<typeof globals> | Record<string, string> = globals(),
  stored: Record<string, Record<string, unknown>> = {},
) {
  const reads: string[] = [];
  const written: { spec: string; name: string; data: unknown }[] = [];
  const logs: string[] = [];
  return {
    written,
    logs,
    reads,
    ctx: {
      readResource: (name: string) => {
        reads.push(name);
        return Promise.resolve(stored[name] ?? null);
      },
      globalArgs: g as ReturnType<typeof globals>,
      logger: { info: (m: string) => void logs.push(m) },
      writeResource: (spec: string, name: string, data: object) => {
        written.push({ spec, name, data });
        return Promise.resolve({ name });
      },
    },
  };
}

Deno.test("parseEvent lifts device fields and decodes peripheral and event data", () => {
  const [e] = parseEvent(
    item("2026-12-14T10:00:00Z", "EVENT_CAMERA_ATTACHED", "dev-1", [
      {
        name: "AFFECTED_PERIPHERAL",
        messageValue: {
          parameter: [
            { name: "PERIPHERAL_NAME", value: "Cam" },
            { name: "PERIPHERAL_TYPE", value: "CAMERA" },
            { name: "ACTIVE", boolValue: true },
          ],
        },
      },
      {
        name: "EVENT_DATA",
        messageValue: { parameter: [{ name: "COUNT", intValue: "3" }] },
      },
    ]),
  );
  assertEquals(e.deviceId, "dev-1");
  assertEquals(e.serialNumber, "SN-TEST-0001");
  assertEquals(e.displayName, "Acme Boardroom");
  assertEquals(e.peripheralData, {
    name: "Cam",
    type: "CAMERA",
    supportedState: "",
    active: true,
    isDefault: false,
  });
  assertEquals(e.eventData, { COUNT: "3" });
  assertEquals(e.parameters.DEVICE_ID, "dev-1");
});

Deno.test("parseEvent tolerates an item with no events", () => {
  assertEquals(parseEvent({ id: { time: "t" } }), []);
});

Deno.test("fetchMeetHardwareEvents signs a JWT, then pages with the bearer token", async () => {
  const f = stubGoogle([
    [item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND")],
    [item("2026-12-14T09:00:00Z", "EVENT_DEVICE_MISSING")],
  ]);
  try {
    const g = globals();
    const out = await fetchMeetHardwareEvents(g, {
      startTime: "2026-12-13T00:00:00Z",
      eventName: "EVENT_DEVICE_FOUND",
    });
    assertEquals(out.events.length, 2);
    assertEquals(out.truncated, false);
    const tok = f.calls[0];
    assertEquals(tok.url.href, TOKEN_URI);
    const form = new URLSearchParams(String(tok.init?.body));
    assertEquals(
      form.get("grant_type"),
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
    const [h, p, sig] = form.get("assertion")!.split(".");
    const b64 = (s: string) => s.replace(/-/g, "+").replace(/_/g, "/");
    assertEquals(JSON.parse(atob(b64(h))), { alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(atob(b64(p)));
    assertEquals(claims.sub, g.adminEmail);
    assertEquals(claims.aud, TOKEN_URI);
    assertEquals(
      claims.scope,
      "https://www.googleapis.com/auth/admin.reports.audit.readonly",
    );
    assertEquals(sig.length > 100, true);
    const rep = f.calls[1];
    assertEquals(rep.url.pathname, REPORTS_PATH);
    assertEquals(rep.url.searchParams.get("startTime"), "2026-12-13T00:00:00Z");
    assertEquals(rep.url.searchParams.get("eventName"), "EVENT_DEVICE_FOUND");
    assertEquals(rep.url.searchParams.get("maxResults"), "500");
    assertEquals(
      new Headers(rep.init?.headers).get("authorization"),
      "Bearer at-0001",
    );
    assertEquals(f.calls[2].url.searchParams.get("pageToken"), "1");
  } finally {
    f.restore();
  }
});

Deno.test("the access token is cached per identity", async () => {
  const f = stubGoogle([[]]);
  try {
    const g = globals();
    await fetchMeetHardwareEvents(g);
    await fetchMeetHardwareEvents(g);
    await fetchMeetHardwareEvents({ ...g, adminEmail: "bob@example.com" });
    const tokenCalls = f.calls.filter((c) => c.url.href === TOKEN_URI);
    assertEquals(tokenCalls.length, 2);
  } finally {
    f.restore();
  }
});

Deno.test("limit caps the total and reports truncation", async () => {
  const f = stubGoogle([
    [
      item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND"),
      item("2026-12-14T09:00:00Z", "EVENT_DEVICE_FOUND"),
    ],
    [item("2026-12-14T08:00:00Z", "EVENT_DEVICE_FOUND")],
  ]);
  try {
    const out = await fetchMeetHardwareEvents(globals(), { limit: 1 });
    assertEquals(out.events.length, 1);
    assertEquals(out.truncated, true);
    assertEquals(f.calls[1].url.searchParams.get("maxResults"), "1");
    assertEquals(f.calls.length, 2);
  } finally {
    f.restore();
  }
});

Deno.test("paging stops at MAX_PAGES and reports truncation", async () => {
  const pages = Array.from(
    { length: MAX_PAGES + 5 },
    (
      _,
      i,
    ) => [
      item(
        `2026-12-14T10:00:${String(i % 60).padStart(2, "0")}Z`,
        "EVENT_DEVICE_FOUND",
      ),
    ],
  );
  const f = stubGoogle(pages);
  try {
    const out = await fetchMeetHardwareEvents(globals());
    assertEquals(out.events.length, MAX_PAGES);
    assertEquals(out.truncated, true);
  } finally {
    f.restore();
  }
});

Deno.test("token exchange failure surfaces the status", async () => {
  const f = stubGoogle([[]], { tokenStatus: 401 });
  try {
    await assertRejects(
      () => fetchMeetHardwareEvents(globals()),
      Error,
      "Token exchange failed (401)",
    );
  } finally {
    f.restore();
  }
});

Deno.test("Reports API 429 is retried to the attempt limit, then surfaces the status", async () => {
  const f = stubGoogle([[]], { reportStatus: 429 });
  try {
    await assertRejects(
      () => fetchMeetHardwareEvents(globals()),
      Error,
      "Reports API 429",
    );
    const reportCalls = f.calls.filter((c) => c.url.href !== TOKEN_URI);
    assertEquals(reportCalls.length, retryPolicy.maxAttempts);
    // Exponential backoff with no Retry-After: 1s, 2s, 4s.
    assertEquals(sleeps, [1000, 2000, 4000]);
  } finally {
    f.restore();
  }
});

Deno.test("a 4xx other than 429 is not retried", async () => {
  const f = stubGoogle([[]], { reportStatus: 403 });
  try {
    await assertRejects(
      () => fetchMeetHardwareEvents(globals()),
      Error,
      "Reports API 403",
    );
    assertEquals(f.calls.filter((c) => c.url.href !== TOKEN_URI).length, 1);
    assertEquals(sleeps, []);
  } finally {
    f.restore();
  }
});

Deno.test("a throttled page honours Retry-After and keeps pages already fetched", async () => {
  const f = stubGoogle([
    [item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND")],
  ], {
    reportScript: [
      { status: 429, headers: { "Retry-After": "2" } },
      { status: 503 },
    ],
  });
  try {
    const notices: number[] = [];
    const out = await fetchMeetHardwareEvents(globals(), {
      onRetry: (n) => notices.push(n.status),
    });
    assertEquals(out.events.length, 1);
    assertEquals(sleeps, [2000, 2000]);
    assertEquals(notices, [429, 503]);
  } finally {
    f.restore();
  }
});

Deno.test("Retry-After is capped at maxDelayMs", async () => {
  const f = stubGoogle([[]], {
    reportScript: [{ status: 429, headers: { "Retry-After": "3600" } }],
  });
  try {
    await fetchMeetHardwareEvents(globals());
    assertEquals(sleeps, [retryPolicy.maxDelayMs]);
  } finally {
    f.restore();
  }
});

Deno.test("the token exchange retries a 503, then succeeds", async () => {
  const f = stubGoogle([[]], { tokenScript: [{ status: 503 }] });
  try {
    await fetchMeetHardwareEvents(globals());
    assertEquals(f.calls.filter((c) => c.url.href === TOKEN_URI).length, 2);
    assertEquals(sleeps, [1000]);
  } finally {
    f.restore();
  }
});

Deno.test("parseRetryAfter reads seconds and HTTP dates and ignores junk", () => {
  assertEquals(parseRetryAfter("5"), 5000);
  assertEquals(parseRetryAfter(null), undefined);
  assertEquals(parseRetryAfter("soon"), undefined);
  const future = new Date(Date.now() + 10_000).toUTCString();
  const ms = parseRetryAfter(future)!;
  assertEquals(ms > 8_000 && ms <= 10_000, true);
  assertEquals(parseRetryAfter("Thu, 01 Jan 1970 00:00:00 GMT"), 0);
});

Deno.test("a malformed service-account JSON fails without echoing the value", async () => {
  const f = stubGoogle([[]]);
  try {
    const secret = "{not-json secret-material-0001";
    const err = await assertRejects(
      () =>
        fetchMeetHardwareEvents({
          ...globals(),
          serviceAccountJson: secret,
        }),
      Error,
      "serviceAccountJson is not valid JSON",
    );
    assertEquals(err.message.includes("secret-material"), false);
    await assertRejects(
      () =>
        fetchMeetHardwareEvents({
          ...globals(),
          serviceAccountJson: JSON.stringify({ client_email: "x" }),
        }),
      Error,
      "missing the private_key field",
    );
    assertEquals(f.calls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("customerId is sent as a query parameter only when set", async () => {
  const f = stubGoogle([[]]);
  try {
    await fetchMeetHardwareEvents(globals());
    const g = globals();
    const { customerId: _omit, ...noCustomer } = g;
    await fetchMeetHardwareEvents(noCustomer);
    const reports = f.calls.filter((c) => c.url.href !== TOKEN_URI);
    assertEquals(reports[0].url.searchParams.get("customerId"), "C00000000");
    assertEquals(reports[1].url.searchParams.has("customerId"), false);
  } finally {
    f.restore();
  }
});

Deno.test("a hung request times out instead of blocking", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch =
    ((_i: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => {
        init?.signal?.addEventListener(
          "abort",
          () => rej(new DOMException("aborted", "AbortError")),
        );
      })) as typeof fetch;
  try {
    await assertRejects(
      () => fetchMeetHardwareEvents(globals(), { timeoutMs: 10 }),
      Error,
      "timed out after 10 ms",
    );
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("sync writes one device resource per device from the last 24 hours", async () => {
  const f = stubGoogle([[
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "abcdef1234567890"),
    item("2026-12-14T10:05:00Z", "EVENT_MEET_CALL_JOINED", "abcdef1234567890"),
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_MISSING", "fedcba0987654321"),
  ]]);
  try {
    const { ctx, written, logs } = fakeContext();
    const before = Date.now();
    await model.methods.sync.execute({} as never, ctx);
    const start = Date.parse(f.calls[1].url.searchParams.get("startTime")!);
    assertEquals(Math.abs(before - 24 * 3600 * 1000 - start) < 60_000, true);
    // Both devices share a display name; keying on deviceId keeps them apart.
    assertEquals(written.map((w) => w.name).sort(), [
      "device-abcdef1234567890",
      "device-fedcba0987654321",
    ]);
    const a = written.find((w) => w.name.endsWith("abcdef1234567890"))!
      .data as DeviceState & { truncated: boolean };
    assertEquals(a.status, "online");
    assertEquals(a.callPlatform, "meet");
    assertEquals(a.truncated, false);
    assertEquals(logs[0].startsWith("sync: fetching"), true);
    assertEquals(logs.at(-1), "sync: wrote {count} device records");
  } finally {
    f.restore();
  }
});

Deno.test("events writes the query with filter, truncation flag and events", async () => {
  const f = stubGoogle([[
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND"),
    item("2026-12-14T09:00:00Z", "EVENT_DEVICE_FOUND"),
  ]]);
  try {
    const { ctx, written, logs } = fakeContext();
    await model.methods.events.execute({
      startTime: "2026-12-10T00:00:00Z",
      eventName: "EVENT_DEVICE_FOUND",
      maxResults: 500,
    }, ctx);
    assertEquals(written[0].spec, "eventsQuery");
    assertEquals(written[0].name, "events-event-device-found-2026-12-10");
    const d = written[0].data as Record<string, unknown>;
    assertEquals(d.filter, "EVENT_DEVICE_FOUND");
    assertEquals(d.eventCount, 2);
    assertEquals(d.truncated, false);
    assertEquals(logs[0].startsWith("events: fetching org-wide"), true);
  } finally {
    f.restore();
  }
});

Deno.test("list-devices scans 30 days and writes every device", async () => {
  const f = stubGoogle([[
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "dev-aaaaaaaa"),
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "dev-bbbbbbbb"),
  ]]);
  try {
    const { ctx, written } = fakeContext();
    const before = Date.now();
    await model.methods["list-devices"].execute({} as never, ctx);
    const start = Date.parse(f.calls[1].url.searchParams.get("startTime")!);
    assertEquals(
      Math.abs(before - 30 * 24 * 3600 * 1000 - start) < 60_000,
      true,
    );
    assertEquals(written.length, 2);
    assertEquals(written.every((w) => w.spec === "device"), true);
    assertEquals(written.map((w) => w.name).sort(), [
      "device-dev-aaaaaaaa",
      "device-dev-bbbbbbbb",
    ]);
  } finally {
    f.restore();
  }
});

Deno.test("device-status finds by serial, and fails on no match or no reference", async () => {
  const f = stubGoogle([[
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "dev-1"),
  ]]);
  try {
    const { ctx, written } = fakeContext();
    await model.methods["device-status"].execute(
      { serialNumber: "SN-TEST-0001" },
      ctx,
    );
    assertEquals(written[0].name, "device-dev-1");
    assertEquals((written[0].data as DeviceState).deviceId, "dev-1");
    await assertRejects(
      () => model.methods["device-status"].execute({ deviceId: "nope" }, ctx),
      Error,
      "Device not found: nope",
    );
    const calls = f.calls.length;
    await assertRejects(
      () => model.methods["device-status"].execute({}, ctx),
      Error,
      "Provide either deviceId or serialNumber",
    );
    assertEquals(f.calls.length, calls);
  } finally {
    f.restore();
  }
});

Deno.test("all three device-writing methods use the same instance name", async () => {
  const names: string[] = [];
  for (const run of ["sync", "list-devices", "device-status"] as const) {
    const f = stubGoogle([[
      item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "dev-Room/01"),
    ]]);
    try {
      const { ctx, written } = fakeContext();
      if (run === "device-status") {
        await model.methods[run].execute({ deviceId: "dev-Room/01" }, ctx);
      } else {
        await model.methods[run].execute({} as never, ctx);
      }
      names.push(written[0].name);
    } finally {
      f.restore();
    }
  }
  assertEquals(names, [
    "device-dev-room-01",
    "device-dev-room-01",
    "device-dev-room-01",
  ]);
});

Deno.test("device records from a capped scan carry truncated: true", async () => {
  const pages = Array.from({ length: MAX_PAGES + 1 }, () => [
    item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND", "dev-1"),
  ]);
  const f = stubGoogle(pages);
  try {
    const { ctx, written, logs } = fakeContext();
    await model.methods["list-devices"].execute({} as never, ctx);
    assertEquals((written[0].data as { truncated: boolean }).truncated, true);
    assertEquals(
      logs.some((l) => l.startsWith("Event history was capped")),
      true,
    );
  } finally {
    f.restore();
  }
});

Deno.test("a method logs each retry it waits on", async () => {
  const f = stubGoogle([[]], { reportScript: [{ status: 502 }] });
  try {
    const { ctx, logs } = fakeContext();
    await model.methods.sync.execute({} as never, ctx);
    assertEquals(
      logs.includes(
        "{host} returned {status}; retrying attempt {attempt} in {delayMs} ms",
      ),
      true,
    );
  } finally {
    f.restore();
  }
});

Deno.test("device records expire after 7d and schemas are strict", () => {
  assertEquals(model.resources.device.lifetime, "7d");
  const parsed = model.resources.device.schema.safeParse({
    deviceId: "dev-1",
    serialNumber: "SN-TEST-0001",
    displayName: "Acme Room A",
    status: "online",
    statusSince: "t",
    callState: "idle",
    powerState: "awake",
    peripherals: {},
    lastEventAt: "t",
    eventCount: 1,
    unexpected: "dropped",
  });
  assertEquals(parsed.success, true);
  assertEquals(
    "unexpected" in (parsed.data as Record<string, unknown>),
    false,
  );
});

Deno.test("a 403 rateLimitExceeded is retried like a 429", async () => {
  const body = JSON.stringify({
    error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] },
  });
  const f = stubGoogle([[item("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND")]], {
    reportScript: [{ status: 403, body }],
  });
  try {
    const r = await fetchMeetHardwareEvents(globals());
    assertEquals(r.events.length, 1);
    assertEquals(f.calls.filter((c) => c.url.href !== TOKEN_URI).length, 2);
    assertEquals(sleeps, [1000]);
  } finally {
    f.restore();
  }
});

Deno.test("with no prior record, status and power start unknown", () => {
  const t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_OS_UPDATE"),
  ]);
  assertEquals(t["dev-1"].status, "unknown");
  assertEquals(t["dev-1"].powerState, "unknown");
  assertEquals(t["dev-1"].callState, "idle");
});

Deno.test("prior state carries forward when the window has no transition", () => {
  const prev: DeviceState = {
    deviceId: "dev-1",
    serialNumber: "SN-TEST-0001",
    displayName: "Acme Room A",
    status: "offline",
    statusSince: "2026-12-10T08:00:00Z",
    callState: "in_call",
    callPlatform: "teams",
    callSince: "2026-12-13T23:00:00Z",
    powerState: "sleeping",
    powerSince: "2026-12-10T08:00:00Z",
    peripherals: {
      camera: {
        name: "Acme Cam",
        type: "camera",
        connected: true,
        since: "2026-12-01T00:00:00Z",
      },
    },
    unmappedEvents: { EVENT_OLD: 4 },
    lastEventAt: "2026-12-13T23:00:00Z",
    eventCount: 9,
  };
  const t = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_OS_UPDATE"),
  ], { "dev-1": prev });
  const d = t["dev-1"];
  assertEquals(d.status, "offline");
  assertEquals(d.statusSince, "2026-12-10T08:00:00Z");
  assertEquals(d.callState, "in_call");
  assertEquals(d.callPlatform, "teams");
  assertEquals(d.powerState, "sleeping");
  assertEquals(d.peripherals.camera.connected, true);
  // Counters are per window, not carried.
  assertEquals(d.eventCount, 1);
  assertEquals(d.unmappedEvents, {});
  assertEquals(d.lastFirmwareUpdate?.type, "EVENT_OS_UPDATE");
  // The prior object is not mutated.
  prev.peripherals.camera.connected = true;
  const t2 = buildStateTable([
    evt("2026-12-14T10:00:00Z", "EVENT_DEVICE_FOUND"),
  ], { "dev-1": prev });
  assertEquals(t2["dev-1"].status, "online");
  assertEquals(t2["dev-1"].statusSince, "2026-12-14T10:00:00Z");
});

Deno.test("sync reads each device's stored record and carries its state", async () => {
  const f = stubGoogle([[
    item("2026-12-14T10:00:00Z", "EVENT_OS_UPDATE", "abcdef1234567890"),
    item("2026-12-14T10:00:00Z", "EVENT_OS_UPDATE", "fedcba0987654321"),
  ]]);
  try {
    const { ctx, written, reads } = fakeContext(globals(), {
      "device-abcdef1234567890": {
        deviceId: "abcdef1234567890",
        serialNumber: "SN-TEST-0001",
        displayName: "Acme Boardroom",
        status: "online",
        statusSince: "2026-12-12T09:00:00Z",
        callState: "idle",
        powerState: "awake",
        powerSince: "2026-12-12T09:00:00Z",
        peripherals: {},
        unmappedEvents: {},
        lastEventAt: "2026-12-13T09:00:00Z",
        eventCount: 3,
        truncated: false,
      },
      // A record from an older version that no longer matches the schema
      // is ignored rather than trusted.
      "device-fedcba0987654321": { deviceId: "fedcba0987654321", status: 1 },
    });
    await model.methods.sync.execute({} as never, ctx);
    assertEquals(reads.sort(), [
      "device-abcdef1234567890",
      "device-fedcba0987654321",
    ]);
    const a = written.find((w) => w.name === "device-abcdef1234567890")!
      .data as DeviceState;
    assertEquals(a.status, "online");
    assertEquals(a.statusSince, "2026-12-12T09:00:00Z");
    assertEquals(a.powerState, "awake");
    const b = written.find((w) => w.name === "device-fedcba0987654321")!
      .data as DeviceState;
    assertEquals(b.status, "unknown");
    assertEquals(b.powerState, "unknown");
  } finally {
    f.restore();
  }
});
