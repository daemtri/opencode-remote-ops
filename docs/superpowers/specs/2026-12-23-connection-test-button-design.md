# Connection Test Button Design

Date: 2026-12-23

## Goal

Add a **Test connection** button to the new/edit connection dialog in the Remote Ops connection manager.

## Requirements

- The button sits in the dialog action row between **Back to list** and **Save**.
- Testing uses the current form payload without saving or changing existing connection/runtime state.
- When editing, blank secret fields reuse credentials stored in the OS keychain (same semantics as saving).
- Supported probes:
  - SSH: `sshProbe` with the form credentials and `known_hosts`.
  - MySQL/PostgreSQL: `dbRun` with `SELECT 1`, through a temporary SSH tunnel when one is selected (stopped after probing).
  - Redis: `redisRun` with `PING`, through the same temporary-tunnel flow when selected.
  - S3: `s3Run` list with `maxKeys: 1`.
- While running, the button is disabled and the form shows a localized testing state.
- Success shows a localized success message; failures show a redacted error message.
- Closing, dismissing, or navigating back from the form clears the test state and cancels any in-flight probe.
- Editing any form field hides the stale test result.
