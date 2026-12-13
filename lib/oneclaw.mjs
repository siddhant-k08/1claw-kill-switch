import { c, maskSecret } from "./ansi.mjs";

export class OneClawApiError extends Error {
  constructor(message, { status, detail, type, endpoint }) {
    super(message);
    this.name = "OneClawApiError";
    this.status = status;
    this.detail = detail;
    this.type = type;
    this.endpoint = endpoint;
  }
}

export class RequestCounter {
  constructor(label = "1Claw") {
    this.label = label;
    this.total = 0;
    this.byEndpoint = new Map();
  }

  record(method, path) {
    this.total += 1;
    const key = `${method.toUpperCase()} ${path}`;
    this.byEndpoint.set(key, (this.byEndpoint.get(key) ?? 0) + 1);
  }

  snapshot() {
    return {
      total: this.total,
      byEndpoint: Object.fromEntries(this.byEndpoint.entries()),
    };
  }

  printSummary() {
    console.log(c.cyan(`--- ${this.label} API Request Counter ---`));
    console.log(`Total 1Claw requests: ${c.bold(String(this.total))}`);
    for (const [endpoint, count] of this.byEndpoint.entries()) {
      console.log(`  ${c.gray(endpoint)}: ${count}`);
    }
  }
}

function encodeSecretPath(secretPath) {
  return secretPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseJwtExpiryMs(accessToken, expiresInSeconds) {
  const now = Date.now();
  if (typeof expiresInSeconds === "number" && expiresInSeconds > 0) {
    return {
      issuedAt: now,
      expiresAt: now + expiresInSeconds * 1000,
      ttlSeconds: expiresInSeconds,
    };
  }

  try {
    const parts = accessToken.split(".");
    if (parts.length === 3) {
      const payload = JSON.parse(
        Buffer.from(parts[1], "base64url").toString("utf8")
      );
      if (typeof payload.exp === "number") {
        const iatMs =
          typeof payload.iat === "number" ? payload.iat * 1000 : now;
        const expMs = payload.exp * 1000;
        return {
          issuedAt: iatMs,
          expiresAt: expMs,
          ttlSeconds: Math.max(0, Math.round((expMs - iatMs) / 1000)),
        };
      }
    }
  } catch {
    // Fall back to default 1 hour documented TTL if JWT payload cannot be parsed
  }

  return {
    issuedAt: now,
    expiresAt: now + 3600 * 1000,
    ttlSeconds: 3600,
  };
}

async function requestJson(baseUrl, method, path, { token, body, counter, counterLabel } = {}) {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const url = `${cleanBase}${path}`;
  if (counter) {
    counter.record(method, counterLabel ?? path);
  }

  const headers = {
    Accept: "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!res.ok) {
    const detail =
      data?.detail || data?.message || data?.title || `HTTP ${res.status}`;
    throw new OneClawApiError(`${res.status} ${detail}`, {
      status: res.status,
      detail,
      type: data?.type,
      endpoint: `${method} ${path}`,
    });
  }

  return data;
}

export class OneClawAgentClient {
  constructor({ baseUrl, agentId, apiKey, vaultId, secretPath }) {
    this.baseUrl = baseUrl;
    this.agentId = agentId;
    this.apiKey = apiKey;
    this.vaultId = vaultId;
    this.secretPath = secretPath;
    this.counter = new RequestCounter("1Claw Agent");
    this.jwt = null; // { accessToken, issuedAt, expiresAt, ttlSeconds }
    this.secretCache = new Map();
  }

  getTokenStatus() {
    if (!this.jwt) {
      return {
        cached: false,
        ageMs: 0,
        remainingMs: 0,
        ttlSeconds: 0,
        expired: true,
        issuedAt: null,
        expiresAt: null,
      };
    }
    const now = Date.now();
    const ageMs = Math.max(0, now - this.jwt.issuedAt);
    const remainingMs = Math.max(0, this.jwt.expiresAt - now);
    return {
      cached: true,
      ageMs,
      remainingMs,
      ttlSeconds: this.jwt.ttlSeconds,
      expired: now >= this.jwt.expiresAt,
      issuedAt: this.jwt.issuedAt,
      expiresAt: this.jwt.expiresAt,
    };
  }

  async refreshToken() {
    // Documented endpoint: POST /v1/auth/agent-token
    const data = await requestJson(
      this.baseUrl,
      "POST",
      "/v1/auth/agent-token",
      {
        body: {
          agent_id: this.agentId,
          api_key: this.apiKey,
        },
        counter: this.counter,
        counterLabel: "/v1/auth/agent-token",
      }
    );

    const timing = parseJwtExpiryMs(data.access_token, data.expires_in);
    this.jwt = {
      accessToken: data.access_token,
      ...timing,
    };
    return this.getTokenStatus();
  }

  async ensureToken({ forceRefresh = false } = {}) {
    const status = this.getTokenStatus();
    if (forceRefresh || !status.cached || status.expired) {
      await this.refreshToken();
      return { refreshed: true };
    }
    return { refreshed: false };
  }

  async readSecret({ forceRefresh = false } = {}) {
    const { refreshed } = await this.ensureToken({ forceRefresh });
    const encodedPath = encodeSecretPath(this.secretPath);
    const apiPath = `/v1/vaults/${encodeURIComponent(this.vaultId)}/secrets/${encodedPath}`;

    try {
      // Documented endpoint: GET /v1/vaults/{vault_id}/secrets/{path}
      const data = await requestJson(this.baseUrl, "GET", apiPath, {
        token: this.jwt.accessToken,
        counter: this.counter,
        counterLabel: `/v1/vaults/:vault_id/secrets/${this.secretPath}`,
      });

      const entry = {
        path: data.path ?? this.secretPath,
        version: data.version ?? 1,
        type: data.type ?? "unknown",
        maskedValue: maskSecret(data.value ?? ""),
        fetchedAt: Date.now(),
      };
      this.secretCache.set(this.secretPath, entry);

      return {
        ...entry,
        refreshed,
        tokenStatus: this.getTokenStatus(),
      };
    } catch (err) {
      // If a cached JWT failed with 401 unexpectedly, attempt one token refresh
      // so the caller gets the authoritative auth rejection on /v1/auth/agent-token.
      if (!refreshed && err instanceof OneClawApiError && err.status === 401) {
        await this.refreshToken();
        const data = await requestJson(this.baseUrl, "GET", apiPath, {
          token: this.jwt.accessToken,
          counter: this.counter,
          counterLabel: `/v1/vaults/:vault_id/secrets/${this.secretPath}`,
        });

        const entry = {
          path: data.path ?? this.secretPath,
          version: data.version ?? 1,
          type: data.type ?? "unknown",
          maskedValue: maskSecret(data.value ?? ""),
          fetchedAt: Date.now(),
        };
        this.secretCache.set(this.secretPath, entry);

        return {
          ...entry,
          refreshed: true,
          tokenStatus: this.getTokenStatus(),
        };
      }
      throw err;
    }
  }
}

export class OneClawAdminClient {
  constructor({ baseUrl, adminKey }) {
    this.baseUrl = baseUrl;
    this.adminKey = adminKey;
    this.counter = new RequestCounter("1Claw Admin");
    this.jwt = null;
  }

  async ensureToken({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.jwt && now < this.jwt.expiresAt - 15000) {
      return;
    }

    // Documented endpoint: POST /v1/auth/api-key-token
    const data = await requestJson(
      this.baseUrl,
      "POST",
      "/v1/auth/api-key-token",
      {
        body: { api_key: this.adminKey },
        counter: this.counter,
        counterLabel: "/v1/auth/api-key-token",
      }
    );

    const timing = parseJwtExpiryMs(data.access_token, data.expires_in);
    this.jwt = {
      accessToken: data.access_token,
      ...timing,
    };
  }

  async withAdminRetry(fn) {
    await this.ensureToken();
    try {
      return await fn(this.jwt.accessToken);
    } catch (err) {
      if (err instanceof OneClawApiError && err.status === 401) {
        await this.ensureToken({ forceRefresh: true });
        return await fn(this.jwt.accessToken);
      }
      throw err;
    }
  }

  async getAgent(agentId) {
    // Documented endpoint: GET /v1/agents/{agent_id}
    return this.withAdminRetry((token) =>
      requestJson(
        this.baseUrl,
        "GET",
        `/v1/agents/${encodeURIComponent(agentId)}`,
        {
          token,
          counter: this.counter,
          counterLabel: "/v1/agents/:agent_id",
        }
      )
    );
  }

  async setAgentActive(agentId, isActive) {
    // Documented endpoint: PATCH /v1/agents/{agent_id} with { is_active: boolean }
    return this.withAdminRetry((token) =>
      requestJson(
        this.baseUrl,
        "PATCH",
        `/v1/agents/${encodeURIComponent(agentId)}`,
        {
          token,
          body: { is_active: Boolean(isActive) },
          counter: this.counter,
          counterLabel: "/v1/agents/:agent_id",
        }
      )
    );
  }
}
