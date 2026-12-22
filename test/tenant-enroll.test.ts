import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetEnrollThrottle,
  clearTenantCache,
  handleTenantConfig,
  handleTenantEnroll,
  handleTenantRevoke,
  tenantById,
  tenantClientEnv,
  type TenantConfig,
} from '../src/tenants';

/** In-memory KVNamespace stand-in supporting get/put/delete/list. */
function fakeKv(records: Record<string, TenantConfig> = {}) {
  const store = new Map<string, string>(
    Object.entries(records).map(([key, value]) => [key, JSON.stringify(value)]),
  );
  const kv = {
    store,
    list: async ({ prefix = '', cursor }: { prefix?: string; cursor?: string } = {}) => ({
      keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor,
      cacheStatus: null,
    }),
    get: async (name: string, type?: string) => {
      const raw = store.get(name);
      if (raw === undefined) return null;
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    put: async (name: string, value: string) => { store.set(name, value); },
    delete: async (name: string) => { store.delete(name); },
  };
  return kv as unknown as KVNamespace & { store: Map<string, string> };
}

const CMS = 'https://cms.example.com';
const PLUGIN_ID = 'events';
const SECRET = 'a'.repeat(64);
const TICKET = 'b'.repeat(64);

function enrollRequest(body: unknown): Request {
  return new Request('https://plugin.example.com/__plugin/tenants/enroll', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A host that hands back the secret for exactly one ticket. */
function hostFetcher(overrides: Record<string, unknown> = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${CMS}/__cms/tenant/claim`) return new Response('not found', { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}')) as { ticket?: string };
    if (body.ticket !== TICKET) return new Response('forbidden', { status: 403 });
    return Response.json({ tenant: CMS, cms_url: CMS, plugin_id: PLUGIN_ID, secret: SECRET, ...overrides });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  clearTenantCache();
  __resetEnrollThrottle();
});

describe('handleTenantEnroll', () => {
  it('stores a tenant after the ticket is redeemed at the claimed origin', async () => {
    const env = { TENANTS: fakeKv(), TENANT_ENROLL_ORIGINS: CMS };
    const fetcher = hostFetcher();
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      env,
      { pluginId: PLUGIN_ID, fetcher },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, tenant: CMS, rotated: false });
    const tenant = await tenantById(env, CMS);
    expect(tenant?.secret).toBe(SECRET);
    expect(tenant?.cmsUrl).toBe(CMS);
    // The plugin chose the destination, not the caller.
    expect(fetcher).toHaveBeenCalledWith(`${CMS}/__cms/tenant/claim`, expect.objectContaining({ redirect: 'manual' }));
  });

  it('never copies plugin settings into a tenant record or lets the tenant read them', async () => {
    const env = { TENANTS: fakeKv(), TENANT_ENROLL_ORIGINS: CMS, MS_CLIENT_SECRET: 'operator-secret' };
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET, tenant_vars: ['MS_CLIENT_SECRET'] }),
      env,
      { pluginId: PLUGIN_ID, fetcher: hostFetcher() },
    );
    expect(response.status).toBe(200);
    expect(env.TENANTS.store.get(`tenant:${CMS}`)).not.toContain('operator-secret');

    const config = await handleTenantConfig(
      new Request('https://plugin.example.com/__plugin/tenants/config', { headers: { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET } }),
      env,
      { tenantVars: ['MS_CLIENT_SECRET'] },
    );
    expect(await config.json()).toEqual({ ok: true, tenant: CMS, vars: { MS_CLIENT_SECRET: '' }, configured: [] });
    // The plugin itself still works with its own setting for this tenant.
    const tenant = (await tenantById(env, CMS))!;
    expect(tenantClientEnv(env, tenant).MS_CLIENT_SECRET).toBe('operator-secret');
  });

  it('refuses a new origin when no allowlist is set, without calling it', async () => {
    const env = { TENANTS: fakeKv() };
    const fetcher = hostFetcher();
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      env,
      { pluginId: PLUGIN_ID, fetcher },
    );
    expect(response.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await tenantById(env, CMS)).toBeNull();
  });

  it('stores nothing when the claimed origin has no matching ticket', async () => {
    const env = { TENANTS: fakeKv(), TENANT_ENROLL_ORIGINS: CMS };
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: 'c'.repeat(64) }),
      env,
      { pluginId: PLUGIN_ID, fetcher: hostFetcher() },
    );

    expect(response.status).toBe(403);
    expect(await tenantById(env, CMS)).toBeNull();
  });

  it('never calls a private, loopback, or non-HTTPS origin', async () => {
    const env = { TENANTS: fakeKv() };
    const fetcher = hostFetcher();
    for (const tenant of [
      'http://169.254.169.254',
      'https://10.0.0.5',
      'https://foo.internal',
      'ftp://cms.example.com',
      'https://[::1]',
    ]) {
      const response = await handleTenantEnroll(
        enrollRequest({ tenant, plugin_id: PLUGIN_ID, ticket: TICKET }),
        env,
        { pluginId: PLUGIN_ID, fetcher },
      );
      expect(response.status, tenant).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects a claim response that repoints cms_url at another origin', async () => {
    const env = { TENANTS: fakeKv(), TENANT_ENROLL_ORIGINS: CMS };
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      env,
      { pluginId: PLUGIN_ID, fetcher: hostFetcher({ cms_url: 'https://attacker.example.com' }) },
    );

    expect(response.status).toBe(403);
    expect(await tenantById(env, CMS)).toBeNull();
  });

  it('rejects a plugin id that is not ours before making any callback', async () => {
    const fetcher = hostFetcher();
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: 'other', ticket: TICKET }),
      { TENANTS: fakeKv() },
      { pluginId: PLUGIN_ID, fetcher },
    );

    expect(response.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('honours an origin allowlist', async () => {
    const fetcher = hostFetcher();
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      { TENANTS: fakeKv(), TENANT_ENROLL_ORIGINS: 'https://other.example.com' },
      { pluginId: PLUGIN_ID, fetcher },
    );

    expect(response.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rotates an existing tenant while preserving operator-managed fields', async () => {
    const env = {
      TENANTS: fakeKv({
        [`tenant:${CMS}`]: {
          secret: 'old-secret',
          signKey: 'stable-sign-key',
          publicBaseUrl: 'https://rsvp.example.com',
          vars: { EMAIL_FROM: 'events@example.com', GITHUB_APP_ID: 'tenant-specific-id' },
        },
      }),
      GITHUB_APP_ID: 'deployment-id',
      GITHUB_APP_SLUG: 'theme-editor',
    };
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      env,
      {
        pluginId: PLUGIN_ID,
        fetcher: hostFetcher(),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ rotated: true });
    const tenant = await tenantById(env, CMS);
    expect(tenant?.secret).toBe(SECRET);
    expect(tenant?.signKey).toBe('stable-sign-key');
    expect(tenant?.publicBaseUrl).toBe('https://rsvp.example.com');
    expect(tenant?.vars.EMAIL_FROM).toBe('events@example.com');
    expect(tenant?.vars.GITHUB_APP_ID).toBe('tenant-specific-id');
    expect(tenant?.vars.GITHUB_APP_SLUG).toBeUndefined();
  });

  it('refuses new tenants past the configured cap', async () => {
    const env = { TENANTS: fakeKv({ 'tenant:https://a.example.com': { secret: 'x' } }), TENANT_ENROLL_ORIGINS: CMS };
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      env,
      { pluginId: PLUGIN_ID, fetcher: hostFetcher(), maxTenants: 1 },
    );

    expect(response.status).toBe(409);
    expect(await tenantById(env, CMS)).toBeNull();
  });

  it('refuses an oversized body without calling the host', async () => {
    const fetcher = hostFetcher();
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET, pad: 'x'.repeat(8192) }),
      { TENANTS: fakeKv() },
      { pluginId: PLUGIN_ID, fetcher },
    );

    expect(response.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses enrollment entirely without a TENANTS binding', async () => {
    const response = await handleTenantEnroll(
      enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: TICKET }),
      {},
      { pluginId: PLUGIN_ID, fetcher: hostFetcher() },
    );
    expect(response.status).toBe(501);
  });

  it('throttles the unauthenticated leg', async () => {
    const env = { TENANTS: fakeKv() };
    let last: Response | undefined;
    for (let i = 0; i < 40; i++) {
      last = await handleTenantEnroll(
        enrollRequest({ tenant: CMS, plugin_id: PLUGIN_ID, ticket: 'c'.repeat(64) }),
        env,
        { pluginId: PLUGIN_ID, fetcher: hostFetcher() },
      );
    }
    expect(last?.status).toBe(429);
  });
});

describe('handleTenantRevoke', () => {
  const revokeRequest = (headers: Record<string, string>) => new Request(
    'https://plugin.example.com/__plugin/tenants/revoke',
    { method: 'POST', headers },
  );

  it('deletes only the authenticated tenant', async () => {
    const kv = fakeKv({
      [`tenant:${CMS}`]: { secret: SECRET },
      'tenant:https://other.example.com': { secret: 'other-secret' },
    });
    const env = { TENANTS: kv };

    const response = await handleTenantRevoke(
      revokeRequest({ 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }),
      env,
    );

    expect(response.status).toBe(200);
    expect(await tenantById(env, CMS)).toBeNull();
    expect(await tenantById(env, 'https://other.example.com')).not.toBeNull();
  });

  it('rejects a wrong secret', async () => {
    const env = { TENANTS: fakeKv({ [`tenant:${CMS}`]: { secret: SECRET } }) };
    const response = await handleTenantRevoke(
      revokeRequest({ 'x-cms-tenant': CMS, 'x-plugin-secret': 'nope' }),
      env,
    );

    expect(response.status).toBe(403);
    expect(await tenantById(env, CMS)).not.toBeNull();
  });

  it('refuses to revoke the env-fallback tenant', async () => {
    const env = { TENANTS: fakeKv(), CMS_URL: CMS, PLUGIN_SECRET: SECRET };
    const response = await handleTenantRevoke(
      revokeRequest({ 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }),
      env,
    );
    expect(response.status).toBe(409);
  });
});

describe('handleTenantConfig', () => {
  const configRequest = (
    method: string,
    headers: Record<string, string>,
    body?: unknown,
  ) => new Request('https://plugin.example.com/__plugin/tenants/config', {
    method,
    headers: {
      ...headers,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  it('says which declared variables are set, never their values', async () => {
    const env = {
      TENANTS: fakeKv({
        [`tenant:${CMS}`]: {
          secret: SECRET,
          vars: { GITHUB_APP_ID: '123', GITHUB_TOKEN: 'hidden-legacy-var' },
        },
      }),
    };

    const response = await handleTenantConfig(
      configRequest('GET', { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }),
      env,
      { tenantVars: ['GITHUB_APP_ID', 'GITHUB_APP_SECRET'] },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      tenant: CMS,
      vars: { GITHUB_APP_ID: '', GITHUB_APP_SECRET: '' },
      configured: ['GITHUB_APP_ID'],
    });
  });

  it('updates declared variables, clears named ones, and preserves others', async () => {
    const kv = fakeKv({
      [`tenant:${CMS}`]: {
        secret: SECRET,
        signKey: 'stable-sign-key',
        vars: { GITHUB_APP_ID: 'old-id', GITHUB_TOKEN: 'keep-me', GITHUB_APP_SECRET: 'old-secret' },
      },
    });

    const response = await handleTenantConfig(
      configRequest(
        'PUT',
        { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET },
        { vars: { GITHUB_APP_ID: 'new-id' }, clear: ['GITHUB_APP_SECRET'] },
      ),
      { TENANTS: kv },
      { tenantVars: ['GITHUB_APP_ID', 'GITHUB_APP_SECRET'] },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      tenant: CMS,
      vars: { GITHUB_APP_ID: '', GITHUB_APP_SECRET: '' },
      configured: ['GITHUB_APP_ID'],
    });
    const stored = JSON.parse(kv.store.get(`tenant:${CMS}`) ?? '{}') as TenantConfig;
    expect(stored).toMatchObject({
      secret: SECRET,
      signKey: 'stable-sign-key',
      vars: { GITHUB_APP_ID: 'new-id', GITHUB_TOKEN: 'keep-me' },
    });
    expect(stored.vars?.GITHUB_APP_SECRET).toBeUndefined();
  });

  it('keeps stored values when a form that could not show them submits blanks', async () => {
    const kv = fakeKv({ [`tenant:${CMS}`]: { secret: SECRET, vars: { GITHUB_APP_SECRET: 'old-secret' } } });
    for (const vars of [{ GITHUB_APP_SECRET: null }, { GITHUB_APP_SECRET: '' }]) {
      const response = await handleTenantConfig(
        configRequest('PUT', { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }, { vars }),
        { TENANTS: kv },
        { tenantVars: ['GITHUB_APP_SECRET'] },
      );
      expect(response.status).toBe(200);
    }
    expect(JSON.parse(kv.store.get(`tenant:${CMS}`)!).vars).toEqual({ GITHUB_APP_SECRET: 'old-secret' });

    const undeclared = await handleTenantConfig(
      configRequest('PUT', { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }, { vars: {}, clear: ['SIGN_KEY'] }),
      { TENANTS: kv },
      { tenantVars: ['GITHUB_APP_SECRET'] },
    );
    expect(undeclared.status).toBe(400);
  });

  it('rejects an undeclared variable and a wrong tenant secret', async () => {
    const env = { TENANTS: fakeKv({ [`tenant:${CMS}`]: { secret: SECRET } }) };
    const undeclared = await handleTenantConfig(
      configRequest('PUT', { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }, { vars: { GITHUB_TOKEN: 'x' } }),
      env,
      { tenantVars: ['GITHUB_APP_ID'] },
    );
    expect(undeclared.status).toBe(400);

    const wrongSecret = await handleTenantConfig(
      configRequest('GET', { 'x-cms-tenant': CMS, 'x-plugin-secret': 'wrong' }),
      env,
      { tenantVars: ['GITHUB_APP_ID'] },
    );
    expect(wrongSecret.status).toBe(403);
  });

  it('refuses configuration for the legacy env fallback', async () => {
    const response = await handleTenantConfig(
      configRequest('GET', { 'x-cms-tenant': CMS, 'x-plugin-secret': SECRET }),
      { CMS_URL: CMS, PLUGIN_SECRET: SECRET },
      { tenantVars: ['GITHUB_APP_ID'] },
    );
    expect(response.status).toBe(501);
  });
});
