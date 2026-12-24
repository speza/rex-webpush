# rex-webpush

`rex-webpush` sends mobile push notifications from the Rex terminal on macOS to your iPhone using Web Push. Notifications go directly from your Mac to Apple's Web Push server, encrypted with keys stored only on your Mac and your phone. You do not need a third-party notification service or a paid Apple Developer account.

## How it works

A Rex Lua script listens to terminal events across all of your Rex sessions in the background. When a program reports a blocked, error, or finished status via the Program Status Protocol (OSC 7501), or emits a desktop notification (OSC 9 or OSC 777), the script checks whether you are away from Rex. If Rex is not the frontmost macOS app, or if your Mac has been idle for at least 60 seconds, the script calls a small Node helper that encrypts the message and sends it to Apple's Web Push endpoint.

Pairing your phone requires a temporary HTTPS web page so Safari can install a Home Screen web app and register a push subscription. You can expose that local page privately with Tailscale Serve during setup. Once your phone is paired, you can stop the pairing server and turn off Tailscale Serve, because outgoing push requests go directly to Apple over standard HTTPS.

## Requirements

- macOS with Rex installed
- Node.js 18 or newer
- iPhone running iOS 16.4 or newer
- Tailscale with HTTPS certificates enabled (used only during initial pairing)

## Install and pair

First, clone the repository and run the install script. The script copies the files into `~/.config/rex`, installs `web-push`, generates local app icons from `Rex.app` when present, and loads a `launchd` LaunchAgent so the listener starts at login.

```bash
git clone <repo-url> rex-webpush
cd rex-webpush
./scripts/install.sh
```

Second, start the temporary pairing server on your Mac and expose it privately over Tailscale HTTPS. Pick any unused HTTPS port, such as `8444`.

```bash
npm --prefix ~/.config/rex/webpush run pair
```

In another terminal, start Tailscale Serve:

```bash
tailscale serve --bg --https=8444 http://127.0.0.1:8798
```

Third, pair your iPhone while connected to Tailscale. Open `https://<your-mac>.<your-tailnet>.ts.net:8444` in Safari on your iPhone, tap Share, and choose Add to Home Screen. Close Safari, open Rex Alerts from your Home Screen, tap Enable Notifications, and allow notifications. You can tap Send Test Push to confirm delivery.

Fourth, stop the pairing server with Ctrl-C and turn off the Tailscale Serve route.

```bash
tailscale serve --https=8444 off
```

Your pairing keys and device subscription stay on your Mac at `~/.config/rex/webpush/vapid.json` and `~/.config/rex/webpush/subscriptions.json` with `0600` file permissions.

## Configuration

The Lua listener in `~/.config/rex/mobile-notify.lua` reads optional environment variables from your LaunchAgent plist at `~/Library/LaunchAgents/com.local.rex-mobile-notify.plist`.

- `REX_IDLE_SECONDS`: Idle threshold in seconds before notifying while Rex is focused. Defaults to `60`.
- `REX_NOTIFY_COOLDOWN`: Minimum seconds between identical notifications from the same pane. Defaults to `3`.
- `REX_ALWAYS_NOTIFY`: Set to `1` to send mobile notifications even when you are actively using Rex.
- `REX_WEBPUSH_SUBJECT`: Contact URI used for VAPID authentication. Defaults to your Tailscale MagicDNS URL when available.

Logs are written to `~/Library/Logs/rex-mobile-notify.log`. To test a notification from the command line, run:

```bash
npm --prefix ~/.config/rex/webpush run test-push
```

## Uninstall

Run the uninstall script to stop and remove the LaunchAgent.

```bash
./scripts/uninstall.sh
```

Remove `~/.config/rex/mobile-notify.lua` and `~/.config/rex/webpush` if you also want to delete your local keys and scripts.
