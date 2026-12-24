/**
 * One answer a card offers. The decision lives here, on the server's side: a click names only its
 * `actionId`, so no request can put its own decision (or another's) into a pause.
 */
export interface SlackButton {
  /** Unique among a card's buttons; what Slack sends back with a click. */
  readonly actionId: string;
  readonly label: string;
  readonly style?: "primary" | "danger";
  /** What `app.enqueueResume` gets as the pause's decision. */
  readonly decision: unknown;
}

/** Approve and Reject, for a `@ToolApproval` (`ApprovalDecision`). */
export const APPROVAL_BUTTONS: readonly SlackButton[] = [
  { actionId: "agboss_approve", label: "Approve", style: "primary", decision: { approved: true } },
  { actionId: "agboss_reject", label: "Reject", style: "danger", decision: { approved: false } },
];
