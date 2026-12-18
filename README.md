# Google Meet Hardware Extension for Swamp

A swamp extension that monitors Google Meet hardware devices through the Google
Workspace Admin Reports API. Each device's online/offline state, call activity,
peripheral connections, power state, firmware updates, and restart history are
computed from the past 24 hours of `meet_hardware` audit events and surfaced as
structured swamp data artifacts.

This is built for managed-service operators and IT teams who run Meet hardware
fleets and want device-level observability without relying on the Workspace
admin console UI. It uses a service account with domain-wide delegation, so no
interactive authentication is required, as the extension authenticates as a
designated admin user and pulls events server-side.

The Reports API `meet_hardware` activity feed is Google's documented audit
source for Meet hardware events. I fold the documented `meet_hardware` event
names from the
[Reports API appendix](https://developers.google.com/workspace/admin/reports/v1/appendix/activity/meet-hardware)
into device state: `EVENT_DEVICE_FOUND` / `EVENT_DEVICE_MISSING` for
connectivity; `EVENT_<PLATFORM>_CALL_JOINED` / `_DISCONNECTED` for call state,
where the platform is Meet, Teams, Teams via Pexip, Webex, Zoom, or SIP;
`EVENT_BYOD_ENTERED` / `EXITED`; `EVENT_LOCAL_PRESENT_*` and
`EVENT_BOARDCAM_PRESENT_*` for out-of-call presentation; the sleep-screen,
peripheral attach/detach, OS/browser/app update, and restart families. Any other
event name, such as `EVENT_DEFAULT_CAMERA_SET` or the `EVENT_FRONTEND_LOAD_*`
family, is counted per device in `unmappedEvents` rather than dropped.

## Prerequisites

The extension needs a Workspace tenant with Meet hardware in it and a service
account that Workspace trusts to read the audit feed on an admin's behalf, which
means setup work on both the GCP side and the Workspace side before the first
`sync` will return anything.

- Google Workspace tenant with at least one Meet hardware device (Logitech Rally
  Bar, Acer Chromebox, Asus Hangouts Meet kit, etc.)
- A GCP project with the Admin SDK API enabled
- A service account in that project with a JSON key
- Domain-wide delegation authorized in the target Workspace tenant for the
  service account, with scope
  `https://www.googleapis.com/auth/admin.reports.audit.readonly`
- Optionally, the Workspace customer ID (visible in the Workspace admin console
  under Account Settings)
- An admin user email for the service account to impersonate
- Swamp installed and a repository initialized

## Installation

The extension installs from the swamp registry:

```bash
swamp extension pull @dougschaefer/google-meet-hardware
```

## Setup

Create a vault and store the service account JSON:

```bash
swamp vault create local_encryption gworkspace
cat /path/to/service-account-key.json | swamp vault put gworkspace google-sa-json
```

Create a model instance wired to the vault and your tenant settings:

```bash
swamp model create @dougschaefer/google-meet-hardware meet-devices \
  --global-arg 'serviceAccountJson=${{ vault.get("gworkspace", "google-sa-json") }}' \
  --global-arg 'adminEmail=admin@example.com'
```

The `adminEmail` must be a real Workspace admin in your tenant, because the service
account impersonates this user when calling the Reports API. `customerId` is
optional: when you set it, it is sent as the Reports API `customerId` query
parameter, which scopes the request to that customer. When you leave it out, the
API reports on the impersonated admin's own customer.

## Methods

Four methods cover the extension: `sync` is the one to schedule, `events` gives
you the raw audit feed for troubleshooting, and `list-devices` and
`device-status` rebuild state from a longer 30-day window when you need the whole
fleet or one device recomputed.

| Method          | Description                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sync`          | Fetch the past 24 hours of `meet_hardware` audit events and compute current device state. One `device` record is written per device, named `device-<deviceId>`                         |
| `events`        | Fetch raw org-wide `meet_hardware` events (all devices), optionally filtered by event name and start time. Returns at most `maxResults` events and sets `truncated` when more remained |
| `list-devices`  | Scan 30 days of event history and write the computed state of every device seen                                                                                                        |
| `device-status` | Compute and write the state of one device, found by `deviceId` or `serialNumber` from 30 days of history                                                                               |

Every method that writes a `device` record uses the same instance name,
`device-<deviceId>` (lowercased, with characters other than letters, digits and
hyphens replaced by `-`). Keying on the Google device ID means renaming a device
does not orphan its old record and two devices with the same display name never
overwrite each other. Device records expire after 7 days, so a retired device
ages out instead of reading as current state. Each record carries
`truncated: true` when the event scan behind it hit the page cap.

Read the latest state of one device with CEL:

```
data.latest("meet-devices", "device-<deviceId>").attributes.status
```

## Upgrading from earlier versions

Version 2026.12.14.1 changes three things for existing instances. Device records
were previously named `<displayName>-<first 8 of deviceId>` by `sync` and
`list-devices` and `<displayName>` by `device-status`; all three now write
`device-<deviceId>`, so update any CEL that referenced the old names and run
`sync` once to repopulate. Device records now have a 7-day lifetime instead of
never expiring. `customerId` is now optional and is actually sent to the Reports
API when set; earlier versions accepted it but never used it, and existing
values carry over unchanged.

State also now carries forward between runs. Each method reads a device's stored
`device-<deviceId>` record before folding the new events, so a device whose
window shows activity but no connectivity, call, power or peripheral transition
keeps its last known `status`, `callState`, `powerState`, peripherals, BYOD and
presentation state instead of resetting. Earlier versions started every run from
`status: "unknown"`, `callState: "idle"` and `powerState: "awake"`. With no
stored record, `status` and `powerState` now start as `unknown`; `awake` is no
longer assumed.

## Usage

In day-to-day use you run `sync` and then read the device records it writes,
either through `swamp data` or through CEL from a workflow.

```bash
swamp model method run meet-devices sync
```

Each device produces a data artifact with computed state:

```bash
swamp data list meet-devices --json
```

Sample output schema for a single device:

```json
{
  "deviceId": "device-id-from-google",
  "serialNumber": "SN-TEST-0001",
  "displayName": "Acme Boardroom",
  "status": "online",
  "statusSince": "2026-04-27T08:14:23.000Z",
  "callState": "in_call",
  "callPlatform": "teams_via_pexip",
  "callSince": "2026-04-27T13:02:11.000Z",
  "powerState": "awake",
  "powerSince": "2026-04-27T08:14:23.000Z",
  "peripherals": {
    "camera": {
      "name": "Logitech Rally Camera",
      "type": "camera",
      "connected": true,
      "since": "2026-04-27T08:14:23.000Z"
    },
    "speaker": {
      "name": "Rally Speaker",
      "type": "speaker",
      "connected": true,
      "since": "2026-04-27T08:14:23.000Z"
    }
  },
  "byod": { "active": false, "since": "2026-04-27T09:30:00.000Z" },
  "localPresenting": {
    "active": false,
    "source": "local",
    "since": "2026-04-27T10:05:00.000Z"
  },
  "lastFirmwareUpdate": {
    "type": "EVENT_OS_UPDATE",
    "time": "2026-04-25T03:12:08.000Z"
  },
  "lastRestart": {
    "type": "EVENT_RESTART_MACHINE",
    "time": "2026-04-26T17:45:00.000Z"
  },
  "unmappedEvents": { "EVENT_FRONTEND_LOAD_SUCCESS": 2 },
  "lastEventAt": "2026-04-27T13:02:11.000Z",
  "eventCount": 47,
  "truncated": false
}
```

## Why service account + domain-wide delegation instead of OAuth

The Workspace Reports API only exposes `meet_hardware` events to admin users.
OAuth user-token flows would require an interactive admin to log in, store a
refresh token, and rotate it periodically. Service accounts with domain-wide
delegation skip all of that, since the GCP-side key is the only credential, and it
has scoped read-only access to one specific API. This is the pattern Google
documents for server-to-server access to Workspace APIs.

## Request limits

Every token exchange and Reports API request carries a 60-second deadline, so a
hung connection fails the method rather than holding it until swamp's own limit.
A 429, a 5xx, or a 403 whose reason is `rateLimitExceeded` or
`userRateLimitExceeded` is retried up to three more times, honouring
`Retry-After` when Google sends it (capped at 30 seconds) and otherwise backing
off exponentially from one second; each retry is logged. That applies to the
Reports API reads and to the token exchange, which is a POST but only mints a
token from a signed assertion, so repeating it is safe. A malformed
`serviceAccountJson` fails with a fixed message that never echoes the value.
Paging stops after 200 pages (100,000 events at 500 a page). When that cap cuts
a 24-hour or 30-day scan short, the method logs it, the computed state reflects
only the events fetched, and each device record it writes carries
`truncated: true`. Access tokens are cached in memory for 50 minutes per service
account and impersonated admin, and nothing about the token is written to the
data model.

## Polling Cadence

The Reports API has a one to three hour delay before events become queryable. A
5-minute polling interval is still appropriate, because although events finalize
hours later, state computation needs to refresh often enough to stay current. Run `sync` on a
swamp workflow with cron-style scheduling.

## Quality and Testing

This extension has been tested against live Workspace tenants with Logitech
Rally Bar and Acer Chromebox Meet hardware. I am solely responsible for this
integration. Google does not provide direct support for third-party
swamp extensions.

## License

MIT. See [LICENSE.txt](LICENSE.txt) for details.
