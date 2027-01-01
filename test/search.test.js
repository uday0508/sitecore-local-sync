'use strict';

// Item search in the content tree (Authoring GraphQL `search`).

const test = require('node:test');
const assert = require('node:assert/strict');
const { AuthoringClient } = require('../src/core/graphql');
const { G } = require('./helpers');

test('searchItems: name contains, under the site, one row per item; falls back to lower case', async () => {
  const queries = [];
  const hit = (id, name, p) => ({
    innerItem: { itemId: id, name, path: p, hasChildren: false, template: { name: 'Page', templateId: G(50) } },
  });
  const fetchImpl = async (_url, init) => {
    const q = JSON.parse(init.body).query;
    queries.push(q);
    const results = /"Products"/.test(q)
      ? []
      : [
          hit(G(5), 'Products', '/sitecore/content/Acme/Home/Products'),
          hit(G(5), 'Products', '/sitecore/content/Acme/Home/Products'),
          hit(G(6), 'Products Data', '/sitecore/content/Acme/Home/Products/Products Data'),
        ];
    const body = JSON.stringify({ data: { search: { totalCount: results.length, results } } });
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => JSON.parse(body),
      text: async () => body,
    };
  };
  const c = new AuthoringClient({
    host: 'https://cm.example',
    tokenProvider: { getToken: async () => 't' },
    fetchImpl,
  });
  const r = await c.searchItems({ rootId: G(1), text: 'Products' });
  assert.deepEqual(
    r.items.map((i) => i.name),
    ['Products', 'Products Data'],
  );
  assert.equal(queries.length, 2, 'as typed, then lower case');
  assert.match(queries[0], /criteriaType: CONTAINS, field: "_name", value: "Products"/);
  assert.match(queries[0], /operator: MUST, field: "_path"/);
  assert.match(queries[1], /value: "products"/);
});
