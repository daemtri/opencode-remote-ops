# Readable Permission Prompts

## Intent

Keep Remote Ops host permission prompts compact by default while preserving the complete sanitized operation text for users who expand OpenCode's built-in **Details** section.

## Goals

- Apply the same presentation to all Remote Ops operations that use the host permission dialog.
- Keep the prompt message focused on the connection, tool, and confirmation reason.
- Put the full existing sanitized operation text in `metadata.input`, which the Desktop 2.6.7 dialog renders inside its initially collapsed **Details** section.

## Non-goals

- Replace the host permission dialog with a Remote Ops-owned dialog.
- Change permission actions, resources, save patterns, source association, approval decisions, or execution behavior.
- Remove existing secret redaction or raise existing operation-text size limits.

## Constraints and findings

- OpenCode's documented `metadata` is extensible but has no universal `detail`, `details`, `description`, `title`, or `message` display key.
- Runtime probes showed those top-level keys do not appear in the Desktop dialog. `metadata.input` does appear under **Details**.
- The user confirmed **Details** starts collapsed. Expanding it can make the card taller, with the approval buttons remaining in a separate right-hand column.
- `job.op.command` is already the sanitized, bounded display text for each operation; use it rather than reconstructing commands from raw payloads.

## Approaches

1. **Use the built-in Details section (chosen):** keep `event.message` short and place the full sanitized operation text in `metadata.input`. This preserves the host flow and allows inspection on demand.
2. **Keep the full command in the message:** no structural change and remains visually noisy; rejected because it defeats the readability goal.
3. **Build a custom full-width confirmation dialog:** gives layout control but duplicates host permission behavior and changes the established approval flow; rejected as unnecessary for this goal.

## Implementation boundaries

- Update host permission request construction and the permission-evaluation message formatting only.
- Keep permission protocol fields and approval semantics unchanged.
- Add regression coverage for the request metadata and for the short message/full Details separation across the shared host-request path.
- The implementation may choose a clear property name inside the `metadata.input` object; its value must remain the complete sanitized operation text within the existing cap.
