# Desktop Add for manager-smoke

The current Desktop origin belongs to devbox-manager-smoke only. The OAuth and MCP routes still serve the independent Daytona Gateway. Never retarget this origin to the latest assignment. Desktop 0.1.13 discards a URL path when resolving the backend. A second manager needs its own stable HTTPS origin on the same Gateway before it can enter this flow.

## Trigger after the manager is ready

On a successful Gateway assignment, the provisioning operator must first check the environment ID, project and actual Codex execution. A successful response from provision alone does not establish any of these. Skip the offer if Desktop already has the environment or an offer is outstanding. Do not retry issuance on a timeout. No listener on the Mac is installed by these scripts.

1. Verify the Worker deployed with wrangler.desktop.toml. Run `python3 -I desktop-check.py` from the Gateway. The test checks the live identity, exact Electron origin, Effect preflights, rejection of foreign origins, and anonymous MCP and ticket denial. A failure stops issuance.
2. On the Gateway keep desktop-check.py and seal-offer.py together in a user-only directory. Set DEVBOX_GATEWAY_STATE to /home/user/gateway-state. Run `python3 -I seal-offer.py` without arguments first. It checks the fixed assignment, suspension state, tunneled identity and worker readiness.
3. Only during an agreed window, use an existing authenticated client-side job on the intended Mac. Verify its identity independently. Launch `bash receive-offer.sh` next to open-offer.swift with a private stdin pipe held open. The job emits only an ephemeral public PEM. Stop on any missing prerequisite. Do not install tools, use a browser or change settings. The application may foreground itself on receipt of a URL.
4. Via the authenticated operator channel bind that PEM to this job and machine. Never accept a key from a public URL or a different job. Pass only the PEM to `python3 -I seal-offer.py --issue` via stdin on the Gateway. This creates one three-minute grant inside the worker. Return the single ciphertext line only to that same waiting job via stdin. Never put a pairing URL or private key in arguments, transcripts, clipboard, or files.
5. The receiver checks discovery again, then asks T3 Code (Beta) to show its native confirmation. Confirm the exact approved host and choose Add. Verify the actual saved environment ID, open the manager-smoke project, continue a thread twice and check reconnection. Delivery of an Apple event alone is insufficient evidence.

Closing the receiver discards its temporary key. Let an unused grant expire or revoke only the identified grant on the worker. A consumed grant creates a separate session. Revoke that particular session if the client is wrong. Do not remove any other environment, Desktop history or Gateway assignment.

## Scope of automation

This is an operator-triggered, single-machine integration test. The operator currently coordinates the two pipes. Neither T3 Gateway assignment nor an MCP tool call generates an OS open-url event on a remote Mac. Fully unattended delivery needs an authenticated client event channel independent of Boat. If the Mac is offline, defer the offer and create no grant until it is ready. Do not restore the former LaunchAgent or introduce one Connect host registration per manager.
