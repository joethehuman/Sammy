// Configuration only. Tool access also requires the profile's current
// allow_google permission, a connected member and the appropriate OAuth scope.
export const googleCallbackPath = "/api/google/oauth/callback";
type Environment = Readonly<Record<string, string | undefined>>;

export function googleDataConfigured(env: Environment = process.env) {
  return /^[A-Za-z0-9_-]{43}$/.test(env.SAMMY_GOOGLE_DATA_KEY ?? "");
}

export function oauthConfig(env: Environment = process.env) {
  const {
    SAMMY_GOOGLE_CLIENT_ID: clientId,
    SAMMY_GOOGLE_CLIENT_SECRET: clientSecret,
    SAMMY_GOOGLE_REDIRECT_URI: uri,
  } = env;
  if (!clientId?.trim() || !clientSecret?.trim() || !uri || !googleDataConfigured(env) || !env.BETTER_AUTH_URL)
    return;
  try {
    const callback = new URL(uri);
    // The callback needs the same host-only session and consent cookies.
    if (
      (callback.protocol === "https:" ||
        (callback.protocol === "http:" && callback.hostname === "localhost")) &&
      callback.origin === new URL(env.BETTER_AUTH_URL).origin &&
      !callback.username &&
      !callback.password &&
      !callback.search &&
      !callback.hash &&
      callback.pathname === googleCallbackPath
    )
      return { clientId, clientSecret, callback };
  } catch {
    /* An invalid callback disables Google setup. */
  }
}

export function googleGatewayConfig(env: Environment = process.env) {
  const {
    SAMMY_GOOGLE_GATEWAY_TOKEN: token,
    SAMMY_GOOGLE_MCP_ENDPOINT: endpoint,
    SAMMY_GOOGLE_MCP_TOOL: tool,
    SAMMY_GOOGLE_MCP_SECRET: secret,
  } = env;
  if (
    token?.trim() &&
    endpoint &&
    /^[\w-]{8,100}$/.test(endpoint) &&
    tool &&
    /^[\w.-]{3,160}$/.test(tool) &&
    secret &&
    secret.trim().length >= 32 &&
    googleDataConfigured(env)
  )
    return { token, endpoint, tool };
}

export function googleWorkspaceConfigured(env: Environment = process.env) {
  return env.SAMMY_LOCAL_DEMO !== "1" && Boolean(oauthConfig(env) && googleGatewayConfig(env));
}
