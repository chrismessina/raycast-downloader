/**
 * The runner's desktop notification, shared by both transports.
 *
 * Runs in the detached runner, outside Raycast, so it MUST NOT import
 * `@raycast/api`. See `RunnerPayload.notifyOnFinish` in `runner.ts` for the
 * delivery routes and why `raycastDeeplink` is opt-in.
 */

import { execFileSync } from "node:child_process";

export interface NotifyOption {
  title: string;
  enabled: boolean;
  raycastDeeplink?: boolean;
}

/**
 * Post a desktop notification, if the caller asked for one.
 *
 * Entirely best-effort and deliberately fire-and-forget: this runs at the very
 * end of a download, and a notification that fails must never turn a completed
 * transfer into a reported failure. Every error path here is swallowed.
 *
 * Values are passed as ARGUMENTS to osascript rather than interpolated into the
 * script text. Meeting titles are user data and routinely contain quotes and
 * backslashes; splicing them into AppleScript source would mean a title like
 * `Q3 "review"` either breaks the script or executes as code.
 */
export function notify(notifyOption: NotifyOption | undefined, subtitle: string, message: string): void {
  if (!notifyOption?.enabled) return;

  try {
    if (process.platform === "darwin") {
      if (notifyOption.raycastDeeplink) {
        // Opt-in only — see the option's docs for why this cannot be the
        // default or a fallback target.
        const args = encodeURIComponent(JSON.stringify({ title: `${subtitle}: ${message}` }));
        execFileSync(
          "open",
          ["-g", `raycast://extensions/maxnyby/raycast-notification/index?launchType=background&arguments=${args}`],
          { stdio: "ignore", timeout: 5000 },
        );
        return;
      }

      execFileSync(
        "osascript",
        [
          "-e",
          "on run {t, s, m}\ndisplay notification m with title t subtitle s\nend run",
          notifyOption.title,
          subtitle,
          message,
        ],
        { stdio: "ignore", timeout: 5000 },
      );
      return;
    }

    if (process.platform === "win32") {
      // PowerShell's balloon API needs no extra install, unlike toast modules.
      const script =
        "[reflection.assembly]::LoadWithPartialName('System.Windows.Forms')>$null;" +
        "$n=New-Object System.Windows.Forms.NotifyIcon;" +
        "$n.Icon=[System.Drawing.SystemIcons]::Information;$n.Visible=$true;" +
        "$n.ShowBalloonTip(5000,$env:NOTIFY_TITLE,$env:NOTIFY_TEXT,'Info');Start-Sleep -Seconds 5";
      execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
        stdio: "ignore",
        timeout: 10000,
        // Via env, for the same injection reason as the AppleScript arguments.
        env: { ...process.env, NOTIFY_TITLE: `${notifyOption.title} — ${subtitle}`, NOTIFY_TEXT: message },
      });
    }
  } catch {
    // A missing osascript, a suppressed notification, a timeout — none of it
    // says anything about whether the download succeeded.
  }
}
