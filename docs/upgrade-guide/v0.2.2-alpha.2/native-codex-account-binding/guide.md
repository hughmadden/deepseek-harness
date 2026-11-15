---
kind: upgrade-guide
description: "Managed Codex credentials retain account identity after sign-out and require an envelope-aware reader."
---

# Managed Codex accounts retain their identity after sign-out

English | [中文](guide.zh.md)

## Change

Previously, a native provider stored one bare OAuth grant, and signing in again could replace that grant with another account. Managed Codex accounts now retain an identity binding and generation alongside the credential. Sign-out removes the credential but keeps that binding; signing into the same account reference with another vendor account is refused. Add another account instead.

Existing default route names and ordinary custom providers remain valid. Reading or refreshing an existing bare grant does not migrate it. Intentional provider OAuth sign-in, re-authentication, or sign-out writes the new account envelope; additional accounts use it from creation. This storage warning also applies to other native providers' OAuth accounts. Additional accounts and verified identity binding are supported for Codex; API keys cannot identify a vendor account. Older builds cannot use envelope records. There is no automatic downgrade.

An explicitly account-bound route never falls back to ambient credentials. Its `account` and `catalogProvider` fields must agree with its deterministic route identifier, and `apiKeyEnv` cannot accompany `account`. Additional routes use the account reference, optionally followed by `--<variant>`; changing accounts requires a different route identifier. Existing sessions keep their original route.

## Migration

1. Before using account management, securely back up the configured credential store and upgrade every DSH process sharing it. Do not print or commit the backup. During a mixed-version rollout, defer sign-in and sign-out; ordinary refresh of a legacy grant remains compatible.
2. In **Settings → Models**, use **Add account**. With no previously stored default account, this signs in the default first; later additions create separate account references, including when the default is signed out. Keep the existing `openai-codex` route when it is already the intended account. Re-authenticate only the identity previously bound to that reference.
3. For hand-authored account routes, follow the account route configuration in the [provider reference](../../../../packages/llm/llm-pi-ai/README.md). Do not rename an ordinary custom provider merely because its name starts with `openai-`; only explicitly account-bound routes need these guards.
4. Confirm that each intended route lists the correct masked account. Signing out one account must leave other accounts usable, while that account's explicit routes report signed out. Re-authenticate the same identity to restore those routes.
5. To roll back, stop all processes sharing the credential store before restoring an isolated pre-upgrade backup. Rotated or revoked grants in that backup may no longer work; re-authenticate with the selected compatible build when needed. Do not strip the envelope or delete its identity binding to reuse an existing route for another account.
