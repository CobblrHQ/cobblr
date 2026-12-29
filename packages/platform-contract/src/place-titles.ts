interface PlaceName { id: string; name: string; short_name: string | null; parent_id: string | null }

export function placeTitles(places: readonly PlaceName[]): Map<string, string> {
  const byId = new Map(places.map(place => [place.id, place]));
  const counts = new Map<string, number>();
  const label = (place: PlaceName) => place.short_name || place.name;
  for (const place of places) counts.set(label(place).toLowerCase(), (counts.get(label(place).toLowerCase()) ?? 0) + 1);
  return new Map(places.map(place => {
    const parts = [label(place)];
    const seen = new Set([place.id]);
    let parent = place.parent_id;
    while ((counts.get(label(place).toLowerCase()) ?? 0) > 1 && parent && !seen.has(parent)) {
      seen.add(parent);
      const row = byId.get(parent);
      if (!row) break;
      parts.unshift(label(row));
      parent = row.parent_id;
    }
    return [place.id, parts.join(" / ")];
  }));
}
