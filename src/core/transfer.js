'use strict';

/*
 * Copy content between two SitecoreAI cloud environments (for example dev -> QA) with Sitecore's
 * Content Transfer API and Item Transfer API, the official replacement for Package Designer.
 *
 * DevSync's part is everything the raw APIs leave to you: it works out what the selected items
 * need (templates, renderings, datasources, media, parent folders, which must exist in the target
 * with the same IDs), runs the export, streams every chunk across unmodified, imports it, waits,
 * reports, and cleans up on both sides.
 *
 *   source  POST   /sitecore/api/content/transfer/v1/transfers                       create the export
 *   source  GET    …/transfers/{id}/status                                           until Completed
 *   source  GET    …/transfers/{id}/chunksets/{set}/chunks/{n}                       download (IsMedia header)
 *   target  PUT    …/transfers/{id}/chunksets/{set}/chunks/{n}?isMedia=…             upload, bytes unchanged
 *   target  POST   …/transfers/{id}/chunksets/{set}/complete                         -> .raif file name
 *   source  DELETE …/transfers/{id}                                                  clean up
 *   target  POST   /sitecore/shell/api/v3/ItemsTransfer/transfers/databases/master/sources?blobName=…
 *   target  GET    …/ItemsTransfer/transfers/{transferId}                            until Finished
 *   target  DELETE …/ItemsTransfer/sources/blobs/{blobName}                          clean up
 *
 * Merge strategy: items DevSync only creates when missing (templates, renderings, parent folders)
 * use KeepExistingItem; selected content uses OverrideExistingItem. OverrideExistingTree, the only
 * strategy that deletes in the target, is never used.
 */
const { randomUUID } = require('crypto');
const { CancelledError, throwIfAborted } = require('./util');

const CT = '/sitecore/api/content/transfer/v1';
const IT = '/sitecore/shell/api/v3/ItemsTransfer';

class TransferAuthError extends Error {
  constructor(label, status) {
    super(
      `The ${label} environment refused the Content Transfer API (HTTP ${status}). It needs an automation client from an Organization Admin or Owner: in SitecoreAI Deploy open Credentials > Environment > Create credentials > Automation for that environment, then enter its client ID and secret in DevSync's connection settings.`,
    );
    this.code = 'TRANSFER_AUTH';
  }
}

class TransferApi {
  constructor({ host, tokenProvider, label, fetchImpl = fetch, signal = null, timeoutMs = 120000 }) {
    if (!host) throw new Error(`No host for the ${label} environment.`);
    this.base = (/^https?:\/\//i.test(host) ? host : `https://${host}`).replace(/\/+$/, '');
    this.tokenProvider = tokenProvider;
    this.label = label;
    this.fetch = fetchImpl;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }

  async raw(method, path, { body, headers = {}, ok = [200, 201, 202, 204], allow = [] } = {}) {
    for (let attempt = 0; ; attempt++) {
      throwIfAborted(this.signal);
      const token = await this.tokenProvider.getToken(attempt > 0);
      const timer = new AbortController();
      const t = setTimeout(() => timer.abort(), this.timeoutMs);
      const onAbort = () => timer.abort();
      if (this.signal) this.signal.addEventListener('abort', onAbort, { once: true });
      let res;
      try {
        res = await this.fetch(this.base + path, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...headers },
          body,
          signal: timer.signal,
        });
      } catch (e) {
        if (this.signal && this.signal.aborted) throw new CancelledError();
        if (timer.signal.aborted)
          throw new Error(
            `The ${this.label} environment did not answer within ${Math.round(this.timeoutMs / 1000)}s (${method} ${path}).`,
          );
        throw new Error(
          `Can't reach the ${this.label} environment (${this.base}): ${(e.cause && e.cause.code) || e.message}`,
        );
      } finally {
        clearTimeout(t);
        if (this.signal) this.signal.removeEventListener('abort', onAbort);
      }
      // A 401/403 can be an expired token: get a fresh one once, then explain the permission.
      if ((res.status === 401 || res.status === 403) && attempt === 0) continue;
      if (res.status === 401 || res.status === 403) throw new TransferAuthError(this.label, res.status);
      if (ok.includes(res.status) || allow.includes(res.status)) return res;
      const text = await res.text().catch(() => '');
      throw new Error(
        `The ${this.label} environment returned HTTP ${res.status} for ${method} ${path.split('?')[0]}: ${text.slice(0, 300) || res.statusText}`,
      );
    }
  }

  async json(method, path, opts = {}) {
    const res = await this.raw(method, path, {
      ...opts,
      headers: { Accept: 'application/json', ...(opts.headers || {}) },
    });
    const text = await res.text();
    try {
      return { res, data: text ? JSON.parse(text) : {} };
    } catch {
      return { res, data: {} };
    }
  }

  // ---- Content Transfer API ----
  createTransfer(transferId, trees, database = 'master') {
    return this.json('POST', `${CT}/transfers`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ TransferId: transferId, Configuration: { Database: database, DataTrees: trees } }),
    });
  }
  async status(transferId) {
    return (await this.json('GET', `${CT}/transfers/${transferId}/status`)).data;
  }
  async getChunk(transferId, setId, chunkId) {
    const res = await this.raw('GET', `${CT}/transfers/${transferId}/chunksets/${setId}/chunks/${chunkId}`, {
      allow: [400],
    });
    // 400: the chunk has no processed items. Nothing to carry over.
    if (res.status === 400) return { empty: true };
    const cd = res.headers.get('content-disposition') || '';
    const param = (n) => {
      const m = new RegExp(`${n}\\s*=\\s*"?([^";]+)"?`, 'i').exec(cd);
      return m ? m[1].trim() : null;
    };
    const bytes = Buffer.from(await res.arrayBuffer());
    return {
      bytes,
      isMedia: /^true$/i.test(param('IsMedia') || 'false'),
      processed: Number(param('ItemsProcessed')) || 0,
      skipped: Number(param('ItemsSkipped')) || 0,
    };
  }
  putChunk(transferId, setId, chunkId, bytes, isMedia) {
    return this.raw(
      'PUT',
      `${CT}/transfers/${transferId}/chunksets/${setId}/chunks/${chunkId}?isMedia=${isMedia ? 'true' : 'false'}`,
      {
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
      },
    );
  }
  async completeChunkSet(transferId, setId) {
    const { data } = await this.json('POST', `${CT}/transfers/${transferId}/chunksets/${setId}/complete`);
    const name = data.ContentTransferFileName || data.contentTransferFileName;
    if (!name)
      throw new Error(`The ${this.label} environment did not return a transfer file name for chunk set ${setId}.`);
    return name;
  }
  deleteTransfer(transferId) {
    return this.raw('DELETE', `${CT}/transfers/${transferId}`, { allow: [404] });
  }

  // ---- Item Transfer API ----
  async consume(database, blobName) {
    const { res, data } = await this.json(
      'POST',
      `${IT}/transfers/databases/${encodeURIComponent(database)}/sources?blobName=${encodeURIComponent(blobName)}`,
    );
    const loc = res.headers.get('location') || '';
    const id = loc.split('?')[0].split('/').filter(Boolean).pop() || data.Id || data.id;
    if (!id) throw new Error(`The ${this.label} environment did not return an import ID for ${blobName}.`);
    return id;
  }
  async itemTransfer(id) {
    return (await this.json('GET', `${IT}/transfers/${encodeURIComponent(id)}`)).data;
  }
  retry(database, sourceName) {
    return this.raw(
      'PUT',
      `${IT}/transfers/databases/${encodeURIComponent(database)}/sources/${encodeURIComponent(sourceName)}`,
    );
  }
  deleteBlob(blobName) {
    return this.raw('DELETE', `${IT}/sources/blobs/${encodeURIComponent(blobName)}`, { allow: [404] });
  }
}

