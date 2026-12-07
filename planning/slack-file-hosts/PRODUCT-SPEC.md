# Slack PDF attachments fail to download

## Problem
After the Slack file-host allowlist change (#525), PDF attachments sent to the agent are silently dropped. The runtime log shows `refusing file download ... host slack-files.com not allowed`. Images still work.

## Evidence
- Runtime logs (Sentry structured logs) show two refusals, one per attempt, both for a PDF.
- Community reports say Slack answers a PDF's `url_private` with a 302 to a sandboxed `slack-files.com` origin (HTML body), while `url_private_download` returns the file directly from `files.slack.com`. Not confirmed against our own workspace.
- Slack's file guide says to send the token only to an exact-match Slack file host and to drop it on any redirect target that fails the check. It does not list `slack-files.com`.

## Goals
- PDF attachments download again without widening where the bot token is sent.
- A failed or refused attachment is never silent: the user is told.

## Non-goals
- Adding `slack-files.com` (or any wildcard) to `SLACK_FILE_HOSTS`.

## Success Criteria
- A file carrying `url_private_download` is fetched from that URL with the token.
- A redirect to a host outside the allowlist is never sent the token.
- When an attachment cannot be fetched, the prompt tells the agent so it can say so in the thread.
