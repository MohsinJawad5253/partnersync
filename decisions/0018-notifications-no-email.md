# 0018 Notifications without email

- Status: accepted (by the owner on 2026-12-30)
- Date: 2026-12-29

## Context

Render's free tier blocks outbound SMTP ports. Resend's free tier only sends to the account owner without a verified domain. Docs for Mailjet, SMTP2GO and Brevo did not confirm domain-less sending to arbitrary recipients. A message sent through a third party with a `gmail.com` From address usually fails DMARC alignment (my own knowledge, not from docs).

## Options

- Email from Render: outbound SMTP ports are blocked on the free tier.
- Resend free tier: sends only to the account owner without a verified domain.
- Mailjet, SMTP2GO or Brevo: domain-less sending to arbitrary recipients is unconfirmed (unverified).
- Third party with a `gmail.com` From address: usually fails DMARC alignment (author's own knowledge, unverified).
- No email in v1, in-app alerts plus optional push, with a `Mailer` interface kept for later: chosen.

## Decision

- No email in v1. In-app alerts are the reliable channel. Push (Expo push service, free of charge, no SLA) is an extra.
- Invitations and password resets use single-use, expiring links that an Admin copies (ADR 0004). Links are never logged.
- A `Mailer` interface exists with a local Mailpit implementation for development, and hosted email stays off. It can be enabled later after the owner tests a single verified sender in a provider dashboard.

## Consequences

- Admins deliver invitation and reset links by hand. Alerts are only seen when users open the app or receive push.
