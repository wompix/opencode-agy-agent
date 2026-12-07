# Sign-in methods

| Method | When it is used |
|---|---|
| `oauth-personal` (default) | Your personal Google sign-in in `agy`. |
| `gemini-api-key` | Used when `GEMINI_API_KEY` is set. |
| `agent-platform` | Set `OPENCODE_AGY_AUTH_METHOD=agent-platform` with `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION` and Application Default Credentials. |

Force one with `OPENCODE_AGY_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`.

With an OAuth method, stray `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `GOOGLE_APPLICATION_CREDENTIALS` are removed from
`agy`'s environment so they cannot collide with the login. The plugin only names the method; `agy` does the signing in.
