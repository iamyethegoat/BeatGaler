'use strict';
const { publicProfileSql } = require('./public-visibility');

// Private accounts still have a username in existing relationships. Never attach
// profile metadata to that fallback, or include it in discovery.
const fields = "u.member_number, p.handle, p.line";
function card(row) {
  const handle = row.handle ?? row.username;
  return { userId: row.id, handle, displayName: handle, line: row.line ?? '', number: row.member_number ?? null };
}

async function loadUserCards(client, ids) {
  const { rows } = await client.query(`SELECT u.id, u.username, ${fields}
    FROM users u LEFT JOIN catalog_public_profiles p ON p.user_id = u.id AND ${publicProfileSql()}
    WHERE u.id = ANY($1::text[])`, [ids]);
  return new Map(rows.map(row => [row.id, card(row)]));
}

async function searchDiscoverable(client, { q, after, limit, excludeIds }) {
  const { rows } = await client.query(`SELECT p.user_id AS id, ${fields}
    FROM catalog_public_profiles p JOIN users u ON u.id = p.user_id WHERE ${publicProfileSql()}
      AND NOT (p.user_id = ANY($1::text[]))
      AND strpos(lower(p.handle), lower($2)) > 0
      AND p.handle COLLATE "C" > $3
    ORDER BY p.handle COLLATE "C" LIMIT $4`, [excludeIds, (q ?? '').replace(/^@/, ''), after ?? '', limit + 1]);
  const cards = rows.slice(0, limit).map(card);
  return { cards, next: rows.length > limit ? cards.at(-1).handle : null };
}

module.exports = { loadUserCards, searchDiscoverable };
