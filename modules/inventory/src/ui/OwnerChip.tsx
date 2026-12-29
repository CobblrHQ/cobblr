/** Whose stock it is, said wherever the record is: a customer's parts among
 *  ours are never mistaken for ours to use or sell. */
export function OwnerChip({ owner }: { owner?: string | null }) {
  if (!owner) return null;
  return <span data-testid="owner-chip" className="inline-block break-words rounded border border-line bg-subtle px-1.5 py-0.5 text-[11px] text-content">Belongs to {owner}</span>;
}
