import { z } from "npm:zod@4.3.6";
import {
  buildStateTable,
  deviceInstanceName,
  type DeviceState,
  fetchMeetHardwareEvents,
  GoogleMeetHardwareGlobalArgsSchema,
  MAX_PAGES,
  type RetryNotice,
  sanitizeId,
} from "./_client.ts";

/** Minimal shape of the swamp method context this model uses. */
interface MethodContext {
  globalArgs: z.infer<typeof GoogleMeetHardwareGlobalArgsSchema>;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    name: string,
    data: object,
  ) => Promise<unknown>;
  readResource?: (
    instanceName: string,
  ) => Promise<Record<string, unknown> | null>;
}

/**
 * Read the stored `device` record of every device seen in `events`, so
 * {@link buildStateTable} can carry forward state the window has no
 * transition for. A missing record, or one that no longer matches the schema
 * (written by an older version), is simply not used.
 */
async function loadPriorStates(
  context: MethodContext,
  events: { deviceId: string }[],
): Promise<Record<string, DeviceState>> {
  const prior: Record<string, DeviceState> = {};
  if (!context.readResource) return prior;
  const ids = [...new Set(events.map((e) => e.deviceId).filter(Boolean))];
  for (const id of ids) {
    const stored = await context.readResource(deviceInstanceName(id));
    if (!stored) continue;
    const parsed = DeviceStateSchema.safeParse(stored);
    if (parsed.success && parsed.data.deviceId === id) {
      const { truncated: _t, ...state } = parsed.data;
      prior[id] = state as DeviceState;
    }
  }
  return prior;
}

/** Log each 429/5xx retry so a throttled run is visible while it waits. */
function retryLogger(context: MethodContext): RetryNotice {
  return ({ host, status, attempt, delayMs }) =>
    context.logger.info(
      "{host} returned {status}; retrying attempt {attempt} in {delayMs} ms",
      { host, status, attempt: attempt + 1, delayMs },
    );
}

/**
 * Write one `device` record per computed device under the shared instance
 * name, flagging records computed from a capped (truncated) event scan.
 */
async function writeDevices(
  context: MethodContext,
  devices: DeviceState[],
  truncated: boolean,
): Promise<unknown[]> {
  const handles = [];
  for (const dev of devices) {
    handles.push(
      await context.writeResource(
        "device",
        deviceInstanceName(dev.deviceId),
        { ...dev, truncated },
      ),
    );
  }
  return handles;
}

/** Note when the page cap cut a fetch short, so a partial state is visible. */
function logTruncation(context: MethodContext, truncated: boolean): void {
  if (truncated) {
    context.logger.info(
      "Event history was capped at {pages} pages; device state reflects the newest events only",
      { pages: MAX_PAGES },
    );
  }
}

const PeripheralSchema = z.object({
  name: z.string(),
  type: z.string(),
  connected: z.boolean(),
  since: z.string(),
});

const DeviceStateSchema = z.object({
  deviceId: z.string(),
  serialNumber: z.string(),
  displayName: z.string(),
  status: z.enum(["online", "offline", "unknown"]),
  statusSince: z.string(),
  callState: z.enum(["idle", "in_call"]),
  callPlatform: z.string().optional(),
  callSince: z.string().optional(),
  powerState: z.enum(["awake", "sleeping", "unknown"]),
  powerSince: z.string().optional(),
  peripherals: z.record(z.string(), PeripheralSchema),
  lastFirmwareUpdate: z.object({
    type: z.string(),
    time: z.string(),
  }).optional(),
  lastRestart: z.object({
    type: z.string(),
    time: z.string(),
  }).optional(),
  byod: z.object({ active: z.boolean(), since: z.string() }).optional(),
  localPresenting: z.object({
    active: z.boolean(),
    source: z.enum(["local", "boardcam"]),
    since: z.string(),
  }).optional(),
  unmappedEvents: z.record(z.string(), z.number()).default({}),
  lastEventAt: z.string(),
  eventCount: z.number(),
  truncated: z.boolean().optional().describe(
    "true when the event scan hit the page cap, so this state reflects only the newest events",
  ),
});

/**
 * `@dougschaefer/google-meet-hardware` model — monitors Google Meet
 * hardware (Series One, Acer Chromebox, ASUS, etc.) via the Workspace
 * Admin Reports API. Authentication uses a service account with
 * domain-wide delegation. Sync computes the state of every device seen
 * in the last 24 hours of meet_hardware events (online/offline state,
 * peripheral attribution, last event time, rolling event count); list-devices
 * does the same over 30 days, and device-status for one device. Events
 * returns the raw org-wide meet_hardware activity feed, optionally
 * filtered by event name and start time.
 *
 * Call state covers Meet, Teams, Teams via Pexip, Webex, Zoom, and SIP
 * (`callPlatform`), plus BYOD sessions (`byod`) and out-of-call local or
 * boardcam presentation (`localPresenting`). Event names the state table does
 * not model are counted per device in `unmappedEvents`.
 */
