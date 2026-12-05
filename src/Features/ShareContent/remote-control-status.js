export const RC_STATUS_KEY = "status";

/** Five user-facing states; protocol reasons remain available for diagnostics. */
export function remoteControlStatusCopy(code, isSharer) {
  const connecting = ["checking", "preparing_window", "reconnecting_window", "window_not_frontmost", "window_obscured"];
  const confirming = ["window_selection_pending", "window_selection_required"];
  const group = code === "ready" ? "ready" : code === "paused_by_sharer" ? "paused"
    : confirming.includes(code) ? "confirmation" : connecting.includes(code) ? "connecting" : "attention";
  const titles = {ready: "Remote control active", paused: "Remote control paused",
    confirmation: "Confirm shared window", connecting: "Connecting remote control", attention: "Remote control needs attention"};
  const reasons = {
    ready: "Control is active for the confirmed shared window.",
    checking: "Connecting to RemoteAgent and checking the selected window.",
    preparing_window: "Restoring the selected window. You can retry if it takes too long.",
    reconnecting_window: "Reconnecting to the previously confirmed window.",
    window_not_frontmost: "The selected window will be restored for your next click or key.",
    window_obscured: "The selected window will be restored for your next click or key.",
    window_selection_pending: isSharer
      ? "Point to the shared window, click it, then select Allow control in RemoteAgent."
      : "Waiting for the sharer to confirm the shared window.",
    window_selection_required: isSharer ? "Choose the window you are sharing to allow control."
      : "Ask the sharer to confirm the shared window.",
    paused_by_sharer: isSharer ? "Select Resume control when you are ready."
      : "Waiting for the sharer to resume control.",
    window_binding_unavailable: isSharer ? "Choose the shared window again to retry confirmation."
      : "The sharer needs to choose the shared window again.",
    surface_unmatched: isSharer ? "Choose the shared window again to confirm the control target."
      : "The sharer needs to confirm the control target again.",
    agent_offline: isSharer ? "Open RemoteAgent, then retry the connection."
      : "Waiting for the sharer to connect RemoteAgent.",
    agent_update_required: isSharer ? "Update and restart RemoteAgent, then retry the connection."
      : "The sharer needs to update RemoteAgent.",
    window_in_use: isSharer ? "Stop control in the other session, then retry here."
      : "The sharer needs to finish control in the other session.",
    window_unavailable: isSharer ? "Restore the shared window and retry. If it was closed, share a window again."
      : "The sharer needs to restore or share the window again.",
    window_focus_unavailable: isSharer ? "Allow Accessibility access for RemoteAgent, then retry."
      : "The sharer needs to allow RemoteAgent Accessibility access.",
    operation_timeout: isSharer ? "The request timed out. Retry to reconnect and confirm the shared window."
      : "The sharer needs to retry the remote-control connection.",
  };
  const choose = confirming.includes(code) || ["window_binding_unavailable", "surface_unmatched"].includes(code);
  return {group, title: titles[group], detail: reasons[code] || (isSharer
    ? "Retry remote control. If the problem continues, choose the shared window again."
    : "The sharer needs to retry remote control."),
    actionLabel: code === "ready" ? "Pause control" : choose ? "Choose window"
      : code === "paused_by_sharer" ? "Resume control" : "Retry control",
    busy: code === "window_selection_pending" || code === "reconnecting_window"};
}