const pick = (o, ...keys) => {
  for (const k of keys) if (o && o[k] != null) return o[k];
  return undefined;
};

/**
 * Turn a DevSync plan into Content Transfer data trees. The API has SingleItem and
 * ItemAndDescendants only, so ItemAndChildren becomes the item plus each child.
 */
async function planToTrees(planned, { client } = {}) {
  const trees = [];
  for (const inc of planned.plan.includes) {
    const MergeStrategy = inc.allowedPushOperations === 'CreateOnly' ? 'KeepExistingItem' : 'OverrideExistingItem';
    if (inc.scope === 'ItemAndChildren') {
      trees.push({ ItemPath: inc.path, Scope: 'SingleItem', MergeStrategy });
      if (client) {
        const node = await client.getItemWithChildren({ path: inc.path });
        for (const ch of (node && node.children) || [])
          trees.push({ ItemPath: ch.path, Scope: 'SingleItem', MergeStrategy });
      }
    } else {
      trees.push({
        ItemPath: inc.path,
        Scope:
          inc.scope === 'ItemAndDescendants' || inc.scope === 'DescendantsOnly' ? 'ItemAndDescendants' : 'SingleItem',
        MergeStrategy,
      });
    }
  }
  return trees;
}

/** Run promise-returning jobs with at most `n` at once, in order of start. */
async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      await fn(items[k], k);
    }
  });
  await Promise.all(workers);
}

/**
 * Copy `trees` from source to target. Returns { transferId, files, items, transferred, validationErrors }.
 * onEvent receives the same 'step' and 'log' events as a local sync:
 *   pull = export in the source, check = upload to the target, push = import in the target.
 */
