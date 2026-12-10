WebRTC module audit — todo
(line numbers refer to webrtc-base.js unless noted; found by reading the code, not yet reproduced)

== HIGH ==

[ ] 1. Data channel dies permanently on a brief ICE "disconnected", and status still says "open"
    - oniceconnectionstatechange (L279-281) calls closeSendMessageChannel() on "disconnected",
      which closes the send channel and sets SendChannel = null (L315-322).
    - "disconnected" is often temporary, but the channel is never recreated.
    - When onclose fires, handleSendChannelStatusChange (L362-372) sees SendChannel == null and
      does nothing, so data_send stays "open".
    - Once ICE recovers, this side reports isStatusReady === true and never restarts, while
      sendMessage silently drops everything. The other side shows "not ready" but has no
      trigger to restart either.
    - Effect: in the video call, everything sent via sendData silently stops until a refresh.
    - Fix: don't close the channel on "disconnected". If closing, set data_send = "closed"
      first and call updateHandler().
    - Test: briefly toggle the network on one side during a call.

[ ] 2. Restart timing compares clocks from two machines; "restart not needed" is never re-checked
    - timeSinceStart (L493) = local now - the other peer's Date.now() (rtc-signaler.js L95).
    - If the other clock is >10s behind, the check runs immediately against a connection that
      only looks healthy because ICE hasn't noticed the peer is gone. It logs
      "restart not needed" (L515-516) and nothing checks again.
    - Worst case: polite participant reloaded and is waiting for an offer, host decided not to
      restart -> stalls. ShareContent is most exposed (condition is only !isICEConnected).
    - If the other clock is ahead, the delay just gets longer.
    - Fix: debounce against this connection's own timeOfStart (or a Firebase server timestamp),
      and re-check after a "not needed" result.
    - Also: comment at L6 says 5 seconds but value is 10000; this 10s adds to every reconnect.
    - Test: reload the participant's tab while the host is sharing their screen.

[ ] 3. Overlapping restarts are unsafe
    - close() calls this.PC.close() (L420), but PC is only created after
      await Signaler.restart() (L108-110).
    - A second start() during that wait makes close() throw, after it has already replaced
      that connection's EventListeners with {}. The first connection then connects but
      state/data events never reach the app.
    - closeConnection() (L459-464) doesn't clear restartTimeout, so a pending timer can
      restart a closed manager.
    - Fix: this.PC?.close(), clear the timeout in closeConnection(), add a generation
      counter or lock to start().

== MEDIUM ==

[ ] 4. ICE candidate errors swallowed (L409-415)
    - Empty catch; the signaler has already deleted the candidate from Firebase, so a failed
      candidate (e.g. arriving before the remote description) is lost with no log.
    - Fix: log unless ignoreOffer, or queue candidates until remoteDescription exists.

[ ] 5. "state" event reports the previous state
    - sessionState read at L200, updated at L214, old value sent at L220.
    - No caller reads .state today, so latent.

[ ] 6. trackchanged listeners accumulate
    - Each restart calls start() with the same stream and adds another listener (L471-479).
    - Harmless for now (only the first replaceTrack finds a matching sender).

[ ] 7. Unbounded in-memory log growth
    - window.show_rtc_base = true is hard-coded (L10): logging always on in production.
    - LOGS[id] grows on every candidate/state change for the whole session.
    - Manager renames connection.id (L486) after the constructor created the log entry, so
      each log starts with "undefined" and the numeric entry is orphaned.

[ ] 8. replaceTrack promises not awaited (L570, L587)
    - Failures become unhandled rejections; replaceStream stops old tracks before the
      replacement finishes.

[ ] 9. Signaler.start() can hang forever (rtc-signaler.js L80-90)
    - Waits for the first Firebase onValue with no timeout (e.g. offline).

== LOW / CLEANUP ==

[ ] send() checks !== null but connection starts undefined -> throws if called before
    start() (L534).
[ ] muteTrack throws if the stream has no track of that type (L553-556).
[ ] Data channel is reliable+ordered (L310) with no bufferedAmount check; high-rate data
    (gaze/cursor) builds latency on slow links. Consider a second unordered channel with
    maxRetransmits: 0.
[ ] Remove leftover code:
    - preferOpus (no-op)
    - "S" receiver mode (no-op)
    - hostUIDListener, _listening (unused)
    - RemoteContentStatus.send set but never declared ("sent" probably meant); recv/sent are
      left over from the old ack logic
    - commented-out blocks
    - onCandidate logs "candidate <--" twice
[ ] video-call.js L12-47: unused getDefaulIceServers() with static TURN credentials for a raw
    IP. Delete it; if that TURN server is still live with those creds, rotate them (they're in
    git history).
[ ] Check Firebase rules: {them}/descriptions and {them}/candidates should only be writable by
    the two session participants.

== SUGGESTED ORDER ==
1. #1 (small, most likely cause of "connected but features stopped working")
2. #3 (small, removes a crash)
3. #2
4. #4 and #7 (better logging makes the rest easier to debug)
