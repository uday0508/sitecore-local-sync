'use strict';

const { bracedId, normId, NULL_ID, pLimit, CancelledError, throwIfAborted } = require('./util');

const DEFAULT_TIMEOUT_MS = Number(process.env.DEVSYNC_API_TIMEOUT_MS) || 60000;

const ITEM_FIELDS = 'itemId name path template { name templateId }';

/**
 * Read-only client for the SitecoreAI Authoring and Management GraphQL API:
 *   https://<cm-host>/sitecore/api/authoring/graphql/v1/
 * DevSync only reads from the cloud. Mutations are refused here as a hard safety rule.
 */
class AuthoringClient {
  constructor({
    host,
    tokenProvider,
    fetchImpl = fetch,
    database = 'master',
    log = () => {},
    allowWrite = false,
    signal = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    concurrency = 4,
  }) {
    if (!host) throw new Error('CM host is required.');
    const base = /^https?:\/\//i.test(host) ? host : `https://${host}`;
    // Writes are only ever allowed against a local CM. Cloud clients are strictly read-only.
    if (allowWrite && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|[^/]*\.localhost)(:\d+)?(\/|$)/i.test(base)) {
      throw new Error('Refusing write access to a non-local CM.');
    }
    this.allowWrite = allowWrite;
    this.endpoint = `${base.replace(/\/+$/, '')}/sitecore/api/authoring/graphql/v1/`;
    this.tokenProvider = tokenProvider;
    this.fetch = fetchImpl;
    this.database = database;
    this.log = log;
    this.supportsHasChildren = true;
    this.signal = signal; // set per run by the caller; checked before and during every request
    this.timeoutMs = timeoutMs;
    this.concurrency = concurrency;
  }

  async query(query, variables = {}, attempt = 0) {
    if (/^\s*mutation\b/i.test(query) && !this.allowWrite)
      throw new Error('DevSync is read-only against cloud environments: mutations are blocked.');
    throwIfAborted(this.signal);
    const token = await this.tokenProvider.getToken(attempt > 0);
    throwIfAborted(this.signal);
    const timer = new AbortController();
    const t = setTimeout(() => timer.abort(), this.timeoutMs);
    const onAbort = () => timer.abort();
    if (this.signal) this.signal.addEventListener('abort', onAbort, { once: true });
    let res, text;
    try {
      res = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ query, variables }),
        signal: timer.signal,
      });
      text = await res.text();
    } catch (e) {
      if (this.signal && this.signal.aborted) throw new CancelledError();
      if (timer.signal.aborted) {
        if (attempt < 1) {
          this.log(`API request timed out after ${Math.round(this.timeoutMs / 1000)}s, retrying once`);
          return this.query(query, variables, attempt + 1);
        }
        throw new Error(
          `${new URL(this.endpoint).host} did not answer within ${Math.round(this.timeoutMs / 1000)} seconds. The environment may be overloaded or unreachable. Try again.`,
        );
      }
      throw new Error(
        `Can't reach ${new URL(this.endpoint).host}. Check your internet connection or VPN, and that the environment is running. (${e.cause?.code || e.message})`,
      );
    } finally {
      clearTimeout(t);
      if (this.signal) this.signal.removeEventListener('abort', onAbort);
    }
    if (res.status === 401 && attempt === 0) return this.query(query, variables, 1);
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      const wait = 500 * 2 ** attempt;
      this.log(`API returned ${res.status}, retrying in ${wait}ms`);
      await sleep(wait, this.signal);
      return this.query(query, variables, attempt + 1);
    }
    if (res.status === 404) {
      const local = /\/\/([^/]*\.)?localhost(:\d+)?\//i.test(this.endpoint) || /\/\/127\.0\.0\.1/.test(this.endpoint);
      throw new Error(
        local
          ? `The local CM isn't serving the Authoring API yet (404 at ${new URL(this.endpoint).host}). It's probably still starting, or its container is unhealthy.`
          : `No Authoring API found at ${this.endpoint} (404). Check that this endpoint is a SitecoreAI CM environment host (xmc-....sitecorecloud.io).`,
      );
    }
    if (res.status === 403)
      throw new Error('Access denied (403). Your login or automation client has no access to this environment.');
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Authoring API returned non-JSON (${res.status}): ${text.slice(0, 200) || 'empty response'}`);
    }
    if (!res.ok && !json.data) throw new Error(`Authoring API error ${res.status}: ${text.slice(0, 300)}`);
    if (json.errors && json.errors.length && !json.data) {
      const err = new Error(json.errors.map((e) => e.message).join('; '));
      err.graphqlErrors = json.errors;
      throw err;
    }
    return json.data;
  }

  /**
   * The sites in this environment. The Authoring API's "sites" query only answers for
   * Organization Admins/Owners; for everyone else it comes back empty or refused. Then the sites
   * are found in the content tree instead, which shows each user what they may read:
   * /sitecore/content/<tenant>/<site> (SXA), tenant folders one level deeper, or plain site roots.
   */
  async listSites() {
    let sites = [];
    try {
      const data = await this.query('query { sites { name rootPath rootItem { itemId } } }');
      sites = (data.sites || []).map((s) => ({
        name: s.name,
        rootPath: s.rootPath,
        rootId: normId(s.rootItem && s.rootItem.itemId),
      }));
    } catch (e) {
      // Only a refusal of the "sites" query itself (a GraphQL error or 403) means "not allowed to
      // list sites": everything else (wrong host, network, expired login) is a real problem.
      if (!e.graphqlErrors && !/\(403\)/.test(e.message)) throw e;
      sites = [];
    }
    if (sites.length) return sites;
    return this.sitesFromTree();
  }

  async sitesFromTree() {
    const TENANT = /tenant/i;
    const FOLDER = /folder/i;
    const SITE = /site/i;
    const found = [];
    const add = (n) => {
      if (!found.some((f) => f.rootId === n.id))
        found.push({ name: n.name, rootPath: n.path, rootId: normId(n.id), fromTree: true });
    };
    const children = async (path) => {
      try {
        const n = await this.getItemWithChildren({ path });
        return (n && n.children) || [];
      } catch {
        return [];
      }
    };
    const top = await children('/sitecore/content');
    for (const a of top) {
      const t = a.template || '';
      if (SITE.test(t) && !TENANT.test(t) && !FOLDER.test(t)) {
        add(a);
        continue;
      }
      if (!TENANT.test(t) && !FOLDER.test(t)) continue; // a plain item, not a tenant: not a site container
      for (const b of await children(a.path)) {
        const tb = b.template || '';
        if (SITE.test(tb) && !FOLDER.test(tb) && !TENANT.test(tb)) add(b);
        else if (TENANT.test(tb) || FOLDER.test(tb)) {
          for (const c of await children(b.path)) {
            const tc = c.template || '';
            if (SITE.test(tc) && !FOLDER.test(tc) && !TENANT.test(tc)) add(c);
          }
        }
      }
    }
    return found;
  }

  _nodeFields() {
    return `itemId name path ${this.supportsHasChildren ? 'hasChildren' : ''} template { name templateId }
      updated: field(name: "__Updated") { value }`;
  }

  /** One item plus its direct children, for the tree picker. */
  async getItemWithChildren({ path, id, language = 'en' }) {
    const where = id ? `itemId: ${JSON.stringify(bracedId(id))}` : `path: ${JSON.stringify(path)}`;
    const q = `query { item(where: { database: ${JSON.stringify(this.database)}, ${where}, language: ${JSON.stringify(language)} }) {
      ${this._nodeFields()}
      children { nodes { ${this._nodeFields()} } }
    } }`;
    try {
      const data = await this.query(q);
      return data.item ? shapeItem(data.item, true) : null;
    } catch (e) {
      if (this.supportsHasChildren && /hasChildren/i.test(e.message)) {
        this.supportsHasChildren = false; // Older schema: fall back and let the UI treat nodes as expandable.
        return this.getItemWithChildren({ path, id, language });
      }
      throw e;
    }
  }

  /**
   * Resolve many IDs to { id, name, path, template, templateId }. Unknown IDs map to null.
   * Batches run in parallel. A null inside a successful batch means "not an item" (most GUIDs in
   * field values are rendering uids, datasource queries etc.), so it is NOT retried. Only when the
   * API rejects a whole batch are its IDs retried one by one. `thorough` adds the slower
   * language/index fallbacks, used only for the few templates the CLI reports missing.
   */
  async resolveIds(ids, { batchSize = 25, thorough = false, onProgress = null } = {}) {
    const list = [...new Set([...ids].map(normId))].filter((x) => x.length === 32 && x !== NULL_ID);
    const out = new Map();
    const shape = (it) =>
      it
        ? {
            id: normId(it.itemId),
            name: it.name,
            path: it.path,
            template: it.template && it.template.name,
            templateId: normId(it.template && it.template.templateId),
          }
        : null;
    const one = (id) =>
      `item(where: { database: ${JSON.stringify(this.database)}, itemId: ${JSON.stringify(bracedId(id))} }) { ${ITEM_FIELDS} }`;
    const chunks = [];
    for (let i = 0; i < list.length; i += batchSize) chunks.push(list.slice(i, i + batchSize));
    const limit = pLimit(this.concurrency);
    let done = 0;
    await Promise.all(
      chunks.map((chunk) =>
        limit(async () => {
          throwIfAborted(this.signal);
          let data = null;
          let rejected = false;
          try {
            data = await this.query(`query {\n${chunk.map((id, j) => `i${j}: ${one(id)}`).join('\n')}\n}`);
          } catch (e) {
            if (!e.graphqlErrors) throw e;
            rejected = true;
          }
          for (let j = 0; j < chunk.length; j++) {
            let hit = data && data[`i${j}`];
            if (!hit && rejected) {
              try {
                const d = await this.query(`query { x: ${one(chunk[j])} }`);
                hit = d && d.x;
              } catch (e) {
                if (!e.graphqlErrors) throw e;
              }
            }
            if (!hit && thorough) hit = await this.resolveOne(chunk[j]);
            out.set(chunk[j], shape(hit));
          }
          done += chunk.length;
          if (onProgress) onProgress(done, list.length);
        }),
      ),
    );
    return out;
  }

  async resolveOne(id) {
    const attempts = [
      `item(where: { database: ${JSON.stringify(this.database)}, itemId: ${JSON.stringify(bracedId(id))}, language: "en" }) { ${ITEM_FIELDS} }`,
    ];
    for (const a of attempts) {
      try {
        const d = await this.query(`query { x: ${a} }`);
        if (d && d.x) return d.x;
      } catch (e) {
        if (!e.graphqlErrors) throw e;
      }
    }
    try {
      const d = await this.query(
        `query { search(query: { index: "sitecore_master_index", searchStatement: { criteria: [ { operator: MUST, field: "_group", value: ${JSON.stringify(normId(id))} } ] } }) { results { innerItem { ${ITEM_FIELDS} } } } }`,
      );
      const r =
        d &&
        d.search &&
        d.search.results &&
        d.search.results.find((x) => x.innerItem && normId(x.innerItem.itemId) === normId(id));
      if (r) return r.innerItem;
    } catch (e) {
      if (!e.graphqlErrors) throw e;
    }
    return null;
  }

  /** Resolve item paths to { id, path, templateId }, batched, with a one-by-one retry if a batch is rejected. */
  async resolvePaths(paths, { batchSize = 25 } = {}) {
    const list = [...new Set(paths)];
    const out = new Map();
    const shape = (it) =>
      it ? { id: normId(it.itemId), path: it.path, templateId: normId(it.template && it.template.templateId) } : null;
    const q = (p) =>
      `item(where: { database: ${JSON.stringify(this.database)}, path: ${JSON.stringify(p)} }) { itemId path template { templateId } }`;
    const chunks = [];
    for (let i = 0; i < list.length; i += batchSize) chunks.push(list.slice(i, i + batchSize));
    const limit = pLimit(this.concurrency);
    await Promise.all(
      chunks.map((chunk) =>
        limit(async () => {
          throwIfAborted(this.signal);
          let data = null;
          try {
            data = await this.query(`query {\n${chunk.map((p, j) => `p${j}: ${q(p)}`).join('\n')}\n}`);
          } catch (e) {
            if (!e.graphqlErrors) throw e;
          }
          for (let j = 0; j < chunk.length; j++) {
            let hit = data ? data[`p${j}`] : undefined;
            if (hit === undefined) {
              try {
                const d = await this.query(`query { x: ${q(chunk[j])} }`);
                hit = d && d.x;
              } catch (e) {
                if (!e.graphqlErrors) throw e;
                hit = null;
              }
            }
            out.set(chunk[j], shape(hit));
          }
        }),
      ),
    );
    return out;
  }

  /** Local CM only: move an item (and its subtree) to the Recycle Bin, or delete it permanently. */
  async deleteItem(id, { permanently = false } = {}) {
    if (!this.allowWrite) throw new Error('deleteItem is only available on the local CM.');
    const data = await this.query(
      `mutation { deleteItem(input: { itemId: ${JSON.stringify(bracedId(id))}, permanently: ${permanently ? 'true' : 'false'} }) { successful } }`,
    );
    if (!data.deleteItem || !data.deleteItem.successful) throw new Error(`The local CM did not delete item ${id}.`);
    return true;
  }

  /** All field values stored on an item (including standard fields such as __Final Renderings). */
  async getItemFields(id, language = 'en') {
    const q = `query { item(where: { database: ${JSON.stringify(this.database)}, itemId: ${JSON.stringify(bracedId(id))}, language: ${JSON.stringify(language)} }) {
      itemId path template { templateId }
      fields(ownFields: true) { nodes { name value } }
    } }`;
    const data = await this.query(q);
    if (!data.item) return null;
    return {
      id: normId(data.item.itemId),
      path: data.item.path,
      templateId: normId(data.item.template && data.item.template.templateId),
      fields: (data.item.fields && data.item.fields.nodes) || [],
    };
  }

  /**
   * Items under rootId, newest-updated first, using the master index.
   * Calls onPage(results) and stops when onPage returns false.
   */
  /**
   * With `language`, only index documents of that language version are returned. The index keeps
   * one document per language version, so its __Updated is that version's own date.
   */
  async searchUpdatedUnder(rootId, onPage, { pageSize = 100, maxPages = 50, language = null } = {}) {
    throwIfAborted(this.signal);
    const criteria = [`{ operator: MUST, field: "_path", value: ${JSON.stringify(normId(rootId))} }`];
    if (language)
      criteria.push(`{ operator: MUST, field: "_language", value: ${JSON.stringify(String(language).toLowerCase())} }`);
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const q = `query { search(query: {
          index: "sitecore_master_index"
          sort: { field: "__smallupdateddate", direction: DESCENDING }
          paging: { pageSize: ${pageSize}, pageIndex: ${pageIndex} }
          searchStatement: { criteria: [ ${criteria.join(', ')} ] }
        }) { totalCount results { innerItem { itemId path updated: field(name: "__Updated") { value } created: field(name: "__Created") { value } } } } }`;
      const data = await this.query(q);
      const results = ((data.search && data.search.results) || [])
        .map((r) => r.innerItem)
        .filter(Boolean)
        .map((it) => ({
          id: normId(it.itemId),
          path: it.path,
          updated: it.updated && it.updated.value,
          created: it.created && it.created.value,
        }));
      const keepGoing = onPage(results);
      if (keepGoing === false || results.length < pageSize) return;
    }
  }
}

/**
 * Items whose name contains `text`, under `rootId` (the master index). Tries the text as typed,
 * then lower-case, then a full-text match, so "home", "Home" and "home page" all find "Home Page".
 * Returns { items: [{ id, name, path, hasChildren, template, templateId }], more }.
 */
AuthoringClient.prototype.searchItems = async function searchItems({ rootId, text, limit = 50 }) {
  const t = String(text || '').trim();
  if (!t) return { items: [], more: false };
  const tries = [
    ['CONTAINS', t],
    ['CONTAINS', t.toLowerCase()],
    ['SEARCH', t],
  ].filter((x, i, a) => a.findIndex((y) => y[0] === x[0] && y[1] === x[1]) === i);
  for (const [type, value] of tries) {
    const criteria = [`{ operator: MUST, criteriaType: ${type}, field: "_name", value: ${JSON.stringify(value)} }`];
    if (rootId) criteria.push(`{ operator: MUST, field: "_path", value: ${JSON.stringify(normId(rootId))} }`);
    const q = `query { search(query: {
        index: "sitecore_master_index"
        paging: { pageSize: ${limit * 3}, pageIndex: 0 }
        searchStatement: { criteria: [ ${criteria.join(', ')} ] }
      }) { totalCount results { innerItem { itemId name path hasChildren template { name templateId } } } } }`;
    const data = await this.query(q);
    const seen = new Map(); // one row per item, whatever the number of language versions
    for (const r of (data.search && data.search.results) || [])
      if (r && r.innerItem) seen.set(normId(r.innerItem.itemId), shapeItem(r.innerItem, false));
    const items = [...seen.values()].filter((it) => !rootId || normId(it.id) !== normId(rootId));
    if (items.length) {
      items.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
      return {
        items: items.slice(0, limit),
        more: items.length > limit || ((data.search && data.search.totalCount) || 0) > limit * 3,
      };
    }
  }
  return { items: [], more: false };
};

/** Language names defined in the CM (children of /sitecore/system/Languages). */
AuthoringClient.prototype.listLanguages = async function listLanguages() {
  const node = await this.getItemWithChildren({ path: '/sitecore/system/Languages' });
  const names = ((node && node.children) || [])
    .map((c) => c.name)
    .filter((n) => /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(n));
  return names.length ? names : ['en'];
};

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new CancelledError());
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', on);
      resolve();
    }, ms);
    const on = () => {
      clearTimeout(t);
      reject(new CancelledError());
    };
    if (signal) signal.addEventListener('abort', on, { once: true });
  });
}

function shapeItem(it, withChildren) {
  const node = {
    id: normId(it.itemId),
    name: it.name,
    path: it.path,
    hasChildren: it.hasChildren === undefined ? null : !!it.hasChildren,
    template: it.template && it.template.name,
    templateId: normId(it.template && it.template.templateId),
    updated: it.updated && it.updated.value,
  };
  if (withChildren && it.children) node.children = (it.children.nodes || []).map((c) => shapeItem(c, false));
  return node;
}

module.exports = { AuthoringClient };
