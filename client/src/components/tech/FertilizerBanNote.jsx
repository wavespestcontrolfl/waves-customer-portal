import React from 'react';
import { nitrogenBanCovers } from '../../lib/lawn-product-grass-warnings';
import { fieldName } from '../../lib/field-names';

/** The summer fertilizer ban, under the products it covers on this visit. It shows with product warnings off, and never holds the send. */
export default function FertilizerBanNote({ ban, rows }) {
  const covered = rows.filter((row) => nitrogenBanCovers(ban, row.name));
  if (!covered.length) return null;
  return <p className="tech-visit-warning" role="status">{covered.map((row) => fieldName(row.name)).join(', ')}: {ban.message}</p>;
}
