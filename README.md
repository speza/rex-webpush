# rex-webpush

`rex-webpush` sends mobile push notifications from the Rex terminal on macOS to your iPhone using Web Push. Notifications go directly from your Mac to Apple's Web Push server, encrypted with keys stored only on your Mac and your phone. You do not need a third-party notification service or a paid Apple Developer account.

## How it works

A Rex Lua script listens to terminal events across all of your Rex sessions in the background. Programs can report a blocked, error, or finished state using the Program Status terminal escape sequence (OSC 7501), or send a desktop notification escape sequence (OSC 9 or OSC 777). When one of those events arrives, the Lua script checks whether you are away from Rex. If Rex is not the frontmost macOS app, or if your Mac has been idle for at least 60 seconds, the script calls a Node helper. The Node helper encrypts the message and sends it to Apple's Web Push server.

Pairing your phone requires a temporary pairing server over HTTPS so Safari can install a Home Screen web app and register a push subscription. You can expose the pairing server privately with Tailscale Serve during setup. After your phone is paired, you can stop the pairing server and turn off Tailscale Serve. Outgoing notifications go directly from your Mac to Apple's Web Push server over standard HTTPS.

Tapping a notification dismisses the banner and does not open the Rex iOS app. Apple does not let iOS Web Push service workers launch native app URL schemes, so you switch to Rex manually after seeing the alert.

## Requirements

- macOS with Rex installed
- Node.js 18 or newer
- iPhone running iOS 16.4 or newer
- Tailscale with HTTPS certificates enabled (used only during initial pairing)

## Install and pair

First, clone the repository and run the install script. The script copies the files into `~/.config/rex` and installs the `web-push` package. It also creates local PNG icons from `Rex.app` when present, and it loads a `launchd` LaunchAgent so the listener starts at login.

```bash
git clone https://github.com/speza/rex-webpush.git
cd rex-webpush
./scripts/install.sh
```

Second, start the temporary pairing server on your Mac. The server prints a 6-character pairing PIN in your terminal.

```bash
npm --prefix ~/.config/rex/webpush run pair
```

In another terminal, expose the pairing server privately on your tailnet using any unused HTTPS port, such as `8444`.

```bash
tailscale serve --bg --https=8444 http://127.0.0.1:8798
```

Third, pair your iPhone while connected to Tailscale. Open `https://<your-mac>.<your-tailnet>.ts.net:8444` in Safari on your iPhone. Tap Share and choose Add to Home Screen. Close Safari, open Rex Alerts from your Home Screen, enter the pairing PIN from your Mac terminal, and tap Enable Notifications. Allow notifications when iOS asks, and tap Send Test Push to confirm delivery.

Fourth, stop the pairing server with Ctrl-C and turn off the Tailscale Serve route.

```bash
tailscale serve --https=8444 off
```

Your pairing keys and device subscription stay on your Mac at `~/.config/rex/webpush/vapid.json` and `~/.config/rex/webpush/subscriptions.json` with `0600` file permissions.

## Configuration

Put optional overrides in `~/.config/rex/webpush/config.env` using `KEY=VALUE` lines. Re-running `./scripts/install.sh` leaves `config.env`, `vapid.json`, and `subscriptions.json` untouched. Restart the LaunchAgent after editing `config.env` with `launchctl kickstart -k gui/$(id -u)/com.local.rex-mobile-notify`.

- `REX_IDLE_SECONDS`: Idle threshold in seconds before notifying while Rex is focused. The default is `60`.
- `REX_NOTIFY_COOLDOWN`: Minimum seconds between identical notifications from the same pane. The default is `3`.
- `REX_ERROR_COOLDOWN`: Minimum seconds before repeating the same error from the same pane, ignoring changing numbers such as countdown timers. The default is `1800` (30 minutes), and the cooldown resets once the pane finishes a task.
- `REX_ALWAYS_NOTIFY`: Set to `1` to send mobile notifications even when you are actively using Rex.
- `REX_WEBPUSH_SUBJECT`: Contact address (`mailto:` or `https://`) sent in Web Push identity headers (VAPID). The default is your Tailscale hostname URL when available.

Logs are written to `~/Library/Logs/rex-mobile-notify.log`. Check LaunchAgent status and test delivery with:

```bash
launchctl print "gui/$(id -u)/com.local.rex-mobile-notify"
npm --prefix ~/.config/rex/webpush run test-push
```

If you ever delete or rotate `~/.config/rex/webpush/vapid.json`, start the pairing server again and tap Re-sync Subscription in Rex Alerts on your iPhone. The web app detects the changed key and replaces the old subscription automatically.

## Uninstall

Run the uninstall script to stop and remove the LaunchAgent.

```bash
./scripts/uninstall.sh
```

Remove `~/.config/rex/mobile-notify.lua` and `~/.config/rex/webpush` if you also want to delete your local keys and scripts.