export const model = {
  type: "@dougschaefer/google-meet-hardware",
  version: "2026.12.14.2",
  globalArguments: GoogleMeetHardwareGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "Maps Teams-via-Pexip, SIP, BYOD and local-presentation events and counts unmapped events. customerId becomes optional and, when set, is sent as the Reports API customerId parameter; existing values carry over unchanged. Device records are now named device-<deviceId> by every method (previously <displayName>-<id8> or <displayName>), expire after 7d instead of never, and carry a truncated flag; re-run sync to repopulate under the new names. " +
        "Each run now reads a device's stored record and carries status, call, power, " +
        "peripheral, BYOD and presentation state forward when the window has no " +
        "transition for it; powerState gains unknown and is the default when no prior state exists",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "License metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    device: {
      description:
        "Google Meet hardware device with computed state from Reports API events",
      schema: DeviceStateSchema,
      lifetime: "7d",
      garbageCollection: 10,
    },
    eventsQuery: {
      description:
        "Result of a Meet hardware events query — raw event list with optional filter and time range",
      schema: z.object({
        startTime: z.string(),
        filter: z.string(),
        eventCount: z.number(),
        truncated: z.boolean().optional(),
        capturedAt: z.string(),
        events: z.array(z.unknown()),
      }),
      lifetime: "7d",
      garbageCollection: 5,
    },
  },
  methods: {
    sync: {
      description:
        "Sync all Meet hardware device state from the Reports API. " +
        "Fetches events from the past 24 hours and computes current device state.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startTime = new Date(Date.now() - 24 * 60 * 60 * 1000)
          .toISOString();
        context.logger.info(
          "sync: fetching meet_hardware events since {startTime}",
          {
            startTime,
          },
        );
        const { events, truncated } = await fetchMeetHardwareEvents(
          context.globalArgs,
          { startTime, onRetry: retryLogger(context) },
        );

        context.logger.info("Fetched {count} meet_hardware events", {
          count: events.length,
        });
        logTruncation(context, truncated);

        const devices = Object.values(buildStateTable(
          events,
          await loadPriorStates(context, events),
        ));
        const handles = await writeDevices(context, devices, truncated);

        context.logger.info("sync: wrote {count} device records", {
          count: handles.length,
        });
        return { dataHandles: handles };
      },
    },

    events: {
      description:
        "Fetch raw org-wide Meet hardware events (all devices). Supports " +
        "filtering by event name and start time.",
      arguments: z.object({
        startTime: z.string().optional().describe(
          "ISO timestamp to start from (default: 24 hours ago)",
        ),
        eventName: z.string().optional().describe(
          "Filter to a specific event (e.g., EVENT_DEVICE_FOUND, EVENT_CAMERA_DETACHED)",
        ),
        maxResults: z.number().int().min(1).optional().default(500).describe(
          "Maximum events to return; truncated is true in the result when more remained",
        ),
      }),
      execute: async (
        args: { startTime?: string; eventName?: string; maxResults: number },
        context: MethodContext,
      ) => {
        const startTime = args.startTime ||
          new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const filter = args.eventName || "all";
        context.logger.info(
          "events: fetching org-wide meet_hardware events since {startTime}, filter {filter}, max {maxResults}",
          { startTime, filter, maxResults: args.maxResults },
        );

        const { events, truncated } = await fetchMeetHardwareEvents(
          context.globalArgs,
          {
            startTime,
            eventName: args.eventName,
            limit: args.maxResults,
            onRetry: retryLogger(context),
          },
        );

        context.logger.info("Fetched {count} events (truncated: {truncated})", {
          count: events.length,
          truncated,
        });

        const queryName = sanitizeId(
          `events-${filter}-${startTime.slice(0, 10)}`,
        );
        const handle = await context.writeResource("eventsQuery", queryName, {
          startTime,
          filter,
          eventCount: events.length,
          truncated,
          capturedAt: new Date().toISOString(),
          events,
        });

        return { dataHandles: [handle] };
      },
    },

    "list-devices": {
      description:
        "List all known Meet hardware devices by scanning 30 days of event history.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: MethodContext) => {
        const startTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
          .toISOString();
        context.logger.info(
          "list-devices: scanning meet_hardware events since {startTime}",
          { startTime },
        );
        const { events, truncated } = await fetchMeetHardwareEvents(
          context.globalArgs,
          { startTime, onRetry: retryLogger(context) },
        );
        logTruncation(context, truncated);

        const devices = Object.values(buildStateTable(
          events,
          await loadPriorStates(context, events),
        ));
        const handles = await writeDevices(context, devices, truncated);

        context.logger.info(
          "list-devices: wrote {count} device records from 30-day event history",
          { count: handles.length },
        );
        return { dataHandles: handles };
      },
    },

    "device-status": {
      description:
        "Get current status for a specific device by ID or serial number.",
      arguments: z.object({
        deviceId: z.string().optional().describe("Device ID"),
        serialNumber: z.string().optional().describe("Device serial number"),
      }),
      execute: async (
        args: { deviceId?: string; serialNumber?: string },
        context: MethodContext,
      ) => {
        if (!args.deviceId && !args.serialNumber) {
          throw new Error("Provide either deviceId or serialNumber");
        }
        const ref = args.deviceId || args.serialNumber;
        const startTime = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
          .toISOString();
        context.logger.info(
          "device-status: looking up {ref} in meet_hardware events since {startTime}",
          { ref, startTime },
        );

        const { events, truncated } = await fetchMeetHardwareEvents(
          context.globalArgs,
          { startTime, onRetry: retryLogger(context) },
        );
        logTruncation(context, truncated);

        const stateTable = buildStateTable(
          events,
          await loadPriorStates(context, events),
        );
        const device = Object.values(stateTable).find((d) =>
          (args.deviceId && d.deviceId === args.deviceId) ||
          (args.serialNumber && d.serialNumber === args.serialNumber)
        );

        if (!device) {
          throw new Error(
            `Device not found: ${ref}${
              truncated ? " (event history was truncated)" : ""
            }`,
          );
        }

        const handles = await writeDevices(context, [device], truncated);
        context.logger.info(
          "device-status: wrote {name} ({status})",
          { name: deviceInstanceName(device.deviceId), status: device.status },
        );
        return { dataHandles: handles };
      },
    },
  },
};