async function copyBetweenEnvironments({
  source,
  target,
  trees,
  database = 'master',
  signal = null,
  onEvent = () => {},
  pollMs = 3000,
  maxWaitMs = 60 * 60 * 1000,
  concurrency = 3,
  sleep,
}) {
  if (!trees.length) throw new Error('Nothing to copy.');
  if (source.base === target.base) throw new Error('The source and target are the same environment.');
  source.signal = signal;
  target.signal = signal;
  const wait =
    sleep ||
    ((ms) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        if (signal)
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              reject(new CancelledError());
            },
            { once: true },
          );
      }));
  const log = (message, level = 'info') => onEvent({ type: 'log', level, message, at: new Date().toISOString() });
  const step = (id, status, detail) => onEvent({ type: 'step', id, status, detail });
  const transferId = randomUUID();

  // 1. Export in the source.
  step('pull', 'running', 'exporting');
  log(`Starting the export in ${source.base} (${trees.length} tree(s), transfer ${transferId}).`);
  await source.createTransfer(transferId, trees, database);
  const files = [];
  let exported = 0;
  try {
    let st;
    for (const started = Date.now(); ;) {
      st = await source.status(transferId);
      const state = String(pick(st, 'State', 'state') || '');
      if (/^completed$/i.test(state)) break;
      if (/^(failed|notfound)$/i.test(state))
        throw new Error(
          `The export in the source environment ${state === 'NotFound' ? 'was not found' : 'failed'}. Try again; if it repeats, check the source environment's logs.`,
        );
      if (Date.now() - started > maxWaitMs)
        throw new Error(`The export did not finish within ${Math.round(maxWaitMs / 60000)} minutes.`);
      await wait(pollMs);
    }
    const sets = pick(st, 'ChunkSetsMetadata', 'chunkSetsMetadata') || [];
    exported = sets.reduce((a, s) => a + (Number(pick(s, 'TotalItemCount', 'totalItemCount')) || 0), 0);
    step('pull', 'done', `${exported} item(s) exported`);
    log(`Export finished: ${exported} item(s) in ${sets.length} chunk set(s).`);

    // 2. Stream every chunk to the target unchanged, then close each chunk set.
    step('check', 'running', 'uploading');
    const totalChunks = sets.reduce((a, s) => a + (Number(pick(s, 'ChunkCount', 'chunkCount')) || 0), 0);
    let done = 0;
    let skippedItems = 0;
    for (const s of sets) {
      const setId = pick(s, 'ChunkSetId', 'chunkSetId');
      const count = Number(pick(s, 'ChunkCount', 'chunkCount')) || 0;
      await pool([...Array(count).keys()], concurrency, async (n) => {
        const chunk = await source.getChunk(transferId, setId, n);
        if (!chunk.empty) {
          await target.putChunk(transferId, setId, n, chunk.bytes, chunk.isMedia);
          skippedItems += chunk.skipped;
        }
        done++;
        step('check', 'running', `chunk ${done}/${totalChunks}`);
      });
      files.push(await target.completeChunkSet(transferId, setId));
    }
    if (skippedItems)
      log(`${skippedItems} item(s) were skipped by the export (they failed or were filtered in the source).`, 'warn');
    step('check', 'done', `${totalChunks} chunk(s) uploaded`);
  } finally {
    // The export holds resources in the source until it's deleted.
    await source.deleteTransfer(transferId).catch((e) => {
      if (!(signal && signal.aborted)) log(`Could not clean up the export in the source (${e.message}).`, 'warn');
    });
  }

  // 3. Import in the target.
  step('push', 'running', 'importing');
  let items = 0;
  let transferred = 0;
  const validationErrors = [];
  for (const file of files) {
    let id = await target.consume(database, file);
    log(`Importing ${file} into ${target.base} (${database}).`);
    for (let retried = false, started = Date.now(); ;) {
      const t = await target.itemTransfer(id);
      const state = String(pick(t, 'TransferState', 'transferState') || '');
      const total = Number(pick(t, 'TotalItemsCount', 'totalItemsCount')) || 0;
      const moved = Number(pick(t, 'TransferredItemsCount', 'transferredItemsCount')) || 0;
      if (total) step('push', 'running', `${moved}/${total} item(s)`);
      if (/^finished$/i.test(state)) {
        items += total;
        transferred += moved;
        for (const v of pick(t, 'ValidationErrors', 'validationErrors') || []) validationErrors.push(String(v));
        break;
      }
      if (/^(failed|discarded)$/i.test(state)) {
        const errs = (pick(t, 'ValidationErrors', 'validationErrors') || []).map(String);
        if (!retried && /^failed$/i.test(state)) {
          retried = true;
          log(`The import of ${file} failed${errs.length ? ` (${errs[0]})` : ''}. Retrying once.`, 'warn');
          const r = await target.retry(database, pick(t, 'SourceName', 'sourceName') || file);
          const loc = r.headers && r.headers.get('location');
          if (loc) id = loc.split('?')[0].split('/').filter(Boolean).pop();
          continue;
        }
        throw new Error(
          `The import into the target environment failed${errs.length ? `: ${errs.slice(0, 3).join('; ')}` : '.'}`,
        );
      }
      if (Date.now() - started > maxWaitMs)
        throw new Error(
          `The import did not finish within ${Math.round(maxWaitMs / 60000)} minutes. It may still finish in the background.`,
        );
      await wait(pollMs);
    }
    await target.deleteBlob(file).catch((e) => log(`Could not clean up ${file} in the target (${e.message}).`, 'warn'));
  }
  step('push', 'done', `${transferred} item(s) imported`);
  log(`Import finished: ${transferred} of ${items} item(s) written to the target.`);
  return { transferId, files, exported, items, transferred, validationErrors };
}

module.exports = { TransferApi, TransferAuthError, planToTrees, copyBetweenEnvironments };
